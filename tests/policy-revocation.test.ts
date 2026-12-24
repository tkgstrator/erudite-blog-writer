import { describe, expect, test } from 'bun:test'
import { type ApiHarnessOptions, createApiHarness, createDraftFixture } from '@tests/api-harness'
import { createCommitScript, csha, item, ownerRepo, withCommitApi } from '@tests/commits-harness'
import { SOURCE } from '@tests/fake-github'
import { createPipelineHarness, type PipelineHarness } from '@tests/pipeline-harness'
import { breakPolicyReads, corruptPolicy, policyOf, rule, savePolicy } from '@tests/policy-harness'
import { postMergedPr } from '@tests/webhook-harness'
import { APICallError } from 'ai'
import { runCli } from '@/cli'
import { openDatabase } from '@/db/schema'
import { RateLimitError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import { GitHubNotFoundError, GitHubTransientError } from '@/github/github-errors'
import type { polishDraftMarkdown } from '@/llm/editor-polish'
import { createArticleGenerator, type GenerateOutcome, type GenerateRequest } from '@/llm/generator'
import { createLlmModel } from '@/llm/provider'
import { createNoopLogger } from '@/logger'
import { AGENT_SETTINGS_KEY, defaultGeneratorFactory, type ProcessJobDeps, processJob } from '@/pipeline/process-job'

/** Access revoked while work is in flight, and storage / GitHub outages, at every outbound LLM request. */

const REPO = `${SOURCE.owner}/${SOURCE.repo}`
const ALL = policyOf([rule(SOURCE.owner)])
const revoke = (h: PipelineHarness) => savePolicy(h.store, policyOf([]))

const DRAFT = {
  title: '開発記録',
  description: 'リポジトリに取り込まれた変更をまとめた記事です。',
  tags: ['dev', 'blog'],
  introMarkdown: 'この記事ではリポジトリに最近マージされた変更について、背景と実装のポイントを紹介します。',
  sectionHeading: '新機能',
  sectionMarkdown:
    'この変更では新しい機能を追加しました。設計意図と実装の詳細を順に説明していきます。コードの変更点は小さいですが、既存の挙動を保つための工夫が重要です。まずは全体の流れから見ていきましょう。',
  summaryMarkdown: '今回の変更で機能が一段と使いやすくなりました。今後も改善を続けます。'
}

/** Enqueues one PR job under a stored policy and returns a runner over custom pipeline deps. */
const setupJob = () => {
  const h = createPipelineHarness()
  savePolicy(h.store, ALL)
  h.enqueue(1)
  const run = (extra: Partial<ProcessJobDeps>) => {
    const { job, claimToken } = h.claim()
    const { config, store, clock } = h
    const deps = { config, store, clock, client: h.gh.client(), logger: createNoopLogger(), ...extra }
    return processJob(deps, job, claimToken, new AbortController().signal, () => undefined)
  }
  const commits = () => h.gh.writes.filter((write) => write.startsWith('commit:'))
  return { h, run, commits }
}

describe('processJob: revocation while the job runs', () => {
  const withEditor = (duringWriter: (h: PipelineHarness) => void) => {
    const s = setupJob()
    s.h.store.setSettingJson(AGENT_SETTINGS_KEY, JSON.stringify({ roles: { editor: { enabled: true } } }), 1)
    const polishes: string[] = []
    const generator = {
      ...s.h.generator,
      generateInitialDraft: async (...args: Parameters<typeof s.h.generator.generateInitialDraft>) => {
        const draft = await s.h.generator.generateInitialDraft(...args)
        duringWriter(s.h)
        return draft
      }
    }
    const polishMarkdown: typeof polishDraftMarkdown = async (_model, _llm, input) => {
      polishes.push(input.body)
      return { body: input.body, summary: '' }
    }
    return { ...s, polishes, outcome: s.run({ generator, polishMarkdown }) }
  }

  test('a policy revoked during the Writer call never reaches the Editor and is not swallowed', async () => {
    const s = withEditor(revoke)
    await expect(s.outcome).rejects.toMatchObject({ code: 'SOURCE_REPO_POLICY_VIOLATION', retryable: false })
    expect(s.h.generator.calls.initial).toBe(1)
    expect(s.polishes).toEqual([])
    expect(s.commits()).toEqual([])
  })

  test('a repository made private during the Writer call never reaches the Editor', async () => {
    const s = withEditor((h) => {
      h.gh.source.private = true
    })
    await expect(s.outcome).rejects.toMatchObject({ code: 'PRIVATE_REPO_POLICY_VIOLATION' })
    expect(s.polishes).toEqual([])
    expect(s.commits()).toEqual([])
  })

  test('a policy outage before the Editor retries the job instead of keeping the draft', async () => {
    const s = withEditor((h) => {
      breakPolicyReads(h.store)
    })
    await expect(s.outcome).rejects.toMatchObject({ code: 'POLICY_UNAVAILABLE', retryable: true })
    expect(s.polishes).toEqual([])
    expect(s.commits()).toEqual([])
  })

  test('visibility and identity are re-read between fetching the context and the Writer call', async () => {
    const changes: ReadonlyArray<readonly [string, (h: PipelineHarness) => void]> = [
      ['PRIVATE_REPO_POLICY_VIOLATION', (h) => Object.assign(h.gh.source, { private: true })],
      ['REPO_IDENTITY_MISMATCH', (h) => Object.assign(h.gh.source, { id: 4242 })]
    ]
    for (const [code, change] of changes) {
      const s = setupJob()
      const base = s.h.gh.client()
      const client = {
        ...base,
        listPullRequestFiles: async (...args: Parameters<typeof base.listPullRequestFiles>) => {
          const files = await base.listPullRequestFiles(...args)
          change(s.h)
          return files
        }
      }
      await expect(s.run({ client, generator: s.h.generator })).rejects.toMatchObject({ code, retryable: false })
      expect(s.h.generator.calls.initial).toBe(0)
      expect(s.h.gh.repoReads.every((read) => read.bypassCache)).toBe(true)
    }
  })

  const withFallback = (onRejected: (h: PipelineHarness) => void) => {
    const s = setupJob()
    const requests: GenerateRequest[] = []
    const generateTextImpl = async (request: GenerateRequest): Promise<GenerateOutcome> => {
      requests.push(request)
      if (request.output === undefined) return { text: JSON.stringify(DRAFT), finishReason: 'stop' }
      onRejected(s.h)
      throw new APICallError({
        message: 'response_format is not supported',
        url: 'https://llm.test',
        requestBodyValues: {},
        statusCode: 400
      })
    }
    const createGenerator: ProcessJobDeps['createGenerator'] = (llm, stylePrompt, beforeRequest) => {
      const config = { ...llm, supportsStructuredOutputs: true }
      return createArticleGenerator(createLlmModel(config), config, stylePrompt, { generateTextImpl, beforeRequest })
    }
    return { ...s, requests, outcome: s.run({ createGenerator }) }
  }

  test('the structured-output fallback is not sent once access was revoked', async () => {
    const s = withFallback(revoke)
    await expect(s.outcome).rejects.toMatchObject({ code: 'SOURCE_REPO_POLICY_VIOLATION' })
    expect(s.requests).toHaveLength(1)
    expect(s.commits()).toEqual([])
  })

  test('the default (production) generator factory forwards the gate to its requests', async () => {
    const { config } = createPipelineHarness()
    // Unroutable: a lost gate fails locally instead of calling a provider.
    const llm = { ...config.llm, baseUrl: 'http://127.0.0.1:1/v1' }
    const generator = defaultGeneratorFactory(llm, undefined, () => Promise.reject(new Error('gate closed')))
    const pr = {
      sourceRepoFullName: REPO,
      prNumber: 1,
      prTitle: 't',
      prBody: '',
      prUrl: `https://github.com/${REPO}/pull/1`,
      authorLogin: null,
      baseBranch: 'main',
      mergedAtIso: '2026-12-10T00:00:00Z',
      labels: [],
      commitMessages: [],
      fileManifest: [],
      patches: [],
      stats: { totalFiles: 0, includedPatches: 0, omittedFiles: 0, omittedSensitiveFiles: 0, truncated: false }
    }
    await expect(generator.generateInitialDraft(pr, new AbortController().signal)).rejects.toThrow('gate closed')
  })

  test('the structured-output fallback still works while access stands', async () => {
    const s = withFallback(() => undefined)
    await s.outcome
    expect(s.requests.map((request) => request.output !== undefined)).toEqual([true, false])
    expect(s.commits()).toHaveLength(1)
  })
})

describe('POST /api/drafts/:id/polish', () => {
  const setup = async (options: ApiHarnessOptions = {}) => {
    const bodies: string[] = []
    const polishDraft: typeof polishDraftMarkdown = async (_model, _llm, input) => {
      bodies.push(input.body)
      return { body: input.body, summary: 'ok' }
    }
    const fx = await createDraftFixture({ ...options, polishDraft })
    const polish = () => fx.json('POST', `/api/drafts/${fx.lifecycle.id}/polish`, { title: 'T', body: 'Body' })
    return { ...fx, bodies, polish }
  }

  test('a revoked, denied, private or replaced source answers 403 without an Editor request', async () => {
    const cases: ReadonlyArray<readonly [string, (h: PipelineHarness) => void]> = [
      ['repo_not_allowed', revoke],
      ['policy_invalid', (h) => corruptPolicy(h.store)],
      ['repo_denied', (h) => Object.assign(h.config.policy, { deniedRepos: [REPO] })],
      ['private_repo_disabled', (h) => Object.assign(h.gh.source, { private: true })],
      ['source_repo_mismatch', (h) => Object.assign(h.gh.source, { id: 4242 })]
    ]
    for (const [error, change] of cases) {
      const s = await setup()
      expect((await s.polish()).status).toBe(200)
      change(s.h)
      expect(await s.polish()).toMatchObject({ status: 403, body: { ok: false, error } })
      expect(s.bodies).toHaveLength(1)
    }
  })

  test('policy and GitHub outages are retryable; a vanished source is a 403', async () => {
    const failure: { error: Error | null } = { error: null }
    const githubClient = (h: PipelineHarness): GitHubClient => {
      const client = h.gh.client()
      return {
        ...client,
        getRepository: async (...args) => {
          if (failure.error !== null) throw failure.error
          return client.getRepository(...args)
        }
      }
    }
    const s = await setup({ githubClient })
    const broken = breakPolicyReads(s.h.store)
    expect(await s.polish()).toMatchObject({ status: 503, body: { error: 'policy_unavailable' } })
    broken.restore()
    const cases: ReadonlyArray<readonly [Error, number, string]> = [
      [new GitHubTransientError('down'), 502, 'github_unavailable'],
      [new RateLimitError(1000), 429, 'github_rate_limited'],
      [new GitHubNotFoundError('gone'), 403, 'source_repo_not_found']
    ]
    for (const [error, status, code] of cases) {
      failure.error = error
      expect(await s.polish()).toMatchObject({ status, body: { ok: false, error: code } })
    }
    expect(s.bodies).toEqual([])
  })
})

describe('policy storage outages', () => {
  test('a job fails with a retryable error before any write or LLM call', async () => {
    const s = setupJob()
    breakPolicyReads(s.h.store)
    await expect(s.run({ generator: s.h.generator })).rejects.toMatchObject({
      code: 'POLICY_UNAVAILABLE',
      retryable: true
    })
    expect(s.h.generator.calls.initial).toBe(0)
    expect(s.h.gh.writes).toEqual([])
  })

  test('a webhook answers 503 and is not recorded: the same delivery is accepted after recovery', async () => {
    const api = createApiHarness()
    const broken = breakPolicyReads(api.h.store)
    expect(await postMergedPr(api, 1)).toEqual({ status: 503, body: { ok: false, error: 'policy_unavailable' } })
    expect(api.h.store.getQueueStats().jobs.pending).toBe(0)
    broken.restore()
    expect(await postMergedPr(api, 1)).toMatchObject({ status: 202, body: { status: 'accepted' } })
  })

  test('API routes answer 503 policy_unavailable, and GET /api/policy carries no env seed', async () => {
    const script = createCommitScript()
    const api = createApiHarness({ githubClient: (h) => withCommitApi(h.gh.client(), script) })
    script.branch = [item(1, { parent: null, at: api.h.clock.nowMs() - 1000 })]
    script.owners.set('owner', [ownerRepo(REPO, { id: SOURCE.id, pushedAtMs: api.h.clock.nowMs() })])
    await api.json('POST', '/api/commits/scan', { repo: REPO })
    breakPolicyReads(api.h.store)
    const calls: ReadonlyArray<readonly [string, string, unknown?]> = [
      ['GET', '/api/policy'],
      ['GET', '/api/commits/repos'],
      ['GET', `/api/commits?repo=${REPO}`],
      ['POST', '/api/commits/scan', { repo: REPO }],
      ['POST', '/api/commits/scan-owner', { owner: 'owner' }],
      ['POST', '/api/commits/generate', { repoId: SOURCE.id, shas: [csha(1)] }],
      ['POST', '/api/replay', { repo: REPO, prNumber: 4, force: true }]
    ]
    for (const [method, path, body] of calls) {
      const res = await api.json(method, path, body)
      expect([path, res]).toEqual([path, { status: 503, body: { ok: false, error: 'policy_unavailable' } }])
    }
    expect(api.h.store.getQueueStats().jobs.pending).toBe(0)
  })

  test('an owner scan aborts with 503 when the policy store fails mid-batch', async () => {
    const script = createCommitScript()
    const api = createApiHarness({
      githubClient: (h) => {
        const client = withCommitApi(h.gh.client(), script)
        return {
          ...client,
          getRepository: async (...args) => {
            breakPolicyReads(h.store)
            return client.getRepository(...args)
          }
        }
      }
    })
    script.owners.set('owner', [ownerRepo(REPO, { id: SOURCE.id, pushedAtMs: api.h.clock.nowMs() })])
    const res = await api.json('POST', '/api/commits/scan-owner', { owner: 'owner' })
    expect(res).toMatchObject({ status: 503, body: { error: 'policy_unavailable' } })
  })
})

describe('commit digests of a cached repository that became private', () => {
  const setup = async () => {
    const script = createCommitScript()
    const failure: { error: Error | null } = { error: null }
    const wrap = (h: PipelineHarness) => {
      const client = withCommitApi(h.gh.client(), script)
      return {
        ...client,
        getRepository: async (...args: Parameters<typeof client.getRepository>) => {
          if (failure.error !== null) throw failure.error
          return client.getRepository(...args)
        }
      }
    }
    const api = createApiHarness({ env: { ALLOW_PRIVATE_REPOS: 'true' }, githubClient: wrap })
    script.branch = [item(1, { parent: null, at: api.h.clock.nowMs() - 1000 })]
    api.h.gh.source.private = true
    savePolicy(api.h.store, policyOf([rule(SOURCE.owner, { includePrivate: true })], true))
    expect((await api.json('POST', '/api/commits/scan', { repo: REPO })).status).toBe(200)
    const pending = () => api.h.store.getQueueStats().jobs.pending
    return { ...api, failure, pending, client: wrap(api.h) }
  }
  const optOut = (h: PipelineHarness) => savePolicy(h.store, ALL)

  test('API: generate is rejected after the opt-out; cached reads and status edits stay available', async () => {
    const s = await setup()
    optOut(s.h)
    const generate = () => s.json('POST', '/api/commits/generate', { repoId: SOURCE.id, shas: [csha(1)] })
    expect(await generate()).toMatchObject({ status: 403, body: { ok: false, error: 'private_repo_disabled' } })
    expect((await s.json('GET', `/api/commits?repo=${REPO}`)).body.commits).toHaveLength(1)
    const edit = { repoId: SOURCE.id, shas: [csha(1)], status: 'ignored' }
    expect((await s.json('PATCH', '/api/commits/status', edit)).status).toBe(200)
    s.failure.error = new GitHubTransientError('down')
    expect(await generate()).toMatchObject({ status: 502, body: { error: 'github_unavailable' } })
    expect(s.pending()).toBe(0)
  })

  test('CLI: generate applies the same live check', async () => {
    const s = await setup()
    const { config, store, clock } = s.h
    const lines: string[] = []
    const print = (line: string) => {
      lines.push(line)
    }
    const open = () => ({ config, store, client: s.client, db: openDatabase(':memory:'), close: () => undefined })
    const generate = () =>
      runCli(['commits', 'generate', REPO, '--shas', csha(1)], { out: print, err: print, clock, open })
    s.failure.error = new GitHubTransientError('down')
    expect(await generate()).toBe(1)
    s.failure.error = null
    optOut(s.h)
    expect(await generate()).toBe(1)
    expect(lines.at(-1)).toContain('private_repo_disabled')
    expect(s.pending()).toBe(0)
    savePolicy(store, policyOf([rule(SOURCE.owner, { includePrivate: true })], true))
    expect(await generate()).toBe(0)
    expect(s.pending()).toBe(1)
  })
})
