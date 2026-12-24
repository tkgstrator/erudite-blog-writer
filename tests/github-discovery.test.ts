import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import {
  blogSettings,
  CLIENT_NOW_MS,
  createFakeFetch,
  errorOf,
  type FakeHandler,
  jsonResponse,
  patConfig
} from '@tests/github-harness'
import { createManualClock, formatIsoUtc } from '@/clock'
import type { AppConfig } from '@/config'
import { InvariantViolationError, RateLimitError } from '@/errors'
import { createGitHubAuthProvider } from '@/github/auth'
import { createGitHubClient } from '@/github/client'
import { GitHubAuthError, GitHubNotFoundError } from '@/github/github-errors'

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

const NOT_FOUND = () => jsonResponse(404, { message: 'Not Found' })
const FORBIDDEN = () => jsonResponse(403, { message: 'Forbidden' })

const routes =
  (table: Record<string, FakeHandler>): FakeHandler =>
  (call) => {
    const handler = table[call.url.pathname]
    return handler === undefined ? NOT_FOUND() : handler(call)
  }

/** The real auth provider and client over a fake `fetch`. */
const fixture = (config: Pick<AppConfig, 'github' | 'blog'>, table: Record<string, FakeHandler>) => {
  const { fetchImpl, calls } = createFakeFetch(routes(table))
  const clock = createManualClock(CLIENT_NOW_MS)
  const client = createGitHubClient(
    createGitHubAuthProvider(config, clock, fetchImpl),
    config,
    clock,
    undefined,
    fetchImpl
  )
  const paths = () => calls.map((call) => call.url.pathname)
  const tokens = () => [...new Set(calls.map((call) => call.headers.get('authorization')))]
  return { client, calls, paths, tokens }
}

const pat = (table: Record<string, FakeHandler>) => fixture(patConfig('source-token', 'blog-token'), table)
const CLASSIC = (scopes: string) => ({ 'x-oauth-scopes': scopes })
const me =
  (headers: Record<string, string> = {}): FakeHandler =>
  () =>
    jsonResponse(200, { login: 'Alice', id: 1, type: 'User', avatar_url: 'https://a.test/1' }, headers)
const org = (login: string) => ({ login, id: 2, avatar_url: null })
const repo = (fullName: string, extra: Record<string, unknown> = {}) => ({
  id: 7,
  full_name: fullName,
  default_branch: 'main',
  private: false,
  fork: false,
  pushed_at: '2026-12-01T00:00:00Z',
  owner: { login: fullName.split('/')[0], type: 'Organization', avatar_url: null },
  ...extra
})
const fullPage = <T>(make: (n: number) => T): readonly T[] => Array.from({ length: 100 }, (_, n) => make(n))
const logins = (owners: readonly { readonly login: string }[]) => owners.map((owner) => owner.login)

describe('PAT owner discovery', () => {
  test('classic PAT with read:org: user + organizations, only with the source token', async () => {
    const f = pat({
      '/user': me(CLASSIC('repo, read:org')),
      '/user/orgs': () => jsonResponse(200, [org('acme'), org('corp')], CLASSIC('repo, read:org'))
    })
    expect(await f.client.discoverAccessibleOwners()).toEqual({
      authMode: 'pat',
      owners: [
        { login: 'Alice', type: 'User', avatarUrl: 'https://a.test/1' },
        { login: 'acme', type: 'Organization', avatarUrl: null },
        { login: 'corp', type: 'Organization', avatarUrl: null }
      ],
      truncated: false,
      warnings: []
    })
    expect(f.tokens()).toEqual(['Bearer source-token'])
  })

  test('classic PAT without read:org: 403 falls back to public memberships and repository owners', async () => {
    const f = pat({
      '/user': me(CLASSIC('repo')),
      '/user/orgs': FORBIDDEN,
      '/users/Alice/orgs': () => jsonResponse(200, [org('acme')]),
      '/user/repos': () =>
        jsonResponse(200, [repo('ACME/a'), repo('corp/b'), repo('bob/c', { owner: { login: 'bob', type: 'User' } })])
    })
    const result = await f.client.discoverAccessibleOwners()
    expect(logins(result.owners)).toEqual(['Alice', 'acme', 'corp'])
    expect(result.warnings).toEqual(['pat_missing_org_scope'])
    const probe = f.calls.find((call) => call.url.pathname === '/user/repos')
    expect(probe?.url.searchParams.get('affiliation')).toBe('organization_member')
    expect(probe?.url.searchParams.has('type')).toBe(false)
    expect(f.tokens()).toEqual(['Bearer source-token'])
  })

  test('fine-grained PAT: 200 [] uses the same fallback; a missing Metadata permission only adds a warning', async () => {
    const base = {
      '/user': me(),
      '/user/orgs': () => jsonResponse(200, []),
      '/users/Alice/orgs': () => jsonResponse(200, [])
    }
    const granted = await pat({ ...base, '/user/repos': () => jsonResponse(200, [repo('corp/b')]) })
    const result = await granted.client.discoverAccessibleOwners()
    expect(logins(result.owners)).toEqual(['Alice', 'corp'])
    expect(result.warnings).toEqual(['fine_grained_pat_orgs_limited'])
    const denied = await pat({ ...base, '/user/repos': FORBIDDEN }).client.discoverAccessibleOwners()
    expect(logins(denied.owners)).toEqual(['Alice'])
    expect(denied.warnings).toEqual(['fine_grained_pat_orgs_limited', 'pat_missing_repo_metadata'])
  })

  test('no user identity degrades; bad credentials and rate limits propagate', async () => {
    const anonymous = pat({ '/user': FORBIDDEN, '/user/orgs': FORBIDDEN, '/user/repos': () => jsonResponse(200, []) })
    expect(await anonymous.client.discoverAccessibleOwners()).toMatchObject({
      owners: [],
      warnings: ['user_identity_unavailable', 'pat_missing_org_scope']
    })
    const revoked = pat({ '/user': () => jsonResponse(401, { message: 'Bad credentials' }) })
    expect(await errorOf(revoked.client.discoverAccessibleOwners())).toBeInstanceOf(GitHubAuthError)
    const limited = pat({
      '/user': me(CLASSIC('repo')),
      '/user/orgs': () => jsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
    })
    expect(await errorOf(limited.client.discoverAccessibleOwners())).toBeInstanceOf(RateLimitError)
  })

  test('the page cap reports truncation', async () => {
    const f = pat({
      '/user': me(CLASSIC('read:org')),
      '/user/orgs': (call) =>
        jsonResponse(
          200,
          fullPage((n) => org(`org-${call.url.searchParams.get('page')}-${n}`))
        )
    })
    const result = await f.client.discoverAccessibleOwners()
    expect(result.owners).toHaveLength(301)
    expect(result).toMatchObject({ truncated: true, warnings: ['owners_truncated'] })
    expect(f.paths().filter((path) => path === '/user/orgs')).toHaveLength(3)
  })
})

