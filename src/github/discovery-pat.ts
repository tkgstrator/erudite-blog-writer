import { DISCOVERY_MAX_PAGES } from '@/github/app-installations'
import type {
  DiscoveredOwner,
  DiscoverOwnerReposResult,
  DiscoverOwnersResult,
  DiscoveryWarningCode,
  GitHubOwnerRepoItem
} from '@/github/client-types'
import {
  arrayOf,
  type DiscoveryPage,
  type DiscoverySource,
  OrganizationSchema,
  orForbidden,
  parseScopes,
  RepoOrganizationSchema,
  sourceGet,
  UserSchema,
  uniqueOwners,
  walkPages
} from '@/github/discovery-pages'
import { GitHubNotFoundError } from '@/github/github-errors'
import { encodePathSegments, parseWith } from '@/github/http'
import { ownedBy, PUSHED_DESC } from '@/github/owner-repos'
import { OwnerRepoItemSchema } from '@/github/schemas'

/** Owner / repository discovery with a classic or fine-grained PAT (always the SOURCE token). */

const MEMBER_REPO_PAGES = 2

interface AuthenticatedUser {
  readonly user: DiscoveredOwner
  readonly scopes: readonly string[] | null
}

/** `null` when the credential has no user identity (e.g. an Actions token: `403`). */
const getUser = (source: DiscoverySource, signal: AbortSignal | undefined): Promise<AuthenticatedUser | null> =>
  orForbidden(
    sourceGet(source, 'user', {}, signal).then((response) => ({
      user: parseWith(UserSchema, response.data, 'GET /user'),
      scopes: parseScopes(response.headers)
    }))
  )

interface OrgFallback {
  readonly owners: readonly DiscoveredOwner[]
  readonly truncated: boolean
  readonly warnings: readonly DiscoveryWarningCode[]
}

/** Public memberships plus organizations owning repositories this token can reach as a member. */
async function fallbackOrgs(
  source: DiscoverySource,
  login: string | null,
  signal: AbortSignal | undefined
): Promise<OrgFallback> {
  const publicOrgs =
    login === null
      ? null
      : await orForbidden(
          walkPages(source, {
            path: `users/${encodePathSegments(login)}/orgs`,
            what: 'GET /users/{u}/orgs',
            maxPages: DISCOVERY_MAX_PAGES,
            signal,
            parse: arrayOf(OrganizationSchema)
          })
        )
  const memberRepos = await orForbidden(
    walkPages(source, {
      path: 'user/repos',
      query: { affiliation: 'organization_member', ...PUSHED_DESC },
      what: 'GET /user/repos',
      maxPages: MEMBER_REPO_PAGES,
      signal,
      parse: arrayOf(RepoOrganizationSchema)
    })
  )
  const repoOwners = memberRepos === null ? [] : memberRepos.items.filter((owner) => owner !== null)
  return {
    owners: [...(publicOrgs === null ? [] : publicOrgs.items), ...repoOwners],
    truncated: publicOrgs?.truncated === true || memberRepos?.truncated === true,
    warnings: memberRepos === null ? ['pat_missing_repo_metadata'] : []
  }
}

export async function discoverPatOwners(
  source: DiscoverySource,
  signal: AbortSignal | undefined
): Promise<DiscoverOwnersResult> {
  const me = await getUser(source, signal)
  const orgs = await orForbidden(
    walkPages(source, {
      path: 'user/orgs',
      what: 'GET /user/orgs',
      maxPages: DISCOVERY_MAX_PAGES,
      signal,
      parse: arrayOf(OrganizationSchema)
    })
  )
  // `/user/orgs`: 403 without `read:org` / `user` (classic PAT); always `200 []` for a fine-grained PAT.
  const complete = orgs !== null && orgs.items.length > 0
  const fallback = complete ? null : await fallbackOrgs(source, me === null ? null : me.user.login, signal)
  const truncated = orgs?.truncated === true || fallback?.truncated === true
  const fineGrained = me !== null && me.scopes === null && !complete
  const warnings: readonly DiscoveryWarningCode[] = [
    ...(me === null ? (['user_identity_unavailable'] as const) : []),
    ...(fineGrained ? (['fine_grained_pat_orgs_limited'] as const) : []),
    ...(orgs === null && !fineGrained ? (['pat_missing_org_scope'] as const) : []),
    ...(fallback === null ? [] : fallback.warnings),
    ...(truncated ? (['owners_truncated'] as const) : [])
  ]
  const owners = [
    ...(me === null ? [] : [me.user]),
    ...(orgs === null ? [] : orgs.items),
    ...(fallback === null ? [] : fallback.owners)
  ]
  return { authMode: 'pat', owners: uniqueOwners(owners), truncated, warnings }
}

