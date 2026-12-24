import { describe, expect, test } from 'bun:test'
import {
  BLOG_OWNER,
  BLOG_REPO,
  callsTo,
  createClientFixture,
  errorOf,
  type FakeHandler,
  jsonResponse,
  MANAGED_BRANCH,
  OID,
  withRepoInfo
} from '@tests/github-harness'
import { must } from '@tests/support'
import { z } from 'zod'
import {
  GitHubUnprocessableError,
  HeadMismatchError,
  InvariantViolationError,
  RateLimitError,
  RetryableError
} from '@/errors'
import type { CreateCommitInput } from '@/github/client'
import { DraftNotAFileError, MAX_CONTENT_BYTES } from '@/github/contents'
import { GitHubAuthError } from '@/github/github-errors'
import { assertManagedBranchWrite } from '@/github/write-guard'

const GRAPHQL = '/graphql'
const TEXT = 'こんにちは世界 🎉\n日本語のブログ 😀 — résumé'
const COMMIT_OK = { data: { createCommitOnBranch: { commit: { oid: OID, url: 'https://github.com/c/1' } } } }

const commitInput = (overrides: Partial<CreateCommitInput> = {}): CreateCommitInput => ({
  owner: BLOG_OWNER,
  repo: BLOG_REPO,
  branch: MANAGED_BRANCH,
  blogBaseBranch: 'master',
  expectedHeadOid: OID,
  headline: 'docs: add post',
  filePath: 'blog/2026/12/post.md',
  contentUtf8: TEXT,
  ...overrides
})

const graphqlReply = (body: unknown): FakeHandler => withRepoInfo(() => jsonResponse(200, body))

describe('assertManagedBranchWrite (positive allowlist)', () => {
  const rejected = [
    'master',
    'main',
    'trunk',
    '',
    'refs/heads/master',
    'refs/heads/blogwriter/my-repo-20261220-a1b2c3',
    'blogwriter/../master',
    'blogwriter/my-repo-20261220-a1b2c3/../../master',
    'blogwriter/',
    'blogwriter/my-repo',
    'blogwriter/My-Repo-20261220-a1b2c3',
    'blogwriter/my-repo-20261220-A1B2C3',
    'feature/blogwriter/my-repo-20261220-a1b2c3',
    ' blogwriter/my-repo-20261220-a1b2c3',
    'blogwriter/my-repo-20261220-a1b2c3\n'
  ]

  test.each(rejected)('rejects %p', (branch) => {
    expect(() => assertManagedBranchWrite(branch, ['master', 'main', 'trunk'])).toThrow(InvariantViolationError)
  })

  test('rejects non-string values', () => {
    expect(() => assertManagedBranchWrite(undefined, [])).toThrow(InvariantViolationError)
    expect(() => assertManagedBranchWrite(null, [])).toThrow(InvariantViolationError)
    expect(() => assertManagedBranchWrite(42, [])).toThrow(InvariantViolationError)
  })

  test('accepts a managed branch', () => {
    expect(() => assertManagedBranchWrite(MANAGED_BRANCH, ['master', 'main'])).not.toThrow()
    expect(() => assertManagedBranchWrite(MANAGED_BRANCH, [undefined, null])).not.toThrow()
  })

  test('a managed-looking branch equal to a protected branch is rejected case-insensitively', () => {
    expect(() => assertManagedBranchWrite(MANAGED_BRANCH, [MANAGED_BRANCH.toUpperCase()])).toThrow(/protected/)
  })
})

