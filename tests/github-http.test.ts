import { describe, expect, test } from 'bun:test'
import {
  BLOG_OWNER,
  BLOG_REPO,
  CLIENT_NOW_MS,
  callsTo,
  createClientFixture,
  errorOf,
  type FakeHandler,
  jsonResponse,
  MANAGED_BRANCH,
  OID,
  withRepoInfo
} from '@tests/github-harness'
import { instance, orElse } from '@tests/support'
import { GitHubUnprocessableError, RateLimitError } from '@/errors'
import {
  BranchAlreadyExistsError,
  GitHubAuthError,
  GitHubNotFoundError,
  GitHubTransientError,
  PullRequestAlreadyExistsError
} from '@/github/github-errors'

const repoInfo = { id: 1, full_name: 'o/r', default_branch: 'master', private: false }
const getSource = (fixture: ReturnType<typeof createClientFixture>) => fixture.client.getRepository('o', 'r', 'source')

describe('rate limits', () => {
  test('403 secondary rate limit without X-RateLimit-Remaining -> retryable RateLimitError, 60s cooldown', async () => {
    const fixture = createClientFixture(() =>
      jsonResponse(403, { message: 'You have exceeded a secondary rate limit. Please wait.' })
    )
    const error = await errorOf(getSource(fixture))
    expect(error).toBeInstanceOf(RateLimitError)
    expect(error).toMatchObject({ retryable: true, retryAfterMs: 60_000, code: 'RATE_LIMITED' })
  })

  test('the cooldown is shared per scope: later calls fail fast without HTTP, other scopes are unaffected', async () => {
    const handler: FakeHandler = (call) =>
      call.url.pathname === '/repos/o/r'
        ? jsonResponse(403, { message: 'secondary rate limit' })
        : jsonResponse(200, {
            id: 2,
            full_name: `${BLOG_OWNER}/${BLOG_REPO}`,
            default_branch: 'master',
            private: false
          })
    const fixture = createClientFixture(handler)
    await errorOf(getSource(fixture))
    expect(fixture.calls).toHaveLength(1)
    const failFast = await errorOf(fixture.client.getPullRequest('o', 'r', 1, 'source'))
    expect(failFast).toBeInstanceOf(RateLimitError)
    expect(fixture.calls).toHaveLength(1)
    expect(instance(RateLimitError, failFast).retryAfterMs).toBe(60_000)
    expect(await fixture.client.getRepoId(BLOG_OWNER, BLOG_REPO, 'blog')).toBe(2)
    expect(fixture.calls).toHaveLength(2)
  })

  test('requests resume once the cooldown elapses', async () => {
    const responses = [jsonResponse(403, { message: 'secondary rate limit' }), jsonResponse(200, repoInfo)]
    const fixture = createClientFixture(() => orElse(responses.shift(), jsonResponse(500, {})))
    await errorOf(getSource(fixture))
    fixture.clock.advance(59_999)
    expect(await errorOf(getSource(fixture))).toBeInstanceOf(RateLimitError)
    fixture.clock.advance(1)
    expect((await getSource(fixture)).defaultBranch).toBe('master')
    expect(fixture.calls).toHaveLength(2)
  })

  test('429 with Retry-After (seconds) respects that delay', async () => {
    const fixture = createClientFixture(() => jsonResponse(429, { message: 'slow down' }, { 'retry-after': '17' }))
    expect(await errorOf(getSource(fixture))).toMatchObject({ retryAfterMs: 17_000, retryable: true })
    expect(fixture.clock.nowMs()).toBe(CLIENT_NOW_MS)
    const next = await errorOf(getSource(fixture))
    expect(next).toMatchObject({ retryAfterMs: 17_000 })
    expect(fixture.calls).toHaveLength(1)
  })

  test('Retry-After as an HTTP date is converted relative to the clock', async () => {
    // CLIENT_NOW_MS (1_800_000_000_000) is 2027-01-15T08:00:00Z, so this date is 30s ahead.
    const at = 'Fri, 15 Jan 2027 08:00:30 GMT'
    const fixture = createClientFixture(() => jsonResponse(403, {}, { 'retry-after': at }))
    expect(await errorOf(getSource(fixture))).toMatchObject({ retryAfterMs: 30_000 })
  })

  test('429 without any hint falls back to the default 60s cooldown', async () => {
    const fixture = createClientFixture(() => jsonResponse(429, { message: 'Too many requests' }))
    expect(await errorOf(getSource(fixture))).toMatchObject({ retryAfterMs: 60_000 })
  })

  test('primary limit (Remaining: 0 + Reset) waits until the reset time', async () => {
    const reset = String((CLIENT_NOW_MS + 120_000) / 1000)
    const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }
    const fixture = createClientFixture(() => jsonResponse(403, { message: 'API rate limit exceeded' }, headers))
    expect(await errorOf(getSource(fixture))).toMatchObject({ retryAfterMs: 120_000 })
  })

  test('a non-rate-limit 403 is a permanent GitHubAuthError and does not start a cooldown', async () => {
    const fixture = createClientFixture(() =>
      jsonResponse(403, { message: 'Resource not accessible by integration' }, { 'x-ratelimit-remaining': '4999' })
    )
    const error = await errorOf(getSource(fixture))
    expect(error).toBeInstanceOf(GitHubAuthError)
    expect(error).toMatchObject({ status: 403, retryable: false, code: 'GITHUB_AUTH_FAILED' })
    await errorOf(getSource(fixture))
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.invalidations).toHaveLength(0)
  })
})

