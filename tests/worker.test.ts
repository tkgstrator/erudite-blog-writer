import { describe, expect, test } from 'bun:test'
import { orElse } from '@tests/support'
import { createManualClock } from '@/clock'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import { MalformedDraftError, RateLimitError, RetryableError } from '@/errors'
import { createNoopLogger } from '@/logger'
import type { JobRecord } from '@/types'
import { computeRetryDelayMs, createWorkerLoop, type JobProcessor, resolveHeartbeatIntervalMs } from '@/worker/loop'

const LEASE = 120_000
const sha = (n: number): string => n.toString(16).padStart(40, '0')

interface Gate {
  readonly promise: Promise<void>
  readonly open: () => void
}

const gate = (): Gate => {
  const holder: { open: () => void } = { open: () => undefined }
  const promise = new Promise<void>((resolve) => {
    holder.open = resolve
  })
  return { promise, open: () => holder.open() }
}

const setup = (process: JobProcessor, overrides: { concurrency?: number; heartbeatIntervalMs?: number } = {}) => {
  const db = openDatabase(':memory:')
  const tokens = { n: 0 }
  const store = new BlogwriterStore(db, () => `t-${++tokens.n}`)
  const clock = createManualClock(1_000_000)
  const enqueue = (n: number, repoId = n, maxAttempts?: number): number => {
    const result = store.enqueueWebhookDelivery({
      kind: 'accepted',
      deliveryId: `d${n}`,
      event: 'pull_request',
      receivedAtMs: clock.nowMs(),
      job: {
        sourceRepoId: repoId,
        sourceRepoFullName: `o/r${repoId}`,
        prNumber: n,
        mergeCommitSha: sha(n),
        prTitle: 't',
        prUrl: 'u',
        baseBranch: 'main',
        mergedAtMs: n,
        ...(maxAttempts === undefined ? {} : { maxAttempts })
      }
    })
    if (result.kind !== 'accepted') throw new Error('enqueue failed')
    return result.jobId
  }
  const loop = createWorkerLoop({
    store,
    clock,
    logger: createNoopLogger(),
    process,
    concurrency: orElse(overrides.concurrency, 2),
    leaseMs: LEASE,
    pollIntervalMs: 60_000,
    heartbeatIntervalMs: orElse(overrides.heartbeatIntervalMs, 60_000),
    random: () => 0.5
  })
  const job = (id: number): JobRecord => {
    const record = store.getJob(id)
    if (record === null) throw new Error('missing job')
    return record
  }
  return { db, store, clock, enqueue, loop, job }
}

const until = async (predicate: () => boolean, timeoutMs = 1_000): Promise<void> => {
  const started = Date.now()
  const poll = async (): Promise<void> => {
    if (predicate()) return
    if (Date.now() - started > timeoutMs) throw new Error('condition not reached')
    await new Promise((resolve) => setTimeout(resolve, 2))
    return poll()
  }
  await poll()
}

