import { describe, expect, test } from 'bun:test'
import { type ApiHarnessOptions, createApiHarness } from '@tests/api-harness'
import { ownerRepo } from '@tests/commits-harness'
import { BLOG } from '@tests/fake-github'
import { corruptPolicy, policyOf, rule } from '@tests/policy-harness'
import { RateLimitError } from '@/errors'
import type { GitHubDiscoveryApi } from '@/github/client-types'
import { GitHubAuthError, GitHubNotFoundError, GitHubTransientError } from '@/github/github-errors'

const REPO = 'owner/my-repo'

describe('/api/policy', () => {
  test('every route needs the admin token', async () => {
    const api = createApiHarness()
    const paths = ['/api/policy', '/api/policy/github/owners', '/api/policy/github/owners/acme/repos']
    for (const path of paths) expect((await api.call('GET', path, undefined, {})).status).toBe(401)
    expect((await api.call('PUT', '/api/policy', policyOf([]), {})).status).toBe(401)
    expect((await api.call('DELETE', '/api/policy', undefined, {})).status).toBe(401)
  })

  test('GET reports the env defaults and a seed while nothing is stored', async () => {
    const api = createApiHarness({ env: { DENIED_REPOS: 'evil/*' } })
    const res = await api.call('GET', '/api/policy')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({
      ok: true,
      source: 'env',
      policy: null,
      envDefaults: {
        allowedRepos: [REPO],
        allowAllPublicRepos: false,
        allowPrivateRepos: false,
        deniedRepos: ['evil/*'],
        seedPolicy: policyOf([rule('owner', { repos: ['my-repo'] })]),
        hasMixedWildcardPrivateEnv: false
      },
      blogRepo: `${BLOG.owner}/${BLOG.repo}`,
      blogRepoPublic: null,
      authMode: 'pat',
      updatedAtMs: null,
      storedInvalid: false
    })
    for (const blogRepoPrivate of [true, false]) {
      const known = await createApiHarness({ blogRepoPrivate }).json('GET', '/api/policy')
      expect(known.body.blogRepoPublic).toBe(!blogRepoPrivate)
    }
  })

  test('PUT persists, DELETE resets to env', async () => {
    const api = createApiHarness()
    const policy = policyOf([rule('acme', { includePrivate: true })], true)
    const saved = await api.json('PUT', '/api/policy', policy)
    expect(saved).toMatchObject({ status: 200, body: { ok: true, source: 'stored', policy, storedInvalid: false } })
    expect(saved.body.updatedAtMs).toBe(api.h.clock.nowMs())
    expect((await api.json('GET', '/api/policy')).body).toEqual(saved.body)
    const reset = await api.json('DELETE', '/api/policy')
    expect(reset).toMatchObject({ status: 200, body: { source: 'env', policy: null, updatedAtMs: null } })
  })

  test('PUT rejects malformed (400) and impossible (422) policies without storing them', async () => {
    const api = createApiHarness({ env: { DENIED_REPOS: 'acme/denied' } })
    const put = (body: unknown) => api.json('PUT', '/api/policy', body)
    const malformed = await put({ ...policyOf([]), deniedRepos: [] })
    expect(malformed).toMatchObject({ status: 400, body: { ok: false, error: 'invalid_policy' } })
    expect(malformed.body.issues.length).toBeGreaterThan(0)
    expect(await put('{nope')).toMatchObject({ status: 400, body: { error: 'invalid_json' } })
    expect(await put(' '.repeat(70_000))).toMatchObject({ status: 413, body: { error: 'payload_too_large' } })
    for (const owner of [rule('acme', { repos: ['denied'] }), rule(BLOG.owner, { repos: [BLOG.repo] })]) {
      const res = await put(policyOf([owner]))
      expect(res).toMatchObject({ status: 422, body: { ok: false, error: 'invalid_policy_config' } })
      expect(res.body.problems).toHaveLength(1)
    }
    expect((await api.json('GET', '/api/policy')).body.source).toBe('env')
  })

  test('a corrupted row is reported as fail-closed and recovers through PUT or DELETE', async () => {
    const recoveries: ReadonlyArray<readonly [string, unknown, string]> = [
      ['PUT', policyOf([rule('acme')]), 'stored'],
      ['DELETE', undefined, 'env']
    ]
    for (const [method, body, source] of recoveries) {
      const api = createApiHarness()
      corruptPolicy(api.h.store)
      const broken = await api.json('GET', '/api/policy')
      expect(broken.body).toMatchObject({ source: 'invalid_fail_closed', policy: null, storedInvalid: true })
      expect((await api.json(method, '/api/policy', body)).body).toMatchObject({ source, storedInvalid: false })
    }
  })
})

