import { z } from 'zod'
import { assertSafeBlogWriteTarget } from '@/article/assembler'
import type { Clock } from '@/clock'
import type { AppConfig } from '@/config-core'
import { InvariantViolationError, NonRetryableError } from '@/errors'
import type { GitHubAuthProvider } from '@/github/auth'
import {
  BRANCH_NAME_PATTERN,
  type CompareOptions,
  type GetRepositoryOptions,
  type GitHubClientWithCommits,
  type GitHubDiscoveryApi,
  type GitHubRepoCommitItem,
  type ListRepoCommitsParams,
  type ListRepoCommitsResult,
  MAX_PR_FILES
} from '@/github/client-types'
import { createCommitOnBranchGraphql } from '@/github/commit-graphql'
import { getFileContentAtOid, listDirectoryFiles } from '@/github/contents'
import { createGitHubDiscovery } from '@/github/discovery'
import { encodePathSegments, type FetchFn, GITHUB_API_BASE_URL, parseWith } from '@/github/http'
import { listOwnerRepositories } from '@/github/owner-repos'
import {
  CommitDetailSchema,
  CommitSchema,
  CompareSchema,
  type GitHubRepoInfo,
  GitRefSchema,
  IssueCommentSchema,
  PrFileSchema,
  PullRequestDetailsSchema,
  PullRequestSummarySchema,
  RepoCommitItemSchema,
  RepoInfoSchema
} from '@/github/schemas'
import { createGitHubTransport, type GitHubRequest, paginate } from '@/github/transport'
import { assertBlogRepoWrite, assertCommitHeadline, assertManagedBranchWrite, assertOid } from '@/github/write-guard'
import type { Logger } from '@/logger'
import type { GitHubCommit, GitHubScope } from '@/types'

export type {
  CompareResult,
  CreateCommitInput,
  GetRepositoryOptions,
  GitHubClient,
  GitHubClientWithCommits,
  ListPullRequestsParams
} from '@/github/client-types'
export { MAX_PR_FILES }

export interface GitHubClientOptions {
  readonly baseUrl?: string
  /** Aborts every in-flight and future request of this client (e.g. the job deadline). */
  readonly signal?: AbortSignal | undefined
}

const DEFAULT_PR_COMMIT_PAGES = 3
const DEFAULT_LIST_PR_PAGES = 5
const DEFAULT_COMMENT_PAGES = 5
const DEFAULT_REPO_COMMIT_PAGES = 5
const MAX_REPO_COMMIT_PAGES = 10
const REPO_COMMITS_PER_PAGE = 100

const clampPages = (value: number | undefined): number =>
  value === undefined || !Number.isInteger(value)
    ? DEFAULT_REPO_COMMIT_PAGES
    : Math.min(MAX_REPO_COMMIT_PAGES, Math.max(1, value))

const assertCompareHead = (head: string, options: CompareOptions): void => {
  if (options.allowRefHead === true && BRANCH_NAME_PATTERN.test(head)) return
  assertOid(head, 'headOid')
}

const assertIsoBound = (value: string | undefined, label: string): void => {
  if (value !== undefined && !Number.isFinite(Date.parse(value))) {
    throw new InvariantViolationError(`${label} must be an ISO-8601 timestamp`)
  }
}

const repoPath = (owner: string, repo: string, ...rest: readonly (string | number)[]): string =>
  `repos/${encodePathSegments(owner, repo, ...rest)}`

