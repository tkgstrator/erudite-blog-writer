import { claimCommitsForDigest } from '@/db/commit-digest-store'
import type { SqliteDriver } from '@/db/driver'
import { affectedOneRow, type FenceParams, JOB_FENCE, runFencedJobUpdate } from '@/db/fence'
import {
  MARK_DIGEST_COMMITS_WRITTEN,
  MARK_PR_COMMIT_WRITTEN,
  RELEASE_FAILED_JOB_COMMITS,
  RETRY_FAILED_JOB
} from '@/db/job-sql'
import { findDigestedCommit, getJob, requireJob } from '@/db/queue-store'
import {
  type CommitClaimConflictReason,
  InvariantViolationError,
  type JobErrorInfo,
  type JobRecord,
  type JobResult,
  type RetryScheduleOutcome
} from '@/types'

export type RetryFailedJobResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'not_found' | 'not_failed' }
  /** `shas`: the commits that actually conflict (not necessarily every commit of the job). */
  | { readonly ok: false; readonly reason: CommitClaimConflictReason; readonly shas: readonly string[] }

const MAX_ERROR_CODE_CHARS = 128
const MAX_ERROR_MESSAGE_CHARS = 2_000

const clipError = (error: JobErrorInfo): JobErrorInfo => ({
  code: error.code.slice(0, MAX_ERROR_CODE_CHARS),
  message: error.message.slice(0, MAX_ERROR_MESSAGE_CHARS)
})

const CLEAR_LEASE = 'claim_token = NULL, lease_owner = NULL, lease_until = NULL'

/** Extends the lease; returns `false` when the claim was lost (caller must abort the job). */
export function heartbeatJob(driver: SqliteDriver, fence: FenceParams, leaseMs: number): boolean {
  return affectedOneRow(
    driver,
    `UPDATE jobs SET lease_until = :leaseUntil, updated_at = :now WHERE ${JOB_FENCE} RETURNING 1 AS ok`,
    { ...fence, leaseUntil: fence.now + leaseMs }
  )
}

/** Releases a dead-lettered job's queued commits unless an external write may have happened (same transaction). */
const releaseFailedJobCommits = (driver: SqliteDriver, fence: FenceParams): void => {
  driver.run(RELEASE_FAILED_JOB_COMMITS, { jobId: fence.jobId, now: fence.now })
}

/**
 * Fenced external-write marker; MUST precede every article commit (`createCommitOnBranch`). Sticky: once set, a
 * dead-lettered `commit_digest` job keeps its commits `'queued'` so an overlapping digest can never double-publish.
 */
export function markJobExternalWriteStarted(driver: SqliteDriver, fence: FenceParams): void {
  runFencedJobUpdate(driver, 'external_write_started = 1, updated_at = :now', fence)
}

/**
 * Fenced reset of the marker, ONLY after a reconcile-only pass positively proved that nothing landed on GitHub
 * (`RECONCILE_NOTHING_LANDED`): the following dead-letter then releases the job's commits cleanly.
 */
export function clearJobExternalWriteStarted(driver: SqliteDriver, fence: FenceParams): void {
  runFencedJobUpdate(driver, 'external_write_started = 0, updated_at = :now', fence)
}

/** Completes the job and, atomically, marks its commits (digest) or its cached merge commit (PR) as written. */
export function completeJob(driver: SqliteDriver, fence: FenceParams, result: JobResult): void {
  driver.transaction(() => {
    runFencedJobUpdate(
      driver,
      `status = 'completed', result_pr_number = :prNumber, result_commit_oid = :commitOid,
       ${CLEAR_LEASE}, completed_at = :now, updated_at = :now`,
      { ...fence, prNumber: result.prNumber, commitOid: result.commitOid }
    )
    const params = { jobId: fence.jobId, now: fence.now }
    const kind = requireJob(driver, fence.jobId).jobKind
    driver.run(kind === 'commit_digest' ? MARK_DIGEST_COMMITS_WRITTEN : MARK_PR_COMMIT_WRITTEN, params)
  })
}

export interface RetryScheduleOptions {
  /** An external GitHub write started during this attempt (enables the final-attempt reconcile-only pass). */
  readonly reconcileOnExhaustion?: boolean
}

/** Final attempt + external write + attached lifecycle + not already a reconcile pass (binds `:reconcile`). */
const RECONCILE_ON_EXHAUSTION = `:reconcile = 1 AND reconcile_only = 0 AND attempts >= max_attempts
  AND lifecycle_id IS NOT NULL`

