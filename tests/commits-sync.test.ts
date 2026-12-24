import { describe, expect, test } from 'bun:test'
import {
  type CommitApiScript,
  createCommitScript,
  csha,
  DAY,
  detail,
  file,
  item,
  withCommitApi
} from '@tests/commits-harness'
import { FakeGitHub, SOURCE } from '@tests/fake-github'
import { makeConfig } from '@tests/pipeline-harness'
import { must } from '@tests/support'
import { createManualClock } from '@/clock'
import { buildCommitDigestContext, topoSortCommits } from '@/commits/digest-context'
import { type CommitSyncStorePort, type SyncCommitsResult, syncRepoCommits } from '@/commits/sync-commits'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const REPO = `${SOURCE.owner}/${SOURCE.repo}`

const setup = (env: Record<string, string> = {}) => {
  const db = openDatabase(':memory:')
  const store = new BlogwriterStore(db)
  const clock = createManualClock(NOW)
  const script = createCommitScript()
  const gh = new FakeGitHub()
  const client = withCommitApi(gh.client(), script)
  const config = makeConfig(env)
  const sync = (overrides: { store?: CommitSyncStorePort; days?: number } = {}) =>
    syncRepoCommits(
      { config, client, store: overrides.store === undefined ? store : overrides.store, clock },
      { repoFullName: REPO, days: overrides.days }
    )
  return { db, store, clock, script, gh, sync }
}

/** Commits `from..to` (newest first), one per hour ending one hour before `NOW`. */
const history = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => to - index).map((n) =>
    item(n, { parent: n === 1 ? null : n - 1, at: NOW - (to - n + 1) * 3_600_000 })
  )

const ok = (result: SyncCommitsResult) => {
  if (!result.ok) throw new Error(`sync failed: ${result.reason}`)
  return result
}

const ahead = (script: CommitApiScript, commits: ReturnType<typeof history>) => {
  script.compare = () => ({ status: 'ahead', totalCommits: commits.length, commits: commits.toReversed() })
}

