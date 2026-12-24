import { afterEach, describe, expect, mock, test } from 'bun:test'
import { type AlarmCall, createFakeDurableContext } from '@tests/cf-harness'
import { BLOG, FakeGitHub, SOURCE } from '@tests/fake-github'
import { createMockGenerator } from '@tests/pipeline-harness'
import { list, orElse, record } from '@tests/support'
import { createManualClock } from '@/clock'
import type { GitHubClient } from '@/github/client'
import { createNoopLogger } from '@/logger'
import type { processJob } from '@/pipeline/process-job'
import { computeGitHubSignature } from '@/security/hmac'
import { RateLimitError } from '@/types'

// `coordinator.ts` extends `DurableObject` from the Workers runtime; stub it before the dynamic import below.
mock.module('cloudflare:workers', () => ({ DurableObject: class {} }))

/** Local structural types: importing `@/cloudflare/env` statically would drag Workers globals into `tsc`. */
interface CoordinatorRuntime {
  fetch(request: Request): Promise<Response>
  alarm(): Promise<void>
}
interface CoordinatorModule {
  createCoordinatorRuntime(
    ctx: unknown,
    env: Record<string, unknown>,
    overrides?: Record<string, unknown>
  ): CoordinatorRuntime
}
const COORDINATOR_MODULE = '@/cloudflare/coordinator'
const coordinatorModule: CoordinatorModule = await import(COORDINATOR_MODULE)
const { createCoordinatorRuntime } = coordinatorModule

const SECRET = 'whsec-coordinator'
const TOKEN = 'admin-token-0123456789abcdef0123456789'
const NOW = 1_796_860_800_000 + 3_600_000
const LEASE_MS = 60_000
const sha = (n: number): string => n.toString(16).padStart(40, '0')

const ENV: Record<string, unknown> = {
  BLOGWRITER_COORDINATOR: {},
  GITHUB_WEBHOOK_SECRET: SECRET,
  GITHUB_TOKEN: 'ghp_coordinator',
  LLM_PROVIDER: 'openai',
  LLM_MODEL: 'gpt-test',
  LLM_API_KEY: 'sk-coordinator-test',
  ALLOWED_REPOS: `${SOURCE.owner}/${SOURCE.repo}`,
  BLOG_REPO_OWNER: BLOG.owner,
  BLOG_REPO_NAME: BLOG.repo,
  JOB_LEASE_MS: String(LEASE_MS),
  ADMIN_API_TOKEN: TOKEN
}

type ProcessJob = typeof processJob

const contexts: Array<ReturnType<typeof createFakeDurableContext>> = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    await ctx.settle()
    ctx.storage.close()
  }
})

const setup = (options: { env?: Record<string, unknown>; run?: ProcessJob; deadlineMs?: number } = {}) => {
  const ctx = createFakeDurableContext()
  contexts.push(ctx)
  const clock = createManualClock(NOW)
  const gh = new FakeGitHub()
  const client: GitHubClient = gh.client()
  const runtime = createCoordinatorRuntime(ctx, orElse(options.env, ENV), {
    clock,
    logger: createNoopLogger(),
    random: () => 0.5,
    createGitHubClient: () => client,
    processJob: options.run,
    createGenerator: () => createMockGenerator(),
    jobDeadlineMs: options.deadlineMs
  })
  return { ctx, clock, gh, runtime, calls: ctx.storage.alarmCalls }
}

const prPayload = (n: number) => ({
  action: 'closed',
  repository: { id: SOURCE.id, full_name: `${SOURCE.owner}/${SOURCE.repo}`, private: false, default_branch: 'main' },
  pull_request: {
    number: n,
    title: `Add feature ${n}`,
    merged: true,
    merge_commit_sha: sha(n),
    merged_at: '2026-12-10T00:00:00Z',
    base: { ref: 'main' },
    head: { repo: { id: SOURCE.id } },
    user: { login: 'alice', type: 'User' },
    labels: []
  }
})

const webhook = (runtime: CoordinatorRuntime, n: number, delivery = `delivery-${n}`): Promise<Response> => {
  const raw = JSON.stringify(prPayload(n))
  const headers = new Headers({
    'content-type': 'application/json',
    'x-github-event': 'pull_request',
    'x-github-delivery': delivery,
    'x-hub-signature-256': computeGitHubSignature(new TextEncoder().encode(raw), SECRET)
  })
  return runtime.fetch(new Request('https://coordinator/webhooks/github', { method: 'POST', headers, body: raw }))
}

const jobsOf = async (runtime: CoordinatorRuntime) => {
  const res = await runtime.fetch(
    new Request('https://coordinator/api/status', { headers: { authorization: `Bearer ${TOKEN}` } })
  )
  const body = record(await res.json(), 'status body')
  return list(body.recentJobs, 'recentJobs').map((job) => record(job, 'job'))
}

const completing =
  (clock: { nowMs: () => number }): ProcessJob =>
  async (deps, job, claimToken) => {
    deps.store.completeJob(job.id, claimToken, clock.nowMs(), { prNumber: 500, commitOid: sha(500) })
  }

