import { errorMessage, type SqliteDriver } from '@/db/driver'
import { affectedOneRow, assertJobFence, type FenceParams, inList, runFencedJobUpdate, toBindings } from '@/db/fence'
import { clampListLimit } from '@/db/queue-store'
import { type LifecycleRow, mapLifecycleRow, serializeMergedPrs } from '@/db/rows'
import {
  type AdoptLifecycleInput,
  type DraftLifecycleRecord,
  InvariantViolationError,
  type LifecycleProgressUpdate,
  type LifecycleState,
  type MergedPrRef,
  type ReserveLifecycleInput,
  type ReserveLifecycleResult
} from '@/types'

const OPEN_STATES: readonly LifecycleState[] = ['reserving', 'active']

export function getLifecycleById(driver: SqliteDriver, id: number): DraftLifecycleRecord | null {
  const row = driver.get<LifecycleRow>('SELECT * FROM draft_lifecycles WHERE id = :id', { id })
  return row === null ? null : mapLifecycleRow(row)
}

/** The single `reserving`/`active` lifecycle for a source repository (guaranteed unique by partial index). */
export function getActiveLifecycle(driver: SqliteDriver, sourceRepoId: number): DraftLifecycleRecord | null {
  const row = driver.get<LifecycleRow>(
    `SELECT * FROM draft_lifecycles
     WHERE source_repo_id = :sourceRepoId AND lifecycle_state IN ('reserving', 'active')
     ORDER BY id DESC LIMIT 1`,
    { sourceRepoId }
  )
  return row === null ? null : mapLifecycleRow(row)
}

export function listLifecycles(
  driver: SqliteDriver,
  states: readonly LifecycleState[]
): readonly DraftLifecycleRecord[] {
  const list = inList('s', states)
  return driver
    .all<LifecycleRow>(
      `SELECT * FROM draft_lifecycles WHERE lifecycle_state IN ${list.sql} ORDER BY id ASC`,
      list.params
    )
    .map(mapLifecycleRow)
}

/** Every lifecycle (optionally filtered by state), most recently updated first; `limit` is clamped to 1..200. */
export function listAllLifecycles(
  driver: SqliteDriver,
  states?: readonly LifecycleState[],
  limit?: number
): readonly DraftLifecycleRecord[] {
  if (states !== undefined && states.length === 0) return []
  const bounded = limit === undefined ? undefined : clampListLimit(limit)
  const list = states === undefined ? null : inList('s', states)
  const where = list === null ? '' : ` WHERE lifecycle_state IN ${list.sql}`
  const limitSql = bounded === undefined ? '' : ' LIMIT :limit'
  const params = { ...(list === null ? {} : list.params), ...(bounded === undefined ? {} : { limit: bounded }) }
  return driver
    .all<LifecycleRow>(`SELECT * FROM draft_lifecycles${where} ORDER BY updated_at DESC, id DESC${limitSql}`, params)
    .map(mapLifecycleRow)
}

/** Pre-checks every uniqueness rule inside the IMMEDIATE transaction (a frozen row never claims the repo slot). */
const findReservationConflict = (
  driver: SqliteDriver,
  input: ReserveLifecycleInput,
  state: LifecycleState
): 'source_repo' | 'file_path' | 'branch_name' | null => {
  const exists = (sql: string, params: Record<string, string | number>): boolean =>
    driver.get<{ ok: number }>(sql, params) !== null
  if (
    OPEN_STATES.includes(state) &&
    exists(
      `SELECT 1 AS ok FROM draft_lifecycles
       WHERE source_repo_id = :repoId AND lifecycle_state IN ('reserving', 'active')`,
      { repoId: input.sourceRepoId }
    )
  ) {
    return 'source_repo'
  }
  if (
    exists(
      `SELECT 1 AS ok FROM draft_lifecycles
       WHERE file_path = :filePath AND lifecycle_state IN ('reserving', 'active', 'frozen')`,
      { filePath: input.filePath }
    )
  ) {
    return 'file_path'
  }
  if (exists('SELECT 1 AS ok FROM draft_lifecycles WHERE branch_name = :branch', { branch: input.branchName })) {
    return 'branch_name'
  }
  return null
}

