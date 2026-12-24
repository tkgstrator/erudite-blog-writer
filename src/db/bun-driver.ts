import { Database, SQLiteError } from 'bun:sqlite'
import {
  assertSyncTransactionResult,
  isSqliteConstraintError,
  type NormalizedSqlValue,
  normalizeSqlParams,
  type SqliteDriver,
  type SqliteDriverHost,
  type SqlParams
} from '@/db/driver'

type Bindings = Record<string, NormalizedSqlValue>

/** Fails fast unless the connection was opened with `strict: true` (missing named params must throw). */
const assertStrictBindings = (db: Database): void => {
  const missingParamThrows = ((): boolean => {
    try {
      db.query('SELECT :strict_probe AS v').get({})
      return false
    } catch {
      return true
    }
  })()
  if (!missingParamThrows) throw new Error('Bun SQLite driver requires a Database opened with { strict: true }')
}

/** `SqliteDriver` over a Bun `Database` (must be opened with `strict: true`, as `openDatabase` does). */
export function createBunSqliteDriver(db: Database): SqliteDriver {
  assertStrictBindings(db)
  return {
    all: <Row>(sql: string, params: SqlParams = {}): Row[] =>
      db.query<Row, Bindings>(sql).all(normalizeSqlParams(params)),
    get: <Row>(sql: string, params: SqlParams = {}): Row | null => {
      const row: Row | null | undefined = db.query<Row, Bindings>(sql).get(normalizeSqlParams(params))
      return row === undefined || row === null ? null : row
    },
    run: (sql: string, params: SqlParams = {}) => ({ changes: db.query(sql).run(normalizeSqlParams(params)).changes }),
    exec: (sql: string): void => {
      db.exec(sql)
    },
    // Nested calls become SAVEPOINTs; the sync assertion throws INSIDE the transaction so it rolls back.
    transaction: <T>(fn: () => T): T => db.transaction(() => assertSyncTransactionResult(fn())).immediate(),
    isConstraintError: (error: unknown): boolean =>
      (error instanceof SQLiteError && typeof error.code === 'string' && error.code.startsWith('SQLITE_CONSTRAINT')) ||
      isSqliteConstraintError(error)
  }
}

/** A Bun `Database` that also carries its `SqliteDriver` (so `new BlogwriterStore(db)` keeps working). */
export class BunSqliteDatabase extends Database implements SqliteDriverHost {
  readonly sqliteDriver: SqliteDriver = createBunSqliteDriver(this)
}
