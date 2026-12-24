import { describe, expect, test } from 'bun:test'
import { createApiHarness } from '@tests/api-harness'
import { createCommitScript, csha, DAY, item, ownerRepo, withCommitApi } from '@tests/commits-harness'
import { SOURCE } from '@tests/fake-github'
import { createPipelineHarness, type PipelineHarness } from '@tests/pipeline-harness'
import { corruptPolicy, policyOf, rule, savePolicy } from '@tests/policy-harness'
import { postMergedPr } from '@tests/webhook-harness'
import { runCli } from '@/cli'
import { openDatabase } from '@/db/schema'
import { classifyError } from '@/errors'
import type { ListOwnerRepositoriesOptions } from '@/github/client-types'
import { createNoopLogger } from '@/logger'
import { processJob } from '@/pipeline/process-job'

/** A saved policy reaches every enforcement point at the time of use, without rebuilding apps or clients. */

const REPO = `${SOURCE.owner}/${SOURCE.repo}`
const ALL = policyOf([rule(SOURCE.owner)])
const PRIVATE_ALL = policyOf([rule(SOURCE.owner, { includePrivate: true })], true)

const sendWebhook = async (api: ReturnType<typeof createApiHarness>, n: number, isPrivate = false) =>
  (await postMergedPr(api, n, isPrivate)).body

describe('webhooks', () => {
  test('each save applies to the very next delivery', async () => {
    const api = createApiHarness({ env: { ALLOWED_REPOS: 'someone/else' } })
    const put = (policy: unknown) => api.json('PUT', '/api/policy', policy)
    expect(await sendWebhook(api, 1)).toMatchObject({ status: 'ignored', reason: 'repo_not_allowed' })
    await put(ALL)
    expect(await sendWebhook(api, 2)).toMatchObject({ status: 'accepted' })
    expect(await sendWebhook(api, 3, true)).toMatchObject({ reason: 'private_repo_disabled' })
    await put(policyOf([rule(SOURCE.owner)], true))
    expect(await sendWebhook(api, 4, true)).toMatchObject({ reason: 'private_repo_not_allowed' })
    await put(PRIVATE_ALL)
    expect(await sendWebhook(api, 5, true)).toMatchObject({ status: 'accepted' })
    corruptPolicy(api.h.store)
    expect(await sendWebhook(api, 6)).toMatchObject({ reason: 'policy_invalid' })
    await api.json('DELETE', '/api/policy')
    expect(await sendWebhook(api, 7)).toMatchObject({ reason: 'repo_not_allowed' })
  })
})

