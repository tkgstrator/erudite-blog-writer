import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accept, claim, LEASE, newJob, openDisk, openMemory, pragma, registerCleanup, sha } from '@tests/store-harness'
import { must } from '@tests/support'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore, MAX_DIGEST_NOTE_CHARS } from '@/db/store'
import { InvariantViolationError, type NewJobInput } from '@/types'

describe('durability pragmas', () => {
  test('on-disk database uses WAL + synchronous FULL on every connection', () => {
    const { dbs } = openDisk()
    for (const db of dbs) {
      expect(pragma(db, 'journal_mode')).toBe('wal')
      expect(pragma(db, 'synchronous')).toBe(2)
      expect(pragma(db, 'foreign_keys')).toBe(1)
      expect(pragma(db, 'busy_timeout')).toBe(5000)
      expect(pragma(db, 'user_version')).toBe(3)
    }
  })

  test('in-memory database still enforces FULL sync, foreign keys and the schema version', () => {
    const { dbs } = openMemory()
    expect(pragma(must(dbs[0], 'first database'), 'synchronous')).toBe(2)
    expect(pragma(must(dbs[0], 'first database'), 'foreign_keys')).toBe(1)
    expect(pragma(must(dbs[0], 'first database'), 'user_version')).toBe(3)
  })

  test('reopening an existing database is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blogwriter-reopen-'))
    registerCleanup(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'db.sqlite')
    const first = openDatabase(path)
    new BlogwriterStore(first).enqueueWebhookDelivery(accept('d1', newJob(1)))
    first.close()
    const second = openDatabase(path)
    registerCleanup(() => second.close())
    expect(new BlogwriterStore(second).getQueueStats().jobs.pending).toBe(1)
  })
})

