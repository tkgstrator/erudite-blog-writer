import { describe, expect, test } from 'bun:test'
import { FakeSqlStorage } from '@tests/cf-harness'
import { accept, claim, LEASE, newJob, openMemory, registerCleanup, reservation, sha } from '@tests/store-harness'
import { must } from '@tests/support'
import { createDurableObjectSqliteDriver } from '@/cloudflare/do-sqlite-driver'
import { commitDigestSha, MAX_DIGEST_COMMITS } from '@/db/commit-digest-store'
import type { SqliteDriver, SqlParams } from '@/db/driver'
import { migrateDriver } from '@/db/migrations'
import { compileNamedSql } from '@/db/named-sql'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import type { RepoCommitInput } from '@/types'

const REPO = { sourceRepoId: 1, sourceRepoFullName: 'owner/one', branchName: 'main' } as const
const csha = (n: number): string => sha(10_000 + n)

const commit = (n: number, shaOf: (n: number) => string = csha): RepoCommitInput => ({
  sha: shaOf(n).toUpperCase(),
  parentSha: null,
  parentCount: 1,
  messageHeadline: `commit ${n}`,
  messageBody: null,
  authorLogin: 'dev',
  authorName: 'Dev',
  committedAtMs: 1_000 * n,
  htmlUrl: `https://github.com/owner/one/commit/${shaOf(n)}`
})

const seed = (store: BlogwriterStore, ns: readonly number[], shaOf?: (n: number) => string) =>
  store.upsertSyncedCommits({ ...REPO, commits: ns.map((n) => commit(n, shaOf)), nowMs: 5 })

const digest = (store: BlogwriterStore, ns: readonly number[], at = 50_000) =>
  store.enqueueCommitDigestJob({ ...REPO, shas: ns.map(csha), note: '  focus  ', requestedAtMs: at })

const accepted = (result: ReturnType<typeof digest>): number => {
  if (result.kind !== 'accepted') throw new Error(`expected accepted, got ${JSON.stringify(result)}`)
  return result.jobId
}

const statuses = (store: BlogwriterStore, ns: readonly number[]) =>
  store.getRepoCommitsByShas(1, ns.map(csha)).map((row) => [row.status, row.jobId])

/** Wraps a driver and records the largest number of positional bindings any single statement used. */
const bindingSpy = (inner: SqliteDriver) => {
  const state = { max: 0 }
  const track = (sql: string): void => {
    state.max = Math.max(state.max, compileNamedSql(sql).paramNames.length)
  }
  const driver: SqliteDriver = {
    all: <Row>(sql: string, params?: SqlParams): Row[] => {
      track(sql)
      return inner.all<Row>(sql, params)
    },
    get: <Row>(sql: string, params?: SqlParams): Row | null => {
      track(sql)
      return inner.get<Row>(sql, params)
    },
    run: (sql, params) => {
      track(sql)
      return inner.run(sql, params)
    },
    exec: (sql) => inner.exec(sql),
    transaction: (fn) => inner.transaction(fn),
    isConstraintError: (error) => inner.isConstraintError(error)
  }
  return { driver, state }
}

describe('v3 schema', () => {
  test('queued commits require a job and unclaimed commits carry none', () => {
    const { a } = openMemory()
    seed(a, [1])
    const update = (sql: string) => () => a.driver.run(sql, { sha: csha(1) })
    expect(update("UPDATE repo_commits SET status = 'queued' WHERE sha = :sha")).toThrow(/constraint/i)
    a.enqueueWebhookDelivery(accept('d1', newJob(1)))
    expect(update('UPDATE repo_commits SET job_id = 1 WHERE sha = :sha')).toThrow(/constraint/i)
    expect(a.getJob(1)).toMatchObject({ jobKind: 'pr', commitShas: [], digestNote: null, externalWriteStarted: false })
  })
})