describe('client write guards', () => {
  test.each(['master', 'main', 'refs/heads/master', '', 'blogwriter/../master'])(
    'createBranch refuses %p without any HTTP traffic',
    async (branch) => {
      const { client, calls } = createClientFixture(() => jsonResponse(200, {}))
      expect(await errorOf(client.createBranch(BLOG_OWNER, BLOG_REPO, branch, OID))).toBeInstanceOf(
        InvariantViolationError
      )
      expect(calls).toHaveLength(0)
    }
  )

  test('createBranch refuses a branch equal to the repository default branch (fetched from GitHub)', async () => {
    const { client, calls } = createClientFixture(withRepoInfo(() => jsonResponse(201, {}), MANAGED_BRANCH))
    expect(await errorOf(client.createBranch(BLOG_OWNER, BLOG_REPO, MANAGED_BRANCH, OID))).toBeInstanceOf(
      InvariantViolationError
    )
    expect(callsTo(calls, 'POST', `/repos/${BLOG_OWNER}/${BLOG_REPO}/git/refs`)).toHaveLength(0)
  })

  test('createBranch posts refs/heads/<branch> for a managed branch', async () => {
    const { client, calls } = createClientFixture(withRepoInfo(() => jsonResponse(201, {})))
    await client.createBranch(BLOG_OWNER, BLOG_REPO, MANAGED_BRANCH, OID)
    expect(callsTo(calls, 'POST', `/repos/${BLOG_OWNER}/${BLOG_REPO}/git/refs`)[0]?.body).toEqual({
      ref: `refs/heads/${MANAGED_BRANCH}`,
      sha: OID
    })
  })

  test('writes to any repository other than the blog repository are refused', async () => {
    const { client, calls } = createClientFixture(() => jsonResponse(200, {}))
    expect(await errorOf(client.createBranch('someone', 'else', MANAGED_BRANCH, OID))).toBeInstanceOf(
      InvariantViolationError
    )
    expect(await errorOf(client.createIssueComment('someone', 'else', 1, 'hi'))).toBeInstanceOf(InvariantViolationError)
    expect(await errorOf(client.updateIssueComment('someone', 'else', 1, 'hi'))).toBeInstanceOf(InvariantViolationError)
    expect(calls).toHaveLength(0)
  })

  test('commit input is validated: base-branch target, non-OID head and non-ASCII headline are refused', async () => {
    const { client } = createClientFixture(graphqlReply(COMMIT_OK))
    expect(await errorOf(client.createCommitOnBranch(commitInput({ branch: 'master' })))).toBeInstanceOf(
      InvariantViolationError
    )
    expect(await errorOf(client.createCommitOnBranch(commitInput({ expectedHeadOid: 'abc123' })))).toBeInstanceOf(
      InvariantViolationError
    )
    expect(await errorOf(client.createCommitOnBranch(commitInput({ headline: '日本語' })))).toBeInstanceOf(
      InvariantViolationError
    )
  })
})

const CommitRequestSchema = z.object({
  query: z.string().nonempty(),
  variables: z.object({
    input: z.object({
      branch: z.object({ repositoryNameWithOwner: z.string().nonempty(), branchName: z.string().nonempty() }),
      expectedHeadOid: z.string().nonempty(),
      message: z.object({ headline: z.string().nonempty() }),
      fileChanges: z.object({
        additions: z.array(z.object({ path: z.string().nonempty(), contents: z.string().nonempty() }))
      })
    })
  })
})