describe('401 handling', () => {
  test('invalidates the cached token and retries exactly once with a fresh token', async () => {
    const responses = [jsonResponse(401, { message: 'Bad credentials' }), jsonResponse(200, repoInfo)]
    const fixture = createClientFixture(() => orElse(responses.shift(), jsonResponse(500, {})))
    expect((await getSource(fixture)).id).toBe(1)
    expect(fixture.invalidations).toEqual(['o/r:source'])
    expect(fixture.issued).toEqual(['tok-1', 'tok-2'])
    expect(fixture.calls.map((call) => call.headers.get('authorization'))).toEqual(['Bearer tok-1', 'Bearer tok-2'])
  })

  test('a second 401 fails permanently (no third attempt)', async () => {
    const fixture = createClientFixture(() => jsonResponse(401, { message: 'Bad credentials' }))
    const error = await errorOf(getSource(fixture))
    expect(error).toBeInstanceOf(GitHubAuthError)
    expect(error).toMatchObject({ status: 401, retryable: false })
    expect(fixture.calls).toHaveLength(2)
    expect(fixture.invalidations).toHaveLength(1)
  })
})

describe('other error classification', () => {
  test('404 on a plain endpoint is a permanent GitHubNotFoundError', async () => {
    const fixture = createClientFixture(() => jsonResponse(404, { message: 'Not Found' }))
    expect(await errorOf(getSource(fixture))).toBeInstanceOf(GitHubNotFoundError)
  })

  test('5xx, malformed JSON and network failures are retryable GitHubTransientError', async () => {
    const serverError = createClientFixture(() => jsonResponse(503, { message: 'Unavailable' }))
    expect(await errorOf(getSource(serverError))).toMatchObject({ retryable: true, code: 'GITHUB_TRANSIENT' })
    const garbage = createClientFixture(() => new Response('<html>oops</html>', { status: 200 }))
    expect(await errorOf(getSource(garbage))).toBeInstanceOf(GitHubTransientError)
    const down = createClientFixture(() => Promise.reject(new Error('ECONNRESET')))
    expect(await errorOf(getSource(down))).toBeInstanceOf(GitHubTransientError)
  })

  test('422 "Reference already exists" -> BranchAlreadyExistsError', async () => {
    const body = { message: 'Reference already exists', errors: [] }
    const fixture = createClientFixture(withRepoInfo(() => jsonResponse(422, body)))
    const error = await errorOf(fixture.client.createBranch(BLOG_OWNER, BLOG_REPO, MANAGED_BRANCH, OID))
    expect(error).toBeInstanceOf(BranchAlreadyExistsError)
    expect(error).toBeInstanceOf(GitHubUnprocessableError)
    expect(error).toMatchObject({ code: 'BRANCH_ALREADY_EXISTS', retryable: false, status: 422 })
  })

  test('422 "A pull request already exists" -> PullRequestAlreadyExistsError', async () => {
    const body = {
      message: 'Validation Failed',
      errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for o:b.' }]
    }
    const fixture = createClientFixture(withRepoInfo(() => jsonResponse(422, body)))
    const pr = { title: 't', head: MANAGED_BRANCH, base: 'master', body: 'b' }
    const error = await errorOf(fixture.client.createDraftPullRequest(BLOG_OWNER, BLOG_REPO, pr))
    expect(error).toBeInstanceOf(PullRequestAlreadyExistsError)
    expect(error).toMatchObject({ code: 'PULL_REQUEST_ALREADY_EXISTS', retryable: false })
    expect(callsTo(fixture.calls, 'POST', `/repos/${BLOG_OWNER}/${BLOG_REPO}/pulls`)[0]?.body).toMatchObject({
      draft: true
    })
  })

  test('any other 422 is a generic permanent GitHubUnprocessableError carrying the body', async () => {
    const fixture = createClientFixture(withRepoInfo(() => jsonResponse(422, { message: 'Validation Failed' })))
    const error = await errorOf(fixture.client.createBranch(BLOG_OWNER, BLOG_REPO, MANAGED_BRANCH, OID))
    expect(error).toBeInstanceOf(GitHubUnprocessableError)
    expect(error).not.toBeInstanceOf(BranchAlreadyExistsError)
    expect(error).toMatchObject({
      code: 'GITHUB_UNPROCESSABLE',
      responseBody: expect.stringContaining('Validation Failed')
    })
  })
})

