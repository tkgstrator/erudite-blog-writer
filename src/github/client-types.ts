import type { CreatedCommit } from '@/github/commit-graphql'
import type { DirectoryEntry, FileContent } from '@/github/contents'
import type { GitHubRepoInfo } from '@/github/schemas'
import type {
  ActorIdentity,
  GitHubCommit,
  GitHubIssueComment,
  GitHubPrDetails,
  GitHubPrFile,
  GitHubPullRequestSummary,
  GitHubScope
} from '@/types'

/** GitHub stops listing PR files at 3000 entries; reaching it means the list may be incomplete. */
export const MAX_PR_FILES = 3000

export type CompareStatus = 'ahead' | 'behind' | 'diverged' | 'identical'

/** Valid GitHub user / organization login (1..39 chars, alphanumerics and inner single hyphens). */
export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/

/** One repository of an owner / organization listing (`GET /orgs/{o}/repos`, `GET /users/{u}/repos`). */
export interface GitHubOwnerRepoItem {
  readonly id: number
  readonly fullName: string
  readonly defaultBranch: string
  readonly private: boolean
  readonly archived: boolean
  readonly disabled: boolean
  readonly fork: boolean
  /** Last push (`pushed_at`); `null` when GitHub sends none or an unparseable value. */
  readonly pushedAtMs: number | null
}

export interface ListOwnerRepositoriesOptions {
  /** Pages of 100 repositories (most recently pushed first); defaults to 2, clamped to 1..5. */
  readonly maxPages?: number
  /**
   * Also use the authenticated `GET /user/repos` listing, which can return private repositories. Default `false`;
   * decided per call from the policy in force.
   */
  readonly includePrivate?: boolean
  /** App mode: list the owner's installation first (stored policies with a private opt-in). Default `false`. */
  readonly preferInstallation?: boolean
  readonly signal?: AbortSignal | undefined
}

/** One commit of a source repository branch (`GET /repos/{o}/{r}/commits`), SHAs lower-cased. */
export interface GitHubRepoCommitItem extends GitHubCommit {
  readonly parentSha: string | null
  /** Every parent SHA in order (`[0]` = first parent); merge commits have >= 2. */
  readonly parentShas: readonly string[]
  readonly parentCount: number
  readonly messageHeadline: string
  readonly messageBody: string | null
  /** Git author name (falls back to the committer name, then `'unknown'`). */
  readonly authorName: string
  /** Committer date (falls back to the author date). */
  readonly committedAtMs: number
  readonly htmlUrl: string
}

/** `GET /repos/{o}/{r}/commits/{sha}`: metadata plus the first page (<= 300) of changed files. */
export interface GitHubCommitDetail extends GitHubRepoCommitItem {
  readonly files: readonly GitHubPrFile[]
  /** `files.length >= 300`: GitHub may have omitted further files. */
  readonly filesTruncated: boolean
}

/** Compare items are rich `GitHubRepoCommitItem`s when GitHub sends the full shape (see `isRepoCommitItem`). */
export type GitHubCompareCommit = GitHubCommit | GitHubRepoCommitItem

export const isRepoCommitItem = (commit: GitHubCompareCommit): commit is GitHubRepoCommitItem =>
  'parentCount' in commit && 'committedAtMs' in commit && 'htmlUrl' in commit

export interface CompareResult {
  readonly status: CompareStatus
  readonly totalCommits: number
  /** Oldest -> newest; GitHub returns at most 250 commits. */
  readonly commits: readonly GitHubCompareCommit[]
  /** Merge base of `base...head` (used to recover the fork point of adopted draft branches). */
  readonly mergeBaseOid?: string | null
}

/** Safe git branch name accepted as a ref (no `..`, `//`, leading/trailing `/`, `.lock` suffix, control chars). */
export const BRANCH_NAME_PATTERN = /^(?![/.-])(?!.*\/\/)(?!.*\.\.)(?!.*\/\.)[\w./-]{1,255}(?<!\/)(?<!\.lock)$/

