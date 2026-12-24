import { randomUUID } from 'node:crypto'
import type { Clock } from '@/clock'
import type { BlogwriterStore } from '@/db/store'
import { classifyError, LeaseLostError, RateLimitError } from '@/errors'
import type { Logger } from '@/logger'
import type { ClaimedJob, JobRecord } from '@/types'

export type JobProcessor = (
  job: JobRecord,
  claimToken: string,
  signal: AbortSignal,
  markExternalWriteStarted: () => void
) => Promise<void>

export interface WorkerLoopOptions {
  readonly store: BlogwriterStore
  readonly clock: Clock
  readonly logger: Logger
  readonly process: JobProcessor
  readonly concurrency: number
  readonly leaseMs: number
  readonly workerId?: string
  readonly pollIntervalMs?: number
  readonly sweepIntervalMs?: number
  readonly heartbeatIntervalMs?: number
  readonly baseBackoffMs?: number
  readonly maxBackoffMs?: number
  /** `[0, 1)` source for backoff jitter (injectable for tests). */
  readonly random?: () => number
}

export interface WorkerLoop {
  start(): void
  /** Wakes the loop immediately (called after webhook ingress persisted a job). */
  notify(): void
  /** Stops claiming, waits up to `drainTimeoutMs`, then aborts and releases only pre-write jobs. */
  stop(drainTimeoutMs: number): Promise<void>
  readonly runningCount: () => number
  /** Resolves once the loop is idle (no in-flight jobs and no pending tick); test helper. */
  readonly idle: () => Promise<void>
}

interface RunningJob {
  readonly job: JobRecord
  readonly claimToken: string
  readonly controller: AbortController
  readonly state: { externalWriteStarted: boolean; detached: boolean }
  readonly done: Promise<void>
}

const ABORT_SETTLE_MS = 1_000

/** Resolves `true` when `work` settles within `ms`; the timer is always cleared. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  const timer: { id?: ReturnType<typeof setTimeout> } = {}
  const deadline = new Promise<false>((resolve) => {
    timer.id = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([work.then(() => true), deadline])
  } finally {
    clearTimeout(timer.id)
  }
}

const DEFAULTS = { poll: 5_000, sweep: 15_000, baseBackoff: 30_000, maxBackoff: 3_600_000 }

/**
 * Heartbeat cadence derived from the lease: a third of it (so two consecutive misses still leave slack), clamped to
 * `[1s, 30s]`. An explicit override must be positive and strictly shorter than the lease.
 */
export function resolveHeartbeatIntervalMs(leaseMs: number, override?: number): number {
  if (override === undefined) return Math.max(1_000, Math.min(30_000, Math.floor(leaseMs / 3)))
  if (!Number.isFinite(override) || override <= 0 || override >= leaseMs) {
    throw new RangeError(`heartbeatIntervalMs (${override}) must be > 0 and < leaseMs (${leaseMs})`)
  }
  return override
}

/** Exponential backoff (`base * 2^(attempts-1)`, capped) with +/-20% jitter; rate limits honour `retryAfterMs`. */
export function computeRetryDelayMs(
  attempts: number,
  error: unknown,
  opts: { readonly baseMs: number; readonly maxMs: number; readonly random: () => number }
): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 20))
  const raw = Math.min(opts.maxMs, opts.baseMs * 2 ** exponent)
  const jittered = Math.round(raw * (0.8 + 0.4 * opts.random()))
  return error instanceof RateLimitError ? Math.max(jittered, error.retryAfterMs) : jittered
}

