import { z } from 'zod'
import {
  type DraftLifecycleRecord,
  InvariantViolationError,
  JOB_KINDS,
  JOB_STATUSES,
  type JobKind,
  type JobRecord,
  type JobStatus,
  LIFECYCLE_STATES,
  type LifecycleState,
  type MergedPrRef,
  REPO_COMMIT_STATUSES,
  type RepoCommitRecord,
  type RepoCommitStatus,
  type RepoCommitSyncRecord
} from '@/types'

/** Raw `jobs` row as returned by `bun:sqlite`. */
export interface JobRow {
  id: number
  source_repo_id: number
  source_repo_full_name: string
  pr_number: number
  merge_commit_sha: string
  delivery_id: string
  pr_title: string
  pr_url: string
  base_branch: string
  merged_at: number
  status: string
  attempts: number
  max_attempts: number
  reconcile_only: number
  next_run_at: number
  claim_token: string | null
  lease_owner: string | null
  lease_until: number | null
  lifecycle_id: number | null
  result_pr_number: number | null
  result_commit_oid: string | null
  last_error_code: string | null
  last_error_message: string | null
  created_at: number
  updated_at: number
  completed_at: number | null
  job_kind: string
  commit_shas_json: string | null
  digest_note: string | null
  external_write_started: number
}

/** Raw `repo_commits` row. */
export interface RepoCommitRow {
  source_repo_id: number
  source_repo_full_name: string
  branch_name: string
  sha: string
  parent_sha: string | null
  parent_count: number
  message_headline: string
  message_body: string | null
  author_login: string | null
  author_name: string
  committed_at_ms: number
  html_url: string
  status: string
  job_id: number | null
  lifecycle_id: number | null
  fetched_at_ms: number
  updated_at_ms: number
}

/** Raw `repo_commit_syncs` row. */
export interface RepoCommitSyncRow {
  source_repo_id: number
  source_repo_full_name: string
  branch_name: string
  latest_sha: string | null
  oldest_scanned_at_ms: number | null
  last_synced_at_ms: number
}

/** Raw `draft_lifecycles` row as returned by `bun:sqlite`. */
export interface LifecycleRow {
  id: number
  source_repo_id: number
  source_repo_full_name: string
  lifecycle_state: string
  base_oid: string
  branch_name: string
  file_path: string
  pr_number: number | null
  status_comment_id: number | null
  last_commit_oid: string | null
  merged_prs_json: string
  created_at: number
  updated_at: number
}

const MergedPrRefsSchema = z.array(
  z.object({
    number: z.number().int().nonnegative(),
    sha: z.string().nonempty(),
    title: z.string().describe('PR title at merge time').optional()
  })
)

export const isJobStatus = (value: string): value is JobStatus => JOB_STATUSES.some((status) => status === value)

export const isLifecycleState = (value: string): value is LifecycleState =>
  LIFECYCLE_STATES.some((state) => state === value)

export const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/

const CommitShasSchema = z.array(z.string().regex(COMMIT_SHA_PATTERN)).nonempty()

export const isJobKind = (value: string): value is JobKind => JOB_KINDS.some((kind) => kind === value)

export const isRepoCommitStatus = (value: string): value is RepoCommitStatus =>
  REPO_COMMIT_STATUSES.some((status) => status === value)

const toJobKind = (value: string): JobKind => {
  if (!isJobKind(value)) throw new InvariantViolationError(`Unknown job kind in database: ${value}`)
  return value
}

const toRepoCommitStatus = (value: string): RepoCommitStatus => {
  if (!isRepoCommitStatus(value)) throw new InvariantViolationError(`Unknown commit status in database: ${value}`)
  return value
}

/** `jobs.commit_shas_json` -> lowercase 40-hex SHAs (`null` -> `[]` for `'pr'` jobs). */
export function parseCommitShas(json: string | null): readonly string[] {
  if (json === null) return []
  const decoded = ((): unknown => {
    try {
      return JSON.parse(json)
    } catch {
      throw new InvariantViolationError('jobs.commit_shas_json is not valid JSON')
    }
  })()
  const result = CommitShasSchema.safeParse(decoded)
  if (!result.success) throw new InvariantViolationError(`Invalid commit_shas_json: ${result.error.message}`)
  return result.data
}

