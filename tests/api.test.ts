import { describe, expect, test } from 'bun:test'
import { ADMIN_TOKEN, AUTH, createApiHarness } from '@tests/api-harness'
import { SOURCE } from '@tests/fake-github'
import { orElse } from '@tests/support'
import { AGENT_SETTINGS_KEY } from '@/api/settings'

const SOURCE_REPO = `${SOURCE.owner}/${SOURCE.repo}`

describe('admin API authentication', () => {
  test('fails closed with 503 when ADMIN_API_TOKEN is unset', async () => {
    const api = createApiHarness({ env: { ADMIN_API_TOKEN: '' } })
    for (const path of ['/api/status', '/api/nope', '/api']) {
      const res = await api.call('GET', path)
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ ok: false, error: 'admin_api_disabled' })
      expect(res.headers.get('cache-control')).toBe('no-store')
    }
  })

  test.each([
    ['missing', {}],
    ['wrong token', { authorization: 'Bearer wrong-token-wrong-token-wrong-token' }],
    ['token prefix', { authorization: `Bearer ${ADMIN_TOKEN.slice(0, -1)}` }],
    ['basic scheme', { authorization: `Basic ${ADMIN_TOKEN}` }],
    ['cookie only', { cookie: `token=${ADMIN_TOKEN}` }]
  ])('401 on %s credentials (including unknown paths)', async (_label, headers) => {
    const api = createApiHarness()
    for (const path of ['/api/status', '/api/nope', `/api/settings?token=${ADMIN_TOKEN}`]) {
      const res = await api.call('GET', path, undefined, headers)
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ ok: false, error: 'unauthorized' })
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('www-authenticate')).toBe('Bearer')
    }
  })

  test('GET /api/auth/check returns ok, blogRepo and runtime with no-store caching', async () => {
    const api = createApiHarness()
    const res = await api.call('GET', '/api/auth/check')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      ok: true,
      blogRepo: 'tkgstrator/erudite-blog-contents',
      baseBranch: 'master',
      runtime: 'docker'
    })
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('vary')).toContain('Authorization')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('JSON 404 for unknown /api and /webhooks paths', async () => {
    const api = createApiHarness()
    for (const [method, path] of [
      ['GET', '/api/nope'],
      ['POST', '/api'],
      ['GET', '/webhooks'],
      ['POST', '/webhooks/unknown'],
      ['GET', '/webhooks/github']
    ] as const) {
      const res = await api.call(method, path)
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ ok: false, error: 'not_found' })
    }
  })
})

describe('GET /api/status', () => {
  test('never serializes claimToken or leaseOwner', async () => {
    const api = createApiHarness()
    api.h.enqueue(1)
    api.h.enqueue(2)
    const claimed = api.h.claim()
    expect(claimed.claimToken).toBe('claim-1')
    const res = await api.call('GET', '/api/status?limit=10')
    const text = await res.text()
    expect(res.status).toBe(200)
    expect(text).not.toContain('claim-1')
    expect(text).not.toContain('claimToken')
    expect(text).not.toContain('leaseOwner')
    const body = JSON.parse(text)
    expect(body.queue.jobs).toMatchObject({ pending: 1, running: 1 })
    expect(body.recentJobs).toHaveLength(2)
    const running = body.recentJobs.find((job: { status: string }) => job.status === 'running')
    expect(running).toMatchObject({ id: claimed.job.id, leaseUntilMs: expect.any(Number) })
    expect(Object.keys(running)).not.toContain('claimToken')
  })
})

