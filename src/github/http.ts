import { z } from 'zod'
import {
  BlogwriterError,
  GitHubUnprocessableError,
  InvariantViolationError,
  NonRetryableError,
  RateLimitError
} from '@/errors'
import {
  BranchAlreadyExistsError,
  GitHubAuthError,
  GitHubNotFoundError,
  GitHubTransientError,
  PullRequestAlreadyExistsError
} from '@/github/github-errors'

export const GITHUB_API_BASE_URL = 'https://api.github.com'
export const GITHUB_API_VERSION = '2022-11-28'
export const GITHUB_USER_AGENT = 'blogwriter/1.0'
/** Cooldown applied when GitHub signals a (secondary) rate limit without usable headers. */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000
const MIN_RATE_LIMIT_DELAY_MS = 1000
const MAX_ERROR_DETAIL_CHARS = 500
const SECONDARY_RATE_LIMIT = /secondary rate limit|abuse detection|api rate limit exceeded/i

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
export type QueryValue = string | number | undefined

export interface RawGitHubResponse {
  readonly status: number
  readonly headers: Headers
  readonly text: string
}

export interface RawGitHubRequest {
  readonly method: HttpMethod
  readonly url: string
  /** Full `Authorization` header value (`Bearer <token|jwt>`). */
  readonly authorization: string
  readonly body?: unknown
  /** Caller cancellation (e.g. a job deadline). Combined with the per-request timeout. */
  readonly signal?: AbortSignal | undefined
}

const hasControlChar = (segment: string): boolean =>
  [...segment].some((char) => {
    const code = char.charCodeAt(0)
    return code < 0x20 || code === 0x7f
  })

/**
 * Splits every part on `/`, validates each segment (rejecting empty, `.`, `..`, NUL and control chars) and
 * percent-encodes it exactly once.
 */
export function encodePathSegments(...parts: readonly (string | number)[]): string {
  return parts
    .flatMap((part) => String(part).split('/'))
    .map((segment) => {
      if (segment === '' || segment === '.' || segment === '..' || hasControlChar(segment)) {
        throw new InvariantViolationError(`Unsafe GitHub path segment: ${JSON.stringify(segment)}`)
      }
      return encodeURIComponent(segment)
    })
    .join('/')
}

