import { describe, expect, test } from 'bun:test'
import { FakeGitHub } from '@tests/fake-github'
import { newJob, openMemory, sha } from '@tests/store-harness'
import { must } from '@tests/support'
import { type CliDeps, type CliRuntime, runCli } from '@/cli'
import { createManualClock } from '@/clock'
import { loadConfig } from '@/config'
import type { GitHubClient } from '@/github/client'
import type { GitHubRepoInfo } from '@/github/schemas'
import type { GitHubPrDetails, GitHubPullRequestSummary } from '@/types'

const NOW = Date.parse('2026-03-01T00:00:00Z')
const MERGED_AT = '2026-02-20T00:00:00Z'

const config = loadConfig({
  GITHUB_WEBHOOK_SECRET: 'whsec-test',
  GITHUB_TOKEN: 'ghp_testtokenvalue000000000000',
  LLM_PROVIDER: 'openai',
  LLM_MODEL: 'gpt-test',
  LLM_API_KEY: 'sk-test',
  ALLOWED_REPOS: 'owner/one'
})

const info = (fullName = 'owner/one'): GitHubRepoInfo => ({ id: 1, fullName, defaultBranch: 'main', private: false })
const ref = { ref: 'main', sha: sha(1), repo: { id: 1, fullName: 'owner/one' } }

const pr = (n: number, overrides: Partial<GitHubPrDetails> = {}): GitHubPrDetails => ({
  number: n,
  title: `PR ${n}`,
  body: null,
  htmlUrl: `https://github.com/owner/one/pull/${n}`,
  state: 'closed',
  draft: false,
  mergedAt: MERGED_AT,
  user: { id: 9, login: 'alice', type: 'User' },
  headRepoId:
    overrides.head === undefined
      ? 1
      : overrides.head.repo === undefined || overrides.head.repo === null
        ? null
        : overrides.head.repo.id,
  head: { ...ref, ref: `feature-${n}` },
  base: ref,
  merged: true,
  mergeCommitSha: sha(n),
  labels: [],
  commits: 1,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  ...overrides
})

const unmerged = (n: number): GitHubPrDetails => pr(n, { merged: false, mergedAt: null, mergeCommitSha: null })

interface Fixture {
  readonly deps: CliDeps
  readonly store: ReturnType<typeof openMemory>['a']
  readonly out: string[]
  readonly err: string[]
  readonly closed: { count: number }
}

const setup = (prs: readonly GitHubPrDetails[] = [], repo: GitHubRepoInfo = info()): Fixture => {
  const harness = openMemory()
  const out: string[] = []
  const err: string[] = []
  const closed = { count: 0 }
  const client: GitHubClient = {
    ...new FakeGitHub().client(),
    getRepository: async () => repo,
    getPullRequest: async (_o: string, _r: string, n: number) => {
      const found = prs.find((item) => item.number === n)
      if (found === undefined) throw new Error(`GitHub 404: PR ${n}`)
      return found
    },
    listPullRequests: async (): Promise<readonly GitHubPullRequestSummary[]> => prs
  }
  const runtime: CliRuntime = {
    config,
    db: must(harness.dbs[0], 'first database'),
    store: harness.a,
    client,
    close: () => {
      closed.count += 1
    }
  }
  const deps: CliDeps = {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    clock: createManualClock(NOW),
    open: () => runtime
  }
  return { deps, store: harness.a, out, err, closed }
}

describe('help and usage', () => {
  test('--help prints usage without opening the runtime', async () => {
    const fx = setup()
    const deps = {
      ...fx.deps,
      open: (): never => {
        throw new Error('must not open')
      }
    }
    expect(await runCli(['--help'], deps)).toBe(0)
    expect(await runCli(['-h'], deps)).toBe(0)
    expect(await runCli([], deps)).toBe(0)
    expect(fx.out.join('\n')).toContain('replay <owner/repo> <prNumber>')
  })

  test.each([
    [['bogus'], 'Unknown command'],
    [['status', '--nope'], 'Unknown option'],
    [['replay', 'owner/one'], 'takes 2 argument'],
    [['replay', 'not-a-repo', '3'], 'Expected <owner/repo>'],
    [['replay', 'owner/one', 'abc'], 'Invalid PR number'],
    [['retry', '0'], 'Invalid job id'],
    [['backfill', 'owner/one', '--limit', '0'], '--limit must be'],
    [['backfill', 'owner/one', '--limit'], '--limit must be'],
    [['replay', 'owner/one', '5', '--note'], '--note requires a value'],
    [['status', '--note', 'x'], '--note only applies to'],
    [['retry', '1', '--note', 'x'], '--note only applies to'],
    [['backfill', 'owner/one', '--note', 'x'], '--note only applies to']
  ])('rejects %j with exit code 1', async (argv, message) => {
    const fx = setup()
    expect(await runCli(argv, fx.deps)).toBe(1)
    expect(fx.err.join('\n')).toContain(message)
    expect(fx.closed.count).toBe(0)
  })

  test('runtime failures are reported with exit code 1 and the runtime is closed', async () => {
    const fx = setup([])
    expect(await runCli(['replay', 'owner/one', '99'], fx.deps)).toBe(1)
    expect(fx.err.join('\n')).toContain('PR 99')
    expect(fx.closed.count).toBe(1)
  })
})

