/**
 * Runtime-agnostic SQLite port shared by the Bun driver (`@/db/bun-driver`) and Cloudflare Durable Object
 * `SqlStorage`. Store modules depend ONLY on this interface (never on a concrete runtime).
 */

export type SqlParamValue = string | number | bigint | boolean | null | undefined
export type SqlParams = Readonly<Record<string, SqlParamValue>>
export type NormalizedSqlValue = string | number | null

export interface SqlRunResult {
  /** Exact SQLite `sqlite3_changes()` count (NEVER Durable Object B-tree `rowsWritten`). */
  readonly changes: number
}

export interface SqliteDriver {
  all<Row>(sql: string, params?: SqlParams): Row[]
  get<Row>(sql: string, params?: SqlParams): Row | null
  run(sql: string, params?: SqlParams): SqlRunResult
  exec(sql: string): void
  /**
   * Synchronous atomic write transaction (`BEGIN IMMEDIATE` on Bun; `storage.transactionSync` on DO).
   * Supports nesting. Rejects Promise-returning callbacks (rolling back instead of committing early).
   */
  transaction<T>(fn: () => T): T
  /** True for UNIQUE / CHECK / FOREIGN KEY / NOT NULL SQLite constraint violations. */
  isConstraintError(error: unknown): boolean
}

/** Anything that carries a driver (e.g. the Bun `Database` returned by `openDatabase`). */
export interface SqliteDriverHost {
  readonly sqliteDriver: SqliteDriver
}

export type SqliteDriverSource = SqliteDriver | SqliteDriverHost

export function resolveSqliteDriver(source: SqliteDriverSource): SqliteDriver {
  return 'sqliteDriver' in source ? source.sqliteDriver : source
}

const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER)
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

/** Normalizes one binding identically for every driver (`key` is only used for error messages). */
export function normalizeSqlValue(key: string, value: unknown): NormalizedSqlValue {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`Non-finite SQLite binding for ${key}: ${value}`)
    return value
  }
  if (typeof value === 'bigint') {
    if (value < MIN_SAFE || value > MAX_SAFE) {
      throw new RangeError(`SQLite binding for ${key} is outside the safe integer range`)
    }
    return Number(value)
  }
  throw new TypeError(`Unsupported SQLite binding for ${key}`)
}

/** Alias kept for call sites that think in terms of "params". */
export const normalizeSqlParam = normalizeSqlValue

/** Normalizes every entry of a named-params object (extra keys are kept; drivers decide what to bind). */
export function normalizeSqlParams(params: SqlParams): Record<string, NormalizedSqlValue> {
  return Object.fromEntries(Object.entries(params).map(([key, value]) => [key, normalizeSqlValue(key, value)]))
}

const isThenable = (value: unknown): boolean =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  'then' in value &&
  typeof value.then === 'function'

/** Throws (inside the transaction, forcing a rollback) when a transaction callback returned a thenable. */
export function assertSyncTransactionResult<T>(result: T): T {
  if (isThenable(result)) {
    // Swallow the orphaned promise's rejection; the TypeError below is the reported failure.
    Promise.resolve(result).catch(() => undefined)
    throw new TypeError('SqliteDriver.transaction callback must be synchronous')
  }
  return result
}

const CONSTRAINT_MESSAGE = /SQLITE_CONSTRAINT|(?:UNIQUE|FOREIGN KEY|CHECK|NOT NULL) constraint failed/i
const UNIQUE_MESSAGE = /SQLITE_CONSTRAINT_(?:UNIQUE|PRIMARYKEY)|UNIQUE constraint failed/i

const errorCode = (error: Error): string => ('code' in error && typeof error.code === 'string' ? error.code : '')

/** Portable (message/code based) constraint-violation check usable by any driver. */
export function isSqliteConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return errorCode(error).startsWith('SQLITE_CONSTRAINT') || CONSTRAINT_MESSAGE.test(error.message)
}

/** Portable UNIQUE / PRIMARY KEY violation check. */
export function isSqliteUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return UNIQUE_MESSAGE.test(errorCode(error)) || UNIQUE_MESSAGE.test(error.message)
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))
