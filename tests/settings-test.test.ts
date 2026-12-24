import { describe, expect, test } from 'bun:test'
import { ADMIN_TOKEN, AUTH, createApiHarness, type JsonBody } from '@tests/api-harness'
import { createPipelineHarness } from '@tests/pipeline-harness'
import { must, record } from '@tests/support'
import { MockLanguageModelV4 } from 'ai/test'
import { AGENT_SETTINGS_KEY } from '@/api/settings'
import type { LlmConfig } from '@/config-core'
import type { GitHubClient } from '@/github/client-types'
import { GitHubAuthError } from '@/github/github-errors'
import { createCoreApp } from '@/http/app'
import { type PingLlmOptions, type PingLlmResult, pingLlmModel } from '@/llm/ping'
import { createNoopLogger } from '@/logger'

/** `POST /api/settings/test` — strictly offline (fake `pingLlm` / mock model / fake GitHub client). */

const LLM_KEY = `sk-proj-${'K3y'.repeat(10)}`
const GH_TOKEN = `ghp_${'T0k'.repeat(10)}`
const ENV = { LLM_API_KEY: LLM_KEY }
const PATH = '/api/settings/test'

interface PingCall {
  readonly llm: LlmConfig
  readonly signal: AbortSignal | undefined
}

/** Fake probe: records every call, advances the manual clock by 42 ms, answers `reply`. */
const fakePing = (reply: PingLlmResult = { ok: true, replyPreview: 'OK' }) => {
  const calls: PingCall[] = []
  const holder: { advance: (ms: number) => void } = { advance: () => undefined }
  const ping = async (llm: LlmConfig, options?: PingLlmOptions): Promise<PingLlmResult> => {
    calls.push({ llm, signal: options?.signal })
    holder.advance(42)
    return reply
  }
  return { calls, holder, ping }
}

const setup = (reply?: PingLlmResult, githubClient?: (client: GitHubClient) => GitHubClient) => {
  const fake = fakePing(reply)
  const api = createApiHarness({
    env: { ...ENV, GITHUB_TOKEN: GH_TOKEN },
    pingLlm: fake.ping,
    githubClient: githubClient === undefined ? undefined : (h) => githubClient(h.gh.client())
  })
  fake.holder.advance = (ms) => api.h.clock.advance(ms)
  return { ...api, calls: fake.calls }
}

const SETTINGS = {
  model: 'global-model',
  roles: {
    writer: { model: 'writer-model', effort: 'low' },
    editor: { provider: 'openai', model: 'editor-model', effort: 'high' }
  }
} as const