describe('status', () => {
  test('prints queue stats, open drafts and failed jobs', async () => {
    const fx = setup()
    fx.store.enqueueManualReplay({ job: newJob(1), requestedAtMs: 1 })
    fx.store.enqueueManualReplay({ job: newJob(2), requestedAtMs: 1 })
    const claimed = fx.store.claimNextJob('w', 10, 60_000)
    if (claimed === null) throw new Error('expected a job')
    fx.store.failJob(claimed.job.id, claimed.claimToken, 20, { code: 'BOOM', message: 'it broke' })
    expect(await runCli(['status'], fx.deps)).toBe(0)
    const text = fx.out.join('\n')
    expect(text).toContain('pending=1 running=0 completed=0 failed=1')
    expect(text).toContain('Open drafts')
    expect(text).toContain('BOOM: it broke')
  })

  test('--json emits structured output', async () => {
    const fx = setup()
    fx.store.enqueueManualReplay({ job: newJob(1), requestedAtMs: 1 })
    expect(await runCli(['status', '--json'], fx.deps)).toBe(0)
    const parsed = JSON.parse(fx.out.join('\n'))
    expect(parsed.jobs).toEqual({ pending: 1, running: 0, completed: 0, failed: 0 })
    expect(parsed.openDrafts).toEqual([])
    expect(parsed.failedJobs).toEqual([])
  })
})

