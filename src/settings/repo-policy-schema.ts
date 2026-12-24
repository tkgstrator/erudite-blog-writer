import { z } from 'zod'

/**
 * Zod schema of the runtime SOURCE repository policy (Web UI -> `app_settings['repo_policy']`). Pure and
 * runtime-portable. Strict on purpose: a stored document that fails this schema rejects every repository.
 */

/** `app_settings` key holding the operator's source repository policy. */
export const REPO_POLICY_KEY = 'repo_policy'
export const MAX_POLICY_OWNERS = 50
export const MAX_REPOS_PER_OWNER = 200
export const MAX_TOTAL_POLICY_REPOS = 500

/** Lowercase GitHub user / organization login. */
export const LOWER_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/
/** Lowercase repository name without the `owner/` prefix (`.` and `..` are rejected separately). */
export const LOWER_REPO_NAME_PATTERN = /^[a-z0-9_.-]{1,100}$/

export interface OwnerPolicyRule {
  readonly owner: string
  /** `all` = every repository of the owner; `selected` = only `repos`. */
  readonly mode: 'all' | 'selected'
  /** Lowercase repository names without the owner; empty iff `mode === 'all'`. */
  readonly repos: readonly string[]
  /** Explicit per-owner private opt-in (effective only together with the global switch). */
  readonly includePrivate: boolean
}

export interface RuntimeRepoPolicy {
  readonly version: 1
  /** Global private master switch. */
  readonly allowPrivateRepos: boolean
  /** `[]` is valid and means "match nothing" (ingestion paused). */
  readonly owners: readonly OwnerPolicyRule[]
}

export const isPolicyRepoName = (name: string): boolean =>
  LOWER_REPO_NAME_PATTERN.test(name) && name !== '.' && name !== '..'

const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length

const OwnerPolicyRuleSchema = z
  .strictObject({
    owner: z.string().regex(LOWER_OWNER_PATTERN, 'owner must be a lowercase GitHub user or organization name'),
    mode: z.enum(['all', 'selected']),
    repos: z
      .array(z.string().refine(isPolicyRepoName, 'repos must be lowercase repository names without the owner'))
      .max(MAX_REPOS_PER_OWNER),
    includePrivate: z.boolean()
  })
  .superRefine((rule, ctx) => {
    const problem =
      rule.mode === 'all' && rule.repos.length > 0
        ? 'repos must be empty when mode is "all"'
        : rule.mode === 'selected' && rule.repos.length === 0
          ? 'repos must not be empty when mode is "selected"'
          : isUnique(rule.repos)
            ? null
            : 'repos must be unique'
    if (problem !== null) ctx.addIssue({ code: 'custom', path: ['repos'], message: problem })
  })

export const RuntimeRepoPolicySchema: z.ZodType<RuntimeRepoPolicy> = z
  .strictObject({
    version: z.literal(1),
    allowPrivateRepos: z.boolean(),
    owners: z.array(OwnerPolicyRuleSchema).max(MAX_POLICY_OWNERS)
  })
  .superRefine((policy, ctx) => {
    if (!isUnique(policy.owners.map((rule) => rule.owner))) {
      ctx.addIssue({ code: 'custom', path: ['owners'], message: 'owners must be unique' })
    }
    if (policy.owners.reduce((sum, rule) => sum + rule.repos.length, 0) > MAX_TOTAL_POLICY_REPOS) {
      const message = `at most ${MAX_TOTAL_POLICY_REPOS} repositories may be selected in total`
      ctx.addIssue({ code: 'custom', path: ['owners'], message })
    }
  })
