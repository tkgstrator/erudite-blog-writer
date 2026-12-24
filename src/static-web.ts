import { existsSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { MiddlewareHandler } from 'hono'

/** Paths owned by the API/webhook/health routes: the static layer never touches them. */
const RESERVED_PREFIXES: readonly string[] = ['/api', '/webhooks', '/healthz']

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'"
].join('; ')

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer'
}
/** Double-encoded traversal leftovers (`%252e` -> `%2e`) are rejected outright after the single decode. */
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/i

const isReservedPath = (pathname: string): boolean =>
  RESERVED_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))

const badRequest = (): Response =>
  new Response('Bad Request', {
    status: 400,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS }
  })

/** Decodes the pathname exactly once; `null` means malformed or unsafe. */
const decodePathSegments = (pathname: string): readonly string[] | null => {
  const decoded = tryDecode(pathname)
  if (decoded === null || !decoded.startsWith('/')) return null
  if (decoded.includes('\0') || decoded.includes('\\') || ENCODED_TRAVERSAL.test(decoded)) return null
  const segments = decoded.split('/').filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === '.' || segment === '..')) return null
  return segments
}

const tryDecode = (value: string): string | null => {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

const hasFileExtension = (segments: readonly string[]): boolean => {
  const last = segments.at(-1)
  return last?.includes('.') === true
}

const isRegularFile = (path: string): boolean => {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

const toResponse = (method: string, realPath: string, isIndex: boolean, isAsset: boolean): Response => {
  const file = Bun.file(realPath)
  const contentType = file.type || 'application/octet-stream'
  const headers = new Headers(SECURITY_HEADERS)
  headers.set('Content-Type', contentType)
  headers.set('Content-Length', String(file.size))
  headers.set('Cache-Control', isAsset ? IMMUTABLE_CACHE : 'no-cache')
  if (isIndex || contentType.startsWith('text/html')) headers.set('Content-Security-Policy', CSP)
  return new Response(method === 'HEAD' ? null : file, { status: 200, headers })
}

/**
 * Hardened static file + SPA fallback middleware for the built web UI (`dist/web`).
 * Falls through (`next()`) for anything it does not serve, so the core app's JSON 404 still applies. It is a
 * silent no-op when the directory does not exist (e.g. `bun run dev` before `bun run build:web`).
 */
export function createStaticWebMiddleware(rootDir: string): MiddlewareHandler {
  const cache: { canonicalRoot: string | null } = { canonicalRoot: null }
  const resolveRoot = (): string | null => {
    if (cache.canonicalRoot !== null) return cache.canonicalRoot
    if (!existsSync(rootDir)) return null
    try {
      cache.canonicalRoot = realpathSync(rootDir)
    } catch {
      return null
    }
    return cache.canonicalRoot
  }

  /** Resolves a candidate to a canonical, root-contained regular file, or `null`. */
  const resolveFile = (canonicalRoot: string, segments: readonly string[]): string | null => {
    const candidate = join(canonicalRoot, ...segments)
    if (!existsSync(candidate) || !isRegularFile(candidate)) return null
    try {
      const real = realpathSync(candidate)
      return real.startsWith(canonicalRoot + sep) ? real : null
    } catch {
      return null
    }
  }

  return async (c, next) => {
    const method = c.req.method
    if (method !== 'GET' && method !== 'HEAD') return next()
    const rawPath = new URL(c.req.url).pathname
    if (isReservedPath(rawPath)) return next()
    const segments = decodePathSegments(rawPath)
    if (segments === null) return badRequest()
    // A percent-encoded `/%61pi/...` must not slip past the reserved-route check.
    if (isReservedPath(`/${segments.join('/')}`)) return next()
    const canonicalRoot = resolveRoot()
    if (canonicalRoot === null) return next()

    const isAsset = segments[0] === 'assets'
    const direct = segments.length === 0 ? null : resolveFile(canonicalRoot, segments)
    if (direct !== null) {
      return toResponse(method, direct, segments.length === 1 && segments[0] === 'index.html', isAsset)
    }
    const accept = c.req.header('accept')
    const wantsHtml = (accept === undefined ? '' : accept).toLowerCase().includes('text/html')
    if (isAsset || hasFileExtension(segments) || !wantsHtml) return next()
    const index = resolveFile(canonicalRoot, ['index.html'])
    return index === null ? next() : toResponse(method, index, true, false)
  }
}
