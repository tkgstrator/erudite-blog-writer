import { NonRetryableError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import type { GitHubCommit } from '@/types'

/** Compare API lists at most 250 commits; beyond that fall back to paginated history. */
export const COMPARE_COMMIT_LIMIT = 250
export const HISTORY_MAX_PAGES = 10
const PR_COMMIT_MAX_PAGES = 3

export const AMBIGUOUS_BRANCH_HISTORY = 'AMBIGUOUS_BRANCH_HISTORY'

const headlineOf = (message: string): string => {
  const newline = message.indexOf('\n')
  return newline === -1 ? message : message.slice(0, newline)
}

/** Returns the SHA of the first commit whose headline carries `[<opHash12>]`, or `null`. */
export function findMarkerCommit(commits: readonly GitHubCommit[], opHash12: string): string | null {
  const marker = `[${opHash12.toLowerCase()}]`
  const hit = commits.find((commit) => headlineOf(commit.message).toLowerCase().includes(marker))
  return hit === undefined ? null : hit.sha
}

const ambiguous = (message: string): NonRetryableError => new NonRetryableError(AMBIGUOUS_BRANCH_HISTORY, message)

/**
 * Bounded marker scan of `baseOid...headOid` on a managed branch.
 * Force-push/rebase (404, `diverged`, `behind`) or unbounded history fail with `AMBIGUOUS_BRANCH_HISTORY`.
 */
export async function findCommitMarkerOnBranch(
  client: GitHubClient,
  owner: string,
  repo: string,
  baseOid: string,
  headOid: string,
  opHash12: string
): Promise<string | null> {
  if (headOid.toLowerCase() === baseOid.toLowerCase()) return null
  const compare = await client.compareCommits(owner, repo, baseOid, headOid)
  if (compare === null) throw ambiguous(`Cannot compare ${baseOid.slice(0, 7)}...${headOid.slice(0, 7)} (404)`)
  if (compare.status === 'diverged' || compare.status === 'behind') {
    throw ambiguous(`Branch history is ${compare.status} relative to base ${baseOid.slice(0, 7)}`)
  }
  if (compare.totalCommits <= COMPARE_COMMIT_LIMIT && compare.commits.length >= compare.totalCommits) {
    return findMarkerCommit(compare.commits, opHash12)
  }
  const history = await client.listCommitsFromOid(owner, repo, headOid, baseOid, HISTORY_MAX_PAGES)
  if (!history.reachedStopOid) {
    throw ambiguous(`Base ${baseOid.slice(0, 7)} not reached within ${HISTORY_MAX_PAGES} pages of history`)
  }
  return findMarkerCommit(history.commits, opHash12)
}

/** Marker scan over a pull request's commits (works after merge even if the head branch was deleted). */
export async function findMarkerInPullRequestCommits(
  client: GitHubClient,
  owner: string,
  repo: string,
  prNumber: number,
  opHash12: string
): Promise<string | null> {
  const commits = await client.listPullRequestCommits(owner, repo, prNumber, PR_COMMIT_MAX_PAGES)
  return findMarkerCommit(commits, opHash12)
}

export interface OpHashSearch {
  readonly owner: string
  readonly repo: string
  readonly opHash12: string
  /** Branch range to scan (both required together). */
  readonly baseOid?: string
  readonly headOid?: string | null
  /** PR whose commits are scanned when the branch range is unavailable or yields nothing. */
  readonly prNumber?: number | null
}

/** Searches the branch range first, then (if given) the PR's commit list. */
export async function findOpHashInHistory(client: GitHubClient, search: OpHashSearch): Promise<string | null> {
  const { owner, repo, opHash12 } = search
  const onBranch =
    search.baseOid !== undefined && search.headOid !== undefined && search.headOid !== null
      ? await findCommitMarkerOnBranch(client, owner, repo, search.baseOid, search.headOid, opHash12)
      : null
  if (onBranch !== null) return onBranch
  if (search.prNumber === undefined || search.prNumber === null) return null
  return findMarkerInPullRequestCommits(client, owner, repo, search.prNumber, opHash12)
}