const insertLifecycle = (
  driver: SqliteDriver,
  nowMs: number,
  input: ReserveLifecycleInput & Partial<AdoptLifecycleInput>,
  state: LifecycleState
): number => {
  const inserted = driver.get<{ id: number }>(
    `INSERT INTO draft_lifecycles (
       source_repo_id, source_repo_full_name, lifecycle_state, base_oid, branch_name, file_path,
       pr_number, status_comment_id, last_commit_oid, merged_prs_json, created_at, updated_at
     ) VALUES (
       :repoId, :repoName, :state, :baseOid, :branch, :filePath,
       :prNumber, :commentId, :lastOid, :mergedPrs, :now, :now
     )
     RETURNING id`,
    toBindings({
      repoId: input.sourceRepoId,
      repoName: input.sourceRepoFullName,
      state,
      baseOid: input.baseOid,
      branch: input.branchName,
      filePath: input.filePath,
      prNumber: input.prNumber,
      commentId: input.statusCommentId,
      lastOid: input.lastCommitOid,
      mergedPrs: serializeMergedPrs(input.mergedPrs === undefined ? [] : input.mergedPrs),
      now: nowMs
    })
  )
  if (inserted === null) throw new InvariantViolationError('draft_lifecycles insert returned no id')
  return inserted.id
}

const requireLifecycle = (driver: SqliteDriver, id: number): DraftLifecycleRecord => {
  const lifecycle = getLifecycleById(driver, id)
  if (lifecycle === null) throw new InvariantViolationError(`Lifecycle ${id} not found`)
  return lifecycle
}

/**
 * Asserts (inside the caller's transaction) that the claim fence still holds (`LeaseLostError` otherwise) and that
 * the lifecycle belongs to the claimed job's source repository (`InvariantViolationError` otherwise).
 */
const assertClaimedOwner = (driver: SqliteDriver, fence: FenceParams, lifecycleId: number): void => {
  assertJobFence(driver, fence)
  const lifecycle = requireLifecycle(driver, lifecycleId)
  const job = driver.get<{ source_repo_id: number }>('SELECT source_repo_id FROM jobs WHERE id = :jobId', {
    jobId: fence.jobId
  })
  if (job === null || job.source_repo_id !== lifecycle.sourceRepoId) {
    throw new InvariantViolationError(`Lifecycle ${lifecycleId} does not belong to job ${fence.jobId}'s repository`)
  }
}

/** Fenced attach of a lifecycle to the claimed job (lifecycle must belong to the job's source repository). */
export function attachLifecycleToJob(driver: SqliteDriver, fence: FenceParams, lifecycleId: number): void {
  driver.transaction(() => {
    assertClaimedOwner(driver, fence, lifecycleId)
    runFencedJobUpdate(driver, 'lifecycle_id = :lifecycleId, updated_at = :now', { ...fence, lifecycleId })
  })
}

/** Atomic fenced reservation: inserts a `reserving` lifecycle and attaches it to the job. */
export function reserveLifecycle(
  driver: SqliteDriver,
  fence: FenceParams,
  input: ReserveLifecycleInput
): ReserveLifecycleResult {
  return driver.transaction((): ReserveLifecycleResult => {
    assertJobFence(driver, fence)
    const conflict = findReservationConflict(driver, input, 'reserving')
    if (conflict !== null) return { ok: false, conflict }
    const id = insertLifecycle(driver, fence.now, input, 'reserving')
    attachLifecycleToJob(driver, fence, id)
    return { ok: true, lifecycle: requireLifecycle(driver, id) }
  })
}

/** Inserts a lifecycle recovered from GitHub (Tier-2 discovery); attaches it to the job when `active`. */
export function adoptDiscoveredLifecycle(
  driver: SqliteDriver,
  fence: FenceParams,
  input: AdoptLifecycleInput
): DraftLifecycleRecord {
  return driver.transaction((): DraftLifecycleRecord => {
    assertJobFence(driver, fence)
    const state = input.lifecycleState === undefined ? 'active' : input.lifecycleState
    const conflict = findReservationConflict(driver, input, state)
    if (conflict !== null) {
      throw new InvariantViolationError(`Cannot adopt discovered draft PR #${input.prNumber}: ${conflict} conflict`)
    }
    const id = insertLifecycle(driver, fence.now, input, state)
    if (state === 'active') attachLifecycleToJob(driver, fence, id)
    return requireLifecycle(driver, id)
  })
}

/** Runs a single-row `... RETURNING 1 AS ok` lifecycle update, mapping constraint violations to invariant errors. */
const runLifecycleUpdate = (
  driver: SqliteDriver,
  sql: string,
  params: Record<string, unknown>,
  describeConflict: (message: string) => string
): boolean => {
  try {
    return affectedOneRow(driver, sql, params)
  } catch (error) {
    if (driver.isConstraintError(error)) throw new InvariantViolationError(describeConflict(errorMessage(error)))
    throw error
  }
}

