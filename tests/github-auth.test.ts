import { describe, expect, test } from 'bun:test'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { orElse } from '@tests/support'
import { createManualClock } from '@/clock'
import type { GitHubAuthConfig } from '@/config'
import { createAppJwt } from '@/github/app-jwt'
import { BLOG_TOKEN_PERMISSIONS, createGitHubAuthProvider, SOURCE_TOKEN_PERMISSIONS } from '@/github/auth'
import { GitHubAuthError } from '@/github/github-errors'

const NOW = Date.parse('2026-12-20T00:00:00Z')
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

interface Call {
  readonly method: string
  readonly path: string
  readonly auth: string
  readonly body: unknown
}

type Handler = (call: Call) => { status: number; body?: unknown }

const fakeFetch = (handler: Handler) => {
  const calls: Call[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    const call = {
      method: orElse(init?.method, 'GET'),
      path: url.pathname,
      auth: orElse(headers.get('authorization'), ''),
      body
    }
    calls.push(call)
    const result = handler(call)
    return new Response(result.body === undefined ? '' : JSON.stringify(result.body), { status: result.status })
  }
  return { calls, fetchImpl: Object.assign(impl, { preconnect: () => undefined }) }
}

const config = (auth: GitHubAuthConfig) => ({ github: { auth, timeoutMs: 5000 } })
const appAuth = (overrides: Partial<Extract<GitHubAuthConfig, { mode: 'app' }>> = {}): GitHubAuthConfig => ({
  mode: 'app',
  appId: 4242,
  privateKeyPem: PEM,
  installationId: undefined,
  blogInstallationId: undefined,
  ...overrides
})

const decodePart = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, 'base64url').toString())

const appHandler =
  (state: { minted: number }, expiresAt = '2026-12-20T01:00:00Z'): Handler =>
  (call) => {
    if (call.path.endsWith('/installation')) return { status: 200, body: { id: 77 } }
    if (call.path === '/app/installations/77/access_tokens') {
      state.minted += 1
      return { status: 201, body: { token: `ghs_token${state.minted}`, expires_at: expiresAt } }
    }
    if (call.path === '/app') return { status: 200, body: { id: 4242, slug: 'blogwriter-app' } }
    return { status: 404, body: { message: 'Not Found' } }
  }

