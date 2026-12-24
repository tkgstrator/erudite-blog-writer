import { formatIsoUtc } from '@/clock'
import { MAX_DIGEST_COMMITS } from '@/db/commit-digest-store'
import { InvariantViolationError } from '@/errors'
import type { GitHubCommitApi, GitHubCommitDetail } from '@/github/client-types'
import {
  buildPrPromptContext,
  DEFAULT_DIFF_BUDGETS,
  type DiffBudgets,
  isNoisyPath,
  TRUNCATION_MARKER
} from '@/github/diff-budget'
import { isSensitivePath, redactSecrets } from '@/security/redact'
import type { GitHubCommit, GitHubFileStatus, GitHubPrDetails, GitHubPrFile, PrPromptContext } from '@/types'

/**
 * Builds the redacted, budgeted LLM context of a `commit_digest` job (Workers-portable). Always per-commit: a
 * `base..head` Compare net diff would hide intermediate renames (`.env` -> `settings.txt` shows up as a plain
 * `added` file), so every commit's detail is fetched and the sticky rename taint runs across the whole digest.
 */

export const COMMIT_DETAIL_CONCURRENCY = 4
export const MAX_DIGEST_NOTE_CHARS = 1000
const SHA_REGEX = /^[0-9a-f]{40}$/
const MAX_PATCH_HEADLINE_CHARS = 100

/** Cached commit metadata (structurally satisfied by `RepoCommitRecord`). */
export interface DigestCommitInput {
  readonly sha: string
  readonly parentSha: string | null
  readonly messageHeadline: string
  readonly messageBody: string | null
  readonly authorLogin: string | null
  readonly authorName: string
  readonly committedAtMs: number
  readonly htmlUrl: string
}

/** The job fields the digest needs (structurally satisfied by `JobRecord`). */
export interface DigestJobInput {
  readonly sourceRepoId: number
  /** `owner/repo` */
  readonly sourceRepoFullName: string
  readonly prTitle: string
  readonly prUrl: string
  readonly baseBranch: string
  readonly mergedAtMs: number
  readonly digestNote: string | null
}

export interface DigestContextDeps {
  readonly client: Pick<GitHubCommitApi, 'getCommitDetail'>
  readonly budgets?: DiffBudgets
  readonly signal?: AbortSignal
}

export interface CommitDigestContext {
  readonly context: PrPromptContext
  /** Redacted, trimmed operator focus note (`null` when absent/blank); untrusted — wrap before prompting. */
  readonly digestNote: string | null
  /** Topologically ordered SHAs (oldest -> newest). */
  readonly orderedShas: readonly string[]
  readonly truncated: boolean
}

type Commit = DigestCommitInput & { readonly sha: string; readonly parentSha: string | null }

const normalize = (commits: readonly DigestCommitInput[]): readonly Commit[] => {
  if (commits.length < 1 || commits.length > MAX_DIGEST_COMMITS) {
    throw new InvariantViolationError(`commit_digest needs 1..${MAX_DIGEST_COMMITS} commits, got ${commits.length}`)
  }
  const seen = new Set<string>()
  return commits.flatMap((commit) => {
    const sha = commit.sha.toLowerCase()
    if (!SHA_REGEX.test(sha)) throw new InvariantViolationError(`Invalid commit SHA ${JSON.stringify(commit.sha)}`)
    if (seen.has(sha)) return []
    seen.add(sha)
    return [{ ...commit, sha, parentSha: commit.parentSha === null ? null : commit.parentSha.toLowerCase() }]
  })
}

const byDateThenSha = (a: Commit, b: Commit): number =>
  a.committedAtMs - b.committedAtMs || (a.sha < b.sha ? -1 : a.sha > b.sha ? 1 : 0)

/** Kahn's algorithm over first-parent links (commit date ASC, then SHA, breaks ties) — exact under clock skew. */
export function topoSortCommits<T extends Commit>(commits: readonly T[]): readonly T[] {
  const step = (remaining: readonly T[], acc: readonly T[]): readonly T[] => {
    if (remaining.length === 0) return acc
    const pending = new Set(remaining.map((commit) => commit.sha))
    const ready = remaining.filter((commit) => commit.parentSha === null || !pending.has(commit.parentSha))
    const [next] = (ready.length > 0 ? ready : remaining).toSorted(byDateThenSha)
    if (next === undefined) return acc
    return step(
      remaining.filter((commit) => commit !== next),
      [...acc, next]
    )
  }
  return step(commits, [])
}