/** Fenced update of a lifecycle owned by the job's repository and currently in one of `allowedStates`. */
const updateOwnedLifecycle = (
  driver: SqliteDriver,
  fence: FenceParams,
  lifecycleId: number,
  allowedStates: readonly LifecycleState[],
  setClause: string,
  params: Record<string, unknown>
): void => {
  driver.transaction(() => {
    assertJobFence(driver, fence)
    const states = inList('st', allowedStates)
    const updated = runLifecycleUpdate(
      driver,
      `UPDATE draft_lifecycles SET ${setClause}, updated_at = :now
       WHERE id = :lifecycleId AND lifecycle_state IN ${states.sql}
         AND source_repo_id = (SELECT source_repo_id FROM jobs WHERE id = :jobId)
       RETURNING 1 AS ok`,
      { ...params, ...states.params, ...fence, lifecycleId },
      (message) => `Lifecycle ${lifecycleId} update conflicts: ${message}`
    )
    if (!updated) {
      throw new InvariantViolationError(`Lifecycle ${lifecycleId} is not updatable by job ${fence.jobId}`)
    }
  })
}

export function updateLifecycleBranch(
  driver: SqliteDriver,
  fence: FenceParams,
  lifecycleId: number,
  branchName: string
): void {
  updateOwnedLifecycle(driver, fence, lifecycleId, ['reserving'], 'branch_name = :branch', { branch: branchName })
}

export interface ActivateLifecycleInput {
  readonly prNumber: number
  readonly statusCommentId: number | null
  readonly lastCommitOid: string
  readonly mergedPrs: readonly MergedPrRef[]
}

export function activateLifecycle(
  driver: SqliteDriver,
  fence: FenceParams,
  lifecycleId: number,
  input: ActivateLifecycleInput
): void {
  updateOwnedLifecycle(
    driver,
    fence,
    lifecycleId,
    OPEN_STATES,
    `lifecycle_state = 'active', pr_number = :prNumber, status_comment_id = :commentId,
     last_commit_oid = :lastOid, merged_prs_json = :mergedPrs`,
    {
      prNumber: input.prNumber,
      commentId: input.statusCommentId,
      lastOid: input.lastCommitOid,
      mergedPrs: serializeMergedPrs(input.mergedPrs)
    }
  )
}

export function updateLifecycleProgress(
  driver: SqliteDriver,
  fence: FenceParams,
  lifecycleId: number,
  updates: LifecycleProgressUpdate
): void {
  const assignments: ReadonlyArray<readonly [string, unknown]> = [
    ['file_path', updates.filePath],
    ['pr_number', updates.prNumber],
    ['status_comment_id', updates.statusCommentId],
    ['last_commit_oid', updates.lastCommitOid],
    ['merged_prs_json', updates.mergedPrs === undefined ? undefined : serializeMergedPrs(updates.mergedPrs)]
  ]
  // `undefined` = leave untouched; `null` (statusCommentId) = explicitly clear.
  const present = assignments.filter(([, value]) => value !== undefined)
  if (present.length === 0) return
  const setClause = present.map(([column]) => `${column} = :v_${column}`).join(', ')
  const params = Object.fromEntries(present.map(([column, value]) => [`v_${column}`, value]))
  updateOwnedLifecycle(driver, fence, lifecycleId, OPEN_STATES, setClause, params)
}

/**
 * Lifecycle state-machine transition. With `fence` (every in-flight job), the claim fence and the lifecycle's repo
 * ownership are verified in the SAME `BEGIN IMMEDIATE` transaction as the update; without it (operator CLI and
 * tests only) the transition is unfenced. Returns `false` when the lifecycle is no longer in `allowedFrom`.
 */
export function transitionLifecycleState(
  driver: SqliteDriver,
  lifecycleId: number,
  allowedFrom: readonly LifecycleState[],
  toState: LifecycleState,
  nowMs: number,
  fence?: FenceParams
): boolean {
  const from = inList('f', allowedFrom)
  return driver.transaction((): boolean => {
    if (fence !== undefined) assertClaimedOwner(driver, fence, lifecycleId)
    return runLifecycleUpdate(
      driver,
      `UPDATE draft_lifecycles SET lifecycle_state = :toState, updated_at = :now
       WHERE id = :lifecycleId AND lifecycle_state IN ${from.sql}
       RETURNING 1 AS ok`,
      { ...from.params, toState, now: nowMs, lifecycleId },
      (message) => `Lifecycle ${lifecycleId} -> ${toState} violates uniqueness: ${message}`
    )
  })
}