export interface CompareOptions {
  /** Allow a validated branch name (not only a full OID) as the head (`base...branch`). */
  readonly allowRefHead?: boolean
  readonly signal?: AbortSignal | undefined
}

export interface ListRepoCommitsParams {
  /** Branch name or full commit OID to list from. */
  readonly sha: string
  /** ISO-8601 lower bound (inclusive) on the commit date. */
  readonly since?: string
  /** ISO-8601 upper bound (inclusive) on the commit date. */
  readonly until?: string
  /** Pages of 100 commits; defaults to 5, clamped to 1..10. */
  readonly maxPages?: number
  readonly signal?: AbortSignal | undefined
}

export interface ListRepoCommitsResult {
  /** Newest -> oldest (GitHub `git log` order). */
  readonly commits: readonly GitHubRepoCommitItem[]
  /** `true` when `maxPages` full pages were read (older matching commits may exist). */
  readonly truncated: boolean
  /** GitHub subrequests spent (>= 1). */
  readonly pagesFetched: number
}

export interface CreateCommitInput {
  readonly owner: string
  readonly repo: string
  readonly branch: string
  readonly blogBaseBranch: string
  readonly expectedHeadOid: string
  readonly headline: string
  readonly filePath: string
  readonly contentUtf8: string
}

export interface ListPullRequestsParams {
  readonly state: 'open' | 'closed' | 'all'
  readonly base?: string
  /** `owner:branch` */
  readonly head?: string
  readonly sort?: 'created' | 'updated' | 'popularity' | 'long-running'
  readonly direction?: 'asc' | 'desc'
  readonly maxPages?: number
}

export interface GetRepositoryOptions {
  /** Skip the per-client memo and read live metadata (identity / visibility policy checks). */
  readonly bypassCache?: boolean
}

export interface GitHubClient {
  getRepository(
    owner: string,
    repo: string,
    scope: GitHubScope,
    options?: GetRepositoryOptions
  ): Promise<GitHubRepoInfo>
  getRepoId(owner: string, repo: string, scope: GitHubScope): Promise<number>
  getActorIdentity(): Promise<ActorIdentity>
  getPullRequest(owner: string, repo: string, prNumber: number, scope: GitHubScope): Promise<GitHubPrDetails>
  listPullRequestCommits(
    owner: string,
    repo: string,
    prNumber: number,
    maxPages?: number
  ): Promise<readonly GitHubCommit[]>
  listPullRequestFiles(
    owner: string,
    repo: string,
    prNumber: number,
    scope: GitHubScope,
    maxPages: number
  ): Promise<{ readonly files: readonly GitHubPrFile[]; readonly truncated: boolean }>
  getBranchHeadOid(owner: string, repo: string, branch: string): Promise<string | null>
  requireBranchHeadOid(owner: string, repo: string, branch: string): Promise<string>
  createBranch(owner: string, repo: string, branch: string, baseOid: string): Promise<void>
  compareCommits(
    owner: string,
    repo: string,
    baseOid: string,
    headOid: string,
    options?: CompareOptions
  ): Promise<CompareResult | null>
  listCommitsFromOid(
    owner: string,
    repo: string,
    headOid: string,
    stopAtOid: string,
    maxPages: number
  ): Promise<{ readonly commits: readonly GitHubCommit[]; readonly reachedStopOid: boolean }>
  getFileContentAtOid(
    owner: string,
    repo: string,
    path: string,
    oid: string,
    /** Defaults to 512 KiB; always capped at the 1 MB GitHub Contents API inline limit. */
    maxBytes?: number
  ): Promise<FileContent | null>
  listDirectoryFiles(owner: string, repo: string, dirPath: string, oid: string): Promise<readonly DirectoryEntry[]>
  createCommitOnBranch(input: CreateCommitInput): Promise<CreatedCommit>
  listPullRequests(
    owner: string,
    repo: string,
    params: ListPullRequestsParams
  ): Promise<readonly GitHubPullRequestSummary[]>
  createDraftPullRequest(
    owner: string,
    repo: string,
    input: { readonly title: string; readonly head: string; readonly base: string; readonly body: string }
  ): Promise<GitHubPullRequestSummary>
  listIssueComments(owner: string, repo: string, prNumber: number): Promise<readonly GitHubIssueComment[]>
  createIssueComment(owner: string, repo: string, prNumber: number, body: string): Promise<GitHubIssueComment>
  updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<GitHubIssueComment>
}

