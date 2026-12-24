import {
  type BlogwriterError,
  GitHubUnprocessableError,
  HeadMismatchError,
  RateLimitError,
  RetryableError
} from '@/errors'
import { encodeUtf8Base64 } from '@/github/contents'
import { GitHubAuthError } from '@/github/github-errors'
import { DEFAULT_RATE_LIMIT_COOLDOWN_MS, parseWith } from '@/github/http'
import { CreateCommitResponseSchema, type GraphqlError } from '@/github/schemas'
import type { GitHubTransport } from '@/github/transport'

const CREATE_COMMIT_MUTATION = `mutation CreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit {
      oid
      url
    }
  }
}`

/** Messages GitHub uses when `expectedHeadOid` no longer matches (or the branch head cannot be resolved). */
const HEAD_MISMATCH_MESSAGE =
  /expected branch to point to|expectedheadoid|is at [0-9a-f]{7,40} but expected|stale|head (?:oid|sha|commit)|does not match|could not resolve to a ref|branch .* (?:not found|does not exist)|ref .* does not exist/i
const HEAD_MISMATCH_TYPES: ReadonlySet<string> = new Set(['STALE_DATA', 'CONFLICT'])

export interface CreateCommitParams {
  readonly owner: string
  readonly repo: string
  readonly branch: string
  readonly expectedHeadOid: string
  readonly headline: string
  readonly filePath: string
  readonly contentUtf8: string
}

export interface CreatedCommit {
  readonly oid: string
  readonly url: string
}

const describeErrors = (errors: readonly GraphqlError[]): string =>
  errors.map((error) => (error.type === undefined ? error.message : `${error.type}: ${error.message}`)).join(' | ')

/**
 * Classifies GraphQL errors from `createCommitOnBranch`:
 * stale/mismatched head (`STALE_DATA`, "Expected branch to point to ...", `NOT_FOUND`/`UNPROCESSABLE` about the
 * branch head) -> `HeadMismatchError` (caller re-pins head and re-reads); `RATE_LIMITED` -> `RateLimitError`;
 * `FORBIDDEN` -> `GitHubAuthError`; other `UNPROCESSABLE` -> `GitHubUnprocessableError`; else retryable.
 */
export function classifyGraphqlCommitErrors(errors: readonly GraphqlError[]): BlogwriterError {
  const detail = `createCommitOnBranch failed: ${describeErrors(errors)}`
  const isMismatch = errors.some((error) => {
    const type = error.type === undefined ? '' : error.type
    if (HEAD_MISMATCH_TYPES.has(type)) return true
    return HEAD_MISMATCH_MESSAGE.test(error.message) && ['', 'NOT_FOUND', 'UNPROCESSABLE'].includes(type)
  })
  if (isMismatch) return new HeadMismatchError(detail)
  if (errors.some((error) => error.type === 'RATE_LIMITED' || /rate limit/i.test(error.message))) {
    return new RateLimitError(DEFAULT_RATE_LIMIT_COOLDOWN_MS, detail)
  }
  if (errors.some((error) => error.type === 'FORBIDDEN')) return new GitHubAuthError(403, detail)
  if (errors.some((error) => error.type === 'UNPROCESSABLE')) return new GitHubUnprocessableError(detail)
  return new RetryableError('GITHUB_GRAPHQL_ERROR', detail)
}

/** HEAD-conditioned single-file commit via GraphQL (`expectedHeadOid` = the exact OID inspected earlier). */
export async function createCommitOnBranchGraphql(
  transport: GitHubTransport,
  params: CreateCommitParams
): Promise<CreatedCommit> {
  const input = {
    branch: { repositoryNameWithOwner: `${params.owner}/${params.repo}`, branchName: params.branch },
    expectedHeadOid: params.expectedHeadOid,
    message: { headline: params.headline },
    fileChanges: { additions: [{ path: params.filePath, contents: encodeUtf8Base64(params.contentUtf8) }] }
  }
  const response = await transport.request({
    method: 'POST',
    path: 'graphql',
    body: { query: CREATE_COMMIT_MUTATION, variables: { input } },
    owner: params.owner,
    repo: params.repo,
    scope: 'blog'
  })
  const parsed = parseWith(CreateCommitResponseSchema, response.data, 'POST /graphql createCommitOnBranch')
  if (parsed.errors.length > 0) {
    const error = classifyGraphqlCommitErrors(parsed.errors)
    if (error instanceof RateLimitError) transport.noteRateLimit('blog', error.retryAfterMs)
    throw error
  }
  const commit = parsed.data?.createCommitOnBranch?.commit
  if (commit === undefined || commit === null) {
    throw new RetryableError('GITHUB_GRAPHQL_ERROR', 'createCommitOnBranch returned no commit')
  }
  return { oid: commit.oid, url: commit.url }
}
