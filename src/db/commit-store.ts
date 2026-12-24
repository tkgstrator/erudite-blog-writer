import type { SqliteDriver } from '@/db/driver'
import { affectedOneRow, inList, toBindings } from '@/db/fence'
import { PROMOTE_REPO_COMMIT_WRITTEN, UPSERT_REPO_COMMIT } from '@/db/job-sql'
import {
  COMMIT_SHA_PATTERN,
  isRepoCommitStatus,
  mapRepoCommitRow,
  mapRepoCommitSyncRow,
  type RepoCommitRow,
  type RepoCommitSyncRow
} from '@/db/rows'
import {
  InvariantViolationError,
  type RepoCommitInput,
  type RepoCommitRecord,
  type RepoCommitStatus,
  type RepoCommitSyncRecord,
  type SyncedRepoSummary
} from '@/types'

/**
 * Portable commit-cache persistence. Every dynamic `IN (...)` list is split into chunks of at most `SQL_IN_CHUNK`
 * SHAs so a statement never exceeds the Durable Object SQLite limit of 100 bound parameters (each `:name`
 * OCCURRENCE is one positional binding).
 */
export const SQL_IN_CHUNK = 90
export const MAX_STATUS_UPDATE_SHAS = 100
export const DEFAULT_COMMIT_LIST_LIMIT = 100
export const MAX_COMMIT_LIST_LIMIT = 200

export const chunked = <T>(values: readonly T[], size = SQL_IN_CHUNK): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, index) => values.slice(index * size, (index + 1) * size))

/** Trims, lowercases and de-duplicates (first occurrence wins); `null` unless `1..max` valid 40-hex SHAs. */
export function normalizeCommitShas(shas: readonly string[], max: number): readonly string[] | null {
  const unique = [...new Set(shas.map((sha) => sha.trim().toLowerCase()))]
  if (unique.length === 0 || unique.length > max) return null
  return unique.every((sha) => COMMIT_SHA_PATTERN.test(sha)) ? unique : null
}

/** Runs `build(<in-list>)` once per chunk of `shas` (bound as `:s0..`) inside the caller's transaction. */
export const selectChunked = <Row>(
  driver: SqliteDriver,
  shas: readonly string[],
  build: (list: string) => string,
  params: Record<string, unknown>
): Row[] =>
  chunked(shas).flatMap((chunk) => {
    const list = inList('s', chunk)
    return driver.all<Row>(build(list.sql), toBindings({ ...params, ...list.params }))
  })

const byChronology = (a: RepoCommitRecord, b: RepoCommitRecord): number =>
  a.committedAtMs - b.committedAtMs || a.sha.localeCompare(b.sha)

// ─── Sync watermarks ────────────────────────────────────────────────────────

export function getRepoCommitSync(
  driver: SqliteDriver,
  sourceRepoId: number,
  branchName: string
): RepoCommitSyncRecord | null {
  const row = driver.get<RepoCommitSyncRow>(
    'SELECT * FROM repo_commit_syncs WHERE source_repo_id = :repoId AND branch_name = :branch',
    { repoId: sourceRepoId, branch: branchName }
  )
  return row === null ? null : mapRepoCommitSyncRow(row)
}

/** Every scanned branch of the repository, most recently synced first. */
export function listRepoCommitSyncs(driver: SqliteDriver, sourceRepoId: number): readonly RepoCommitSyncRecord[] {
  return driver
    .all<RepoCommitSyncRow>(
      'SELECT * FROM repo_commit_syncs WHERE source_repo_id = :repoId ORDER BY last_synced_at_ms DESC, branch_name',
      { repoId: sourceRepoId }
    )
    .map(mapRepoCommitSyncRow)
}

