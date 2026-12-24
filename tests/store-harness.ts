import type { Database } from 'bun:sqlite'
import { afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore } from '@/db/store'
import type { ClaimedJob, NewJobInput, ReserveLifecycleInput } from '@/types'

export const LEASE = 60_000
export const sha = (n: number): string => n.toString(16).padStart(40, '0')

export const newJob = (n: number, overrides: Partial<NewJobInput> = {}): NewJobInput => ({
  sourceRepoId: 1,
  sourceRepoFullName: 'owner/one',
  prNumber: n,
  mergeCommitSha: sha(n),
  prTitle: `PR ${n}`,
  prUrl: `https://github.com/owner/one/pull/${n}`,
  baseBranch: 'main',
  mergedAtMs: 1000 * n,
  ...overrides
})

export const reservation = (repoId: number, overrides: Partial<ReserveLifecycleInput> = {}): ReserveLifecycleInput => ({
  sourceRepoId: repoId,
  sourceRepoFullName: `owner/repo${repoId}`,
  baseOid: sha(900 + repoId),
  branchName: `blogwriter/repo${repoId}-20260101-abcdef`,
  filePath: `blog/2026/01/repo${repoId}.md`,
  ...overrides
})

export const accept = (deliveryId: string, job: NewJobInput, at = 1) =>
  ({ kind: 'accepted', deliveryId, event: 'pull_request', receivedAtMs: at, job }) as const

export interface Harness {
  readonly dbs: readonly Database[]
  readonly a: BlogwriterStore
  /** A second connection to the same database (the same store object for in-memory). */
  readonly b: BlogwriterStore
}

const cleanups: Array<() => void> = []
export const registerCleanup = (fn: () => void): void => {
  cleanups.push(fn)
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const counter = () => {
  const state = { n: 0 }
  return () => `token-${++state.n}`
}

export const openMemory = (): Harness => {
  const db = openDatabase(':memory:')
  cleanups.push(() => db.close())
  const store = new BlogwriterStore(db, counter())
  return { dbs: [db], a: store, b: store }
}

export const openDisk = (): Harness => {
  const dir = mkdtempSync(join(tmpdir(), 'blogwriter-store-'))
  const path = join(dir, 'nested', 'blogwriter.db')
  const [first, second] = [openDatabase(path), openDatabase(path)]
  cleanups.push(() => {
    first.close()
    second.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const next = counter()
  return { dbs: [first, second], a: new BlogwriterStore(first, next), b: new BlogwriterStore(second, next) }
}

export const claim = (store: BlogwriterStore, now: number, worker = 'w1'): ClaimedJob => {
  const claimed = store.claimNextJob(worker, now, LEASE)
  if (claimed === null) throw new Error('expected a claimable job')
  return claimed
}

export const pragma = (db: Database, name: string): unknown => {
  const row = db.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get()
  return row === null ? null : Object.values(row)[0]
}
