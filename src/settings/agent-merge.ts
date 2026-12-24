import { type AppConfig, CLOUD_PROVIDERS, type LlmConfig, type LlmProviderName } from '@/config-core'
import type { AgentOverrideFields, RuntimeAgentSettings } from '@/settings/agent-schema'

/**
 * Layer merging for the runtime Agent settings (pure, runtime-portable). Env-only API keys are bound to the origin
 * of their env-configured base URL (or the provider's official endpoint): a runtime-supplied `baseUrl` on another
 * origin NEVER receives an env key.
 */

/** Fields shared by the repo override, the global override and a role (the role has no `stylePrompt`). */
export type Layer = Pick<
  AgentOverrideFields,
  'provider' | 'model' | 'effort' | 'baseUrl' | 'supportsStructuredOutputs' | 'temperature' | 'maxTokens'
> &
  Readonly<{ stylePrompt?: AgentOverrideFields['stylePrompt'] }>

/** Merged LLM config plus whether the env key may be sent to its `baseUrl` (`apiKey` is blanked when not). */
export type ResolvedLlm = Readonly<{ llm: LlmConfig; trustedOrigin: boolean }>

export function normalizeRepoKey(fullName: string): string {
  return fullName.trim().toLowerCase()
}

export const firstDefined = <T>(values: readonly (T | undefined)[]): T | undefined =>
  values.find((value) => value !== undefined)

const repoLayerOf = (settings: RuntimeAgentSettings, repo: string | undefined): Layer | undefined =>
  repo === undefined || settings.repoOverrides === undefined
    ? undefined
    : Object.entries(settings.repoOverrides).find(([key]) => key === normalizeRepoKey(repo))?.[1]

const compact = (layers: readonly (Layer | undefined)[]): readonly Layer[] =>
  layers.filter((layer): layer is Layer => layer !== undefined)

/** Writer layers, highest priority first: per-repo override, `roles.writer`, then the global override. */
export const writerLayers = (settings: RuntimeAgentSettings | null, repo: string | undefined): readonly Layer[] =>
  settings === null ? [] : compact([repoLayerOf(settings, repo), settings.roles?.writer, settings])

/** Editor layers (no per-repo level): `roles.editor`, then the global override. */
export const editorLayers = (settings: RuntimeAgentSettings | null): readonly Layer[] =>
  settings === null ? [] : compact([settings.roles?.editor, settings])

/** The env-only key for `provider`: its own variable, else the generic `LLM_API_KEY` of the env provider. */
const envApiKey = (env: LlmConfig, provider: LlmProviderName): string => {
  const own = env.providerApiKeys[provider]
  return own !== undefined ? own : provider === env.provider ? env.apiKey : ''
}

/** The env-configured base URL of `provider` (`undefined` = the provider's official endpoint). */
const envBaseUrlOf = (env: LlmConfig, provider: LlmProviderName): string | undefined =>
  provider === env.provider ? env.baseUrl : env.providerBaseUrls[provider]

const originOf = (value: string): string | undefined => {
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

/**
 * Whether `provider`'s env-only API key may be sent to `effectiveBaseUrl`: always for the official endpoint
 * (`undefined`), otherwise only when it shares the origin of the env-configured base URL of that provider.
 */
export function isTrustedKeyOrigin(
  provider: LlmProviderName,
  effectiveBaseUrl: string | undefined,
  env: LlmConfig
): boolean {
  if (effectiveBaseUrl === undefined) return true
  const envBaseUrl = envBaseUrlOf(env, provider)
  if (envBaseUrl === undefined) return false
  const origin = originOf(effectiveBaseUrl)
  return origin !== undefined && origin === originOf(envBaseUrl)
}

/** Each layer's provider after applying it over env and every lower layer (same order as `layers`). */
const cumulativeProviders = (env: LlmConfig, layers: readonly Layer[]): readonly LlmProviderName[] =>
  layers.map((_, index) => {
    const own = firstDefined(layers.slice(index).map((layer) => layer.provider))
    return own === undefined ? env.provider : own
  })

/** A `baseUrl` (incl. `null`) only counts from layers whose cumulative provider IS the final provider. */
const pickBaseUrl = (layers: readonly Layer[], providers: readonly LlmProviderName[], final: LlmProviderName) =>
  firstDefined(layers.map((layer, index) => (providers[index] === final ? layer.baseUrl : undefined)))

/** Merges layers over env defaults WITHOUT validating. API keys are env-only; `timeoutMs` always from env. */
export function resolveLlm(config: AppConfig, layers: readonly Layer[]): ResolvedLlm {
  const pick = <K extends keyof Layer>(key: K) => firstDefined(layers.map((layer) => layer[key]))
  const env = config.llm
  const providers = cumulativeProviders(env, layers)
  const [top] = providers
  const effectiveProvider = top === undefined ? env.provider : top
  // A provider switch never carries a base URL tuned for a different provider.
  const baseUrl = pickBaseUrl(layers, providers, effectiveProvider)
  const structured = pick('supportsStructuredOutputs')
  const effort = pick('effort')
  const model = pick('model')
  const temperature = pick('temperature')
  const maxTokens = pick('maxTokens')
  const structuredFallback = effectiveProvider !== 'openai-compatible'
  const envStructured = effectiveProvider === env.provider ? env.supportsStructuredOutputs : structuredFallback
  const effectiveBaseUrl =
    baseUrl === undefined ? envBaseUrlOf(env, effectiveProvider) : baseUrl === null ? undefined : baseUrl
  const trustedOrigin = isTrustedKeyOrigin(effectiveProvider, effectiveBaseUrl, env)
  const llm: LlmConfig = {
    provider: effectiveProvider,
    // A provider switch without an explicit model keeps the env model (the operator picks a matching one).
    model: model === undefined ? env.model : model,
    // Env keys are bound to their env-configured origin: an untrusted runtime base URL gets NO key.
    apiKey: trustedOrigin ? envApiKey(env, effectiveProvider) : '',
    baseUrl: effectiveBaseUrl,
    supportsStructuredOutputs:
      structured === undefined ? envStructured : structured === null ? structuredFallback : structured,
    temperature: temperature === undefined ? env.temperature : temperature,
    maxTokens: maxTokens === undefined ? env.maxTokens : maxTokens,
    timeoutMs: env.timeoutMs,
    effort: effort === undefined ? env.effort : effort === null ? undefined : effort,
    providerApiKeys: env.providerApiKeys,
    providerBaseUrls: env.providerBaseUrls
  }
  return { llm, trustedOrigin }
}

export const mergeLlm = (config: AppConfig, layers: readonly Layer[]): LlmConfig => resolveLlm(config, layers).llm

/** A cloud provider pointed at an untrusted `baseUrl` override is rejected (its env key cannot follow it). */
export function describeOriginProblem(resolved: ResolvedLlm): string | undefined {
  if (resolved.trustedOrigin || !CLOUD_PROVIDERS.includes(resolved.llm.provider)) return undefined
  return `provider ${resolved.llm.provider}: baseUrl origin does not match env-configured base URL; env API key cannot be sent to untrusted hosts`
}
