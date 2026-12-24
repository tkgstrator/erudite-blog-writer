/**
 * Wire types of the admin REST API (`src/api/*`). Kept in sync by hand: the server never leaks secrets, so these
 * are plain projections of the sanitized DTOs.
 */

export type RuntimeName = 'docker' | 'cloudflare-workers'

export type LifecycleState = 'reserving' | 'active' | 'frozen' | 'completed' | 'abandoned'
export type JobStatus = 'pending' | 'running' | 'completed' | 'failed'
export type DraftState = 'absent' | 'true' | 'false'
export type LlmProvider = 'openai' | 'anthropic' | 'google' | 'openai-compatible'
export type AgentEffort = 'low' | 'medium' | 'high' | 'max'
export type AgentHarness = 'claude-code' | 'codex' | 'antigravity' | 'custom'
export type JobKind = 'pr' | 'commit_digest'

export type * from '@web/lib/commit-types'
export type * from '@web/lib/policy-types'

export const LIFECYCLE_STATES: readonly LifecycleState[] = ['reserving', 'active', 'frozen', 'completed', 'abandoned']
export const JOB_STATUSES: readonly JobStatus[] = ['pending', 'running', 'completed', 'failed']
export const LLM_PROVIDERS: readonly LlmProvider[] = ['openai', 'anthropic', 'google', 'openai-compatible']
export const AGENT_EFFORTS: readonly AgentEffort[] = ['low', 'medium', 'high', 'max']

// ─── Auth / status ──────────────────────────────────────────────────────────

export interface AuthCheckResponse {
  readonly ok: true
  /** `owner/repo` of the target blog repository. */
  readonly blogRepo: string
  readonly baseBranch: string
  readonly runtime: RuntimeName
}

export interface MergedPrRef {
  readonly number: number
  readonly sha: string
  readonly title?: string
}

export interface DraftLifecycleDto {
  readonly id: number
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly lifecycleState: LifecycleState
  readonly baseOid: string
  readonly branchName: string
  readonly filePath: string
  readonly prNumber: number | null
  readonly statusCommentId: number | null
  readonly lastCommitOid: string | null
  readonly mergedPrs: readonly MergedPrRef[]
  readonly createdAtMs: number
  readonly updatedAtMs: number
  /** Blog draft PR URL (`null` until the PR exists). */
  readonly prUrl: string | null
}

export interface JobDto {
  readonly id: number
  readonly sourceRepoId: number
  readonly sourceRepoFullName: string
  readonly prNumber: number
  readonly mergeCommitSha: string
  readonly deliveryId: string
  readonly prTitle: string
  readonly prUrl: string
  readonly baseBranch: string
  readonly mergedAtMs: number
  readonly status: JobStatus
  readonly attempts: number
  readonly maxAttempts: number
  readonly reconcileOnly: boolean
  readonly jobKind: JobKind
  /** Commit digest jobs only: the selected commit SHAs (empty for PR jobs). */
  readonly commitShas: readonly string[]
  readonly externalWriteStarted?: boolean
  readonly hasDigestNote?: boolean
  readonly nextRunAtMs: number
  readonly leaseUntilMs: number | null
  readonly lifecycleId: number | null
  readonly resultPrNumber: number | null
  readonly resultCommitOid: string | null
  readonly lastErrorCode: string | null
  readonly lastErrorMessage: string | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
  readonly completedAtMs: number | null
}

export interface QueueStatsDto {
  readonly jobs: Readonly<Record<JobStatus, number>>
  readonly lifecycles: Readonly<Record<LifecycleState, number>>
}

export interface StatusResponse {
  readonly ok: true
  readonly queue: QueueStatsDto
  readonly lifecycles: readonly DraftLifecycleDto[]
  readonly recentJobs: readonly JobDto[]
}

export interface RetryJobResponse {
  readonly ok: true
  readonly jobId: number
  readonly status: 'pending'
}

// ─── Replay ─────────────────────────────────────────────────────────────────

export interface ReplayRequest {
  /** `owner/repo` of the merged source PR. */
  readonly repo: string
  readonly prNumber: number
  readonly force?: boolean
  /** One-off writing instruction for this replay. */
  readonly note?: string
}