describe('PAT repository discovery', () => {
  test('organization listing; includesPrivate is claimed only when it is known', async () => {
    const listing = (extra: Record<string, unknown>, headers: Record<string, string>) =>
      pat({ '/orgs/acme/repos': () => jsonResponse(200, [repo('acme/a', extra)], headers) })
    const scoped = listing({}, CLASSIC('repo'))
    expect(await scoped.client.discoverOwnerRepositories('acme')).toMatchObject({
      owner: 'acme',
      repos: [{ fullName: 'acme/a' }],
      truncated: false,
      includesPrivate: true,
      warnings: []
    })
    expect(scoped.tokens()).toEqual(['Bearer source-token'])
    const publicOnly = await listing({}, CLASSIC('public_repo')).client.discoverOwnerRepositories('acme')
    expect(publicOnly.includesPrivate).toBe(false)
    const visible = await listing({ private: true }, {}).client.discoverOwnerRepositories('acme')
    expect(visible.includesPrivate).toBe(true)
  })

  test('personal accounts: own listing for the token user, public listing for anyone else', async () => {
    const table = {
      '/user': me(CLASSIC('repo')),
      '/user/repos': () => jsonResponse(200, [repo('Alice/secret', { private: true })], CLASSIC('repo')),
      '/users/bob/repos': () => jsonResponse(200, [repo('bob/open')])
    }
    const own = pat(table)
    expect(await own.client.discoverOwnerRepositories('alice')).toMatchObject({
      repos: [{ fullName: 'Alice/secret', private: true }],
      includesPrivate: true
    })
    const other = pat(table)
    expect(await other.client.discoverOwnerRepositories('bob')).toMatchObject({
      repos: [{ fullName: 'bob/open' }],
      includesPrivate: false,
      warnings: []
    })
    expect(other.paths()).toEqual(['/orgs/bob/repos', '/user', '/users/bob/repos'])
  })

  test('a forbidden listing degrades to public repositories; unknown and invalid owners fail', async () => {
    const f = pat({
      '/user': me(),
      '/user/repos': FORBIDDEN,
      '/users/alice/repos': () => jsonResponse(200, [repo('Alice/open')])
    })
    expect(await f.client.discoverOwnerRepositories('alice')).toMatchObject({
      repos: [{ fullName: 'Alice/open' }],
      includesPrivate: false,
      warnings: ['pat_missing_repo_metadata']
    })
    const none = pat({ '/user': me() })
    expect(await errorOf(none.client.discoverOwnerRepositories('ghost'))).toBeInstanceOf(GitHubNotFoundError)
    expect(await errorOf(none.client.discoverOwnerRepositories('../x'))).toBeInstanceOf(InvariantViolationError)
  })

  test('stops at 3 pages with repos_truncated', async () => {
    const f = pat({
      '/orgs/acme/repos': () =>
        jsonResponse(
          200,
          fullPage((n) => repo(`acme/r${n}`))
        )
    })
    const result = await f.client.discoverOwnerRepositories('acme', { maxPages: 99 })
    expect(result.repos).toHaveLength(300)
    expect(result).toMatchObject({ truncated: true, warnings: ['repos_truncated'] })
    expect(f.calls).toHaveLength(3)
  })
})

