import type { SqliteDriver } from '@/db/driver'
import { affectedOneRow, toBindings } from '@/db/fence'
import {
  CLAIM_JOB,
  INSERT_DELIVERY,
  INSERT_JOB,
  RECLAIM_FAIL_EXHAUSTED,
  RECLAIM_RECONCILE_ONLY,
  RECLAIM_WITH_ATTEMPTS,
  SELECT_DIGESTED_COMMIT,
  SELECT_NEXT_CLAIMABLE,
  SELECT_NEXT_WAKE_AT,
  SWEEP_RELEASABLE_COMMITS
} from '@/db/job-sql'
import { isJobStatus, isLifecycleState, type JobRow, mapJobRow } from '@/db/rows'
import {
  type ClaimedJob,
  type EnqueueResult,
  type EnqueueWebhookInput,
  InvariantViolationError,
  type JobRecord,
  type JobStatus,
  type LifecycleState,
  type NewJobInput,
  type QueueStats,
  type ReclaimResult
} from '@/types'

export const DEFAULT_MAX_ATTEMPTS = 5
/** Upper bound of the operator note stored in `jobs.digest_note` (commit digests and manual replays). */
export const MAX_DIGEST_NOTE_CHARS = 1_000

type NormalizedJob = NewJobInput & { readonly maxAttempts: number; readonly digestNote: string | null }

const normalizeDigestNote = (note: string | null | undefined): string | null => {
  if (note === undefined || note === null) return null
  const trimmed = note.trim()
  if (trimmed.length > MAX_DIGEST_NOTE_CHARS) {
    throw new InvariantViolationError(`digestNote must be at most ${MAX_DIGEST_NOTE_CHARS} characters`)
  }
  return trimmed === '' ? null : trimmed
}

const normalizeJob = (job: NewJobInput): NormalizedJob => {
  const maxAttempts = job.maxAttempts === undefined ? DEFAULT_MAX_ATTEMPTS : job.maxAttempts
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 50) {
    throw new InvariantViolationError(`maxAttempts must be an integer in 1..50 (got ${maxAttempts})`)
  }
  if (!/^[0-9a-f]{40}$/i.test(job.mergeCommitSha)) {
    throw new InvariantViolationError(`Invalid merge commit SHA: ${job.mergeCommitSha}`)
  }
  const digestNote = normalizeDigestNote(job.digestNote)
  return { ...job, mergeCommitSha: job.mergeCommitSha.toLowerCase(), maxAttempts, digestNote }
}

const deliveryFacts = (input: EnqueueWebhookInput, job: NormalizedJob | null): Record<string, unknown> => {
  if (input.kind === 'ignored') {
    return {
      repoId: input.sourceRepoId,
      repoName: input.sourceRepoFullName,
      prNumber: input.prNumber,
      sha: input.mergeCommitSha,
      reason: input.reason
    }
  }
  if (job === null) throw new InvariantViolationError('accepted delivery without job')
  return { repoId: job.sourceRepoId, repoName: job.sourceRepoFullName, prNumber: job.prNumber, sha: job.mergeCommitSha }
}

/** Returns the new job id, or `0` when the PR merge triple already exists. */
const insertJob = (driver: SqliteDriver, deliveryId: string, nowMs: number, job: NormalizedJob): number => {
  const inserted = driver.get<{ id: number }>(
    INSERT_JOB,
    toBindings({
      repoId: job.sourceRepoId,
      repoName: job.sourceRepoFullName,
      prNumber: job.prNumber,
      sha: job.mergeCommitSha,
      deliveryId,
      prTitle: job.prTitle,
      prUrl: job.prUrl,
      baseBranch: job.baseBranch,
      mergedAt: job.mergedAtMs,
      maxAttempts: job.maxAttempts,
      digestNote: job.digestNote,
      now: nowMs
    })
  )
  return inserted === null ? 0 : inserted.id
}