/**
 * Source-repository commit reads used by commit scans / digests. Kept separate from `GitHubClient` so existing
 * client fakes stay valid; `createGitHubClient` returns `GitHubClient & GitHubCommitApi`.
 */
export interface GitHubCommitApi {
  /** `GET /repos/{o}/{r}/commits` (recursive pagination); an empty repository (HTTP 409) yields `[]`. */
  listRepoCommits(owner: string, repo: string, params: ListRepoCommitsParams): Promise<ListRepoCommitsResult>
  /** `GET /repos/{o}/{r}/commits/{sha}` (`sha` must be a full OID). */
  getCommitDetail(owner: string, repo: string, sha: string, signal?: AbortSignal): Promise<GitHubCommitDetail>
  /**
   * Recently pushed repositories of a user or organization, newest `pushed_at` first. Throws `GitHubNotFoundError`
   * when the owner does not exist.
   */
  listOwnerRepositories(owner: string, options?: ListOwnerRepositoriesOptions): Promise<readonly GitHubOwnerRepoItem[]>
}

export type GitHubClientWithCommits = GitHubClient & GitHubCommitApi

export type DiscoveryWarningCode =
  | 'fine_grained_pat_orgs_limited'
  | 'pat_missing_org_scope'
  | 'pat_missing_repo_metadata'
  | 'owners_truncated'
  | 'repos_truncated'
  | 'app_installation_pinned'
  | 'app_not_installed_on_owner'
  | 'user_identity_unavailable'

export interface DiscoveredOwner {
  readonly login: string
  readonly type: 'User' | 'Organization'
  readonly avatarUrl: string | null
  /** App mode only. */
  readonly installationId?: number
  /** App mode only. */
  readonly repositorySelection?: 'all' | 'selected' | 'none'
}

export interface DiscoverOwnersResult {
  readonly authMode: 'pat' | 'app'
  readonly owners: readonly DiscoveredOwner[]
  readonly truncated: boolean
  readonly warnings: readonly DiscoveryWarningCode[]
}

export interface DiscoverOwnerReposResult {
  readonly owner: string
  /** Most recently pushed first. */
  readonly repos: readonly GitHubOwnerRepoItem[]
  readonly truncated: boolean
  /** `false`: the listing is (or may be) limited to public repositories. */
  readonly includesPrivate: boolean
  readonly warnings: readonly DiscoveryWarningCode[]
}

/** Read-only owner / repository discovery for the policy UI; always uses the SOURCE credential. */
export interface GitHubDiscoveryApi {
  discoverAccessibleOwners(options?: { readonly signal?: AbortSignal }): Promise<DiscoverOwnersResult>
  /** Throws `GitHubNotFoundError` when the owner does not exist. */
  discoverOwnerRepositories(
    owner: string,
    options?: { readonly maxPages?: number; readonly signal?: AbortSignal }
  ): Promise<DiscoverOwnerReposResult>
}

export const hasDiscoveryApi = (client: GitHubClient): client is GitHubClient & GitHubDiscoveryApi =>
  'discoverAccessibleOwners' in client &&
  typeof client.discoverAccessibleOwners === 'function' &&
  'discoverOwnerRepositories' in client &&
  typeof client.discoverOwnerRepositories === 'function'
