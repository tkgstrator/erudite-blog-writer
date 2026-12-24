import { describe, expect, test } from 'bun:test'
import { createApiHarness } from '@tests/api-harness'
import { type CommitApiScript, createCommitScript, DAY, item, ownerRepo, withCommitApi } from '@tests/commits-harness'
import { BLOG, FakeGitHub } from '@tests/fake-github'
import { makeConfig } from '@tests/pipeline-harness'
import { list, record } from '@tests/support'
import { createManualClock } from '@/clock'
import {
  DEFAULT_OWNER_MAX_REPOS,
  type OwnerScanResponse,
  type OwnerScanResult,
  syncOwnerCommits
} from '@/commits/sync-owner'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import { GitHubNotFoundError } from '@/github/github-errors'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const HOUR = 3_600_000

/** `count` commits of repository `base` (SHAs `base+1..base+count`), newest first, one per hour before `now`. */
const commitsOf = (base: number, count: number, now: number) =>
  Array.from({ length: count }, (_, i) => base + count - i).map((n) =>
    item(n, { parent: n === base + 1 ? null : n - 1, at: now - (base + count - n + 1) * HOUR })
  )

/** `acme`: 9 repositories covering every skip rule (alpha, beta, edge and never are eligible). */
const seedAcme = (script: CommitApiScript, now: number) => {
  script.owners.set('acme', [
    ownerRepo('acme/alpha', { id: 201, pushedAtMs: now - HOUR }),
    ownerRepo('acme/beta', { id: 202, pushedAtMs: now - 2 * DAY, defaultBranch: 'develop' }),
    ownerRepo('acme/archived', { id: 203, pushedAtMs: now - HOUR, archived: true }),
    ownerRepo('acme/forked', { id: 204, pushedAtMs: now - HOUR, fork: true }),
    ownerRepo('acme/stale', { id: 205, pushedAtMs: now - 40 * DAY }),
    ownerRepo('acme/edge', { id: 206, pushedAtMs: now - 30.5 * DAY }),
    ownerRepo('acme/secret', { id: 207, pushedAtMs: now - HOUR, private: true }),
    ownerRepo('acme/denied', { id: 208, pushedAtMs: now - HOUR }),
    ownerRepo('acme/never', { id: 209, pushedAtMs: null })
  ])
  script.repoBranches.set('acme/alpha', commitsOf(1000, 3, now))
  script.repoBranches.set('acme/beta', commitsOf(2000, 2, now))
  script.repoBranches.set('acme/forked', commitsOf(4000, 1, now))
  script.repoBranches.set('acme/edge', commitsOf(6000, 1, now))
  script.repoBranches.set('acme/never', [])
}

const ACME_ENV = { ALLOWED_REPOS: 'acme/*', DENIED_REPOS: 'acme/denied' }

const setup = (env: Record<string, string> = ACME_ENV) => {
  const store = new BlogwriterStore(openDatabase(':memory:'))
  const clock = createManualClock(NOW)
  const script = createCommitScript()
  const client = withCommitApi(new FakeGitHub().client(), script)
  seedAcme(script, NOW)
  const deps = { config: makeConfig(env), client, store, clock }
  return { store, script, deps }
}

const ok = (result: OwnerScanResult): OwnerScanResponse => {
  if (!result.ok) throw new Error(`owner scan failed: ${result.reason}`)
  return result
}

