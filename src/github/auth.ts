import { z } from 'zod'
import { type Clock, parseIsoToEpochMs } from '@/clock'
import type { AppConfig, GitHubAuthConfig } from '@/config-core'
import {
  type AppInstallationApi,
  type AuthRequester,
  type CachedToken,
  createAppInstallationApi
} from '@/github/app-installations'
import { createAppJwt } from '@/github/app-jwt'
import { GitHubTransientError } from '@/github/github-errors'
import {
  buildGitHubUrl,
  encodePathSegments,
  type FetchFn,
  GITHUB_API_BASE_URL,
  isSuccessStatus,
  parseJsonBody,
  parseWith,
  sendGitHubRequest,
  toGitHubHttpError
} from '@/github/http'
import type { ActorIdentity, GitHubScope } from '@/types'

/** The App installation methods exist only in App mode (their absence marks PAT mode). */
export interface GitHubAuthProvider extends Partial<AppInstallationApi> {
  getToken(owner: string, repo: string, scope: GitHubScope): Promise<string>
  /** Drops cached credentials for `(owner/repo, scope)` so the next `getToken` mints a fresh one (401 retry). */
  invalidateToken(owner: string, repo: string, scope: GitHubScope): void
  getActorIdentity(): Promise<ActorIdentity>
  /** Alias of `getActorIdentity()` (`<slug>[bot]` in App mode, `GET /user` login in PAT mode). */
  getBotActor(): Promise<ActorIdentity>
}

export interface GitHubAuthOptions {
  readonly baseUrl?: string
}

/** Refresh installation tokens proactively when fewer than 5 minutes remain. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000

export const SOURCE_TOKEN_PERMISSIONS = { contents: 'read', pull_requests: 'read', metadata: 'read' } as const
export const BLOG_TOKEN_PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  metadata: 'read'
} as const

export const actorLogin = (actor: ActorIdentity): string => (actor.kind === 'app' ? actor.botLogin : actor.login)

const UserSchema = z.object({ id: z.number().int(), login: z.string().nonempty() })
const AppSchema = z.object({ id: z.number().int(), slug: z.string().nonempty() })
const InstallationSchema = z.object({ id: z.number().int().positive() })
const AccessTokenSchema = z.object({ token: z.string().nonempty(), expires_at: z.string().nonempty() })

const repoKey = (owner: string, repo: string): string => `${owner.toLowerCase()}/${repo.toLowerCase()}`

/** Memoizes a promise-returning thunk; a rejected attempt is forgotten so the next call retries. */
const memoizeAsync = <T>(thunk: () => Promise<T>): (() => Promise<T>) => {
  const state: { pending: Promise<T> | null } = { pending: null }
  return () => {
    if (state.pending !== null) return state.pending
    const pending = thunk()
    state.pending = pending
    pending.catch(() => {
      if (state.pending === pending) state.pending = null
    })
    return pending
  }
}

/** Coalesces concurrent loads per key; failures are evicted. */
const singleFlight = <T>(map: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
  const existing = map.get(key)
  if (existing !== undefined) return existing
  const pending = load()
  map.set(key, pending)
  pending.catch(() => {
    if (map.get(key) === pending) map.delete(key)
  })
  return pending
}

const createRequester = (clock: Clock, fetchImpl: FetchFn, timeoutMs: number, baseUrl: string): AuthRequester => {
  return async (method, path, authorization, body, signal) => {
    const url = buildGitHubUrl(baseUrl, path)
    const response = await sendGitHubRequest(fetchImpl, timeoutMs, { method, url, authorization, body, signal })
    if (!isSuccessStatus(response.status)) {
      throw toGitHubHttpError({ method, path, response, nowMs: clock.nowMs() })
    }
    return parseJsonBody(response.text, `${method} /${path}`)
  }
}

const createPatProvider = (
  auth: Extract<GitHubAuthConfig, { mode: 'pat' }>,
  request: AuthRequester
): GitHubAuthProvider => {
  const tokenFor = (scope: GitHubScope): string => (scope === 'blog' ? auth.blogToken : auth.sourceToken)
  const actor = memoizeAsync(async (): Promise<ActorIdentity> => {
    const user = parseWith(UserSchema, await request('GET', 'user', `Bearer ${auth.blogToken}`), 'GET /user')
    return { kind: 'user', id: user.id, login: user.login }
  })
  return {
    getToken: async (_owner, _repo, scope) => tokenFor(scope),
    invalidateToken: () => undefined,
    getActorIdentity: actor,
    getBotActor: actor
  }
}