describe('coordinator fetch', () => {
  test('GET /healthz reports queue stats; /api/auth/check reports the workers runtime', async () => {
    const { runtime, ctx } = setup()
    const health = await runtime.fetch(new Request('https://coordinator/healthz'))
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok', queue: { jobs: { pending: 0, running: 0 } } })
    const check = await runtime.fetch(
      new Request('https://coordinator/api/auth/check', { headers: { authorization: `Bearer ${TOKEN}` } })
    )
    expect(await check.json()).toEqual({
      ok: true,
      blogRepo: `${BLOG.owner}/${BLOG.repo}`,
      baseBranch: 'master',
      runtime: 'cloudflare-workers'
    })
    expect(ctx.pending.length).toBeGreaterThan(0)
  })

  test('webhook enqueue arms the alarm in the same request; a duplicate re-syncs without a second job', async () => {
    const { runtime, calls } = setup()
    expect((await webhook(runtime, 7)).status).toBe(202)
    expect(calls).toEqual([{ op: 'set', at: NOW }])
    const duplicate = await webhook(runtime, 7)
    expect(duplicate.status).toBe(200)
    expect(calls).toEqual([
      { op: 'set', at: NOW },
      { op: 'set', at: NOW }
    ])
    expect(await jobsOf(runtime)).toHaveLength(1)
  })

  test('PUT / DELETE /api/policy apply to the next webhook on the same Durable Object', async () => {
    const { runtime, ctx } = setup()
    const policy = (method: string, body?: unknown) =>
      runtime.fetch(
        new Request('https://coordinator/api/policy', {
          method,
          headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body)
        })
      )
    const paused = await policy('PUT', { version: 1, allowPrivateRepos: false, owners: [] })
    expect(await paused.json()).toMatchObject({ source: 'stored' })
    expect(await (await webhook(runtime, 1)).json()).toMatchObject({ status: 'ignored', reason: 'repo_not_allowed' })
    expect((await policy('DELETE')).status).toBe(200)
    expect((await webhook(runtime, 2)).status).toBe(202)
    await ctx.settle()
    // The warmup read also feeds the publication disclosure of the policy UI.
    expect(await (await policy('GET')).json()).toMatchObject({ source: 'env', blogRepoPublic: true })
  })

  test('startup config error: fetch answers 503 and alarm() re-arms in 60s without throwing', async () => {
    const { runtime, calls } = setup({ env: { ...ENV, GITHUB_WEBHOOK_SECRET: '' } })
    const res = await runtime.fetch(new Request('https://coordinator/healthz'))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ ok: false, error: 'service_misconfigured' })
    expect(res.headers.get('cache-control')).toBe('no-store')
    await runtime.alarm()
    expect(calls).toEqual([{ op: 'set', at: NOW + 60_000 }])
  })

  test('startup config error: a failing setAlarm rejects alarm() so the platform retries it', async () => {
    const { runtime, ctx } = setup({ env: { ...ENV, GITHUB_WEBHOOK_SECRET: '' } })
    ctx.storage.setAlarm = () => Promise.reject(new Error('storage unavailable'))
    await expect(runtime.alarm()).rejects.toThrow('storage unavailable')
  })
})

