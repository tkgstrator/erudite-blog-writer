import { createHash, timingSafeEqual } from 'node:crypto'
import type { MiddlewareHandler } from 'hono'
import type { AppConfig } from '@/config-core'

/**
 * Admin API guard for `/api` and `/api/*` (mounted BEFORE every sub-route, including unknown paths).
 * - Fail-closed: no configured `ADMIN_API_TOKEN` => `503 admin_api_disabled`.
 * - `Authorization: Bearer <token>` only (no cookies / query strings); SHA-256 digests compared in constant time,
 *   so neither the token value nor its length leaks through timing.
 * - Every response carries `Cache-Control: no-store` and `Vary: Authorization`. Deliberately NO CORS.
 */

const BEARER_PATTERN = /^Bearer ([\x21-\x7e]{1,4096})$/

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store', Vary: 'Authorization' } as const

const sha256 = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** Extracts the bearer token, or `null` for a missing/malformed header. */
export function extractBearerToken(header: string | null | undefined): string | null {
  if (typeof header !== 'string') return null
  const match = BEARER_PATTERN.exec(header.trim())
  const token = match === null ? undefined : match[1]
  return token === undefined ? null : token
}

/** Constant-time token check over fixed-length (32-byte) digests. */
export function isAdminTokenValid(provided: string | null, configured: string): boolean {
  const expected = sha256(configured)
  const actual = sha256(provided === null ? '' : provided)
  return timingSafeEqual(actual, expected) && provided !== null
}

const applyNoStore = (headers: Headers): void => {
  headers.set('Cache-Control', 'no-store')
  const vary = headers.get('Vary')
  if (!(vary === null ? '' : vary).toLowerCase().includes('authorization')) headers.append('Vary', 'Authorization')
}

export function createAdminAuthMiddleware(config: AppConfig): MiddlewareHandler {
  const configured = config.admin.token
  return async (c, next) => {
    if (configured === undefined || configured === '') {
      return c.json({ ok: false, error: 'admin_api_disabled' }, 503, NO_STORE_HEADERS)
    }
    if (!isAdminTokenValid(extractBearerToken(c.req.header('authorization')), configured)) {
      return c.json({ ok: false, error: 'unauthorized' }, 401, { ...NO_STORE_HEADERS, 'WWW-Authenticate': 'Bearer' })
    }
    c.header('Cache-Control', 'no-store')
    c.header('Vary', 'Authorization')
    await next()
    applyNoStore(c.res.headers)
    return undefined
  }
}
