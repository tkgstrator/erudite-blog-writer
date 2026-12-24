import type { Database } from 'bun:sqlite'
import { type Options, parseArgs, USAGE } from '@/cli-args'
import { runCommits } from '@/cli-commits'
import { type Clock, createSystemClock, formatIsoUtc } from '@/clock'
import { loadConfig } from '@/config'
import type { AppConfig } from '@/config-core'
import { type JobRow, mapJobRow } from '@/db/rows'
import { openDatabase } from '@/db/schema'
import { BlogwriterStore, MAX_DIGEST_NOTE_CHARS } from '@/db/store'
import { createGitHubAuthProvider } from '@/github/auth'
import { createGitHubClient, type GitHubClient } from '@/github/client'
import type { GitHubRepoInfo } from '@/github/schemas'
import { createNoopLogger, scrubSecrets } from '@/logger'
import { HARD_IGNORE_REASONS, type ReplayPrOutcome, replayMergedPullRequest } from '@/replay/replay-pr'
import { redactSecrets } from '@/security/redact'
import { resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import type { EnqueueResult, GitHubPrDetails, JobRecord } from '@/types'
import { ignoreReason, type PullRequestEvent } from '@/webhook/payload'

/** Everything a command needs once the config/database are open. */
export interface CliRuntime {
  readonly config: AppConfig
  readonly db: Database
  readonly store: BlogwriterStore
  readonly client: GitHubClient
  readonly close: () => void
}

export interface CliDeps {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly clock: Clock
  /** Opened lazily so `--help` and usage errors never touch the config or the database. */
  readonly open: () => CliRuntime
}

const FAILED_JOBS_SHOWN = 10
const BACKFILL_MAX_PAGES = 5
const GITHUB_PAGE_SIZE = 100

const jsonOut = (deps: CliDeps, value: unknown): void => deps.out(JSON.stringify(value, null, 2))

// ─── status ─────────────────────────────────────────────────────────────────

const failedJobs = (db: Database): readonly JobRecord[] =>
  db
    .query<JobRow, { limit: number }>("SELECT * FROM jobs WHERE status = 'failed' ORDER BY id DESC LIMIT :limit")
    .all({ limit: FAILED_JOBS_SHOWN })
    .map(mapJobRow)

const runStatus = (deps: CliDeps, rt: CliRuntime, options: Options): number => {
  const { jobs, lifecycles } = rt.store.getQueueStats()
  const drafts = rt.store.listLifecycles(['reserving', 'active', 'frozen'])
  const failed = failedJobs(rt.db)
  if (options.json) {
    jsonOut(deps, { jobs, lifecycles, openDrafts: drafts, failedJobs: failed })
    return 0
  }
  deps.out('Queue')
  deps.out(`  pending=${jobs.pending} running=${jobs.running} completed=${jobs.completed} failed=${jobs.failed}`)
  deps.out('Open drafts')
  if (drafts.length === 0) deps.out('  (none)')
  for (const d of drafts) {
    const pr = d.prNumber === null ? 'no PR yet' : `PR #${d.prNumber}`
    deps.out(`  [${d.lifecycleState}] ${d.sourceRepoFullName} -> ${d.filePath} (${pr}, ${d.branchName})`)
    deps.out(`      updated ${formatIsoUtc(d.updatedAtMs)}, ${d.mergedPrs.length} source PR(s)`)
  }
  deps.out(`Failed jobs (latest ${FAILED_JOBS_SHOWN})`)
  if (failed.length === 0) deps.out('  (none)')
  for (const j of failed) {
    // `prNumber === 0` marks a commit digest job (selected commits, not a pull request).
    const source = j.prNumber === 0 ? `${j.sourceRepoFullName} (commits)` : `${j.sourceRepoFullName}#${j.prNumber}`
    const code = j.lastErrorCode === null ? 'UNKNOWN' : j.lastErrorCode
    deps.out(`  #${j.id} ${source} ${code}: ${j.lastErrorMessage === null ? '' : j.lastErrorMessage}`)
  }
  return 0
}

// ─── replay / backfill ──────────────────────────────────────────────────────

interface Target {
  readonly info: GitHubRepoInfo
}

interface Outcome {
  readonly repo: string
  readonly prNumber: number
  readonly status: 'enqueued' | 'duplicate' | 'skipped'
  readonly jobId?: number
  readonly reason?: string
}

const toEvent = ({ info }: Target, pr: GitHubPrDetails): PullRequestEvent => ({
  action: 'closed',
  repository: { id: info.id, full_name: info.fullName, private: info.private, default_branch: info.defaultBranch },
  pull_request: {
    number: pr.number,
    title: pr.title,
    merged: pr.merged,
    merge_commit_sha: pr.mergeCommitSha,
    merged_at: pr.mergedAt,
    base: { ref: pr.base.ref },
    head: { repo: pr.head.repo === null ? null : { id: pr.head.repo.id } }, // null => deleted fork
    user: pr.user === null ? { login: 'ghost', type: 'User' } : { login: pr.user.login, type: pr.user.type },
    labels: pr.labels.map((name) => ({ name }))
  }
})

/** Same filter chain as the webhook; `--force` relaxes every reason except `HARD_IGNORE_REASONS`. */
const verdict = (rt: CliRuntime, target: Target, pr: GitHubPrDetails, force: boolean): string | null => {
  const blogFullName = `${rt.config.blog.owner}/${rt.config.blog.repo}`.toLowerCase()
  const repoPolicy = resolveEffectiveRepoPolicy(rt.config, rt.store)
  const reason = ignoreReason(rt.config, toEvent(target, pr), {}, blogFullName, repoPolicy)
  return reason !== null && force && !HARD_IGNORE_REASONS.includes(reason) ? null : reason
}

const describe = (result: EnqueueResult): Pick<Outcome, 'status' | 'jobId' | 'reason'> =>
  result.kind === 'accepted'
    ? { status: 'enqueued', jobId: result.jobId }
    : { status: result.kind === 'duplicate' ? 'duplicate' : 'skipped', reason: result.reason }

const enqueuePr = (deps: CliDeps, rt: CliRuntime, target: Target, pr: GitHubPrDetails, force: boolean): Outcome => {
  const base = { repo: target.info.fullName, prNumber: pr.number }
  const reason = verdict(rt, target, pr, force)
  if (reason !== null) return { ...base, status: 'skipped', reason }
  const result = rt.store.enqueueManualReplay({
    requestedAtMs: deps.clock.nowMs(),
    job: {
      sourceRepoId: target.info.id,
      sourceRepoFullName: target.info.fullName,
      prNumber: pr.number,
      mergeCommitSha: String(pr.mergeCommitSha),
      prTitle: pr.title,
      prUrl: pr.htmlUrl,
      baseBranch: pr.base.ref,
      mergedAtMs: Date.parse(String(pr.mergedAt))
    }
  })
  return { ...base, ...describe(result) }
}

const outcomeLine = (o: Outcome): string => {
  const detail = o.status === 'enqueued' ? `job #${o.jobId}` : o.reason
  return `  ${o.repo}#${o.prNumber}: ${o.status}${detail === undefined ? '' : ` (${detail})`}`
}

const report = (deps: CliDeps, options: Options, outcomes: readonly Outcome[]): void => {
  if (options.json) {
    jsonOut(deps, { outcomes })
    return
  }
  if (outcomes.length === 0) deps.out('No merged pull requests found.')
  for (const outcome of outcomes) deps.out(outcomeLine(outcome))
  const enqueued = outcomes.filter((o) => o.status === 'enqueued').length
  deps.out(`${enqueued} enqueued, ${outcomes.length - enqueued} not enqueued`)
}

const resolveTarget = async (rt: CliRuntime, arg: string): Promise<{ target: Target; owner: string; repo: string }> => {
  const [owner = '', repo = ''] = arg.split('/')
  if ([owner, repo].some((part) => part === '.' || part === '..')) throw new Error(`Invalid repository: ${arg}`)
  const info = await rt.client.getRepository(owner, repo, 'source')
  return { target: { info }, owner, repo }
}

/** The trimmed `--note` (`undefined` when blank); throws before any GitHub call when it is too long or bears a secret. */
const replayNote = (options: Options): string | undefined => {
  const note = options.note === undefined ? '' : options.note.trim()
  if (note === '') return undefined
  if (note.length > MAX_DIGEST_NOTE_CHARS) throw new Error(`--note must be at most ${MAX_DIGEST_NOTE_CHARS} characters`)
  if (redactSecrets(note) !== note) throw new Error('--note contains a secret-like token; remove it first')
  return note
}

const replayStatus = (result: ReplayPrOutcome): Pick<Outcome, 'status' | 'jobId' | 'reason'> =>
  result.status === 'ignored' ? { status: 'skipped', reason: result.reason } : result

const runReplay = async (deps: CliDeps, rt: CliRuntime, args: readonly string[], options: Options): Promise<number> => {
  const note = replayNote(options)
  const [fullName, prNumber] = [String(args[0]), Number(args[1])]
  const [owner = '', repo = ''] = fullName.split('/')
  const result = await replayMergedPullRequest(
    { config: rt.config, store: rt.store, githubClient: rt.client, clock: deps.clock },
    { owner, repo, prNumber, force: options.force, note }
  )
  const outcome: Outcome = { repo: fullName, prNumber, ...replayStatus(result) }
  report(deps, options, [outcome])
  return outcome.status === 'skipped' ? 1 : 0
}

const runBackfill = async (
  deps: CliDeps,
  rt: CliRuntime,
  args: readonly string[],
  options: Options
): Promise<number> => {
  const { target, owner, repo } = await resolveTarget(rt, String(args[0]))
  const closed = await rt.client.listPullRequests(owner, repo, {
    state: 'closed',
    sort: 'updated',
    direction: 'desc',
    maxPages: BACKFILL_MAX_PAGES
  })
  if (closed.length >= BACKFILL_MAX_PAGES * GITHUB_PAGE_SIZE) {
    deps.err(
      `note: scanned the ${closed.length} most recently updated closed PRs (page cap reached); older merged PRs were not considered`
    )
  }
  const merged = closed
    .filter((pr) => pr.mergedAt !== null)
    .sort((a, b) => Date.parse(String(b.mergedAt)) - Date.parse(String(a.mergedAt)))
    .slice(0, options.limit)
    .reverse()
  const outcomes: Outcome[] = []
  for (const summary of merged) {
    const pr = await rt.client.getPullRequest(owner, repo, summary.number, 'source')
    outcomes.push(enqueuePr(deps, rt, target, pr, options.force))
  }
  report(deps, options, outcomes)
  return 0
}

// ─── retry ──────────────────────────────────────────────────────────────────

/** Detailed retry (a commit digest re-claims its commits; a conflicting claim is reported, not forced). */
const retryProblem = (rt: CliRuntime, jobId: number, nowMs: number): string | null => {
  const result = rt.store.retryFailedJobDetailed(jobId, nowMs)
  return result.ok ? null : `Job #${jobId} could not be requeued (${result.reason})`
}

const runRetry = (deps: CliDeps, rt: CliRuntime, args: readonly string[], options: Options): number => {
  const jobId = Number(args[0])
  const job = rt.store.getJob(jobId)
  const problem =
    job === null
      ? `Job #${jobId} not found`
      : job.status !== 'failed'
        ? `Job #${jobId} is '${job.status}'; only failed jobs can be retried`
        : retryProblem(rt, jobId, deps.clock.nowMs())
  if (problem !== null) {
    deps.err(`error: ${problem}`)
    return 1
  }
  deps.out(options.json ? JSON.stringify({ jobId, status: 'pending' }) : `Job #${jobId} requeued as pending`)
  return 0
}

// ─── entrypoint ─────────────────────────────────────────────────────────────

/** Runs one CLI invocation. Returns the process exit code (`0` success, `1` usage/runtime error). */
export async function runCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const parsed = parseArgs(argv)
  if (parsed.kind === 'help') {
    deps.out(USAGE)
    return 0
  }
  if (parsed.kind === 'error') {
    deps.err(`error: ${parsed.message}`)
    deps.err('Run with --help for usage.')
    return 1
  }
  const { name, args, options } = parsed
  try {
    const rt = deps.open()
    try {
      if (name === 'status') return runStatus(deps, rt, options)
      if (name === 'retry') return runRetry(deps, rt, args, options)
      if (name === 'replay') return await runReplay(deps, rt, args, options)
      if (name === 'commits') return await runCommits(deps, rt, args, options)
      return await runBackfill(deps, rt, args, options)
    } finally {
      rt.close()
    }
  } catch (error) {
    deps.err(`error: ${scrubSecrets(error instanceof Error ? error.message : String(error))}`)
    return 1
  }
}

const openRuntime = (clock: Clock): CliRuntime => {
  const config = loadConfig()
  const db = openDatabase(config.databasePath)
  const auth = createGitHubAuthProvider(config, clock)
  const client = createGitHubClient(auth, config, clock, createNoopLogger())
  return { config, db, store: new BlogwriterStore(db), client, close: () => db.close() }
}

if (import.meta.main) {
  const clock = createSystemClock()
  const out = (line: string): void => console.log(line)
  const err = (line: string): void => console.error(line)
  process.exit(await runCli(Bun.argv.slice(2), { out, err, clock, open: () => openRuntime(clock) }))
}