export function createWorkerLoop(options: WorkerLoopOptions): WorkerLoop {
  const { store, clock, logger } = options
  const workerId = options.workerId === undefined ? `worker-${randomUUID()}` : options.workerId
  const heartbeatMs = resolveHeartbeatIntervalMs(options.leaseMs, options.heartbeatIntervalMs)
  const backoff = {
    baseMs: options.baseBackoffMs === undefined ? DEFAULTS.baseBackoff : options.baseBackoffMs,
    maxMs: options.maxBackoffMs === undefined ? DEFAULTS.maxBackoff : options.maxBackoffMs,
    random: options.random === undefined ? Math.random : options.random
  }
  const running = new Map<number, RunningJob>()
  const state = { started: false, stopping: false, ticking: false, again: false, lastSweepMs: -Infinity }
  const timers: { poll?: ReturnType<typeof setInterval> } = {}
  const idleWaiters: Array<() => void> = []

  const settleIdle = (): void => {
    if (running.size > 0 || state.ticking) return
    for (const resolve of idleWaiters.splice(0)) resolve()
  }

  const recordFailure = (run: RunningJob, error: unknown): void => {
    if (error instanceof LeaseLostError || run.state.detached) {
      logger.warn('job lease lost; abandoning attempt without touching the job row', { jobId: run.job.id })
      return
    }
    const info = classifyError(error)
    const now = clock.nowMs()
    try {
      if (info.retryable) {
        const delay = computeRetryDelayMs(run.job.attempts, error, backoff)
        // After an external write, an exhausted attempt gets ONE reconcile-only pass instead of dead-lettering
        // (the store applies it only when a lifecycle is attached and this is not already a reconcile pass).
        const outcome = store.scheduleRetryJob(run.job.id, run.claimToken, now, now + delay, info, {
          reconcileOnExhaustion: run.state.externalWriteStarted
        })
        logger.warn('job failed; retry scheduled', { jobId: run.job.id, code: info.code, delayMs: delay, outcome })
      } else {
        store.failJob(run.job.id, run.claimToken, now, info)
        logger.error('job failed permanently', { jobId: run.job.id, code: info.code, message: info.message })
      }
    } catch (storeError) {
      if (!(storeError instanceof LeaseLostError)) throw storeError
      logger.warn('lease lost while recording job failure', { jobId: run.job.id })
    }
  }

  const launch = ({ job, claimToken }: ClaimedJob): void => {
    const controller = new AbortController()
    const jobState = { externalWriteStarted: false, detached: false }
    /** Last gate before a GitHub mutation: refuses once detached/aborted, then flags the attempt as post-write. */
    const markExternalWriteStarted = (): void => {
      if (jobState.detached || controller.signal.aborted) throw new LeaseLostError('Job detached; refusing write')
      jobState.externalWriteStarted = true
    }
    const heartbeat = setInterval(() => {
      if (store.heartbeatJob(job.id, claimToken, clock.nowMs(), options.leaseMs)) return
      jobState.detached = true
      controller.abort(new LeaseLostError(`Heartbeat lost lease for job ${job.id}`))
    }, heartbeatMs)
    const run: RunningJob = {
      job,
      claimToken,
      controller,
      state: jobState,
      done: options
        .process(job, claimToken, controller.signal, markExternalWriteStarted)
        .then(
          () => undefined,
          (error: unknown) => recordFailure(run, error)
        )
        .catch((error: unknown) => logger.error('worker bookkeeping failed', { jobId: job.id, error }))
        .finally(() => {
          clearInterval(heartbeat)
          running.delete(job.id)
          if (!state.stopping) wake()
          settleIdle()
        })
    }
    running.set(job.id, run)
    logger.info('job claimed', { jobId: job.id, attempts: job.attempts, reconcileOnly: job.reconcileOnly })
  }

  const tick = (): void => {
    const now = clock.nowMs()
    const sweepMs = options.sweepIntervalMs === undefined ? DEFAULTS.sweep : options.sweepIntervalMs
    if (now - state.lastSweepMs >= sweepMs) {
      state.lastSweepMs = now
      const swept = store.reclaimExpiredLeases(now)
      if (swept.reclaimed + swept.reconcileOnly + swept.failed > 0)
        logger.info('expired leases reclaimed', { ...swept })
    }
    const claimMore = (): void => {
      if (state.stopping || running.size >= options.concurrency) return
      const claimed = store.claimNextJob(workerId, clock.nowMs(), options.leaseMs)
      if (claimed === null) return
      launch(claimed)
      claimMore()
    }
    claimMore()
  }

  const wake = (): void => {
    if (!state.started || state.stopping) return
    if (state.ticking) {
      state.again = true
      return
    }
    state.ticking = true
    queueMicrotask(() => {
      try {
        tick()
      } catch (error) {
        logger.error('worker tick failed', { error })
      } finally {
        state.ticking = false
        if (state.again) {
          state.again = false
          wake()
        }
        settleIdle()
      }
    })
  }

  const stop = async (drainTimeoutMs: number): Promise<void> => {
    state.stopping = true
    clearInterval(timers.poll)
    const drained = await settlesWithin(Promise.all([...running.values()].map((run) => run.done)), drainTimeoutMs)
    if (drained) return
    const remaining = [...running.values()]
    for (const run of remaining) {
      // Detach first so the aborted attempt never writes to the job row afterwards.
      run.state.detached = true
      run.controller.abort(new LeaseLostError('Worker shutting down'))
      if (run.state.externalWriteStarted) {
        logger.warn('shutdown: keeping lease after external write (crash recovery will reconcile)', {
          jobId: run.job.id
        })
      } else if (store.releaseJobOnShutdown(run.job.id, run.claimToken, clock.nowMs())) {
        logger.info('shutdown: released pre-write job', { jobId: run.job.id })
      }
    }
    await settlesWithin(Promise.all(remaining.map((run) => run.done)), ABORT_SETTLE_MS)
  }

  return {
    start: () => {
      if (state.started) return
      state.started = true
      timers.poll = setInterval(wake, options.pollIntervalMs === undefined ? DEFAULTS.poll : options.pollIntervalMs)
      wake()
    },
    notify: wake,
    stop,
    runningCount: () => running.size,
    idle: () =>
      new Promise<void>((resolve) => {
        idleWaiters.push(resolve)
        settleIdle()
      })
  }
}