describe('commit sync persistence', () => {
  test('reports exact new/updated counts, never downgrades and promotes completed PR merges', () => {
    const { a } = openMemory()
    a.enqueueWebhookDelivery(accept('d7', newJob(7)))
    const pr = claim(a, 7_000)
    a.completeJob(pr.job.id, pr.claimToken, 7_001, { prNumber: 70, commitOid: sha(70) })
    expect(seed(a, [1, 2])).toEqual({ newCount: 2, updatedCount: 0, promotedWrittenCount: 0, syncUpdated: null })
    a.updateRepoCommitStatus({ sourceRepoId: 1, shas: [csha(2)], status: 'ignored', nowMs: 6 })
    const again = a.upsertSyncedCommits({ ...REPO, commits: [commit(1), commit(2), commit(7, sha)], nowMs: 9 })
    expect(again).toMatchObject({ newCount: 1, updatedCount: 2, promotedWrittenCount: 1 })
    expect(statuses(a, [1, 2])).toEqual([
      ['unwritten', null],
      ['ignored', null]
    ])
    expect(a.getRepoCommitsByShas(1, [sha(7)])[0]).toMatchObject({ status: 'written', jobId: pr.job.id })
  })

  test('watermark CAS never clobbers a newer scan', () => {
    const { a } = openMemory()
    const mark = (prev: number | null, prevSha: string | null, next: number) => ({
      latestSha: csha(next),
      oldestScannedAtMs: 1,
      lastSyncedAtMs: next,
      previousLatestSha: prevSha,
      previousLastSyncedAtMs: prev
    })
    expect(
      a.upsertSyncedCommits({ ...REPO, commits: [commit(1)], nowMs: 1, sync: mark(null, null, 1) }).syncUpdated
    ).toBe(true)
    expect(a.upsertCommitSyncCas({ ...REPO, ...mark(null, null, 2) }).updated).toBe(false)
    expect(a.upsertCommitSyncCas({ ...REPO, ...mark(1, csha(1), 3) }).updated).toBe(true)
    expect(a.upsertCommitSyncCas({ ...REPO, ...mark(1, csha(1), 4) }).updated).toBe(false)
    expect(a.getRepoCommitSync(1, 'main')).toMatchObject({ latestSha: csha(3), lastSyncedAtMs: 3 })
    expect(a.getRepoCommitSync(1, 'dev')).toBeNull()
    expect(a.findRepoCommitSyncsByName('OWNER/One').length).toBe(1)
    expect(a.listSyncedRepoSummaries()[0]?.counts).toEqual({ unwritten: 1, queued: 0, written: 0, ignored: 0 })
  })

  test('lists newest first with filters and clamped limit', () => {
    const { a } = openMemory()
    seed(a, [1, 2, 3])
    a.updateRepoCommitStatus({ sourceRepoId: 1, shas: [csha(3)], status: 'ignored', nowMs: 6 })
    const shas = (rows: readonly { sha: string }[]) => rows.map((row) => row.sha)
    expect(shas(a.listRepoCommits({ sourceRepoId: 1 }))).toEqual([csha(3), csha(2), csha(1)])
    expect(shas(a.listRepoCommits({ sourceRepoId: 1, status: 'unwritten', sinceMs: 1_500 }))).toEqual([csha(2)])
    expect(shas(a.listRepoCommits({ sourceRepoId: 1, branchName: 'dev' }))).toEqual([])
    expect(a.listRepoCommits({ sourceRepoId: 1, limit: 0 }).length).toBe(1)
  })
})

