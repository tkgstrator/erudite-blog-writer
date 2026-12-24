import { z } from 'zod'
import type { Clock } from '@/clock'
import { RateLimitError } from '@/errors'
import type { GitHubAuthProvider } from '@/github/auth'
import {
  buildGitHubUrl,
  type FetchFn,
  type HttpMethod,
  isSuccessStatus,
  parseJsonBody,
  parseWith,
  type QueryValue,
  sendGitHubRequest,
  toGitHubHttpError
} from '@/github/http'
import type { Logger } from '@/logger'
import type { GitHubScope } from '@/types'

export interface GitHubRequest {
  readonly method: HttpMethod
  /** Already-encoded path relative to the API root (see `encodePathSegments`). */
  readonly path: string
  readonly query?: Readonly<Record<string, QueryValue>>
  readonly body?: unknown
  /** Repository whose credential authorizes this call. */
  readonly owner: string
  readonly repo: string
  readonly scope: GitHubScope
  /** Non-2xx statuses returned to the caller as typed outcomes instead of thrown (e.g. `[404]`). */
  readonly expectedStatuses?: readonly number[]
  /** Caller cancellation; combined with the transport-level signal. */
  readonly signal?: AbortSignal | undefined
}

export interface GitHubResponse {
  readonly status: number
  readonly headers: Headers
  readonly data: unknown
}

export interface GitHubTransport {
  request(request: GitHubRequest): Promise<GitHubResponse>
  /** Records a rate limit signalled outside HTTP status codes (e.g. GraphQL `RATE_LIMITED`). */
  noteRateLimit(scope: GitHubScope, retryAfterMs: number): void
  cooldownRemainingMs(scope: GitHubScope): number
}

export interface GitHubTransportDeps {
  readonly auth: GitHubAuthProvider
  readonly clock: Clock
  readonly fetchImpl: FetchFn
  readonly timeoutMs: number
  readonly baseUrl: string
  readonly logger?: Logger
  /** Transport-wide cancellation (e.g. the 12-minute job deadline). */
  readonly signal?: AbortSignal | undefined
}

const mergeSignals = (...signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined => {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (present.length <= 1) return present[0]
  return AbortSignal.any(present)
}

/**
 * Authenticated GitHub transport:
 * - shared per-scope rate-limit cooldown (requests during a cooldown fail fast with `RateLimitError`);
 * - a single token invalidation + retry on HTTP 401, then a permanent `GitHubAuthError`.
 */
export function createGitHubTransport(deps: GitHubTransportDeps): GitHubTransport {
  const cooldownUntil = new Map<GitHubScope, number>()

  const cooldownRemainingMs = (scope: GitHubScope): number => {
    const until = cooldownUntil.get(scope)
    return until === undefined ? 0 : Math.max(0, until - deps.clock.nowMs())
  }

  const noteRateLimit = (scope: GitHubScope, retryAfterMs: number): void => {
    const until = deps.clock.nowMs() + retryAfterMs
    const current = cooldownUntil.get(scope)
    cooldownUntil.set(scope, current === undefined ? until : Math.max(current, until))
    deps.logger?.warn('GitHub rate limit cooldown engaged', { scope, retryAfterMs })
  }

  const attempt = async (request: GitHubRequest, isRetry: boolean): Promise<GitHubResponse> => {
    const signal = mergeSignals(deps.signal, request.signal)
    signal?.throwIfAborted()
    const remaining = cooldownRemainingMs(request.scope)
    if (remaining > 0) throw new RateLimitError(remaining, `GitHub ${request.scope} credential is cooling down`)
    const token = await deps.auth.getToken(request.owner, request.repo, request.scope)
    signal?.throwIfAborted()
    const url = buildGitHubUrl(deps.baseUrl, request.path, request.query)
    const response = await sendGitHubRequest(deps.fetchImpl, deps.timeoutMs, {
      method: request.method,
      url,
      authorization: `Bearer ${token}`,
      body: request.body,
      signal
    })
    if (response.status === 401 && !isRetry) {
      deps.auth.invalidateToken(request.owner, request.repo, request.scope)
      return attempt(request, true)
    }
    const expected = request.expectedStatuses === undefined ? [] : request.expectedStatuses
    if (isSuccessStatus(response.status) || expected.includes(response.status)) {
      const data = parseJsonBody(response.text, `${request.method} /${request.path}`)
      return { status: response.status, headers: response.headers, data }
    }
    const error = toGitHubHttpError({
      method: request.method,
      path: request.path,
      response,
      nowMs: deps.clock.nowMs()
    })
    if (error instanceof RateLimitError) noteRateLimit(request.scope, error.retryAfterMs)
    throw error
  }

  return { request: (request) => attempt(request, false), noteRateLimit, cooldownRemainingMs }
}

export interface PageResult<T> {
  readonly items: readonly T[]
  /** `true` when `maxPages` full pages were read (more results may exist). */
  readonly truncated: boolean
}

export interface PaginateOptions {
  readonly maxPages: number
  readonly perPage?: number
  readonly what: string
}

/** Page-number pagination (`per_page`/`page`), stopping at the first short page or after `maxPages`. */
export async function paginate<T>(
  transport: GitHubTransport,
  request: GitHubRequest,
  itemSchema: z.ZodType<T>,
  options: PaginateOptions
): Promise<PageResult<T>> {
  const perPage = options.perPage === undefined ? 100 : options.perPage
  const pageSchema = z.array(itemSchema)
  const fetchPage = async (page: number, acc: readonly T[]): Promise<PageResult<T>> => {
    request.signal?.throwIfAborted()
    if (page > options.maxPages) return { items: acc, truncated: true }
    const query = { ...request.query, per_page: perPage, page }
    const response = await transport.request({ ...request, query })
    const batch = parseWith(pageSchema, response.data, options.what)
    const items = [...acc, ...batch]
    return batch.length < perPage ? { items, truncated: false } : fetchPage(page + 1, items)
  }
  return fetchPage(1, [])
}
