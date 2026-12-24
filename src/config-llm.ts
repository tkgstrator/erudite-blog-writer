// Runtime-portable LLM config types + env-only credential resolution (no I/O, no env access).
// Split out of `@/config-core` (re-exported there) to keep that module small.

export type LlmProviderName = 'openai' | 'anthropic' | 'google' | 'openai-compatible'

export const CLOUD_PROVIDERS: readonly LlmProviderName[] = ['openai', 'anthropic', 'google']

export const AGENT_EFFORTS = ['low', 'medium', 'high', 'max'] as const
export type AgentEffort = (typeof AGENT_EFFORTS)[number]

export type ProviderKeyMap = Readonly<Record<LlmProviderName, string | undefined>>

export type LlmConfig = Readonly<{
  provider: LlmProviderName
  model: string
  /** Empty string when unset (keyless `openai-compatible` servers). Never overridable at runtime. */
  apiKey: string
  baseUrl: string | undefined
  supportsStructuredOutputs: boolean
  temperature: number
  maxTokens: number
  timeoutMs: number
  /** Reasoning effort (`LLM_EFFORT` / role / override). Mapped per provider by `buildProviderOptions`. */
  effort?: AgentEffort | undefined
  /** Env-only per-provider API keys (`OPENAI_API_KEY`, ...). NEVER editable or exposed over HTTP. */
  providerApiKeys: ProviderKeyMap
  /** Env-only per-provider base URLs (`OPENAI_BASE_URL`, ...). */
  providerBaseUrls: ProviderKeyMap
}>

type Opt = string | undefined

export interface LlmEnv {
  readonly LLM_PROVIDER: LlmProviderName
  readonly LLM_MODEL: string
  readonly LLM_API_KEY?: Opt
  readonly LLM_BASE_URL?: Opt
  readonly OPENAI_API_KEY?: Opt
  readonly ANTHROPIC_API_KEY?: Opt
  readonly GOOGLE_API_KEY?: Opt
  readonly GEMINI_API_KEY?: Opt
  readonly OPENAI_BASE_URL?: Opt
  readonly ANTHROPIC_BASE_URL?: Opt
  readonly GOOGLE_BASE_URL?: Opt
  readonly LLM_EFFORT?: AgentEffort | undefined
  readonly LLM_SUPPORTS_STRUCTURED_OUTPUTS?: 'true' | 'false' | undefined
  readonly LLM_TEMPERATURE: number
  readonly LLM_MAX_TOKENS: number
  readonly LLM_TIMEOUT_MS: number
}

const firstOf = (...values: readonly Opt[]): Opt => values.find((value) => value !== undefined)

/**
 * Generic `LLM_API_KEY` / `LLM_BASE_URL` apply ONLY to `LLM_PROVIDER` itself: they never leak to a different
 * provider selected through a role / override (not even to `openai-compatible` when `LLM_PROVIDER` is a cloud one).
 * The only fallback for `openai-compatible` is an explicitly set `OPENAI_BASE_URL` (+ `OPENAI_API_KEY`) gateway.
 */
function resolveProviderCredentials(env: LlmEnv): {
  readonly apiKeys: ProviderKeyMap
  readonly baseUrls: ProviderKeyMap
} {
  const shared = (provider: LlmProviderName, value: Opt): Opt => (env.LLM_PROVIDER === provider ? value : undefined)
  return {
    apiKeys: {
      openai: firstOf(env.OPENAI_API_KEY, shared('openai', env.LLM_API_KEY)),
      anthropic: firstOf(env.ANTHROPIC_API_KEY, shared('anthropic', env.LLM_API_KEY)),
      google: firstOf(env.GOOGLE_API_KEY, env.GEMINI_API_KEY, shared('google', env.LLM_API_KEY)),
      // An explicit `OPENAI_BASE_URL` marks a gateway the operator configured: `openai-compatible` may use it together
      // with `OPENAI_API_KEY` (the key stays bound to that origin by `isTrustedKeyOrigin`). Without it, nothing leaks.
      'openai-compatible': firstOf(
        shared('openai-compatible', env.LLM_API_KEY),
        env.OPENAI_BASE_URL === undefined ? undefined : env.OPENAI_API_KEY
      )
    },
    baseUrls: {
      openai: firstOf(env.OPENAI_BASE_URL, shared('openai', env.LLM_BASE_URL)),
      anthropic: firstOf(env.ANTHROPIC_BASE_URL, shared('anthropic', env.LLM_BASE_URL)),
      google: firstOf(env.GOOGLE_BASE_URL, shared('google', env.LLM_BASE_URL)),
      'openai-compatible': firstOf(shared('openai-compatible', env.LLM_BASE_URL), env.OPENAI_BASE_URL)
    }
  }
}

/** Startup validation message (mentions `LLM_API_KEY` / `LLM_BASE_URL`), or `undefined` when valid. */
export function describeLlmEnvProblem(env: LlmEnv): Opt {
  const { apiKeys, baseUrls } = resolveProviderCredentials(env)
  if (CLOUD_PROVIDERS.includes(env.LLM_PROVIDER) && apiKeys[env.LLM_PROVIDER] === undefined) {
    return `LLM_PROVIDER=${env.LLM_PROVIDER} requires LLM_API_KEY (or its provider-specific key)`
  }
  if (env.LLM_PROVIDER === 'openai-compatible' && baseUrls['openai-compatible'] === undefined) {
    return 'LLM_PROVIDER=openai-compatible requires LLM_BASE_URL'
  }
  return undefined
}

export function buildLlmConfig(env: LlmEnv): LlmConfig {
  const { apiKeys, baseUrls } = resolveProviderCredentials(env)
  const apiKey = apiKeys[env.LLM_PROVIDER]
  const structured = env.LLM_SUPPORTS_STRUCTURED_OUTPUTS
  return {
    provider: env.LLM_PROVIDER,
    model: env.LLM_MODEL,
    apiKey: apiKey === undefined ? '' : apiKey,
    baseUrl: baseUrls[env.LLM_PROVIDER],
    supportsStructuredOutputs:
      structured === undefined ? CLOUD_PROVIDERS.includes(env.LLM_PROVIDER) : structured === 'true',
    temperature: env.LLM_TEMPERATURE,
    maxTokens: env.LLM_MAX_TOKENS,
    timeoutMs: env.LLM_TIMEOUT_MS,
    effort: env.LLM_EFFORT,
    providerApiKeys: apiKeys,
    providerBaseUrls: baseUrls
  }
}
