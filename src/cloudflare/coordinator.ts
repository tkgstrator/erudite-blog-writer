import { DurableObject } from 'cloudflare:workers'
import { type Clock, createSystemClock } from '@/clock'
import { type AlarmJobDeps, runClaimedJob } from '@/cloudflare/alarm-job'
import { createDurableObjectSqliteDriver } from '@/cloudflare/do-sqlite-driver'
import {
  BOOT_RETRY_MS,
  type CoordinatorContext,
  DELIVERY_RETENTION_MS,
  envToRecord,
  JOB_DEADLINE_MS,
  PRUNE_INTERVAL_MS,
  RETRY_BACKOFF,
  WATCHDOG_SLACK_MS,
  type WorkerEnv,
  workersFetch
} from '@/cloudflare/env'
import { type AppConfig, type LogLevel, loadConfigCore } from '@/config-core'
import { migrateDriver } from '@/db/migrations'
import { BlogwriterStore } from '@/db/store'
import { createGitHubAuthProvider } from '@/github/auth'
import { createGitHubClient, type GitHubClient } from '@/github/client'
import type { FetchFn } from '@/github/http'
import { createCoreApp } from '@/http/app'
import { createModelCatalog } from '@/llm/models'
import { createLogger, type Logger } from '@/logger'
import { type GeneratorFactory, type ProcessJobDeps, processJob } from '@/pipeline/process-job'
import { resolveHeartbeatIntervalMs } from '@/worker/loop'

/** Test seams; production uses the defaults. */
export interface CoordinatorOverrides {
  readonly clock?: Clock
  readonly logger?: Logger
  readonly fetchImpl?: FetchFn
  readonly processJob?: typeof processJob
  readonly createGenerator?: GeneratorFactory
  readonly createGitHubClient?: (signal: AbortSignal | undefined) => GitHubClient
  readonly jobDeadlineMs?: number
  readonly random?: () => number
}

export interface CoordinatorRuntime {
  fetch(request: Request): Promise<Response>
  alarm(): Promise<void>
}

