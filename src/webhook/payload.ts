import { z } from 'zod'
import type { AppConfig } from '@/config-core'

/** Subset of the GitHub `pull_request` webhook payload that blogwriter depends on. */
export const PullRequestEventSchema = z.object({
  action: z.string().nonempty(),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string().min(3),
    private: z.boolean(),
    default_branch: z.string().nonempty()
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
    title: z.string().nonempty(),
    merged: z.boolean(),
    merge_commit_sha: z.string().nullish(),
    merged_at: z.string().nullish(),
    base: z.object({ ref: z.string().nonempty() }),
    /** `head.repo` is `null` when the fork was deleted; treated as a fork PR (fail-closed). */
    head: z.object({ repo: z.object({ id: z.number().int().positive() }).nullable().optional() }).optional(),
    user: z.object({ login: z.string().nonempty(), type: z.string().nonempty() }),
    labels: z.array(z.object({ name: z.string().nonempty() }))
  })
})

export type PullRequestEvent = z.infer<typeof PullRequestEventSchema>

export const SHA_PATTERN = /^[0-9a-f]{40}$/i

/** Optional runtime facts that are not part of `AppConfig` (resolved at startup). */
export interface PolicyContext {
  readonly blogRepoId?: number | undefined
}

type Policy = AppConfig['policy']

/** Matches `owner/repo` and `owner/*` patterns (already lower-cased by config). */
const matchesPattern = (patterns: readonly string[], fullName: string): boolean => {
  const owner = fullName.slice(0, fullName.indexOf('/'))
  return patterns.some((pattern) => pattern === fullName || pattern === `${owner}/*`)
}

/**
 * Shared fail-closed repository gate (webhook ingestion, commit scans and digest execution):
 * self-loop -> denylist -> private exact-allowlist (with explicit opt-in) -> public allowlist / allow-all flag.
 * Returns the deterministic rejection reason, or `null` when the repository is allowed.
 */
export function evaluateRepositoryPolicy(
  policy: Policy,
  repoFullName: string,
  isPrivate: boolean,
  blogRepoFullName: string,
  blogRepoId?: number | undefined,
  repoId?: number | undefined
): string | null {
  const fullName = repoFullName.trim().toLowerCase()
  const selfById = blogRepoId !== undefined && repoId !== undefined && repoId === blogRepoId
  if (fullName === blogRepoFullName.trim().toLowerCase() || selfById) return 'self_loop'
  if (matchesPattern(policy.deniedRepos, fullName)) return 'repo_denied'
  if (isPrivate) {
    if (!policy.allowPrivateRepos) return 'private_repo_disabled'
    return policy.allowedRepos.includes(fullName) ? null : 'repo_not_allowed'
  }
  if (matchesPattern(policy.allowedRepos, fullName) || policy.allowAllPublicRepos) return null
  return 'repo_not_allowed'
}

const branchAllowed = (policy: Policy, event: PullRequestEvent): boolean => {
  const base = event.pull_request.base.ref
  if (policy.targetBranchMode === 'any') return true
  if (policy.targetBranchMode === 'allowlist') return policy.targetBranchAllowlist.includes(base)
  return base === event.repository.default_branch
}

const isIgnoredAuthor = (policy: Policy, user: PullRequestEvent['pull_request']['user']): boolean =>
  policy.ignoreBotPrs && (user.type === 'Bot' || policy.ignoredActors.includes(user.login.toLowerCase()))

/**
 * Returns the ignore reason for a `pull_request` event, or `null` when it must be enqueued.
 * Pure: every filter is evaluated in a fixed order so the audit reason is deterministic.
 */
export function ignoreReason(
  config: AppConfig,
  event: PullRequestEvent,
  context: PolicyContext,
  blogFullName: string
): string | null {
  const { pull_request: pr, repository } = event
  if (event.action !== 'closed' || !pr.merged) return 'not_merged'
  if (typeof pr.merge_commit_sha !== 'string' || !SHA_PATTERN.test(pr.merge_commit_sha)) return 'missing_merge_sha'
  if (typeof pr.merged_at !== 'string' || !Number.isFinite(Date.parse(pr.merged_at))) return 'missing_merged_at'
  if (repository.full_name.toLowerCase() === blogFullName || repository.id === context.blogRepoId) return 'self_loop'
  if (pr.head?.repo?.id !== repository.id) return 'fork_pr'
  const repoReason = evaluateRepositoryPolicy(
    config.policy,
    repository.full_name,
    repository.private,
    blogFullName,
    context.blogRepoId,
    repository.id
  )
  if (repoReason !== null) return repoReason
  if (!branchAllowed(config.policy, event)) return 'branch_filtered'
  if (isIgnoredAuthor(config.policy, pr.user)) return 'bot_author'
  const labels = pr.labels.map((label) => label.name.toLowerCase())
  if (config.policy.skipLabels.some((label) => labels.includes(label))) return 'skip_label'
  return null
}