const createAppProvider = (
  auth: Extract<GitHubAuthConfig, { mode: 'app' }>,
  clock: Clock,
  request: AuthRequester
): GitHubAuthProvider => {
  const installations = new Map<string, Promise<number>>()
  const tokens = new Map<string, CachedToken>()
  const inflight = new Map<string, Promise<CachedToken>>()
  const appBearer = (): string => `Bearer ${createAppJwt(auth.appId, auth.privateKeyPem, clock.nowMs())}`

  const configuredInstallation = (scope: GitHubScope): number | undefined =>
    scope === 'blog' && auth.blogInstallationId !== undefined ? auth.blogInstallationId : auth.installationId

  const resolveInstallationId = (owner: string, repo: string, scope: GitHubScope): Promise<number> => {
    const configured = configuredInstallation(scope)
    if (configured !== undefined) return Promise.resolve(configured)
    return singleFlight(installations, repoKey(owner, repo), async () => {
      const path = `repos/${encodePathSegments(owner, repo)}/installation`
      return parseWith(InstallationSchema, await request('GET', path, appBearer()), `GET /${path}`).id
    })
  }

  const mint = async (installationId: number, body: unknown, signal?: AbortSignal): Promise<CachedToken> => {
    const path = `app/installations/${encodePathSegments(installationId)}/access_tokens`
    const raw = await request('POST', path, appBearer(), body, signal)
    const parsed = parseWith(AccessTokenSchema, raw, 'POST /app/installations/{id}/access_tokens')
    const expiresAtMs = ((): number => {
      try {
        return parseIsoToEpochMs(parsed.expires_at)
      } catch (error) {
        throw new GitHubTransientError('Installation token has an invalid expires_at', { cause: error })
      }
    })()
    return { token: parsed.token, expiresAtMs }
  }

  const mintToken = (installationId: number, repo: string, scope: GitHubScope): Promise<CachedToken> => {
    const permissions = scope === 'blog' ? BLOG_TOKEN_PERMISSIONS : SOURCE_TOKEN_PERMISSIONS
    return mint(installationId, { repositories: [repo], permissions })
  }

  const getToken = async (owner: string, repo: string, scope: GitHubScope): Promise<string> => {
    const installationId = await resolveInstallationId(owner, repo, scope)
    const key = `${installationId}:${repoKey(owner, repo)}:${scope}`
    const cached = tokens.get(key)
    if (cached !== undefined && cached.expiresAtMs - clock.nowMs() > TOKEN_REFRESH_MARGIN_MS) return cached.token
    const pending = inflight.get(key)
    if (pending !== undefined) return (await pending).token
    const minting = mintToken(installationId, repo, scope)
      .then((fresh) => {
        tokens.set(key, fresh)
        return fresh
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, minting)
    return (await minting).token
  }

  const invalidateToken = (owner: string, repo: string, scope: GitHubScope): void => {
    const suffix = `:${repoKey(owner, repo)}:${scope}`
    for (const key of [...tokens.keys()]) {
      if (key.endsWith(suffix)) tokens.delete(key)
    }
    if (configuredInstallation(scope) === undefined) installations.delete(repoKey(owner, repo))
  }

  const actor = memoizeAsync(async (): Promise<ActorIdentity> => {
    const app = parseWith(AppSchema, await request('GET', 'app', appBearer()), 'GET /app')
    return { kind: 'app', appId: app.id, botLogin: `${app.slug}[bot]` }
  })

  const installationApi = createAppInstallationApi({
    installationId: auth.installationId,
    clock,
    request,
    appBearer,
    mint,
    refreshMarginMs: TOKEN_REFRESH_MARGIN_MS
  })
  return { getToken, invalidateToken, getActorIdentity: actor, getBotActor: actor, ...installationApi }
}

/**
 * PAT mode: `GITHUB_TOKEN` for source repos, `BLOG_GITHUB_TOKEN ?? GITHUB_TOKEN` for the blog repo.
 * App mode: RS256 App JWT -> per-repo installation -> repository-scoped, minimal-permission installation tokens
 * cached per `(installationId, owner/repo, scope)` with single-flight minting.
 */
export function createGitHubAuthProvider(
  config: Pick<AppConfig, 'github'>,
  clock: Clock,
  fetchImpl: FetchFn = globalThis.fetch,
  options: GitHubAuthOptions = {}
): GitHubAuthProvider {
  const baseUrl = options.baseUrl === undefined ? GITHUB_API_BASE_URL : options.baseUrl
  const request = createRequester(clock, fetchImpl, config.github.timeoutMs, baseUrl)
  const auth = config.github.auth
  return auth.mode === 'pat' ? createPatProvider(auth, request) : createAppProvider(auth, clock, request)
}