describe('worker loop', () => {
  test('runs jobs, completes via processor and classifies failures', async () => {
    const outcomes: Record<number, () => Promise<void>> = {}
    const w = setup(async (job, claimToken) => {
      const run = outcomes[job.prNumber]
      if (run !== undefined) return run()
      w.store.completeJob(job.id, claimToken, w.clock.nowMs(), { prNumber: 1, commitOid: sha(1) })
    })
    outcomes[2] = async () => {
      throw new RetryableError('GITHUB_TRANSIENT', 'boom')
    }
    outcomes[3] = async () => {
      throw new MalformedDraftError('bad frontmatter')
    }
    outcomes[4] = async () => {
      throw new RateLimitError(7_200_000)
    }
    const ids = [1, 2, 3, 4].map((n) => w.enqueue(n))
    w.loop.start()
    await until(() => ids.every((id) => w.job(id).status !== 'running' && w.job(id).attempts === 1))
    await w.loop.idle()
    expect(w.job(ids[0]).status).toBe('completed')
    expect(w.job(ids[1])).toMatchObject({ status: 'pending', lastErrorCode: 'GITHUB_TRANSIENT' })
    expect(w.job(ids[1]).nextRunAtMs).toBe(w.clock.nowMs() + 30_000)
    expect(w.job(ids[2])).toMatchObject({ status: 'failed', lastErrorCode: 'MALFORMED_DRAFT' })
    expect(w.job(ids[3]).nextRunAtMs).toBe(w.clock.nowMs() + 7_200_000)
    await w.loop.stop(100)
  })

  test('heartbeat loss aborts the job and never overwrites the reclaimed row', async () => {
    const seen: { signal?: AbortSignal } = {}
    const w = setup(
      (_job, _token, signal) =>
        new Promise<void>((_resolve, reject) => {
          seen.signal = signal
          signal.addEventListener('abort', () => reject(new RetryableError('X', 'late failure after abort')))
        }),
      { heartbeatIntervalMs: 5 }
    )
    const id = w.enqueue(1)
    w.loop.start()
    await until(() => seen.signal !== undefined)
    // Another worker steals the job after the lease expired.
    w.clock.advance(LEASE + 1)
    w.store.reclaimExpiredLeases(w.clock.nowMs())
    const stolen = w.store.claimNextJob('other', w.clock.nowMs(), LEASE)
    expect(stolen?.job.id).toBe(id)
    await until(() => seen.signal?.aborted === true)
    await w.loop.idle()
    expect(w.job(id)).toMatchObject({ status: 'running', claimToken: stolen?.claimToken, lastErrorCode: null })
    await w.loop.stop(100)
  })

  test('graceful shutdown releases the pre-write job but keeps the lease of the post-write job', async () => {
    const hold = gate()
    const w = setup(async (job, _token, signal, markExternalWriteStarted) => {
      if (job.prNumber === 2) markExternalWriteStarted()
      await Promise.race([hold.promise, new Promise((_r, reject) => signal.addEventListener('abort', reject))])
    })
    const pre = w.enqueue(1)
    const post = w.enqueue(2)
    w.loop.start()
    await until(() => w.loop.runningCount() === 2)
    await w.loop.stop(20)
    expect(w.job(pre)).toMatchObject({ status: 'pending', claimToken: null, attempts: 0 })
    expect(w.job(post)).toMatchObject({ status: 'running', attempts: 1 })
    expect(w.job(post).claimToken).not.toBeNull()
    hold.open()
  })

  test('drains in-flight jobs that finish within the grace period and claims nothing new', async () => {
    const hold = gate()
    const w = setup(
      async (job, claimToken) => {
        await hold.promise
        w.store.completeJob(job.id, claimToken, w.clock.nowMs(), { prNumber: 1, commitOid: sha(1) })
      },
      { concurrency: 1 }
    )
    const first = w.enqueue(1)
    const second = w.enqueue(2)
    w.loop.start()
    await until(() => w.loop.runningCount() === 1)
    const stopping = w.loop.stop(1_000)
    hold.open()
    await stopping
    expect(w.job(first).status).toBe('completed')
    expect(w.job(second)).toMatchObject({ status: 'pending', attempts: 0 })
  })

  test('heartbeat interval derives from the lease (a third, clamped to [1s, 30s]); overrides must be < lease', () => {
    expect(resolveHeartbeatIntervalMs(30_000)).toBe(10_000)
    expect(resolveHeartbeatIntervalMs(120_000)).toBe(30_000)
    expect(resolveHeartbeatIntervalMs(3_600_000)).toBe(30_000)
    expect(resolveHeartbeatIntervalMs(1_500)).toBe(1_000)
    expect(resolveHeartbeatIntervalMs(30_000, 5)).toBe(5)
    expect(() => resolveHeartbeatIntervalMs(30_000, 30_000)).toThrow(RangeError)
    expect(() => resolveHeartbeatIntervalMs(30_000, 0)).toThrow(RangeError)
    const store = new BlogwriterStore(openDatabase(':memory:'))
    const base = { store, clock: createManualClock(0), logger: createNoopLogger(), process: async () => undefined }
    expect(() => createWorkerLoop({ ...base, concurrency: 1, leaseMs: 30_000, heartbeatIntervalMs: 45_000 })).toThrow(
      RangeError
    )
  })

  test('final-attempt transient failure after an external write schedules one reconcile_only pass', async () => {
    const w = setup(async (job, claimToken, _signal, markExternalWriteStarted) => {
      if (job.reconcileOnly) {
        w.store.completeJob(job.id, claimToken, w.clock.nowMs(), { prNumber: 9, commitOid: sha(9) })
        return
      }
      const reserved = w.store.reserveLifecycle(job.id, claimToken, w.clock.nowMs(), {
        sourceRepoId: job.sourceRepoId,
        sourceRepoFullName: job.sourceRepoFullName,
        baseOid: sha(900),
        branchName: `blogwriter/r${job.prNumber}-20260101-abcdef`,
        filePath: `blog/2026/01/r${job.prNumber}.md`
      })
      expect(reserved.ok).toBe(true)
      if (job.prNumber === 1) markExternalWriteStarted()
      throw new RetryableError('GITHUB_TRANSIENT', 'boom after write')
    })
    const wrote = w.enqueue(1, 1, 1)
    const preWrite = w.enqueue(2, 2, 1)
    w.loop.start()
    await until(() => w.job(wrote).status !== 'running' && w.job(preWrite).status !== 'running')
    await w.loop.idle()
    expect(w.job(wrote)).toMatchObject({ status: 'pending', reconcileOnly: true, attempts: 1 })
    expect(w.job(wrote).nextRunAtMs).toBe(w.clock.nowMs() + 30_000)
    expect(w.job(preWrite)).toMatchObject({ status: 'failed', reconcileOnly: false, lastErrorCode: 'GITHUB_TRANSIENT' })
    w.clock.advance(30_000)
    w.loop.notify()
    await until(() => w.job(wrote).status === 'completed')
    await w.loop.stop(100)
  })

  test('backoff grows exponentially with jitter and honours rate limits', () => {
    const opts = { baseMs: 1000, maxMs: 10_000, random: () => 0.5 }
    expect(computeRetryDelayMs(1, new Error('x'), opts)).toBe(1000)
    expect(computeRetryDelayMs(3, new Error('x'), opts)).toBe(4000)
    expect(computeRetryDelayMs(10, new Error('x'), opts)).toBe(10_000)
    expect(computeRetryDelayMs(1, new RateLimitError(60_000), opts)).toBe(60_000)
  })
})
