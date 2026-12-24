import { afterEach, describe, expect, test } from 'bun:test'
import { FakeSqlStorage } from '@tests/cf-harness'
import { accept, LEASE, newJob, reservation, sha } from '@tests/store-harness'
import { createDurableObjectSqliteDriver } from '@/cloudflare/do-sqlite-driver'
import type { SqliteDriver } from '@/db/driver'
import { migrateDriver, SCHEMA_VERSION } from '@/db/migrations'
import { BlogwriterStore } from '@/db/store'

const storages: FakeSqlStorage[] = []
afterEach(() => {
  for (const storage of storages.splice(0)) storage.close()
})

const setup = () => {
  const storage = new FakeSqlStorage()
  storages.push(storage)
  const driver = createDurableObjectSqliteDriver(storage)
  return { storage, driver }
}

const migrated = () => {
  const ctx = setup()
  expect(migrateDriver(ctx.driver)).toBe(SCHEMA_VERSION)
  const tokens = { n: 0 }
  const store = BlogwriterStore.fromDriver(ctx.driver, () => `do-token-${++tokens.n}`)
  return { ...ctx, store }
}

const claimOrThrow = (store: BlogwriterStore, now: number) => {
  const claimed = store.claimNextJob('do-1', now, LEASE)
  if (claimed === null) throw new Error('expected a claimable job')
  return claimed
}

describe('FakeSqlStorage enforces Durable Object restrictions', () => {
  test('refuses PRAGMA / transaction control, named bindings and non-normalized types', () => {
    const { storage } = setup()
    expect(() => storage.sql.exec('PRAGMA user_version')).toThrow(/not authorized/)
    expect(() => storage.sql.exec('BEGIN')).toThrow(/not authorized/)
    expect(() => storage.sql.exec('SELECT :a', 1)).toThrow(/named bindings/)
    expect(() => storage.sql.exec('SELECT @a')).toThrow(/named bindings/)
    expect(() => storage.sql.exec('SELECT ?', true)).toThrow(TypeError)
    expect(() => storage.sql.exec('SELECT ?', undefined)).toThrow(TypeError)
    expect(() => storage.sql.exec('SELECT ?', 1n)).toThrow(TypeError)
    expect(() => storage.sql.exec('SELECT ?, ?', 1)).toThrow(RangeError)
    expect(storage.sql.exec("SELECT ':lit' AS v").toArray()).toEqual([{ v: ':lit' }])
  })

  test('cursors are lazy and rowsWritten is inflated', () => {
    const { storage } = setup()
    storage.sql.exec('CREATE TABLE t (a INTEGER)').toArray()
    const cursor = storage.sql.exec('INSERT INTO t (a) VALUES (?)', 1)
    expect(storage.sql.exec('SELECT COUNT(*) AS n FROM t').toArray()).toEqual([{ n: 0 }])
    expect(cursor.executed).toBe(false)
    cursor.toArray()
    expect(cursor.rowsWritten).toBe(8)
    expect(storage.sql.exec('SELECT COUNT(*) AS n FROM t').toArray()).toEqual([{ n: 1 }])
  })
})

