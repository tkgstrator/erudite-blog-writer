import * as digests from '@/db/commit-digest-store'
import * as commits from '@/db/commit-store'
import { resolveSqliteDriver, type SqliteDriver, type SqliteDriverSource } from '@/db/driver'
import { fenceParams } from '@/db/fence'
import * as jobs from '@/db/job-transitions'
import * as lifecycles from '@/db/lifecycle-store'
import * as queue from '@/db/queue-store'
import * as settings from '@/db/settings-store'
import type {
  AdoptLifecycleInput,
  ClaimedJob,
  DraftLifecycleRecord,
  EnqueueResult,
  EnqueueWebhookInput,
  JobErrorInfo,
  JobRecord,
  JobResult,
  JobStatus,
  LifecycleProgressUpdate,
  LifecycleState,
  ManualReplayInput,
  MergedPrRef,
  QueueStats,
  ReclaimResult,
  RepoCommitRecord,
  RepoCommitSyncRecord,
  ReserveLifecycleInput,
  ReserveLifecycleResult,
  RetryScheduleOutcome,
  SyncedRepoSummary
} from '@/types'

export type { EnqueueCommitDigestInput, EnqueueCommitDigestResult } from '@/db/commit-digest-store'
export { MAX_DIGEST_COMMITS } from '@/db/commit-digest-store'
export type {
  CommitSyncCasInput,
  CommitSyncWatermark,
  ListRepoCommitsQuery,
  UpdateRepoCommitStatusInput,
  UpdateRepoCommitStatusResult,
  UpsertSyncedCommitsInput,
  UpsertSyncedCommitsResult
} from '@/db/commit-store'
export type { SqliteDriver, SqliteDriverSource } from '@/db/driver'
export type { RetryFailedJobResult } from '@/db/job-transitions'
export { DEFAULT_MAX_ATTEMPTS, MAX_DIGEST_NOTE_CHARS } from '@/db/queue-store'
export type { StoredSettingJson } from '@/db/settings-store'

const randomUUID = (): string => crypto.randomUUID()

/** The caller's claim on an in-flight job (fences lifecycle transitions). */
export interface JobClaim {
  readonly jobId: number
  readonly claimToken: string
}

/**
 * SQLite-backed durable job queue and draft lifecycle state machine.
 * Every write on behalf of an in-flight job is fenced by `(jobId, claimToken, unexpired lease)` and throws
 * `LeaseLostError` (or returns `false` for heartbeat/release) when the fence no longer holds.
 */
export class BlogwriterStore {
  /** The runtime-agnostic SQLite port every query goes through. */
  readonly driver: SqliteDriver
  private readonly newClaimToken: () => string

  /** Accepts a `SqliteDriver`, or anything carrying one (e.g. the Bun database returned by `openDatabase`). */
  constructor(source: SqliteDriverSource, newClaimToken: () => string = randomUUID) {
    this.driver = resolveSqliteDriver(source)
    this.newClaimToken = newClaimToken
  }

  static fromDriver(driver: SqliteDriver, newClaimToken?: () => string): BlogwriterStore {
    return new BlogwriterStore(driver, newClaimToken)
  }

  enqueueWebhookDelivery(input: EnqueueWebhookInput): EnqueueResult {
    return queue.enqueueWebhookDelivery(this.driver, input)
  }

  /** CLI replay: idempotent on `(source_repo_id, pr_number, merge_commit_sha)`, audited as a synthetic delivery. */
  enqueueManualReplay(input: ManualReplayInput): EnqueueResult {
    return queue.enqueueWebhookDelivery(this.driver, {
      kind: 'accepted',
      deliveryId: `manual-replay-${randomUUID()}`,
      event: 'manual_replay',
      receivedAtMs: input.requestedAtMs,
      job: input.job
    })
  }

  reclaimExpiredLeases(nowMs: number): ReclaimResult {
    return queue.reclaimExpiredLeases(this.driver, nowMs)
  }

  claimNextJob(workerId: string, nowMs: number, leaseMs: number): ClaimedJob | null {
    return queue.claimNextJob(this.driver, { workerId, nowMs, leaseMs, claimToken: this.newClaimToken() })
  }

  heartbeatJob(jobId: number, claimToken: string, nowMs: number, leaseMs: number): boolean {
    return jobs.heartbeatJob(this.driver, fenceParams(jobId, claimToken, nowMs), leaseMs)
  }

  getJob(jobId: number): JobRecord | null {
    return queue.getJob(this.driver, jobId)
  }

