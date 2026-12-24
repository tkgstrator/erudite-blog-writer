import {
  DEFAULT_SCAN_DAYS,
  MAX_SCAN_DAYS,
  MIN_SCAN_DAYS,
  type SyncCommitsDeps,
  syncRepoCommits
} from '@/commits/sync-commits'
import { BlogwriterError, PolicyUnavailableError } from '@/errors'
import { GITHUB_OWNER_PATTERN, type GitHubCommitApi, type GitHubOwnerRepoItem } from '@/github/client-types'
import { allowsPrivateForOwner, resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

/**
 * Owner / organization batch scan (Workers-portable): discover the owner's most recently pushed repositories,
 * drop archived / disabled / fork / policy-rejected / idle ones, then run `syncRepoCommits` SEQUENTIALLY on the
 * newest `maxRepos` (bounded subrequests and no concurrent SQLite writers). One failing repository never aborts
 * the batch; only cancellation (`signal`) and an unavailable policy store do.
 */

export const OWNER_PATTERN = GITHUB_OWNER_PATTERN
export const DEFAULT_OWNER_MAX_REPOS = 15
export const MAX_OWNER_SCAN_REPOS = 30
/** Discovery budget: 2 pages = the 200 most recently pushed repositories. */
export const OWNER_DISCOVERY_PAGES = 2
const MS_PER_DAY = 86_400_000
/** Extra day of slack on the idle cut-off (clock / time-zone skew between `pushed_at` and commit dates). */
const IDLE_BUFFER_DAYS = 1

export interface SyncOwnerDeps extends SyncCommitsDeps {
  readonly client: SyncCommitsDeps['client'] & Pick<GitHubCommitApi, 'listOwnerRepositories'>
}

export interface SyncOwnerInput {
  readonly owner: string
  readonly days?: number
  /** Scan forks too (default `false`). */
  readonly includeForks?: boolean
  /** Repositories to scan (default `DEFAULT_OWNER_MAX_REPOS`, clamped to `1..MAX_OWNER_SCAN_REPOS`). */
  readonly maxRepos?: number
  readonly signal?: AbortSignal
}

export interface OwnerScannedRepoDto {
  readonly repo: string
  readonly repoId: number
  readonly branch: string
  readonly ok: boolean
  readonly syncedCount: number
  readonly newCount: number
  readonly updatedCount: number
  readonly promotedWrittenCount: number
  readonly truncated: boolean
  readonly error?: string
}

export interface OwnerScanResponse {
  readonly ok: true
  readonly owner: string
  readonly days: number
  readonly discoveredRepos: number
  readonly eligibleRepos: number
  readonly skippedIdleRepos: number
  readonly skippedPolicyRepos: number
  readonly skippedForkRepos: number
  /** `true` when more eligible repositories exist than were scanned (`maxRepos`). */
  readonly truncated: boolean
  readonly repos: readonly OwnerScannedRepoDto[]
}

export type OwnerScanResult = OwnerScanResponse | { readonly ok: false; readonly reason: string }

type Skip = 'idle' | 'fork' | 'policy'

const clampMaxRepos = (value: number | undefined): number =>
  value === undefined || !Number.isInteger(value)
    ? DEFAULT_OWNER_MAX_REPOS
    : Math.min(MAX_OWNER_SCAN_REPOS, Math.max(1, value))

/** Stable, message-free failure code (upstream messages may carry details and are never echoed). */
const errorCode = (error: unknown): string =>
  error instanceof BlogwriterError ? error.code.toLowerCase() : 'scan_failed'

const failed = (repo: GitHubOwnerRepoItem, error: string): OwnerScannedRepoDto => ({
  repo: repo.fullName,
  repoId: repo.id,
  branch: repo.defaultBranch,
  ok: false,
  syncedCount: 0,
  newCount: 0,
  updatedCount: 0,
  promotedWrittenCount: 0,
  truncated: false,
  error
})

/** Scans one repository; a rejection or a thrown error becomes a failed row (cancellation and policy outages are rethrown). */
const scanOne = async (
  deps: SyncOwnerDeps,
  repo: GitHubOwnerRepoItem,
  days: number,
  signal: AbortSignal | undefined
): Promise<OwnerScannedRepoDto> => {
  try {
    const result = await syncRepoCommits(deps, { repoFullName: repo.fullName, days, signal })
    if (!result.ok) return failed(repo, result.reason)
    // Field by field: never leak `sync` / `mode` / `watermarkConflict` into the batch summary.
    return {
      repo: result.repo,
      repoId: result.repoId,
      branch: result.branch,
      ok: true,
      syncedCount: result.syncedCount,
      newCount: result.newCount,
      updatedCount: result.updatedCount,
      promotedWrittenCount: result.promotedWrittenCount,
      truncated: result.truncated
    }
  } catch (error) {
    if (signal?.aborted === true || error instanceof PolicyUnavailableError) throw error
    return failed(repo, errorCode(error))
  }
}

const scanSequentially = async (
  deps: SyncOwnerDeps,
  repos: readonly GitHubOwnerRepoItem[],
  days: number,
  signal: AbortSignal | undefined,
  acc: readonly OwnerScannedRepoDto[] = []
): Promise<readonly OwnerScannedRepoDto[]> => {
  const [next, ...rest] = repos
  if (next === undefined) return acc
  signal?.throwIfAborted()
  const row = await scanOne(deps, next, days, signal)
  return scanSequentially(deps, rest, days, signal, [...acc, row])
}

/** Newest push first (never-pushed repositories last), stable for ties. */
const byPushedDesc = (a: GitHubOwnerRepoItem, b: GitHubOwnerRepoItem): number =>
  (b.pushedAtMs === null ? Number.NEGATIVE_INFINITY : b.pushedAtMs) -
    (a.pushedAtMs === null ? Number.NEGATIVE_INFINITY : a.pushedAtMs) || 0

export async function syncOwnerCommits(deps: SyncOwnerDeps, input: SyncOwnerInput): Promise<OwnerScanResult> {
  const owner = input.owner.trim()
  if (!OWNER_PATTERN.test(owner)) return { ok: false, reason: 'invalid_owner' }
  const days = input.days === undefined ? DEFAULT_SCAN_DAYS : input.days
  if (!Number.isInteger(days) || days < MIN_SCAN_DAYS || days > MAX_SCAN_DAYS)
    return { ok: false, reason: 'invalid_days' }
  const signal = input.signal
  const includeForks = input.includeForks === true
  const maxRepos = clampMaxRepos(input.maxRepos)

  const before = resolveEffectiveRepoPolicy(deps.config, deps.store)
  if (before.source === 'invalid_fail_closed') return { ok: false, reason: 'policy_invalid' }
  const includePrivate = allowsPrivateForOwner(before, owner)
  const discovered = await deps.client.listOwnerRepositories(owner, {
    maxPages: OWNER_DISCOVERY_PAGES,
    includePrivate,
    // The env policy keeps its original listing; only an explicit per-owner opt-in reads the App installation.
    preferInstallation: includePrivate && before.source === 'stored',
    signal
  })
  // The policy may have changed while GitHub answered; `syncRepoCommits` resolves it again per repository.
  const policy = resolveEffectiveRepoPolicy(deps.config, deps.store)
  const cutoffMs = deps.clock.nowMs() - (days + IDLE_BUFFER_DAYS) * MS_PER_DAY
  const blog = `${deps.config.blog.owner}/${deps.config.blog.repo}`
  const blogRepoId = deps.getBlogRepoId === undefined ? undefined : deps.getBlogRepoId()

  const classify = (repo: GitHubOwnerRepoItem): Skip | null => {
    if (repo.archived || repo.disabled) return 'idle'
    if (!includeForks && repo.fork) return 'fork'
    const reason = evaluateRepositoryPolicy(policy, repo.fullName, repo.private, blog, blogRepoId, repo.id)
    if (reason !== null) return 'policy'
    return repo.pushedAtMs !== null && repo.pushedAtMs < cutoffMs ? 'idle' : null
  }
  const verdicts = discovered.map((repo) => ({ repo, skip: classify(repo) }))
  const count = (skip: Skip) => verdicts.filter((verdict) => verdict.skip === skip).length
  const eligible = verdicts.flatMap((verdict) => (verdict.skip === null ? [verdict.repo] : [])).toSorted(byPushedDesc)
  const selected = eligible.slice(0, maxRepos)

  const repos = await scanSequentially(deps, selected, days, signal)
  return {
    ok: true,
    owner,
    days,
    discoveredRepos: discovered.length,
    eligibleRepos: eligible.length,
    skippedIdleRepos: count('idle'),
    skippedPolicyRepos: count('policy'),
    skippedForkRepos: count('fork'),
    truncated: eligible.length > selected.length,
    repos
  }
}
