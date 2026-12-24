import type { AppConfig, PolicyConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import { PolicyUnavailableError } from '@/errors'
import type { Logger } from '@/logger'
import {
  isPolicyRepoName,
  LOWER_OWNER_PATTERN,
  type OwnerPolicyRule,
  REPO_POLICY_KEY,
  type RuntimeRepoPolicy,
  RuntimeRepoPolicySchema
} from '@/settings/repo-policy-schema'

/**
 * Effective SOURCE repository policy (Workers-portable). Every enforcement point calls
 * `resolveEffectiveRepoPolicy` at the time of use, so a saved policy applies without a restart.
 *
 * - nothing stored: the env policy, unchanged;
 * - a valid stored policy replaces the env ALLOW rules (env `DENIED_REPOS` always stays in force);
 * - a malformed stored policy rejects every repository and never falls back to env;
 * - a failed storage read throws the retryable `PolicyUnavailableError`: nothing is allowed, nothing is rejected.
 */

export type PolicySource = 'env' | 'stored' | 'invalid_fail_closed'

export type EffectiveRepoPolicy =
  | {
      readonly source: 'env'
      readonly deniedRepos: readonly string[]
      readonly allowedRepos: readonly string[]
      readonly allowAllPublicRepos: boolean
      readonly allowPrivateRepos: boolean
    }
  | {
      readonly source: 'stored'
      /** Always env `DENIED_REPOS`. */
      readonly deniedRepos: readonly string[]
      readonly allowPrivateRepos: boolean
      readonly owners: readonly OwnerPolicyRule[]
    }
  | {
      readonly source: 'invalid_fail_closed'
      /** Always env `DENIED_REPOS`. */
      readonly deniedRepos: readonly string[]
      readonly allowPrivateRepos: false
    }

export interface LoadedRepoPolicy {
  readonly effective: EffectiveRepoPolicy
  readonly stored: RuntimeRepoPolicy | null
  readonly updatedAtMs: number | null
  readonly storedInvalid: boolean
}

export type PolicyStorePort = Pick<BlogwriterStore, 'getSettingJson'>

type PolicyScope = Pick<AppConfig, 'blog' | 'policy'>

/** Matches `owner/repo` and `owner/*` patterns (already lower-cased by config). */
export const matchesRepoPattern = (patterns: readonly string[], fullName: string): boolean => {
  const owner = fullName.slice(0, fullName.indexOf('/'))
  return patterns.some((pattern) => pattern === fullName || pattern === `${owner}/*`)
}

export const isBlogRepoName = (config: Pick<AppConfig, 'blog'>, fullName: string): boolean =>
  fullName.toLowerCase() === `${config.blog.owner}/${config.blog.repo}`.toLowerCase()

export const isDeniedRepoName = (config: Pick<AppConfig, 'policy'>, fullName: string): boolean =>
  matchesRepoPattern(config.policy.deniedRepos, fullName.toLowerCase())

export const fromEnvPolicyConfig = (
  policy: Pick<PolicyConfig, 'allowedRepos' | 'allowAllPublicRepos' | 'allowPrivateRepos' | 'deniedRepos'>
): Extract<EffectiveRepoPolicy, { source: 'env' }> => ({
  source: 'env',
  deniedRepos: policy.deniedRepos,
  allowedRepos: policy.allowedRepos,
  allowAllPublicRepos: policy.allowAllPublicRepos,
  allowPrivateRepos: policy.allowPrivateRepos
})

/** The effective view of an already validated stored policy. */
export const fromStoredPolicy = (
  config: Pick<AppConfig, 'policy'>,
  stored: RuntimeRepoPolicy
): Extract<EffectiveRepoPolicy, { source: 'stored' }> => ({
  source: 'stored',
  deniedRepos: config.policy.deniedRepos,
  allowPrivateRepos: stored.allowPrivateRepos,
  owners: stored.owners
})

type StoredRead =
  | { readonly kind: 'none' }
  | { readonly kind: 'valid'; readonly policy: RuntimeRepoPolicy; readonly updatedAtMs: number }
  | { readonly kind: 'invalid'; readonly updatedAtMs: number }

/** Runs one policy storage access; a failure surfaces as the retryable `PolicyUnavailableError`. */
export const accessPolicyStore = <T>(access: () => T): T => {
  try {
    return access()
  } catch (error) {
    throw new PolicyUnavailableError({ cause: error })
  }
}

const readStored = (store: PolicyStorePort, logger: Logger | undefined): StoredRead => {
  const row = accessPolicyStore(() => store.getSettingJson(REPO_POLICY_KEY))
  if (row === null) return { kind: 'none' }
  try {
    const parsed = RuntimeRepoPolicySchema.safeParse(JSON.parse(row.valueJson))
    if (parsed.success) return { kind: 'valid', policy: parsed.data, updatedAtMs: row.updatedAtMs }
    logger?.error('stored repository policy is invalid; rejecting every repository', {
      issues: parsed.error.issues.map((issue) => issue.message)
    })
  } catch (error) {
    logger?.error('stored repository policy is not valid JSON; rejecting every repository', { error })
  }
  return { kind: 'invalid', updatedAtMs: row.updatedAtMs }
}

/**
 * Reads and re-validates the stored policy. A malformed document fails closed (`storedInvalid`); a storage failure
 * throws `PolicyUnavailableError`, which callers must never turn into an "ignored" or env-default answer.
 */
export function loadRuntimeRepoPolicy(
  config: Pick<AppConfig, 'policy'>,
  store: PolicyStorePort,
  logger?: Logger
): LoadedRepoPolicy {
  const read = readStored(store, logger)
  switch (read.kind) {
    case 'none':
      return { effective: fromEnvPolicyConfig(config.policy), stored: null, updatedAtMs: null, storedInvalid: false }
    case 'valid':
      return {
        effective: fromStoredPolicy(config, read.policy),
        stored: read.policy,
        updatedAtMs: read.updatedAtMs,
        storedInvalid: false
      }
    case 'invalid':
      return {
        effective: {
          source: 'invalid_fail_closed',
          deniedRepos: config.policy.deniedRepos,
          allowPrivateRepos: false
        },
        stored: null,
        updatedAtMs: read.updatedAtMs,
        storedInvalid: true
      }
  }
}

/** The policy in force right now. Call at the time of use; never keep the result across awaits or requests. */
export const resolveEffectiveRepoPolicy = (
  config: Pick<AppConfig, 'policy'>,
  store: PolicyStorePort,
  logger?: Logger
): EffectiveRepoPolicy => loadRuntimeRepoPolicy(config, store, logger).effective

/** Whether listing `owner`'s PRIVATE repositories is worthwhile (each repository is still evaluated on its own). */
export function allowsPrivateForOwner(policy: EffectiveRepoPolicy, owner: string): boolean {
  if (policy.source !== 'stored') return policy.allowPrivateRepos
  const login = owner.trim().toLowerCase()
  return policy.allowPrivateRepos && policy.owners.some((rule) => rule.owner === login && rule.includePrivate)
}

/** Whether any private repository can currently be a source (drives the public-blog startup warning). */
export const allowsAnyPrivateRepo = (policy: EffectiveRepoPolicy): boolean =>
  policy.allowPrivateRepos && (policy.source !== 'stored' || policy.owners.some((rule) => rule.includePrivate))

interface EnvEntry {
  readonly owner: string
  readonly repo: string
}

const toEnvEntry = (pattern: string): readonly EnvEntry[] => {
  const [owner, repo] = pattern.split('/')
  if (owner === undefined || repo === undefined || !LOWER_OWNER_PATTERN.test(owner)) return []
  return repo === '*' || isPolicyRepoName(repo) ? [{ owner, repo }] : []
}

/**
 * Initial Web UI form derived from env. It never widens access: `owner/*` always seeds `includePrivate: false`
 * (also when exact entries exist next to it), and entries that can never be a source (the blog repository, exact
 * denied repositories, names GitHub does not allow) are left out.
 */
export function envPolicyToSeed(config: PolicyScope): {
  readonly seedPolicy: RuntimeRepoPolicy
  readonly hasMixedWildcardPrivateEnv: boolean
} {
  const { allowedRepos, allowPrivateRepos } = config.policy
  const entries = allowedRepos.flatMap(toEnvEntry)
  const perOwner = [...new Set(entries.map((entry) => entry.owner))].map((owner) => {
    const repos = [...new Set(entries.filter((entry) => entry.owner === owner).map((entry) => entry.repo))]
    const exact = repos.filter((repo) => repo !== '*')
    return { owner, wildcard: exact.length < repos.length, exact }
  })
  const owners = perOwner.flatMap(({ owner, wildcard, exact }): readonly OwnerPolicyRule[] => {
    if (wildcard) return [{ owner, mode: 'all', repos: [], includePrivate: false }]
    const repos = exact.filter((repo) => findExclusion(config, `${owner}/${repo}`) === null)
    return repos.length === 0 ? [] : [{ owner, mode: 'selected', repos, includePrivate: allowPrivateRepos }]
  })
  return {
    seedPolicy: { version: 1, allowPrivateRepos, owners },
    hasMixedWildcardPrivateEnv: perOwner.some(({ wildcard, exact }) => wildcard && exact.length > 0)
  }
}

const findExclusion = (config: PolicyScope, fullName: string): string | null => {
  if (isBlogRepoName(config, fullName)) return `${fullName} is the blog output repository and cannot be a source`
  return isDeniedRepoName(config, fullName) ? `${fullName} is denied by DENIED_REPOS` : null
}

/** Explicitly selected repositories that could never be a source (`422`); `mode: 'all'` owners are always fine. */
export const findRepoPolicyProblems = (config: PolicyScope, policy: RuntimeRepoPolicy): readonly string[] =>
  policy.owners.flatMap((rule) =>
    rule.repos.flatMap((repo) => {
      const problem = findExclusion(config, `${rule.owner}/${repo}`)
      return problem === null ? [] : [problem]
    })
  )

/** Body of `GET /api/policy` (contains no secrets). */
export function toPublicRepoPolicyView(config: AppConfig, loaded: LoadedRepoPolicy, blogRepoPrivate?: boolean) {
  const { allowedRepos, allowAllPublicRepos, allowPrivateRepos, deniedRepos } = config.policy
  return {
    ok: true as const,
    source: loaded.effective.source,
    policy: loaded.stored,
    envDefaults: { allowedRepos, allowAllPublicRepos, allowPrivateRepos, deniedRepos, ...envPolicyToSeed(config) },
    blogRepo: `${config.blog.owner}/${config.blog.repo}`,
    blogRepoPublic: blogRepoPrivate === undefined ? null : !blogRepoPrivate,
    authMode: config.github.auth.mode,
    updatedAtMs: loaded.updatedAtMs,
    storedInvalid: loaded.storedInvalid
  }
}