export function createGitHubClient(
  auth: GitHubAuthProvider,
  config: Pick<AppConfig, 'github' | 'blog'>,
  clock: Clock,
  logger?: Logger,
  fetchImpl: FetchFn = globalThis.fetch,
  options: GitHubClientOptions = {}
): GitHubClientWithCommits & GitHubDiscoveryApi {
  const transportDeps = {
    clock,
    fetchImpl,
    timeoutMs: config.github.timeoutMs,
    baseUrl: options.baseUrl === undefined ? GITHUB_API_BASE_URL : options.baseUrl,
    logger,
    signal: options.signal
  }
  const transport = createGitHubTransport({ ...transportDeps, auth })
  const blog = { owner: config.blog.owner, repo: config.blog.repo }
  const scopeOf = (owner: string, repo: string): GitHubScope =>
    owner.toLowerCase() === blog.owner.toLowerCase() && repo.toLowerCase() === blog.repo.toLowerCase()
      ? 'blog'
      : 'source'
  const req = (
    owner: string,
    repo: string,
    rest: Omit<GitHubRequest, 'owner' | 'repo' | 'scope'>,
    scope?: GitHubScope
  ) => ({ ...rest, owner, repo, scope: scope === undefined ? scopeOf(owner, repo) : scope }) satisfies GitHubRequest
  const repoInfoCache = new Map<string, Promise<GitHubRepoInfo>>()
  const discovery = createGitHubDiscovery({ auth, transport, transportDeps, credential: blog })

  const getRepository = (
    owner: string,
    repo: string,
    scope: GitHubScope,
    options: GetRepositoryOptions = {}
  ): Promise<GitHubRepoInfo> => {
    const key = `${scope}:${owner.toLowerCase()}/${repo.toLowerCase()}`
    const cached = repoInfoCache.get(key)
    if (cached !== undefined && options.bypassCache !== true) return cached
    const pending = transport
      .request(req(owner, repo, { method: 'GET', path: repoPath(owner, repo) }, scope))
      .then((response) => parseWith(RepoInfoSchema, response.data, 'GET /repos/{o}/{r}'))
    // A fresh read also refreshes the memo for later (cached) callers.
    repoInfoCache.set(key, pending)
    pending.catch(() => repoInfoCache.delete(key))
    return pending
  }

  /** Every write path: blog repo only, managed branch only, never the base or default branch. */
  const guardBranchWrite = async (owner: string, repo: string, branch: unknown): Promise<void> => {
    assertBlogRepoWrite(owner, repo, blog)
    assertManagedBranchWrite(branch, [config.blog.baseBranch])
    const info = await getRepository(owner, repo, 'blog')
    assertManagedBranchWrite(branch, [config.blog.baseBranch, info.defaultBranch])
  }

  const getBranchHeadOid = async (owner: string, repo: string, branch: string): Promise<string | null> => {
    const path = repoPath(owner, repo, 'git', 'ref', 'heads', branch)
    const response = await transport.request(req(owner, repo, { method: 'GET', path, expectedStatuses: [404] }))
    if (response.status === 404) return null
    const ref = parseWith(GitRefSchema, response.data, 'GET /git/ref')
    if (ref.ref !== `refs/heads/${branch}`) return null
    return ref.object.sha
  }

  const commentsPage = (owner: string, repo: string, prNumber: number) =>
    paginate(
      transport,
      req(owner, repo, { method: 'GET', path: repoPath(owner, repo, 'issues', prNumber, 'comments') }),
      IssueCommentSchema,
      { maxPages: DEFAULT_COMMENT_PAGES, what: 'GET /issues/{n}/comments' }
    )

  /** Recursive (no `while`) page walk of `GET /commits`; HTTP 409 = empty repository. */
  const listRepoCommits = async (
    owner: string,
    repo: string,
    params: ListRepoCommitsParams
  ): Promise<ListRepoCommitsResult> => {
    if (!BRANCH_NAME_PATTERN.test(params.sha)) assertOid(params.sha, 'sha')
    assertIsoBound(params.since, 'since')
    assertIsoBound(params.until, 'until')
    const maxPages = clampPages(params.maxPages)
    const path = repoPath(owner, repo, 'commits')
    const schema = z.array(RepoCommitItemSchema)
    const walk = async (page: number, acc: readonly GitHubRepoCommitItem[]): Promise<ListRepoCommitsResult> => {
      params.signal?.throwIfAborted()
      if (page > maxPages) return { commits: acc, truncated: true, pagesFetched: maxPages }
      const query = { sha: params.sha, since: params.since, until: params.until, per_page: REPO_COMMITS_PER_PAGE, page }
      const request = { method: 'GET' as const, path, query, expectedStatuses: [409], signal: params.signal }
      const response = await transport.request(req(owner, repo, request))
      if (response.status === 409) return { commits: acc, truncated: false, pagesFetched: page }
      const batch = parseWith(schema, response.data, 'GET /commits')
      const commits = [...acc, ...batch]
      if (batch.length < REPO_COMMITS_PER_PAGE) return { commits, truncated: false, pagesFetched: page }
      return walk(page + 1, commits)
    }
    return walk(1, [])
  }

  return {
    getRepository,
    getRepoId: async (owner, repo, scope) => (await getRepository(owner, repo, scope)).id,
    getActorIdentity: () => auth.getActorIdentity(),

    getPullRequest: async (owner, repo, prNumber, scope) => {
      const path = repoPath(owner, repo, 'pulls', prNumber)
      const response = await transport.request(req(owner, repo, { method: 'GET', path }, scope))
      return parseWith(PullRequestDetailsSchema, response.data, 'GET /pulls/{n}')
    },

    listPullRequestCommits: async (owner, repo, prNumber, maxPages = DEFAULT_PR_COMMIT_PAGES) => {
      const path = repoPath(owner, repo, 'pulls', prNumber, 'commits')
      const page = await paginate(transport, req(owner, repo, { method: 'GET', path }), CommitSchema, {
        maxPages,
        what: 'GET /pulls/{n}/commits'
      })
      return page.items
    },

    listPullRequestFiles: async (owner, repo, prNumber, scope, maxPages) => {
      const path = repoPath(owner, repo, 'pulls', prNumber, 'files')
      const page = await paginate(transport, req(owner, repo, { method: 'GET', path }, scope), PrFileSchema, {
        maxPages,
        what: 'GET /pulls/{n}/files'
      })
      return { files: page.items, truncated: page.truncated || page.items.length >= MAX_PR_FILES }
    },

    getBranchHeadOid,
    requireBranchHeadOid: async (owner, repo, branch) => {
      const oid = await getBranchHeadOid(owner, repo, branch)
      if (oid === null) throw new NonRetryableError('BRANCH_NOT_FOUND', `Branch ${owner}/${repo}@${branch} not found`)
      return oid
    },

    createBranch: async (owner, repo, branch, baseOid) => {
      await guardBranchWrite(owner, repo, branch)
      assertOid(baseOid, 'baseOid')
      const path = repoPath(owner, repo, 'git', 'refs')
      const body = { ref: `refs/heads/${branch}`, sha: baseOid }
      await transport.request(req(owner, repo, { method: 'POST', path, body }, 'blog'))
    },

    compareCommits: async (owner, repo, baseOid, headOid, compareOptions = {}) => {
      assertOid(baseOid, 'baseOid')
      assertCompareHead(headOid, compareOptions)
      const path = repoPath(owner, repo, 'compare', `${baseOid}...${headOid}`)
      const signal = compareOptions.signal
      const response = await transport.request(
        req(owner, repo, { method: 'GET', path, expectedStatuses: [404], signal })
      )
      if (response.status === 404) return null
      const parsed = parseWith(CompareSchema, response.data, 'GET /compare')
      const mergeBase = parsed.merge_base_commit
      return {
        status: parsed.status,
        totalCommits: parsed.total_commits,
        commits: parsed.commits,
        mergeBaseOid: mergeBase === undefined || mergeBase === null ? null : mergeBase.sha
      }
    },

    listRepoCommits: (owner, repo, params) => listRepoCommits(owner, repo, params),

    listOwnerRepositories: (owner, listOptions) =>
      listOwnerRepositories(
        { transport, credential: blog, listInstalled: discovery.listInstalledRepositories },
        owner,
        listOptions
      ),
    discoverAccessibleOwners: discovery.discoverAccessibleOwners,
    discoverOwnerRepositories: discovery.discoverOwnerRepositories,

    getCommitDetail: async (owner, repo, sha, signal) => {
      assertOid(sha, 'sha')
      const path = repoPath(owner, repo, 'commits', sha)
      const response = await transport.request(req(owner, repo, { method: 'GET', path, signal }))
      return parseWith(CommitDetailSchema, response.data, 'GET /commits/{sha}')
    },

    listCommitsFromOid: async (owner, repo, headOid, stopAtOid, maxPages) => {
      assertOid(headOid, 'headOid')
      assertOid(stopAtOid, 'stopAtOid')
      const stop = stopAtOid.toLowerCase()
      const path = repoPath(owner, repo, 'commits')
      const schema = z.array(CommitSchema)
      const walk = async (page: number, acc: readonly GitHubCommit[]) => {
        options.signal?.throwIfAborted()
        if (page > maxPages) return { commits: acc, reachedStopOid: false }
        const query = { sha: headOid, per_page: 100, page }
        const response = await transport.request(req(owner, repo, { method: 'GET', path, query }))
        const batch = parseWith(schema, response.data, 'GET /commits')
        const stopIndex = batch.findIndex((commit) => commit.sha.toLowerCase() === stop)
        if (stopIndex >= 0) return { commits: [...acc, ...batch.slice(0, stopIndex)], reachedStopOid: true }
        if (batch.length < 100) return { commits: [...acc, ...batch], reachedStopOid: false }
        return walk(page + 1, [...acc, ...batch])
      }
      return walk(1, [])
    },

    getFileContentAtOid: (owner, repo, path, oid, maxBytes) =>
      getFileContentAtOid(transport, { owner, repo, scope: scopeOf(owner, repo) }, path, oid, maxBytes),

    listDirectoryFiles: (owner, repo, dirPath, oid) =>
      listDirectoryFiles(transport, { owner, repo, scope: scopeOf(owner, repo) }, dirPath, oid),

    createCommitOnBranch: async (input) => {
      await guardBranchWrite(input.owner, input.repo, input.branch)
      assertManagedBranchWrite(input.branch, [input.blogBaseBranch])
      assertSafeBlogWriteTarget(input.branch, input.blogBaseBranch, input.filePath)
      assertOid(input.expectedHeadOid, 'expectedHeadOid')
      assertCommitHeadline(input.headline)
      return createCommitOnBranchGraphql(transport, input)
    },

    listPullRequests: async (owner, repo, params) => {
      const path = repoPath(owner, repo, 'pulls')
      const query = {
        state: params.state,
        base: params.base,
        head: params.head,
        sort: params.sort,
        direction: params.direction
      }
      const maxPages = params.maxPages === undefined ? DEFAULT_LIST_PR_PAGES : params.maxPages
      const page = await paginate(
        transport,
        req(owner, repo, { method: 'GET', path, query }),
        PullRequestSummarySchema,
        {
          maxPages,
          what: 'GET /pulls'
        }
      )
      return page.items
    },

    createDraftPullRequest: async (owner, repo, input) => {
      await guardBranchWrite(owner, repo, input.head)
      if (input.base !== config.blog.baseBranch) {
        throw new InvariantViolationError(`Draft PRs must target "${config.blog.baseBranch}", got "${input.base}"`)
      }
      const path = repoPath(owner, repo, 'pulls')
      const body = { title: input.title, head: input.head, base: input.base, body: input.body, draft: true }
      const response = await transport.request(req(owner, repo, { method: 'POST', path, body }, 'blog'))
      return parseWith(PullRequestSummarySchema, response.data, 'POST /pulls')
    },

    listIssueComments: async (owner, repo, prNumber) => (await commentsPage(owner, repo, prNumber)).items,

    createIssueComment: async (owner, repo, prNumber, body) => {
      assertBlogRepoWrite(owner, repo, blog)
      const path = repoPath(owner, repo, 'issues', prNumber, 'comments')
      const response = await transport.request(req(owner, repo, { method: 'POST', path, body: { body } }, 'blog'))
      return parseWith(IssueCommentSchema, response.data, 'POST /issues/{n}/comments')
    },

    updateIssueComment: async (owner, repo, commentId, body) => {
      assertBlogRepoWrite(owner, repo, blog)
      const path = repoPath(owner, repo, 'issues', 'comments', commentId)
      const response = await transport.request(req(owner, repo, { method: 'PATCH', path, body: { body } }, 'blog'))
      return parseWith(IssueCommentSchema, response.data, 'PATCH /issues/comments/{id}')
    }
  }
}