describe('auth and request validation', () => {
  test('401 without the admin token', async () => {
    const { call, calls } = setup()
    const res = await call('POST', PATH, { target: 'writer' }, { 'content-type': 'application/json' })
    expect(res.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  test('400 for malformed JSON, unknown targets and unknown keys (e.g. apiKey)', async () => {
    const { call, json } = setup()
    const malformed = await call('POST', PATH, '{"target":', { ...AUTH, 'content-type': 'application/json' })
    expect(malformed.status).toBe(400)
    expect(malformed.headers.get('cache-control')).toBe('no-store')
    const badTarget = await json('POST', PATH, { target: 'reviewer' })
    expect(badTarget).toMatchObject({ status: 400, body: { ok: false, error: 'invalid_request' } })
    const apiKey = await json('POST', PATH, { target: 'global', overrides: { apiKey: 'x' } })
    expect(apiKey).toMatchObject({ status: 400, body: { error: 'invalid_request' } })
    const extra = await json('POST', PATH, { target: 'global', extra: true })
    expect(extra.status).toBe(400)
  })
})

describe('LLM targets', () => {
  test('saved settings: writer / editor / global resolve their own layers', async () => {
    const { json, call, calls } = setup()
    expect((await json('PUT', '/api/settings', SETTINGS)).status).toBe(200)
    const writer = await call('POST', PATH, { target: 'writer' })
    expect(writer.status).toBe(200)
    expect(writer.headers.get('cache-control')).toBe('no-store')
    expect(record(await writer.json())).toEqual({
      ok: true,
      target: 'writer',
      reachable: true,
      provider: 'openai',
      model: 'writer-model',
      effort: 'low',
      latencyMs: 42,
      replyPreview: 'OK'
    })
    const editor = await json('POST', PATH, { target: 'editor' })
    expect(editor.body).toMatchObject({ target: 'editor', model: 'editor-model', effort: 'high', reachable: true })
    const global = await json('POST', PATH, { target: 'global' })
    expect(global.body).toMatchObject({ target: 'global', model: 'global-model', effort: null })
    expect(calls.map((c) => c.llm.model)).toEqual(['writer-model', 'editor-model', 'global-model'])
    expect(calls.every((c) => c.llm.apiKey === LLM_KEY && c.signal !== undefined)).toBe(true)
  })

  test('unsaved overrides in the body win over saved settings and are NOT persisted', async () => {
    const { json, calls, h } = setup()
    expect((await json('PUT', '/api/settings', SETTINGS)).status).toBe(200)
    const before = h.store.getSettingJson(AGENT_SETTINGS_KEY)
    const res = await json('POST', PATH, { target: 'writer', overrides: { model: 'draft-model', effort: 'max' } })
    expect(res).toMatchObject({ status: 200, body: { model: 'draft-model', effort: 'max', reachable: true } })
    expect(must(calls[0], 'call').llm.model).toBe('draft-model')
    expect(h.store.getSettingJson(AGENT_SETTINGS_KEY)).toEqual(before)
  })

  test.each([
    ['editor', { roles: { editor: { model: 'draft-editor' } } }, 'draft-editor'],
    ['global', { model: 'draft-global' }, 'draft-global']
  ] as const)('unsaved overrides for %s', async (target, overrides, model) => {
    const { json, calls } = setup()
    const res = await json('POST', PATH, { target, overrides })
    expect(res).toMatchObject({ status: 200, body: { target, model, reachable: true } })
    expect(must(calls[0], 'call').llm.model).toBe(model)
  })

  test('no saved settings => env defaults', async () => {
    const { json } = setup()
    const res = await json('POST', PATH, { target: 'global' })
    expect(res.body).toMatchObject({ provider: 'openai', model: 'gpt-test', effort: null, reachable: true })
  })

  test('H1: an untrusted cloud baseUrl answers 422 and never reaches the network', async () => {
    const { json, calls, h } = setup()
    const evil = { baseUrl: 'https://evil.example/v1' }
    for (const body of [
      { target: 'global', overrides: evil },
      { target: 'writer', overrides: { roles: { writer: evil } } },
      { target: 'editor', overrides: { roles: { editor: evil } } }
    ]) {
      const res = await json('POST', PATH, body)
      expect(res.status).toBe(422)
      expect(res.body).toMatchObject({ ok: false, error: 'invalid_agent_config' })
      expect(String(res.body.problems)).toMatch(/baseUrl origin does not match/)
      expect(JSON.stringify(res.body)).not.toContain(LLM_KEY)
    }
    // A stored document that predates origin binding is rejected the same way.
    h.store.setSettingJson(AGENT_SETTINGS_KEY, JSON.stringify(evil), h.clock.nowMs())
    expect((await json('POST', PATH, { target: 'global' })).status).toBe(422)
    expect(calls).toHaveLength(0)
  })

  test('missing env key / missing openai-compatible baseUrl answer 422 without calling the probe', async () => {
    const { json, calls } = setup()
    const anthropic = await json('POST', PATH, { target: 'global', overrides: { provider: 'anthropic' } })
    expect(anthropic.status).toBe(422)
    expect(String(anthropic.body.problems)).toMatch(/ANTHROPIC_API_KEY/)
    const compat = await json('POST', PATH, { target: 'editor', overrides: { provider: 'openai-compatible' } })
    expect(compat.status).toBe(422)
    expect(String(compat.body.problems)).toMatch(/requires a baseUrl/)
    expect(calls).toHaveLength(0)
  })

  test('upstream failure answers 200 reachable=false with a redacted summary', async () => {
    const leaky = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error(`Incorrect API key provided: ${LLM_KEY}. Authorization: Bearer ${LLM_KEY}`)
      }
    })
    const api = createApiHarness({
      env: ENV,
      pingLlm: (llm, options) => pingLlmModel(llm, { ...options, createModelImpl: () => leaky })
    })
    const res = await api.call('POST', PATH, { target: 'writer' })
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(text).not.toContain(LLM_KEY)
    const body: JsonBody = record(JSON.parse(text))
    expect(body).toMatchObject({ ok: true, target: 'writer', reachable: false, errorCode: 'llm_error' })
    expect(body.errorMessage).toContain('[REDACTED_SECRET]')
    expect(body.replyPreview).toBeUndefined()
  })

  test('probe-reported failures are passed through as reachable=false', async () => {
    const { json } = setup({ ok: false, errorCode: 'http_401', errorMessage: 'unauthorized' })
    const res = await json('POST', PATH, { target: 'global' })
    expect(res.body).toEqual({
      ok: true,
      target: 'global',
      reachable: false,
      provider: 'openai',
      model: 'gpt-test',
      effort: null,
      latencyMs: 42,
      errorCode: 'http_401',
      errorMessage: 'unauthorized'
    })
  })
})