  getActiveLifecycle(sourceRepoId: number): DraftLifecycleRecord | null {
    return lifecycles.getActiveLifecycle(this.driver, sourceRepoId)
  }

  getLifecycleById(id: number): DraftLifecycleRecord | null {
    return lifecycles.getLifecycleById(this.driver, id)
  }

  listLifecycles(states: readonly LifecycleState[]): readonly DraftLifecycleRecord[] {
    return lifecycles.listLifecycles(this.driver, states)
  }

  reserveLifecycle(
    jobId: number,
    claimToken: string,
    nowMs: number,
    input: ReserveLifecycleInput
  ): ReserveLifecycleResult {
    return lifecycles.reserveLifecycle(this.driver, fenceParams(jobId, claimToken, nowMs), input)
  }

  attachLifecycleToJob(jobId: number, claimToken: string, nowMs: number, lifecycleId: number): void {
    lifecycles.attachLifecycleToJob(this.driver, fenceParams(jobId, claimToken, nowMs), lifecycleId)
  }

  updateLifecycleBranch(
    jobId: number,
    claimToken: string,
    nowMs: number,
    lifecycleId: number,
    branchName: string
  ): void {
    lifecycles.updateLifecycleBranch(this.driver, fenceParams(jobId, claimToken, nowMs), lifecycleId, branchName)
  }

  adoptDiscoveredLifecycle(
    jobId: number,
    claimToken: string,
    nowMs: number,
    input: AdoptLifecycleInput
  ): DraftLifecycleRecord {
    return lifecycles.adoptDiscoveredLifecycle(this.driver, fenceParams(jobId, claimToken, nowMs), input)
  }

  activateLifecycle(
    jobId: number,
    claimToken: string,
    nowMs: number,
    lifecycleId: number,
    prNumber: number,
    statusCommentId: number | null,
    lastCommitOid: string,
    mergedPrs: readonly MergedPrRef[]
  ): void {
    const fence = fenceParams(jobId, claimToken, nowMs)
    lifecycles.activateLifecycle(this.driver, fence, lifecycleId, {
      prNumber,
      statusCommentId,
      lastCommitOid,
      mergedPrs
    })
  }

  updateLifecycleProgress(
    jobId: number,
    claimToken: string,
    nowMs: number,
    lifecycleId: number,
    updates: LifecycleProgressUpdate
  ): void {
    lifecycles.updateLifecycleProgress(this.driver, fenceParams(jobId, claimToken, nowMs), lifecycleId, updates)
  }

  /**
   * Lifecycle transition. Pass `claim` for every write on behalf of an in-flight job (fence + repo ownership are
   * verified atomically; throws `LeaseLostError` when the claim no longer holds). Omit it only for operator tools.
   */
  transitionLifecycleState(
    lifecycleId: number,
    allowedFrom: readonly LifecycleState[],
    toState: LifecycleState,
    nowMs: number,
    claim?: JobClaim
  ): boolean {
    const fence = claim === undefined ? undefined : fenceParams(claim.jobId, claim.claimToken, nowMs)
    return lifecycles.transitionLifecycleState(this.driver, lifecycleId, allowedFrom, toState, nowMs, fence)
  }

  completeJob(jobId: number, claimToken: string, nowMs: number, result: JobResult): void {
    jobs.completeJob(this.driver, fenceParams(jobId, claimToken, nowMs), result)
  }

  /**
   * Fenced retry scheduling. `reconcileOnExhaustion` (an external GitHub write already started in this attempt)
   * turns a final-attempt failure of a job with a lifecycle into ONE bounded reconcile-only pass.
   */
  scheduleRetryJob(
    jobId: number,
    claimToken: string,
    nowMs: number,
    nextRunAt: number,
    error: JobErrorInfo,
    options: jobs.RetryScheduleOptions = {}
  ): RetryScheduleOutcome {
    return jobs.scheduleRetryJob(this.driver, fenceParams(jobId, claimToken, nowMs), nextRunAt, error, options)
  }

  failJob(jobId: number, claimToken: string, nowMs: number, error: JobErrorInfo): void {
    jobs.failJob(this.driver, fenceParams(jobId, claimToken, nowMs), error)
  }

  releaseJobOnShutdown(jobId: number, claimToken: string, nowMs: number): boolean {
    return jobs.releaseJobOnShutdown(this.driver, fenceParams(jobId, claimToken, nowMs))
  }

  /** Fenced, sticky marker set immediately BEFORE an attempt's first external GitHub write. */
  markJobExternalWriteStarted(jobId: number, claimToken: string, nowMs: number): void {
    jobs.markJobExternalWriteStarted(this.driver, fenceParams(jobId, claimToken, nowMs))
  }