describe('POST /api/replay', () => {
  test('202 enqueued, then 200 duplicate, each waking the worker', async () => {
    const api = createApiHarness()
    const first = await api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 5 })
    expect(first).toEqual({ status: 202, body: { ok: true, status: 'enqueued', jobId: 1 } })
    expect(api.h.job(1)).toMatchObject({ prNumber: 5, status: 'pending', sourceRepoId: SOURCE.id })
    const again = await api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 5 })
    expect(again).toEqual({ status: 200, body: { ok: true, status: 'duplicate', reason: 'duplicate_pr_merge' } })
    expect(api.wakes).toEqual({ enqueued: 1, duplicate: 1 })
  })

  test('422 for soft policy ignores, which force overrides', async () => {
    const api = createApiHarness()
    const ignored = await api.json('POST', '/api/replay', { repo: 'someone/else', prNumber: 3 })
    expect(ignored.status).toBe(422)
    expect(ignored.body).toMatchObject({ ok: false, error: 'replay_ignored', status: 'ignored' })
    const forced = await api.json('POST', '/api/replay', { repo: 'someone/else', prNumber: 3, force: true })
    expect(forced).toMatchObject({ status: 202, body: { status: 'enqueued' } })
  })

  test('force never bypasses fork_pr or self_loop', async () => {
    const fork = createApiHarness()
    fork.h.gh.source.id = 555
    const forkRes = await fork.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 4, force: true })
    expect(forkRes).toMatchObject({ status: 422, body: { error: 'replay_ignored', reason: 'fork_pr' } })
    const loop = createApiHarness({ blogRepoId: SOURCE.id })
    const loopRes = await loop.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 4, force: true })
    expect(loopRes).toMatchObject({ status: 422, body: { error: 'replay_ignored', reason: 'self_loop' } })
    expect(fork.h.store.getQueueStats().jobs.pending + loop.h.store.getQueueStats().jobs.pending).toBe(0)
  })

  test('note: trimmed and stored, exposed only as hasDigestNote; blank stores null', async () => {
    const api = createApiHarness()
    const noted = await api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 5, note: '  背景を丁寧に\n' })
    expect(noted.status).toBe(202)
    expect(api.h.job(1)).toMatchObject({ jobKind: 'pr', digestNote: '背景を丁寧に' })
    expect((await api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 6, note: ' \n ' })).status).toBe(202)
    expect(api.h.job(2).digestNote).toBeNull()
    const text = await (await api.call('GET', '/api/status')).text()
    expect(text).not.toContain('背景を丁寧に')
    expect(text).not.toContain('"digestNote"')
    const jobs: ReadonlyArray<{ id: number; hasDigestNote: boolean }> = JSON.parse(text).recentJobs
    expect(jobs.map((job) => [job.id, job.hasDigestNote])).toEqual([
      [2, false],
      [1, true]
    ])
  })

  test('note: too long is 400 and secret-like is 422, both before any GitHub call', async () => {
    const calls: string[] = []
    const api = createApiHarness({
      githubClient: (h) => {
        const client = h.gh.client()
        return {
          ...client,
          getRepository: async (...args) => {
            calls.push('getRepository')
            return client.getRepository(...args)
          },
          getPullRequest: async (...args) => {
            calls.push('getPullRequest')
            return client.getPullRequest(...args)
          }
        }
      }
    })
    const replay = (note: string) => api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 5, note })
    expect(await replay('n'.repeat(1001))).toMatchObject({ status: 400, body: { error: 'invalid_request' } })
    expect(await replay('use ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toEqual({
      status: 422,
      body: { ok: false, error: 'secret_detected', message: 'Remove credentials from the note.' }
    })
    expect(calls).toEqual([])
    expect(api.h.store.getQueueStats().jobs.pending).toBe(0)
    expect((await replay('n'.repeat(1000))).status).toBe(202)
    expect(calls).toEqual(['getRepository', 'getPullRequest'])
  })

  test('rejects malformed requests', async () => {
    const api = createApiHarness()
    expect((await api.json('POST', '/api/replay', { repo: '../..', prNumber: 1 })).status).toBe(400)
    expect((await api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 0 })).status).toBe(400)
    expect((await api.json('POST', '/api/replay', { repo: SOURCE_REPO, prNumber: 1, extra: 1 })).status).toBe(400)
    expect((await api.json('POST', '/api/replay', '{not json')).body).toEqual({ ok: false, error: 'invalid_json' })
    const plain = await api.call('POST', '/api/replay', undefined, { ...AUTH, 'content-type': 'text/plain' })
    expect(plain.status).toBe(415)
  })
})