describe.each([
  ['in-memory', openMemory],
  ['on-disk (two connections)', openDisk]
] as const)('BlogwriterStore [%s]', (_name, open) => {
  describe('enqueue dedup', () => {
    test('dedups on delivery_id and on (repo, pr, merge sha) without INSERT OR IGNORE', () => {
      const { a, b } = open()
      const first = a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      expect(first.kind).toBe('accepted')
      expect(b.enqueueWebhookDelivery(accept('d1', newJob(2)))).toEqual({
        kind: 'duplicate',
        reason: 'duplicate_delivery_id'
      })
      expect(b.enqueueWebhookDelivery(accept('d2', newJob(1)))).toEqual({
        kind: 'duplicate',
        reason: 'duplicate_pr_merge'
      })
      expect(a.getQueueStats().jobs.pending).toBe(1)
      // the redundant delivery stays audited, marked duplicate, and does not block a later redelivery either
      expect(a.enqueueWebhookDelivery(accept('d2', newJob(1))).kind).toBe('duplicate')
    })

    test('manual replay is idempotent on the merge triple and normalizes the SHA', () => {
      const { a, b } = open()
      const upper = { ...newJob(5), mergeCommitSha: sha(5).toUpperCase() }
      expect(a.enqueueWebhookDelivery(accept('d1', upper)).kind).toBe('accepted')
      expect(b.enqueueManualReplay({ job: newJob(5), requestedAtMs: 9 })).toEqual({
        kind: 'duplicate',
        reason: 'duplicate_pr_merge'
      })
      expect(a.enqueueManualReplay({ job: newJob(6), requestedAtMs: 9 }).kind).toBe('accepted')
      expect(b.getJob(1)?.mergeCommitSha).toBe(sha(5))
    })

    test('manual replay persists a trimmed note, stores blank as null and rejects an oversized one', () => {
      const { a, b } = open()
      const replay = (n: number, digestNote?: string | null) =>
        a.enqueueManualReplay({ job: newJob(n, { digestNote }), requestedAtMs: 9 })
      replay(1, '  背景を丁寧に \n')
      replay(2, ' \n ')
      replay(3, null)
      replay(4)
      replay(5, ` ${'n'.repeat(MAX_DIGEST_NOTE_CHARS)} `)
      expect([1, 2, 3, 4].map((id) => must(b.getJob(id), 'job').digestNote)).toEqual(['背景を丁寧に', null, null, null])
      expect(b.getJob(5)?.digestNote).toHaveLength(MAX_DIGEST_NOTE_CHARS)
      expect(() => replay(6, 'n'.repeat(MAX_DIGEST_NOTE_CHARS + 1))).toThrow(InvariantViolationError)
      expect(a.getQueueStats().jobs.pending).toBe(5)
    })

    test('ignored deliveries are audited but a later accepted re-delivery is re-evaluated (config change)', () => {
      const { a, b } = open()
      const ignored = {
        kind: 'ignored',
        deliveryId: 'd1',
        event: 'pull_request',
        receivedAtMs: 1,
        reason: 'repo_not_allowed'
      } as const
      expect(a.enqueueWebhookDelivery(ignored)).toEqual({ kind: 'ignored', reason: 'repo_not_allowed' })
      expect(a.getQueueStats().jobs.pending).toBe(0)
      expect(b.enqueueWebhookDelivery(accept('d1', newJob(1), 2)).kind).toBe('accepted')
      // once accepted, the delivery id is a hard duplicate (even for a different ignore verdict)
      expect(a.enqueueWebhookDelivery(ignored)).toEqual({ kind: 'duplicate', reason: 'duplicate_delivery_id' })
      expect(a.enqueueWebhookDelivery(accept('d1', newJob(1), 3)).kind).toBe('duplicate')
      expect(a.getQueueStats().jobs.pending).toBe(1)
    })

    test('surfaces real constraint errors and rolls the delivery row back', () => {
      const { a, b } = open()
      const broken: NewJobInput = Object.assign({}, newJob(1), { prTitle: undefined })
      expect(() => a.enqueueWebhookDelivery(accept('d1', broken))).toThrow(/NOT NULL/)
      expect(b.enqueueWebhookDelivery(accept('d1', newJob(1))).kind).toBe('accepted')
      expect(() => a.enqueueWebhookDelivery(accept('d9', { ...newJob(2), mergeCommitSha: 'zz' }))).toThrow(/SHA/)
      expect(() => a.enqueueWebhookDelivery(accept('d9', { ...newJob(2), maxAttempts: 0 }))).toThrow(/maxAttempts/)
    })

    test('prunes old deliveries by received_at', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('old', newJob(1), 10))
      a.enqueueWebhookDelivery(accept('new', newJob(2), 500))
      expect(a.pruneOldDeliveries(100)).toBe(1)
      expect(a.enqueueWebhookDelivery(accept('new', newJob(3), 600)).kind).toBe('duplicate')
    })
  })

  describe('strict per-repo FIFO', () => {
    test('the oldest merged job runs first regardless of arrival order', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d2', newJob(2)))
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      expect(claim(a, 5000).job.prNumber).toBe(1)
    })

    test('a running job blocks newer jobs of the same repo (across connections) but not other repos', () => {
      const { a, b } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      a.enqueueWebhookDelivery(accept('d2', newJob(2)))
      a.enqueueWebhookDelivery(accept('d3', newJob(3, { sourceRepoId: 2, sourceRepoFullName: 'owner/two' })))
      expect(claim(a, 5000).job.prNumber).toBe(1)
      const other = claim(b, 5000, 'w2')
      expect(other.job.sourceRepoId).toBe(2)
      expect(b.claimNextJob('w3', 5000, LEASE)).toBeNull()
      expect(a.claimNextJob('w3', 5000, LEASE)).toBeNull()
    })

    test('an older job in retry backoff blocks newer jobs until it runs', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      a.enqueueWebhookDelivery(accept('d2', newJob(2)))
      const first = claim(a, 5000)
      const outcome = a.scheduleRetryJob(first.job.id, first.claimToken, 6000, 20_000, { code: 'X', message: 'boom' })
      expect(outcome).toBe('scheduled')
      expect(a.claimNextJob('w', 10_000, LEASE)).toBeNull()
      expect(a.claimNextJob('w', 19_999, LEASE)).toBeNull()
      const retried = claim(a, 20_000)
      expect(retried.job).toMatchObject({ prNumber: 1, attempts: 2 })
      a.completeJob(retried.job.id, retried.claimToken, 21_000, { prNumber: 7, commitOid: sha(7) })
      expect(claim(a, 22_000).job.prNumber).toBe(2)
    })

    test('terminal failed jobs do not block newer jobs; failed retries dead-letter at max attempts', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 1 })))
      a.enqueueWebhookDelivery(accept('d2', newJob(2)))
      const first = claim(a, 5000)
      expect(
        a.scheduleRetryJob(first.job.id, first.claimToken, 6000, 7000, { code: 'E', message: 'x'.repeat(5000) })
      ).toBe('dead_lettered')
      expect(a.getJob(first.job.id)).toMatchObject({ status: 'failed', lastErrorCode: 'E' })
      expect(a.getJob(first.job.id)?.lastErrorMessage?.length).toBe(2000)
      expect(claim(a, 6000).job.prNumber).toBe(2)
    })

    test('failJob never blocks, and an operator retry resets attempts', () => {
      const { a } = open()
      a.enqueueWebhookDelivery(accept('d1', newJob(1)))
      a.enqueueWebhookDelivery(accept('d2', newJob(2)))
      const first = claim(a, 5000)
      a.failJob(first.job.id, first.claimToken, 5500, { code: 'FATAL', message: 'no' })
      expect(claim(a, 6000).job.prNumber).toBe(2)
      expect(a.retryFailedJob(first.job.id, 7000)).toBe(true)
      expect(a.retryFailedJob(first.job.id, 7000)).toBe(false)
      expect(a.getJob(first.job.id)).toMatchObject({ status: 'pending', attempts: 0, reconcileOnly: false })
    })
  })
})