/** Case-insensitive `owner/repo` lookup, most recently synced first. */
export function findRepoCommitSyncsByName(driver: SqliteDriver, fullName: string): readonly RepoCommitSyncRecord[] {
  return driver
    .all<RepoCommitSyncRow>(
      `SELECT * FROM repo_commit_syncs WHERE LOWER(source_repo_full_name) = LOWER(:fullName)
       ORDER BY last_synced_at_ms DESC, branch_name`,
      { fullName }
    )
    .map(mapRepoCommitSyncRow)
}

const emptyCounts = (): Record<RepoCommitStatus, number> => ({ unwritten: 0, queued: 0, written: 0, ignored: 0 })

/** One entry per scanned `(repo, branch)`, most recently synced first; counts span the whole repository. */
export function listSyncedRepoSummaries(driver: SqliteDriver): readonly SyncedRepoSummary[] {
  const counts = new Map<number, Record<RepoCommitStatus, number>>()
  const grouped = driver.all<{ repoId: number; status: string; n: number }>(
    'SELECT source_repo_id AS repoId, status, COUNT(*) AS n FROM repo_commits GROUP BY source_repo_id, status'
  )
  for (const row of grouped) {
    const entry = counts.get(row.repoId)
    const target = entry === undefined ? emptyCounts() : entry
    if (isRepoCommitStatus(row.status)) target[row.status] = row.n
    counts.set(row.repoId, target)
  }
  return driver
    .all<RepoCommitSyncRow>('SELECT * FROM repo_commit_syncs ORDER BY last_synced_at_ms DESC, source_repo_id')
    .map(mapRepoCommitSyncRow)
    .map((sync) => {
      const entry = counts.get(sync.sourceRepoId)
      return { ...sync, counts: entry === undefined ? emptyCounts() : { ...entry } }
    })
}

/** Next watermark plus the values the caller observed (`previousLastSyncedAtMs: null` = no row existed). */
export interface CommitSyncWatermark {
  readonly latestSha: string | null
  readonly oldestScannedAtMs: number | null
  readonly lastSyncedAtMs: number
  readonly previousLatestSha: string | null
  readonly previousLastSyncedAtMs: number | null
}

export interface CommitSyncCasInput extends CommitSyncWatermark {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
}

/** Compare-and-set of a branch watermark: a concurrent scan that already moved it wins (`updated: false`). */
export function upsertCommitSyncCas(driver: SqliteDriver, input: CommitSyncCasInput): { readonly updated: boolean } {
  const params = {
    repoId: input.sourceRepoId,
    repoName: input.sourceRepoFullName,
    branch: input.branchName,
    latestSha: input.latestSha === null ? null : input.latestSha.toLowerCase(),
    oldest: input.oldestScannedAtMs,
    synced: input.lastSyncedAtMs
  }
  if (input.previousLastSyncedAtMs === null) {
    const sql = `INSERT INTO repo_commit_syncs (
        source_repo_id, source_repo_full_name, branch_name, latest_sha, oldest_scanned_at_ms, last_synced_at_ms
      ) VALUES (:repoId, :repoName, :branch, :latestSha, :oldest, :synced)
      ON CONFLICT (source_repo_id, branch_name) DO NOTHING
      RETURNING 1 AS ok`
    return { updated: affectedOneRow(driver, sql, params) }
  }
  const sql = `UPDATE repo_commit_syncs
    SET source_repo_full_name = :repoName, latest_sha = :latestSha, oldest_scanned_at_ms = :oldest,
        last_synced_at_ms = :synced
    WHERE source_repo_id = :repoId AND branch_name = :branch
      AND latest_sha IS :prevLatest AND last_synced_at_ms = :prevSynced
    RETURNING 1 AS ok`
  const prevLatest = input.previousLatestSha === null ? null : input.previousLatestSha.toLowerCase()
  return { updated: affectedOneRow(driver, sql, { ...params, prevLatest, prevSynced: input.previousLastSyncedAtMs }) }
}

// ─── Commit cache ───────────────────────────────────────────────────────────

