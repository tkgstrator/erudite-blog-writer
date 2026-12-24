import { describe, expect, test } from 'bun:test'
import {
  CLIENT_NOW_MS,
  callsTo,
  createClientFixture,
  createFakeFetch,
  createStubAuth,
  errorOf,
  type FakeHandler,
  jsonResponse,
  patConfig
} from '@tests/github-harness'
import { must } from '@tests/support'
import { createManualClock } from '@/clock'
import { InvariantViolationError, RateLimitError } from '@/errors'
import { createGitHubClient } from '@/github/client'
import { GitHubNotFoundError } from '@/github/github-errors'

const repoJson = (fullName: string, id: number, extra: Record<string, unknown> = {}) => ({
  id,
  full_name: fullName,
  default_branch: 'main',
  private: false,
  archived: false,
  disabled: false,
  fork: false,
  pushed_at: '2026-12-01T00:00:00Z',
  owner: { login: fullName.split('/')[0] },
  ...extra
})

const page = (owner: string, from: number, count: number) =>
  Array.from({ length: count }, (_, i) => repoJson(`${owner}/r${from + i}`, from + i + 1))

const NOT_FOUND = () => jsonResponse(404, { message: 'Not Found' })

/** Routes `GET <pathname>` to a handler; everything else is a 404. */
const routes =
  (table: Record<string, FakeHandler>): FakeHandler =>
  (call) => {
    const handler = table[call.url.pathname]
    return handler === undefined ? NOT_FOUND() : handler(call)
  }

const privateClient = (handler: FakeHandler) => {
  const stub = createStubAuth()
  const { fetchImpl, calls } = createFakeFetch(handler)
  const clock = createManualClock(CLIENT_NOW_MS)
  const client = createGitHubClient(stub.provider, patConfig('ghp_test'), clock, undefined, fetchImpl)
  const listPrivate = (owner: string) => client.listOwnerRepositories(owner, { includePrivate: true })
  return { client, calls, listPrivate }
}