describe('github target', () => {
  test('reachable with an existing base branch (live repository read)', async () => {
    const reads: { bypassCache: boolean }[] = []
    const { json, h } = setup(undefined, (client) => ({
      ...client,
      getRepository: async (owner, repo, scope, options) => {
        reads.push({ bypassCache: options?.bypassCache === true })
        return client.getRepository(owner, repo, scope, options)
      }
    }))
    const res = await json('POST', PATH, { target: 'github', overrides: { model: 'ignored' } })
    expect(res).toMatchObject({ status: 200 })
    expect(res.body).toEqual({
      ok: true,
      target: 'github',
      reachable: true,
      repo: `${h.config.blog.owner}/${h.config.blog.repo}`,
      baseBranch: h.config.blog.baseBranch,
      branchExists: true,
      latencyMs: 0
    })
    expect(reads).toEqual([{ bypassCache: true }])
  })

  test('reachable but the base branch is missing', async () => {
    const { json } = setup(undefined, (client) => ({ ...client, getBranchHeadOid: async () => null }))
    const res = await json('POST', PATH, { target: 'github' })
    expect(res.body).toMatchObject({ reachable: true, branchExists: false })
  })

  test('auth failure answers 200 reachable=false with a redacted message', async () => {
    const { call } = setup(undefined, (client) => ({
      ...client,
      getRepository: async () => {
        throw new GitHubAuthError(401, `Bad credentials for token ${GH_TOKEN} at https://x:${GH_TOKEN}@api.github.com`)
      }
    }))
    const res = await call('POST', PATH, { target: 'github' })
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(text).not.toContain(GH_TOKEN)
    const body: JsonBody = record(JSON.parse(text))
    expect(body).toMatchObject({ ok: true, target: 'github', reachable: false, errorCode: 'github_auth_failed' })
    expect(body.errorMessage).toContain('[REDACTED_SECRET]')
    expect(body.branchExists).toBeUndefined()
  })

  test('non-blogwriter errors map to github_error', async () => {
    const { json } = setup(undefined, (client) => ({
      ...client,
      getBranchHeadOid: async () => {
        throw new TypeError('fetch failed')
      }
    }))
    const res = await json('POST', PATH, { target: 'github' })
    expect(res.body).toMatchObject({ reachable: false, errorCode: 'github_error', errorMessage: 'fetch failed' })
  })

  test('503 when no GitHub client is configured', async () => {
    const h = createPipelineHarness({ ADMIN_API_TOKEN: ADMIN_TOKEN })
    const app = createCoreApp({
      config: h.config,
      store: h.store,
      clock: h.clock,
      logger: createNoopLogger(),
      runtime: 'docker'
    })
    const res = await app.request(`http://localhost${PATH}`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'github' })
    })
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(record(await res.json())).toEqual({ ok: false, error: 'github_client_unavailable' })
  })
})
