import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { describeIssues, readJsonBody } from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import { loadAgentOverrides } from '@/api/settings'
import type { AppConfig } from '@/config-core'
import { isBlogwriterError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import { MAX_ERROR_MESSAGE_CHARS, pingLlmModel } from '@/llm/ping'
import { REDACTED, redactSecrets } from '@/security/redact'
import { describeOriginProblem, editorLayers, type Layer, resolveLlm, writerLayers } from '@/settings/agent-merge'
import { type RuntimeAgentSettings, RuntimeAgentSettingsSchema } from '@/settings/agent-schema'
import { describeAgentConfigProblem } from '@/settings/agent-settings'

/**
 * `POST /api/settings/test`: live connectivity check for the Writer / Editor / global LLM config (saved or unsaved
 * `overrides`) or the blog repository on GitHub. Origin binding (H1) and usability are checked BEFORE any network
 * call; upstream failures answer `200 { reachable: false }` with short, secret-redacted summaries.
 */

const MAX_JSON_BODY_BYTES = 65_536
const NO_STORE = { 'Cache-Control': 'no-store' } as const

const LLM_TARGETS = ['writer', 'editor', 'global'] as const
type LlmTarget = (typeof LLM_TARGETS)[number]

const SettingsTestRequestSchema = z.strictObject({
  target: z.enum([...LLM_TARGETS, 'github']),
  overrides: RuntimeAgentSettingsSchema.optional()
})

const layersFor = (target: LlmTarget, overrides: RuntimeAgentSettings | null): readonly Layer[] => {
  switch (target) {
    case 'writer':
      return writerLayers(overrides, undefined)
    case 'editor':
      return editorLayers(overrides)
    case 'global':
      return overrides === null ? [] : [overrides]
  }
}

const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi

const githubSecrets = (config: AppConfig): readonly string[] => {
  const auth = config.github.auth
  const values = auth.mode === 'pat' ? [auth.sourceToken, auth.blogToken] : []
  return values.filter((value) => value.length >= 8)
}

/** Pattern redaction + URL userinfo stripping + literal token substitution, whitespace-collapsed and capped. */
const safeGitHubMessage = (error: unknown, config: AppConfig): string => {
  const raw = error instanceof Error ? error.message : 'unknown error'
  const patterned = redactSecrets(raw).replace(URL_USERINFO, (_m, scheme: string) => `${scheme}${REDACTED}@`)
  const literal = githubSecrets(config).reduce((acc, secret) => acc.replaceAll(secret, REDACTED), patterned)
  const text = literal.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_MESSAGE_CHARS)
  return text === '' ? 'request failed' : text
}

const elapsed = (deps: ApiDeps, startedAtMs: number): number => Math.max(0, deps.clock.nowMs() - startedAtMs)

const testLlm = async (
  c: Context,
  deps: ApiDeps,
  target: LlmTarget,
  requested: RuntimeAgentSettings | undefined
): Promise<Response> => {
  const overrides = requested === undefined ? loadAgentOverrides(deps.store, deps.logger).overrides : requested
  const resolved = resolveLlm(deps.config, layersFor(target, overrides))
  const origin = describeOriginProblem(resolved)
  const problem = origin === undefined ? describeAgentConfigProblem(resolved.llm) : origin
  if (problem !== undefined) {
    return c.json({ ok: false, error: 'invalid_agent_config', problems: [problem] }, 422, NO_STORE)
  }
  const ping = deps.pingLlm === undefined ? pingLlmModel : deps.pingLlm
  const { llm } = resolved
  const startedAtMs = deps.clock.nowMs()
  const result = await ping(llm, { signal: c.req.raw.signal })
  const latencyMs = elapsed(deps, startedAtMs)
  deps.logger.info('agent settings connectivity test', {
    target,
    provider: llm.provider,
    model: llm.model,
    reachable: result.ok,
    errorCode: result.ok ? undefined : result.errorCode,
    latencyMs
  })
  const base = {
    ok: true,
    target,
    reachable: result.ok,
    provider: llm.provider,
    model: llm.model,
    effort: llm.effort === undefined ? null : llm.effort,
    latencyMs
  }
  const outcome = result.ok
    ? { replyPreview: result.replyPreview }
    : { errorCode: result.errorCode, errorMessage: result.errorMessage }
  return c.json({ ...base, ...outcome }, 200, NO_STORE)
}

const testGitHub = async (c: Context, deps: ApiDeps, client: GitHubClient): Promise<Response> => {
  const { owner, repo, baseBranch } = deps.config.blog
  const base = { ok: true, target: 'github', repo: `${owner}/${repo}`, baseBranch }
  const startedAtMs = deps.clock.nowMs()
  try {
    await client.getRepository(owner, repo, 'blog', { bypassCache: true })
    const headOid = await client.getBranchHeadOid(owner, repo, baseBranch)
    const latencyMs = elapsed(deps, startedAtMs)
    deps.logger.info('github connectivity test', { reachable: true, branchExists: headOid !== null, latencyMs })
    return c.json({ ...base, reachable: true, branchExists: headOid !== null, latencyMs }, 200, NO_STORE)
  } catch (error) {
    const latencyMs = elapsed(deps, startedAtMs)
    const errorCode = isBlogwriterError(error) ? error.code.toLowerCase() : 'github_error'
    deps.logger.info('github connectivity test', { reachable: false, errorCode, latencyMs })
    const errorMessage = safeGitHubMessage(error, deps.config)
    return c.json({ ...base, reachable: false, latencyMs, errorCode, errorMessage }, 200, NO_STORE)
  }
}

const postSettingsTest = (deps: ApiDeps) => async (c: Context) => {
  const body = await readJsonBody(c.req.raw, MAX_JSON_BODY_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status, NO_STORE)
  const parsed = SettingsTestRequestSchema.safeParse(body.value)
  if (!parsed.success) {
    return c.json({ ok: false, error: 'invalid_request', issues: describeIssues(parsed.error.issues) }, 400, NO_STORE)
  }
  const { target, overrides } = parsed.data
  if (target !== 'github') return testLlm(c, deps, target, overrides)
  const client = deps.githubClient
  if (client === undefined) return c.json({ ok: false, error: 'github_client_unavailable' }, 503, NO_STORE)
  return testGitHub(c, deps, client)
}

export function registerSettingsTestRoutes(api: Hono, deps: ApiDeps): void {
  api.post('/api/settings/test', postSettingsTest(deps))
}