export function buildGitHubUrl(baseUrl: string, path: string, query?: Readonly<Record<string, QueryValue>>): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/${path}`)
  const entries = query === undefined ? [] : Object.entries(query)
  entries.forEach(([key, value]) => {
    if (value !== undefined) url.searchParams.set(key, String(value))
  })
  return url.toString()
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The slice of `fetch` the GitHub transport uses (structural, so Workers/Bun/test fakes all fit). */
export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Performs one HTTP exchange. Network failures and timeouts become retryable `GitHubTransientError`. */
export async function sendGitHubRequest(
  fetchImpl: FetchFn,
  timeoutMs: number,
  request: RawGitHubRequest
): Promise<RawGitHubResponse> {
  request.signal?.throwIfAborted()
  const hasBody = request.body !== undefined
  const timeout = AbortSignal.timeout(timeoutMs)
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': GITHUB_USER_AGENT,
    Authorization: request.authorization,
    ...(hasBody ? { 'Content-Type': 'application/json' } : {})
  }
  try {
    const response = await fetchImpl(request.url, {
      method: request.method,
      headers,
      body: hasBody ? JSON.stringify(request.body) : undefined,
      signal: request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout])
    })
    const text = await response.text()
    return { status: response.status, headers: response.headers, text }
  } catch (error) {
    // Caller cancellation surfaces its own reason (e.g. LeaseLostError / JOB_TIMEOUT), never a transient error.
    if (request.signal?.aborted === true) request.signal.throwIfAborted()
    if (error instanceof BlogwriterError) throw error
    const where = `${request.method} ${new URL(request.url).pathname}`
    throw new GitHubTransientError(`GitHub request ${where} failed: ${errorText(error)}`, { cause: error })
  }
}

/** Parses a JSON body (`null` for empty bodies); malformed JSON is a retryable transport failure. */
export function parseJsonBody(text: string, what: string): unknown {
  if (text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new GitHubTransientError(`Malformed JSON from GitHub (${what})`, { cause: error })
  }
}

/** Validates an untrusted GitHub payload; schema drift is treated as a retryable transport anomaly. */
export function parseWith<T>(schema: z.ZodType<T>, data: unknown, what: string): T {
  const result = schema.safeParse(data)
  if (result.success) return result.data
  const detail = result.error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    .join('; ')
  throw new GitHubTransientError(`Unexpected GitHub response for ${what}: ${detail}`)
}

const parseRetryAfterMs = (value: string | null, nowMs: number): number | null => {
  if (value === null || value.trim() === '') return null
  if (/^\d+$/.test(value.trim())) return Math.max(MIN_RATE_LIMIT_DELAY_MS, Number(value.trim()) * 1000)
  const at = Date.parse(value)
  return Number.isFinite(at) ? Math.max(MIN_RATE_LIMIT_DELAY_MS, at - nowMs) : null
}

/**
 * Rate-limit detection for 403/429, checked BEFORE any auth classification:
 * `Retry-After`, then `X-RateLimit-Remaining: 0` + `X-RateLimit-Reset`, then 429 / secondary-limit body text
 * (default 60s). Returns `null` when the response is not a rate limit.
 */
export function rateLimitDelayMs(status: number, headers: Headers, bodyText: string, nowMs: number): number | null {
  if (status !== 403 && status !== 429) return null
  const retryAfter = parseRetryAfterMs(headers.get('retry-after'), nowMs)
  if (retryAfter !== null) return retryAfter
  if (headers.get('x-ratelimit-remaining') === '0') {
    const resetSeconds = Number(headers.get('x-ratelimit-reset'))
    return Number.isFinite(resetSeconds) && resetSeconds > 0
      ? Math.max(MIN_RATE_LIMIT_DELAY_MS, resetSeconds * 1000 - nowMs)
      : DEFAULT_RATE_LIMIT_COOLDOWN_MS
  }
  if (status === 429 || SECONDARY_RATE_LIMIT.test(bodyText)) return DEFAULT_RATE_LIMIT_COOLDOWN_MS
  return null
}

const ErrorDetailText = z.string().describe('GitHub error detail text; may be empty')

const ErrorBodySchema = z.object({
  message: ErrorDetailText.optional(),
  errors: z
    .array(
      z.union([ErrorDetailText, z.object({ message: ErrorDetailText.optional(), code: ErrorDetailText.optional() })])
    )
    .default([])
})

/** Extracts `message` plus nested `errors[].message` from a GitHub error body (falls back to raw text). */
export function extractErrorMessage(bodyText: string): string {
  const parsed = ((): unknown => {
    try {
      return JSON.parse(bodyText)
    } catch {
      return null
    }
  })()
  const result = ErrorBodySchema.safeParse(parsed)
  if (!result.success) return bodyText.slice(0, MAX_ERROR_DETAIL_CHARS)
  const nested = result.data.errors.flatMap((entry) => {
    if (typeof entry === 'string') return [entry]
    return entry.message === undefined ? [] : [entry.message]
  })
  const top = result.data.message === undefined ? [] : [result.data.message]
  return [...top, ...nested].join(' | ').slice(0, MAX_ERROR_DETAIL_CHARS)
}

export interface HttpErrorContext {
  readonly method: HttpMethod
  readonly path: string
  readonly response: RawGitHubResponse
  readonly nowMs: number
}

/** Maps a non-success response to the typed error hierarchy (rate limits first, then status classes). */
export function toGitHubHttpError(context: HttpErrorContext): BlogwriterError {
  const { status, headers, text } = context.response
  const route = `${context.method} /${context.path.split('?')[0]}`
  const delay = rateLimitDelayMs(status, headers, text, context.nowMs)
  if (delay !== null) return new RateLimitError(delay, `GitHub rate limit on ${route} (HTTP ${status})`)
  const message = extractErrorMessage(text)
  const where = `${route} -> HTTP ${status}: ${message}`
  if (status === 401 || status === 403) return new GitHubAuthError(status, where)
  if (status === 404) return new GitHubNotFoundError(where)
  if (status === 422) {
    if (/reference already exists/i.test(message)) return new BranchAlreadyExistsError(where, text)
    if (/a pull request already exists/i.test(message)) return new PullRequestAlreadyExistsError(where, text)
    return new GitHubUnprocessableError(where, text)
  }
  if (status === 408 || status >= 500) return new GitHubTransientError(where)
  return new NonRetryableError(`GITHUB_HTTP_${status}`, where)
}

export const isSuccessStatus = (status: number): boolean => status >= 200 && status < 300