/**
 * Releases the claim for a later retry. Dead-letters when attempts are exhausted or on a reconcile-only pass,
 * except that an exhausted attempt which already wrote to GitHub (and attached a lifecycle) gets ONE bounded
 * reconcile-only pass instead (attempts stay at `max_attempts`; SQLite evaluates every SET against the old row).
 */
export function scheduleRetryJob(
  driver: SqliteDriver,
  fence: FenceParams,
  nextRunAt: number,
  error: JobErrorInfo,
  options: RetryScheduleOptions = {}
): RetryScheduleOutcome {
  return driver.transaction((): RetryScheduleOutcome => {
    runFencedJobUpdate(
      driver,
      `status = CASE
         WHEN ${RECONCILE_ON_EXHAUSTION} THEN 'pending'
         WHEN attempts >= max_attempts OR reconcile_only = 1 THEN 'failed'
         ELSE 'pending' END,
       reconcile_only = CASE WHEN ${RECONCILE_ON_EXHAUSTION} THEN 1 ELSE reconcile_only END,
       next_run_at = :nextRunAt, last_error_code = :code, last_error_message = :message,
       ${CLEAR_LEASE}, updated_at = :now`,
      {
        ...fence,
        nextRunAt: Math.max(nextRunAt, fence.now),
        reconcile: options.reconcileOnExhaustion === true,
        ...clipError(error)
      }
    )
    if (requireJob(driver, fence.jobId).status !== 'failed') return 'scheduled'
    releaseFailedJobCommits(driver, fence)
    return 'dead_lettered'
  })
}

export function failJob(driver: SqliteDriver, fence: FenceParams, error: JobErrorInfo): void {
  driver.transaction(() => {
    runFencedJobUpdate(
      driver,
      `status = 'failed', last_error_code = :code, last_error_message = :message, ${CLEAR_LEASE}, updated_at = :now`,
      { ...fence, ...clipError(error) }
    )
    releaseFailedJobCommits(driver, fence)
  })
}

/**
 * Graceful-shutdown release (only valid before any external write). The aborted attempt is refunded.
 * Returns `false` when the claim was already lost.
 */
export function releaseJobOnShutdown(driver: SqliteDriver, fence: FenceParams): boolean {
  return affectedOneRow(
    driver,
    `UPDATE jobs
     SET status = 'pending', next_run_at = :now,
         attempts = CASE WHEN reconcile_only = 0 AND attempts > 0 THEN attempts - 1 ELSE attempts END,
         ${CLEAR_LEASE}, updated_at = :now
     WHERE ${JOB_FENCE}
     RETURNING 1 AS ok`,
    fence
  )
}

/** A `'pr'` job whose merge commit a commit digest already queued / wrote must never publish it again. */
const prRetryConflict = (driver: SqliteDriver, job: JobRecord): RetryFailedJobResult | null => {
  const digested = findDigestedCommit(driver, job.sourceRepoId, job.mergeCommitSha, job.id)
  if (digested === null) return null
  const reason = digested.status === 'written' ? 'commits_already_written' : 'commits_already_queued'
  return { ok: false, reason, shas: [job.mergeCommitSha] }
}

/**
 * Operator retry of a dead-lettered job: resets attempts and the reconcile-only flag. A `commit_digest` job first
 * re-claims its commits (they may still be `'queued'` by this very job after an uncertain external write); a `'pr'`
 * job is refused when a commit digest already queued / wrote its merge commit.
 */
export function retryFailedJobDetailed(driver: SqliteDriver, jobId: number, nowMs: number): RetryFailedJobResult {
  return driver.transaction((): RetryFailedJobResult => {
    const job = getJob(driver, jobId)
    if (job === null) return { ok: false, reason: 'not_found' }
    if (job.status !== 'failed') return { ok: false, reason: 'not_failed' }
    if (job.jobKind === 'commit_digest') {
      const claim = { sourceRepoId: job.sourceRepoId, shas: job.commitShas, jobId, nowMs }
      const conflict = claimCommitsForDigest(driver, claim)
      if (conflict !== null) return { ok: false, reason: conflict.reason, shas: conflict.shas }
    } else {
      const conflict = prRetryConflict(driver, job)
      if (conflict !== null) return conflict
    }
    // Throwing (not returning) rolls back the commit claim above; unreachable while the read above holds.
    if (!affectedOneRow(driver, RETRY_FAILED_JOB, { jobId, now: nowMs })) {
      throw new InvariantViolationError(`Failed job ${jobId} changed inside its retry transaction`)
    }
    return { ok: true }
  })
}

/** Boolean convenience wrapper over `retryFailedJobDetailed`. */
export function retryFailedJob(driver: SqliteDriver, jobId: number, nowMs: number): boolean {
  return retryFailedJobDetailed(driver, jobId, nowMs).ok
}