describe('syncOwnerCommits', () => {
  test('scans eligible repositories newest-push first and caches their commits', async () => {
    const s = setup()
    const result = ok(await syncOwnerCommits(s.deps, { owner: 'acme' }))
    expect(result).toMatchObject({
      owner: 'acme',
      days: 30,
      discoveredRepos: 9,
      eligibleRepos: 4,
      skippedIdleRepos: 2,
      skippedPolicyRepos: 2,
      skippedForkRepos: 1,
      truncated: false
    })
    expect(result.repos.map((r) => r.repo)).toEqual(['acme/alpha', 'acme/beta', 'acme/edge', 'acme/never'])
    expect(result.repos[0]).toEqual({
      repo: 'acme/alpha',
      repoId: 201,
      branch: 'main',
      ok: true,
      syncedCount: 3,
      newCount: 3,
      updatedCount: 0,
      promotedWrittenCount: 0,
      truncated: false
    })
    expect(result.repos[1]).toMatchObject({ repoId: 202, branch: 'develop', newCount: 2 })
    expect(s.script.ownerCalls).toEqual(['acme'])
    expect(s.script.listedRepos).toEqual(['acme/alpha', 'acme/beta', 'acme/edge', 'acme/never'])
    const cached = s.store.listSyncedRepoSummaries().map((r) => [r.sourceRepoId, r.counts.unwritten])
    expect(cached.toSorted((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [201, 3],
      [202, 2],
      [206, 1],
      [209, 0]
    ])
  })

  test('includeForks scans forks; a narrower window turns more repositories idle', async () => {
    const forks = ok(await syncOwnerCommits(setup().deps, { owner: 'ACME', includeForks: true }))
    expect(forks).toMatchObject({ owner: 'ACME', eligibleRepos: 5, skippedForkRepos: 0 })
    expect(forks.repos.map((r) => r.repo)).toContain('acme/forked')
    const narrow = ok(await syncOwnerCommits(setup().deps, { owner: 'acme', days: 1 }))
    // Cut-off = days + 1: beta (pushed exactly 2 days ago) is kept, edge / stale are idle, never-pushed stays.
    expect(narrow).toMatchObject({ days: 1, eligibleRepos: 3, skippedIdleRepos: 3 })
    expect(narrow.repos.map((r) => r.repo)).toEqual(['acme/alpha', 'acme/beta', 'acme/never'])
  })

  test('skips the blog repository (self loop) and private repositories unless allowed', async () => {
    const s = setup({ ALLOWED_REPOS: `${BLOG.owner}/*` })
    s.script.owners.set(BLOG.owner.toLowerCase(), [
      ownerRepo(`${BLOG.owner}/${BLOG.repo}`, { id: BLOG.id, pushedAtMs: NOW - HOUR }),
      ownerRepo(`${BLOG.owner}/app`, { id: 301, pushedAtMs: NOW - HOUR }),
      ownerRepo(`${BLOG.owner}/private-app`, { id: 302, pushedAtMs: NOW - HOUR, private: true })
    ])
    const result = ok(await syncOwnerCommits(s.deps, { owner: BLOG.owner }))
    expect(result).toMatchObject({ discoveredRepos: 3, eligibleRepos: 1, skippedPolicyRepos: 2 })
    expect(result.repos.map((r) => r.repo)).toEqual([`${BLOG.owner}/app`])
  })

  test('one failing repository never aborts the batch', async () => {
    const s = setup()
    s.script.failingRepos.add('acme/beta')
    const result = ok(await syncOwnerCommits(s.deps, { owner: 'acme' }))
    expect(result.repos.map((r) => [r.repo, r.ok])).toEqual([
      ['acme/alpha', true],
      ['acme/beta', false],
      ['acme/edge', true],
      ['acme/never', true]
    ])
    expect(result.repos[1]).toMatchObject({ repoId: 202, branch: 'develop', syncedCount: 0, newCount: 0 })
    expect(result.repos[1]?.error).toBe('scan_failed')
    expect(result.repos[0]?.error).toBeUndefined()
  })

  test('maxRepos caps the batch and flags truncation; the default cap is 15', async () => {
    const capped = ok(await syncOwnerCommits(setup().deps, { owner: 'acme', maxRepos: 2 }))
    expect(capped).toMatchObject({ eligibleRepos: 4, truncated: true })
    expect(capped.repos.map((r) => r.repo)).toEqual(['acme/alpha', 'acme/beta'])
    const s = setup()
    const many = Array.from({ length: 17 }, (_, i) => ownerRepo(`acme/r${i}`, { id: 500 + i, pushedAtMs: NOW - i }))
    s.script.owners.set('acme', many)
    const result = ok(await syncOwnerCommits(s.deps, { owner: 'acme' }))
    expect(result).toMatchObject({ eligibleRepos: 17, truncated: true })
    expect(result.repos).toHaveLength(DEFAULT_OWNER_MAX_REPOS)
    expect(result.repos[0]?.repo).toBe('acme/r0')
  })

  test('rejects invalid input, propagates unknown owners and cancellation', async () => {
    const s = setup()
    expect(await syncOwnerCommits(s.deps, { owner: 'bad_owner' })).toEqual({ ok: false, reason: 'invalid_owner' })
    expect(await syncOwnerCommits(s.deps, { owner: 'acme/x' })).toEqual({ ok: false, reason: 'invalid_owner' })
    expect(await syncOwnerCommits(s.deps, { owner: 'acme', days: 91 })).toEqual({ ok: false, reason: 'invalid_days' })
    expect(s.script.ownerCalls).toHaveLength(0)
    await expect(syncOwnerCommits(s.deps, { owner: 'nobody' })).rejects.toBeInstanceOf(GitHubNotFoundError)
    const controller = new AbortController()
    controller.abort()
    await expect(syncOwnerCommits(s.deps, { owner: 'acme', signal: controller.signal })).rejects.toThrow()
    expect(s.script.listedRepos).toHaveLength(0)
  })
})

const ownerApi = (env: Record<string, string> = ACME_ENV) => {
  const script = createCommitScript()
  const api = createApiHarness({ env, githubClient: (h) => withCommitApi(h.gh.client(), script) })
  seedAcme(script, api.h.clock.nowMs())
  const scan = (body: unknown) => api.json('POST', '/api/commits/scan-owner', body)
  return { ...api, script, scan }
}

describe('POST /api/commits/scan-owner', () => {
  test('401 without the admin token', async () => {
    const api = ownerApi()
    const res = await api.call('POST', '/api/commits/scan-owner', { owner: 'acme' }, {})
    expect(res.status).toBe(401)
    expect(api.script.ownerCalls).toHaveLength(0)
  })

  test('400 on invalid owner / days / unknown fields; 404 on an unknown owner; 503 without the commit API', async () => {
    const api = ownerApi()
    for (const body of [{ owner: 'bad_owner' }, { owner: '-acme' }, { owner: 'a/b' }, { owner: 'acme', days: 0 }]) {
      expect(await api.scan(body)).toMatchObject({ status: 400, body: { ok: false, error: 'invalid_request' } })
    }
    expect((await api.scan({ owner: 'acme', extra: true })).status).toBe(400)
    expect((await api.scan({ owner: 'acme', includeForks: 'yes' })).status).toBe(400)
    expect(await api.scan({ owner: 'nobody' })).toMatchObject({
      status: 404,
      body: { ok: false, error: 'owner_not_found' }
    })
    const plain = createApiHarness()
    const res = await plain.json('POST', '/api/commits/scan-owner', { owner: 'acme' })
    expect(res).toMatchObject({ status: 503, body: { error: 'commit_api_unavailable' } })
  })

  test('200 returns the batch summary and populates the SQLite cache', async () => {
    const api = ownerApi()
    const res = await api.call('POST', '/api/commits/scan-owner', { owner: 'acme', days: 30 })
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = record(await res.json(), 'scan-owner body')
    expect(body).toMatchObject({
      ok: true,
      owner: 'acme',
      days: 30,
      discoveredRepos: 9,
      eligibleRepos: 4,
      skippedIdleRepos: 2,
      skippedPolicyRepos: 2,
      skippedForkRepos: 1,
      truncated: false
    })
    const scanned = list(body.repos)
    expect(scanned).toHaveLength(4)
    expect(scanned[0]).toEqual({
      repo: 'acme/alpha',
      repoId: 201,
      branch: 'main',
      ok: true,
      syncedCount: 3,
      newCount: 3,
      updatedCount: 0,
      promotedWrittenCount: 0,
      truncated: false
    })
    const repos = await api.json('GET', '/api/commits/repos')
    const names = list(repos.body.repos).map((r) => record(r).sourceRepoFullName)
    expect(names.map(String).toSorted()).toEqual(['acme/alpha', 'acme/beta', 'acme/edge', 'acme/never'])
    const alpha = await api.json('GET', '/api/commits?repoId=201')
    expect(list(alpha.body.commits)).toHaveLength(3)
  })

  test('includeForks reaches the scan', async () => {
    const api = ownerApi()
    const res = await api.scan({ owner: 'acme', includeForks: true })
    expect(res).toMatchObject({ status: 200, body: { eligibleRepos: 5, skippedForkRepos: 0 } })
  })
})