const fetchDetails = async (
  deps: DigestContextDeps,
  owner: string,
  repo: string,
  shas: readonly string[]
): Promise<readonly GitHubCommitDetail[]> => {
  if (shas.length === 0) return []
  deps.signal?.throwIfAborted()
  const chunk = shas.slice(0, COMMIT_DETAIL_CONCURRENCY)
  const fetched = await Promise.all(chunk.map((sha) => deps.client.getCommitDetail(owner, repo, sha, deps.signal)))
  return [...fetched, ...(await fetchDetails(deps, owner, repo, shas.slice(COMMIT_DETAIL_CONCURRENCY)))]
}

interface Aggregate {
  status: GitHubFileStatus
  originalPath: string | undefined
  additions: number
  deletions: number
  changes: number
  /** Sticky: once a path touched a sensitive name, every later rename of it stays omitted. */
  tainted: boolean
  sensitiveOrigin: string | undefined
  patch: string
}

interface Budget {
  used: number
  truncated: boolean
}

const mergeStatus = (previous: GitHubFileStatus | undefined, next: GitHubFileStatus): GitHubFileStatus => {
  if (previous === 'added' && next !== 'removed') return 'added'
  return previous === 'renamed' && next === 'modified' ? 'renamed' : next
}

const patchChunk = (detail: GitHubCommitDetail, patch: string): string => {
  const headline = redactSecrets(detail.messageHeadline).replace(/\s+/g, ' ').slice(0, MAX_PATCH_HEADLINE_CHARS)
  return `# commit ${detail.sha.slice(0, 7)}: ${headline}\n${redactSecrets(patch)}`
}

/** Appends a redacted chunk within the per-file and aggregate caps (cut chunks end with the truncation marker). */
const appendPatch = (agg: Aggregate, chunk: string, budgets: DiffBudgets, budget: Budget): void => {
  const separator = agg.patch === '' ? '' : '\n\n'
  const room = Math.min(budgets.maxFileDiffChars - agg.patch.length, budgets.maxTotalDiffChars * 2 - budget.used)
  const needed = separator.length + chunk.length
  if (needed <= room) {
    agg.patch = `${agg.patch}${separator}${chunk}`
    budget.used += needed
    return
  }
  budget.truncated = true
  const keep = room - separator.length - TRUNCATION_MARKER.length
  if (keep <= 0) return
  agg.patch = `${agg.patch}${separator}${chunk.slice(0, keep)}${TRUNCATION_MARKER}`
  budget.used += room
}

const applyFile = (
  paths: Map<string, Aggregate>,
  detail: GitHubCommitDetail,
  file: GitHubPrFile,
  budgets: DiffBudgets,
  budget: Budget
): void => {
  const source = file.previousFilename
  const prior = paths.get(source === undefined ? file.filename : source)
  // A rename/copy onto an already-tracked tainted path stays tainted too (fail closed).
  const overwritten = source === undefined ? undefined : paths.get(file.filename)
  if (source !== undefined && file.status === 'renamed') paths.delete(source)
  const selfSensitive = isSensitivePath(file.filename) || (source !== undefined && isSensitivePath(source))
  const tainted = selfSensitive || prior?.tainted === true || overwritten?.tainted === true
  const inherited = [prior, overwritten].find((entry) => entry !== undefined && entry.sensitiveOrigin !== undefined)
  const sensitiveOrigin =
    inherited !== undefined
      ? inherited.sensitiveOrigin
      : source !== undefined && isSensitivePath(source)
        ? source
        : selfSensitive
          ? file.filename
          : undefined
  if (prior !== undefined && prior.status === 'added' && file.status === 'removed' && !tainted) {
    paths.delete(file.filename)
    return
  }
  const agg: Aggregate = {
    status: mergeStatus(prior === undefined ? undefined : prior.status, file.status),
    originalPath: prior !== undefined ? prior.originalPath : source,
    additions: (prior === undefined ? 0 : prior.additions) + file.additions,
    deletions: (prior === undefined ? 0 : prior.deletions) + file.deletions,
    changes: (prior === undefined ? 0 : prior.changes) + file.changes,
    tainted,
    sensitiveOrigin,
    // Copies keep the source entry; renames move it. Tainted paths never carry any patch text.
    patch: tainted || prior === undefined || file.status === 'copied' ? '' : prior.patch
  }
  // Noisy paths (lockfiles, generated output) are dropped later anyway: never let them spend the budget.
  if (!tainted && !isNoisyPath(file.filename) && file.patch !== undefined && file.patch.length > 0) {
    appendPatch(agg, patchChunk(detail, file.patch), budgets, budget)
  }
  paths.set(file.filename, agg)
}

const toPrFile = (filename: string, agg: Aggregate): GitHubPrFile => {
  // Tainted entries point `previousFilename` at the sensitive origin so `buildPrPromptContext` omits them.
  const previous = agg.tainted ? agg.sensitiveOrigin : agg.originalPath
  return {
    filename,
    status: agg.status,
    additions: agg.additions,
    deletions: agg.deletions,
    changes: agg.changes,
    ...(agg.tainted || agg.patch === '' ? {} : { patch: agg.patch }),
    ...(previous === undefined || previous === filename ? {} : { previousFilename: previous })
  }
}

