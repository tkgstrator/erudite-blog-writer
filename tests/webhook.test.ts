import { describe, expect, test } from 'bun:test'
import { registerCleanup, sha } from '@tests/store-harness'
import { num, orElse, record } from '@tests/support'
import { createManualClock } from '@/clock'
import { type AppConfig, loadConfig } from '@/config'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import { createNoopLogger } from '@/logger'
import { computeGitHubSignature } from '@/security/hmac'
import { createApp } from '@/server'

const SECRET = 'whsec-test'
const BLOG = 'tkgstrator/erudite-blog-contents'
const NOW = Date.parse('2026-03-01T00:00:00Z')

const env = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  GITHUB_WEBHOOK_SECRET: SECRET,
  GITHUB_TOKEN: 'ghp_testtokenvalue000000000000',
  LLM_PROVIDER: 'openai',
  LLM_MODEL: 'gpt-test',
  LLM_API_KEY: 'sk-test',
  ALLOWED_REPOS: 'owner/repo,owner/secret-repo',
  WEBHOOK_MAX_BODY_BYTES: '4096',
  ...overrides
})

interface Setup {
  readonly app: ReturnType<typeof createApp>
  readonly store: BlogwriterStore
  readonly wakes: { count: number }
  readonly config: AppConfig
}

const setup = (overrides: Record<string, string | undefined> = {}, extra: { shuttingDown?: boolean } = {}): Setup => {
  const db = openDatabase(':memory:')
  registerCleanup(() => db.close())
  const store = new BlogwriterStore(db)
  const config = loadConfig(env(overrides))
  const wakes = { count: 0 }
  const app = createApp({
    config,
    store,
    clock: createManualClock(NOW),
    logger: createNoopLogger(),
    onJobEnqueued: () => {
      wakes.count += 1
    },
    isShuttingDown: () => extra.shuttingDown === true
  })
  return { app, store, wakes, config }
}

interface PrOptions {
  action?: string
  merged?: boolean
  sha?: string | null
  repo?: string
  repoId?: number
  isPrivate?: boolean
  /** `head.repo`: omitted = same repository as `repository`; `null` = deleted fork. */
  headRepoId?: number | null
  base?: string
  login?: string
  userType?: string
  labels?: string[]
  number?: number
}

const prPayload = (o: PrOptions = {}): Record<string, unknown> => ({
  action: orElse(o.action, 'closed'),
  repository: {
    id: orElse(o.repoId, 100),
    full_name: orElse(o.repo, 'owner/repo'),
    private: orElse(o.isPrivate, false),
    default_branch: 'main'
  },
  pull_request: {
    number: orElse(o.number, 7),
    title: 'Add feature',
    merged: orElse(o.merged, true),
    merge_commit_sha: o.sha === undefined ? sha(7) : o.sha,
    merged_at: '2026-02-28T12:00:00Z',
    base: { ref: orElse(o.base, 'main') },
    head: {
      repo: o.headRepoId === null ? null : { id: orElse(o.headRepoId, orElse(o.repoId, 100)) }
    },
    user: { login: orElse(o.login, 'alice'), type: orElse(o.userType, 'User') },
    labels: orElse<string[]>(o.labels, []).map((name) => ({ name }))
  }
})

interface SendOptions {
  event?: string | null
  delivery?: string | null
  contentType?: string | null
  signature?: 'valid' | 'bad' | 'none'
  raw?: string
}

const send = (app: Setup['app'], payload: unknown, o: SendOptions = {}): Response | Promise<Response> => {
  const raw = orElse(o.raw, JSON.stringify(payload))
  const bytes = new TextEncoder().encode(raw)
  const headers = new Headers()
  if (o.contentType !== null) headers.set('content-type', orElse(o.contentType, 'application/json'))
  if (o.event !== null) headers.set('x-github-event', orElse(o.event, 'pull_request'))
  if (o.delivery !== null) headers.set('x-github-delivery', orElse(o.delivery, 'delivery-1'))
  const mode = orElse(o.signature, 'valid')
  if (mode === 'valid') headers.set('x-hub-signature-256', computeGitHubSignature(bytes, SECRET))
  if (mode === 'bad') headers.set('x-hub-signature-256', computeGitHubSignature(bytes, 'wrong-secret'))
  return app.request('/webhooks/github', { method: 'POST', headers, body: raw })
}

const json = async (response: Response | Promise<Response>): Promise<Record<string, unknown>> =>
  record(await (await response).json(), 'response body')