const toJobStatus = (value: string): JobStatus => {
  if (!isJobStatus(value)) throw new InvariantViolationError(`Unknown job status in database: ${value}`)
  return value
}

const toLifecycleState = (value: string): LifecycleState => {
  if (!isLifecycleState(value)) throw new InvariantViolationError(`Unknown lifecycle state in database: ${value}`)
  return value
}

export function serializeMergedPrs(mergedPrs: readonly MergedPrRef[]): string {
  const result = MergedPrRefsSchema.safeParse(mergedPrs)
  if (!result.success) throw new InvariantViolationError(`Invalid merged PR refs: ${result.error.message}`)
  return JSON.stringify(result.data)
}

export function parseMergedPrs(json: string): readonly MergedPrRef[] {
  const decoded = ((): unknown => {
    try {
      return JSON.parse(json)
    } catch {
      throw new InvariantViolationError('draft_lifecycles.merged_prs_json is not valid JSON')
    }
  })()
  const result = MergedPrRefsSchema.safeParse(decoded)
  if (!result.success) throw new InvariantViolationError(`Invalid merged_prs_json: ${result.error.message}`)
  return result.data
}

export function mapJobRow(row: JobRow): JobRecord {
  return {
    id: row.id,
    sourceRepoId: row.source_repo_id,
    sourceRepoFullName: row.source_repo_full_name,
    prNumber: row.pr_number,
    mergeCommitSha: row.merge_commit_sha,
    deliveryId: row.delivery_id,
    prTitle: row.pr_title,
    prUrl: row.pr_url,
    baseBranch: row.base_branch,
    mergedAtMs: row.merged_at,
    status: toJobStatus(row.status),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    reconcileOnly: row.reconcile_only === 1,
    nextRunAtMs: row.next_run_at,
    claimToken: row.claim_token,
    leaseOwner: row.lease_owner,
    leaseUntilMs: row.lease_until,
    lifecycleId: row.lifecycle_id,
    resultPrNumber: row.result_pr_number,
    resultCommitOid: row.result_commit_oid,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
    completedAtMs: row.completed_at,
    jobKind: toJobKind(row.job_kind),
    commitShas: parseCommitShas(row.commit_shas_json),
    digestNote: row.digest_note,
    externalWriteStarted: row.external_write_started === 1
  }
}

export function mapRepoCommitRow(row: RepoCommitRow): RepoCommitRecord {
  return {
    sourceRepoId: row.source_repo_id,
    sourceRepoFullName: row.source_repo_full_name,
    branchName: row.branch_name,
    sha: row.sha,
    parentSha: row.parent_sha,
    parentCount: row.parent_count,
    messageHeadline: row.message_headline,
    messageBody: row.message_body,
    authorLogin: row.author_login,
    authorName: row.author_name,
    committedAtMs: row.committed_at_ms,
    htmlUrl: row.html_url,
    status: toRepoCommitStatus(row.status),
    jobId: row.job_id,
    lifecycleId: row.lifecycle_id,
    fetchedAtMs: row.fetched_at_ms,
    updatedAtMs: row.updated_at_ms
  }
}

export function mapRepoCommitSyncRow(row: RepoCommitSyncRow): RepoCommitSyncRecord {
  return {
    sourceRepoId: row.source_repo_id,
    sourceRepoFullName: row.source_repo_full_name,
    branchName: row.branch_name,
    latestSha: row.latest_sha,
    oldestScannedAtMs: row.oldest_scanned_at_ms,
    lastSyncedAtMs: row.last_synced_at_ms
  }
}

export function mapLifecycleRow(row: LifecycleRow): DraftLifecycleRecord {
  return {
    id: row.id,
    sourceRepoId: row.source_repo_id,
    sourceRepoFullName: row.source_repo_full_name,
    lifecycleState: toLifecycleState(row.lifecycle_state),
    baseOid: row.base_oid,
    branchName: row.branch_name,
    filePath: row.file_path,
    prNumber: row.pr_number,
    statusCommentId: row.status_comment_id,
    lastCommitOid: row.last_commit_oid,
    mergedPrs: parseMergedPrs(row.merged_prs_json),
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at
  }
}
