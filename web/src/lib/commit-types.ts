/** Wire types of the commit scan / digest API (`/api/commits/*`). Re-exported from `@web/lib/types`. */

export type RepoCommitStatus = 'unwritten' | 'queued' | 'written' | 'ignored'

export interface RepoCommitDto {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
  readonly sha: string
  readonly shortSha?: string
  readonly parentSha: string | null
  readonly parentCount: number
  readonly messageHeadline: string
  readonly messageBody: string | null
  readonly authorLogin: string | null
  readonly authorName: string
  readonly committedAtMs: number
  readonly htmlUrl: string
  readonly status: RepoCommitStatus
  readonly jobId: number | null
  readonly lifecycleId: number | null
  readonly fetchedAtMs: number
  readonly updatedAtMs: number
}

export interface RepoCommitSyncDto {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
  readonly latestSha: string | null
  readonly oldestScannedAtMs: number | null
  readonly lastSyncedAtMs: number
}

export interface SyncedRepoSummaryDto {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
  readonly lastSyncedAtMs: number
  readonly oldestScannedAtMs: number | null
  readonly latestSha: string | null
  readonly counts: Readonly<Record<RepoCommitStatus, number>>
}

export interface CommitReposResponse {
  readonly ok: true
  readonly repos: readonly SyncedRepoSummaryDto[]
  readonly configuredRepos: readonly string[]
}

export interface CommitListResponse {
  readonly ok: true
  readonly repoId: number
  readonly repoFullName: string
  readonly commits: readonly RepoCommitDto[]
  readonly syncs: readonly RepoCommitSyncDto[]
}

export interface CommitScanRequest {
  readonly repo: string
  readonly days?: number
  readonly branch?: string
}

export interface CommitScanResponse {
  readonly ok: true
  readonly repo: string
  readonly repoId: number
  readonly branch: string
  readonly mode: 'initial' | 'identical' | 'compare' | 'rewrite'
  readonly syncedCount: number
  readonly newCount: number
  readonly updatedCount: number
  readonly promotedWrittenCount: number
  readonly truncated: boolean
  readonly watermarkConflict: boolean
  readonly sync: RepoCommitSyncDto
}

export interface OwnerScanRequest {
  readonly owner: string
  readonly days?: number
  readonly includeForks?: boolean
}

export interface OwnerScannedRepoDto {
  readonly repo: string
  readonly repoId: number
  readonly branch: string
  readonly ok: boolean
  readonly syncedCount: number
  readonly newCount: number
  readonly updatedCount: number
  readonly promotedWrittenCount: number
  readonly truncated: boolean
  readonly error?: string
}

export interface OwnerScanResponse {
  readonly ok: true
  readonly owner: string
  readonly days: number
  readonly discoveredRepos: number
  readonly eligibleRepos: number
  readonly skippedIdleRepos: number
  readonly skippedPolicyRepos: number
  readonly skippedForkRepos: number
  readonly truncated: boolean
  readonly repos: readonly OwnerScannedRepoDto[]
}

export interface CommitStatusPatchRequest {
  readonly repoId: number
  readonly shas: readonly string[]
  readonly status: 'unwritten' | 'ignored'
}

export interface CommitStatusPatchResponse {
  readonly ok: true
  readonly updatedCount: number
}

export interface CommitGenerateRequest {
  readonly repoId: number
  readonly shas: readonly string[]
  readonly note?: string
}

export interface CommitGenerateResponse {
  readonly ok: true
  readonly status: 'accepted' | 'duplicate'
  readonly jobId: number
  readonly commitCount?: number
  readonly reactivated?: boolean
  readonly reason?: string
}
