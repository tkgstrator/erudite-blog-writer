import type {
  CompareResult,
  GitHubClient,
  GitHubClientWithCommits,
  GitHubCommitDetail,
  GitHubOwnerRepoItem,
  GitHubRepoCommitItem,
  ListRepoCommitsParams,
  ListRepoCommitsResult
} from '@/github/client-types'
import { GitHubNotFoundError } from '@/github/github-errors'
import type { GitHubPrFile } from '@/types'

/** Source-repository commit fixtures + a scriptable fake commit API (sync, digest context, pipeline, API, CLI). */

export const DAY = 86_400_000
/** Distinct, valid 40-hex commit SHA for fixture commit `n`. */
export const csha = (n: number): string => (0xabc00000 + n).toString(16).padStart(40, '0')

export interface ItemOptions {
  readonly parent?: number | null
  readonly at?: number
  readonly headline?: string
  readonly parents?: readonly number[]
}

export const item = (n: number, options: ItemOptions = {}): GitHubRepoCommitItem => {
  const parents =
    options.parents !== undefined
      ? options.parents.map(csha)
      : options.parent === null
        ? []
        : [csha(options.parent === undefined ? n - 1 : options.parent)]
  const [first] = parents
  const headline = options.headline === undefined ? `feat: change ${n}` : options.headline
  return {
    sha: csha(n),
    message: headline,
    authorName: 'Dev',
    authorLogin: 'dev',
    parentSha: first === undefined ? null : first,
    parentShas: parents,
    parentCount: parents.length,
    messageHeadline: headline,
    messageBody: null,
    committedAtMs: options.at === undefined ? n * 1000 : options.at,
    htmlUrl: `https://github.com/owner/my-repo/commit/${csha(n)}`
  }
}

export const file = (filename: string, patch: string, extra: Partial<GitHubPrFile> = {}): GitHubPrFile => ({
  filename,
  status: 'modified',
  additions: 1,
  deletions: 0,
  changes: 1,
  patch,
  ...extra
})

export const detail = (commit: GitHubRepoCommitItem, files: readonly GitHubPrFile[]): GitHubCommitDetail => ({
  ...commit,
  files,
  filesTruncated: false
})

/** Mutable script for the fake commit API. */
export interface CommitApiScript {
  /** Commits newest -> oldest returned by `listRepoCommits` (filtered by `since` / `until`). */
  branch: GitHubRepoCommitItem[]
  /** Pages of 100 the fake pretends to have read before stopping (`truncated` when reached). */
  pageLimit: number
  compare: (base: string, head: string) => CompareResult | null
  details: Map<string, GitHubCommitDetail>
  readonly listCalls: ListRepoCommitsParams[]
  readonly compareCalls: Array<readonly [string, string]>
  readonly detailCalls: string[]
  /** `listOwnerRepositories` answers by lower-cased owner; an unknown owner throws `GitHubNotFoundError`. */
  owners: Map<string, readonly GitHubOwnerRepoItem[]>
  /** Per-repository branch (lower-cased `owner/repo`); repositories absent here list `branch`. */
  repoBranches: Map<string, GitHubRepoCommitItem[]>
  /** Lower-cased `owner/repo` whose commit listing throws. */
  failingRepos: Set<string>
  /** `[owner/repo, ...]` of each `listRepoCommits` call (in order). */
  readonly listedRepos: string[]
  readonly ownerCalls: string[]
}

export const createCommitScript = (): CommitApiScript => ({
  branch: [],
  pageLimit: Number.POSITIVE_INFINITY,
  compare: () => null,
  details: new Map(),
  listCalls: [],
  compareCalls: [],
  detailCalls: [],
  owners: new Map(),
  repoBranches: new Map(),
  failingRepos: new Set(),
  listedRepos: [],
  ownerCalls: []
})

export interface OwnerRepoOptions {
  readonly id: number
  readonly pushedAtMs: number | null
  readonly private?: boolean
  readonly archived?: boolean
  readonly disabled?: boolean
  readonly fork?: boolean
  readonly defaultBranch?: string
}

/** Owner-listing fixture repository. */
export const ownerRepo = (fullName: string, options: OwnerRepoOptions): GitHubOwnerRepoItem => ({
  id: options.id,
  fullName,
  defaultBranch: options.defaultBranch === undefined ? 'main' : options.defaultBranch,
  private: options.private === true,
  archived: options.archived === true,
  disabled: options.disabled === true,
  fork: options.fork === true,
  pushedAtMs: options.pushedAtMs
})

const findOwnerRepo = (script: CommitApiScript, owner: string, repo: string): GitHubOwnerRepoItem | undefined => {
  const key = `${owner}/${repo}`.toLowerCase()
  return [...script.owners.values()].flat().find((candidate) => candidate.fullName.toLowerCase() === key)
}

const listFrom = (script: CommitApiScript, fullName: string, params: ListRepoCommitsParams): ListRepoCommitsResult => {
  const key = fullName.toLowerCase()
  script.listCalls.push(params)
  script.listedRepos.push(fullName)
  if (script.failingRepos.has(key)) throw new Error(`listing ${fullName} failed`)
  const branch = script.repoBranches.get(key)
  const since = params.since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(params.since)
  const until = params.until === undefined ? Number.POSITIVE_INFINITY : Date.parse(params.until)
  const window = (branch === undefined ? script.branch : branch).filter(
    (c) => c.committedAtMs >= since && c.committedAtMs <= until
  )
  const pages = Math.min(params.maxPages === undefined ? 5 : params.maxPages, script.pageLimit)
  const commits = window.slice(0, pages * 100)
  const truncated = window.length > commits.length
  return { commits, truncated, pagesFetched: Math.max(1, Math.ceil(commits.length / 100)) }
}

/** Adds the commit API (and source-side Compare) to an existing client. */
export const withCommitApi = (client: GitHubClient, script: CommitApiScript): GitHubClientWithCommits => ({
  ...client,
  compareCommits: async (owner, repo, base, head, options) => {
    if (owner !== 'owner') return client.compareCommits(owner, repo, base, head, options)
    script.compareCalls.push([base, head])
    return script.compare(base, head)
  },
  getRepository: async (owner, repo, scope, options) => {
    const listed = findOwnerRepo(script, owner, repo)
    if (listed === undefined) return client.getRepository(owner, repo, scope, options)
    const { id, fullName, defaultBranch } = listed
    return { id, fullName, defaultBranch, private: listed.private }
  },
  listRepoCommits: async (owner, repo, params) => listFrom(script, `${owner}/${repo}`, params),
  listOwnerRepositories: async (owner) => {
    script.ownerCalls.push(owner)
    const repos = script.owners.get(owner.toLowerCase())
    if (repos === undefined) throw new GitHubNotFoundError(`GET /orgs/${owner}/repos -> 404`)
    return repos
  },
  getCommitDetail: async (_owner, _repo, sha) => {
    script.detailCalls.push(sha)
    const found = script.details.get(sha)
    if (found === undefined) throw new Error(`no detail for ${sha}`)
    return found
  }
})