describe('transport and authentication gates', () => {
  test('415 on form-encoded or missing content type', async () => {
    const { app } = setup()
    expect((await send(app, {}, { contentType: 'application/x-www-form-urlencoded' })).status).toBe(415)
    expect((await send(app, {}, { contentType: 'text/plain' })).status).toBe(415)
    expect((await send(app, {}, { contentType: null })).status).toBe(415)
    expect((await send(app, prPayload(), { contentType: 'application/json; charset=utf-8' })).status).toBe(202)
  })

  test('413 on oversized declared and streamed bodies', async () => {
    const { app } = setup()
    const big = JSON.stringify({ filler: 'x'.repeat(5000) })
    expect((await send(app, null, { raw: big })).status).toBe(413)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big))
        controller.close()
      }
    })
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half'
    }
    const response = await app.request('/webhooks/github', init)
    expect(response.status).toBe(413)
  })

  test('401 on missing or wrong signature, before JSON is parsed', async () => {
    const { app, store } = setup()
    expect((await send(app, prPayload(), { signature: 'none' })).status).toBe(401)
    expect((await send(app, prPayload(), { signature: 'bad' })).status).toBe(401)
    expect((await send(app, null, { raw: '{not json', signature: 'bad' })).status).toBe(401)
    expect(store.getQueueStats().jobs.pending).toBe(0)
  })

  test('400 on missing event/delivery headers and on invalid JSON (valid signature)', async () => {
    const { app } = setup()
    expect((await send(app, prPayload(), { event: null })).status).toBe(400)
    expect((await send(app, prPayload(), { delivery: null })).status).toBe(400)
    expect((await send(app, prPayload(), { delivery: 'x'.repeat(129) })).status).toBe(400)
    expect((await send(app, null, { raw: '{not json' })).status).toBe(400)
    expect((await send(app, { action: 'closed' })).status).toBe(400)
  })

  test('200 ping and 200 ignored for other events', async () => {
    const { app } = setup()
    const ping = await send(app, { zen: 'hi' }, { event: 'ping' })
    expect(ping.status).toBe(200)
    expect(await ping.json()).toEqual({ ok: true, event: 'ping' })
    const push = await send(app, { ref: 'x' }, { event: 'push', delivery: 'push-1' })
    expect(push.status).toBe(200)
    expect(await push.json()).toEqual({ ok: true, status: 'ignored', reason: 'unsupported_event' })
  })
})

describe('policy filtering', () => {
  const cases: ReadonlyArray<readonly [string, PrOptions, string, Record<string, string | undefined>?]> = [
    ['unmerged close', { merged: false }, 'not_merged'],
    ['opened action', { action: 'opened', merged: false }, 'not_merged'],
    ['missing merge sha', { sha: null }, 'missing_merge_sha'],
    ['malformed merge sha', { sha: 'abc' }, 'missing_merge_sha'],
    ['blog repo (self loop)', { repo: BLOG, repoId: 999 }, 'self_loop', { ALLOWED_REPOS: `${BLOG},owner/repo` }],
    [
      'blog repo mixed case',
      { repo: 'TkgStrator/Erudite-Blog-Contents' },
      'self_loop',
      { ALLOW_ALL_PUBLIC_REPOS: 'true' }
    ],
    ['private without opt-in', { repo: 'owner/secret-repo', isPrivate: true }, 'private_repo_disabled'],
    ['disallowed repo', { repo: 'other/thing' }, 'repo_not_allowed'],
    ['denied repo', { repo: 'owner/repo' }, 'repo_denied', { DENIED_REPOS: 'owner/*' }],
    ['non-default target branch', { base: 'develop' }, 'branch_filtered'],
    ['bot type', { login: 'ci-helper', userType: 'Bot' }, 'bot_author'],
    ['ignored actor login', { login: 'Dependabot[bot]' }, 'bot_author'],
    ['skip label', { labels: ['feature', 'No-Blog'] }, 'skip_label'],
    ['fork PR (foreign head.repo.id)', { headRepoId: 31337 }, 'fork_pr'],
    ['deleted fork (head.repo null)', { headRepoId: null }, 'fork_pr']
  ]

  test.each(cases)('200 ignored: %s', async (_name, options, reason, overrides) => {
    const { app, store } = setup(overrides)
    const response = await send(app, prPayload(options))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, status: 'ignored', reason })
    expect(store.getQueueStats().jobs.pending).toBe(0)
  })

  test('payload without head information is treated as a fork PR (fail-closed)', async () => {
    const { app, store } = setup()
    const payload = prPayload()
    const { head: _head, ...pullRequest } = record(payload.pull_request, 'pull_request')
    const response = await json(send(app, { ...payload, pull_request: pullRequest }))
    expect(response).toEqual({ ok: true, status: 'ignored', reason: 'fork_pr' })
    expect(store.getQueueStats().jobs.pending).toBe(0)
  })

  test('private repo accepted only with opt-in AND exact allowlist entry', async () => {
    const optIn = { ALLOW_PRIVATE_REPOS: 'true', ALLOW_ALL_PUBLIC_REPOS: 'true' }
    const allowed = setup(optIn)
    expect((await send(allowed.app, prPayload({ repo: 'owner/secret-repo', isPrivate: true }))).status).toBe(202)
    const unlisted = setup(optIn)
    const response = await json(send(unlisted.app, prPayload({ repo: 'owner/other', isPrivate: true })))
    expect(response).toEqual({ ok: true, status: 'ignored', reason: 'repo_not_allowed' })
  })

  test('branch allowlist, any-mode, wildcard allowlist and bot opt-out', async () => {
    const allowlist = { TARGET_BRANCH_MODE: 'allowlist', TARGET_BRANCH_ALLOWLIST: 'release' }
    expect((await send(setup(allowlist).app, prPayload({ base: 'release' }))).status).toBe(202)
    expect((await send(setup(allowlist).app, prPayload({ base: 'main' }))).status).toBe(200)
    expect((await send(setup({ TARGET_BRANCH_MODE: 'any' }).app, prPayload({ base: 'dev' }))).status).toBe(202)
    expect((await send(setup({ ALLOWED_REPOS: 'owner/*' }).app, prPayload({ repo: 'owner/zzz' }))).status).toBe(202)
    expect((await send(setup({ IGNORE_BOT_PRS: 'false' }).app, prPayload({ userType: 'Bot' }))).status).toBe(202)
  })

  test('self-loop is also detected by repository id', async () => {
    const db = openDatabase(':memory:')
    registerCleanup(() => db.close())
    const app = createApp({
      config: loadConfig(env()),
      store: new BlogwriterStore(db),
      clock: createManualClock(NOW),
      logger: createNoopLogger(),
      blogRepoId: 4242
    })
    const response = await json(send(app, prPayload({ repoId: 4242 })))
    expect(response).toEqual({ ok: true, status: 'ignored', reason: 'self_loop' })
  })
})