export interface DigestedCommit {
  readonly status: 'queued' | 'written'
  readonly jobId: number
}

/** The `commit_digest` job (other than `exceptJobId`) that already queued / wrote `sha`, if any. */
export function findDigestedCommit(
  driver: SqliteDriver,
  sourceRepoId: number,
  sha: string,
  exceptJobId: number
): DigestedCommit | null {
  const row = driver.get<{ status: string; jobId: number }>(SELECT_DIGESTED_COMMIT, {
    repoId: sourceRepoId,
    sha: sha.toLowerCase(),
    jobId: exceptJobId
  })
  if (row === null) return null
  return { status: row.status === 'written' ? 'written' : 'queued', jobId: row.jobId }
}

const markDeliveryDuplicate = (driver: SqliteDriver, deliveryId: string, reason: string): void => {
  driver.run(`UPDATE webhook_deliveries SET status = 'duplicate', reason = :reason WHERE delivery_id = :deliveryId`, {
    deliveryId,
    reason
  })
}

/**
 * Single `BEGIN IMMEDIATE`: targeted `ON CONFLICT` dedup on `delivery_id`, then a merge commit already digested
 * (queued / written by a `commit_digest` job; never published twice), then the PR merge triple.
 */
export function enqueueWebhookDelivery(driver: SqliteDriver, input: EnqueueWebhookInput): EnqueueResult {
  return driver.transaction((): EnqueueResult => {
    const job = input.kind === 'accepted' ? normalizeJob(input.job) : null
    const recorded = affectedOneRow(driver, INSERT_DELIVERY, {
      reason: null,
      ...deliveryFacts(input, job),
      deliveryId: input.deliveryId,
      event: input.event,
      status: input.kind,
      receivedAt: input.receivedAtMs
    })
    if (!recorded) return { kind: 'duplicate', reason: 'duplicate_delivery_id' }
    if (input.kind === 'ignored') return { kind: 'ignored', reason: input.reason }
    if (job === null) throw new InvariantViolationError('accepted delivery without job')
    const digested = findDigestedCommit(driver, job.sourceRepoId, job.mergeCommitSha, 0)
    if (digested !== null) {
      markDeliveryDuplicate(driver, input.deliveryId, 'already_digested')
      return { kind: 'duplicate', reason: 'already_digested', jobId: digested.jobId }
    }
    const jobId = insertJob(driver, input.deliveryId, input.receivedAtMs, job)
    if (jobId === 0) {
      markDeliveryDuplicate(driver, input.deliveryId, 'duplicate_pr_merge')
      return { kind: 'duplicate', reason: 'duplicate_pr_merge' }
    }
    return { kind: 'accepted', jobId }
  })
}

/**
 * Steps 1a-1c of the reclaim protocol, atomically, followed by a self-healing sweep that releases `'queued'` commits
 * owned by dead-lettered jobs which never started an external write (an uncertain write keeps them locked).
 */
export function reclaimExpiredLeases(driver: SqliteDriver, nowMs: number): ReclaimResult {
  return driver.transaction((): ReclaimResult => {
    const params = { now: nowMs }
    const reclaimed = driver.run(RECLAIM_WITH_ATTEMPTS, params).changes
    const reconcileOnly = driver.run(RECLAIM_RECONCILE_ONLY, params).changes
    const failed = driver.run(RECLAIM_FAIL_EXHAUSTED, params).changes
    driver.run(SWEEP_RELEASABLE_COMMITS, params)
    return { reclaimed, reconcileOnly, failed }
  })
}

export function getJob(driver: SqliteDriver, jobId: number): JobRecord | null {
  const row = driver.get<JobRow>('SELECT * FROM jobs WHERE id = :jobId', { jobId })
  return row === null ? null : mapJobRow(row)
}

export function requireJob(driver: SqliteDriver, jobId: number): JobRecord {
  const job = getJob(driver, jobId)
  if (job === null) throw new InvariantViolationError(`Job ${jobId} not found`)
  return job
}

