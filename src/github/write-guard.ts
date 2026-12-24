import { MANAGED_BRANCH_REGEX } from '@/article/assembler'
import { InvariantViolationError } from '@/errors'

const OID_REGEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i

export interface BlogRepoTarget {
  readonly owner: string
  readonly repo: string
}

/**
 * Hard positive allowlist for every branch write: the branch must be a managed `blogwriter/...` branch and must
 * never equal (case-insensitively) any protected branch (blog base branch, repository default branch).
 */
export function assertManagedBranchWrite(
  branch: unknown,
  protectedBranches: readonly (string | null | undefined)[]
): asserts branch is string {
  if (typeof branch !== 'string' || !MANAGED_BRANCH_REGEX.test(branch)) {
    throw new InvariantViolationError(`Refusing write to non-managed branch ${JSON.stringify(branch)}`)
  }
  const hit = protectedBranches.find(
    (candidate) => typeof candidate === 'string' && candidate.toLowerCase() === branch.toLowerCase()
  )
  if (hit !== undefined) throw new InvariantViolationError(`Refusing write to protected branch "${branch}"`)
}

/** Writes are only ever allowed against the configured blog repository. */
export function assertBlogRepoWrite(owner: string, repo: string, blog: BlogRepoTarget): void {
  if (owner.toLowerCase() !== blog.owner.toLowerCase() || repo.toLowerCase() !== blog.repo.toLowerCase()) {
    throw new InvariantViolationError(`Refusing write to ${owner}/${repo}: only ${blog.owner}/${blog.repo} is writable`)
  }
}

export function assertOid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !OID_REGEX.test(value)) {
    throw new InvariantViolationError(`${label} must be a full commit OID, got ${JSON.stringify(value)}`)
  }
}

export const isOid = (value: string): boolean => OID_REGEX.test(value)

/** Commit headlines are application-generated printable ASCII, at most 128 chars. */
export function assertCommitHeadline(headline: string): void {
  if (headline.length === 0 || headline.length > 128 || !/^[\x20-\x7e]+$/.test(headline)) {
    throw new InvariantViolationError('Commit headline must be 1..128 printable ASCII characters')
  }
}