describe('processJob', () => {
  const reject = async (h: PipelineHarness, code: string) => {
    await expect(h.run()).rejects.toMatchObject({ code, retryable: false })
    expect(h.generator.calls).toEqual({ initial: 0, section: 0 })
    expect(h.gh.writes).toEqual([])
  }

  test('a queued job is rejected before any write or LLM call once the policy tightened', async () => {
    const cases: ReadonlyArray<readonly [string, boolean, (h: PipelineHarness) => void]> = [
      ['SOURCE_REPO_POLICY_VIOLATION', false, (h) => savePolicy(h.store, policyOf([rule('acme')]))],
      ['SOURCE_REPO_POLICY_VIOLATION', false, (h) => corruptPolicy(h.store)],
      ['PRIVATE_REPO_POLICY_VIOLATION', true, (h) => savePolicy(h.store, { ...PRIVATE_ALL, allowPrivateRepos: false })],
      ['PRIVATE_REPO_POLICY_VIOLATION', true, (h) => savePolicy(h.store, policyOf([rule(SOURCE.owner)], true))]
    ]
    for (const [code, isPrivate, tighten] of cases) {
      const h = createPipelineHarness({ ALLOW_PRIVATE_REPOS: 'true' })
      h.gh.source.private = isPrivate
      h.enqueue(1)
      tighten(h)
      await reject(h, code)
    }
  })

  test('an owner-wide private opt-in is enough without an exact env entry', async () => {
    const h = createPipelineHarness({ ALLOWED_REPOS: 'someone/else' })
    h.gh.source.private = true
    savePolicy(h.store, PRIVATE_ALL)
    h.enqueue(1)
    expect((await h.run()).status).toBe('completed')
    expect(h.generator.calls.initial).toBe(1)
  })

  test('a policy change between the first gate and the LLM call still stops the source content', async () => {
    const h = createPipelineHarness()
    savePolicy(h.store, ALL)
    h.enqueue(1)
    const { job, claimToken } = h.claim()
    const base = h.gh.client()
    const client = {
      ...base,
      listPullRequestFiles: async (...args: Parameters<typeof base.listPullRequestFiles>) => {
        savePolicy(h.store, policyOf([]))
        return base.listPullRequestFiles(...args)
      }
    }
    const { config, store, generator, clock } = h
    const deps = { config, store, generator, clock, client, logger: createNoopLogger() }
    const run = processJob(deps, job, claimToken, new AbortController().signal, () => undefined)
    await expect(run).rejects.toMatchObject({ code: 'SOURCE_REPO_POLICY_VIOLATION' })
    expect(h.generator.calls.initial).toBe(0)
  })

  test('a rejected commit digest releases its commits', async () => {
    const h = createPipelineHarness()
    const base = { sourceRepoId: SOURCE.id, sourceRepoFullName: REPO, branchName: 'main' }
    h.store.upsertSyncedCommits({ ...base, commits: [item(1)], nowMs: 1 })
    const status = () => h.store.getRepoCommitsByShas(SOURCE.id, [csha(1)]).map((commit) => commit.status)
    h.store.enqueueCommitDigestJob({ ...base, shas: [csha(1)], note: null, requestedAtMs: h.clock.nowMs() })
    expect(status()).toEqual(['queued'])
    savePolicy(h.store, policyOf([]))
    const claimed = h.claim()
    const error = await h.run(claimed).then(
      () => null,
      (reason: unknown) => reason
    )
    h.store.failJob(claimed.job.id, claimed.claimToken, h.clock.nowMs(), classifyError(error))
    expect(h.job(claimed.job.id)).toMatchObject({
      status: 'failed',
      lastErrorCode: 'SOURCE_REPO_POLICY_VIOLATION',
      externalWriteStarted: false
    })
    expect(status()).toEqual(['unwritten'])
  })
})