describe('POST /api/jobs/:id/retry', () => {
  test('200 re-queues a failed job; 404 unknown; 409 not failed; 400 bad id', async () => {
    const api = createApiHarness()
    api.h.enqueue(1)
    const { job, claimToken } = api.h.claim()
    expect((await api.json('POST', `/api/jobs/${job.id}/retry`)).body).toEqual({
      ok: false,
      error: 'job_not_failed',
      status: 'running'
    })
    api.h.store.failJob(job.id, claimToken, api.h.clock.nowMs(), { code: 'X', message: 'boom' })
    const retried = await api.json('POST', `/api/jobs/${job.id}/retry`)
    expect(retried).toEqual({ status: 200, body: { ok: true, jobId: job.id, status: 'pending' } })
    expect(api.h.job(job.id)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(api.wakes.enqueued).toBe(1)
    expect((await api.json('POST', `/api/jobs/${job.id}/retry`)).status).toBe(409)
    expect((await api.json('POST', '/api/jobs/999/retry')).body).toEqual({ ok: false, error: 'job_not_found' })
    expect((await api.json('POST', '/api/jobs/abc/retry')).status).toBe(400)
    expect((await api.json('POST', '/api/jobs/01/retry')).status).toBe(400)
  })
})

describe('GET/PUT/DELETE /api/settings', () => {
  test('saves global + per-repo overrides and resets cleanly without leaking LLM_API_KEY', async () => {
    const api = createApiHarness()
    const initial = await api.call('GET', '/api/settings')
    const initialText = await initial.text()
    expect(initialText).not.toContain('sk-test')
    expect(JSON.parse(initialText)).toMatchObject({
      ok: true,
      overrides: {},
      updatedAtMs: null,
      storedInvalid: false,
      effective: { provider: 'openai', model: 'gpt-test', hasApiKey: true },
      envDefaults: { model: 'gpt-test' }
    })
    const settings = { model: 'global-model', repoOverrides: { 'owner/my-repo': { model: 'repo-model' } } }
    const put = await api.call('PUT', '/api/settings', settings)
    const putText = await put.text()
    expect(put.status).toBe(200)
    expect(putText).not.toContain('sk-test')
    expect(JSON.parse(putText)).toMatchObject({
      overrides: settings,
      effective: { model: 'global-model' },
      envDefaults: { model: 'gpt-test' },
      updatedAtMs: api.h.clock.nowMs()
    })
    expect(JSON.parse(orElse(api.h.store.getSettingJson(AGENT_SETTINGS_KEY)?.valueJson, '{}'))).toEqual(settings)
    expect((await api.json('GET', '/api/settings')).body.overrides).toEqual(settings)

    const reset = await api.json('DELETE', '/api/settings')
    expect(reset.body).toMatchObject({ ok: true, overrides: {}, updatedAtMs: null, effective: { model: 'gpt-test' } })
    expect(api.h.store.getSettingJson(AGENT_SETTINGS_KEY)).toBeNull()
  })

  test('400 on apiKey / unknown fields without echoing values; 422 on unusable provider or baseUrl', async () => {
    const api = createApiHarness()
    const withKey = await api.call('PUT', '/api/settings', { apiKey: 'sk-leaked-value-123456789' })
    const withKeyText = await withKey.text()
    expect(withKey.status).toBe(400)
    expect(JSON.parse(withKeyText).error).toBe('invalid_settings')
    expect(withKeyText).not.toContain('sk-leaked-value')
    const nested = await api.json('PUT', '/api/settings', { repoOverrides: { 'a/b': { LLM_API_KEY: 'x' } } })
    expect(nested.status).toBe(400)
    expect((await api.json('PUT', '/api/settings', { baseUrl: 'ftp://example.com' })).status).toBe(400)

    const noBase = await api.json('PUT', '/api/settings', { provider: 'openai-compatible' })
    expect(noBase).toMatchObject({ status: 422, body: { error: 'invalid_agent_config' } })
    const clearedBase = await api.json('PUT', '/api/settings', {
      provider: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1',
      repoOverrides: { 'a/b': { baseUrl: null } }
    })
    expect(clearedBase.status).toBe(422)
    expect(clearedBase.body.problems).toEqual([expect.stringMatching(/^a\/b: /)])
    expect(api.h.store.getSettingJson(AGENT_SETTINGS_KEY)).toBeNull()
  })

  test('a stored document that no longer validates is reported and ignored', async () => {
    const api = createApiHarness()
    api.h.store.setSettingJson(AGENT_SETTINGS_KEY, '{"apiKey":"sk-stored"}', 42)
    const res = await api.call('GET', '/api/settings')
    const text = await res.text()
    expect(text).not.toContain('sk-stored')
    expect(JSON.parse(text)).toMatchObject({ storedInvalid: true, overrides: {}, updatedAtMs: 42 })
  })
})