describe('acceptance, deduplication and re-delivery', () => {
  test('202 accepted persists the job and wakes the worker', async () => {
    const { app, store, wakes } = setup()
    const response = await send(app, prPayload())
    expect(response.status).toBe(202)
    const body = record(await response.json(), 'accepted body')
    expect(body).toMatchObject({ ok: true, status: 'accepted' })
    expect(wakes.count).toBe(1)
    expect(store.getJob(num(body.jobId, 'jobId'))).toMatchObject({
      sourceRepoId: 100,
      sourceRepoFullName: 'owner/repo',
      prNumber: 7,
      mergeCommitSha: sha(7),
      deliveryId: 'delivery-1',
      baseBranch: 'main',
      mergedAtMs: Date.parse('2026-02-28T12:00:00Z'),
      status: 'pending'
    })
  })

  test('duplicate delivery id and duplicate (repo, pr, sha) both return 200 without waking', async () => {
    const { app, store, wakes } = setup()
    expect((await send(app, prPayload())).status).toBe(202)
    const sameDelivery = await send(app, prPayload())
    expect(sameDelivery.status).toBe(200)
    expect(await sameDelivery.json()).toEqual({ ok: true, status: 'duplicate', reason: 'duplicate_delivery_id' })
    const samePr = await send(app, prPayload(), { delivery: 'delivery-2' })
    expect(samePr.status).toBe(200)
    expect(await samePr.json()).toEqual({ ok: true, status: 'duplicate', reason: 'duplicate_pr_merge' })
    expect(store.getQueueStats().jobs.pending).toBe(1)
    expect(wakes.count).toBe(1)
  })

  test('a previously ignored delivery is accepted when re-delivered after the config allows it', async () => {
    const strict = setup({ ALLOWED_REPOS: 'owner/other' })
    const first = await json(send(strict.app, prPayload(), { delivery: 'redeliver-1' }))
    expect(first).toEqual({ ok: true, status: 'ignored', reason: 'repo_not_allowed' })
    // Same store, relaxed config: GitHub "Redeliver" re-sends the same X-GitHub-Delivery GUID.
    const relaxed = createApp({
      config: loadConfig(env()),
      store: strict.store,
      clock: createManualClock(NOW),
      logger: createNoopLogger()
    })
    const second = await send(relaxed, prPayload(), { delivery: 'redeliver-1' })
    expect(second.status).toBe(202)
    expect(strict.store.getQueueStats().jobs.pending).toBe(1)
  })
})

describe('server behaviour', () => {
  test('GET /healthz reports queue stats and uptime', async () => {
    const { app } = setup()
    await send(app, prPayload())
    const response = await app.request('/healthz')
    expect(response.status).toBe(200)
    const body = record(await response.json(), 'health body')
    expect(body.status).toBe('ok')
    expect(body.uptimeMs).toBe(0)
    expect(record(record(body.queue, 'queue').jobs, 'queue.jobs').pending).toBe(1)
  })

  test('503 on health and webhooks while shutting down', async () => {
    const { app } = setup({}, { shuttingDown: true })
    expect((await app.request('/healthz')).status).toBe(503)
    expect((await send(app, prPayload())).status).toBe(503)
  })

  test('JSON 404 for unknown routes and non-POST webhook paths', async () => {
    const { app } = setup()
    const missing = await app.request('/nope')
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ ok: false, error: 'not_found' })
    expect((await app.request('/webhooks/github')).status).toBe(404)
  })

  test('store failures surface as a clean 500 without leaking internals', async () => {
    const { app, store } = setup()
    store.enqueueWebhookDelivery = () => {
      throw new Error('boom ghp_abcdefghijklmnopqrstuvwxyz0123456789 at /srv/secret/path.ts:1')
    }
    const response = await send(app, prPayload())
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ ok: false, error: 'internal_error' })
  })
})
