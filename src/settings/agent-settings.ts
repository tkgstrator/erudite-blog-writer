import {
  type AgentEffort,
  type AppConfig,
  CLOUD_PROVIDERS,
  ConfigError,
  type LlmConfig,
  type LlmProviderName
} from '@/config-core'
import {
  describeOriginProblem,
  editorLayers,
  firstDefined,
  mergeLlm,
  type ResolvedLlm,
  resolveLlm,
  writerLayers
} from '@/settings/agent-merge'
import type { AgentHarness, RoleAgentConfig, RuntimeAgentSettings } from '@/settings/agent-schema'

export type { AgentEffort } from '@/config-core'
export { isTrustedKeyOrigin, normalizeRepoKey } from '@/settings/agent-merge'
export {
  type AgentHarness,
  type AgentOverrideFields,
  MAX_BASE_URL_LENGTH,
  MAX_MODEL_LENGTH,
  MAX_REPO_OVERRIDES,
  MAX_STYLE_PROMPT_LENGTH,
  REPO_OVERRIDE_KEY_PATTERN,
  RepoAgentOverrideSchema,
  type RoleAgentConfig,
  RoleAgentConfigSchema,
  type RuntimeAgentSettings,
  RuntimeAgentSettingsSchema
} from '@/settings/agent-schema'

/**
 * Runtime Agent / LLM settings resolution (Writer / Editor roles, repo overrides, env defaults).
 * Pure and runtime-portable: no I/O, no clock, no `process.env`.
 *
 * Secrets are NEVER part of these settings: API keys and `timeoutMs` always come from `config.llm` (env / secrets).
 */

export type EffectiveAgentConfig = Readonly<{ llm: LlmConfig; stylePrompt: string | undefined }>

export type EditorAgentConfig = Readonly<{
  enabled: boolean
  llm: LlmConfig
  instructions: string | undefined
}>

/** Secret-free projection of an effective agent configuration (safe to return over HTTP). */
export type PublicAgentView = Readonly<{
  provider: LlmProviderName
  model: string
  baseUrl: string | undefined
  supportsStructuredOutputs: boolean
  temperature: number
  maxTokens: number
  timeoutMs: number
  effort: AgentEffort | undefined
  stylePrompt: string | undefined
  /** Whether the effective provider's API key is configured in the environment / secrets. Value never exposed. */
  hasApiKey: boolean
}>

export type PublicRoleView = Readonly<Omit<PublicAgentView, 'stylePrompt'> & { harness: AgentHarness | undefined }> &
  Readonly<{ instructions: string | undefined }>

export type PublicSettingsView = Readonly<{
  effective: PublicAgentView
  overrides: RuntimeAgentSettings
  envDefaults: PublicAgentView
  /** Per-provider "is the env-only API key configured" flags (booleans ONLY; zero secrets). */
  providerKeys: Readonly<Record<LlmProviderName, boolean>>
  effectiveRoles: Readonly<{ writer: PublicRoleView; editor: PublicRoleView & Readonly<{ enabled: boolean }> }>
}>

export const EMPTY_AGENT_SETTINGS: RuntimeAgentSettings = {}

const writerResolved = (config: AppConfig, settings: RuntimeAgentSettings | null, repo: string | undefined) =>
  resolveLlm(config, writerLayers(settings, repo))

function mergeAgentConfig(
  config: AppConfig,
  settings: RuntimeAgentSettings | null,
  sourceRepoFullName: string | undefined
): EffectiveAgentConfig {
  const stylePrompt = firstDefined(writerLayers(settings, sourceRepoFullName).map((layer) => layer.stylePrompt))
  return {
    llm: writerResolved(config, settings, sourceRepoFullName).llm,
    stylePrompt: stylePrompt === undefined ? config.blog.stylePrompt : stylePrompt === null ? undefined : stylePrompt
  }
}

const PROVIDER_KEY_ENV: Readonly<Record<LlmProviderName, string>> = {
  openai: 'OPENAI_API_KEY (or LLM_API_KEY)',
  anthropic: 'ANTHROPIC_API_KEY (or LLM_API_KEY)',
  google: 'GOOGLE_API_KEY (or LLM_API_KEY)',
  'openai-compatible': 'LLM_API_KEY'
}

/** Human-readable reason why `llm` cannot be used to call a model, or `undefined` when it is usable. */
export function describeAgentConfigProblem(llm: LlmConfig): string | undefined {
  if (llm.provider === 'openai-compatible' && llm.baseUrl === undefined) {
    return 'provider openai-compatible requires a baseUrl (set LLM_BASE_URL or override baseUrl)'
  }
  if (CLOUD_PROVIDERS.includes(llm.provider) && llm.apiKey === '') {
    return `provider ${llm.provider} requires ${PROVIDER_KEY_ENV[llm.provider]} to be configured in the environment`
  }
  return undefined
}

/** Untrusted key origin first (its blanked key would otherwise read as "missing key"), then usability. */
const describeResolvedProblem = (resolved: ResolvedLlm): string | undefined => {
  const origin = describeOriginProblem(resolved)
  return origin === undefined ? describeAgentConfigProblem(resolved.llm) : origin
}

/**
 * Resolves the Writer configuration for one job: `repoOverride ?? roles.writer ?? globalOverride ?? envConfig`,
 * field by field. API keys / `timeoutMs` ALWAYS come from `config.llm`. `roles.writer.instructions` is appended to
 * the style prompt. Throws `ConfigError` when the result is unusable.
 */