const withDiscovery = (discovery: Partial<GitHubDiscoveryApi>, env: Record<string, string> = {}) => {
  const unexpected = async () => Promise.reject(new Error('unexpected discovery call'))
  const options: ApiHarnessOptions = {
    env,
    githubClient: (h) => ({
      ...h.gh.client(),
      discoverAccessibleOwners: unexpected,
      discoverOwnerRepositories: unexpected,
      ...discovery
    })
  }
  return createApiHarness(options)
}

describe('/api/policy/github', () => {
  test('owners: 200 with warnings', async () => {
    const owners = [{ login: 'Alice', type: 'User' as const, avatarUrl: null }]
    const warnings = ['fine_grained_pat_orgs_limited' as const]
    const api = withDiscovery({
      discoverAccessibleOwners: async () => ({ authMode: 'pat', owners, truncated: false, warnings })
    })
    const res = await api.json('GET', '/api/policy/github/owners')
    expect(res).toEqual({ status: 200, body: { ok: true, authMode: 'pat', owners, truncated: false, warnings } })
  })

  test('repos: 200 flags the blog repository and DENIED_REPOS', async () => {
    const item = (name: string, id: number) => ownerRepo(`${BLOG.owner}/${name}`, { id, pushedAtMs: 5, private: true })
    const api = withDiscovery(
      {
        discoverOwnerRepositories: async (owner) => ({
          owner,
          repos: [item(BLOG.repo, 1), item('Secret', 2), item('app', 3)],
          truncated: false,
          includesPrivate: true,
          warnings: []
        })
      },
      { DENIED_REPOS: `${BLOG.owner}/secret` }
    )
    const { status, body } = await api.json('GET', `/api/policy/github/owners/${BLOG.owner}/repos`)
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, owner: BLOG.owner, includesPrivate: true, truncated: false, warnings: [] })
    expect(body.repos).toEqual([
      expect.objectContaining({ name: BLOG.repo, isBlogRepo: true, isDenied: false }),
      expect.objectContaining({ name: 'Secret', isBlogRepo: false, isDenied: true }),
      {
        name: 'app',
        fullName: `${BLOG.owner}/app`,
        private: true,
        archived: false,
        disabled: false,
        fork: false,
        pushedAtMs: 5,
        isBlogRepo: false,
        isDenied: false
      }
    ])
  })

  test('maps errors to stable codes without upstream messages', async () => {
    const cases: ReadonlyArray<readonly [Error, number, string]> = [
      [new RateLimitError(1000, 'leaky detail'), 429, 'github_rate_limited'],
      [new GitHubAuthError(401, 'leaky detail'), 502, 'github_auth_failed'],
      [new GitHubTransientError('leaky detail'), 502, 'github_unavailable']
    ]
    for (const [error, status, code] of cases) {
      const fail = async () => Promise.reject(error)
      const api = withDiscovery({ discoverAccessibleOwners: fail, discoverOwnerRepositories: fail })
      for (const path of ['/api/policy/github/owners', '/api/policy/github/owners/acme/repos']) {
        expect(await api.json('GET', path)).toEqual({ status, body: { ok: false, error: code } })
      }
    }
    const missing = withDiscovery({
      discoverOwnerRepositories: async () => Promise.reject(new GitHubNotFoundError('x'))
    })
    expect(await missing.json('GET', '/api/policy/github/owners/ghost/repos')).toEqual({
      status: 404,
      body: { ok: false, error: 'owner_not_found' }
    })
    expect(await missing.json('GET', '/api/policy/github/owners/bad_owner/repos')).toMatchObject({
      status: 400,
      body: { error: 'invalid_owner' }
    })
    const plain = createApiHarness()
    for (const path of ['/api/policy/github/owners', '/api/policy/github/owners/acme/repos']) {
      expect(await plain.json('GET', path)).toMatchObject({ status: 503, body: { error: 'github_client_unavailable' } })
    }
  })
})