describe('createCommitOnBranch (GraphQL)', () => {
  test('sends expectedHeadOid and a lossless UTF-8 Base64 payload (Japanese + emoji)', async () => {
    const { client, calls } = createClientFixture(graphqlReply(COMMIT_OK))
    expect(await client.createCommitOnBranch(commitInput())).toEqual({ oid: OID, url: 'https://github.com/c/1' })
    const parsed = CommitRequestSchema.safeParse(callsTo(calls, 'POST', GRAPHQL)[0]?.body)
    if (!parsed.success) throw new Error(`unexpected GraphQL request body: ${parsed.error.message}`)
    const body = parsed.data
    const { input } = body.variables
    expect(body.query).toContain('createCommitOnBranch')
    expect(input.expectedHeadOid).toBe(OID)
    expect(input.branch).toEqual({ repositoryNameWithOwner: `${BLOG_OWNER}/${BLOG_REPO}`, branchName: MANAGED_BRANCH })
    expect(input.message.headline).toBe('docs: add post')
    const addition = must(input.fileChanges.additions[0], 'file addition')
    expect(addition.path).toBe('blog/2026/12/post.md')
    expect(addition.contents).toBe(Buffer.from(TEXT, 'utf8').toString('base64'))
    expect(Buffer.from(addition.contents, 'base64').toString('utf8')).toBe(TEXT)
  })

  test('the commit is made with the blog-scoped credential via POST /graphql', async () => {
    const { client, calls, issued } = createClientFixture(graphqlReply(COMMIT_OK))
    await client.createCommitOnBranch(commitInput())
    expect(issued.length).toBeGreaterThan(0)
    expect(callsTo(calls, 'POST', GRAPHQL)[0]?.headers.get('authorization')).toBe(`Bearer ${issued.at(-1)}`)
  })

  test.each([
    [{ errors: [{ type: 'STALE_DATA', message: 'Something moved' }] }],
    [{ errors: [{ message: 'Expected branch to point to "aaaa" but it did not' }] }],
    [{ errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Ref with the name' }] }],
    [
      {
        data: { createCommitOnBranch: null },
        errors: [{ type: 'UNPROCESSABLE', message: 'expectedHeadOid does not match' }]
      }
    ]
  ])('maps a head mismatch to a retryable HeadMismatchError (%#)', async (payload) => {
    const { client } = createClientFixture(graphqlReply(payload))
    const error = await errorOf(client.createCommitOnBranch(commitInput()))
    expect(error).toBeInstanceOf(HeadMismatchError)
    expect(error).toMatchObject({ code: 'HEAD_MISMATCH', retryable: true })
  })

  test('RATE_LIMITED becomes RateLimitError and engages the shared blog cooldown', async () => {
    const { client, calls } = createClientFixture(
      graphqlReply({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] })
    )
    const error = await errorOf(client.createCommitOnBranch(commitInput()))
    expect(error).toBeInstanceOf(RateLimitError)
    expect(error).toMatchObject({ retryable: true, retryAfterMs: 60_000 })
    const before = calls.length
    expect(await errorOf(client.createCommitOnBranch(commitInput()))).toBeInstanceOf(RateLimitError)
    expect(calls).toHaveLength(before)
  })

  test('FORBIDDEN is a permanent auth error; other UNPROCESSABLE is a permanent 422 error', async () => {
    const forbidden = createClientFixture(graphqlReply({ errors: [{ type: 'FORBIDDEN', message: 'nope' }] }))
    const authError = await errorOf(forbidden.client.createCommitOnBranch(commitInput()))
    expect(authError).toBeInstanceOf(GitHubAuthError)
    expect(authError).toMatchObject({ retryable: false, status: 403 })
    const invalid = createClientFixture(graphqlReply({ errors: [{ type: 'UNPROCESSABLE', message: 'bad path' }] }))
    const unprocessable = await errorOf(invalid.client.createCommitOnBranch(commitInput()))
    expect(unprocessable).toBeInstanceOf(GitHubUnprocessableError)
    expect(unprocessable).toMatchObject({ retryable: false })
  })

  test('unknown GraphQL errors and a missing commit are retryable GITHUB_GRAPHQL_ERROR', async () => {
    const unknown = createClientFixture(graphqlReply({ errors: [{ type: 'INTERNAL', message: 'boom' }] }))
    const error = await errorOf(unknown.client.createCommitOnBranch(commitInput()))
    expect(error).toBeInstanceOf(RetryableError)
    expect(error).toMatchObject({ code: 'GITHUB_GRAPHQL_ERROR', retryable: true })
    const empty = createClientFixture(graphqlReply({ data: { createCommitOnBranch: { commit: null } } }))
    expect(await errorOf(empty.client.createCommitOnBranch(commitInput()))).toMatchObject({
      code: 'GITHUB_GRAPHQL_ERROR',
      retryable: true
    })
  })
})

const contentsPath = (path: string): string => `/repos/o/r/contents/${path}`
const fileEntry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const content = Buffer.from(TEXT, 'utf8').toString('base64')
  return {
    type: 'file',
    name: 'post.md',
    path: 'blog/post.md',
    sha: 'f'.repeat(40),
    size: Buffer.byteLength(TEXT, 'utf8'),
    encoding: 'base64',
    content: content.replace(/(.{20})/g, '$1\n'),
    ...overrides
  }
}
const readFile = (body: unknown, status = 200, maxBytes = MAX_CONTENT_BYTES) => {
  const fixture = createClientFixture(() => jsonResponse(status, body))
  return { ...fixture, result: fixture.client.getFileContentAtOid('o', 'r', 'blog/post.md', OID, maxBytes) }
}

