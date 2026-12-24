import type { CliDeps, CliRuntime } from '@/cli'
import { isCommitsSubcommand, type Options } from '@/cli-args'
import { formatIsoUtc } from '@/clock'
import { DEFAULT_SCAN_DAYS, syncRepoCommits } from '@/commits/sync-commits'
import { OWNER_PATTERN, type OwnerScanResponse, syncOwnerCommits } from '@/commits/sync-owner'
import { MAX_DIGEST_COMMITS } from '@/db/store'
import { GitHubNotFoundError } from '@/github/github-errors'
import { hasCommitApi } from '@/pipeline/context'
import { checkLiveSource } from '@/pipeline/source-check'
import { redactSecrets } from '@/security/redact'
import { resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import type { RepoCommitRecord, RepoCommitSyncRecord } from '@/types'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

/** `commits scan | list | generate` (operator CLI over the commit cache and digest queue); `scan <owner>` batches. */

const MS_PER_DAY = 86_400_000
const DEFAULT_LIST_DAYS = 30
const DEFAULT_GENERATE_DAYS = 7
const LIST_LIMIT = 200

class CommitsCliError extends Error {}

const jsonOut = (deps: CliDeps, value: unknown): void => deps.out(JSON.stringify(value, null, 2))

const daysOr = (options: Options, fallback: number): number => (options.days === undefined ? fallback : options.days)

/** Commit messages are untrusted repository content: redacted in BOTH human and `--json` output. */
const redactCommit = (c: RepoCommitRecord): RepoCommitRecord => ({
  ...c,
  messageHeadline: redactSecrets(c.messageHeadline),
  messageBody: c.messageBody === null ? null : redactSecrets(c.messageBody)
})

const commitLine = (c: RepoCommitRecord): string =>
  `  ${c.sha.slice(0, 7)} ${formatIsoUtc(c.committedAtMs)} [${c.status}] ${c.messageHeadline}`

/** Cached repository (by `owner/repo`, case-insensitive) that the policy still allows (visibility assumed public; generate re-checks live). */
const cachedRepo = (rt: CliRuntime, fullName: string): RepoCommitSyncRecord => {
  const [latest] = rt.store.findRepoCommitSyncsByName(fullName)
  if (latest === undefined) throw new CommitsCliError(`${fullName} has not been scanned yet; run 'commits scan' first`)
  const blog = `${rt.config.blog.owner}/${rt.config.blog.repo}`
  const name = latest.sourceRepoFullName
  const policy = resolveEffectiveRepoPolicy(rt.config, rt.store)
  const reason = evaluateRepositoryPolicy(policy, name, false, blog, undefined, latest.sourceRepoId)
  if (reason !== null) throw new CommitsCliError(`${name} is rejected by repository policy (${reason})`)
  return latest
}

const printOwnerScan = (deps: CliDeps, result: OwnerScanResponse): void => {
  deps.out(`Scanned ${result.repos.length} of ${result.eligibleRepos} eligible repositories of ${result.owner}`)
  deps.out(
    `  ${result.discoveredRepos} discovered; skipped ${result.skippedIdleRepos} idle, ` +
      `${result.skippedPolicyRepos} by policy, ${result.skippedForkRepos} forks`
  )
  for (const repo of result.repos) {
    if (repo.ok) {
      const note = repo.truncated ? ' (page budget hit; rerun to continue)' : ''
      deps.out(`  ${repo.repo}@${repo.branch}: ${repo.syncedCount} fetched, ${repo.newCount} new${note}`)
    } else deps.err(`  ${repo.repo}: failed (${repo.error === undefined ? 'unknown' : repo.error})`)
  }
  if (result.truncated) deps.err('note: more eligible repositories exist; only the most recently pushed were scanned')
}

const runOwnerScan = async (deps: CliDeps, rt: CliRuntime, owner: string, options: Options): Promise<number> => {
  const client = rt.client
  if (!hasCommitApi(client)) throw new CommitsCliError('The GitHub client does not expose the commit API')
  const result = await syncOwnerCommits(
    { config: rt.config, client, store: rt.store, clock: deps.clock },
    { owner, days: daysOr(options, DEFAULT_SCAN_DAYS) }
  ).catch((error: unknown) => {
    if (error instanceof GitHubNotFoundError) throw new CommitsCliError(`GitHub owner '${owner}' was not found`)
    throw error
  })
  if (!result.ok) throw new CommitsCliError(`scan of ${owner} rejected: ${result.reason}`)
  if (options.json) jsonOut(deps, result)
  else printOwnerScan(deps, result)
  return 0
}

const runScan = async (deps: CliDeps, rt: CliRuntime, repo: string, options: Options): Promise<number> => {
  if (!repo.includes('/') && OWNER_PATTERN.test(repo)) return runOwnerScan(deps, rt, repo, options)
  const client = rt.client
  if (!hasCommitApi(client)) throw new CommitsCliError('The GitHub client does not expose the commit API')
  const result = await syncRepoCommits(
    { config: rt.config, client, store: rt.store, clock: deps.clock },
    { repoFullName: repo, days: daysOr(options, DEFAULT_SCAN_DAYS), branch: options.branch }
  )
  if (!result.ok) throw new CommitsCliError(`scan of ${repo} rejected: ${result.reason}`)
  if (options.json) {
    jsonOut(deps, result)
    return 0
  }
  deps.out(`Scanned ${result.repo}@${result.branch} (${result.mode})`)
  deps.out(`  ${result.syncedCount} fetched: ${result.newCount} new, ${result.updatedCount} updated`)
  if (result.promotedWrittenCount > 0) deps.out(`  ${result.promotedWrittenCount} already published via PR jobs`)
  if (result.truncated) deps.err('note: the scan hit the GitHub page budget; run it again to continue')
  if (result.watermarkConflict) deps.err('note: a concurrent scan moved the watermark; commits were still saved')
  return 0
}

const runList = (deps: CliDeps, rt: CliRuntime, repo: string, options: Options): number => {
  const sync = cachedRepo(rt, repo)
  const commits = rt.store.listRepoCommits({
    sourceRepoId: sync.sourceRepoId,
    sinceMs: deps.clock.nowMs() - daysOr(options, DEFAULT_LIST_DAYS) * MS_PER_DAY,
    status: options.status,
    limit: LIST_LIMIT
  })
  if (options.json) {
    jsonOut(deps, { repoId: sync.sourceRepoId, repo: sync.sourceRepoFullName, commits: commits.map(redactCommit) })
    return 0
  }
  deps.out(`${sync.sourceRepoFullName}: ${commits.length} commit(s)`)
  if (commits.length === 0) deps.out('  (none)')
  for (const commit of commits) deps.out(commitLine(redactCommit(commit)))
  return 0
}

/** Resolves full SHAs or unique prefixes against the newest cached commits of the repository. */
const resolveShas = (rt: CliRuntime, repoId: number, wanted: readonly string[]): readonly string[] => {
  const recent = rt.store.listRepoCommits({ sourceRepoId: repoId, limit: LIST_LIMIT })
  return wanted.map((raw) => {
    const prefix = raw.toLowerCase()
    if (prefix.length === 40) return prefix
    const matches = recent.filter((commit) => commit.sha.startsWith(prefix))
    const [only] = matches
    if (matches.length !== 1 || only === undefined) {
      throw new CommitsCliError(`SHA prefix '${raw}' matches ${matches.length} cached commit(s); use a longer prefix`)
    }
    return only.sha
  })
}

const selectShas = (deps: CliDeps, rt: CliRuntime, repoId: number, options: Options): readonly string[] => {
  if (options.shas !== undefined) return resolveShas(rt, repoId, options.shas)
  const unwritten = rt.store.listRepoCommits({
    sourceRepoId: repoId,
    sinceMs: deps.clock.nowMs() - daysOr(options, DEFAULT_GENERATE_DAYS) * MS_PER_DAY,
    status: 'unwritten',
    limit: LIST_LIMIT
  })
  if (unwritten.length === 0) throw new CommitsCliError('No unwritten commits in the selected window')
  if (unwritten.length > MAX_DIGEST_COMMITS) {
    throw new CommitsCliError(
      `${unwritten.length} unwritten commits exceed the digest limit of ${MAX_DIGEST_COMMITS}; narrow --days or use --shas`
    )
  }
  return unwritten.map((commit) => commit.sha)
}

const runGenerate = async (deps: CliDeps, rt: CliRuntime, repo: string, options: Options): Promise<number> => {
  const note = options.note
  if (note !== undefined && redactSecrets(note) !== note) {
    throw new CommitsCliError('--note contains a secret-like token; remove it first')
  }
  const sync = cachedRepo(rt, repo)
  const shas = selectShas(deps, rt, sync.sourceRepoId, options)
  // Fresh identity + visibility; unavailable metadata throws, so nothing is queued on a guess.
  const verdict = await checkLiveSource(rt, { repoId: sync.sourceRepoId, fullName: sync.sourceRepoFullName })
  if (!verdict.ok) throw new CommitsCliError(`digest not queued: ${verdict.message}`)
  const newest = rt.store.getRepoCommitsByShas(sync.sourceRepoId, shas).at(-1)
  const result = rt.store.enqueueCommitDigestJob({
    sourceRepoId: sync.sourceRepoId,
    sourceRepoFullName: sync.sourceRepoFullName,
    branchName: newest === undefined ? sync.branchName : newest.branchName,
    shas,
    note: note === undefined ? null : note,
    requestedAtMs: deps.clock.nowMs()
  })
  if (options.json) jsonOut(deps, result)
  else if (result.kind === 'accepted') {
    const verb = result.reactivated ? 'reactivated' : 'enqueued'
    deps.out(`Commit digest ${verb} as job #${result.jobId} (${result.commitCount} commits)`)
  } else if (result.kind === 'duplicate') deps.out(`Duplicate: already queued as job #${result.jobId}`)
  else if (result.kind === 'conflict') deps.err(`error: ${result.reason}: ${result.shas.join(', ')}`)
  else deps.err(`error: ${result.reason}`)
  return result.kind === 'accepted' || result.kind === 'duplicate' ? 0 : 1
}

/** Runs `commits <sub> <owner/repo>` (or `commits scan <owner>`); expected operator errors print `error: ...` and exit `1`. */
export async function runCommits(
  deps: CliDeps,
  rt: CliRuntime,
  args: readonly string[],
  options: Options
): Promise<number> {
  const [sub, repo = ''] = args
  if (!isCommitsSubcommand(sub)) throw new Error(`Unknown commits subcommand: ${sub}`)
  try {
    if (sub === 'scan') return await runScan(deps, rt, repo, options)
    if (sub === 'list') return runList(deps, rt, repo, options)
    return await runGenerate(deps, rt, repo, options)
  } catch (error) {
    if (!(error instanceof CommitsCliError)) throw error
    deps.err(`error: ${error.message}`)
    return 1
  }
}
