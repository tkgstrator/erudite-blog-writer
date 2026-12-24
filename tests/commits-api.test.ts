import { describe, expect, test } from 'bun:test'
import { type ApiHarnessOptions, createApiHarness, createDraftFixture } from '@tests/api-harness'
import { createCommitScript, csha, item, withCommitApi } from '@tests/commits-harness'
import { SOURCE } from '@tests/fake-github'
import { list, must, record } from '@tests/support'
import { MAX_DIGEST_COMMITS } from '@/db/commit-digest-store'
import { LlmSchemaValidationError } from '@/errors'
import type { polishDraftMarkdown } from '@/llm/editor-polish'
import { AGENT_SETTINGS_KEY } from '@/pipeline/process-job'

const REPO = `${SOURCE.owner}/${SOURCE.repo}`
const HOUR = 3_600_000

/** API harness whose GitHub client exposes the commit API over `script` (commits 1..n, newest first). */
const commitsApi = (n = 4, options: ApiHarnessOptions = {}) => {
  const script = createCommitScript()
  const api = createApiHarness({ ...options, githubClient: (h) => withCommitApi(h.gh.client(), script) })
  script.branch = Array.from({ length: n }, (_, i) => n - i).map((k) =>
    item(k, { parent: k === 1 ? null : k - 1, at: api.h.clock.nowMs() - (n - k + 1) * HOUR })
  )
  const scan = () => api.json('POST', '/api/commits/scan', { repo: REPO })
  return { ...api, script, scan }
}

const shas = (...ns: readonly number[]) => ns.map(csha)

