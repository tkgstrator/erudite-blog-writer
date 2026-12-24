import { Database } from 'bun:sqlite'
import { orElse } from '@tests/support'
import type { DurableObjectSqlStorageLike } from '@/cloudflare/do-sqlite-driver'

/**
 * Faithful-enough fake of a SQLite-backed Durable Object `ctx.storage` (`sql.exec` + `transactionSync`), backed by an
 * in-memory `bun:sqlite` database. It deliberately enforces the DO restrictions the real driver must cope with:
 * - `PRAGMA` and raw transaction control statements are refused;
 * - only positional `?` bindings of type `string | number | null` are accepted (no named params, booleans, bigints);
 * - cursors are lazy: the statement only runs when drained (`toArray()` / iteration);
 * - `rowsWritten` is artificially inflated (`changes * 3 + 5` for writes) so any driver relying on it breaks.
 */

export interface FakeCursor {
  toArray(): unknown[]
  [Symbol.iterator](): Iterator<unknown>
  readonly rowsWritten: number
  readonly executed: boolean
}

const READ_ONLY = /^\s*(?:SELECT|WITH)\b/i
const FORBIDDEN = /^\s*(?:PRAGMA|BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i
const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/g
const NAMED_PARAM = /(?<![\w:])[:@$][A-Za-z_]|\?\d/

export class FakeSqlStorage implements DurableObjectSqlStorageLike {
  readonly db = new Database(':memory:')
  /** Every statement passed to `sql.exec`, in order. */
  readonly statements: string[] = []
  readonly cursors: FakeCursor[] = []
  private depth = 0
  private savepoints = 0

  constructor() {
    this.db.exec('PRAGMA foreign_keys = ON')
  }

  readonly sql = {
    exec: (query: string, ...bindings: unknown[]): FakeCursor => {
      if (FORBIDDEN.test(query)) throw new Error(`not authorized: ${query.trim().split(/\s+/)[0]}`)
      if (NAMED_PARAM.test(query.replace(QUOTED, "''"))) throw new Error('named bindings are not supported')
      const params: Array<string | number | null> = []
      for (const value of bindings) {
        if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
          throw new TypeError(`Unsupported binding type: ${typeof value}`)
        }
        params.push(value)
      }
      const statement = this.db.prepare(query)
      if (statement.paramsCount !== bindings.length) {
        throw new RangeError(`Wrong number of bindings: expected ${statement.paramsCount}, got ${bindings.length}`)
      }
      this.statements.push(query)
      const state: { rows: unknown[] | null; rowsWritten: number } = { rows: null, rowsWritten: 0 }
      const run = (): unknown[] => {
        if (state.rows !== null) return state.rows
        const rows: unknown[] = statement.all(...params)
        state.rows = rows
        if (!READ_ONLY.test(query)) {
          const changes = orElse(this.db.query<{ c: number }, []>('SELECT changes() AS c').get()?.c, 0)
          state.rowsWritten = changes * 3 + 5
        }
        return state.rows
      }
      const cursor: FakeCursor = {
        toArray: () => [...run()],
        [Symbol.iterator]: () => run()[Symbol.iterator](),
        get rowsWritten() {
          return state.rowsWritten
        },
        get executed() {
          return state.rows !== null
        }
      }
      this.cursors.push(cursor)
      return cursor
    }
  }

  transactionSync<T>(closure: () => T): T {
    const outer = this.depth === 0
    const name = `fake_sp_${++this.savepoints}`
    this.db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`)
    this.depth += 1
    try {
      const result = closure()
      this.depth -= 1
      this.db.exec(outer ? 'COMMIT' : `RELEASE ${name}`)
      return result
    } catch (error) {
      this.depth -= 1
      this.db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO ${name}; RELEASE ${name}`)
      throw error
    }
  }

  close(): void {
    this.db.close()
  }
}

export type AlarmCall = { readonly op: 'set'; readonly at: number } | { readonly op: 'delete' }

/** `FakeSqlStorage` plus a recording alarm API (`setAlarm` / `deleteAlarm` / `getAlarm`). */
export class FakeDurableStorage extends FakeSqlStorage {
  readonly alarmCalls: AlarmCall[] = []
  alarm: number | null = null

  setAlarm(scheduledTime: number): Promise<void> {
    this.alarmCalls.push({ op: 'set', at: scheduledTime })
    this.alarm = scheduledTime
    return Promise.resolve()
  }

  deleteAlarm(): Promise<void> {
    this.alarmCalls.push({ op: 'delete' })
    this.alarm = null
    return Promise.resolve()
  }

  getAlarm(): Promise<number | null> {
    return Promise.resolve(this.alarm)
  }
}

/** Fake `DurableObjectState` slice: storage + a `waitUntil` that collects promises for the test to await. */
export function createFakeDurableContext() {
  const storage = new FakeDurableStorage()
  const pending: Promise<unknown>[] = []
  return {
    storage,
    pending,
    waitUntil: (promise: Promise<unknown>): void => {
      pending.push(promise)
    },
    settle: async (): Promise<void> => {
      await Promise.allSettled(pending.splice(0))
    }
  }
}