describe('createDurableObjectSqliteDriver', () => {
  test('compiles :name params, normalizes values and always drains cursors', () => {
    const { storage, driver } = setup()
    driver.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, flag INTEGER, note TEXT, big INTEGER)')
    driver.run('INSERT INTO t (id, flag, note, big) VALUES (:id, :flag, :note, :big)', {
      id: 1,
      flag: true,
      note: undefined,
      big: 9n
    })
    expect(driver.get('SELECT flag, note, big FROM t WHERE id = :id AND id = :id', { id: 1 })).toEqual({
      flag: 1,
      note: null,
      big: 9
    })
    expect(driver.get('SELECT * FROM t WHERE id = :id', { id: 404 })).toBeNull()
    driver.exec('INSERT INTO t (id) VALUES (2)')
    expect(driver.all<{ id: number }>('SELECT id FROM t ORDER BY id').map((row) => row.id)).toEqual([1, 2])
    expect(storage.cursors.every((cursor) => cursor.executed)).toBe(true)
    expect(() => driver.get('SELECT :missing')).toThrow(RangeError)
  })

  test('run().changes is the exact SQLite changes() count, never rowsWritten', () => {
    const { storage, driver } = setup()
    driver.exec('CREATE TABLE t (a INTEGER)')
    for (const a of [1, 2, 3]) driver.run('INSERT INTO t (a) VALUES (:a)', { a })
    expect(driver.run('UPDATE t SET a = a + 10 WHERE a >= :min', { min: 2 }).changes).toBe(2)
    const updateCursor = storage.cursors.at(-2)
    expect(updateCursor?.rowsWritten).toBe(11)
    expect(storage.statements.at(-1)).toBe('SELECT changes() AS c')
    expect(driver.run('DELETE FROM t WHERE a = :a', { a: 999 }).changes).toBe(0)
  })

  test('never issues PRAGMA while migrating; migrations are idempotent', () => {
    const { storage, driver } = setup()
    expect(migrateDriver(driver)).toBe(SCHEMA_VERSION)
    expect(migrateDriver(driver)).toBe(SCHEMA_VERSION)
    expect(storage.statements.some((sql) => /^\s*PRAGMA/i.test(sql))).toBe(false)
    const versions = driver.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version')
    expect(versions.map((row) => row.version)).toEqual([1, 2, 3])
  })

  test('transaction: Promise-returning callbacks throw and roll back; nested failures roll back only inner', () => {
    const { driver } = setup()
    driver.exec('CREATE TABLE t (a INTEGER UNIQUE)')
    const asyncTx = () =>
      driver.transaction(() => {
        driver.run('INSERT INTO t (a) VALUES (:a)', { a: 1 })
        return Promise.resolve('too late')
      })
    expect(asyncTx).toThrow(/must be synchronous/)
    expect(driver.get('SELECT COUNT(*) AS n FROM t')).toEqual({ n: 0 })
    driver.transaction(() => {
      driver.run('INSERT INTO t (a) VALUES (:a)', { a: 2 })
      expect(() =>
        driver.transaction(() => {
          driver.run('INSERT INTO t (a) VALUES (:a)', { a: 3 })
          throw new Error('inner')
        })
      ).toThrow('inner')
    })
    expect(driver.all<{ a: number }>('SELECT a FROM t ORDER BY a')).toEqual([{ a: 2 }])
  })

  test('isConstraintError recognizes UNIQUE violations', () => {
    const { driver } = setup()
    driver.exec('CREATE TABLE t (a INTEGER UNIQUE)')
    driver.run('INSERT INTO t (a) VALUES (:a)', { a: 1 })
    const failure = (() => {
      try {
        driver.run('INSERT INTO t (a) VALUES (:a)', { a: 1 })
        return null
      } catch (error) {
        return error
      }
    })()
    expect(driver.isConstraintError(failure)).toBe(true)
    expect(driver.isConstraintError(new Error('other'))).toBe(false)
  })
})