describe('syncRepoCommits', () => {
  test('initial listing caches the window and sets a full-coverage watermark', async () => {
    const s = setup()
    s.script.branch = history(1, 5)
    const result = ok(await s.sync())
    expect(result).toMatchObject({ mode: 'initial', branch: 'main', newCount: 5, truncated: false })
    expect(result.sync).toMatchObject({ latestSha: csha(5), oldestScannedAtMs: NOW - 30 * DAY })
    expect(s.script.listCalls[0]).toMatchObject({ sha: 'main', maxPages: 5 })
    expect(s.store.listRepoCommits({ sourceRepoId: SOURCE.id }).map((c) => c.sha)).toEqual([5, 4, 3, 2, 1].map(csha))
  })

  test('identical head: one Compare call, no listing', async () => {
    const s = setup()
    s.script.branch = history(1, 3)
    ok(await s.sync())
    s.script.compare = () => ({ status: 'identical', totalCommits: 0, commits: [] })
    const listed = s.script.listCalls.length
    const second = ok(await s.sync())
    expect(second).toMatchObject({ mode: 'identical', syncedCount: 0 })
    expect(s.script.compareCalls).toEqual([[csha(3), 'main']])
    expect(s.script.listCalls).toHaveLength(listed)
  })

  test('Compare ahead fast path appends new commits and advances the head', async () => {
    const s = setup()
    s.script.branch = history(1, 3)
    ok(await s.sync())
    const fresh = history(4, 6)
    s.script.branch = [...fresh, ...s.script.branch]
    ahead(s.script, fresh)
    s.clock.advance(1000)
    const result = ok(await s.sync())
    expect(result).toMatchObject({ mode: 'compare', newCount: 3, updatedCount: 0 })
    expect(result.sync.latestSha).toBe(csha(6))
    expect(s.store.listRepoCommits({ sourceRepoId: SOURCE.id })).toHaveLength(6)
  })

  test('force-push / diverged history resets coverage with a fresh listing', async () => {
    const s = setup()
    s.script.branch = history(1, 3)
    ok(await s.sync())
    // Rewritten branch: 1, 2, 7 (commit 3 was force-pushed away).
    s.script.branch = [item(7, { parent: 2, at: NOW - 1000 }), ...history(1, 2)]
    s.script.compare = () => ({ status: 'diverged', totalCommits: 1, commits: [] })
    s.clock.advance(1000)
    const result = ok(await s.sync())
    expect(result).toMatchObject({ mode: 'rewrite', newCount: 1 })
    expect(result.sync.latestSha).toBe(csha(7))
    expect(s.script.listCalls.at(-1)).toMatchObject({ maxPages: 4 })
  })

  test('more than 250 new commits also falls back to a reset listing', async () => {
    const s = setup()
    s.script.branch = history(1, 2)
    ok(await s.sync())
    s.script.compare = () => ({ status: 'ahead', totalCommits: 300, commits: history(3, 4).toReversed() })
    s.script.branch = history(1, 4)
    expect(ok(await s.sync())).toMatchObject({ mode: 'rewrite' })
  })

  test('a truncated listing never claims coverage it did not paginate', async () => {
    const s = setup()
    s.script.pageLimit = 1
    s.script.branch = Array.from({ length: 150 }, (_, i) => item(1000 - i, { at: NOW - (i + 1) * 60_000 }))
    const result = ok(await s.sync())
    expect(result.truncated).toBe(true)
    expect(result.syncedCount).toBe(100)
    const oldestListed = NOW - 100 * 60_000
    expect(result.sync.oldestScannedAtMs).toBe(oldestListed)
    expect(must(result.sync.oldestScannedAtMs)).toBeGreaterThan(NOW - 30 * DAY)
  })

  test('a lost watermark CAS still saves commits and reports the conflict', async () => {
    const s = setup()
    s.script.branch = history(1, 2)
    const racing: CommitSyncStorePort = {
      getRepoCommitSync: (id, branch) => s.store.getRepoCommitSync(id, branch),
      upsertSyncedCommits: (input) => s.store.upsertSyncedCommits(input),
      upsertCommitSyncCas: () => ({ updated: false }),
      getSettingJson: (key) => s.store.getSettingJson(key)
    }
    const result = ok(await s.sync({ store: racing }))
    expect(result.watermarkConflict).toBe(true)
    expect(s.store.listRepoCommits({ sourceRepoId: SOURCE.id })).toHaveLength(2)
    expect(s.store.getRepoCommitSync(SOURCE.id, 'main')).toBeNull()
  })

  test('policy and argument rejections never touch the commit API', async () => {
    const denied = setup({ DENIED_REPOS: REPO })
    expect(await denied.sync()).toEqual({ ok: false, reason: 'repo_denied' })
    const s = setup()
    expect(await s.sync({ days: 91 })).toEqual({ ok: false, reason: 'invalid_days' })
    s.gh.source.private = true
    expect(await s.sync()).toEqual({ ok: false, reason: 'private_repo_disabled' })
    expect([...denied.script.listCalls, ...s.script.listCalls]).toEqual([])
  })
})

