import {
  buildBranchName,
  buildCandidatePostPath,
  CANONICAL_POST_PATH_REGEX,
  computeOpHash12
} from '@/article/assembler'
import type { Clock } from '@/clock'
import type { BlogwriterStore } from '@/db/store'
import { InvariantViolationError, NonRetryableError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import { BranchAlreadyExistsError } from '@/github/github-errors'
import { type BlogRepoContext, isTrustedManagedPr } from '@/github/reconcile-discovery'
import { findCommitMarkerOnBranch } from '@/github/reconcile-marker'
import type { DraftLifecycleRecord, JobRecord } from '@/types'

/** Attempts 0..99 cover `<slug>.md`, `-2.md` .. `-99.md` and the `-<6hex>.md` fallback. */
export const MAX_PATH_ATTEMPTS = 100
export const MAX_BRANCH_SALT = 3
/** 30 pages x 100 = GitHub's 3000-file listing cap; anything beyond is incomplete and fails closed. */
const OPEN_PR_FILE_PAGES = 30

export type ReservationStore = Pick<BlogwriterStore, 'reserveLifecycle' | 'updateLifecycleBranch' | 'getLifecycleById'>

export interface ReservationContext {
  readonly client: GitHubClient
  readonly store: ReservationStore
  readonly clock: Clock
  readonly blog: BlogRepoContext & { readonly timeZone: string }
  readonly job: JobRecord
  readonly claimToken: string
}

export const sourceRepoName = (fullName: string): string => {
  const slash = fullName.indexOf('/')
  return slash === -1 ? fullName : fullName.slice(slash + 1)
}

/** Canonical paths already used in `blog/YYYY/MM` on the base commit or by open managed PRs. */
export async function collectTakenPaths(
  ctx: Pick<ReservationContext, 'client' | 'blog'>,
  dirPath: string,
  baseOid: string
): Promise<ReadonlySet<string>> {
  const { client, blog } = ctx
  const onBase = await client.listDirectoryFiles(blog.owner, blog.repo, dirPath, baseOid)
  const open = await client.listPullRequests(blog.owner, blog.repo, { state: 'open', base: blog.baseBranch })
  const managed = open.filter((pr) => isTrustedManagedPr(pr, blog))
  const prFiles = await Promise.all(
    managed.map(async (pr) => {
      const { files, truncated } = await client.listPullRequestFiles(
        blog.owner,
        blog.repo,
        pr.number,
        'blog',
        OPEN_PR_FILE_PAGES
      )
      // A partial listing could hide a reserved path: fail closed instead of risking a path collision.
      if (truncated) {
        throw new NonRetryableError('INCOMPLETE_PR_FILE_LIST', `File list of managed PR #${pr.number} is truncated`)
      }
      return files.filter((file) => file.status !== 'removed').map((file) => file.filename)
    })
  )
  const prefix = `${dirPath}/`
  const all = [...onBase.map((entry) => entry.path), ...prFiles.flat()]
  return new Set(all.filter((path) => path.startsWith(prefix) && CANONICAL_POST_PATH_REGEX.test(path)))
}

/**
 * Deterministic path + branch reservation: one directory listing at `baseOid`, open PR paths, then fenced
 * `store.reserveLifecycle` advancing the `-N` suffix on `file_path` conflicts and the branch salt on
 * `branch_name` conflicts.
 */
export async function reserveDraftLifecycle(ctx: ReservationContext, baseOid: string): Promise<DraftLifecycleRecord> {
  const { job } = ctx
  const date = ctx.clock.formatDate(job.mergedAtMs, ctx.blog.timeZone)
  const dirPath = `blog/${date.year}/${date.month}`
  const taken = await collectTakenPaths(ctx, dirPath, baseOid)
  const repoName = sourceRepoName(job.sourceRepoFullName)
  const fallbackHex = computeOpHash12(job.sourceRepoId, job.prNumber, job.mergeCommitSha).slice(0, 6)

  const attemptReserve = (attempt: number, salt: number): DraftLifecycleRecord => {
    if (attempt >= MAX_PATH_ATTEMPTS) {
      throw new NonRetryableError('PATH_RESERVATION_EXHAUSTED', `No free draft path in ${dirPath}`)
    }
    const filePath = buildCandidatePostPath(repoName, date.year, date.month, attempt, fallbackHex)
    if (taken.has(filePath)) return attemptReserve(attempt + 1, salt)
    const branchName = buildBranchName(
      repoName,
      date.compactDate,
      job.sourceRepoId,
      job.prNumber,
      job.mergeCommitSha,
      salt
    )
    const result = ctx.store.reserveLifecycle(job.id, ctx.claimToken, ctx.clock.nowMs(), {
      sourceRepoId: job.sourceRepoId,
      sourceRepoFullName: job.sourceRepoFullName,
      baseOid,
      branchName,
      filePath
    })
    if (result.ok) return result.lifecycle
    if (result.conflict === 'file_path') return attemptReserve(attempt + 1, salt)
    if (result.conflict === 'branch_name' && salt < MAX_BRANCH_SALT) return attemptReserve(attempt, salt + 1)
    throw new InvariantViolationError(`Lifecycle reservation conflict: ${result.conflict}`)
  }
  return attemptReserve(0, 0)
}

export interface EnsuredBranch {
  readonly lifecycle: DraftLifecycleRecord
  readonly headOid: string
}

/** A pre-existing branch is ours if it still points at the lifecycle base or carries this job's marker. */
const isOurBranch = async (
  ctx: ReservationContext,
  lifecycle: DraftLifecycleRecord,
  head: string
): Promise<boolean> => {
  if (head.toLowerCase() === lifecycle.baseOid.toLowerCase()) return true
  const opHash12 = computeOpHash12(ctx.job.sourceRepoId, ctx.job.prNumber, ctx.job.mergeCommitSha)
  try {
    const marker = await findCommitMarkerOnBranch(
      ctx.client,
      ctx.blog.owner,
      ctx.blog.repo,
      lifecycle.baseOid,
      head,
      opHash12
    )
    return marker !== null
  } catch (error) {
    if (error instanceof NonRetryableError) return false
    throw error
  }
}

/**
 * Creates the lifecycle branch at `baseOid`. On 422 "Reference already exists": reuse it when it is ours
 * (crash recovery), otherwise bump the salt, persist the new branch name (fenced) and retry (max 3).
 */
export async function ensureLifecycleBranch(
  ctx: ReservationContext,
  lifecycle: DraftLifecycleRecord
): Promise<EnsuredBranch> {
  const { client, blog, job } = ctx
  const repoName = sourceRepoName(job.sourceRepoFullName)
  const compactDate = ctx.clock.formatDate(job.mergedAtMs, blog.timeZone).compactDate

  const tryCreate = async (current: DraftLifecycleRecord, salt: number): Promise<EnsuredBranch> => {
    try {
      // In the pipeline `client` is fence-wrapped: `beforeExternalWrite` runs right before this mutation.
      await client.createBranch(blog.owner, blog.repo, current.branchName, current.baseOid)
      return { lifecycle: current, headOid: current.baseOid }
    } catch (error) {
      if (!(error instanceof BranchAlreadyExistsError)) throw error
    }
    const head = await client.getBranchHeadOid(blog.owner, blog.repo, current.branchName)
    if (head !== null && (await isOurBranch(ctx, current, head))) return { lifecycle: current, headOid: head }
    const nextSalt = salt + 1
    if (nextSalt > MAX_BRANCH_SALT) {
      throw new NonRetryableError('BRANCH_NAME_EXHAUSTED', `Branch collisions persist for ${current.branchName}`)
    }
    const branchName = buildBranchName(
      repoName,
      compactDate,
      job.sourceRepoId,
      job.prNumber,
      job.mergeCommitSha,
      nextSalt
    )
    if (branchName === current.branchName) return tryCreate(current, nextSalt)
    ctx.store.updateLifecycleBranch(job.id, ctx.claimToken, ctx.clock.nowMs(), current.id, branchName)
    const refreshed = ctx.store.getLifecycleById(current.id)
    if (refreshed === null) throw new InvariantViolationError(`Lifecycle ${current.id} disappeared`)
    return tryCreate(refreshed, nextSalt)
  }
  const salts = Array.from({ length: MAX_BRANCH_SALT + 1 }, (_, index) => index)
  const initialSalt = salts.find(
    (salt) =>
      buildBranchName(repoName, compactDate, job.sourceRepoId, job.prNumber, job.mergeCommitSha, salt) ===
      lifecycle.branchName
  )
  return tryCreate(lifecycle, initialSalt === undefined ? 0 : initialSalt)
}