describe('createAppJwt', () => {
  test('signs a verifiable RS256 JWT with backdated iat and 9 minute expiry', () => {
    const jwt = createAppJwt(4242, PEM, NOW)
    const [header, payload, signature] = jwt.split('.')
    expect(decodePart(header)).toEqual({ alg: 'RS256', typ: 'JWT' })
    const nowSeconds = Math.floor(NOW / 1000)
    expect(decodePart(payload)).toEqual({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: 4242 })
    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${header}.${payload}`)
    expect(verifier.verify(publicKey, Buffer.from(signature, 'base64url'))).toBe(true)
  })
})

describe('PAT mode', () => {
  test('uses GITHUB_TOKEN for source and BLOG_GITHUB_TOKEN for blog, resolving the actor once via GET /user', async () => {
    const { calls, fetchImpl } = fakeFetch(() => ({ status: 200, body: { id: 9, login: 'writer' } }))
    const auth = createGitHubAuthProvider(
      config({ mode: 'pat', sourceToken: 'src-token', blogToken: 'blog-token' }),
      createManualClock(NOW),
      fetchImpl
    )
    expect(await auth.getToken('o', 'r', 'source')).toBe('src-token')
    expect(await auth.getToken('o', 'r', 'blog')).toBe('blog-token')
    expect(await auth.getActorIdentity()).toEqual({ kind: 'user', id: 9, login: 'writer' })
    expect(await auth.getBotActor()).toEqual({ kind: 'user', id: 9, login: 'writer' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/user', auth: 'Bearer blog-token' })
  })

  test('a failed actor lookup is not cached', async () => {
    const state = { n: 0 }
    const { fetchImpl } = fakeFetch(() => {
      state.n += 1
      return state.n === 1
        ? { status: 401, body: { message: 'Bad credentials' } }
        : { status: 200, body: { id: 1, login: 'u' } }
    })
    const auth = createGitHubAuthProvider(
      config({ mode: 'pat', sourceToken: 'a', blogToken: 'b' }),
      createManualClock(NOW),
      fetchImpl
    )
    await expect(auth.getActorIdentity()).rejects.toBeInstanceOf(GitHubAuthError)
    expect(await auth.getActorIdentity()).toEqual({ kind: 'user', id: 1, login: 'u' })
  })
})

describe('App mode', () => {
  test('resolves the installation per repo and mints repo-scoped minimal-permission tokens', async () => {
    const state = { minted: 0 }
    const { calls, fetchImpl } = fakeFetch(appHandler(state))
    const auth = createGitHubAuthProvider(config(appAuth()), createManualClock(NOW), fetchImpl)
    expect(await auth.getToken('Owner', 'source-repo', 'source')).toBe('ghs_token1')
    expect(await auth.getToken('owner', 'blog', 'blog')).toBe('ghs_token2')
    expect(calls.map((call) => call.path)).toEqual([
      '/repos/Owner/source-repo/installation',
      '/app/installations/77/access_tokens',
      '/repos/owner/blog/installation',
      '/app/installations/77/access_tokens'
    ])
    expect(calls.every((call) => call.auth.startsWith('Bearer ey'))).toBe(true)
    expect(calls[1].body).toEqual({ repositories: ['source-repo'], permissions: SOURCE_TOKEN_PERMISSIONS })
    expect(calls[3].body).toEqual({ repositories: ['blog'], permissions: BLOG_TOKEN_PERMISSIONS })
    expect(SOURCE_TOKEN_PERMISSIONS).toMatchObject({ contents: 'read', pull_requests: 'read' })
    expect(BLOG_TOKEN_PERMISSIONS).toMatchObject({ contents: 'write', pull_requests: 'write', issues: 'write' })
  })

  test('caches per (installation, repo, scope), coalesces concurrent mints and refreshes near expiry', async () => {
    const state = { minted: 0 }
    const clock = createManualClock(NOW)
    const { calls, fetchImpl } = fakeFetch(appHandler(state))
    const auth = createGitHubAuthProvider(config(appAuth({ installationId: 77 })), clock, fetchImpl)
    const tokens = await Promise.all([1, 2, 3].map(() => auth.getToken('o', 'r', 'blog')))
    expect(tokens).toEqual(['ghs_token1', 'ghs_token1', 'ghs_token1'])
    expect(await auth.getToken('o', 'r', 'blog')).toBe('ghs_token1')
    expect(await auth.getToken('o', 'r', 'source')).toBe('ghs_token2')
    expect(calls.some((call) => call.path.endsWith('/installation'))).toBe(false)
    clock.advance(54 * 60_000) // 6 minutes left: still outside the 5 minute margin
    expect(await auth.getToken('o', 'r', 'blog')).toBe('ghs_token1')
    clock.advance(2 * 60_000) // 4 minutes left: proactive refresh
    expect(await auth.getToken('o', 'r', 'blog')).toBe('ghs_token3')
    expect(state.minted).toBe(3)
  })

  test('invalidateToken forces a fresh token (401 retry support) without touching other scopes', async () => {
    const state = { minted: 0 }
    const { fetchImpl } = fakeFetch(appHandler(state))
    const auth = createGitHubAuthProvider(config(appAuth()), createManualClock(NOW), fetchImpl)
    expect(await auth.getToken('o', 'r', 'blog')).toBe('ghs_token1')
    expect(await auth.getToken('o', 'r', 'source')).toBe('ghs_token2')
    auth.invalidateToken('o', 'r', 'blog')
    expect(await auth.getToken('o', 'r', 'blog')).toBe('ghs_token3')
    expect(await auth.getToken('o', 'r', 'source')).toBe('ghs_token2')
  })

  test('uses BLOG_GITHUB_APP_INSTALLATION_ID for blog scope and GITHUB_APP_INSTALLATION_ID for source', async () => {
    const paths: string[] = []
    const { fetchImpl } = fakeFetch((call) => {
      paths.push(call.path)
      return { status: 201, body: { token: `t-${call.path}`, expires_at: '2026-12-20T01:00:00Z' } }
    })
    const auth = createGitHubAuthProvider(
      config(appAuth({ installationId: 11, blogInstallationId: 22 })),
      createManualClock(NOW),
      fetchImpl
    )
    await auth.getToken('o', 'src', 'source')
    await auth.getToken('o', 'blog', 'blog')
    expect(paths).toEqual(['/app/installations/11/access_tokens', '/app/installations/22/access_tokens'])
  })

  test('failed mints are not cached', async () => {
    const state = { n: 0 }
    const { fetchImpl } = fakeFetch(() => {
      state.n += 1
      return state.n === 1
        ? { status: 502, body: { message: 'bad gateway' } }
        : { status: 201, body: { token: 'ok', expires_at: '2026-12-20T01:00:00Z' } }
    })
    const auth = createGitHubAuthProvider(config(appAuth({ installationId: 5 })), createManualClock(NOW), fetchImpl)
    await expect(auth.getToken('o', 'r', 'blog')).rejects.toMatchObject({ retryable: true })
    expect(await auth.getToken('o', 'r', 'blog')).toBe('ok')
  })

  test('getBotActor resolves <slug>[bot] via GET /app once', async () => {
    const state = { minted: 0 }
    const { calls, fetchImpl } = fakeFetch(appHandler(state))
    const auth = createGitHubAuthProvider(config(appAuth()), createManualClock(NOW), fetchImpl)
    const expected = { kind: 'app', appId: 4242, botLogin: 'blogwriter-app[bot]' } as const
    expect(await auth.getBotActor()).toEqual(expected)
    expect(await auth.getActorIdentity()).toEqual(expected)
    expect(calls.filter((call) => call.path === '/app')).toHaveLength(1)
  })
})