describe('/api/commits', () => {
  test('scan caches commits; repos lists synced summaries and configured repos', async () => {
    const api = commitsApi()
    const scanned = await api.scan()
    expect(scanned).toMatchObject({ status: 200, body: { ok: true, mode: 'initial', newCount: 4, repoId: SOURCE.id } })
    const repos = await api.json('GET', '/api/commits/repos')
    expect(repos.body).toMatchObject({ ok: true, configuredRepos: [REPO] })
    expect(list(repos.body.repos)).toHaveLength(1)
    expect(repos.body.repos[0]).toMatchObject({ sourceRepoFullName: REPO, counts: { unwritten: 4 } })
  })

  test('scan validation, policy rejection and a client without the commit API', async () => {
    const api = commitsApi()
    expect((await api.json('POST', '/api/commits/scan', { repo: 'nope' })).status).toBe(400)
    expect((await api.json('POST', '/api/commits/scan', { repo: REPO, days: 91 })).status).toBe(400)
    expect((await api.json('POST', '/api/commits/scan', { repo: REPO, extra: 1 })).status).toBe(400)
    const denied = commitsApi(2, { env: { ALLOWED_REPOS: 'someone/else' } })
    expect(await denied.scan()).toMatchObject({ status: 422, body: { ok: false, error: 'repo_not_allowed' } })
    const plain = createApiHarness()
    const res = await plain.json('POST', '/api/commits/scan', { repo: REPO })
    expect(res).toMatchObject({ status: 503, body: { error: 'commit_api_unavailable' } })
  })

  test('GET /api/commits filters by repo / repoId, status, days and limit', async () => {
    const api = commitsApi(5)
    await api.scan()
    const byName = await api.json('GET', `/api/commits?repo=${REPO}`)
    expect(byName.body).toMatchObject({ ok: true, repoId: SOURCE.id, repoFullName: REPO })
    expect(list(byName.body.commits).map((c) => record(c).sha)).toEqual(shas(5, 4, 3, 2, 1))
    expect(byName.body.commits[0]).toMatchObject({ shortSha: csha(5).slice(0, 7), status: 'unwritten' })
    expect(list(byName.body.syncs)).toHaveLength(1)
    const limited = await api.json('GET', `/api/commits?repoId=${SOURCE.id}&limit=2&status=unwritten&days=1`)
    expect(list(limited.body.commits)).toHaveLength(2)
    api.h.clock.advance(3 * 86_400_000)
    expect(list((await api.json('GET', `/api/commits?repoId=${SOURCE.id}&days=1`)).body.commits)).toHaveLength(0)
    for (const query of ['', `repo=${REPO}&repoId=1`, `repo=${REPO}&status=bogus`, `repo=${REPO}&days=0`]) {
      expect((await api.json('GET', `/api/commits?${query}`)).status).toBe(400)
    }
    expect((await api.json('GET', '/api/commits?repo=owner/unknown')).status).toBe(404)
  })

  test('cached reads are gated by the current repository policy', async () => {
    const api = commitsApi()
    await api.scan()
    Object.assign(api.h.config.policy, { deniedRepos: [REPO] })
    expect(await api.json('GET', `/api/commits?repo=${REPO}`)).toMatchObject({
      status: 403,
      body: { error: 'repo_denied' }
    })
    expect(list((await api.json('GET', '/api/commits/repos')).body.repos)).toHaveLength(0)
  })

  test('PATCH /api/commits/status toggles ignored and refuses locked rows', async () => {
    const api = commitsApi()
    await api.scan()
    const body = { repoId: SOURCE.id, shas: shas(1, 2), status: 'ignored' }
    expect(await api.json('PATCH', '/api/commits/status', body)).toMatchObject({
      status: 200,
      body: { updatedCount: 2 }
    })
    await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: shas(3) })
    const locked = await api.json('PATCH', '/api/commits/status', { ...body, shas: shas(3) })
    expect(locked).toMatchObject({ status: 409, body: { error: 'commits_status_locked', shas: shas(3) } })
    const missing = await api.json('PATCH', '/api/commits/status', { ...body, shas: [csha(99)] })
    expect(missing).toMatchObject({ status: 409, body: { error: 'commits_missing' } })
    expect((await api.json('PATCH', '/api/commits/status', { ...body, shas: ['xyz'] })).status).toBe(400)
    expect((await api.json('PATCH', '/api/commits/status', { ...body, repoId: 4242 })).status).toBe(404)
  })

  test('POST /api/commits/generate: accepted, duplicate, conflict, invalid and secret notes', async () => {
    const api = commitsApi()
    await api.scan()
    const accepted = await api.json('POST', '/api/commits/generate', {
      repoId: SOURCE.id,
      shas: shas(1, 2),
      note: 'perf'
    })
    expect(accepted).toMatchObject({
      status: 202,
      body: { ok: true, status: 'accepted', commitCount: 2, reactivated: false }
    })
    expect(api.wakes.enqueued).toBe(1)
    const job = must(api.h.store.getJob(Number(accepted.body.jobId)), 'digest job')
    expect(job).toMatchObject({ jobKind: 'commit_digest', prNumber: 0, digestNote: 'perf', baseBranch: 'main' })
    const dup = await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: shas(2, 1) })
    expect(dup).toMatchObject({ status: 200, body: { status: 'duplicate', jobId: job.id } })
    expect(api.wakes.duplicate).toBe(1)
    const overlap = await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: shas(2, 3) })
    expect(overlap).toMatchObject({ status: 409, body: { error: 'commits_already_queued', shas: shas(2) } })
    for (const bad of [['abc'], [], Array.from({ length: MAX_DIGEST_COMMITS + 1 }, (_, i) => csha(1_000 + i))]) {
      const invalid = await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: bad })
      expect(invalid).toMatchObject({ status: 422, body: { error: 'invalid_commit_shas' } })
    }
    const longNote = await api.json('POST', '/api/commits/generate', {
      repoId: SOURCE.id,
      shas: shas(4),
      note: 'n'.repeat(1001)
    })
    expect(longNote).toMatchObject({ status: 422, body: { error: 'invalid_note' } })
    const note = 'use ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    const secret = await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: shas(4), note })
    expect(secret).toMatchObject({ status: 422, body: { error: 'secret_detected' } })
    expect((await api.json('POST', '/api/commits/generate', { repoId: 4242, shas: shas(4) })).status).toBe(404)
  })

  test('generate bounds the SHA list before any SQL; job DTOs redact the PR title', async () => {
    const api = commitsApi()
    await api.scan()
    const lookups: number[] = []
    const store = api.h.store
    const original = store.getRepoCommitsByShas.bind(store)
    store.getRepoCommitsByShas = (repoId, wanted) => {
      lookups.push(wanted.length)
      return original(repoId, wanted)
    }
    const flood = Array.from({ length: 1400 }, (_, i) => csha(1000 + i))
    for (const bad of [flood, []]) {
      const res = await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: bad })
      expect(res).toMatchObject({ status: 422, body: { error: 'invalid_commit_shas' } })
    }
    expect(lookups).toEqual([])
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    const jobId = api.h.enqueue(1)
    store.driver.run('UPDATE jobs SET pr_title = :title WHERE id = :id', { title: `Rotate ${token}`, id: jobId })
    const dto = record(list((await api.json('GET', '/api/status')).body.recentJobs)[0])
    expect(String(dto.prTitle)).toContain('Rotate')
    expect(JSON.stringify(dto)).not.toContain(token)
  })

  test('job DTOs expose digest fields but never the raw note; digest retry conflicts map to 409', async () => {
    const api = commitsApi()
    await api.scan()
    const first = await api.json('POST', '/api/commits/generate', {
      repoId: SOURCE.id,
      shas: shas(1),
      note: 'secret-ish'
    })
    const jobId = Number(first.body.jobId)
    const status = await api.json('GET', '/api/status')
    const dto = record(list(status.body.recentJobs)[0])
    expect(dto).toMatchObject({ id: jobId, jobKind: 'commit_digest', commitShas: shas(1), hasDigestNote: true })
    expect(dto).toMatchObject({ externalWriteStarted: false })
    expect('digestNote' in dto).toBe(false)
    const claimed = api.h.claim()
    api.h.store.failJob(jobId, claimed.claimToken, api.h.clock.nowMs(), { code: 'X', message: 'boom' })
    await api.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: shas(1, 2) })
    const retry = await api.json('POST', `/api/jobs/${jobId}/retry`)
    expect(retry).toMatchObject({ status: 409, body: { ok: false, error: 'commits_already_queued', shas: shas(1) } })
    expect((await api.json('POST', '/api/jobs/9999/retry')).status).toBe(404)
  })
})

