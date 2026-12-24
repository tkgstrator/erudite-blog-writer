import type { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { BunSqliteDatabase, createBunSqliteDriver } from '@/db/bun-driver'
import { migrateDriver, SCHEMA_VERSION } from '@/db/migrations'

export { SCHEMA_VERSION }

const readUserVersion = (db: Database): number => {
  const row = db.query<{ user_version: number }, []>('PRAGMA user_version').get()
  return row === null ? 0 : row.user_version
}

/**
 * Applies all pending portable migrations. Legacy databases (versioned only by `PRAGMA user_version`) are bridged
 * into `schema_migrations` inside the bootstrap `BEGIN IMMEDIATE`, and `user_version` is kept in lockstep with
 * every upgrade step (in the same transaction).
 */
export function migrate(db: Database): number {
  const driver = db instanceof BunSqliteDatabase ? db.sqliteDriver : createBunSqliteDriver(db)
  return migrateDriver(driver, {
    readLegacyVersion: () => readUserVersion(db),
    writeLegacyVersion: (version) => {
      if (!Number.isInteger(version) || version < 0) throw new RangeError(`Invalid schema version ${version}`)
      db.exec(`PRAGMA user_version = ${version}`)
    }
  })
}

/** Opens (creating if needed) the SQLite database with maximum durability settings and runs migrations. */
export function openDatabase(path: string): BunSqliteDatabase {
  const inMemory = path === ':memory:' || path === ''
  if (!inMemory) mkdirSync(dirname(path), { recursive: true })
  const db = new BunSqliteDatabase(path, { create: true, strict: true })
  // busy_timeout first so the journal_mode switch itself waits on concurrent openers.
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  migrate(db)
  return db
}