export interface UpsertSyncedCommitsInput {
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly branchName: string
  readonly commits: readonly RepoCommitInput[]
  readonly nowMs: number
  /** When present, the branch watermark CAS runs in the SAME transaction as the commit upserts. */
  readonly sync?: CommitSyncWatermark
}

export interface UpsertSyncedCommitsResult {
  readonly newCount: number
  readonly updatedCount: number
  readonly promotedWrittenCount: number
  /** CAS outcome, or `null` when no `sync` watermark was supplied. */
  readonly syncUpdated: boolean | null
}

const normalizeCommit = (commit: RepoCommitInput): RepoCommitInput => {
  const sha = commit.sha.toLowerCase()
  if (!COMMIT_SHA_PATTERN.test(sha)) throw new InvariantViolationError(`Invalid commit SHA: ${commit.sha}`)
  if (!Number.isInteger(commit.parentCount) || commit.parentCount < 0) {
    throw new InvariantViolationError(`Invalid parent count for ${sha}: ${commit.parentCount}`)
  }
  return { ...commit, sha, parentSha: commit.parentSha === null ? null : commit.parentSha.toLowerCase() }
}

/**
 * Atomic scan persistence: upserts commit metadata (never downgrading a status), promotes cached commits matching a
 * completed `'pr'` job's merge commit to `'written'`, and (optionally) CAS-advances the branch watermark.
 */
export function upsertSyncedCommits(driver: SqliteDriver, input: UpsertSyncedCommitsInput): UpsertSyncedCommitsResult {
  const unique = new Map(input.commits.map(normalizeCommit).map((commit) => [commit.sha, commit] as const))
  const commits = [...unique.values()]
  const shas = [...unique.keys()]
  const repo = { repoId: input.sourceRepoId, repoName: input.sourceRepoFullName, now: input.nowMs }
  return driver.transaction((): UpsertSyncedCommitsResult => {
    const existing = selectChunked<{ sha: string }>(
      driver,
      shas,
      (list) => `SELECT sha FROM repo_commits WHERE source_repo_id = :repoId AND sha IN ${list}`,
      repo
    ).length
    for (const commit of commits) {
      driver.run(
        UPSERT_REPO_COMMIT,
        toBindings({
          ...repo,
          branch: input.branchName,
          sha: commit.sha,
          parentSha: commit.parentSha,
          parentCount: commit.parentCount,
          headline: commit.messageHeadline,
          body: commit.messageBody,
          authorLogin: commit.authorLogin,
          authorName: commit.authorName,
          committedAt: commit.committedAtMs,
          htmlUrl: commit.htmlUrl
        })
      )
    }
    const completedPrs = selectChunked<{ id: number; sha: string; lifecycleId: number | null }>(
      driver,
      shas,
      (list) => `SELECT id, merge_commit_sha AS sha, lifecycle_id AS lifecycleId FROM jobs
        WHERE source_repo_id = :repoId AND job_kind = 'pr' AND status = 'completed' AND merge_commit_sha IN ${list}
        ORDER BY id DESC`,
      repo
    )
    const promoted = completedPrs.filter((job) =>
      affectedOneRow(driver, PROMOTE_REPO_COMMIT_WRITTEN, {
        ...repo,
        sha: job.sha,
        jobId: job.id,
        lifecycleId: job.lifecycleId
      })
    ).length
    const syncUpdated =
      input.sync === undefined
        ? null
        : upsertCommitSyncCas(driver, {
            ...input.sync,
            sourceRepoId: input.sourceRepoId,
            sourceRepoFullName: input.sourceRepoFullName,
            branchName: input.branchName
          }).updated
    return { newCount: commits.length - existing, updatedCount: existing, promotedWrittenCount: promoted, syncUpdated }
  })
}

export interface ListRepoCommitsQuery {
  readonly sourceRepoId: number
  readonly branchName?: string
  readonly sinceMs?: number
  readonly status?: RepoCommitStatus
  /** Clamped to `1..MAX_COMMIT_LIST_LIMIT` (default `DEFAULT_COMMIT_LIST_LIMIT`). */
  readonly limit?: number
}

