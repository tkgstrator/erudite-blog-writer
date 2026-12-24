import { createHash } from 'node:crypto'
import { chunked, getRepoCommitsByShas, normalizeCommitShas, selectChunked } from '@/db/commit-store'
import type { SqliteDriver } from '@/db/driver'
import { affectedOneRow, inList, toBindings } from '@/db/fence'
import { INSERT_DELIVERY, INSERT_DIGEST_JOB, REACTIVATE_DIGEST_JOB } from '@/db/job-sql'
import { DEFAULT_MAX_ATTEMPTS, MAX_DIGEST_NOTE_CHARS } from '@/db/queue-store'
import { type JobRow, mapJobRow } from '@/db/rows'
import { type CommitClaimConflictReason, InvariantViolationError, type RepoCommitRecord } from '@/types'

export { MAX_DIGEST_NOTE_CHARS } from '@/db/queue-store'

export const MAX_DIGEST_COMMITS = 100

export interface EnqueueCommitDigestInput {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
  /** 1..MAX_DIGEST_COMMITS 40-hex SHAs (case-insensitive; duplicates collapse). */
  readonly shas: readonly string[]
  /** Trimmed; empty -> `null`; at most `MAX_DIGEST_NOTE_CHARS`. */
  readonly note: string | null
  readonly requestedAtMs: number
  readonly maxAttempts?: number
}

export type EnqueueCommitDigestResult =
  | { readonly kind: 'accepted'; readonly jobId: number; readonly commitCount: number; readonly reactivated: boolean }
  | { readonly kind: 'duplicate'; readonly reason: 'duplicate_commit_digest'; readonly jobId: number }
  | { readonly kind: 'conflict'; readonly reason: CommitClaimConflictReason; readonly shas: readonly string[] }
  | { readonly kind: 'invalid'; readonly reason: 'invalid_commit_shas' | 'invalid_note' }

export interface CommitClaimConflict {
  readonly reason: CommitClaimConflictReason
  readonly shas: readonly string[]
}

/**
 * Read-only claimability check of normalized `shas` (call inside the caller's transaction, BEFORE any write, so a
 * returned conflict never commits partial state). Rows `'queued'` by `ownerJobId` (the same failed job being
 * retried / reactivated) are claimable again.
 */
export function checkCommitsClaimable(
  driver: SqliteDriver,
  sourceRepoId: number,
  shas: readonly string[],
  ownerJobId: number | null
): CommitClaimConflict | null {
  const params = { repoId: sourceRepoId }
  const rows = selectChunked<{ sha: string; status: string; jobId: number | null }>(
    driver,
    shas,
    (list) => `SELECT sha, status, job_id AS jobId FROM repo_commits WHERE source_repo_id = :repoId AND sha IN ${list}`,
    params
  )
  const found = new Set(rows.map((row) => row.sha))
  const missing = shas.filter((sha) => !found.has(sha))
  if (missing.length > 0) return { reason: 'commits_missing', shas: missing }
  const covered = selectChunked<{ sha: string }>(
    driver,
    shas,
    (list) => `SELECT DISTINCT merge_commit_sha AS sha FROM jobs
      WHERE source_repo_id = :repoId AND job_kind = 'pr' AND status IN ('pending', 'running', 'completed')
        AND merge_commit_sha IN ${list}`,
    params
  )
  if (covered.length > 0) return { reason: 'commits_covered_by_pr', shas: covered.map((row) => row.sha) }
  const queued = rows.filter((row) => row.status === 'queued' && row.jobId !== ownerJobId)
  if (queued.length > 0) return { reason: 'commits_already_queued', shas: queued.map((row) => row.sha) }
  const written = rows.filter((row) => row.status === 'written')
  if (written.length > 0) return { reason: 'commits_already_written', shas: written.map((row) => row.sha) }
  return null
}

/** Marks every SHA `'queued'` by `jobId`; throws (rolling back the transaction) unless ALL rows were claimed. */
export function markCommitsQueued(
  driver: SqliteDriver,
  sourceRepoId: number,
  shas: readonly string[],
  jobId: number,
  nowMs: number
): void {
  const claimed = chunked(shas).reduce((total, chunk) => {
    const list = inList('s', chunk)
    const sql = `UPDATE repo_commits SET status = 'queued', job_id = :jobId, updated_at_ms = :now
      WHERE source_repo_id = :repoId AND sha IN ${list.sql}
        AND (status IN ('unwritten', 'ignored') OR (status = 'queued' AND job_id = :jobId))
      RETURNING 1 AS ok`
    const params = { jobId, now: nowMs, repoId: sourceRepoId, ...list.params }
    return total + driver.all<{ ok: number }>(sql, toBindings(params)).length
  }, 0)
  if (claimed !== shas.length) {
    throw new InvariantViolationError(`Claimed ${claimed} of ${shas.length} commits for job ${jobId}`)
  }
}

