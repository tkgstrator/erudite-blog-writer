import { InvariantViolationError } from '@/errors'
import {
  GITHUB_OWNER_PATTERN,
  type GitHubOwnerRepoItem,
  type ListOwnerRepositoriesOptions
} from '@/github/client-types'
import { GitHubAuthError, GitHubNotFoundError } from '@/github/github-errors'
import { encodePathSegments, type QueryValue } from '@/github/http'
import { OwnerRepoItemSchema } from '@/github/schemas'
import { type GitHubTransport, paginate } from '@/github/transport'

/**
 * Owner / organization repository discovery (most recently pushed first):
 * 1. `GET /orgs/{o}/repos?type=all` (organizations);
 * 2. on 404 (a personal account): with `includePrivate`, `GET /user/repos?affiliation=owner` filtered to `owner`
 *    (only when the credential IS that user), else / otherwise `GET /users/{u}/repos?type=owner` (public);
 * 3. a 404 there too propagates `GitHubNotFoundError` (unknown owner).
 * App mode with `preferInstallation` first lists the owner's installation, falling back to the steps above.
 */

export const DEFAULT_OWNER_REPO_PAGES = 2
export const MAX_OWNER_REPO_PAGES = 5
const REPOS_PER_PAGE = 100
export const PUSHED_DESC = { sort: 'pushed', direction: 'desc' } as const

export interface OwnerRepoListingContext {
  readonly transport: GitHubTransport
  /**
   * Repository whose SOURCE credential carries the owner-level calls (PAT mode ignores it; App mode mints a
   * read-only token of that repository's installation, which can list public repositories of any owner).
   */
  readonly credential: { readonly owner: string; readonly repo: string }
  /** App mode: repositories of `owner`'s installation, or `null` when there is none (always `null` in PAT mode). */
  readonly listInstalled?: (
    owner: string,
    signal: AbortSignal | undefined
  ) => Promise<readonly GitHubOwnerRepoItem[] | null>
}

const clampOwnerPages = (value: number | undefined): number =>
  value === undefined || !Number.isInteger(value)
    ? DEFAULT_OWNER_REPO_PAGES
    : Math.min(MAX_OWNER_REPO_PAGES, Math.max(1, value))

export const assertOwnerLogin = (owner: string): void => {
  if (!GITHUB_OWNER_PATTERN.test(owner)) {
    throw new InvariantViolationError(`Invalid GitHub owner: ${JSON.stringify(owner)}`)
  }
}

export const ownedBy = (item: GitHubOwnerRepoItem, owner: string): boolean => {
  const [login] = item.fullName.split('/')
  return login !== undefined && login.toLowerCase() === owner.toLowerCase()
}

interface Listing {
  readonly path: string
  readonly query: Readonly<Record<string, QueryValue>>
  readonly what: string
}

const listPages = async (
  ctx: OwnerRepoListingContext,
  listing: Listing,
  maxPages: number,
  signal: AbortSignal | undefined
): Promise<readonly GitHubOwnerRepoItem[]> => {
  const request = {
    method: 'GET' as const,
    path: listing.path,
    query: listing.query,
    owner: ctx.credential.owner,
    repo: ctx.credential.repo,
    scope: 'source' as const,
    signal
  }
  const page = await paginate(ctx.transport, request, OwnerRepoItemSchema, {
    maxPages,
    perPage: REPOS_PER_PAGE,
    what: listing.what
  })
  return page.items
}

/** `null` without a usable installation (e.g. a wrong pinned id): the caller falls back to the listings below. */
const listInstallation = async (
  ctx: OwnerRepoListingContext,
  owner: string,
  signal: AbortSignal | undefined
): Promise<readonly GitHubOwnerRepoItem[] | null> => {
  if (ctx.listInstalled === undefined) return null
  try {
    return await ctx.listInstalled(owner, signal)
  } catch (error) {
    if (error instanceof GitHubAuthError || error instanceof GitHubNotFoundError) return null
    throw error
  }
}

/** `null` when the credential is not `owner` (or may not call `/user/repos`): the caller falls back to public. */
const listAuthenticatedOwned = async (
  ctx: OwnerRepoListingContext,
  owner: string,
  maxPages: number,
  signal: AbortSignal | undefined
): Promise<readonly GitHubOwnerRepoItem[] | null> => {
  const listing = { path: 'user/repos', query: { affiliation: 'owner', ...PUSHED_DESC }, what: 'GET /user/repos' }
  try {
    const owned = (await listPages(ctx, listing, maxPages, signal)).filter((item) => ownedBy(item, owner))
    return owned.length > 0 ? owned : null
  } catch (error) {
    if (error instanceof GitHubAuthError || error instanceof GitHubNotFoundError) return null
    throw error
  }
}

export async function listOwnerRepositories(
  ctx: OwnerRepoListingContext,
  owner: string,
  options: ListOwnerRepositoriesOptions = {}
): Promise<readonly GitHubOwnerRepoItem[]> {
  assertOwnerLogin(owner)
  const maxPages = clampOwnerPages(options.maxPages)
  const signal = options.signal
  const includePrivate = options.includePrivate === true
  const installed = options.preferInstallation === true ? await listInstallation(ctx, owner, signal) : null
  if (installed !== null) return installed
  const encoded = encodePathSegments(owner)
  const org = { path: `orgs/${encoded}/repos`, query: { type: 'all', ...PUSHED_DESC }, what: 'GET /orgs/{o}/repos' }
  try {
    return await listPages(ctx, org, maxPages, signal)
  } catch (error) {
    if (!(error instanceof GitHubNotFoundError)) throw error
  }
  if (includePrivate) {
    const owned = await listAuthenticatedOwned(ctx, owner, maxPages, signal)
    if (owned !== null) return owned
  }
  const user = {
    path: `users/${encoded}/repos`,
    query: { type: 'owner', ...PUSHED_DESC },
    what: 'GET /users/{u}/repos'
  }
  return listPages(ctx, user, maxPages, signal)
}