describe('buildCommitDigestContext', () => {
  const job = {
    sourceRepoId: SOURCE.id,
    sourceRepoFullName: REPO,
    prTitle: 'digest',
    prUrl: 'https://github.com/owner/my-repo/commit/x',
    baseBranch: 'main',
    mergedAtMs: NOW,
    digestNote: '  focus on perf; token ghp_abcdefghijklmnopqrstuvwxyz0123456789  '
  }
  const chain = [item(1, { parent: 0 }), item(2), item(3)]

  test('topological order follows parent links even under clock skew', () => {
    const skewed = [item(3, { at: 1 }), item(1, { parent: 0, at: 3 }), item(2, { at: 2 })]
    expect(topoSortCommits(skewed).map((c) => c.sha)).toEqual([1, 2, 3].map(csha))
  })

  test('even an exact linear chain fetches per-commit details (Compare is never used)', async () => {
    const script = createCommitScript()
    script.compare = () => ({ status: 'ahead', totalCommits: 3, commits: chain, files: [file('x', '+x')] })
    chain.forEach((c) => {
      script.details.set(c.sha, detail(c, [file(`src/${c.sha.slice(-1)}.ts`, `+${c.sha.slice(-1)}`)]))
    })
    const client = withCommitApi(new FakeGitHub().client(), script)
    const built = await buildCommitDigestContext({ client }, job, chain.toReversed())
    expect(built.orderedShas).toEqual([1, 2, 3].map(csha))
    expect(script.compareCalls).toEqual([])
    expect(script.detailCalls.toSorted()).toEqual([1, 2, 3].map(csha))
    expect(built.context.patches.map((p) => p.path).toSorted()).toEqual(['src/1.ts', 'src/2.ts', 'src/3.ts'])
    expect(built.digestNote).toContain('focus on perf')
    expect(built.digestNote).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789')
  })

  test('an intermediate rename of a sensitive file stays tainted (Compare net diff would hide it)', async () => {
    const script = createCommitScript()
    const pair = [item(1, { parent: 0 }), item(2)]
    // Not caught by any secret pattern: only the `.env` origin of the path protects it.
    const secret = 'DB_PASSWORD=correct-horse-battery-staple'
    script.details.set(csha(1), detail(pair[0], [file('.env', `+${secret}`, { status: 'added' })]))
    const moved = file('settings.txt', '', { status: 'renamed', previousFilename: '.env' })
    script.details.set(csha(2), detail(pair[1], [moved, file('src/ok.ts', '+ok')]))
    // The `base..head` net diff shows a plain added file with the secret and no `previousFilename`.
    const netDiff = [file('settings.txt', `+${secret}`, { status: 'added' }), file('src/ok.ts', '+ok')]
    script.compare = () => ({ status: 'ahead', totalCommits: 2, commits: pair, files: netDiff })
    const client = withCommitApi(new FakeGitHub().client(), script)
    const built = await buildCommitDigestContext({ client }, job, pair)
    expect(script.compareCalls).toEqual([])
    expect(built.context.patches.map((p) => p.path)).toEqual(['src/ok.ts'])
    expect(JSON.stringify(built.context.patches)).not.toContain('correct-horse')
    expect(JSON.stringify(built.context)).not.toContain('correct-horse')
    expect(built.context.stats.omittedSensitiveFiles).toBeGreaterThanOrEqual(1)
  })

  test('a sensitive path stays tainted through a rename chain (no patch text ever reaches the LLM)', async () => {
    const script = createCommitScript()
    // Non-linear selection (commit 2 missing).
    const picked = [item(1, { parent: 0 }), item(3, { parent: 2 }), item(4)]
    script.details.set(csha(1), detail(picked[0], [file('.env', '+API_TOKEN=one')]))
    const renamed = file('config/app.txt', '+renamed', { status: 'renamed', previousFilename: '.env' })
    script.details.set(csha(3), detail(picked[1], [renamed]))
    script.details.set(csha(4), detail(picked[2], [file('config/app.txt', '+leaked-later'), file('ok.ts', '+ok')]))
    const client = withCommitApi(new FakeGitHub().client(), script)
    const built = await buildCommitDigestContext({ client }, job, picked)
    const text = JSON.stringify(built.context.patches)
    expect(text).not.toContain('leaked-later')
    expect(text).not.toContain('API_TOKEN')
    expect(built.context.patches.map((p) => p.path)).toEqual(['ok.ts'])
    expect(built.context.stats.omittedSensitiveFiles).toBeGreaterThanOrEqual(1)
  })
})