describe('POST /api/drafts/:id/polish', () => {
  const okPolish: typeof polishDraftMarkdown = async (_model, _llm, input) => ({
    body: `${input.body}\n\n(polished: ${input.instruction === undefined ? '-' : input.instruction})`,
    summary: `style=${input.stylePrompt === undefined ? 'none' : input.stylePrompt}`
  })

  test('returns the Editor suggestion with provider/model/effort and never commits', async () => {
    const fx = await createDraftFixture({ polishDraft: okPolish })
    fx.h.store.setSettingJson(
      AGENT_SETTINGS_KEY,
      JSON.stringify({ roles: { editor: { instructions: 'Be brief.' } } }),
      fx.h.clock.nowMs()
    )
    const writes = fx.h.gh.writes.length
    const res = await fx.json('POST', `/api/drafts/${fx.lifecycle.id}/polish`, {
      title: 'T',
      body: 'Body text',
      instruction: 'tighten'
    })
    expect(res).toMatchObject({
      status: 200,
      body: { ok: true, body: 'Body text\n\n(polished: tighten)', summary: 'style=Be brief.' }
    })
    expect(res.body).toMatchObject({ provider: 'openai', model: 'gpt-test', effort: null })
    expect(fx.h.gh.writes.length).toBe(writes)
  })

  test('instruction is trimmed; whitespace-only reaches the Editor as undefined', async () => {
    const seen: Array<string | undefined> = []
    const spy: typeof polishDraftMarkdown = async (model, llm, input) => {
      seen.push(input.instruction)
      return okPolish(model, llm, input)
    }
    const fx = await createDraftFixture({ polishDraft: spy })
    for (const instruction of [' \n\t ', '', '  tighten \n']) {
      const res = await fx.json('POST', `/api/drafts/${fx.lifecycle.id}/polish`, { title: 'T', body: 'B', instruction })
      expect(res.status).toBe(200)
    }
    expect(seen).toEqual([undefined, undefined, 'tighten'])
  })

  test('validation, secrets, missing draft, unusable editor and editor failures', async () => {
    const failing: typeof polishDraftMarkdown = async () => {
      throw new LlmSchemaValidationError('Editor dropped a heading')
    }
    const fx = await createDraftFixture({ polishDraft: failing })
    const path = `/api/drafts/${fx.lifecycle.id}/polish`
    expect((await fx.json('POST', path, { title: 'T' })).status).toBe(400)
    expect((await fx.json('POST', path, { title: 'T', body: 'B', instruction: 'x'.repeat(1001) })).status).toBe(400)
    const secret = await fx.json('POST', path, {
      title: 'T',
      body: 'B',
      instruction: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
    })
    expect(secret).toMatchObject({ status: 422, body: { error: 'secret_detected' } })
    expect((await fx.json('POST', '/api/drafts/9999/polish', { title: 'T', body: 'B' })).status).toBe(404)
    const failed = await fx.json('POST', path, { title: 'T', body: 'B' })
    expect(failed).toMatchObject({
      status: 502,
      body: { ok: false, error: 'polish_failed', code: 'LLM_SCHEMA_INVALID' }
    })
    fx.h.store.setSettingJson(
      AGENT_SETTINGS_KEY,
      JSON.stringify({ roles: { editor: { provider: 'anthropic' } } }),
      fx.h.clock.nowMs()
    )
    const unusable = await fx.json('POST', path, { title: 'T', body: 'B' })
    expect(unusable).toMatchObject({ status: 422, body: { ok: false, error: 'editor_not_configured' } })
  })
})
