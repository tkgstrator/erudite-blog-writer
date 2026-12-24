export type { EnqueueCommitDigestInput, EnqueueCommitDigestResult } from '@/db/commit-digest-store'
export type { RetryFailedJobResult } from '@/db/job-transitions'
export * from '@/errors'

// ─── Core enums ─────────────────────────────────────────────────────────────

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LifecycleState = 'reserving' | 'active' | 'frozen' | 'completed' | 'abandoned'

export type JobStatus = 'pending' | 'running' | 'completed' | 'failed'

export type GitHubScope = 'source' | 'blog'

export const LIFECYCLE_STATES: readonly LifecycleState[] = ['reserving', 'active', 'frozen', 'completed', 'abandoned']

export const JOB_STATUSES: readonly JobStatus[] = ['pending', 'running', 'completed', 'failed']

/** `'commit_digest'`: an operator-selected set of cached commits (`pr_number = 0`). */
export type JobKind = 'pr' | 'commit_digest'
export const JOB_KINDS: readonly JobKind[] = ['pr', 'commit_digest']
export type RepoCommitStatus = 'unwritten' | 'queued' | 'written' | 'ignored'
export const REPO_COMMIT_STATUSES: readonly RepoCommitStatus[] = ['unwritten', 'queued', 'written', 'ignored']

// ─── Persistence records ────────────────────────────────────────────────────

/** A source PR incorporated into a draft (serialized into `draft_lifecycles.merged_prs_json`). */
export interface MergedPrRef {
  readonly number: number
  /** Merge commit SHA (full or 12-char short form). */
  readonly sha: string
  readonly title?: string
}

export interface JobRecord {
  readonly id: number
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly prNumber: number
  readonly mergeCommitSha: string
  readonly deliveryId: string
  readonly prTitle: string
  readonly prUrl: string
  readonly baseBranch: string
  readonly mergedAtMs: number
  readonly status: JobStatus
  readonly attempts: number
  readonly maxAttempts: number
  readonly reconcileOnly: boolean
  readonly nextRunAtMs: number
  readonly claimToken: string | null
  readonly leaseOwner: string | null
  readonly leaseUntilMs: number | null
  readonly lifecycleId: number | null
  readonly resultPrNumber: number | null
  readonly resultCommitOid: string | null
  readonly lastErrorCode: string | null
  readonly lastErrorMessage: string | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly completedAtMs: number | null
  readonly jobKind: JobKind
  /** `commit_digest` only (else `[]` / `null`): lowercase SHAs oldest -> newest, operator focus note. */
  readonly commitShas: readonly string[]
  readonly digestNote: string | null
  /** Sticky: an attempt may have written to GitHub (its queued digest commits are never auto-released). */
  readonly externalWriteStarted: boolean
}

/** A source-repository commit as fetched from GitHub (status fields are owned by the store). */
export interface RepoCommitInput {
  readonly sha: string
  readonly parentSha: string | null
  readonly parentCount: number
  readonly messageHeadline: string
  readonly messageBody: string | null
  readonly authorLogin: string | null
  readonly authorName: string
  readonly committedAtMs: number
  readonly htmlUrl: string
}

export interface RepoCommitRecord extends RepoCommitInput {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string // branch on which the commit was first cached
  readonly status: RepoCommitStatus
  readonly jobId: number | null
  readonly lifecycleId: number | null
  readonly fetchedAtMs: number
  readonly updatedAtMs: number
}

/** Incremental scan watermark per `(sourceRepoId, branchName)`. */
export interface RepoCommitSyncRecord {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
  readonly latestSha: string | null
  readonly oldestScannedAtMs: number | null
  readonly lastSyncedAtMs: number
}

export interface SyncedRepoSummary extends RepoCommitSyncRecord {
  readonly counts: Readonly<Record<RepoCommitStatus, number>> // across every cached commit of the repository
}

export type CommitClaimConflictReason =
  'commits_missing' | 'commits_covered_by_pr' | 'commits_already_queued' | 'commits_already_written'

export interface DraftLifecycleRecord {
  readonly id: number
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly lifecycleState: LifecycleState
  readonly baseOid: string
  readonly branchName: string
  readonly filePath: string
  readonly prNumber: number | null
  readonly statusCommentId: number | null
  readonly lastCommitOid: string | null
  readonly mergedPrs: readonly MergedPrRef[]
  readonly createdAtMs: number
  readonly updatedAtMs: number
}

export interface QueueStats {
  readonly jobs: Readonly<Record<JobStatus, number>>
  readonly lifecycles: Readonly<Record<LifecycleState, number>>
}

// ─── Store inputs / outputs ─────────────────────────────────────────────────

/** Immutable facts about a merged source PR used to enqueue a job. */
export interface NewJobInput {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly prNumber: number
  readonly mergeCommitSha: string
  readonly prTitle: string
  readonly prUrl: string
  readonly baseBranch: string
  readonly mergedAtMs: number
  readonly maxAttempts?: number
  /** Operator focus note of a manual replay (trimmed; blank -> `null`; at most `MAX_DIGEST_NOTE_CHARS`). */
  readonly digestNote?: string | null
}

interface WebhookDeliveryBase {
  readonly deliveryId: string
  readonly event: string
  readonly receivedAtMs: number
}

export type EnqueueWebhookInput =
  | (WebhookDeliveryBase & { readonly kind: 'accepted'; readonly job: NewJobInput })
  | (WebhookDeliveryBase & {
      readonly kind: 'ignored'
      readonly reason: string
      readonly sourceRepoId?: number | null
      readonly sourceRepoFullName?: string | null
      readonly prNumber?: number | null
      readonly mergeCommitSha?: string | null
    })

