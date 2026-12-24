import type { DurableObjectSqlStorageLike } from '@/cloudflare/do-sqlite-driver'
import type { FetchFn } from '@/github/http'

/**
 * Worker / Durable Object environment: two bindings plus string `vars` and secrets
 * (`GITHUB_WEBHOOK_SECRET`, `GITHUB_TOKEN`, `LLM_API_KEY`, `ADMIN_API_TOKEN`, ...).
 */
export interface WorkerEnv {
  readonly BLOGWRITER_COORDINATOR: DurableObjectNamespace
  /** Workers Static Assets (`dist/web`); absent when the Worker is deployed without assets. */
  readonly ASSETS?: Fetcher
  readonly [key: string]: unknown
}

/** Structural slice of `DurableObjectState` used by the coordinator (fakeable in tests). */
export interface CoordinatorContext {
  readonly storage: DurableObjectSqlStorageLike & {
    setAlarm(scheduledTime: number): Promise<void>
    deleteAlarm(): Promise<void>
  }
  waitUntil(promise: Promise<unknown>): void
}

/** The single global coordinator instance (`idFromName`). */
export const COORDINATOR_NAME = 'default'

/** Hard per-job wall-clock budget, well below Cloudflare's ~15 min `alarm()` cap. */
export const JOB_DEADLINE_MS = 12 * 60 * 1000
/** After an abort, how long a job may take to unwind before the alarm abandons it. */
export const ABORT_GRACE_MS = 30_000
/** Watchdog alarm fires this long after the lease would expire (eviction recovery). */
export const WATCHDOG_SLACK_MS = 1_000
/** While boot fails (bad config), the alarm keeps re-arming at this cadence so queued jobs are never stranded. */
export const BOOT_RETRY_MS = 60_000
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const RETRY_BACKOFF = { baseMs: 30_000, maxMs: 3_600_000 } as const

/** Paths routed to the coordinator (everything else is static assets). Mirrors `run_worker_first`. */
export function isCoordinatorPath(pathname: string): boolean {
  return (
    pathname === '/healthz' ||
    pathname === '/webhooks' ||
    pathname.startsWith('/webhooks/') ||
    pathname === '/api' ||
    pathname.startsWith('/api/')
  )
}

/** String-valued `vars` / secrets only (bindings are objects and are dropped) for `loadConfigCore`. */
export function envToRecord(env: WorkerEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) => (typeof value === 'string' ? [[key, value] as const] : []))
  )
}

/** `fetch` re-bound to the global (a detached `globalThis.fetch` throws "Illegal invocation" on Workers). */
export const workersFetch: FetchFn = (input, init) => fetch(input, init)