describe('commit digest enqueue', () => {
  test('claims commits atomically, dedupes and rejects every conflict class', () => {
    const { a } = openMemory()
    seed(a, [1, 2, 3, 4])
    seed(a, [5], sha)
    a.enqueueWebhookDelivery(accept('d5', newJob(5)))
    const jobId = accepted(digest(a, [2, 1]))
    expect(a.getJob(jobId)).toMatchObject({
      jobKind: 'commit_digest',
      prNumber: 0,
      mergeCommitSha: commitDigestSha([csha(1), csha(2)]),
      commitShas: [csha(1), csha(2)],
      digestNote: 'focus',
      mergedAtMs: 2_000,
      prTitle: `2 commits (${csha(1).slice(0, 7)}..${csha(2).slice(0, 7)}): commit 2`
    })
    expect(statuses(a, [1, 2])).toEqual([
      ['queued', jobId],
      ['queued', jobId]
    ])
    expect(digest(a, [1, 2])).toEqual({ kind: 'duplicate', reason: 'duplicate_commit_digest', jobId })
    expect(digest(a, [2, 3])).toEqual({ kind: 'conflict', reason: 'commits_already_queued', shas: [csha(2)] })
    expect(digest(a, [3, 99])).toEqual({ kind: 'conflict', reason: 'commits_missing', shas: [csha(99)] })
    const covered = a.enqueueCommitDigestJob({ ...REPO, shas: [sha(5)], note: null, requestedAtMs: 1 })
    expect(covered).toEqual({ kind: 'conflict', reason: 'commits_covered_by_pr', shas: [sha(5)] })
    expect(digest(a, [])).toEqual({ kind: 'invalid', reason: 'invalid_commit_shas' })
    const longNote = a.enqueueCommitDigestJob({ ...REPO, shas: [csha(3)], note: 'x'.repeat(1_001), requestedAtMs: 1 })
    expect(longNote).toEqual({ kind: 'invalid', reason: 'invalid_note' })
    expect(statuses(a, [3, 4])).toEqual([
      ['unwritten', null],
      ['unwritten', null]
    ])
    expect(a.updateRepoCommitStatus({ sourceRepoId: 1, shas: [csha(1)], status: 'ignored', nowMs: 1 })).toEqual({
      ok: false,
      reason: 'commits_status_locked',
      shas: [csha(1)]
    })
  })

  test('completion marks digest commits written with the lifecycle; PR completion promotes its merge commit', () => {
    const { a } = openMemory()
    seed(a, [1, 2])
    seed(a, [9], sha)
    const jobId = accepted(digest(a, [1, 2], 1_000))
    const run = claim(a, 60_000)
    expect(run.job.id).toBe(jobId)
    const reserved = a.reserveLifecycle(jobId, run.claimToken, 60_001, reservation(1))
    const lifecycleId = reserved.ok ? reserved.lifecycle.id : 0
    a.completeJob(jobId, run.claimToken, 60_002, { prNumber: 11, commitOid: sha(11) })
    expect(a.getRepoCommitsByShas(1, [csha(1), csha(2)]).map((row) => [row.status, row.lifecycleId])).toEqual([
      ['written', lifecycleId],
      ['written', lifecycleId]
    ])
    expect(digest(a, [1])).toEqual({ kind: 'conflict', reason: 'commits_already_written', shas: [csha(1)] })
    a.enqueueWebhookDelivery(accept('d9', newJob(9)))
    const pr = claim(a, 70_000)
    a.completeJob(pr.job.id, pr.claimToken, 70_001, { prNumber: 12, commitOid: sha(12) })
    expect(a.getRepoCommitsByShas(1, [sha(9)])[0]).toMatchObject({ status: 'written', jobId: pr.job.id })
  })
})