/** `checkCommitsClaimable` + `markCommitsQueued` for an EXISTING job (must run inside one transaction). */
export function claimCommitsForDigest(
  driver: SqliteDriver,
  input: {
    readonly sourceRepoId: number
    readonly shas: readonly string[]
    readonly jobId: number
    readonly nowMs: number
  }
): CommitClaimConflict | null {
  return driver.transaction((): CommitClaimConflict | null => {
    const conflict = checkCommitsClaimable(driver, input.sourceRepoId, input.shas, input.jobId)
    if (conflict !== null) return conflict
    markCommitsQueued(driver, input.sourceRepoId, input.shas, input.jobId, input.nowMs)
    return null
  })
}

/** Deterministic digest identity stored in `jobs.merge_commit_sha` (with `pr_number = 0`). */
export const commitDigestSha = (shas: readonly string[]): string =>
  createHash('sha256')
    .update(`digest:${[...new Set(shas.map((sha) => sha.toLowerCase()))].sort().join(',')}`)
    .digest('hex')
    .slice(0, 40)

/** `undefined` when invalid. */
const normalizeNote = (note: string | null): string | null | undefined => {
  if (note === null) return null
  const trimmed = note.trim()
  if (trimmed.length > MAX_DIGEST_NOTE_CHARS) return undefined
  return trimmed.length === 0 ? null : trimmed
}

const digestJobFacts = (rows: readonly RepoCommitRecord[]) => {
  const oldest = rows.at(0)
  const newest = rows.at(-1)
  if (oldest === undefined || newest === undefined) throw new InvariantViolationError('digest without commits')
  const range = `${oldest.sha.slice(0, 7)}..${newest.sha.slice(0, 7)}`
  return {
    prTitle:
      rows.length === 1
        ? oldest.messageHeadline.slice(0, 200)
        : `${rows.length} commits (${range}): ${newest.messageHeadline.slice(0, 140)}`,
    prUrl: newest.htmlUrl,
    mergedAt: newest.committedAtMs,
    commitShasJson: JSON.stringify(rows.map((row) => row.sha))
  }
}

/**
 * Atomic digest enqueue: dedupes on `(repo, 0, digestSha)`, reactivates the same failed digest in place, and claims
 * every commit as `'queued'` in the SAME transaction (a conflict is detected before any write).
 */
export function enqueueCommitDigestJob(
  driver: SqliteDriver,
  input: EnqueueCommitDigestInput,
  deliveryId: string
): EnqueueCommitDigestResult {
  const shas = normalizeCommitShas(input.shas, MAX_DIGEST_COMMITS)
  if (shas === null) return { kind: 'invalid', reason: 'invalid_commit_shas' }
  const note = normalizeNote(input.note)
  if (note === undefined) return { kind: 'invalid', reason: 'invalid_note' }
  const maxAttempts = input.maxAttempts === undefined ? DEFAULT_MAX_ATTEMPTS : input.maxAttempts
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 50) {
    throw new InvariantViolationError(`maxAttempts must be an integer in 1..50 (got ${maxAttempts})`)
  }
  const repoId = input.sourceRepoId
  const sha = commitDigestSha(shas)
  const now = input.requestedAtMs
  return driver.transaction((): EnqueueCommitDigestResult => {
    const existing = driver.get<JobRow>(
      'SELECT * FROM jobs WHERE source_repo_id = :repoId AND pr_number = 0 AND merge_commit_sha = :sha',
      { repoId, sha }
    )
    const prior = existing === null ? null : mapJobRow(existing)
    if (prior !== null && prior.status !== 'failed') {
      return { kind: 'duplicate', reason: 'duplicate_commit_digest', jobId: prior.id }
    }
    const conflict = checkCommitsClaimable(driver, repoId, shas, prior === null ? null : prior.id)
    if (conflict !== null) return { kind: 'conflict', ...conflict }
    const rows = getRepoCommitsByShas(driver, repoId, shas)
    const facts = digestJobFacts(rows)
    const job = { ...facts, repoId, repoName: input.sourceRepoFullName, baseBranch: input.branchName, now }
    const audited = affectedOneRow(driver, INSERT_DELIVERY, {
      deliveryId,
      event: 'commit_digest',
      repoId,
      repoName: input.sourceRepoFullName,
      prNumber: 0,
      sha,
      status: 'accepted',
      reason: prior === null ? null : 'reactivated_commit_digest',
      receivedAt: now
    })
    if (!audited) throw new InvariantViolationError(`Duplicate commit digest delivery id ${deliveryId}`)
    const jobId = ((): number => {
      if (prior !== null) {
        const params = { ...job, jobId: prior.id, maxAttempts, digestNote: note }
        if (!affectedOneRow(driver, REACTIVATE_DIGEST_JOB, params)) {
          throw new InvariantViolationError(`Failed to reactivate commit digest job ${prior.id}`)
        }
        return prior.id
      }
      const params = { ...job, sha, deliveryId, maxAttempts, digestNote: note }
      const inserted = driver.get<{ id: number }>(INSERT_DIGEST_JOB, toBindings(params))
      if (inserted === null) throw new InvariantViolationError(`Commit digest ${sha} appeared concurrently`)
      return inserted.id
    })()
    markCommitsQueued(
      driver,
      repoId,
      rows.map((row) => row.sha),
      jobId,
      now
    )
    return { kind: 'accepted', jobId, commitCount: rows.length, reactivated: prior !== null }
  })
}
