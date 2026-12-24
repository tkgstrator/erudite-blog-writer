import { z } from 'zod'
import type { Clock } from '@/clock'
import { GitHubAuthError, GitHubNotFoundError } from '@/github/github-errors'
import { encodePathSegments, type HttpMethod, parseWith } from '@/github/http'

/** GitHub App installations (App JWT) and metadata-only installation tokens used by repository discovery. */

export interface AppInstallation {
  readonly id: number
  readonly login: string
  readonly type: 'User' | 'Organization'
  readonly avatarUrl: string | null
  readonly repositorySelection: 'all' | 'selected'
}

export interface AppInstallationsPage {
  /** Active (non-suspended) installations on users and organizations. */
  readonly installations: readonly AppInstallation[]
  readonly truncated: boolean
  /** `GITHUB_APP_INSTALLATION_ID` is set, so only that installation is visible. */
  readonly pinned: boolean
}

export interface ListAppInstallationsOptions {
  readonly maxPages?: number
  readonly signal?: AbortSignal | undefined
}

/** App-mode extras of `GitHubAuthProvider` (absent in PAT mode). */
export interface AppInstallationApi {
  readonly listAppInstallations: (options?: ListAppInstallationsOptions) => Promise<AppInstallationsPage>
  /** `metadata: read` token covering every repository granted to the installation. */
  readonly getInstallationMetadataToken: (installationId: number, signal?: AbortSignal) => Promise<string>
  readonly invalidateInstallationMetadataToken: (installationId: number) => void
}

export type AuthRequester = (
  method: HttpMethod,
  path: string,
  authorization: string,
  body?: unknown,
  signal?: AbortSignal
) => Promise<unknown>

export interface CachedToken {
  readonly token: string
  readonly expiresAtMs: number
}

export const DISCOVERY_MAX_PAGES = 3
const PER_PAGE = 100
export const METADATA_TOKEN_PERMISSIONS = { metadata: 'read' } as const

/** `account` is a user / organization, or an enterprise (which has no `login` / `type` and is skipped). */
const InstallationSchema = z
  .object({
    id: z.number().int().positive(),
    account: z
      .object({
        login: z.string().nonempty().optional(),
        type: z.string().nonempty().optional(),
        avatar_url: z.string().nonempty().nullable().optional()
      })
      .nullable(),
    repository_selection: z.enum(['all', 'selected']),
    suspended_at: z.string().nonempty().nullable().optional()
  })
  .transform((raw): AppInstallation | null => {
    const { account } = raw
    if (account === null || account.login === undefined) return null
    if (raw.suspended_at !== undefined && raw.suspended_at !== null) return null
    if (account.type !== 'User' && account.type !== 'Organization') return null
    return {
      id: raw.id,
      login: account.login,
      type: account.type,
      avatarUrl: account.avatar_url === undefined ? null : account.avatar_url,
      repositorySelection: raw.repository_selection
    }
  })

export interface AppInstallationApiDeps {
  readonly installationId: number | undefined
  readonly clock: Clock
  readonly request: AuthRequester
  readonly appBearer: () => string
  readonly mint: (installationId: number, body: unknown, signal?: AbortSignal) => Promise<CachedToken>
  readonly refreshMarginMs: number
}

export function createAppInstallationApi(deps: AppInstallationApiDeps): AppInstallationApi {
  const tokens = new Map<number, CachedToken>()

  const getPinned = async (id: number, signal: AbortSignal | undefined): Promise<AppInstallationsPage> => {
    const path = `app/installations/${encodePathSegments(id)}`
    const raw = await deps.request('GET', path, deps.appBearer(), undefined, signal).catch((error: unknown) => {
      // A wrong GITHUB_APP_INSTALLATION_ID is a credential problem, not an unknown owner.
      if (error instanceof GitHubNotFoundError) throw new GitHubAuthError(404, error.message, { cause: error })
      throw error
    })
    const installation = parseWith(InstallationSchema, raw, 'GET /app/installations/{id}')
    return { installations: installation === null ? [] : [installation], truncated: false, pinned: true }
  }

  const listAll = async (maxPages: number, signal: AbortSignal | undefined): Promise<AppInstallationsPage> => {
    const schema = z.array(InstallationSchema)
    const walk = async (page: number, acc: readonly AppInstallation[]): Promise<AppInstallationsPage> => {
      if (page > maxPages) return { installations: acc, truncated: true, pinned: false }
      const path = `app/installations?per_page=${PER_PAGE}&page=${page}`
      const raw = await deps.request('GET', path, deps.appBearer(), undefined, signal)
      const batch = parseWith(schema, raw, 'GET /app/installations')
      const installations = [...acc, ...batch.filter((item) => item !== null)]
      return batch.length < PER_PAGE
        ? { installations, truncated: false, pinned: false }
        : walk(page + 1, installations)
    }
    return walk(1, [])
  }

  return {
    listAppInstallations: ({ maxPages, signal } = {}) =>
      deps.installationId === undefined
        ? listAll(maxPages === undefined ? DISCOVERY_MAX_PAGES : maxPages, signal)
        : getPinned(deps.installationId, signal),
    getInstallationMetadataToken: async (installationId, signal) => {
      const cached = tokens.get(installationId)
      if (cached !== undefined && cached.expiresAtMs - deps.clock.nowMs() > deps.refreshMarginMs) return cached.token
      const fresh = await deps.mint(installationId, { permissions: METADATA_TOKEN_PERMISSIONS }, signal)
      tokens.set(installationId, fresh)
      return fresh.token
    },
    invalidateInstallationMetadataToken: (installationId) => {
      tokens.delete(installationId)
    }
  }
}
