import { createManualClock, type ManualClock } from '@/clock'
import type { AppConfig } from '@/config'
import type { GitHubAuthProvider } from '@/github/auth'
import { createGitHubClient, type GitHubClientWithCommits } from '@/github/client'
import type { ActorIdentity } from '@/types'

/** Shared fake-fetch + config helpers for the GitHub auth/client/http tests. */

export const BLOG_OWNER = 'blog-owner'
export const BLOG_REPO = 'blog-repo'
export const OID = 'a'.repeat(40)
export const OID_B = 'b'.repeat(40)
/** A valid managed branch (see MANAGED_BRANCH_REGEX). */
export const MANAGED_BRANCH = 'blogwriter/my-repo-20261220-a1b2c3'

export interface RecordedCall {
  readonly method: string
  readonly url: URL
  readonly headers: Headers
  readonly body: unknown
}

export type FakeHandler = (call: RecordedCall) => Response | Promise<Response>

export const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const parseBody = (body: unknown): unknown => (typeof body === 'string' ? JSON.parse(body) : undefined)

export function createFakeFetch(handler: FakeHandler): {
  readonly fetchImpl: typeof fetch
  readonly calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: RecordedCall = {
      method: init?.method === undefined ? 'GET' : init.method,
      url: new URL(input instanceof Request ? input.url : String(input)),
      headers: new Headers(init?.headers),
      body: parseBody(init?.body)
    }
    calls.push(call)
    return handler(call)
  }
  return { fetchImpl: Object.assign(impl, { preconnect: () => undefined }), calls }
}

export const callsTo = (calls: readonly RecordedCall[], method: string, pathname: string): readonly RecordedCall[] =>
  calls.filter((call) => call.method === method && call.url.pathname === pathname)

export const blogSettings: AppConfig['blog'] = {
  owner: BLOG_OWNER,
  repo: BLOG_REPO,
  baseBranch: 'master',
  timeZone: 'Asia/Tokyo',
  defaultAuthors: ['dev'],
  stylePrompt: undefined,
  freezeWhenReadyForReview: false,
  maxDraftFileBytes: 512 * 1024
}

export const patConfig = (
  sourceToken: string,
  blogToken: string = sourceToken
): Pick<AppConfig, 'github' | 'blog'> => ({
  github: { auth: { mode: 'pat', sourceToken, blogToken }, timeoutMs: 5000 },
  blog: blogSettings
})

/** Auth provider stub: every `getToken` mints `tok-<n>`, `invalidateToken` calls are recorded. */
export function createStubAuth(): {
  readonly provider: GitHubAuthProvider
  readonly issued: string[]
  readonly invalidations: string[]
} {
  const issued: string[] = []
  const invalidations: string[] = []
  const actor: ActorIdentity = { kind: 'user', id: 1, login: 'stub' }
  const provider: GitHubAuthProvider = {
    getToken: async () => {
      const token = `tok-${issued.length + 1}`
      issued.push(token)
      return token
    },
    invalidateToken: (owner, repo, scope) => {
      invalidations.push(`${owner}/${repo}:${scope}`)
    },
    getActorIdentity: async () => actor,
    getBotActor: async () => actor
  }
  return { provider, issued, invalidations }
}

export const repoInfoBody = (defaultBranch = 'master'): Record<string, unknown> => ({
  id: 4242,
  full_name: `${BLOG_OWNER}/${BLOG_REPO}`,
  default_branch: defaultBranch,
  private: false
})

/** Answers `GET /repos/{blog}` with repo info and delegates everything else. */
export const withRepoInfo =
  (next: FakeHandler, defaultBranch = 'master'): FakeHandler =>
  (call) =>
    call.method === 'GET' && call.url.pathname === `/repos/${BLOG_OWNER}/${BLOG_REPO}`
      ? jsonResponse(200, repoInfoBody(defaultBranch))
      : next(call)

export const CLIENT_NOW_MS = 1_800_000_000_000

export interface ClientFixture {
  readonly client: GitHubClientWithCommits
  readonly clock: ManualClock
  readonly calls: RecordedCall[]
  readonly issued: string[]
  readonly invalidations: string[]
}

/** A real `GitHubClient` wired to a stub auth provider, a manual clock and a recording fake `fetch`. */
export function createClientFixture(handler: FakeHandler): ClientFixture {
  const stub = createStubAuth()
  const clock = createManualClock(CLIENT_NOW_MS)
  const { fetchImpl, calls } = createFakeFetch(handler)
  const client = createGitHubClient(stub.provider, patConfig('ghp_test'), clock, undefined, fetchImpl)
  return { client, clock, calls, issued: stub.issued, invalidations: stub.invalidations }
}

/** Resolves to whatever the promise rejects with (or `undefined` when it resolves). */
export const errorOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  )