const installation = (id: number, login: string, extra: Record<string, unknown> = {}) => ({
  id,
  account: { login, type: 'Organization', avatar_url: null },
  repository_selection: 'selected',
  suspended_at: null,
  ...extra
})

const app = (table: Record<string, FakeHandler>, installationId?: number) =>
  fixture(
    {
      github: {
        auth: { mode: 'app', appId: 42, privateKeyPem: PEM, installationId, blogInstallationId: undefined },
        timeoutMs: 5000
      },
      blog: blogSettings
    },
    {
      '/app/installations/1/access_tokens': () =>
        jsonResponse(201, { token: 'ghs_installation_1', expires_at: formatIsoUtc(CLIENT_NOW_MS + 3_600_000) }),
      ...table
    }
  )

describe('App mode', () => {
  const INSTALLATIONS = {
    '/app/installations': () =>
      jsonResponse(200, [
        installation(1, 'Acme'),
        installation(2, 'gone', { suspended_at: '2026-01-01T00:00:00Z' }),
        installation(3, 'x', { account: { id: 3, slug: 'big-enterprise', name: 'Big' } })
      ])
  }

  test('owners are the active installations (App JWT; suspended and enterprise ones are skipped)', async () => {
    const f = app(INSTALLATIONS)
    expect(await f.client.discoverAccessibleOwners()).toEqual({
      authMode: 'app',
      owners: [
        { login: 'Acme', type: 'Organization', avatarUrl: null, installationId: 1, repositorySelection: 'selected' }
      ],
      truncated: false,
      warnings: []
    })
    expect(f.paths()).toEqual(['/app/installations'])
  })

  test('a pinned installation is the only owner; a wrong id is a credential error', async () => {
    const pinned = app({ '/app/installations/1': () => jsonResponse(200, installation(1, 'acme')) }, 1)
    expect(await pinned.client.discoverAccessibleOwners()).toMatchObject({
      owners: [{ login: 'acme' }],
      warnings: ['app_installation_pinned']
    })
    expect(await errorOf(app({}, 9).client.discoverAccessibleOwners())).toBeInstanceOf(GitHubAuthError)
  })

  test('installed owner: metadata-only token (cached), newest push first; also used by private owner scans', async () => {
    const repositories = [
      repo('Acme/old', { pushed_at: '2026-01-01T00:00:00Z' }),
      repo('Acme/new', { private: true }),
      repo('other/x')
    ]
    const f = app({
      ...INSTALLATIONS,
      '/installation/repositories': () => jsonResponse(200, { total_count: 3, repositories })
    })
    const result = await f.client.discoverOwnerRepositories('acme')
    expect(result.repos.map((item) => item.fullName)).toEqual(['Acme/new', 'Acme/old'])
    expect(result).toMatchObject({ includesPrivate: true, truncated: false, warnings: [] })
    const scanned = await f.client.listOwnerRepositories('acme', { preferInstallation: true })
    expect(scanned.map((item) => item.fullName)).toEqual(['Acme/new', 'Acme/old'])
    const mints = f.calls.filter((call) => call.url.pathname.endsWith('/access_tokens'))
    expect(mints.map((call) => call.body)).toEqual([{ permissions: { metadata: 'read' } }])
    const listing = f.calls.find((call) => call.url.pathname === '/installation/repositories')
    expect(listing?.headers.get('authorization')).toBe('Bearer ghs_installation_1')
  })

  test('the installation listing is capped and compared with total_count', async () => {
    const f = app({
      ...INSTALLATIONS,
      '/installation/repositories': () =>
        jsonResponse(200, { total_count: 301, repositories: fullPage((n) => repo(`Acme/r${n}`)) })
    })
    const result = await f.client.discoverOwnerRepositories('acme')
    expect(result.repos).toHaveLength(300)
    expect(result).toMatchObject({ truncated: true, warnings: ['repos_truncated'] })
  })

  test('an owner without the App: public repositories only, with a warning', async () => {
    const f = app({ ...INSTALLATIONS, '/users/bob/repos': () => jsonResponse(200, [repo('bob/open')]) })
    expect(await f.client.discoverOwnerRepositories('bob')).toMatchObject({
      repos: [{ fullName: 'bob/open' }],
      includesPrivate: false,
      warnings: ['app_not_installed_on_owner']
    })
    const nowhere = app({ '/app/installations': () => jsonResponse(200, []) })
    expect(await errorOf(nowhere.client.discoverOwnerRepositories('bob'))).toBeInstanceOf(GitHubAuthError)
  })
})