describe('GET /contents', () => {
  test('decodes multiline Base64 Japanese + emoji text exactly and pins the ref to the OID', async () => {
    const { result, calls } = readFile(fileEntry())
    const file = await result
    expect(file?.content).toBe(TEXT)
    expect(file?.sha).toBe('f'.repeat(40))
    expect(calls[0]?.url.pathname).toBe(contentsPath('blog/post.md'))
    expect(calls[0]?.url.searchParams.get('ref')).toBe(OID)
  })

  test('404 resolves to null; a branch name instead of an OID is refused', async () => {
    expect(await readFile({ message: 'Not Found' }, 404).result).toBeNull()
    const { client, calls } = createClientFixture(() => jsonResponse(200, fileEntry()))
    expect(await errorOf(client.getFileContentAtOid('o', 'r', 'a.md', 'master', 1000))).toBeInstanceOf(
      InvariantViolationError
    )
    expect(calls).toHaveLength(0)
  })

  test('rejects a directory (array) response', async () => {
    expect(await errorOf(readFile([fileEntry()]).result)).toBeInstanceOf(DraftNotAFileError)
  })

  test.each(['dir', 'symlink', 'submodule'])('rejects type=%s', async (type) => {
    expect(await errorOf(readFile(fileEntry({ type })).result)).toBeInstanceOf(DraftNotAFileError)
  })

  test('rejects oversized files (> 1 MB API cap, even when the caller allows more; 512 KiB by default)', async () => {
    expect(MAX_CONTENT_BYTES).toBe(1_000_000)
    const big = fileEntry({ size: MAX_CONTENT_BYTES + 1 })
    expect(await errorOf(readFile(big, 200, 10 * MAX_CONTENT_BYTES).result)).toMatchObject({
      code: 'DRAFT_FILE_TOO_LARGE'
    })
    expect(await errorOf(readFile(fileEntry(), 200, 8).result)).toMatchObject({ code: 'DRAFT_FILE_TOO_LARGE' })
    const { client } = createClientFixture(() => jsonResponse(200, fileEntry({ size: 512 * 1024 + 1 })))
    const byDefault = client.getFileContentAtOid('o', 'r', 'blog/post.md', OID)
    expect(await errorOf(byDefault)).toMatchObject({ code: 'DRAFT_FILE_TOO_LARGE' })
  })

  test('rejects missing, null or non-base64 content', async () => {
    expect(await errorOf(readFile(fileEntry({ content: undefined })).result)).toMatchObject({
      code: 'DRAFT_FILE_TOO_LARGE'
    })
    expect(await errorOf(readFile(fileEntry({ content: null })).result)).toMatchObject({ code: 'DRAFT_FILE_TOO_LARGE' })
    expect(await errorOf(readFile(fileEntry({ encoding: 'none', content: '' })).result)).toMatchObject({
      code: 'DRAFT_FILE_TOO_LARGE'
    })
  })

  test('rejects content that is not valid UTF-8', async () => {
    const invalid = Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')
    expect(await errorOf(readFile(fileEntry({ content: invalid, size: 3 })).result)).toMatchObject({
      code: 'DRAFT_NOT_UTF8'
    })
  })
})

describe('listDirectoryFiles', () => {
  const entries = [
    { type: 'file', name: 'a.md', path: 'blog/2026/12/a.md', sha: 's1', size: 1 },
    { type: 'dir', name: 'sub', path: 'blog/2026/12/sub', sha: 's2', size: 0 }
  ]

  test('returns the entries from a single API call', async () => {
    const { client, calls } = createClientFixture(() => jsonResponse(200, entries))
    const listed = await client.listDirectoryFiles('o', 'r', 'blog/2026/12', OID)
    expect(listed).toEqual([
      { name: 'a.md', path: 'blog/2026/12/a.md', type: 'file' },
      { name: 'sub', path: 'blog/2026/12/sub', type: 'dir' }
    ])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url.searchParams.get('ref')).toBe(OID)
  })

  test('404 means the directory does not exist yet -> []', async () => {
    const { client } = createClientFixture(() => jsonResponse(404, { message: 'Not Found' }))
    expect(await client.listDirectoryFiles('o', 'r', 'blog/2026/12', OID)).toEqual([])
  })

  test('a file at the directory path is rejected', async () => {
    const { client } = createClientFixture(() => jsonResponse(200, fileEntry()))
    expect(await errorOf(client.listDirectoryFiles('o', 'r', 'blog', OID))).toBeInstanceOf(DraftNotAFileError)
  })
})