describe('commit scans and cached reads', () => {
  const setup = (env: Record<string, string> = { ALLOWED_REPOS: 'acme/*' }) => {
    const script = createCommitScript()
    const listings: Array<ListOwnerRepositoriesOptions | undefined> = []
    const api = createApiHarness({
      env,
      githubClient: (h) => {
        const client = withCommitApi(h.gh.client(), script)
        return {
          ...client,
          listOwnerRepositories: async (owner: string, options?: ListOwnerRepositoriesOptions) => {
            listings.push(options)
            return client.listOwnerRepositories(owner, options)
          }
        }
      }
    })
    const now = api.h.clock.nowMs()
    script.branch = [item(1, { parent: null, at: now - DAY })]
    script.owners.set('acme', [
      ownerRepo('acme/open', { id: 201, pushedAtMs: now }),
      ownerRepo('acme/secret', { id: 202, pushedAtMs: now, private: true })
    ])
    const scanOwner = () => api.json('POST', '/api/commits/scan-owner', { owner: 'acme' })
    return { ...api, listings, scanOwner }
  }

  test('owner scans follow the policy per call, including the private listing', async () => {
    const s = setup()
    const names = async () => (await s.scanOwner()).body.repos.map((repo: { repo: string }) => repo.repo)
    expect(await names()).toEqual(['acme/open'])
    savePolicy(s.h.store, policyOf([rule('acme', { includePrivate: true })], true))
    expect(await names()).toEqual(['acme/open', 'acme/secret'])
    savePolicy(s.h.store, policyOf([rule('acme', { includePrivate: true })]))
    expect(await names()).toEqual(['acme/open'])
    expect(s.listings.map((options) => options?.includePrivate)).toEqual([false, true, false])
  })

  test('the env policy never switches to the App installation listing; a stored opt-in does', async () => {
    const s = setup({ ALLOWED_REPOS: 'acme/*', ALLOW_PRIVATE_REPOS: 'true' })
    await s.scanOwner()
    savePolicy(s.h.store, policyOf([rule('acme', { includePrivate: true })], true))
    await s.scanOwner()
    expect(s.listings.map((o) => [o?.includePrivate, o?.preferInstallation])).toEqual([
      [true, false],
      [true, true]
    ])
  })

  test('an invalid policy answers 422 before GitHub is asked for the owner', async () => {
    const s = setup()
    corruptPolicy(s.h.store)
    expect(await s.scanOwner()).toMatchObject({ status: 422, body: { ok: false, error: 'policy_invalid' } })
    expect(s.listings).toHaveLength(0)
    const single = await s.json('POST', '/api/commits/scan', { repo: 'acme/open' })
    expect(single).toMatchObject({ status: 422, body: { error: 'policy_invalid' } })
  })

  test('cached commits of a removed owner disappear at once; selected repositories are suggested', async () => {
    const s = setup()
    await s.scanOwner()
    const repos = async () => (await s.json('GET', '/api/commits/repos')).body
    expect((await repos()).repos).toHaveLength(1)
    savePolicy(s.h.store, policyOf([rule('solo', { repos: ['app'] }), rule('corp')]))
    expect(await repos()).toMatchObject({ repos: [], configuredRepos: ['solo/app'] })
    expect((await s.json('GET', '/api/commits?repoId=201')).status).toBe(403)
    const generate = await s.json('POST', '/api/commits/generate', { repoId: 201, shas: [csha(1)] })
    expect(generate).toMatchObject({ status: 403, body: { error: 'repo_not_allowed' } })
    corruptPolicy(s.h.store)
    expect(await repos()).toMatchObject({ repos: [], configuredRepos: [] })
  })
})

describe('forced replay', () => {
  const cases: ReadonlyArray<readonly [string, Record<string, string>, (h: PipelineHarness) => void]> = [
    ['repo_denied', { DENIED_REPOS: REPO }, (h) => savePolicy(h.store, ALL)],
    ['policy_invalid', {}, (h) => corruptPolicy(h.store)]
  ]

  test('API: force bypasses neither DENIED_REPOS nor an invalid policy', async () => {
    for (const [reason, env, prepare] of cases) {
      const api = createApiHarness({ env })
      prepare(api.h)
      const res = await api.json('POST', '/api/replay', { repo: REPO, prNumber: 4, force: true })
      expect(res).toMatchObject({ status: 422, body: { error: 'replay_ignored', reason } })
      expect(api.h.store.getQueueStats().jobs.pending).toBe(0)
    }
  })

  test('CLI: --force bypasses neither; commits list applies the same policy', async () => {
    for (const [reason, env, prepare] of cases) {
      const h = createPipelineHarness(env)
      prepare(h)
      const lines: string[] = []
      const print = (line: string) => {
        lines.push(line)
      }
      const { config, store, clock } = h
      const open = () => ({
        config,
        store,
        client: h.gh.client(),
        db: openDatabase(':memory:'),
        close: () => undefined
      })
      const deps = { out: print, err: print, clock, open }
      expect(await runCli(['replay', REPO, '4', '--force'], deps)).toBe(1)
      expect(lines.join('\n')).toContain(reason)
      const base = { sourceRepoId: SOURCE.id, sourceRepoFullName: REPO, branchName: 'main' }
      store.upsertCommitSyncCas({
        ...base,
        latestSha: null,
        oldestScannedAtMs: null,
        lastSyncedAtMs: 1,
        previousLatestSha: null,
        previousLastSyncedAtMs: null
      })
      lines.length = 0
      expect(await runCli(['commits', 'list', REPO], deps)).toBe(1)
      expect(lines.join('\n')).toContain(`rejected by repository policy (${reason})`)
      expect(store.getQueueStats().jobs.pending).toBe(0)
    }
  })
})
