import { assertSyncTransactionResult, isSqliteConstraintError, type SqliteDriver, type SqlParams } from '@/db/driver'
import { bindNamedSql, compileNamedSql } from '@/db/named-sql'

/**
 * Structural slice of Cloudflare's `SqlStorage` the driver relies on (lets tests inject a fake without
 * `@cloudflare/workers-types` at runtime).
 */
export interface DurableObjectSqlLike {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): unknown[] }
}

/** Structural slice of `DurableObjectStorage` (`ctx.storage`). */
export interface DurableObjectSqlStorageLike {
  readonly sql: DurableObjectSqlLike
  transactionSync<T>(closure: () => T): T
}

const execNamed = (storage: DurableObjectSqlStorageLike, sql: string, params: SqlParams | undefined): unknown[] => {
  const compiled = compileNamedSql(sql)
  // ALWAYS drain the cursor: an undrained DO cursor may not have executed (or finished) the statement yet.
  return storage.sql.exec(compiled.sql, ...bindNamedSql(compiled, params)).toArray()
}

/**
 * Row-shape trust boundary: like `bun:sqlite`'s `query<Row>()`, a row's shape is fixed by the caller's SELECT,
 * so only the container is checked at runtime.
 */
const isRowArray = <Row>(rows: unknown): rows is Row[] => Array.isArray(rows)

/**
 * `SqliteDriver` over a SQLite-backed Durable Object's `ctx.storage`.
 * - `:name` parameters are compiled to positional `?` bindings (`compileNamedSql` + `bindNamedSql`).
 * - `get()` is the first row of `all()` or `null` (never `cursor.one()`, which throws on 0 or >1 rows).
 * - `run().changes` is SQLite's `changes()` read in the same synchronous turn (never the billing `rowsWritten`).
 * - `transaction()` is `storage.transactionSync()`; a Promise-returning callback throws inside it (rollback).
 * - No PRAGMA is ever issued (Durable Objects reject most of them).
 */
export function createDurableObjectSqliteDriver(storage: DurableObjectSqlStorageLike): SqliteDriver {
  const all = <Row>(sql: string, params?: SqlParams): Row[] => {
    const rows = execNamed(storage, sql, params)
    if (!isRowArray<Row>(rows)) throw new TypeError('SqlStorage cursor did not return an array')
    return rows
  }
  return {
    all,
    get: <Row>(sql: string, params?: SqlParams): Row | null => {
      const [first] = all<Row>(sql, params)
      return first === undefined || first === null ? null : first
    },
    run: (sql, params) => {
      execNamed(storage, sql, params)
      const [row] = storage.sql.exec('SELECT changes() AS c').toArray()
      const raw = typeof row === 'object' && row !== null && 'c' in row ? row.c : undefined
      const changes = typeof raw === 'number' ? raw : Number(raw === undefined || raw === null ? 0 : raw)
      return { changes: Number.isFinite(changes) ? changes : 0 }
    },
    exec: (sql) => {
      storage.sql.exec(sql).toArray()
    },
    transaction: <T>(fn: () => T): T => storage.transactionSync(() => assertSyncTransactionResult(fn())),
    isConstraintError: isSqliteConstraintError
  }
}

/** Short alias matching the design document naming. */
export const createDoSqliteDriver = createDurableObjectSqliteDriver
