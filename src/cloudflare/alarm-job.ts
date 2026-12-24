import type { Clock } from '@/clock'
import { ABORT_GRACE_MS, WATCHDOG_SLACK_MS } from '@/cloudflare/env'
import type { BlogwriterStore } from '@/db/store'
import { classifyError, LeaseLostError, RetryableError } from '@/errors'
import type { Logger } from '@/logger'
import type { ProcessJobDeps, processJob } from '@/pipeline/process-job'
import type { ClaimedJob } from '@/types'
import { computeRetryDelayMs } from '@/worker/loop'

export interface AlarmJobDeps {
  readonly store: BlogwriterStore
  readonly clock: Clock
  readonly logger: Logger
  readonly leaseMs: number
  readonly heartbeatMs: number
  readonly deadlineMs: number
  readonly backoff: { readonly baseMs: number; readonly maxMs: number; readonly random: () => number }
  /** Initiates `ctx.storage.setAlarm(atMs)` synchronously (fire-and-log). */
  readonly armAt: (atMs: number) => void
  readonly run: typeof processJob
  /** Per-attempt pipeline deps (GitHub client bound to the attempt's abort signal). */
  readonly jobDeps: (signal: AbortSignal) => ProcessJobDeps
}

type JobState = { externalWriteStarted: boolean; detached: boolean }

/** Mirrors the Bun worker loop's failure bookkeeping. Never sleeps: retries (incl. rate limits) become alarms. */
function recordFailure(deps: AlarmJobDeps, claimed: ClaimedJob, jobState: JobState, error: unknown): void {
  const { store, clock, logger } = deps
  const { job, claimToken } = claimed
  if (error instanceof LeaseLostError || jobState.detached) {
    logger.warn('job lease lost; abandoning attempt without touching the job row', { jobId: job.id })
    return
  }
  const info = classifyError(error)
  const now = clock.nowMs()
  try {
    if (info.retryable) {
      const delay = computeRetryDelayMs(job.attempts, error, deps.backoff)
      // After an external write, an exhausted attempt gets ONE reconcile-only pass instead of dead-lettering.
      const outcome = store.scheduleRetryJob(job.id, claimToken, now, now + delay, info, {
        reconcileOnExhaustion: jobState.externalWriteStarted
      })
      logger.warn('job failed; retry scheduled', { jobId: job.id, code: info.code, delayMs: delay, outcome })
    } else {
      store.failJob(job.id, claimToken, now, info)
      logger.error('job failed permanently', { jobId: job.id, code: info.code, message: info.message })
    }
  } catch (storeError) {
    if (!(storeError instanceof LeaseLostError)) throw storeError
    logger.warn('lease lost while recording job failure', { jobId: job.id })
  }
}

/**
 * Runs one claimed job inside `alarm()`: a heartbeat that extends the lease AND advances the watchdog alarm in the
 * same turn, a hard wall-clock deadline (`RetryableError('JOB_TIMEOUT')`), and a bounded unwind after any abort.
 * Never throws for job failures (they are recorded on the job row).
 */
export async function runClaimedJob(deps: AlarmJobDeps, claimed: ClaimedJob): Promise<void> {
  const { store, clock, logger, leaseMs } = deps
  const { job, claimToken } = claimed
  const controller = new AbortController()
  const jobState: JobState = { externalWriteStarted: false, detached: false }
  const timers: Partial<Record<'heartbeat' | 'deadline' | 'grace', ReturnType<typeof setTimeout>>> = {}
  const stopHeartbeat = (): void => clearInterval(timers.heartbeat)
  /** Last gate before a GitHub mutation: refuses once detached/aborted, then flags the attempt as post-write. */
  const markExternalWriteStarted = (): void => {
    if (jobState.detached || controller.signal.aborted) throw new LeaseLostError('Job detached; refusing write')
    jobState.externalWriteStarted = true
  }
  timers.heartbeat = setInterval(() => {
    try {
      const at = clock.nowMs()
      if (store.heartbeatJob(job.id, claimToken, at, leaseMs)) {
        deps.armAt(at + leaseMs + WATCHDOG_SLACK_MS)
        return
      }
      jobState.detached = true
      stopHeartbeat()
      controller.abort(new LeaseLostError(`Heartbeat lost lease for job ${job.id}`))
    } catch (error) {
      logger.error('heartbeat failed', { jobId: job.id, error })
    }
  }, deps.heartbeatMs)
  timers.deadline = setTimeout(() => {
    // Stop extending the lease first, so a timed-out attempt can never keep the job.
    stopHeartbeat()
    controller.abort(new RetryableError('JOB_TIMEOUT', `Job ${job.id} exceeded ${deps.deadlineMs}ms`))
  }, deps.deadlineMs)
  // Once aborted, an attempt that ignores its signal is abandoned after ABORT_GRACE_MS.
  const abandoned = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => {
      timers.grace = setTimeout(() => reject(controller.signal.reason), ABORT_GRACE_MS)
    })
  })
  abandoned.catch(() => undefined)
  try {
    const work = deps.run(deps.jobDeps(controller.signal), job, claimToken, controller.signal, markExternalWriteStarted)
    work.catch(() => undefined)
    await Promise.race([work, abandoned])
  } catch (error) {
    // Prefer the abort reason (JOB_TIMEOUT / LeaseLostError) over whatever the unwinding code threw.
    recordFailure(deps, claimed, jobState, controller.signal.aborted ? controller.signal.reason : error)
  } finally {
    stopHeartbeat()
    clearTimeout(timers.deadline)
    clearTimeout(timers.grace)
    // A straggling continuation of an abandoned attempt must never pass the external-write gate again.
    jobState.detached = true
  }
}