  clearJobExternalWriteStarted(jobId: number, claimToken: string, nowMs: number): void {
    jobs.clearJobExternalWriteStarted(this.driver, fenceParams(jobId, claimToken, nowMs))
  }

  retryFailedJob(jobId: number, nowMs: number): boolean {
    return jobs.retryFailedJob(this.driver, jobId, nowMs)
  }

  /** Operator retry with a typed reason (a `commit_digest` job re-claims its commits atomically). */
  retryFailedJobDetailed(jobId: number, nowMs: number): jobs.RetryFailedJobResult {
    return jobs.retryFailedJobDetailed(this.driver, jobId, nowMs)
  }

  // ─── Commit cache & digests ───────────────────────────────────────────────

  getRepoCommitSync(sourceRepoId: number, branchName: string): RepoCommitSyncRecord | null {
    return commits.getRepoCommitSync(this.driver, sourceRepoId, branchName)
  }

  listRepoCommitSyncs(sourceRepoId: number): readonly RepoCommitSyncRecord[] {
    return commits.listRepoCommitSyncs(this.driver, sourceRepoId)
  }

  findRepoCommitSyncsByName(fullName: string): readonly RepoCommitSyncRecord[] {
    return commits.findRepoCommitSyncsByName(this.driver, fullName)
  }

  listSyncedRepoSummaries(): readonly SyncedRepoSummary[] {
    return commits.listSyncedRepoSummaries(this.driver)
  }

  upsertSyncedCommits(input: commits.UpsertSyncedCommitsInput): commits.UpsertSyncedCommitsResult {
    return commits.upsertSyncedCommits(this.driver, input)
  }

  upsertCommitSyncCas(input: commits.CommitSyncCasInput): { readonly updated: boolean } {
    return commits.upsertCommitSyncCas(this.driver, input)
  }

  listRepoCommits(query: commits.ListRepoCommitsQuery): readonly RepoCommitRecord[] {
    return commits.listRepoCommits(this.driver, query)
  }

  getRepoCommitsByShas(sourceRepoId: number, shas: readonly string[]): readonly RepoCommitRecord[] {
    return commits.getRepoCommitsByShas(this.driver, sourceRepoId, shas)
  }

  updateRepoCommitStatus(input: commits.UpdateRepoCommitStatusInput): commits.UpdateRepoCommitStatusResult {
    return commits.updateRepoCommitStatus(this.driver, input)
  }

  enqueueCommitDigestJob(input: digests.EnqueueCommitDigestInput): digests.EnqueueCommitDigestResult {
    return digests.enqueueCommitDigestJob(this.driver, input, `commit-digest-${randomUUID()}`)
  }

  /** Most recent jobs first (`id DESC`), optionally filtered by status; `limit` is clamped to 1..200. */
  listJobs(options: { readonly status?: JobStatus; readonly limit?: number } = {}): readonly JobRecord[] {
    return queue.listJobs(this.driver, options)
  }

  listRecentJobs(limit?: number): readonly JobRecord[] {
    return queue.listJobs(this.driver, { limit })
  }

  /** Every lifecycle (optionally filtered by state), most recently updated first; `limit` (SQL) clamps to 1..200. */
  listAllLifecycles(states?: readonly LifecycleState[], limit?: number): readonly DraftLifecycleRecord[] {
    return lifecycles.listAllLifecycles(this.driver, states, limit)
  }

  /**
   * FIFO-aware earliest wake-up: head-of-line pending `next_run_at` per repository (jobs blocked behind an older
   * pending or running job are excluded) and running-job lease expiries; clamped to `>= nowMs`. `null` when idle.
   */
  getNextWakeAtMs(nowMs?: number): number | null {
    return queue.getNextWakeAtMs(this.driver, nowMs)
  }

  getSettingJson(key: string): settings.StoredSettingJson | null {
    return settings.getSettingJson(this.driver, key)
  }

  setSettingJson(key: string, valueJson: string, updatedAtMs: number): settings.StoredSettingJson {
    return settings.setSettingJson(this.driver, key, valueJson, updatedAtMs)
  }

  deleteSetting(key: string): boolean {
    return settings.deleteSetting(this.driver, key)
  }

  getQueueStats(): QueueStats {
    return queue.getQueueStats(this.driver)
  }

  pruneOldDeliveries(cutoffMs: number): number {
    return queue.pruneOldDeliveries(this.driver, cutoffMs)
  }
}
