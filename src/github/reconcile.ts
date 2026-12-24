import { MANAGED_BRANCH_REGEX } from '@/article/assembler'
import type { Clock } from '@/clock'
import type { BlogwriterStore } from '@/db/store'
import { InvariantViolationError, NonRetryableError, RetryableError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import { type BlogRepoContext, discoverActiveDraftPr, findSingleCanonicalPrFile } from '@/github/reconcile-discovery'
import { findCommitMarkerOnBranch, findMarkerInPullRequestCommits } from '@/github/reconcile-marker'
import { isOid } from '@/github/write-guard'
import type { Logger } from '@/logger'
import { type DraftLifecycleRecord, type JobRecord, LIFECYCLE_STATES, type LifecycleState } from '@/types'

export {
  type BlogRepoContext,
  type DiscoveredDraftPr,
  discoverActiveDraftPr,
  findPrForManagedBranch,
  findSingleCanonicalPrFile,
  isTrustedManagedPr
} from '@/github/reconcile-discovery'

/** Blog repository facts validated at job start; `baseOid` is the live head of the base branch. */
export interface BlogRepoState extends BlogRepoContext {
  readonly defaultBranch: string
  readonly baseOid: string
}

export interface ReconcileContext {
  readonly client: GitHubClient
  readonly store: BlogwriterStore
  readonly clock: Clock
  readonly logger: Logger
  readonly blog: BlogRepoState
  /** Authenticated GitHub actor login; Tier-2 discovery is disabled when unresolved. */
  readonly botLogin: string | null
  readonly freezeWhenReadyForReview: boolean
  readonly maxDraftFileBytes: number
  readonly job: JobRecord
  readonly claimToken: string
  readonly opHash12: string
}

export type ReconcileResult =
  | {
      readonly kind: 'already_incorporated'
      readonly prNumber: number
      readonly commitOid: string
      readonly lifecycle: DraftLifecycleRecord
    }
  | {
      readonly kind: 'update_existing'
      readonly lifecycle: DraftLifecycleRecord
      readonly prNumber: number
      readonly headOid: string
      readonly filePath: string
    }
  | { readonly kind: 'resume_reserving'; readonly lifecycle: DraftLifecycleRecord }
  | { readonly kind: 'create_new' }

/** Resolves the blog repository id/default branch and pins the base branch head (missing base = config error). */
export async function validateBlogRepo(
  client: GitHubClient,
  blog: { readonly owner: string; readonly repo: string; readonly baseBranch: string }
): Promise<BlogRepoState> {
  if (MANAGED_BRANCH_REGEX.test(blog.baseBranch)) {
    throw new InvariantViolationError(`Blog base branch "${blog.baseBranch}" must not look like a managed branch`)
  }
  const info = await client.getRepository(blog.owner, blog.repo, 'blog')
  const baseOid = await client.getBranchHeadOid(blog.owner, blog.repo, blog.baseBranch)
  if (baseOid === null) {
    throw new NonRetryableError('BLOG_BASE_BRANCH_NOT_FOUND', `Blog base branch "${blog.baseBranch}" does not exist`)
  }
  if (!isOid(baseOid)) throw new InvariantViolationError(`Blog base branch head is not an OID: ${baseOid}`)
  return {
    owner: blog.owner,
    repo: blog.repo,
    baseBranch: blog.baseBranch,
    blogRepoId: info.id,
    defaultBranch: info.defaultBranch,
    baseOid
  }
}

/** Commit-marker scan of `baseOid...headOid` (Compare API + paginated fallback stopping at `baseOid`). */
export function findOpHashInBranch(
  client: GitHubClient,
  blogOwner: string,
  blogRepo: string,
  baseOid: string,
  headOid: string,
  opHash12: string
): Promise<string | null> {
  return findCommitMarkerOnBranch(client, blogOwner, blogRepo, baseOid, headOid, opHash12)
}

/**
 * Fenced lifecycle state-machine step: the job's claim (and the lifecycle's repo ownership) is verified in the same
 * IMMEDIATE transaction (`LeaseLostError` when lost). A lost state race is retryable.
 */
export function transitionLifecycle(
  ctx: Pick<ReconcileContext, 'store' | 'clock' | 'logger' | 'job' | 'claimToken'>,
  lifecycle: DraftLifecycleRecord,
  from: readonly LifecycleState[],
  to: LifecycleState
): void {
  const claim = { jobId: ctx.job.id, claimToken: ctx.claimToken }
  if (!ctx.store.transitionLifecycleState(lifecycle.id, from, to, ctx.clock.nowMs(), claim)) {
    throw new RetryableError('LIFECYCLE_RACE', `Lifecycle ${lifecycle.id} changed concurrently (wanted -> ${to})`)
  }
  ctx.logger.info('lifecycle transitioned', { lifecycleId: lifecycle.id, from: lifecycle.lifecycleState, to })
}

async function adoptDiscovered(ctx: ReconcileContext): Promise<DraftLifecycleRecord | null> {
  if (ctx.botLogin === null) return null
  const found = await discoverActiveDraftPr({
    client: ctx.client,
    blog: ctx.blog,
    botLogin: ctx.botLogin,
    sourceRepoId: ctx.job.sourceRepoId,
    maxDraftFileBytes: ctx.maxDraftFileBytes,
    knownBranches: new Set(ctx.store.listLifecycles(LIFECYCLE_STATES).map((lifecycle) => lifecycle.branchName))
  })
  if (found === null) return null
  const frozen = ctx.freezeWhenReadyForReview && !found.pr.draft
  const lifecycle = ctx.store.adoptDiscoveredLifecycle(ctx.job.id, ctx.claimToken, ctx.clock.nowMs(), {
    sourceRepoId: ctx.job.sourceRepoId,
    sourceRepoFullName: ctx.job.sourceRepoFullName,
    baseOid: found.baseOid,
    branchName: found.pr.head.ref,
    filePath: found.filePath,
    prNumber: found.pr.number,
    statusCommentId: found.statusCommentId,
    lastCommitOid: found.pr.head.sha,
    mergedPrs: found.mergedPrs,
    lifecycleState: frozen ? 'frozen' : 'active'
  })
  ctx.logger.warn('adopted draft PR discovered on GitHub', { prNumber: found.pr.number, frozen })
  return lifecycle
}

/** Follows a human rename of the draft file inside the open PR (fenced `file_path` update). */
async function resolveDraftPath(
  ctx: ReconcileContext,
  lifecycle: DraftLifecycleRecord,
  prNumber: number,
  headOid: string
): Promise<string> {
  const { client, blog } = ctx
  const read = (path: string) => client.getFileContentAtOid(blog.owner, blog.repo, path, headOid, ctx.maxDraftFileBytes)
  if ((await read(lifecycle.filePath)) !== null) return lifecycle.filePath
  const renamed = await findSingleCanonicalPrFile(client, blog, prNumber)
  if (renamed === null || (await read(renamed)) === null) {
    throw new NonRetryableError('AMBIGUOUS_DRAFT_FILE', `Cannot locate a unique draft file in PR #${prNumber}`)
  }
  ctx.store.updateLifecycleProgress(ctx.job.id, ctx.claimToken, ctx.clock.nowMs(), lifecycle.id, { filePath: renamed })
  ctx.logger.info('draft file was renamed by a human; following it', { from: lifecycle.filePath, to: renamed })
  return renamed
}

/**
 * The open PR was marked ready for review: check this job's marker FIRST (a crash after our commit must not cause a
 * duplicate draft), then freeze the lifecycle (fenced). A landed marker completes the job against the frozen PR.
 */
async function freezeReadyPr(
  ctx: ReconcileContext,
  lifecycle: DraftLifecycleRecord,
  prNumber: number
): Promise<ReconcileResult> {
  const { client, blog } = ctx
  const headOid = await client.getBranchHeadOid(blog.owner, blog.repo, lifecycle.branchName)
  const landed =
    headOid === null
      ? await findMarkerInPullRequestCommits(client, blog.owner, blog.repo, prNumber, ctx.opHash12)
      : await findOpHashInBranch(client, blog.owner, blog.repo, lifecycle.baseOid, headOid, ctx.opHash12)
  transitionLifecycle(ctx, lifecycle, ['active'], 'frozen')
  if (landed !== null) return { kind: 'already_incorporated', prNumber, commitOid: landed, lifecycle }
  return { kind: 'create_new' }
}

async function reconcileActive(ctx: ReconcileContext, lifecycle: DraftLifecycleRecord): Promise<ReconcileResult> {
  const { client, blog } = ctx
  if (lifecycle.prNumber === null) throw new InvariantViolationError(`Active lifecycle ${lifecycle.id} has no PR`)
  if (ctx.job.lifecycleId !== lifecycle.id) {
    ctx.store.attachLifecycleToJob(ctx.job.id, ctx.claimToken, ctx.clock.nowMs(), lifecycle.id)
  }
  const pr = await client.getPullRequest(blog.owner, blog.repo, lifecycle.prNumber, 'blog')
  if (pr.state === 'closed') {
    // A human may have merged right after our commit landed (crash before DB completion): finish idempotently.
    const landed = pr.merged
      ? await findMarkerInPullRequestCommits(client, blog.owner, blog.repo, pr.number, ctx.opHash12)
      : null
    transitionLifecycle(ctx, lifecycle, ['active'], pr.merged ? 'completed' : 'abandoned')
    if (landed !== null) return { kind: 'already_incorporated', prNumber: pr.number, commitOid: landed, lifecycle }
    return { kind: 'create_new' }
  }
  if (ctx.freezeWhenReadyForReview && !pr.draft) return freezeReadyPr(ctx, lifecycle, pr.number)
  const headOid = await client.getBranchHeadOid(blog.owner, blog.repo, lifecycle.branchName)
  if (headOid === null) {
    throw new NonRetryableError('BRANCH_DELETED_MID_FLIGHT', `Draft branch ${lifecycle.branchName} was deleted`)
  }
  const filePath = await resolveDraftPath(ctx, lifecycle, pr.number, headOid)
  const refreshed = filePath === lifecycle.filePath ? lifecycle : { ...lifecycle, filePath }
  return { kind: 'update_existing', lifecycle: refreshed, prNumber: pr.number, headOid, filePath }
}

/**
 * Tier 1: the SQLite `reserving`/`active` lifecycle verified against live GitHub state.
 * Tier 2: hardened discovery of an open bot-managed draft PR, only when SQLite has no open lifecycle AND the job
 * never attached one.
 */
export async function reconcileLifecycle(ctx: ReconcileContext): Promise<ReconcileResult> {
  const stored = ctx.store.getActiveLifecycle(ctx.job.sourceRepoId)
  if (stored !== null) {
    return stored.lifecycleState === 'reserving'
      ? { kind: 'resume_reserving', lifecycle: stored }
      : reconcileActive(ctx, stored)
  }
  if (ctx.job.lifecycleId !== null) return { kind: 'create_new' }
  const adopted = await adoptDiscovered(ctx)
  if (adopted === null || adopted.lifecycleState !== 'active') return { kind: 'create_new' }
  return reconcileActive(ctx, adopted)
}