/** 202 `enqueued` or 200 `duplicate`. A 422 `replay_ignored` is thrown as `ApiError` (`body.reason`). */
export type ReplayResponse =
  | { readonly ok: true; readonly status: 'enqueued'; readonly jobId: number }
  | { readonly ok: true; readonly status: 'duplicate'; readonly reason: string }

// ─── Drafts ─────────────────────────────────────────────────────────────────

export interface DraftListResponse {
  readonly ok: true
  readonly drafts: readonly DraftLifecycleDto[]
  readonly blogRepo: string
}

/** Parsed article. `rawMarkdown` is `null` only when the file/branch cannot be read (`parseError` says why). */
export interface ArticleView {
  readonly rawMarkdown: string | null
  readonly frontmatter: Readonly<Record<string, unknown>> | null
  readonly extraFields: Readonly<Record<string, unknown>> | null
  readonly draftState: DraftState | null
  readonly body: string | null
  readonly parseError: string | null
}

/** Live branch snapshot (`GET` content and the `latest` of a `409 head_mismatch`). */
export interface DraftSnapshot extends ArticleView {
  /** Branch HEAD OID the article was read at (`null` when neither the branch nor `lastCommitOid` exist). */
  readonly headOid: string | null
  readonly branchExists: boolean
}

export interface DraftContentResponse extends DraftSnapshot {
  readonly ok: true
  readonly draft: DraftLifecycleDto
  readonly lifecycle: DraftLifecycleDto
  readonly writable: boolean
  readonly prUrl: string | null
  readonly prState: string | null
  readonly merged: boolean | null
  readonly isDraft: boolean | null
}

export interface FrontmatterInput {
  readonly title: string
  readonly date: string
  readonly description: string
  readonly tags: readonly string[]
  readonly authors: readonly string[]
}

export interface SaveRawRequest {
  readonly expectedHeadOid: string
  readonly rawMarkdown: string
}

export interface SaveStructuredRequest {
  readonly expectedHeadOid: string
  readonly frontmatter: FrontmatterInput
  readonly body: string
  readonly extraFields?: Readonly<Record<string, unknown>>
  readonly draftState?: DraftState
}

export type SaveDraftRequest = SaveRawRequest | SaveStructuredRequest

export interface SaveDraftResponse extends ArticleView {
  readonly ok: true
  /** `true` for a no-op save (no commit was created). */
  readonly unchanged?: boolean
  readonly commitOid: string
  readonly headOid: string
}

// ─── Agent settings ─────────────────────────────────────────────────────────

export interface RepoAgentOverride {
  readonly provider?: LlmProvider
  readonly model?: string
  /** `null` clears an inherited value. */
  readonly effort?: AgentEffort | null
  readonly baseUrl?: string | null
  readonly supportsStructuredOutputs?: boolean | null
  readonly temperature?: number
  readonly maxTokens?: number
  readonly stylePrompt?: string | null
}

/** One role (Writer / Editor). API keys are never part of a role: they live only in env / secrets. */
export interface RoleAgentConfig {
  readonly harness?: AgentHarness
  readonly provider?: LlmProvider
  readonly model?: string
  readonly effort?: AgentEffort | null
  readonly baseUrl?: string | null
  readonly supportsStructuredOutputs?: boolean | null
  readonly temperature?: number
  readonly maxTokens?: number
  /** Editor only: automatic polish after a draft is written. */
  readonly enabled?: boolean
  readonly instructions?: string | null
}

export interface RuntimeAgentSettings extends RepoAgentOverride {
  readonly roles?: { readonly writer?: RoleAgentConfig; readonly editor?: RoleAgentConfig }
  /** Lowercase `owner/repo` keys. */
  readonly repoOverrides?: Readonly<Record<string, RepoAgentOverride>>
}

export interface PublicAgentView {
  readonly provider: LlmProvider
  readonly model: string
  readonly baseUrl: string | undefined
  readonly supportsStructuredOutputs: boolean
  readonly temperature: number
  readonly maxTokens: number
  readonly timeoutMs: number
  readonly effort: AgentEffort | undefined
  readonly stylePrompt: string | undefined
  /** Whether the effective provider's API key is configured server-side. The key itself is never exposed. */
  readonly hasApiKey: boolean
}