describe('replay', () => {
  test('enqueues a merged PR', async () => {
    const fx = setup([pr(5)])
    expect(await runCli(['replay', 'owner/one', '5'], fx.deps)).toBe(0)
    expect(fx.out.join('\n')).toContain('owner/one#5: enqueued (job #')
    expect(fx.store.getQueueStats().jobs.pending).toBe(1)
    expect(fx.closed.count).toBe(1)
  })

  test('--note is trimmed and persisted; blank stores null', async () => {
    const fx = setup([pr(5), pr(6)])
    expect(await runCli(['replay', 'owner/one', '5', '--note', ' 背景を丁寧に '], fx.deps)).toBe(0)
    expect(await runCli(['replay', 'owner/one', '6', '--note', '  '], fx.deps)).toBe(0)
    expect(fx.store.getJob(1)?.digestNote).toBe('背景を丁寧に')
    expect(fx.store.getJob(2)?.digestNote).toBeNull()
  })

  test.each([
    ['use ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'secret-like token'],
    ['n'.repeat(1001), 'at most 1000 characters']
  ])('rejects an invalid --note before calling GitHub', async (note, message) => {
    // PR 99 does not exist, so reaching GitHub would report a 404 instead.
    const fx = setup([])
    expect(await runCli(['replay', 'owner/one', '99', '--note', note], fx.deps)).toBe(1)
    const text = fx.err.join('\n')
    expect(text).toContain(message)
    expect(text).not.toContain('GitHub 404')
    expect(text).not.toContain(note)
    expect(fx.store.getQueueStats().jobs.pending).toBe(0)
  })

  test('reports a duplicate cleanly and does not enqueue twice', async () => {
    const fx = setup([pr(5)])
    expect(await runCli(['replay', 'owner/one', '5'], fx.deps)).toBe(0)
    expect(await runCli(['replay', 'owner/one', '5', '--json'], fx.deps)).toBe(0)
    const last = JSON.parse(must(fx.out.at(-1), 'last output line'))
    expect(last.outcomes[0]).toMatchObject({ status: 'duplicate', reason: 'duplicate_pr_merge' })
    expect(fx.store.getQueueStats().jobs.pending).toBe(1)
  })

  test('rejects an unmerged PR even with --force', async () => {
    const fx = setup([unmerged(6)])
    expect(await runCli(['replay', 'owner/one', '6'], fx.deps)).toBe(1)
    expect(fx.out.join('\n')).toContain('skipped (not_merged)')
    expect(await runCli(['replay', 'owner/one', '6', '--force'], fx.deps)).toBe(1)
    expect(fx.store.getQueueStats().jobs.pending).toBe(0)
  })

  test('enforces repository policy unless --force is given', async () => {
    const fx = setup([pr(7)], info('stranger/repo'))
    expect(await runCli(['replay', 'stranger/repo', '7'], fx.deps)).toBe(1)
    expect(fx.out.join('\n')).toContain('repo_not_allowed')
    expect(fx.store.getQueueStats().jobs.pending).toBe(0)
    expect(await runCli(['replay', 'stranger/repo', '7', '--force'], fx.deps)).toBe(0)
    expect(fx.store.getQueueStats().jobs.pending).toBe(1)
  })

  test('rejects fork and deleted-fork PRs, even with --force', async () => {
    const fork = pr(30, { head: { ...ref, repo: { id: 31337, fullName: 'evil/one' } } })
    const deleted = pr(31, { head: { ...ref, repo: null } })
    const fx = setup([fork, deleted])
    expect(await runCli(['replay', 'owner/one', '30', '--force'], fx.deps)).toBe(1)
    expect(await runCli(['replay', 'owner/one', '31', '--force'], fx.deps)).toBe(1)
    expect(fx.out.join('\n')).toContain('owner/one#30: skipped (fork_pr)')
    expect(fx.out.join('\n')).toContain('owner/one#31: skipped (fork_pr)')
    expect(fx.store.getQueueStats().jobs.pending).toBe(0)
  })

  test('uses the repository visibility reported by getRepository (private stays fail-closed)', async () => {
    const fx = setup([pr(32)], { ...info(), private: true })
    expect(await runCli(['replay', 'owner/one', '32'], fx.deps)).toBe(1)
    expect(fx.out.join('\n')).toContain('private_repo_disabled')
  })

  test('never replays the blog repository, even with --force', async () => {
    const fx = setup([pr(8)], info('tkgstrator/erudite-blog-contents'))
    expect(await runCli(['replay', 'tkgstrator/erudite-blog-contents', '8', '--force'], fx.deps)).toBe(1)
    expect(fx.out.join('\n')).toContain('self_loop')
  })
})

describe('backfill', () => {
  test('enqueues merged PRs oldest first and skips unmerged and duplicates', async () => {
    const older = pr(10, { mergedAt: '2026-02-01T00:00:00Z' })
    const fx = setup([pr(11), unmerged(12), older])
    fx.store.enqueueManualReplay({
      job: newJob(11, { mergeCommitSha: sha(11), mergedAtMs: Date.parse(MERGED_AT) }),
      requestedAtMs: 1
    })
    expect(await runCli(['backfill', 'owner/one', '--json'], fx.deps)).toBe(0)
    const { outcomes } = JSON.parse(fx.out.join('\n'))
    expect(outcomes.map((o: { prNumber: number; status: string }) => [o.prNumber, o.status])).toEqual([
      [10, 'enqueued'],
      [11, 'duplicate']
    ])
    expect(fx.store.getQueueStats().jobs.pending).toBe(2)
  })

  test('honours --limit by keeping the most recently merged PRs', async () => {
    const fx = setup([pr(20, { mergedAt: '2026-01-01T00:00:00Z' }), pr(21, { mergedAt: '2026-02-01T00:00:00Z' })])
    expect(await runCli(['backfill', 'owner/one', '--limit', '1'], fx.deps)).toBe(0)
    expect(fx.out.join('\n')).toContain('owner/one#21: enqueued')
    expect(fx.out.join('\n')).not.toContain('#20')
  })

  test('prints a friendly message when nothing is merged', async () => {
    const fx = setup([unmerged(30)])
    expect(await runCli(['backfill', 'owner/one'], fx.deps)).toBe(0)
    expect(fx.out.join('\n')).toContain('No merged pull requests found.')
  })
})

describe('retry', () => {
  const failedJob = (fx: Fixture): number => {
    fx.store.enqueueManualReplay({ job: newJob(1), requestedAtMs: 1 })
    const claimed = fx.store.claimNextJob('w', 10, 60_000)
    if (claimed === null) throw new Error('expected a job')
    fx.store.failJob(claimed.job.id, claimed.claimToken, 20, { code: 'BOOM', message: 'it broke' })
    return claimed.job.id
  }

  test('requeues a failed job as pending', async () => {
    const fx = setup()
    const id = failedJob(fx)
    expect(await runCli(['retry', String(id)], fx.deps)).toBe(0)
    expect(fx.out.join('\n')).toContain(`Job #${id} requeued as pending`)
    expect(fx.store.getJob(id)?.status).toBe('pending')
    expect(fx.store.getJob(id)?.attempts).toBe(0)
  })

  test('refuses unknown jobs and jobs that are not failed', async () => {
    const fx = setup()
    expect(await runCli(['retry', '404'], fx.deps)).toBe(1)
    expect(fx.err.join('\n')).toContain('not found')
    fx.store.enqueueManualReplay({ job: newJob(2), requestedAtMs: 1 })
    const pending = fx.store.getQueueStats().jobs.pending
    expect(pending).toBe(1)
    expect(await runCli(['retry', '1'], fx.deps)).toBe(1)
    expect(fx.err.join('\n')).toContain("is 'pending'")
  })
})
