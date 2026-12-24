/** Wire types of `/api/policy*`: which source repositories become articles. */

export type PolicyMode = 'all' | 'selected'
export type PolicySource = 'env' | 'stored' | 'invalid_fail_closed'
export type PolicyAuthMode = 'pat' | 'app'

export interface OwnerPolicyRuleDto {
  readonly owner: string
  readonly mode: PolicyMode
  readonly repos: readonly string[]
  readonly includePrivate: boolean
}

export interface RuntimeRepoPolicyDto {
  readonly version: 1
  readonly allowPrivateRepos: boolean
  readonly owners: readonly OwnerPolicyRuleDto[]
}

export interface EnvPolicySummaryDto {
  readonly allowedRepos: readonly string[]
  readonly allowAllPublicRepos: boolean
  readonly allowPrivateRepos: boolean
  readonly deniedRepos: readonly string[]
  readonly seedPolicy: RuntimeRepoPolicyDto
  readonly hasMixedWildcardPrivateEnv: boolean
}

export interface RepoPolicyResponse {
  readonly ok: true
  readonly source: PolicySource
  readonly policy: RuntimeRepoPolicyDto | null
  readonly envDefaults: EnvPolicySummaryDto
  readonly blogRepo: string
  /** `true` = public, `false` = private, `null` = unknown. */
  readonly blogRepoPublic: boolean | null
  readonly authMode: PolicyAuthMode
  readonly updatedAtMs: number | null
  readonly storedInvalid: boolean
}

export type DiscoveryWarningCode =
  | 'fine_grained_pat_orgs_limited'
  | 'pat_missing_org_scope'
  | 'pat_missing_repo_metadata'
  | 'owners_truncated'
  | 'repos_truncated'
  | 'app_installation_pinned'
  | 'app_not_installed_on_owner'
  | 'user_identity_unavailable'

export interface DiscoveredOwnerDto {
  readonly login: string
  readonly type: 'User' | 'Organization'
  readonly avatarUrl: string | null
  readonly installationId?: number
  readonly repositorySelection?: 'all' | 'selected' | 'none'
}

export interface PolicyGitHubOwnersResponse {
  readonly ok: true
  readonly authMode: PolicyAuthMode
  readonly owners: readonly DiscoveredOwnerDto[]
  readonly truncated: boolean
  readonly warnings: readonly DiscoveryWarningCode[]
}

export interface PolicyGitHubRepoItemDto {
  readonly name: string
  readonly fullName: string
  readonly private: boolean
  readonly archived: boolean
  readonly disabled: boolean
  readonly fork: boolean
  readonly pushedAtMs: number | null
  readonly isBlogRepo: boolean
  readonly isDenied: boolean
}

export interface PolicyGitHubOwnerReposResponse {
  readonly ok: true
  readonly owner: string
  readonly repos: readonly PolicyGitHubRepoItemDto[]
  readonly truncated: boolean
  readonly includesPrivate: boolean
  readonly warnings: readonly DiscoveryWarningCode[]
}