describe('failure, uncertain external writes and retry', () => {
  test('failJob releases commits only when no external write started', () => {
    const { a } = openMemory()
    seed(a, [1, 2, 3])
    const first = accepted(digest(a, [1]))
    const r1 = claim(a, 60_000)
    a.failJob(first, r1.claimToken, 60_001, { code: 'X', message: 'boom' })
    expect(statuses(a, [1])).toEqual([['unwritten', null]])
    const second = accepted(digest(a, [2, 3]))
    const r2 = claim(a, 61_000)
    a.markJobExternalWriteStarted(second, r2.claimToken, 61_001)
    a.failJob(second, r2.claimToken, 61_002, { code: 'X', message: 'boom' })
    expect(a.getJob(second)?.externalWriteStarted).toBe(true)
    expect(statuses(a, [2])).toEqual([['queued', second]])
    a.reclaimExpiredLeases(1_000_000)
    expect(digest(a, [3])).toEqual({ kind: 'conflict', reason: 'commits_already_queued', shas: [csha(3)] })
    expect(a.retryFailedJobDetailed(second, 62_000)).toEqual({ ok: true })
    expect(a.getJob(second)).toMatchObject({ status: 'pending', externalWriteStarted: true })
    expect(a.retryFailedJobDetailed(second, 62_000)).toEqual({ ok: false, reason: 'not_failed' })
    expect(a.retryFailedJobDetailed(999, 62_000)).toEqual({ ok: false, reason: 'not_found' })
  })

  test('a failed digest whose commits were re-claimed cannot be retried, without partial writes', () => {
    const { a } = openMemory()
    seed(a, [1, 2])
    const first = accepted(digest(a, [1, 2]))
    const r1 = claim(a, 60_000)
    a.failJob(first, r1.claimToken, 60_001, { code: 'X', message: 'boom' })
    const other = accepted(digest(a, [2]))
    expect(a.retryFailedJobDetailed(first, 61_000)).toEqual({
      ok: false,
      reason: 'commits_already_queued',
      shas: [csha(2)]
    })
    expect(a.retryFailedJob(first, 61_000)).toBe(false)
    expect(a.getJob(first)?.status).toBe('failed')
    expect(statuses(a, [1, 2])).toEqual([
      ['unwritten', null],
      ['queued', other]
    ])
  })

  test('re-enqueueing the same failed set reactivates the job in place', () => {
    const { a } = openMemory()
    seed(a, [1, 2])
    const first = accepted(digest(a, [1, 2]))
    const r1 = claim(a, 60_000)
    a.failJob(first, r1.claimToken, 60_001, { code: 'X', message: 'boom' })
    expect(digest(a, [2, 1], 70_000)).toEqual({ kind: 'accepted', jobId: first, commitCount: 2, reactivated: true })
    expect(a.getJob(first)).toMatchObject({ status: 'pending', attempts: 0, lastErrorCode: null })
  })

  test('dead-lettering via retry exhaustion and lease expiry releases commits', () => {
    const { a } = openMemory()
    seed(a, [1, 2])
    const one = accepted(
      a.enqueueCommitDigestJob({ ...REPO, shas: [csha(1)], note: null, requestedAtMs: 1, maxAttempts: 1 })
    )
    const r1 = claim(a, 60_000)
    expect(a.scheduleRetryJob(one, r1.claimToken, 60_001, 61_000, { code: 'X', message: 'boom' })).toBe('dead_lettered')
    expect(statuses(a, [1])).toEqual([['unwritten', null]])
    const two = accepted(
      a.enqueueCommitDigestJob({ ...REPO, shas: [csha(2)], note: null, requestedAtMs: 1, maxAttempts: 1 })
    )
    claim(a, 70_000)
    expect(a.reclaimExpiredLeases(70_000 + LEASE).failed).toBe(1)
    expect(a.getJob(two)?.status).toBe('failed')
    expect(statuses(a, [2])).toEqual([['unwritten', null]])
  })
})

describe('uncertain external writes keep commits locked on every dead-letter path', () => {
  const single = (store: BlogwriterStore, n: number) =>
    accepted(store.enqueueCommitDigestJob({ ...REPO, shas: [csha(n)], note: null, requestedAtMs: 1, maxAttempts: 1 }))

  test('scheduleRetryJob dead-letter and lease-expiry reclaim', () => {
    const { a } = openMemory()
    seed(a, [1, 2])
    const one = single(a, 1)
    const r1 = claim(a, 60_000)
    a.markJobExternalWriteStarted(one, r1.claimToken, 60_001)
    expect(a.scheduleRetryJob(one, r1.claimToken, 60_002, 61_000, { code: 'X', message: 'boom' })).toBe('dead_lettered')
    expect(statuses(a, [1])).toEqual([['queued', one]])
    const two = single(a, 2)
    const r2 = claim(a, 70_000)
    a.markJobExternalWriteStarted(two, r2.claimToken, 70_001)
    expect(a.reclaimExpiredLeases(70_000 + LEASE).failed).toBe(1)
    expect(a.getJob(two)?.status).toBe('failed')
    expect(statuses(a, [2])).toEqual([['queued', two]])
  })

  test('the reclaim sweep releases orphaned queued rows of releasable failed jobs', () => {
    const { a } = openMemory()
    seed(a, [1])
    const one = single(a, 1)
    a.driver.run("UPDATE jobs SET status = 'failed' WHERE id = :id", { id: one })
    expect(statuses(a, [1])).toEqual([['queued', one]])
    a.reclaimExpiredLeases(100)
    expect(statuses(a, [1])).toEqual([['unwritten', null]])
  })
})