interface Diff {
  readonly files: readonly GitHubPrFile[]
  readonly truncated: boolean
}

/** Chunked `GET /commits/{sha}` (topological order) with taint-tracked, budgeted aggregation. */
const perCommitDiff = async (
  deps: DigestContextDeps,
  owner: string,
  repo: string,
  ordered: readonly Commit[],
  budgets: DiffBudgets
): Promise<Diff> => {
  const details = await fetchDetails(
    deps,
    owner,
    repo,
    ordered.map((commit) => commit.sha)
  )
  const selected = new Set(ordered.map((commit) => commit.sha))
  const paths = new Map<string, Aggregate>()
  const budget: Budget = { used: 0, truncated: false }
  details.forEach((detail) => {
    // A merge whose side parents are already selected would re-apply their changes: keep only its message.
    const redundantMerge = detail.parentCount > 1 && detail.parentShas.slice(1).some((sha) => selected.has(sha))
    if (redundantMerge) return
    detail.files.forEach((file) => {
      applyFile(paths, detail, file, budgets, budget)
    })
  })
  const files = [...paths.entries()].map(([filename, agg]) => toPrFile(filename, agg))
  const truncated = budget.truncated || details.some((detail) => detail.filesTruncated)
  return { files, truncated }
}

/** Redacts and bounds the untrusted operator focus note (`null` when blank). */
export function sanitizeDigestNote(note: string | null | undefined): string | null {
  if (note === undefined || note === null) return null
  const clean = redactSecrets(note.replace(/\r\n?/g, '\n').trim()).slice(0, MAX_DIGEST_NOTE_CHARS).trim()
  return clean === '' ? null : clean
}

const splitRepo = (fullName: string): { readonly owner: string; readonly repo: string } => {
  const [owner, repo, ...rest] = fullName.split('/')
  if (owner === undefined || repo === undefined || owner === '' || repo === '' || rest.length > 0) {
    throw new InvariantViolationError(`Invalid source repository ${JSON.stringify(fullName)}`)
  }
  return { owner, repo }
}

const toCommit = (commit: Commit): GitHubCommit => ({
  sha: commit.sha,
  message: commit.messageBody === null ? commit.messageHeadline : `${commit.messageHeadline}\n\n${commit.messageBody}`,
  authorName: commit.authorName,
  authorLogin: commit.authorLogin
})

export async function buildCommitDigestContext(
  deps: DigestContextDeps,
  job: DigestJobInput,
  commits: readonly DigestCommitInput[]
): Promise<CommitDigestContext> {
  const budgets = deps.budgets === undefined ? DEFAULT_DIFF_BUDGETS : deps.budgets
  const { owner, repo } = splitRepo(job.sourceRepoFullName)
  const ordered = topoSortCommits(normalize(commits))
  const oldest = ordered[0]
  const newest = ordered.at(-1)
  if (oldest === undefined || newest === undefined) throw new InvariantViolationError('commit_digest has no commits')
  const diff = await perCommitDiff(deps, owner, repo, ordered, budgets)
  const sum = (pick: (file: GitHubPrFile) => number) => diff.files.reduce((total, file) => total + pick(file), 0)
  const sourceRepo = { id: job.sourceRepoId, fullName: job.sourceRepoFullName }
  const pr: GitHubPrDetails = {
    number: 0,
    title: job.prTitle,
    body: null,
    htmlUrl: job.prUrl,
    state: 'closed',
    draft: false,
    mergedAt: formatIsoUtc(job.mergedAtMs),
    user: newest.authorLogin === null ? null : { id: 0, login: newest.authorLogin, type: 'User' },
    head: { ref: job.baseBranch, sha: newest.sha, repo: sourceRepo },
    headRepoId: job.sourceRepoId,
    base: { ref: job.baseBranch, sha: oldest.parentSha === null ? oldest.sha : oldest.parentSha, repo: sourceRepo },
    merged: true,
    mergeCommitSha: null,
    labels: [],
    commits: ordered.length,
    additions: sum((file) => file.additions),
    deletions: sum((file) => file.deletions),
    changedFiles: diff.files.length
  }
  const built = buildPrPromptContext(
    { sourceRepoFullName: job.sourceRepoFullName, pr, commits: ordered.map(toCommit), files: diff.files },
    budgets
  )
  const truncated = built.stats.truncated || diff.truncated
  return {
    context: { ...built, stats: { ...built.stats, truncated } },
    digestNote: sanitizeDigestNote(job.digestNote),
    orderedShas: ordered.map((commit) => commit.sha),
    truncated
  }
}
