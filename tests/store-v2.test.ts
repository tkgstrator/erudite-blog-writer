import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { accept, claim, LEASE, newJob, openMemory, pragma, registerCleanup, reservation } from '@tests/store-harness'
import { must } from '@tests/support'
import { createBunSqliteDriver } from '@/db/bun-driver'
import { assertSyncTransactionResult, normalizeSqlValue } from '@/db/driver'
import { MIGRATIONS, migrateDriver, SCHEMA_VERSION } from '@/db/migrations'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'

const tempPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'blogwriter-v2-'))
  registerCleanup(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'legacy.db')
}

const versions = (db: Database): number[] =>
  db
    .query<{ version: number }, []>('SELECT version FROM schema_migrations ORDER BY version')
    .all()
    .map((row) => row.version)

/** A database exactly as the v1 (user_version-only) release left it, with one job row. */
const createLegacyV1 = (path: string): void => {
  const legacy = new Database(path, { create: true, strict: true })
  legacy.exec('PRAGMA journal_mode = WAL')
  for (const statement of must(MIGRATIONS[0], 'v1 migration statements')) legacy.exec(statement)
  legacy.exec('PRAGMA user_version = 1')
  legacy
    .query(
      `INSERT INTO jobs (source_repo_id, source_repo_full_name, pr_number, merge_commit_sha, delivery_id, pr_title,
         pr_url, base_branch, merged_at, status, next_run_at, created_at, updated_at)
       VALUES (1, 'owner/one', 7, :sha, 'd-legacy', 'PR 7', 'https://x/7', 'main', 7000, 'pending', 0, 1, 1)`
    )
    .run({ sha: '7'.repeat(40) })
  legacy.close()
}

describe('portable migrations', () => {
  test('fresh database records every version and keeps user_version in lockstep', () => {
    const { dbs } = openMemory()
    const db = must(dbs[0], 'first database')
    expect(SCHEMA_VERSION).toBe(3)
    expect(versions(db)).toEqual([1, 2, 3])
    expect(pragma(db, 'user_version')).toBe(3)
  })

  test('upgrades a legacy v1 database to v3 without losing data, idempotently', () => {
    const path = tempPath()
    createLegacyV1(path)
    const first = openDatabase(path)
    expect(versions(first)).toEqual([1, 2, 3])
    expect(pragma(first, 'user_version')).toBe(3)
    const store = new BlogwriterStore(first)
    expect(store.getQueueStats().jobs.pending).toBe(1)
    expect(store.setSettingJson('agent', '{"model":"x"}', 5).updatedAtMs).toBe(5)
    first.close()
    const second = openDatabase(path)
    registerCleanup(() => second.close())
    expect(versions(second)).toEqual([1, 2, 3])
    const reopened = new BlogwriterStore(second)
    expect(reopened.getSettingJson('agent')?.valueJson).toBe('{"model":"x"}')
    expect(reopened.listRecentJobs()[0]?.prNumber).toBe(7)
  })

  test('refuses databases newer than the supported version', () => {
    const path = tempPath()
    const newer = new Database(path, { create: true, strict: true })
    newer.exec('PRAGMA user_version = 99')
    newer.close()
    expect(() => openDatabase(path)).toThrow(/newer than supported/)
  })

  test('migrateDriver runs on a bare driver without any legacy hooks', () => {
    const db = new Database(':memory:', { strict: true })
    registerCleanup(() => db.close())
    const driver = createBunSqliteDriver(db)
    expect(migrateDriver(driver)).toBe(3)
    expect(migrateDriver(driver)).toBe(3)
    expect(pragma(db, 'user_version')).toBe(0)
  })
})

describe('driver value normalization and transactions', () => {
  test('normalizes values identically for every driver', () => {
    expect(normalizeSqlValue('a', undefined)).toBeNull()
    expect(normalizeSqlValue('a', true)).toBe(1)
    expect(normalizeSqlValue('a', 9n)).toBe(9)
    expect(() => normalizeSqlValue('a', Number.NaN)).toThrow(TypeError)
    expect(() => normalizeSqlValue('a', 2n ** 60n)).toThrow(RangeError)
    expect(() => normalizeSqlValue('a', {})).toThrow(TypeError)
    expect(() => assertSyncTransactionResult(Promise.resolve(1))).toThrow(/synchronous/)
  })

  test('rejects non-strict connections and rolls back async transaction callbacks', () => {
    const loose = new Database(':memory:')
    registerCleanup(() => loose.close())
    expect(() => createBunSqliteDriver(loose)).toThrow(/strict/)
    const { a } = openMemory()
    expect(() =>
      a.driver.transaction(() => {
        a.driver.run("INSERT INTO app_settings (key, value_json, updated_at) VALUES ('k', '1', 1)")
        return Promise.resolve()
      })
    ).toThrow(TypeError)
    expect(a.getSettingJson('k')).toBeNull()
  })
})