describe('Durable Object parameter discipline', () => {
  test('every statement stays within 100 bindings for 150-commit scans and 100-SHA updates', () => {
    const db = openDatabase(':memory:')
    registerCleanup(() => db.close())
    const { driver, state } = bindingSpy(db.sqliteDriver)
    const store = BlogwriterStore.fromDriver(driver)
    const ns = Array.from({ length: 150 }, (_, index) => index + 1)
    expect(seed(store, ns).newCount).toBe(150)
    const hundred = ns.slice(0, 100).map(csha)
    expect(store.updateRepoCommitStatus({ sourceRepoId: 1, shas: hundred, status: 'ignored', nowMs: 9 })).toEqual({
      ok: true,
      updatedCount: 100
    })
    expect(store.getRepoCommitsByShas(1, ns.map(csha)).length).toBe(150)
    expect(seed(store, ns)).toMatchObject({ newCount: 0, updatedCount: 150 })
    expect(state.max).toBeGreaterThan(0)
    expect(state.max).toBeLessThanOrEqual(100)
  })

  test('a digest of exactly MAX_DIGEST_COMMITS SHAs stays within 100 bindings and MAX + 1 is rejected', () => {
    const db = openDatabase(':memory:')
    registerCleanup(() => db.close())
    const { driver, state } = bindingSpy(db.sqliteDriver)
    const store = BlogwriterStore.fromDriver(driver)
    const ns = Array.from({ length: MAX_DIGEST_COMMITS + 1 }, (_, index) => index + 1)
    seed(store, ns)
    expect(digest(store, ns)).toEqual({ kind: 'invalid', reason: 'invalid_commit_shas' })
    const jobId = accepted(digest(store, ns.slice(0, MAX_DIGEST_COMMITS)))
    expect(
      statuses(store, ns.slice(0, MAX_DIGEST_COMMITS)).every(([status, job]) => status === 'queued' && job === jobId)
    ).toBe(true)
    expect(statuses(store, [MAX_DIGEST_COMMITS + 1])).toEqual([['unwritten', null]])
    expect(state.max).toBeGreaterThan(0)
    expect(state.max).toBeLessThanOrEqual(100)
  })

  test('the full digest lifecycle runs on the Durable Object SqlStorage driver', () => {
    const storage = new FakeSqlStorage()
    registerCleanup(() => storage.close())
    const driver = createDurableObjectSqliteDriver(storage)
    migrateDriver(driver)
    const store = BlogwriterStore.fromDriver(driver, () => 'do-token')
    seed(store, [1, 2, 3])
    const jobId = accepted(digest(store, [1, 2, 3]))
    const run = must(store.claimNextJob('do', 60_000, LEASE), 'claimed digest')
    store.failJob(jobId, run.claimToken, 60_001, { code: 'X', message: 'boom' })
    expect(store.retryFailedJobDetailed(jobId, 61_000)).toEqual({ ok: true })
    const again = must(store.claimNextJob('do', 62_000, LEASE), 'claimed retry')
    store.completeJob(jobId, again.claimToken, 62_001, { prNumber: 1, commitOid: sha(1) })
    expect(statuses(store, [1, 2, 3]).map(([status]) => status)).toEqual(['written', 'written', 'written'])
  })
})
