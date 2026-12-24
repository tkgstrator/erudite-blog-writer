import { type NormalizedSqlValue, normalizeSqlValue, type SqliteDriver } from '@/db/driver'
import { LeaseLostError } from '@/types'

/**
 * Mandatory fencing predicate for every write on behalf of an in-flight job.
 * Binds `:jobId`, `:claimToken`, `:now`.
 */
export const JOB_FENCE = `id = :jobId AND status = 'running' AND claim_token = :claimToken AND lease_until > :now`

export type FenceParams = {
  readonly jobId: number
  readonly claimToken: string
  readonly now: number
}

export const fenceParams = (jobId: number, claimToken: string, nowMs: number): FenceParams => ({
  jobId,
  claimToken,
  now: nowMs
})

/** Throws `LeaseLostError` unless the caller still holds an unexpired, matching claim on the job. */
export function assertJobFence(driver: SqliteDriver, fence: FenceParams): void {
  const row = driver.get<{ ok: number }>(`SELECT 1 AS ok FROM jobs WHERE ${JOB_FENCE}`, fence)
  if (row === null) throw new LeaseLostError(`Lease lost for job ${fence.jobId}`)
}

/**
 * Runs `sql` (a single-row DML statement ending in `RETURNING 1 AS ok`) and reports whether exactly one row was
 * affected. Portable across drivers without relying on `changes()`.
 */
export function affectedOneRow(driver: SqliteDriver, sql: string, params: Record<string, unknown>): boolean {
  return driver.all<{ ok: number }>(sql, toBindings(params)).length === 1
}

/** Runs a fenced `UPDATE jobs ... WHERE <JOB_FENCE>` and asserts exactly one row changed. */
export function runFencedJobUpdate(
  driver: SqliteDriver,
  setClause: string,
  params: FenceParams & Record<string, unknown>
): void {
  if (!affectedOneRow(driver, `UPDATE jobs SET ${setClause} WHERE ${JOB_FENCE} RETURNING 1 AS ok`, params)) {
    throw new LeaseLostError(`Lease lost for job ${params.jobId}`)
  }
}

/** Narrows a params object to SQLite-bindable values (undefined -> NULL, boolean -> 0/1). */
export function toBindings(params: Record<string, unknown>): Record<string, NormalizedSqlValue> {
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, normalizeSqlValue(key, value)]))
}

/** `IN (...)` placeholder list with named params `:prefix0, :prefix1, ...`. */
export function inList(prefix: string, values: readonly string[]): { sql: string; params: Record<string, string> } {
  if (values.length === 0) throw new RangeError('inList requires at least one value')
  const entries = values.map((value, index) => [`${prefix}${index}`, value] as const)
  return {
    sql: `(${entries.map(([name]) => `:${name}`).join(', ')})`,
    params: Object.fromEntries(entries)
  }
}