describe('listOwnerRepositories', () => {
  test('organizations: GET /orgs/{o}/repos sorted by push, parsed strictly', async () => {
    const f = createClientFixture(
      routes({
        '/orgs/acme/repos': () =>
          jsonResponse(200, [
            repoJson('acme/a', 1, { private: true, fork: true }),
            repoJson('acme/b', 2, { archived: true, pushed_at: null }),
            repoJson('acme/c', 3, { pushed_at: 'not-a-date' })
          ])
      })
    )
    const repos = await f.client.listOwnerRepositories('acme')
    expect(repos).toEqual([
      {
        id: 1,
        fullName: 'acme/a',
        defaultBranch: 'main',
        private: true,
        archived: false,
        disabled: false,
        fork: true,
        pushedAtMs: Date.parse('2026-12-01T00:00:00Z')
      },
      expect.objectContaining({ fullName: 'acme/b', archived: true, pushedAtMs: null }),
      expect.objectContaining({ fullName: 'acme/c', pushedAtMs: null })
    ])
    const call = must(f.calls[0], 'org listing call')
    expect(Object.fromEntries(call.url.searchParams)).toEqual({
      type: 'all',
      sort: 'pushed',
      direction: 'desc',
      per_page: '100',
      page: '1'
    })
  })

  test('paginates up to maxPages (default 2, max 5) and stops on a short page', async () => {
    const full = createClientFixture(
      routes({
        '/orgs/acme/repos': (call) =>
          jsonResponse(200, page('acme', Number(call.url.searchParams.get('page')) * 100, 100))
      })
    )
    expect(await full.client.listOwnerRepositories('acme')).toHaveLength(200)
    expect(full.calls).toHaveLength(2)
    full.calls.length = 0
    expect(await full.client.listOwnerRepositories('acme', { maxPages: 99 })).toHaveLength(500)
    expect(full.calls).toHaveLength(5)
    const short = createClientFixture(
      routes({
        '/orgs/acme/repos': (call) =>
          jsonResponse(200, call.url.searchParams.get('page') === '1' ? page('acme', 0, 100) : page('acme', 100, 3))
      })
    )
    expect(await short.client.listOwnerRepositories('acme', { maxPages: 5 })).toHaveLength(103)
    expect(short.calls).toHaveLength(2)
  })

  test('personal accounts: 404 on /orgs falls back to the public GET /users/{u}/repos', async () => {
    const f = createClientFixture(routes({ '/users/alice/repos': () => jsonResponse(200, page('alice', 0, 2)) }))
    const repos = await f.client.listOwnerRepositories('alice')
    expect(repos.map((r) => r.fullName)).toEqual(['alice/r0', 'alice/r1'])
    expect(f.calls.map((c) => c.url.pathname)).toEqual(['/orgs/alice/repos', '/users/alice/repos'])
    expect(f.calls[1]?.url.searchParams.get('type')).toBe('owner')
    expect(callsTo(f.calls, 'GET', '/user/repos')).toHaveLength(0)
  })

  test('an unknown owner propagates GitHubNotFoundError; invalid owners never reach GitHub', async () => {
    const f = createClientFixture(NOT_FOUND)
    expect(await errorOf(f.client.listOwnerRepositories('ghost'))).toBeInstanceOf(GitHubNotFoundError)
    expect(f.calls).toHaveLength(2)
    for (const bad of ['..', 'a/b', 'bad_owner', '-x', 'x'.repeat(40), '']) {
      expect(await errorOf(f.client.listOwnerRepositories(bad))).toBeInstanceOf(InvariantViolationError)
    }
    expect(f.calls).toHaveLength(2)
  })

  test('includePrivate: GET /user/repos filtered to the owner when the credential is that user', async () => {
    const own = privateClient(
      routes({
        '/user/repos': () =>
          jsonResponse(200, [repoJson('alice/secret', 7, { private: true }), repoJson('someone/else', 8)])
      })
    )
    const repos = await own.listPrivate('Alice')
    expect(repos.map((r) => [r.fullName, r.private])).toEqual([['alice/secret', true]])
    expect(own.calls[1]?.url.searchParams.get('affiliation')).toBe('owner')
    expect(callsTo(own.calls, 'GET', '/users/Alice/repos')).toHaveLength(0)
  })

  test('includePrivate: another user or a forbidden /user/repos falls back to the public listing', async () => {
    const publicRepos = () => jsonResponse(200, page('bob', 0, 1))
    const other = privateClient(
      routes({ '/user/repos': () => jsonResponse(200, [repoJson('alice/x', 1)]), '/users/bob/repos': publicRepos })
    )
    expect((await other.listPrivate('bob')).map((r) => r.fullName)).toEqual(['bob/r0'])
    const forbidden = privateClient(
      routes({
        '/user/repos': () => jsonResponse(403, { message: 'Resource not accessible by integration' }),
        '/users/bob/repos': publicRepos
      })
    )
    expect(await forbidden.listPrivate('bob')).toHaveLength(1)
    expect(forbidden.calls.map((c) => c.url.pathname)).toEqual(['/orgs/bob/repos', '/user/repos', '/users/bob/repos'])
  })

  test('includePrivate is decided per call on one client (a policy change needs no new client)', async () => {
    const f = privateClient(
      routes({
        '/user/repos': () => jsonResponse(200, [repoJson('alice/secret', 7, { private: true })]),
        '/users/alice/repos': () => jsonResponse(200, [repoJson('alice/open', 8)])
      })
    )
    const names = async (includePrivate: boolean) =>
      (await f.client.listOwnerRepositories('alice', { includePrivate })).map((repo) => repo.fullName)
    expect(await names(false)).toEqual(['alice/open'])
    expect(await names(true)).toEqual(['alice/secret'])
    expect(await names(false)).toEqual(['alice/open'])
  })

  test('rate limits are not swallowed by the fallback', async () => {
    const limited = privateClient(
      routes({
        '/user/repos': () =>
          jsonResponse(
            403,
            { message: 'API rate limit exceeded' },
            { 'x-ratelimit-remaining': '0', 'retry-after': '30' }
          )
      })
    )
    expect(await errorOf(limited.listPrivate('bob'))).toBeInstanceOf(RateLimitError)
  })
})