export function resolveEffectiveAgentConfig(
  config: AppConfig,
  overrides: RuntimeAgentSettings | null,
  sourceRepoFullName?: string
): EffectiveAgentConfig {
  const merged = mergeAgentConfig(config, overrides, sourceRepoFullName)
  const problem = describeResolvedProblem(writerResolved(config, overrides, sourceRepoFullName))
  if (problem !== undefined) {
    const scope = sourceRepoFullName === undefined ? 'global settings' : `settings for ${sourceRepoFullName}`
    throw new ConfigError(`Invalid effective agent config (${scope}): ${problem}`)
  }
  const instructions = overrides?.roles?.writer?.instructions
  if (instructions === undefined || instructions === null) return merged
  const style = merged.stylePrompt
  return { ...merged, stylePrompt: style === undefined ? instructions : `${style}\n\n${instructions}` }
}

/** Alias matching the design document naming. */
export const resolveJobAgentConfig = resolveEffectiveAgentConfig

/**
 * Resolves the Editor role (`roles.editor` over the global override over env). `enabled` only says whether the
 * automatic post-write polish runs; on-demand polishing works whenever the config is usable. Never throws:
 * `null` when the resolved provider/model cannot be used (e.g. missing env-only API key).
 */
export function resolveEditorAgentConfig(
  config: AppConfig,
  overrides: RuntimeAgentSettings | null
): EditorAgentConfig | null {
  const resolved = resolveLlm(config, editorLayers(overrides))
  if (describeResolvedProblem(resolved) !== undefined) return null
  const llm = resolved.llm
  const role = overrides?.roles?.editor
  const instructions = role?.instructions
  return {
    enabled: role?.enabled === true,
    llm,
    instructions: instructions === undefined || instructions === null ? undefined : instructions
  }
}

/**
 * Checks that the global override, every per-repo override and the Editor role still resolve to a usable
 * configuration (an untrusted cloud `baseUrl` is always rejected; a missing key only for an enabled Editor).
 * Returns one message per problem (empty when valid). Used to reject `PUT /api/settings` with 422.
 */
export function findAgentSettingsProblems(config: AppConfig, settings: RuntimeAgentSettings): readonly string[] {
  const global = describeResolvedProblem(writerResolved(config, settings, undefined))
  const repoKeys = Object.keys(settings.repoOverrides === undefined ? {} : settings.repoOverrides)
  const perRepo = repoKeys.flatMap((repo) => {
    const problem = describeResolvedProblem(writerResolved(config, settings, repo))
    return problem === undefined ? [] : [`${repo}: ${problem}`]
  })
  const editor = resolveLlm(config, editorLayers(settings))
  const editorProblem =
    settings.roles?.editor?.enabled === true ? describeResolvedProblem(editor) : describeOriginProblem(editor)
  return [
    ...(global === undefined ? [] : [`global: ${global}`]),
    ...perRepo,
    ...(editorProblem === undefined ? [] : [`editor: ${editorProblem}`])
  ]
}

/** Drops any credentials that may be embedded in an env-provided base URL before exposing it. */
const sanitizeBaseUrl = (value: string | undefined): string | undefined => {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    url.username = ''
    url.password = ''
    return url.toString()
  } catch {
    return undefined
  }
}

const toPublicLlm = (llm: LlmConfig) => ({
  provider: llm.provider,
  model: llm.model,
  baseUrl: sanitizeBaseUrl(llm.baseUrl),
  supportsStructuredOutputs: llm.supportsStructuredOutputs,
  temperature: llm.temperature,
  maxTokens: llm.maxTokens,
  timeoutMs: llm.timeoutMs,
  effort: llm.effort,
  hasApiKey: llm.apiKey !== ''
})

const toPublicAgentView = (config: EffectiveAgentConfig): PublicAgentView => ({
  ...toPublicLlm(config.llm),
  stylePrompt: config.stylePrompt
})

const toPublicRoleView = (llm: LlmConfig, role: RoleAgentConfig | undefined): PublicRoleView => {
  const instructions = role?.instructions
  return {
    ...toPublicLlm(llm),
    harness: role?.harness,
    instructions: instructions === null ? undefined : instructions
  }
}

const hasKey = (value: string | undefined): boolean => value !== undefined && value !== ''

/** Settings DTO for the Web UI. Contains ZERO secrets (booleans only). Never throws on stale overrides. */
export function toPublicSettingsView(config: AppConfig, overrides: RuntimeAgentSettings | null): PublicSettingsView {
  const keys = config.llm.providerApiKeys
  const editor = overrides?.roles?.editor
  return {
    effective: toPublicAgentView(mergeAgentConfig(config, overrides, undefined)),
    overrides: overrides === null ? EMPTY_AGENT_SETTINGS : overrides,
    envDefaults: toPublicAgentView(mergeAgentConfig(config, null, undefined)),
    providerKeys: {
      openai: hasKey(keys.openai),
      anthropic: hasKey(keys.anthropic),
      google: hasKey(keys.google),
      'openai-compatible': hasKey(keys['openai-compatible'])
    },
    effectiveRoles: {
      writer: toPublicRoleView(mergeAgentConfig(config, overrides, undefined).llm, overrides?.roles?.writer),
      editor: {
        ...toPublicRoleView(mergeLlm(config, editorLayers(overrides)), editor),
        enabled: editor?.enabled === true
      }
    }
  }
}