export interface ClaimRequest {
  readonly workerId: string
  readonly nowMs: number
  readonly leaseMs: number
  readonly claimToken: string
}

/** Atomic reclaim + strict per-repo FIFO selection + claim. */
export function claimNextJob(driver: SqliteDriver, request: ClaimRequest): ClaimedJob | null {
  const { workerId, nowMs, leaseMs, claimToken } = request
  if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new RangeError(`Invalid leaseMs: ${leaseMs}`)
  return driver.transaction((): ClaimedJob | null => {
    reclaimExpiredLeases(driver, nowMs)
    const next = driver.get<{ id: number }>(SELECT_NEXT_CLAIMABLE, { now: nowMs })
    if (next === null) return null
    const claimed = affectedOneRow(driver, CLAIM_JOB, {
      claimToken,
      workerId,
      leaseUntil: nowMs + leaseMs,
      now: nowMs,
      jobId: next.id
    })
    if (!claimed) throw new InvariantViolationError(`Failed to claim job ${next.id}`)
    return { job: requireJob(driver, next.id), claimToken }
  })
}

/**
 * FIFO-aware earliest wake-up time (see `SELECT_NEXT_WAKE_AT`), clamped to be no earlier than `nowMs` when given.
 * `null` means the queue has nothing scheduled.
 */
export function getNextWakeAtMs(driver: SqliteDriver, nowMs?: number): number | null {
  const row = driver.get<{ wake: number | null }>(SELECT_NEXT_WAKE_AT)
  const wake = row === null ? null : row.wake
  if (wake === null) return null
  return nowMs === undefined ? wake : Math.max(wake, nowMs)
}

export const DEFAULT_LIST_LIMIT = 50
export const MAX_LIST_LIMIT = 200

/** Clamps a page size to `1..MAX_LIST_LIMIT` (non-finite / missing -> `DEFAULT_LIST_LIMIT`). */
export const clampListLimit = (limit: number | undefined): number =>
  limit === undefined || !Number.isFinite(limit)
    ? DEFAULT_LIST_LIMIT
    : Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(limit)))

export interface ListJobsOptions {
  readonly status?: JobStatus
  readonly limit?: number
}

/** Most recent jobs first (`id DESC`), optionally filtered by status. */
export function listJobs(driver: SqliteDriver, options: ListJobsOptions = {}): readonly JobRecord[] {
  const limit = clampListLimit(options.limit)
  const rows =
    options.status === undefined
      ? driver.all<JobRow>('SELECT * FROM jobs ORDER BY id DESC LIMIT :limit', { limit })
      : driver.all<JobRow>('SELECT * FROM jobs WHERE status = :status ORDER BY id DESC LIMIT :limit', {
          status: options.status,
          limit
        })
  return rows.map(mapJobRow)
}

export function getQueueStats(driver: SqliteDriver): QueueStats {
  const jobs: Record<JobStatus, number> = { pending: 0, running: 0, completed: 0, failed: 0 }
  const lifecycles: Record<LifecycleState, number> = { reserving: 0, active: 0, frozen: 0, completed: 0, abandoned: 0 }
  const count = (sql: string) => driver.all<{ key: string; n: number }>(sql)
  for (const row of count('SELECT status AS key, COUNT(*) AS n FROM jobs GROUP BY status')) {
    if (isJobStatus(row.key)) jobs[row.key] = row.n
  }
  for (const row of count(
    'SELECT lifecycle_state AS key, COUNT(*) AS n FROM draft_lifecycles GROUP BY lifecycle_state'
  )) {
    if (isLifecycleState(row.key)) lifecycles[row.key] = row.n
  }
  return { jobs, lifecycles }
}

export function pruneOldDeliveries(driver: SqliteDriver, cutoffMs: number): number {
  return driver.run('DELETE FROM webhook_deliveries WHERE received_at < :cutoff', { cutoff: cutoffMs }).changes
}