export interface PublicRoleView extends Omit<PublicAgentView, 'stylePrompt'> {
  readonly harness: AgentHarness | undefined
  readonly instructions: string | undefined
}

export interface SettingsResponse {
  readonly ok: true
  readonly effective: PublicAgentView
  readonly overrides: RuntimeAgentSettings
  readonly envDefaults: PublicAgentView
  /** Per-provider "env-only API key is configured" flags (booleans only). */
  readonly providerKeys: Readonly<Record<LlmProvider, boolean>>
  readonly effectiveRoles: {
    readonly writer: PublicRoleView
    readonly editor: PublicRoleView & { readonly enabled: boolean }
  }
  readonly updatedAtMs: number | null
  /** A stored document exists but no longer validates (it is ignored until re-saved). */
  readonly storedInvalid: boolean
}

// ─── Discovered models (GET /api/models) ────────────────────────────────────

export interface DiscoveredModel {
  readonly id: string
  readonly provider: LlmProvider
  /** Harness hint derived from the model id. */
  readonly harness: AgentHarness
}

export interface ProviderModelsStatus {
  readonly provider: LlmProvider
  readonly status: 'ok' | 'unconfigured' | 'error'
  readonly count: number
  readonly error?: string
}

export interface ModelsResponse {
  readonly ok: true
  readonly models: readonly DiscoveredModel[]
  readonly providers: readonly ProviderModelsStatus[]
  readonly fetchedAtMs: number | null
}

// ─── Connectivity test ──────────────────────────────────────────────────────

export type ConnectivityTarget = 'writer' | 'editor' | 'global' | 'github'

export interface ConnectivityTestRequest {
  readonly target: ConnectivityTarget
  /** Unsaved form state to test instead of the stored settings. */
  readonly overrides?: RuntimeAgentSettings
}

export interface LlmConnectivityResult {
  readonly ok: true
  readonly target: 'writer' | 'editor' | 'global'
  readonly reachable: boolean
  readonly provider: LlmProvider
  readonly model: string
  readonly effort: AgentEffort | null
  readonly latencyMs: number
  readonly replyPreview?: string
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface GitHubConnectivityResult {
  readonly ok: true
  readonly target: 'github'
  readonly reachable: boolean
  readonly repo: string
  readonly baseBranch: string
  readonly branchExists?: boolean
  readonly latencyMs: number
  readonly errorCode?: string
  readonly errorMessage?: string
}

export type ConnectivityTestResponse = LlmConnectivityResult | GitHubConnectivityResult

// ─── Editor polish ──────────────────────────────────────────────────────────

export interface PolishDraftRequest {
  readonly title: string
  readonly body: string
  /** One-off operator instruction for this polish. */
  readonly instruction?: string
}

/** The polished body is only proposed: nothing is committed until the user saves. */
export interface PolishDraftResponse {
  readonly ok: true
  readonly body: string
  readonly summary: string
  readonly provider?: LlmProvider
  readonly model?: string
  readonly effort?: AgentEffort | null
}

// ─── Errors ─────────────────────────────────────────────────────────────────

/** JSON error envelope (`{ ok: false, error, ... }`); every field is optional because non-JSON bodies parse to `{}`. */
export interface ApiErrorBody {
  readonly ok?: false
  readonly error?: string
  readonly message?: string
  /** Zod issues (`400 invalid_request` / `invalid_settings`). */
  readonly issues?: readonly string[]
  /** Effective-config problems (`422 invalid_agent_config`). */
  readonly problems?: readonly string[]
  /** `409 head_mismatch`: the live branch snapshot. */
  readonly latest?: DraftSnapshot
  /** `422 replay_ignored`. */
  readonly reason?: string
  readonly status?: string
  readonly lifecycleState?: LifecycleState
  readonly prState?: string
  readonly merged?: boolean
  /** `409 pr_closed_after_commit`: the commit still landed. */
  readonly commitOid?: string
  /** Commit-digest conflicts (`409 commits_already_queued` / `commits_already_written`, `commits_not_found`). */
  readonly shas?: readonly string[]
  readonly code?: string
}