export interface ManualReplayInput {
  readonly job: NewJobInput
  readonly requestedAtMs: number
}

export type EnqueueResult =
  | { readonly kind: 'accepted'; readonly jobId: number }
  | { readonly kind: 'duplicate'; readonly reason: 'duplicate_delivery_id' | 'duplicate_pr_merge' }
  /** The merge commit is already queued / written by commit digest `jobId` (never published twice). */
  | { readonly kind: 'duplicate'; readonly reason: 'already_digested'; readonly jobId: number }
  | { readonly kind: 'ignored'; readonly reason: string }

export interface ClaimedJob {
  readonly job: JobRecord
  readonly claimToken: string
}

export interface ReclaimResult {
  readonly reclaimed: number
  readonly reconcileOnly: number
  readonly failed: number
}

export interface ReserveLifecycleInput {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly baseOid: string
  readonly branchName: string
  readonly filePath: string
}

export type ReserveLifecycleResult =
  | { readonly ok: true; readonly lifecycle: DraftLifecycleRecord }
  | { readonly ok: false; readonly conflict: 'file_path' | 'source_repo' | 'branch_name' }

export interface AdoptLifecycleInput {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly baseOid: string
  readonly branchName: string
  readonly filePath: string
  readonly prNumber: number
  readonly statusCommentId: number | null
  readonly lastCommitOid: string | null
  readonly mergedPrs: readonly MergedPrRef[]
  /** Defaults to `'active'`; `'frozen'` when the adopted PR is already ready for review. */
  readonly lifecycleState?: 'active' | 'frozen'
}

export interface LifecycleProgressUpdate {
  readonly filePath?: string
  readonly prNumber?: number
  readonly statusCommentId?: number | null
  readonly lastCommitOid?: string
  readonly mergedPrs?: readonly MergedPrRef[]
}

export interface JobErrorInfo {
  readonly code: string
  readonly message: string
}

export interface JobResult {
  readonly prNumber: number
  readonly commitOid: string
}

export type RetryScheduleOutcome = 'scheduled' | 'dead_lettered'

// ─── GitHub ─────────────────────────────────────────────────────────────────

export type ActorIdentity =
  | { readonly kind: 'user'; readonly id: number; readonly login: string }
  | { readonly kind: 'app'; readonly appId: number; readonly botLogin: string }

export interface GitHubUserRef {
  readonly id: number
  readonly login: string
  /** `'User' | 'Bot' | 'Organization'` */
  readonly type: string
}

export interface GitHubRepoRef {
  readonly id: number
  readonly fullName: string
}

export interface GitHubBranchRef {
  readonly ref: string
  readonly sha: string
  /** `null` when the head repository (fork) was deleted. */
  readonly repo: GitHubRepoRef | null
}

export interface GitHubPullRequestSummary {
  readonly number: number
  readonly title: string
  readonly body: string | null
  readonly htmlUrl: string
  readonly state: 'open' | 'closed'
  readonly draft: boolean
  readonly mergedAt: string | null
  readonly user: GitHubUserRef | null
  readonly head: GitHubBranchRef
  /** `head.repo.id`, or `null` when the head repository (fork) was deleted; fork PRs have `headRepoId !== base.repo.id`. */
  readonly headRepoId: number | null
  readonly base: GitHubBranchRef & { readonly repo: GitHubRepoRef }
}

export interface GitHubPrDetails extends GitHubPullRequestSummary {
  readonly merged: boolean
  readonly mergeCommitSha: string | null
  readonly labels: readonly string[]
  readonly commits: number
  readonly additions: number
  readonly deletions: number
  readonly changedFiles: number
}

export type GitHubFileStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged'

export interface GitHubPrFile {
  readonly filename: string
  readonly status: GitHubFileStatus
  readonly additions: number
  readonly deletions: number
  readonly changes: number
  /** Absent for binary or oversized diffs. */
  readonly patch?: string
  readonly previousFilename?: string
}

export interface GitHubCommit {
  readonly sha: string
  readonly message: string
  readonly authorName: string | null
  readonly authorLogin: string | null
}

export interface GitHubIssueComment {
  readonly id: number
  readonly body: string
  readonly user: GitHubUserRef | null
  readonly htmlUrl: string
  readonly createdAt: string
  readonly updatedAt: string
}

// ─── LLM prompt context ─────────────────────────────────────────────────────

export interface PromptPatch {
  readonly path: string
  readonly status: GitHubFileStatus
  readonly patch: string
  readonly truncated: boolean
}

export interface DiffStats {
  readonly totalFiles: number
  readonly includedPatches: number
  readonly omittedFiles: number
  readonly omittedSensitiveFiles: number
  readonly truncated: boolean
}

/** Redacted, budgeted view of a merged source PR (all strings already passed through `redactSecrets`). */
export interface PrPromptContext {
  readonly sourceRepoFullName: string
  readonly prNumber: number
  readonly prTitle: string
  readonly prBody: string
  readonly prUrl: string
  readonly authorLogin: string | null
  readonly baseBranch: string
  readonly mergedAtIso: string
  readonly labels: readonly string[]
  readonly commitMessages: readonly string[]
  /** Compact `[status] path (+add/-del)` lines (sensitive files marked omitted). */
  readonly fileManifest: readonly string[]
  readonly patches: readonly PromptPatch[]
  readonly stats: DiffStats
  /** Commit-digest extensions (absent for PR jobs). */
  readonly sourceKind?: JobKind
  readonly digestNote?: string | null
  readonly commitCount?: number
}
