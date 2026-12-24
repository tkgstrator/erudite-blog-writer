import { CANONICAL_POST_PATH_REGEX, MANAGED_BRANCH_REGEX } from '@/article/assembler'
import { findBotStatusComment } from '@/github/bot-comment'
import type { GitHubClient } from '@/github/client-types'
import type { GitHubPullRequestSummary, MergedPrRef } from '@/types'

const PR_FILE_MAX_PAGES = 30
/** Max open managed PRs inspected by Tier-2 discovery (each costs several subrequests; Workers budget). */
export const MAX_DISCOVERY_CANDIDATES = 20

/** Live, validated facts about the blog repository pinned at the start of a job. */
export interface BlogRepoContext {
  readonly owner: string
  readonly repo: string
  readonly blogRepoId: number
  readonly baseBranch: string
}

/**
 * Structural anti-spoofing checks: a same-repository (never fork) managed branch targeting the blog base branch,
 * optionally authored by `botLogin`.
 */
export function isTrustedManagedPr(
  pr: GitHubPullRequestSummary,
  blog: BlogRepoContext,
  botLogin: string | null = null
): boolean {
  return (
    pr.head.repo !== null &&
    pr.head.repo.id === blog.blogRepoId &&
    pr.base.repo.id === blog.blogRepoId &&
    pr.base.ref === blog.baseBranch &&
    MANAGED_BRANCH_REGEX.test(pr.head.ref) &&
    (botLogin === null || (pr.user !== null && pr.user.login.toLowerCase() === botLogin.toLowerCase()))
  )
}

/** Newest PR (open preferred) whose head is exactly `branchName` inside the blog repository itself. */
export async function findPrForManagedBranch(
  client: GitHubClient,
  blog: BlogRepoContext,
  branchName: string
): Promise<GitHubPullRequestSummary | null> {
  const prs = await client.listPullRequests(blog.owner, blog.repo, {
    state: 'all',
    base: blog.baseBranch,
    head: `${blog.owner}:${branchName}`
  })
  const matching = prs
    .filter((pr) => isTrustedManagedPr(pr, blog) && pr.head.ref === branchName)
    .toSorted((a, b) => (a.state === b.state ? b.number - a.number : a.state === 'open' ? -1 : 1))
  const [best] = matching
  return best === undefined ? null : best
}

/** The unique canonical `blog/YYYY/MM/<slug>.md` file of a PR (removals ignored); `null` when ambiguous. */
export async function findSingleCanonicalPrFile(
  client: GitHubClient,
  blog: BlogRepoContext,
  prNumber: number
): Promise<string | null> {
  const listing = await client.listPullRequestFiles(blog.owner, blog.repo, prNumber, 'blog', PR_FILE_MAX_PAGES)
  if (listing.truncated) return null
  const canonical = listing.files.filter(
    (file) => file.status !== 'removed' && CANONICAL_POST_PATH_REGEX.test(file.filename)
  )
  return canonical.length === 1 ? canonical[0].filename : null
}

export interface DiscoveryInput {
  readonly client: GitHubClient
  readonly blog: BlogRepoContext
  readonly botLogin: string
  readonly sourceRepoId: number
  readonly maxDraftFileBytes: number
  /** Branch names already tracked in SQLite (any state); never adopted twice. */
  readonly knownBranches: ReadonlySet<string>
}

export interface DiscoveredDraftPr {
  readonly pr: GitHubPullRequestSummary
  readonly filePath: string
  /** Fork point of the draft branch (merge base with the blog base branch). */
  readonly baseOid: string
  readonly statusCommentId: number
  readonly mergedPrs: readonly MergedPrRef[]
}

/**
 * Tier-2 discovery (empty-DB recovery). Adopts an open PR ONLY when ALL hold: same-repo head & base (no forks),
 * exact base branch, managed branch name, bot-authored PR, a bot-authored status comment whose marker proves
 * `sourceRepoId` and names this branch, and exactly one canonical post file present at the PR head.
 */
export async function discoverActiveDraftPr(input: DiscoveryInput): Promise<DiscoveredDraftPr | null> {
  const { client, blog, botLogin } = input
  const prs = await client.listPullRequests(blog.owner, blog.repo, { state: 'open', base: blog.baseBranch })
  const candidates = prs
    .filter((pr) => isTrustedManagedPr(pr, blog, botLogin) && !input.knownBranches.has(pr.head.ref))
    .slice(0, MAX_DISCOVERY_CANDIDATES)
  const inspect = async (index: number): Promise<DiscoveredDraftPr | null> => {
    const pr = candidates[index]
    if (pr === undefined) return null
    const comments = await client.listIssueComments(blog.owner, blog.repo, pr.number)
    const status = findBotStatusComment(comments, botLogin, input.sourceRepoId)
    if (status === null || status.meta.branchName !== pr.head.ref) return inspect(index + 1)
    const filePath = await findSingleCanonicalPrFile(client, blog, pr.number)
    if (filePath === null) return inspect(index + 1)
    const file = await client.getFileContentAtOid(blog.owner, blog.repo, filePath, pr.head.sha, input.maxDraftFileBytes)
    if (file === null) return inspect(index + 1)
    const compare = await client.compareCommits(blog.owner, blog.repo, pr.base.sha, pr.head.sha)
    const baseOid = compare?.mergeBaseOid
    if (baseOid === undefined || baseOid === null) return inspect(index + 1)
    return { pr, filePath, baseOid, statusCommentId: status.comment.id, mergedPrs: status.meta.mergedPrs }
  }
  return inspect(0)
}
