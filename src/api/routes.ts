import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { createAdminAuthMiddleware } from '@/api/auth'
import { registerCommitRoutes } from '@/api/commits'
import { registerDraftRoutes } from '@/api/drafts'
import { registerModelRoutes } from '@/api/models'
import { registerPolicyRoutes } from '@/api/policy'
import { registerReplayRoutes } from '@/api/replay'
import { registerSettingsRoutes } from '@/api/settings'
import { registerSettingsTestRoutes } from '@/api/settings-test'
import type { Clock } from '@/clock'
import type { AppConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import { PolicyUnavailableError } from '@/errors'
import type { GitHubClient } from '@/github/client'
import { GitHubAuthError, GitHubNotFoundError, GitHubTransientError } from '@/github/github-errors'
import type { polishDraftMarkdown } from '@/llm/editor-polish'
import type { ModelCatalog } from '@/llm/models'
import type { pingLlmModel } from '@/llm/ping'
import type { Logger } from '@/logger'
import { PayloadTooLargeError } from '@/security/hmac'
import { InvariantViolationError, RateLimitError } from '@/types'

export type RuntimeName = 'docker' | 'cloudflare-workers'

export interface ApiDeps {
  readonly config: AppConfig
  readonly store: BlogwriterStore
  readonly clock: Clock
  readonly logger: Logger
  readonly runtime: RuntimeName
  /** Optional so webhook-only harnesses still get auth/status/settings; GitHub-backed routes then answer `503`. */
  readonly githubClient?: GitHubClient | undefined
  readonly getBlogRepoId?: (() => number | undefined) | undefined
  /** Blog repository visibility for the policy UI disclosure (`undefined` while unknown). */
  readonly getBlogRepoPrivate?: (() => boolean | undefined) | undefined
  readonly onJobEnqueued?: (() => void | Promise<void>) | undefined
  readonly onDuplicateDelivery?: (() => void | Promise<void>) | undefined
  /** Editor polish implementation for `POST /api/drafts/:id/polish` (defaults to `polishDraftMarkdown`). */
  readonly polishDraft?: typeof polishDraftMarkdown | undefined
  /** Live model catalog for `GET /api/models` (a per-app one is built lazily when omitted). */
  readonly modelCatalog?: ModelCatalog | undefined
  /** LLM connectivity probe for `POST /api/settings/test` (defaults to `pingLlmModel`; test seam). */
  readonly pingLlm?: typeof pingLlmModel | undefined
}

const json = (c: Context, status: 404 | 409 | 413 | 429 | 500 | 502 | 503, error: string): Response =>
  c.json({ ok: false, error }, status, { 'Cache-Control': 'no-store' })

/**
 * Maps errors escaping `/api/*` handlers to stable JSON codes. Messages are never echoed (they may carry
 * upstream details); the caller logs the error through the redacting logger.
 */
export function apiErrorResponse(error: unknown, c: Context): Response {
  if (error instanceof HTTPException) return error.getResponse()
  if (error instanceof PayloadTooLargeError) return json(c, 413, 'payload_too_large')
  if (error instanceof InvariantViolationError) return json(c, 409, 'invariant_violation')
  if (error instanceof PolicyUnavailableError) return json(c, 503, 'policy_unavailable')
  if (error instanceof RateLimitError) return json(c, 429, 'github_rate_limited')
  if (error instanceof GitHubNotFoundError) return json(c, 404, 'github_not_found')
  if (error instanceof GitHubAuthError) return json(c, 502, 'github_auth_failed')
  if (error instanceof GitHubTransientError) return json(c, 502, 'github_unavailable')
  return json(c, 500, 'internal_error')
}

/**
 * Admin / Draft Editor / Agent Settings REST API. The Bearer guard is registered on `/api` AND `/api/*` before
 * any route, and a trailing catch-all answers JSON `404` (after auth) so a later SPA fallback can never swallow
 * unknown API paths. Mount with `app.route('/', createApiRoutes(deps))`.
 */
export function createApiRoutes(deps: ApiDeps): Hono {
  const api = new Hono()
  const auth = createAdminAuthMiddleware(deps.config)
  api.use('/api', auth)
  api.use('/api/*', auth)

  api.get('/api/auth/check', (c) =>
    c.json({
      ok: true,
      blogRepo: `${deps.config.blog.owner}/${deps.config.blog.repo}`,
      baseBranch: deps.config.blog.baseBranch,
      runtime: deps.runtime
    })
  )
  registerReplayRoutes(api, deps)
  registerDraftRoutes(api, deps)
  registerSettingsRoutes(api, deps)
  registerSettingsTestRoutes(api, deps)
  registerPolicyRoutes(api, deps)
  registerCommitRoutes(api, deps)
  registerModelRoutes(api, deps)

  api.all('/api', (c) => json(c, 404, 'not_found'))
  api.all('/api/*', (c) => json(c, 404, 'not_found'))
  api.onError((error, c) => {
    deps.logger.error('admin api request failed', { error, method: c.req.method, path: c.req.path })
    return apiErrorResponse(error, c)
  })
  return api
}