describe('coordinator alarm', () => {
  test('claims, arms the watchdog, runs the job, completes it and deletes the alarm when idle', async () => {
    const seen: { calls: AlarmCall[]; status: unknown } = { calls: [], status: null }
    const holder: { clock?: { nowMs: () => number }; calls: AlarmCall[] } = { calls: [] }
    const run: ProcessJob = async (deps, job, claimToken, signal, markWrite) => {
      seen.calls = [...holder.calls]
      seen.status = deps.store.getJob(job.id)?.status
      return completing(orElse(holder.clock, { nowMs: () => NOW }))(deps, job, claimToken, signal, markWrite)
    }
    const { runtime, calls, clock } = setup({ run })
    Object.assign(holder, { clock, calls })
    await webhook(runtime, 7)
    calls.splice(0)
    await runtime.alarm()
    expect(seen.calls).toEqual([{ op: 'set', at: NOW + LEASE_MS + 1_000 }])
    expect(seen.status).toBe('running')
    expect(calls).toEqual([{ op: 'set', at: NOW + LEASE_MS + 1_000 }, { op: 'delete' }])
    expect((await jobsOf(runtime))[0]).toMatchObject({ status: 'completed', resultPrNumber: 500 })
  })

  test('RateLimitError never sleeps: the job is rescheduled at/after retry-after and the alarm follows', async () => {
    const retryAfterMs = 10 * 60_000
    const run: ProcessJob = async () => {
      throw new RateLimitError(retryAfterMs)
    }
    const { runtime, calls } = setup({ run })
    await webhook(runtime, 7)
    const started = performance.now()
    await runtime.alarm()
    expect(performance.now() - started).toBeLessThan(2_000)
    const [job] = await jobsOf(runtime)
    expect(job).toMatchObject({ status: 'pending', lastErrorCode: 'RATE_LIMITED' })
    const nextRunAtMs = Number(job?.nextRunAtMs)
    expect(nextRunAtMs).toBeGreaterThanOrEqual(NOW + retryAfterMs)
    expect(calls.at(-1)).toEqual({ op: 'set', at: nextRunAtMs })
  })

  test('jobDeadlineMs aborts the in-flight job, schedules a retry and alarm() resolves', async () => {
    const aborted: { reason: unknown } = { reason: null }
    const run: ProcessJob = (_deps, _job, _token, signal) =>
      new Promise<void>((_, reject) => {
        signal.addEventListener('abort', () => {
          aborted.reason = signal.reason
          reject(new Error('unwound after abort'))
        })
      })
    const { runtime, calls } = setup({ run, deadlineMs: 30 })
    await webhook(runtime, 7)
    await expect(runtime.alarm()).resolves.toBeUndefined()
    expect(aborted.reason).toMatchObject({ code: 'JOB_TIMEOUT' })
    const [job] = await jobsOf(runtime)
    expect(job).toMatchObject({ status: 'pending', lastErrorCode: 'JOB_TIMEOUT', attempts: 1 })
    expect(calls.at(-1)).toEqual({ op: 'set', at: Number(job?.nextRunAtMs) })
  })

  test('a failing setAlarm while work remains rejects alarm() (platform retry) instead of stranding the queue', async () => {
    const run: ProcessJob = async () => {
      throw new RateLimitError(60_000)
    }
    const { runtime, ctx } = setup({ run })
    await webhook(runtime, 7)
    ctx.storage.setAlarm = () => Promise.reject(new Error('storage unavailable'))
    await expect(runtime.alarm()).rejects.toThrow('storage unavailable')
    expect((await jobsOf(runtime))[0]).toMatchObject({ status: 'pending', lastErrorCode: 'RATE_LIMITED' })
  })

  test('a failing deleteAlarm with an idle queue stays non-fatal', async () => {
    const { runtime, ctx } = setup({ run: completing({ nowMs: () => NOW }) })
    await webhook(runtime, 7)
    ctx.storage.deleteAlarm = () => Promise.reject(new Error('delete failed'))
    await expect(runtime.alarm()).resolves.toBeUndefined()
    expect((await jobsOf(runtime))[0]).toMatchObject({ status: 'completed' })
  })

  test('a webhook during a running job never overwrites the watchdog and re-arms after the job (no lost wakeup)', async () => {
    const gate = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const holder: { clock?: { nowMs: () => number } } = {}
    const run: ProcessJob = async (deps, job, claimToken, signal, markWrite) => {
      started.resolve()
      await gate.promise
      return completing(orElse(holder.clock, { nowMs: () => NOW }))(deps, job, claimToken, signal, markWrite)
    }
    const { runtime, calls, clock } = setup({ run })
    holder.clock = clock
    await webhook(runtime, 7)
    calls.splice(0)
    const alarm = runtime.alarm()
    await started.promise
    expect(calls).toEqual([{ op: 'set', at: NOW + LEASE_MS + 1_000 }])
    clock.advance(5)
    expect((await webhook(runtime, 8)).status).toBe(202)
    await runtime.alarm()
    expect(calls).toEqual([{ op: 'set', at: NOW + LEASE_MS + 1_000 }])
    gate.resolve()
    await alarm
    expect(calls).toEqual([
      { op: 'set', at: NOW + LEASE_MS + 1_000 },
      { op: 'set', at: NOW + 5 }
    ])
    const jobs = await jobsOf(runtime)
    expect(jobs.map((job) => job.status)).toEqual(['pending', 'completed'])
  })

  test('end to end: the real processJob drafts a blog PR over the Durable Object SQLite driver', async () => {
    const { runtime, calls, gh, ctx } = setup()
    expect((await webhook(runtime, 7)).status).toBe(202)
    await runtime.alarm()
    await ctx.settle()
    const [job] = await jobsOf(runtime)
    expect(job).toMatchObject({ status: 'completed', attempts: 1, lastErrorCode: null })
    expect(gh.prs).toHaveLength(1)
    expect(job?.resultPrNumber).toBe(gh.prs[0]?.number)
    expect(calls.at(-1)).toEqual({ op: 'delete' })
    expect(ctx.storage.statements.some((sql) => /^\s*PRAGMA/i.test(sql))).toBe(false)
    const drafts = await runtime.fetch(
      new Request('https://coordinator/api/drafts?state=active', { headers: { authorization: `Bearer ${TOKEN}` } })
    )
    const draftsBody = record(await drafts.json(), 'drafts body')
    expect(list(draftsBody.drafts, 'drafts')).toEqual([
      expect.objectContaining({ lifecycleState: 'active', prNumber: gh.prs[0]?.number, sourceRepoId: SOURCE.id })
    ])
  })
})
