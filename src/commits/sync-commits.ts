import { type Clock, formatIsoUtc } from '@/clock'
import type { AppConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import {
  BRANCH_NAME_PATTERN,
  type GitHubClient,
  type GitHubCommitApi,
  type GitHubRepoCommitItem,
  isRepoCommitItem
} from '@/github/client-types'
import { type EffectiveRepoPolicy, type PolicyStorePort, resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import type { RepoCommitInput, RepoCommitSyncRecord } from '@/types'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

/**
 * Incremental, truncation-safe commit cache sync per `(source_repo_id, branch_name)` (Workers-portable).
 *
 * Coverage invariant of a sync row: every commit reachable from `latestSha` whose commit date is
 * `>= oldestScannedAtMs` is cached. The watermark is only ever lowered to a bound that was fully paginated.
 */

export const MIN_SCAN_DAYS = 1
export const MAX_SCAN_DAYS = 90
export const DEFAULT_SCAN_DAYS = 30
/** Shared GitHub page budget per scan (Compare counts as one page): <= 500 commits, <= 6 subrequests in total. */
export const SCAN_MAX_PAGES = 5
/** GitHub's Compare API lists at most 250 commits. */
export const COMPARE_MAX_COMMITS = 250
const MS_PER_DAY = 86_400_000
/** Phase B re-reads one second past the old watermark so boundary-second commits are never dropped. */
const GAP_OVERLAP_MS = 1000
const MAX_CAS_ATTEMPTS = 3
const REPO_SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/

/** Persisted watermark of one `(repo, branch)`. */
export type CommitSyncState = RepoCommitSyncRecord

/** Store port (the exact `BlogwriterStore` methods; tests may pass a structural fake). */
export type CommitSyncStorePort = Pick<
  BlogwriterStore,
  'getRepoCommitSync' | 'upsertSyncedCommits' | 'upsertCommitSyncCas' | 'getSettingJson'
>

export interface SyncCommitsDeps {
  readonly config: Pick<AppConfig, 'policy' | 'blog'>
  readonly client: Pick<GitHubClient, 'getRepository' | 'compareCommits'> & Pick<GitHubCommitApi, 'listRepoCommits'>
  readonly store: CommitSyncStorePort
  readonly clock: Pick<Clock, 'nowMs'>
  readonly getBlogRepoId?: () => number | undefined
}

export interface SyncCommitsInput {
  /** `owner/repo` */
  readonly repoFullName: string
  readonly days?: number
  /** Defaults to the repository's default branch. */
  readonly branch?: string
  readonly signal?: AbortSignal
}

export type SyncMode = 'initial' | 'identical' | 'compare' | 'rewrite'

export type SyncCommitsResult =
  | {
      readonly ok: true
      readonly repo: string
      readonly repoId: number
      readonly branch: string
      readonly mode: SyncMode
      readonly syncedCount: number
      readonly newCount: number
      readonly updatedCount: number
      readonly promotedWrittenCount: number
      readonly truncated: boolean
      /** `true` when a concurrent scan kept winning the watermark CAS (commits were still saved). */
      readonly watermarkConflict: boolean
      readonly sync: CommitSyncState
    }
  | { readonly ok: false; readonly reason: string }

interface Fetched {
  /** Newest -> oldest. */
  readonly commits: readonly GitHubRepoCommitItem[]
  readonly latestSha: string | null
  readonly oldest: number | null
  readonly truncated: boolean
  readonly pagesUsed: number
}

interface Target {
  readonly owner: string
  readonly repo: string
  readonly branch: string
  readonly signal: AbortSignal | undefined
}

const parseRepo = (fullName: string): { readonly owner: string; readonly repo: string } | null => {
  const parts = fullName.trim().split('/')
  const [owner, repo] = parts
  if (parts.length !== 2 || owner === undefined || repo === undefined) return null
  const safe = (segment: string) => REPO_SEGMENT.test(segment) && segment !== '.' && segment !== '..'
  return safe(owner) && safe(repo) ? { owner, repo } : null
}

/** `owner/repo` entries named by the effective policy (`owner/*` wildcards included for env). */
const namedRepos = (policy: EffectiveRepoPolicy): readonly string[] => {
  switch (policy.source) {
    case 'env':
      return policy.allowedRepos
    case 'stored':
      return policy.owners.flatMap((rule) => rule.repos.map((repo) => `${rule.owner}/${repo}`))
    case 'invalid_fail_closed':
      return []
  }
}

/** Concrete `owner/repo` policy entries (no wildcards, not denied, not the blog repo) for UI suggestions. */
export function listConfiguredConcreteRepos(
  config: Pick<AppConfig, 'policy' | 'blog'>,
  store: PolicyStorePort
): readonly string[] {
  const blog = `${config.blog.owner}/${config.blog.repo}`
  const policy = resolveEffectiveRepoPolicy(config, store)
  return namedRepos(policy).filter(
    (entry) =>
      !entry.endsWith('/*') &&
      parseRepo(entry) !== null &&
      evaluateRepositoryPolicy(policy, entry, false, blog) === null
  )
}

/** The commit nobody else in the set names as a parent (the head); falls back to the last item. */
const findHead = (oldestFirst: readonly GitHubRepoCommitItem[]): string | null => {
  const parents = new Set(oldestFirst.flatMap((commit) => commit.parentShas))
  const heads = oldestFirst.filter((commit) => !parents.has(commit.sha))
  const [only] = heads
  if (heads.length === 1 && only !== undefined) return only.sha
  const last = oldestFirst.at(-1)
  return last === undefined ? null : last.sha
}

const listWindow = async (
  deps: SyncCommitsDeps,
  target: Target,
  sinceMs: number,
  maxPages: number,
  untilMs?: number
): Promise<Fetched> => {
  const result = await deps.client.listRepoCommits(target.owner, target.repo, {
    sha: target.branch,
    since: formatIsoUtc(sinceMs),
    ...(untilMs === undefined ? {} : { until: formatIsoUtc(untilMs) }),
    maxPages,
    signal: target.signal
  })
  const [newest] = result.commits
  const last = result.commits.at(-1)
  // Truncated: only the range down to the last listed commit was paginated (never claim `sinceMs`).
  const oldest = !result.truncated ? sinceMs : last === undefined ? null : Math.max(sinceMs, last.committedAtMs)
  return {
    commits: result.commits,
    latestSha: newest === undefined ? null : newest.sha,
    oldest,
    truncated: result.truncated,
    pagesUsed: result.pagesFetched
  }
}

/** Phase A: catch up from the stored head via one Compare call, falling back to a reset listing on rewrites. */
const headPhase = async (
  deps: SyncCommitsDeps,
  target: Target,
  existing: CommitSyncState | null,
  sinceMs: number
): Promise<Fetched & { readonly mode: SyncMode }> => {
  if (existing === null || existing.latestSha === null || existing.oldestScannedAtMs === null) {
    return { ...(await listWindow(deps, target, sinceMs, SCAN_MAX_PAGES)), mode: 'initial' }
  }
  const compare = await deps.client.compareCommits(target.owner, target.repo, existing.latestSha, target.branch, {
    allowRefHead: true,
    signal: target.signal
  })
  const kept = { latestSha: existing.latestSha, oldest: existing.oldestScannedAtMs, truncated: false, pagesUsed: 1 }
  if (compare !== null && compare.status === 'identical') return { ...kept, commits: [], mode: 'identical' }
  const items = compare === null ? [] : compare.commits.filter(isRepoCommitItem)
  const exact =
    compare !== null &&
    compare.status === 'ahead' &&
    compare.totalCommits <= COMPARE_MAX_COMMITS &&
    compare.commits.length === compare.totalCommits &&
    items.length === compare.commits.length
  if (exact) {
    const head = findHead(items)
    return { ...kept, latestSha: head === null ? kept.latestSha : head, commits: items.toReversed(), mode: 'compare' }
  }
  // 404 / diverged / behind (force-push or rewrite) or > 250 new commits: reset coverage to a fresh listing.
  const listed = await listWindow(deps, target, sinceMs, SCAN_MAX_PAGES - 1)
  return { ...listed, pagesUsed: listed.pagesUsed + 1, mode: 'rewrite' }
}

/** Phase B: backfill `[sinceMs, oldest]` only when Phase A left budget and was not truncated. */
const gapPhase = async (deps: SyncCommitsDeps, target: Target, head: Fetched, sinceMs: number) => {
  const remaining = SCAN_MAX_PAGES - head.pagesUsed
  if (head.truncated || remaining <= 0 || head.oldest === null || sinceMs >= head.oldest) return null
  const gap = await listWindow(deps, target, sinceMs, remaining, head.oldest + GAP_OVERLAP_MS)
  const oldest = gap.oldest === null ? head.oldest : Math.min(head.oldest, gap.oldest)
  return { ...gap, oldest }
}

const dedupe = (commits: readonly GitHubRepoCommitItem[]): readonly RepoCommitInput[] => {
  const seen = new Set<string>()
  return commits.flatMap((commit) => {
    if (seen.has(commit.sha)) return []
    seen.add(commit.sha)
    return [
      {
        sha: commit.sha,
        parentSha: commit.parentSha,
        parentCount: commit.parentCount,
        messageHeadline: commit.messageHeadline,
        messageBody: commit.messageBody,
        authorLogin: commit.authorLogin,
        authorName: commit.authorName,
        committedAtMs: commit.committedAtMs,
        htmlUrl: commit.htmlUrl
      }
    ]
  })
}

/** Conservative merge after a lost CAS: the newer scan's head, the narrower (larger) coverage bound. */
const mergeWatermarks = (fresh: CommitSyncState, ours: CommitSyncState): CommitSyncState => ({
  ...ours,
  latestSha: fresh.lastSyncedAtMs > ours.lastSyncedAtMs ? fresh.latestSha : ours.latestSha,
  oldestScannedAtMs:
    fresh.oldestScannedAtMs === null || ours.oldestScannedAtMs === null
      ? null
      : Math.max(fresh.oldestScannedAtMs, ours.oldestScannedAtMs),
  lastSyncedAtMs: Math.max(fresh.lastSyncedAtMs, ours.lastSyncedAtMs)
})

const persistWatermark = (
  store: CommitSyncStorePort,
  expected: CommitSyncState | null,
  next: CommitSyncState,
  attempt: number
): { readonly sync: CommitSyncState; readonly conflict: boolean } => {
  const { updated } = store.upsertCommitSyncCas({
    ...next,
    previousLatestSha: expected === null ? null : expected.latestSha,
    previousLastSyncedAtMs: expected === null ? null : expected.lastSyncedAtMs
  })
  if (updated) return { sync: next, conflict: false }
  const fresh = store.getRepoCommitSync(next.sourceRepoId, next.branchName)
  if (attempt + 1 >= MAX_CAS_ATTEMPTS || fresh === null) {
    return { sync: fresh === null ? next : fresh, conflict: true }
  }
  return persistWatermark(store, fresh, mergeWatermarks(fresh, next), attempt + 1)
}

export async function syncRepoCommits(deps: SyncCommitsDeps, input: SyncCommitsInput): Promise<SyncCommitsResult> {
  const parsed = parseRepo(input.repoFullName)
  if (parsed === null) return { ok: false, reason: 'invalid_repo' }
  const days = input.days === undefined ? DEFAULT_SCAN_DAYS : input.days
  if (!Number.isInteger(days) || days < MIN_SCAN_DAYS || days > MAX_SCAN_DAYS)
    return { ok: false, reason: 'invalid_days' }
  if (input.branch !== undefined && !BRANCH_NAME_PATTERN.test(input.branch))
    return { ok: false, reason: 'invalid_branch' }

  // Live (uncached) metadata: visibility / identity must never come from a stale memo.
  const info = await deps.client.getRepository(parsed.owner, parsed.repo, 'source', { bypassCache: true })
  const blog = `${deps.config.blog.owner}/${deps.config.blog.repo}`
  const blogRepoId = deps.getBlogRepoId === undefined ? undefined : deps.getBlogRepoId()
  const policy = resolveEffectiveRepoPolicy(deps.config, deps.store)
  const reasons = [info.fullName, input.repoFullName].map((name) =>
    evaluateRepositoryPolicy(policy, name, info.private, blog, blogRepoId, info.id)
  )
  const rejection = reasons.find((reason) => reason !== null)
  if (rejection !== undefined && rejection !== null) return { ok: false, reason: rejection }

  const branch = input.branch === undefined ? info.defaultBranch : input.branch
  if (!BRANCH_NAME_PATTERN.test(branch)) return { ok: false, reason: 'invalid_branch' }
  const target: Target = { owner: parsed.owner, repo: parsed.repo, branch, signal: input.signal }
  const nowMs = deps.clock.nowMs()
  const sinceMs = nowMs - days * MS_PER_DAY
  const existing = deps.store.getRepoCommitSync(info.id, branch)

  const head = await headPhase(deps, target, existing, sinceMs)
  const gap = await gapPhase(deps, target, head, sinceMs)
  const commits = dedupe([...head.commits, ...(gap === null ? [] : gap.commits)])
  const truncated = head.truncated || gap?.truncated === true

  const base = { sourceRepoId: info.id, sourceRepoFullName: info.fullName, branchName: branch }
  const saved = deps.store.upsertSyncedCommits({ ...base, commits, nowMs })
  const next: CommitSyncState = {
    ...base,
    latestSha: head.latestSha,
    oldestScannedAtMs: gap === null ? head.oldest : gap.oldest,
    lastSyncedAtMs: nowMs
  }
  const persisted = persistWatermark(deps.store, existing, next, 0)
  return {
    ok: true,
    repo: info.fullName,
    repoId: info.id,
    branch,
    mode: head.mode,
    syncedCount: commits.length,
    newCount: saved.newCount,
    updatedCount: saved.updatedCount,
    promotedWrittenCount: saved.promotedWrittenCount,
    truncated,
    watermarkConflict: persisted.conflict,
    sync: persisted.sync
  }
}
