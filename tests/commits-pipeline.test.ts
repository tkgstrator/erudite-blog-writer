import { describe, expect, test } from 'bun:test'
import { createCommitScript, csha, detail, file, item, withCommitApi } from '@tests/commits-harness'
import { SOURCE } from '@tests/fake-github'
import { createPipelineHarness, type PipelineHarness } from '@tests/pipeline-harness'
import { newJob } from '@tests/store-harness'
import { must, orElse } from '@tests/support'
import { classifyError, NonRetryableError, RetryableError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import type { ArticleGenerator } from '@/llm/generator'
import { createNoopLogger } from '@/logger'
import type { PolishMarkdownFn } from '@/pipeline/context'
import { AGENT_SETTINGS_KEY, digestTitle, processJob } from '@/pipeline/process-job'
import type { PrPromptContext, RepoCommitInput } from '@/types'

const REPO = `${SOURCE.owner}/${SOURCE.repo}`

const seedCommits = (h: PipelineHarness, ns: readonly number[]) => {
  const commits: RepoCommitInput[] = ns.map((n) => {
    const { sha, parentSha, parentCount, messageHeadline, messageBody, authorLogin, authorName, htmlUrl } = item(n)
    return {
      sha,
      parentSha,
      parentCount,
      messageHeadline,
      messageBody,
      authorLogin,
      authorName,
      htmlUrl,
      committedAtMs: n
    }
  })
  h.store.upsertSyncedCommits({
    sourceRepoId: SOURCE.id,
    sourceRepoFullName: REPO,
    branchName: 'main',
    commits,
    nowMs: h.clock.nowMs()
  })
}

const enqueueDigest = (h: PipelineHarness, ns: readonly number[], note: string | null = 'focus: performance') => {
  const result = h.store.enqueueCommitDigestJob({
    sourceRepoId: SOURCE.id,
    sourceRepoFullName: REPO,
    branchName: 'main',
    shas: ns.map(csha),
    note,
    requestedAtMs: h.clock.nowMs()
  })
  if (result.kind !== 'accepted') throw new Error(`digest not accepted: ${JSON.stringify(result)}`)
  return result.jobId
}

interface RunOptions {
  readonly client?: GitHubClient
  readonly polishMarkdown?: PolishMarkdownFn
  /** Production wiring: the spy generator is built per job through `createGenerator` (settings-resolved). */
  readonly viaFactory?: boolean
}

/** Runs the next claimable job with a commit-capable client and a generator spy. */
const setup = (env: Record<string, string> = {}) => {
  const h = createPipelineHarness(env)
  const script = createCommitScript()
  const seen: Array<{ readonly pr: PrPromptContext; readonly note: string | undefined }> = []
  const run = async (options: RunOptions = {}) => {
    const { job, claimToken } = h.claim()
    h.clock.advance(1)
    const spy: ArticleGenerator = {
      generateInitialDraft: async (pr: PrPromptContext, signal: AbortSignal, note?: string) => {
        seen.push({ pr, note })
        // The shared mock is shorter than the strict draft schema; a real Writer output always satisfies it.
        const out = await h.generator.generateInitialDraft(pr, signal)
        return { ...out, sectionMarkdown: `${out.sectionMarkdown}\n\n${out.sectionMarkdown}` }
      },
      generateAppendedSection: async (
        pr: PrPromptContext,
        existing: Parameters<typeof h.generator.generateAppendedSection>[1],
        signal: AbortSignal,
        note?: string
      ) => {
        seen.push({ pr, note })
        return h.generator.generateAppendedSection(pr, existing, signal)
      }
    }
    const deps = {
      config: h.config,
      store: h.store,
      clock: h.clock,
      logger: createNoopLogger(),
      client: options.client === undefined ? withCommitApi(h.gh.client(), script) : options.client,
      polishMarkdown: options.polishMarkdown,
      ...(options.viaFactory === true ? { createGenerator: () => spy } : { generator: spy })
    }
    await processJob(deps, job, claimToken, new AbortController().signal, () => undefined)
    return h.job(job.id)
  }
  const draftFile = (): string => {
    const lifecycle = must(h.store.getActiveLifecycle(SOURCE.id), 'active lifecycle')
    return orElse(h.gh.fileAt(h.gh.head(lifecycle.branchName), lifecycle.filePath), '')
  }
  const withDetails = (ns: readonly number[]) => {
    ns.forEach((n) => {
      script.details.set(csha(n), detail(item(n), [file(`src/f${n}.ts`, `+change ${n}`)]))
    })
  }
  const enableEditor = (instructions = 'Keep it concise.') =>
    h.store.setSettingJson(
      AGENT_SETTINGS_KEY,
      JSON.stringify({ roles: { editor: { enabled: true, instructions } } }),
      h.clock.nowMs()
    )
  return { h, script, seen, run, draftFile, withDetails, enableEditor }
}

describe('processJob: commit_digest', () => {
  test('creates a draft from the selected commits with real short SHAs and the focus note', async () => {
    const s = setup()
    seedCommits(s.h, [1, 2])
    s.withDetails([1, 2])
    const jobId = enqueueDigest(s.h, [1, 2])
    const done = await s.run()
    expect(done).toMatchObject({ id: jobId, status: 'completed', externalWriteStarted: true })
    const title = `${csha(1).slice(0, 7)}..${csha(2).slice(0, 7)} (2 commits)`
    expect(s.seen).toHaveLength(1)
    expect(s.seen[0]?.note).toBe('focus: performance')
    expect(s.seen[0]?.pr).toMatchObject({ prNumber: 0, prTitle: title, sourceKind: 'commit_digest', commitCount: 2 })
    expect(s.seen[0]?.pr.patches.map((p) => p.path).toSorted()).toEqual(['src/f1.ts', 'src/f2.ts'])
    expect(s.h.gh.writes.find((w) => w.startsWith('commit:'))).toContain('(commits)')
    const pr = must(s.h.gh.prs[0], 'draft PR')
    const comment = orElse(s.h.gh.comments.get(pr.number), [])[0]
    expect(must(comment, 'status comment').body).toContain(title)
    const statuses = s.h.store.getRepoCommitsByShas(SOURCE.id, [csha(1), csha(2)]).map((c) => c.status)
    expect(statuses).toEqual(['written', 'written'])
  })

  test('appends a digest section to an existing draft (focus note forwarded)', async () => {
    const s = setup()
    s.h.enqueue(1)
    expect((await s.run()).status).toBe('completed')
    seedCommits(s.h, [5])
    s.withDetails([5])
    enqueueDigest(s.h, [5], null)
    expect((await s.run()).status).toBe('completed')
    expect(s.seen[1]?.note).toBeUndefined()
    expect(s.draftFile()).toContain(`## PR #0: ${csha(5).slice(0, 7)}: feat: change 5`)
  })

  test('a client without the commit API fails the digest non-retryably', async () => {
    const s = setup()
    seedCommits(s.h, [1])
    enqueueDigest(s.h, [1])
    await expect(s.run({ client: s.h.gh.client() })).rejects.toMatchObject({
      code: 'COMMIT_API_UNAVAILABLE',
      retryable: false
    })
    expect(s.seen).toHaveLength(0)
  })

  test('digestTitle uses the topological order and a single-commit headline', () => {
    const rows = [item(2), item(1, { parent: 0 })].map((c) => ({
      ...c,
      sourceRepoId: 1,
      sourceRepoFullName: REPO,
      branchName: 'main',
      status: 'queued' as const,
      jobId: 1,
      lifecycleId: null,
      fetchedAtMs: 0,
      updatedAtMs: 0
    }))
    expect(digestTitle(rows)).toBe(`${csha(1).slice(0, 7)}..${csha(2).slice(0, 7)} (2 commits)`)
    expect(digestTitle(rows.slice(0, 1))).toBe(`${csha(2).slice(0, 7)}: feat: change 2`)
    expect(digestTitle([])).toBeNull()
  })
})

describe('processJob: source policy gate and durable write marker', () => {
  test('policy rejection happens before any branch is created and never marks an external write', async () => {
    const s = setup({ ALLOWED_REPOS: 'someone/else' })
    s.h.enqueue(1)
    await expect(s.run()).rejects.toMatchObject({ code: 'SOURCE_REPO_POLICY_VIOLATION', retryable: false })
    expect(s.h.gh.writes).toEqual([])
    expect(s.h.job(1).externalWriteStarted).toBe(false)
  })

  test('identity mismatch also stops before the branch exists', async () => {
    const s = setup()
    s.h.gh.source.id = 555
    s.h.enqueue(1)
    await expect(s.run()).rejects.toMatchObject({ code: 'REPO_IDENTITY_MISMATCH' })
    expect(s.h.gh.writes.filter((w) => w.startsWith('branch:'))).toEqual([])
  })
})

describe('processJob: durable write marker is scoped to the article commit', () => {
  const llmFails = (error: Error): ArticleGenerator => ({
    generateInitialDraft: async () => Promise.reject(error),
    generateAppendedSection: async () => Promise.reject(error)
  })
  /** One attempt with the worker's `recordFailure` bookkeeping (in-memory write flag -> reconcile on exhaustion). */
  const attempt = async (s: ReturnType<typeof setup>, client: GitHubClient, generator?: ArticleGenerator) => {
    const { job, claimToken } = s.h.claim()
    s.h.clock.advance(1)
    const state = { wrote: false }
    const { config, store, clock } = s.h
    const deps = {
      config,
      store,
      clock,
      client,
      logger: createNoopLogger(),
      generator: orElse(generator, s.h.generator)
    }
    const mark = () => {
      state.wrote = true
    }
    await processJob(deps, job, claimToken, new AbortController().signal, mark).catch((error: unknown) => {
      const info = classifyError(error)
      const now = s.h.clock.nowMs()
      if (!info.retryable) return s.h.store.failJob(job.id, claimToken, now, info)
      return s.h.store.scheduleRetryJob(job.id, claimToken, now, now, info, { reconcileOnExhaustion: state.wrote })
    })
    return s.h.job(job.id)
  }
  const digest = (s: ReturnType<typeof setup>, maxAttempts: number) => {
    seedCommits(s.h, [1, 2])
    s.withDetails([1, 2])
    const shas = [csha(1), csha(2)]
    const input = { sourceRepoId: SOURCE.id, sourceRepoFullName: REPO, branchName: 'main', shas, note: null }
    const result = s.h.store.enqueueCommitDigestJob({ ...input, requestedAtMs: s.h.clock.nowMs(), maxAttempts })
    if (result.kind !== 'accepted') throw new Error('digest not accepted')
    return () => s.h.store.getRepoCommitsByShas(SOURCE.id, shas).map((c) => c.status)
  }
  const client = (s: ReturnType<typeof setup>, patch: Partial<GitHubClient> = {}) => ({
    ...withCommitApi(s.h.gh.client(), s.script),
    ...patch
  })

  test('LLM failures after createBranch (retryable, then permanent) dead-letter AND release the commits', async () => {
    const s = setup()
    const statuses = digest(s, 3)
    const first = await attempt(s, client(s), llmFails(new RetryableError('LLM_TIMEOUT', 'slow')))
    expect(s.h.gh.writes.some((w) => w.startsWith('branch:'))).toBe(true)
    expect(first).toMatchObject({ status: 'pending', externalWriteStarted: false })
    const second = await attempt(s, client(s), llmFails(new NonRetryableError('LLM_SCHEMA', 'bad output')))
    expect(second).toMatchObject({ status: 'failed', externalWriteStarted: false })
    expect(statuses()).toEqual(['unwritten', 'unwritten'])
  })

  test('a failure during or after createCommitOnBranch keeps the marker and the commits locked', async () => {
    const boom = async () => Promise.reject(new NonRetryableError('GITHUB_BOOM', 'ambiguous'))
    for (const patch of [{ createCommitOnBranch: boom }, { createDraftPullRequest: boom }]) {
      const s = setup()
      const statuses = digest(s, 3)
      expect(await attempt(s, client(s, patch))).toMatchObject({ status: 'failed', externalWriteStarted: true })
      expect(statuses()).toEqual(['queued', 'queued'])
    }
  })

  test('a reconcile-only pass proving nothing landed clears the marker before dead-lettering', async () => {
    const s = setup()
    const statuses = digest(s, 1)
    const lost = async () => Promise.reject(new RetryableError('GITHUB_TRANSIENT', 'reset'))
    const first = await attempt(s, client(s, { createCommitOnBranch: lost }))
    expect(first).toMatchObject({ status: 'pending', reconcileOnly: true, externalWriteStarted: true })
    const pass = await attempt(s, client(s))
    expect(pass).toMatchObject({ status: 'failed', externalWriteStarted: false })
    expect(pass.lastErrorCode).toBe('RECONCILE_NOTHING_LANDED')
    expect(statuses()).toEqual(['unwritten', 'unwritten'])
  })
})

describe('processJob: Editor auto-polish', () => {
  const marker: PolishMarkdownFn = async (_model, _llm, input) => ({
    body: input.body.replace('この変更では', '【推敲】この変更では'),
    summary: 'polished'
  })

  test('disabled Editor never calls the polish implementation', async () => {
    const s = setup()
    const calls: string[] = []
    s.h.enqueue(1)
    const spy: PolishMarkdownFn = async (model, llm, input) => {
      calls.push(input.body)
      return marker(model, llm, input)
    }
    await s.run({ polishMarkdown: spy })
    expect(calls).toEqual([])
    expect(s.draftFile()).not.toContain('【推敲】')
  })

  test('enabled Editor polishes the initial draft and appended sections with its instructions', async () => {
    const s = setup()
    s.enableEditor('Prefer short sentences.')
    const inputs: Array<{ readonly title: string; readonly stylePrompt: string | undefined }> = []
    const polish: PolishMarkdownFn = async (model, llm, input) => {
      inputs.push({ title: input.title, stylePrompt: input.stylePrompt })
      return marker(model, llm, input)
    }
    s.h.enqueue(1)
    expect((await s.run({ polishMarkdown: polish })).status).toBe('completed')
    expect(s.draftFile()).toContain('【推敲】この変更では')
    expect(s.draftFile()).toMatch(/^---\ntitle:/)
    s.h.enqueue(2)
    expect((await s.run({ polishMarkdown: polish })).status).toBe('completed')
    expect(inputs).toHaveLength(2)
    expect(inputs.every((i) => i.stylePrompt === 'Prefer short sentences.')).toBe(true)
    expect(s.draftFile()).toContain('## PR #2: Add feature 2')
  })

  test('production createGenerator path: digest focus note reaches the Writer and the Editor polishes', async () => {
    const s = setup()
    s.enableEditor()
    seedCommits(s.h, [1, 2])
    s.withDetails([1, 2])
    enqueueDigest(s.h, [1, 2], 'focus: the cache')
    expect((await s.run({ viaFactory: true, polishMarkdown: marker })).status).toBe('completed')
    expect(s.seen.map((entry) => entry.note)).toEqual(['focus: the cache'])
    expect(s.draftFile()).toContain('【推敲】この変更では')
    expect(s.draftFile()).toContain(`## PR #0: ${csha(1).slice(0, 7)}..${csha(2).slice(0, 7)} (2 commits)`)
    seedCommits(s.h, [3])
    s.withDetails([3])
    enqueueDigest(s.h, [3], 'second note')
    expect((await s.run({ viaFactory: true, polishMarkdown: marker })).status).toBe('completed')
    expect(s.seen.map((entry) => entry.note)).toEqual(['focus: the cache', 'second note'])
  })

  test('replayed PR and digest notes reach BOTH the Writer and the Editor (initial draft and appended section)', async () => {
    const s = setup()
    s.enableEditor()
    const instructions: Array<string | undefined> = []
    const polishMarkdown: PolishMarkdownFn = async (model, llm, input) => {
      instructions.push(input.instruction)
      return marker(model, llm, input)
    }
    const replay = (n: number, digestNote?: string) =>
      s.h.store.enqueueManualReplay({
        requestedAtMs: s.h.clock.nowMs(),
        job: newJob(n, { sourceRepoId: SOURCE.id, sourceRepoFullName: REPO, digestNote })
      })
    const complete = async () => expect((await s.run({ polishMarkdown })).status).toBe('completed')
    replay(1, '初心者向けに')
    await complete()
    replay(2, '設計判断を中心に')
    await complete()
    seedCommits(s.h, [5])
    s.withDetails([5])
    enqueueDigest(s.h, [5], 'focus: the cache')
    await complete()
    replay(3)
    await complete()
    const notes = ['初心者向けに', '設計判断を中心に', 'focus: the cache', undefined]
    expect(s.seen.map((entry) => entry.note)).toEqual(notes)
    expect(instructions).toEqual(notes)
  })

  test('a polish that breaks the H2 structure, or throws, keeps the Writer draft', async () => {
    const dropHeading: PolishMarkdownFn = async (_m, _l, input) => ({
      body: input.body.replace(/## /g, '### '),
      summary: 'bad'
    })
    const failing: PolishMarkdownFn = async () => {
      throw new Error('provider down')
    }
    for (const polishMarkdown of [dropHeading, failing]) {
      const s = setup()
      s.enableEditor()
      s.h.enqueue(1)
      expect((await s.run({ polishMarkdown })).status).toBe('completed')
      expect(s.draftFile()).toContain('## まとめ')
      expect(s.draftFile()).not.toContain('### ')
    }
  })
})