describe('FIFO-aware getNextWakeAtMs', () => {
  test('is null for an empty queue', () => {
    expect(openMemory().a.getNextWakeAtMs(0)).toBeNull()
  })

  test('a head job in backoff hides a ready newer job in the same repository', () => {
    const { a } = openMemory()
    a.enqueueWebhookDelivery(accept('d1', newJob(1), 100))
    const head = claim(a, 100)
    a.scheduleRetryJob(head.job.id, head.claimToken, 100, 50_000, { code: 'X', message: 'boom' })
    a.enqueueWebhookDelivery(accept('d2', newJob(2), 200))
    expect(a.claimNextJob('w', 300, LEASE)).toBeNull()
    expect(a.getNextWakeAtMs(300)).toBe(50_000)
  })

  test('a running job yields its lease expiry and blocks pending jobs behind it', () => {
    const { a } = openMemory()
    a.enqueueWebhookDelivery(accept('d1', newJob(1), 0))
    a.enqueueWebhookDelivery(accept('d2', newJob(2), 0))
    claim(a, 10)
    expect(a.getNextWakeAtMs(10)).toBe(10 + LEASE)
    a.enqueueWebhookDelivery(accept('d3', newJob(3, { sourceRepoId: 2, sourceRepoFullName: 'owner/two' }), 20))
    expect(a.getNextWakeAtMs(30)).toBe(30)
    expect(a.getNextWakeAtMs()).toBe(20)
  })
})

describe('listing and settings', () => {
  test('lists jobs newest first with status filter and clamped limit', () => {
    const { a } = openMemory()
    for (const n of [1, 2, 3]) a.enqueueWebhookDelivery(accept(`d${n}`, newJob(n)))
    claim(a, 5_000)
    expect(a.listRecentJobs().map((job) => job.prNumber)).toEqual([3, 2, 1])
    expect(a.listRecentJobs(0).length).toBe(1)
    expect(a.listJobs({ status: 'running' }).map((job) => job.prNumber)).toEqual([1])
    expect(a.listAllLifecycles()).toEqual([])
    expect(a.listAllLifecycles([])).toEqual([])
  })

  test('listAllLifecycles pushes a clamped LIMIT into SQL, newest first', () => {
    const { a } = openMemory()
    for (const n of [1, 2, 3]) {
      a.enqueueWebhookDelivery(accept(`d${n}`, newJob(n, { sourceRepoId: n, sourceRepoFullName: `owner/repo${n}` })))
      const { job, claimToken } = claim(a, 1_000 * n)
      a.reserveLifecycle(job.id, claimToken, 1_000 * n + 1, reservation(n))
    }
    const repos = (rows: readonly { sourceRepoId: number }[]) => rows.map((row) => row.sourceRepoId)
    expect(repos(a.listAllLifecycles())).toEqual([3, 2, 1])
    expect(repos(a.listAllLifecycles(undefined, 2))).toEqual([3, 2])
    expect(repos(a.listAllLifecycles(['reserving'], 1))).toEqual([3])
    expect(repos(a.listAllLifecycles(undefined, 0))).toEqual([3])
    expect(repos(a.listAllLifecycles(undefined, 10_000))).toEqual([3, 2, 1])
    expect(a.listAllLifecycles([], 5)).toEqual([])
  })

  test('settings upsert, read back and delete as raw JSON', () => {
    const { a } = openMemory()
    expect(a.getSettingJson('agent')).toBeNull()
    a.setSettingJson('agent', '{"v":1}', 10)
    expect(a.setSettingJson('agent', '{"v":2}', 20)).toEqual({ key: 'agent', valueJson: '{"v":2}', updatedAtMs: 20 })
    expect(() => a.setSettingJson('agent', '{nope', 30)).toThrow(/valid JSON/)
    expect(a.deleteSetting('agent')).toBe(true)
    expect(a.deleteSetting('agent')).toBe(false)
  })
})
