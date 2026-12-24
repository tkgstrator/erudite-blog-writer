import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { createStaticWebMiddleware } from '@/static-web'

const base = mkdtempSync(join(tmpdir(), 'blogwriter-static-'))
const root = join(base, 'dist', 'web')
const SECRET = 'TOP-SECRET-OUTSIDE-ROOT'
const INDEX = '<!doctype html><html><body>spa</body></html>'
mkdirSync(join(root, 'assets'), { recursive: true })
writeFileSync(join(root, 'index.html'), INDEX)
writeFileSync(join(root, 'assets', 'app-abc.js'), 'console.log("app")')
writeFileSync(join(root, 'robots.txt'), 'User-agent: *')
writeFileSync(join(base, 'secret.txt'), SECRET)
symlinkSync(join(base, 'secret.txt'), join(root, 'leak.txt'))
symlinkSync(base, join(root, 'escape'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const makeApp = (dir: string) => {
  const app = new Hono()
  app.use('*', createStaticWebMiddleware(dir))
  app.all('*', (c) => c.json({ ok: false, error: 'fallthrough' }, 404))
  return app
}
const app = makeApp(root)
const HTML = { accept: 'text/html,application/xhtml+xml' }

const get = (path: string, headers: Record<string, string> = HTML, method = 'GET') =>
  app.request(`http://localhost${path}`, { method, headers })

describe('static file serving', () => {
  test('index.html is served with CSP, security headers and no-cache', async () => {
    for (const path of ['/', '/index.html']) {
      const res = await get(path)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe(INDEX)
      expect(res.headers.get('content-type')).toContain('text/html')
      expect(res.headers.get('cache-control')).toBe('no-cache')
      expect(res.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('x-frame-options')).toBe('DENY')
    }
  })

  test('hashed assets get an immutable cache and no CSP', async () => {
    const res = await get('/assets/app-abc.js', {})
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('console.log("app")')
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(res.headers.get('content-type')).toContain('javascript')
    expect(res.headers.get('content-security-policy')).toBeNull()
  })

  test('other root files are no-cache; HEAD returns headers without a body', async () => {
    expect((await get('/robots.txt', {})).headers.get('cache-control')).toBe('no-cache')
    const head = await get('/assets/app-abc.js', {}, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String('console.log("app")'.length))
    expect(await head.text()).toBe('')
  })
})

describe('path traversal and unsafe paths', () => {
  test.each([
    ['encoded slash traversal', '/..%2fsecret.txt'],
    ['encoded slash traversal in assets', '/assets/..%2f..%2fsecret.txt'],
    ['double-encoded dots', '/%252e%252e/secret.txt'],
    ['double-encoded slash', '/assets%252fapp-abc.js'],
    ['encoded backslash', '/..%5csecret.txt'],
    ['encoded NUL', '/index.html%00.js'],
    ['malformed escape', '/%E0%A4%A']
  ])('%s is rejected with 400', async (_label, path) => {
    const res = await get(path)
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain(SECRET)
  })

  test.each(['/../secret.txt', '/%2e%2e/secret.txt', '/assets/../../secret.txt', '/.%2e/secret.txt'])(
    'URL-normalized traversal %s never escapes the root',
    async (path) => {
      const res = await get(path, {})
      expect(await res.text()).not.toContain(SECRET)
      expect(res.status).toBe(404)
    }
  )

  test('symlinks resolving outside the root are never served', async () => {
    for (const path of ['/leak.txt', '/escape/secret.txt']) {
      const res = await get(path)
      expect(res.status).toBe(404)
      expect(await res.text()).not.toContain(SECRET)
    }
  })
})

describe('reserved routes and SPA fallback', () => {
  test.each([
    '/api',
    '/api/status',
    '/webhooks',
    '/webhooks/github',
    '/healthz',
    '/%61pi/status',
    '/%77ebhooks/github',
    '/health%7a'
  ])('%s is never served by the static layer', async (path) => {
    const res = await get(path)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ ok: false, error: 'fallthrough' })
  })

  test('deep links fall back to index.html for GET/HEAD with Accept: text/html', async () => {
    const res = await get('/drafts/12')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(INDEX)
    expect(res.headers.get('content-security-policy')).not.toBeNull()
    expect(res.headers.get('cache-control')).toBe('no-cache')
    const head = await get('/settings', HTML, 'HEAD')
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
  })

  test('no fallback without text/html, for other methods, file extensions or missing assets', async () => {
    expect((await get('/drafts/12', { accept: 'application/json' })).status).toBe(404)
    expect((await get('/drafts/12', {})).status).toBe(404)
    expect((await get('/drafts/12', HTML, 'POST')).status).toBe(404)
    expect((await get('/drafts/12', HTML, 'PUT')).status).toBe(404)
    expect((await get('/missing.js')).status).toBe(404)
    expect((await get('/assets/missing')).status).toBe(404)
    expect((await get('/assets/missing-chunk.js')).status).toBe(404)
  })

  test('a missing dist/web directory is a graceful no-op', async () => {
    const missing = makeApp(join(base, 'does-not-exist'))
    for (const path of ['/', '/index.html', '/drafts/1', '/assets/app-abc.js']) {
      const res = await missing.request(`http://localhost${path}`, { headers: HTML })
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ ok: false, error: 'fallthrough' })
    }
  })
})