type RepoPage = DiscoveryPage<GitHubOwnerRepoItem>

export const orNotFound = <T>(work: Promise<T>): Promise<T | null> =>
  work.catch((error: unknown) => {
    if (error instanceof GitHubNotFoundError) return null
    throw error
  })

const repoListing = (path: string, query: Record<string, string>, what: string) => ({
  path,
  query: { ...query, ...PUSHED_DESC },
  what,
  parse: arrayOf(OwnerRepoItemSchema)
})

export const orgRepos = (source: DiscoverySource, owner: string, maxPages: number, signal: AbortSignal | undefined) =>
  walkPages(source, {
    ...repoListing(`orgs/${encodePathSegments(owner)}/repos`, { type: 'all' }, 'GET /orgs/{o}/repos'),
    maxPages,
    signal
  })

/** Public repositories only (GitHub ignores the credential); a 404 means the owner does not exist. */
export const publicUserRepos = (
  source: DiscoverySource,
  owner: string,
  maxPages: number,
  signal: AbortSignal | undefined
) =>
  walkPages(source, {
    ...repoListing(`users/${encodePathSegments(owner)}/repos`, { type: 'owner' }, 'GET /users/{u}/repos'),
    maxPages,
    signal
  })

const toResult = (
  owner: string,
  page: RepoPage,
  includesPrivate: boolean,
  warnings: readonly DiscoveryWarningCode[] = []
): DiscoverOwnerReposResult => ({
  owner,
  repos: page.items.filter((repo) => ownedBy(repo, owner)),
  truncated: page.truncated,
  includesPrivate,
  warnings: [...warnings, ...(page.truncated ? (['repos_truncated'] as const) : [])]
})

/** An organization listing silently omits private repositories the token cannot see, so claim only what is known. */
const canSeePrivate = (page: RepoPage): boolean =>
  page.items.some((repo) => repo.private) || page.scopes?.includes('repo') === true

export async function discoverPatOwnerRepos(
  source: DiscoverySource,
  owner: string,
  maxPages: number,
  signal: AbortSignal | undefined
): Promise<DiscoverOwnerReposResult> {
  const degraded = async () =>
    toResult(owner, await publicUserRepos(source, owner, maxPages, signal), false, ['pat_missing_repo_metadata'])

  const org = await orNotFound(orForbidden(orgRepos(source, owner, maxPages, signal)).then((page) => ({ page })))
  if (org !== null) return org.page === null ? degraded() : toResult(owner, org.page, canSeePrivate(org.page))

  // 404: a personal account. Only the authenticated user's own listing can include private repositories.
  const me = await getUser(source, signal)
  if (me === null || me.user.login.toLowerCase() !== owner.toLowerCase()) {
    return toResult(owner, await publicUserRepos(source, owner, maxPages, signal), false)
  }
  const own = await orForbidden(
    walkPages(source, {
      ...repoListing('user/repos', { affiliation: 'owner' }, 'GET /user/repos'),
      maxPages,
      signal
    })
  )
  if (own === null) return degraded()
  // A fine-grained token lists only the repositories it was granted, so `scopes === null` is judged by content.
  return toResult(owner, own, canSeePrivate(own))
}