const consoleSink = (level: LogLevel, line: string): void => {
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

const misconfigured = (): Response =>
  new Response(JSON.stringify({ ok: false, error: 'service_misconfigured' }), {
    status: 503,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  })

/** Synchronous boot: config, DO SQLite driver, migrations (no I/O, so no `blockConcurrencyWhile` needed). */
function boot(ctx: CoordinatorContext, env: WorkerEnv, clock: Clock, overrides: CoordinatorOverrides) {
  const config: AppConfig = loadConfigCore(envToRecord(env), { requireDataDir: false })
  const logger =
    overrides.logger === undefined
      ? createLogger(config.logLevel, clock, consoleSink).child({ runtime: 'workers' })
      : overrides.logger
  const driver = createDurableObjectSqliteDriver(ctx.storage)
  migrateDriver(driver)
  const store = BlogwriterStore.fromDriver(driver)
  const fetchImpl = overrides.fetchImpl === undefined ? workersFetch : overrides.fetchImpl
  const auth = createGitHubAuthProvider(config, clock, fetchImpl)
  const makeClient =
    overrides.createGitHubClient === undefined
      ? (signal: AbortSignal | undefined) => createGitHubClient(auth, config, clock, logger, fetchImpl, { signal })
      : overrides.createGitHubClient
  // Lazily probed on the first `GET /api/models` (no warmup: DO boots must stay I/O-free).
  const modelCatalog = createModelCatalog({ config, clock, logger, fetchImpl })
  return { config, logger, store, makeClient, baseClient: makeClient(undefined), modelCatalog }
}

type Booted = ReturnType<typeof boot>

/**
 * Framework-free coordinator logic (the `DurableObject` subclass below only delegates). Invariants:
 * every alarm change is initiated synchronously in the same turn as the SQLite write it reflects; job failures never
 * escape `alarm()`, but a failure to schedule the NEXT alarm while work remains is rethrown so the platform's built-in
 * alarm retry fires again instead of stranding the queue; one job per alarm with a heartbeat-advanced watchdog alarm
 * and a 12-minute abort deadline.
 */
export function createCoordinatorRuntime(
  ctx: CoordinatorContext,
  env: WorkerEnv,
  overrides: CoordinatorOverrides = {}
): CoordinatorRuntime {
  const clock = overrides.clock === undefined ? createSystemClock() : overrides.clock
  const booted = ((): Booted | Error => {
    try {
      return boot(ctx, env, clock, overrides)
    } catch (error) {
      const fallback = overrides.logger === undefined ? createLogger('info', clock, consoleSink) : overrides.logger
      fallback.error('coordinator boot failed; serving 503 until fixed', { error })
      return error instanceof Error ? error : new Error(String(error))
    }
  })()
  if (booted instanceof Error) {
    // Keep the pending queue reachable once the config is fixed and redeployed (storage works without config).
    // A failed `setAlarm` propagates: the platform then retries `alarm()` instead of leaving no alarm at all.
    const retryBoot = async (): Promise<void> => {
      await ctx.storage.setAlarm(clock.nowMs() + BOOT_RETRY_MS)
    }
    return { fetch: async () => misconfigured(), alarm: retryBoot }
  }

  const { config, logger, store, makeClient, baseClient, modelCatalog } = booted
  const leaseMs = config.worker.leaseMs
  const workerId = `do-${crypto.randomUUID()}`
  const state: {
    alarmRunning: boolean
    rearmRequested: boolean
    blogRepoId: number | undefined
    blogRepoPrivate: boolean | undefined
    warming: boolean
    lastPruneAtMs: number
  } = {
    alarmRunning: false,
    rearmRequested: false,
    blogRepoId: undefined,
    blogRepoPrivate: undefined,
    warming: false,
    lastPruneAtMs: 0
  }

  /** Fire-and-log alarm write (initiated synchronously; the DO output gate makes it atomic with prior writes). */
  const armAt = (atMs: number): void => {
    ctx.storage.setAlarm(atMs).catch((error: unknown) => logger.error('setAlarm failed', { error, atMs }))
  }

  /** Mirrors the queue's earliest wake into the DO alarm (or clears it when idle). */
  const syncAlarmNow = (): Promise<void> => {
    const next = store.getNextWakeAtMs(clock.nowMs())
    return next === null ? ctx.storage.deleteAlarm() : ctx.storage.setAlarm(next)
  }

  /** Wake hook for enqueue / retry / replay / duplicate deliveries; never overwrites a running job's watchdog. */
  const requestWake = (): Promise<void> => {
    if (state.alarmRunning) {
      state.rearmRequested = true
      return Promise.resolve()
    }
    return syncAlarmNow()
  }

  const maybePrune = (nowMs: number): void => {
    if (nowMs - state.lastPruneAtMs < PRUNE_INTERVAL_MS) return
    state.lastPruneAtMs = nowMs
    try {
      const pruned = store.pruneOldDeliveries(nowMs - DELIVERY_RETENTION_MS)
      if (pruned > 0) logger.info('pruned old webhook deliveries', { pruned })
    } catch (error) {
      logger.warn('delivery pruning failed', { error })
    }
  }

  /** Non-blocking self-loop-guard warmup (the webhook handler reads `state.blogRepoId` live). */
  const warmBlogRepoId = (): void => {
    if (state.blogRepoId !== undefined || state.warming) return
    state.warming = true
    const work = baseClient
      .getRepository(config.blog.owner, config.blog.repo, 'blog', { bypassCache: true })
      .then((info) => {
        state.blogRepoId = info.id
        state.blogRepoPrivate = info.private
      })
      .catch((error: unknown) => logger.warn('blog repository warmup failed; retrying on next request', { error }))
      .finally(() => {
        state.warming = false
      })
    ctx.waitUntil(work)
  }

  const app = createCoreApp({
    config,
    store,
    clock,
    logger,
    runtime: 'cloudflare-workers',
    githubClient: baseClient,
    getBlogRepoId: () => state.blogRepoId,
    getBlogRepoPrivate: () => state.blogRepoPrivate,
    onJobEnqueued: requestWake,
    onDuplicateDelivery: requestWake,
    modelCatalog
  })

  const jobDeps = (signal: AbortSignal): ProcessJobDeps => ({
    config,
    store,
    clock,
    logger: logger.child({ workerId }),
    client: makeClient(signal),
    createGenerator: overrides.createGenerator
  })

  const jobRunner: AlarmJobDeps = {
    store,
    clock,
    logger,
    leaseMs,
    heartbeatMs: resolveHeartbeatIntervalMs(leaseMs),
    deadlineMs:
      overrides.jobDeadlineMs === undefined ? JOB_DEADLINE_MS : Math.min(JOB_DEADLINE_MS, overrides.jobDeadlineMs),
    backoff: { ...RETRY_BACKOFF, random: overrides.random === undefined ? Math.random : overrides.random },
    armAt,
    run: overrides.processJob === undefined ? processJob : overrides.processJob,
    jobDeps
  }

  const runAlarmOnce = async (): Promise<void> => {
    const now = clock.nowMs()
    maybePrune(now)
    warmBlogRepoId()
    const swept = store.reclaimExpiredLeases(now)
    if (swept.reclaimed + swept.reconcileOnly + swept.failed > 0) logger.info('expired leases reclaimed', { ...swept })
    const claimed = store.claimNextJob(workerId, now, leaseMs)
    if (claimed === null) return
    // Same synchronous turn as the claim: eviction-proof watchdog at lease expiry.
    armAt(now + leaseMs + WATCHDOG_SLACK_MS)
    logger.info('job claimed', { jobId: claimed.job.id, attempts: claimed.job.attempts })
    await runClaimedJob(jobRunner, claimed)
  }

  /** One re-sync: `setAlarm` / queue-read failures propagate; a failed `deleteAlarm` (idle queue) only warns. */
  const rearmOnce = async (): Promise<void> => {
    const next = store.getNextWakeAtMs(clock.nowMs())
    if (next !== null) return ctx.storage.setAlarm(next)
    await ctx.storage.deleteAlarm().catch((error: unknown) => {
      logger.warn('deleteAlarm failed with an idle queue; the stale alarm will no-op', { error })
    })
  }

  /** One logged re-sync attempt: `null` on success, otherwise the (never-nullish) failure to rethrow. */
  const attemptRearm = async (): Promise<{ readonly error: unknown } | null> => {
    try {
      await rearmOnce()
      return null
    } catch (error) {
      logger.error('alarm re-arm failed with work remaining; rethrowing for platform alarm retry', { error })
      return { error: error === null || error === undefined ? new Error('alarm re-arm failed') : error }
    }
  }

  /** Re-syncs until no wake is requested; rethrows the last failure so the platform retries `alarm()`. */
  const rearm = async (): Promise<void> => {
    state.rearmRequested = false
    const failure = await attemptRearm()
    if (state.rearmRequested) return rearm()
    if (failure !== null) throw failure.error
  }

  return {
    fetch: async (request) => {
      maybePrune(clock.nowMs())
      warmBlogRepoId()
      return app.fetch(request)
    },
    alarm: async () => {
      if (state.alarmRunning) {
        state.rearmRequested = true
        return
      }
      state.alarmRunning = true
      try {
        await runAlarmOnce()
      } catch (error) {
        logger.error('coordinator alarm failed', { error })
      } finally {
        state.alarmRunning = false
      }
      // Outside `finally`: a scheduling failure must reject `alarm()` (platform retry), never be swallowed.
      await rearm()
    }
  }
}

/** SQLite-backed Durable Object: the single global queue owner (`idFromName('default')`). */
export class BlogwriterCoordinator extends DurableObject<WorkerEnv> {
  private readonly runtime: CoordinatorRuntime

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env)
    this.runtime = createCoordinatorRuntime(ctx, env)
  }

  override fetch(request: Request): Promise<Response> {
    return this.runtime.fetch(request)
  }

  override alarm(): Promise<void> {
    return this.runtime.alarm()
  }
}
