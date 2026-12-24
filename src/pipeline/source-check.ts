import type { AppConfig } from '@/config-core'
import { InvariantViolationError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import { GitHubNotFoundError } from '@/github/github-errors'
import type { GitHubRepoInfo } from '@/github/schemas'
import type { Logger } from '@/logger'
import { type EffectiveRepoPolicy, type PolicyStorePort, resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

/**
 * The one LIVE source check: fresh GitHub metadata (never the client memo) for identity + visibility, evaluated
 * against the policy in force once GitHub answered. Used before every outbound LLM request (Writer, its fallback and
 * the Editor) and before a commit digest is queued. Nothing here is cached: call it again before the next request.
 */

export interface SourceRef {
  readonly repoId: number
  readonly fullName: string
}

export interface SourceCheckDeps {
  readonly config: Pick<AppConfig, 'blog' | 'policy'>
  readonly store: PolicyStorePort
  readonly client: Pick<GitHubClient, 'getRepository'>
  readonly getBlogRepoId?: (() => number | undefined) | undefined
  readonly logger?: Logger
}

export type SourceVerdict =
  | { readonly ok: true; readonly info: GitHubRepoInfo }
  | {
      readonly ok: false
      /** Stable job error code. */
      readonly code:
        | 'GITHUB_NOT_FOUND'
        | 'REPO_IDENTITY_MISMATCH'
        | 'PRIVATE_REPO_POLICY_VIOLATION'
        | 'SOURCE_REPO_POLICY_VIOLATION'
      /** Stable API error code: a policy reason, `source_repo_not_found` or `source_repo_mismatch`. */
      readonly reason: string
      readonly message: string
    }

export const splitFullName = (fullName: string): { owner: string; repo: string } => {
  const [owner, repo, ...rest] = fullName.split('/')
  if (owner === undefined || repo === undefined || owner === '' || repo === '' || rest.length > 0) {
    throw new InvariantViolationError(`Invalid source repository name: ${fullName}`)
  }
  return { owner, repo }
}

/** Rejected for being private. Env policy: any private repository without the opt-in plus an exact entry. */
const isPrivateViolation = (policy: EffectiveRepoPolicy, info: GitHubRepoInfo, reason: string): boolean => {
  if (reason === 'private_repo_disabled' || reason === 'private_repo_not_allowed') return true
  if (policy.source !== 'env' || !info.private) return false
  return !policy.allowPrivateRepos || !policy.allowedRepos.includes(info.fullName.toLowerCase())
}

/**
 * Returns a verdict only for definite answers. When GitHub or the policy store cannot answer, the typed (retryable)
 * error is thrown, so callers fail closed without mistaking an outage for a rejection.
 */
export async function checkLiveSource(deps: SourceCheckDeps, source: SourceRef): Promise<SourceVerdict> {
  const { owner, repo } = splitFullName(source.fullName)
  const info = await deps.client
    .getRepository(owner, repo, 'source', { bypassCache: true })
    .catch((error: unknown): null => {
      if (error instanceof GitHubNotFoundError) return null
      throw error
    })
  if (info === null) {
    const message = `${source.fullName} no longer exists on GitHub or is not accessible`
    return { ok: false, code: 'GITHUB_NOT_FOUND', reason: 'source_repo_not_found', message }
  }
  if (info.id !== source.repoId) {
    const message = `${source.fullName} now resolves to repository id ${info.id}, expected ${source.repoId}`
    return { ok: false, code: 'REPO_IDENTITY_MISMATCH', reason: 'source_repo_mismatch', message }
  }
  // Read after the await: a policy saved while GitHub answered already applies.
  const policy = resolveEffectiveRepoPolicy(deps.config, deps.store, deps.logger)
  const blog = `${deps.config.blog.owner}/${deps.config.blog.repo}`
  const reason = evaluateRepositoryPolicy(policy, info.fullName, info.private, blog, deps.getBlogRepoId?.(), info.id)
  if (reason === null) return { ok: true, info }
  return {
    ok: false,
    code: isPrivateViolation(policy, info, reason) ? 'PRIVATE_REPO_POLICY_VIOLATION' : 'SOURCE_REPO_POLICY_VIOLATION',
    reason,
    message: `${info.fullName} is rejected by policy (${reason})`
  }
}