describe('BlogwriterStore over the Durable Object driver', () => {
  test('enqueue dedups by delivery id and by PR merge (ON CONFLICT DO NOTHING RETURNING -> null)', () => {
    const { store } = migrated()
    expect(store.enqueueWebhookDelivery(accept('d1', newJob(1)))).toEqual({ kind: 'accepted', jobId: 1 })
    expect(store.enqueueWebhookDelivery(accept('d1', newJob(1)))).toEqual({
      kind: 'duplicate',
      reason: 'duplicate_delivery_id'
    })
    expect(store.enqueueWebhookDelivery(accept('d2', newJob(1)))).toEqual({
      kind: 'duplicate',
      reason: 'duplicate_pr_merge'
    })
    expect(store.getQueueStats().jobs.pending).toBe(1)
    expect(store.getNextWakeAtMs(0)).toBe(1)
  })

  test('claim / heartbeat / complete, with fenced RETURNING ignoring inflated rowsWritten', () => {
    const { storage, store } = migrated()
    store.enqueueWebhookDelivery(accept('d1', newJob(1)))
    const claimed = claimOrThrow(store, 100)
    expect(claimed).toMatchObject({ claimToken: 'do-token-1', job: { status: 'running', attempts: 1 } })
    expect(store.heartbeatJob(1, 'wrong-token', 200, LEASE)).toBe(false)
    expect(storage.cursors.at(-1)?.rowsWritten).toBe(5)
    expect(store.heartbeatJob(1, claimed.claimToken, 200, LEASE)).toBe(true)
    expect(store.getJob(1)?.leaseUntilMs).toBe(200 + LEASE)
    expect(() => store.completeJob(1, 'wrong-token', 300, { prNumber: 9, commitOid: sha(9) })).toThrow(/Lease lost/)
    store.completeJob(1, claimed.claimToken, 300, { prNumber: 9, commitOid: sha(9) })
    expect(store.getJob(1)).toMatchObject({ status: 'completed', resultPrNumber: 9, claimToken: null })
    expect(store.getNextWakeAtMs(400)).toBeNull()
  })

  test('retry scheduling, dead-lettering, operator retry and exact reclaim counts', () => {
    const { store } = migrated()
    store.enqueueWebhookDelivery(accept('d1', newJob(1, { maxAttempts: 2 })))
    const first = claimOrThrow(store, 10)
    const error = { code: 'X', message: 'boom' }
    expect(store.scheduleRetryJob(1, first.claimToken, 20, 5_000, error)).toBe('scheduled')
    expect(store.getNextWakeAtMs(20)).toBe(5_000)
    expect(store.claimNextJob('do-1', 4_999, LEASE)).toBeNull()
    claimOrThrow(store, 5_000)
    // Lease expires: exhausted attempts -> the sweep reports exactly one failure (not an inflated rowsWritten).
    expect(store.reclaimExpiredLeases(5_000 + LEASE + 1)).toEqual({ reclaimed: 0, reconcileOnly: 0, failed: 1 })
    expect(store.getJob(1)?.status).toBe('failed')
    expect(store.retryFailedJob(1, 70_000)).toBe(true)
    expect(store.retryFailedJob(1, 70_000)).toBe(false)
    expect(store.getJob(1)).toMatchObject({ status: 'pending', attempts: 0 })
    expect(store.pruneOldDeliveries(2)).toBe(1)
  })

  test('lifecycle reserve / activate / transition and settings documents', () => {
    const { store } = migrated()
    store.enqueueWebhookDelivery(accept('d1', newJob(1)))
    const { claimToken } = claimOrThrow(store, 10)
    const reserved = store.reserveLifecycle(1, claimToken, 11, reservation(1))
    if (!reserved.ok) throw new Error('reservation failed')
    expect(store.reserveLifecycle(1, claimToken, 12, reservation(1, { branchName: 'other' }))).toEqual({
      ok: false,
      conflict: expect.any(String)
    })
    const id = reserved.lifecycle.id
    store.activateLifecycle(1, claimToken, 13, id, 77, null, sha(5), [{ number: 1, sha: sha(1), title: 'PR 1' }])
    expect(store.getActiveLifecycle(1)).toMatchObject({ id, lifecycleState: 'active', prNumber: 77 })
    expect(store.transitionLifecycleState(id, ['active'], 'frozen', 14)).toBe(true)
    expect(store.transitionLifecycleState(id, ['active'], 'frozen', 15)).toBe(false)
    expect(store.getQueueStats().lifecycles.frozen).toBe(1)

    expect(store.getSettingJson('agent_settings')).toBeNull()
    expect(store.setSettingJson('agent_settings', '{"model":"a"}', 1).valueJson).toBe('{"model":"a"}')
    expect(store.setSettingJson('agent_settings', '{"model":"b"}', 2)).toEqual({
      key: 'agent_settings',
      valueJson: '{"model":"b"}',
      updatedAtMs: 2
    })
    expect(store.deleteSetting('agent_settings')).toBe(true)
    expect(store.deleteSetting('agent_settings')).toBe(false)
  })

  test('a failing transaction inside the store leaves no partial rows', () => {
    const { driver } = migrated()
    const insertThenFail = (d: SqliteDriver) =>
      d.transaction(() => {
        d.run('INSERT INTO app_settings (key, value_json, updated_at) VALUES (:k, :v, :t)', { k: 'a', v: '{}', t: 1 })
        return Promise.reject(new Error('async'))
      })
    expect(() => insertThenFail(driver)).toThrow(TypeError)
    expect(driver.get('SELECT COUNT(*) AS n FROM app_settings')).toEqual({ n: 0 })
  })
})