/** Newest first (`committed_at_ms DESC, sha ASC`). Never touches GitHub. */
export function listRepoCommits(driver: SqliteDriver, query: ListRepoCommitsQuery): readonly RepoCommitRecord[] {
  const limit =
    query.limit === undefined || !Number.isFinite(query.limit)
      ? DEFAULT_COMMIT_LIST_LIMIT
      : Math.min(MAX_COMMIT_LIST_LIMIT, Math.max(1, Math.trunc(query.limit)))
  return driver
    .all<RepoCommitRow>(
      `SELECT * FROM repo_commits
       WHERE source_repo_id = :repoId
         AND (:branch IS NULL OR branch_name = :branch)
         AND (:since IS NULL OR committed_at_ms >= :since)
         AND (:status IS NULL OR status = :status)
       ORDER BY committed_at_ms DESC, sha ASC
       LIMIT :limit`,
      toBindings({
        repoId: query.sourceRepoId,
        branch: query.branchName,
        since: query.sinceMs,
        status: query.status,
        limit
      })
    )
    .map(mapRepoCommitRow)
}

/** Exact rows for `shas` (any case; missing SHAs are simply absent), oldest first. */
export function getRepoCommitsByShas(
  driver: SqliteDriver,
  sourceRepoId: number,
  shas: readonly string[]
): readonly RepoCommitRecord[] {
  const normalized = [...new Set(shas.map((sha) => sha.toLowerCase()))]
  return selectChunked<RepoCommitRow>(
    driver,
    normalized,
    (list) => `SELECT * FROM repo_commits WHERE source_repo_id = :repoId AND sha IN ${list}`,
    { repoId: sourceRepoId }
  )
    .map(mapRepoCommitRow)
    .sort(byChronology)
}

export interface UpdateRepoCommitStatusInput {
  readonly sourceRepoId: number
  readonly shas: readonly string[]
  readonly status: 'unwritten' | 'ignored'
  readonly nowMs: number
}

export type UpdateRepoCommitStatusResult =
  | { readonly ok: true; readonly updatedCount: number }
  | {
      readonly ok: false
      readonly reason: 'invalid_commit_shas' | 'commits_missing' | 'commits_status_locked'
      readonly shas: readonly string[]
    }

/** Operator toggle between `'unwritten'` and `'ignored'`; all-or-nothing (queued/written rows are locked). */
export function updateRepoCommitStatus(
  driver: SqliteDriver,
  input: UpdateRepoCommitStatusInput
): UpdateRepoCommitStatusResult {
  const shas = normalizeCommitShas(input.shas, MAX_STATUS_UPDATE_SHAS)
  if (shas === null) return { ok: false, reason: 'invalid_commit_shas', shas: [] }
  return driver.transaction((): UpdateRepoCommitStatusResult => {
    const rows = getRepoCommitsByShas(driver, input.sourceRepoId, shas)
    const found = new Set(rows.map((row) => row.sha))
    const missing = shas.filter((sha) => !found.has(sha))
    if (missing.length > 0) return { ok: false, reason: 'commits_missing', shas: missing }
    const locked = rows.filter((row) => row.status === 'queued' || row.status === 'written').map((row) => row.sha)
    if (locked.length > 0) return { ok: false, reason: 'commits_status_locked', shas: locked }
    const updatedCount = chunked(shas).reduce((total, chunk) => {
      const list = inList('s', chunk)
      const sql = `UPDATE repo_commits SET status = :status, updated_at_ms = :now
        WHERE source_repo_id = :repoId AND sha IN ${list.sql} AND status IN ('unwritten', 'ignored')`
      const params = { status: input.status, now: input.nowMs, repoId: input.sourceRepoId, ...list.params }
      return total + driver.run(sql, toBindings(params)).changes
    }, 0)
    return { ok: true, updatedCount }
  })
}