describe('pagination', () => {
  const prFile = (n: number): Record<string, unknown> => ({
    filename: `src/f${n}.ts`,
    status: 'modified',
    additions: 1,
    deletions: 0,
    changes: 1
  })
  /** Serves `total` files in pages honouring `page` / `per_page`. */
  const filesServer =
    (total: number): FakeHandler =>
    (call) => {
      const page = Number(call.url.searchParams.get('page'))
      const perPage = Number(call.url.searchParams.get('per_page'))
      const start = (page - 1) * perPage
      const count = Math.max(0, Math.min(perPage, total - start))
      return jsonResponse(
        200,
        Array.from({ length: count }, (_, index) => prFile(start + index))
      )
    }

  test('listPullRequestFiles walks pages until a short page', async () => {
    const { client, calls } = createClientFixture(filesServer(230))
    const { files, truncated } = await client.listPullRequestFiles('o', 'r', 7, 'source', 10)
    expect(files).toHaveLength(230)
    expect(files[229]?.filename).toBe('src/f229.ts')
    expect(truncated).toBe(false)
    expect(calls.map((call) => call.url.searchParams.get('page'))).toEqual(['1', '2', '3'])
    expect(calls.every((call) => call.url.searchParams.get('per_page') === '100')).toBe(true)
  })

  test('hitting maxPages with full pages reports truncated=true and stops fetching', async () => {
    const { client, calls } = createClientFixture(filesServer(1000))
    const { files, truncated } = await client.listPullRequestFiles('o', 'r', 7, 'source', 2)
    expect(files).toHaveLength(200)
    expect(truncated).toBe(true)
    expect(calls).toHaveLength(2)
  })

  test('exactly MAX_PR_FILES (3000) files is flagged truncated even though pagination ended cleanly', async () => {
    const { client } = createClientFixture(filesServer(3000))
    const { files, truncated } = await client.listPullRequestFiles('o', 'r', 7, 'source', 50)
    expect(files).toHaveLength(3000)
    expect(truncated).toBe(true)
  })
})
