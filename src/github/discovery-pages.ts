import { z } from 'zod'
import type { DiscoveredOwner, GitHubOwnerRepoItem } from '@/github/client-types'
import { GitHubAuthError } from '@/github/github-errors'
import { parseWith, type QueryValue } from '@/github/http'
import type { GitHubTransport } from '@/github/transport'

/** Shared page walk, payload schemas and result helpers of the GitHub discovery modes. */

const PER_PAGE = 100

export interface DiscoverySource {
  readonly transport: GitHubTransport
  /** Repository naming the credential (PAT and installation transports ignore it). */
  readonly credential: { readonly owner: string; readonly repo: string }
}

export interface DiscoveryListing<T> {
  readonly path: string
  readonly query?: Readonly<Record<string, QueryValue>>
  readonly what: string
  readonly maxPages: number
  readonly signal: AbortSignal | undefined
  readonly parse: (data: unknown, what: string) => readonly T[]
}

export interface DiscoveryPage<T> {
  readonly items: readonly T[]
  readonly truncated: boolean
  /** Classic PAT scopes (`X-OAuth-Scopes`); `null` when GitHub sent no such header. */
  readonly scopes: readonly string[] | null
}

/** Classic PATs answer with `X-OAuth-Scopes` (possibly empty); other token kinds omit the header. */
export const parseScopes = (headers: Headers): readonly string[] | null => {
  const raw = headers.get('x-oauth-scopes')
  if (raw === null) return null
  return raw
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope !== '')
}

/** Every call carries the SOURCE scope: the blog token never lists owners or repositories. */
export const sourceGet = (
  source: DiscoverySource,
  path: string,
  query: Readonly<Record<string, QueryValue>>,
  signal: AbortSignal | undefined
) => source.transport.request({ method: 'GET', path, query, scope: 'source', signal, ...source.credential })

/** Page walk stopping at the first short page or after `maxPages` full ones (`truncated`). */
export async function walkPages<T>(source: DiscoverySource, listing: DiscoveryListing<T>): Promise<DiscoveryPage<T>> {
  const walk = async (page: number, acc: readonly T[]): Promise<DiscoveryPage<T>> => {
    const query = { ...listing.query, per_page: PER_PAGE, page }
    const response = await sourceGet(source, listing.path, query, listing.signal)
    const batch = listing.parse(response.data, listing.what)
    const items = [...acc, ...batch]
    const more = batch.length >= PER_PAGE
    if (more && page < listing.maxPages) return walk(page + 1, items)
    return { items, truncated: more, scopes: parseScopes(response.headers) }
  }
  return walk(1, [])
}

export const arrayOf =
  <T>(schema: z.ZodType<T>) =>
  (data: unknown, what: string): readonly T[] =>
    parseWith(z.array(schema), data, what)

const AccountRaw = z.object({
  login: z.string().nonempty(),
  type: z.string().nonempty().optional(),
  avatar_url: z.string().nonempty().nullable().optional()
})
const avatarOf = (raw: z.infer<typeof AccountRaw>): string | null =>
  raw.avatar_url === undefined ? null : raw.avatar_url

export const UserSchema: z.ZodType<DiscoveredOwner> = AccountRaw.transform((raw) => ({
  login: raw.login,
  type: 'User' as const,
  avatarUrl: avatarOf(raw)
}))

export const OrganizationSchema: z.ZodType<DiscoveredOwner> = AccountRaw.transform((raw) => ({
  login: raw.login,
  type: 'Organization' as const,
  avatarUrl: avatarOf(raw)
}))

/** Owner of a repository item; `null` unless it is an organization. */
export const RepoOrganizationSchema: z.ZodType<DiscoveredOwner | null> = z
  .object({ owner: AccountRaw })
  .transform(({ owner }) =>
    owner.type === 'Organization'
      ? { login: owner.login, type: 'Organization' as const, avatarUrl: avatarOf(owner) }
      : null
  )

export const uniqueOwners = (owners: readonly DiscoveredOwner[]): readonly DiscoveredOwner[] => {
  const byLogin = new Map<string, DiscoveredOwner>()
  for (const owner of owners) {
    const key = owner.login.toLowerCase()
    if (!byLogin.has(key)) byLogin.set(key, owner)
  }
  return [...byLogin.values()]
}

const pushedOrder = (repo: GitHubOwnerRepoItem): number => (repo.pushedAtMs === null ? -1 : repo.pushedAtMs)
export const byPushedDesc = (a: GitHubOwnerRepoItem, b: GitHubOwnerRepoItem): number => pushedOrder(b) - pushedOrder(a)

/** A permission-style 403 that has a documented fallback (401 and rate limits always propagate). */
export const isForbidden = (error: unknown): boolean => error instanceof GitHubAuthError && error.status === 403

/** `null` when the call is forbidden for this credential; every other failure propagates. */
export const orForbidden = <T>(work: Promise<T>): Promise<T | null> =>
  work.catch((error: unknown) => {
    if (isForbidden(error)) return null
    throw error
  })
