import { type AnthropicLanguageModelOptions, createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI, type GoogleLanguageModelOptions } from '@ai-sdk/google'
import { createOpenAI, type OpenAILanguageModelResponsesOptions } from '@ai-sdk/openai'
import { createOpenAICompatible, type OpenAICompatibleLanguageModelChatOptions } from '@ai-sdk/openai-compatible'
import type { generateText, LanguageModel } from 'ai'
import type { LlmConfig } from '@/config-core'
import { InvariantViolationError } from '@/errors'

/**
 * OpenAI / OpenAI-compatible SDKs append `/responses` or `/chat/completions` directly to `baseURL`.
 * When a gateway is configured with a bare origin (`https://gateway.example/`), append `/v1` automatically
 * (matching `/v1/models` discovery) while leaving any explicit path untouched.
 */
function normalizeOpenAiBaseUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  try {
    const url = new URL(raw)
    if (url.pathname === '' || url.pathname === '/') return `${url.origin}/v1`
  } catch {
    return raw
  }
  return raw
}

/**
 * Builds a Vercel AI SDK language model from the validated `llm` config.
 * An empty API key (keyless local `openai-compatible` servers) is passed as `undefined`.
 */
export function createLlmModel(config: LlmConfig): LanguageModel {
  const apiKey = config.apiKey === '' ? undefined : config.apiKey
  const baseURL = config.baseUrl
  switch (config.provider) {
    case 'openai':
      return createOpenAI({ apiKey, baseURL: normalizeOpenAiBaseUrl(baseURL) })(config.model)
    case 'anthropic':
      return createAnthropic({ apiKey, baseURL })(config.model)
    case 'google':
      return createGoogleGenerativeAI({ apiKey, baseURL })(config.model)
    case 'openai-compatible': {
      const normalized = normalizeOpenAiBaseUrl(baseURL)
      if (normalized === undefined) throw new InvariantViolationError('openai-compatible provider requires a base URL')
      const provider = createOpenAICompatible({
        name: 'openai-compatible',
        apiKey,
        baseURL: normalized,
        supportsStructuredOutputs: config.supportsStructuredOutputs
      })
      return provider(config.model)
    }
  }
}

export type ProviderOptions = Parameters<typeof generateText>[0]['providerOptions']

/**
 * Maps the configured `effort` onto each provider's native reasoning control (Vercel AI SDK v7 provider options).
 * - openai (Responses API): `reasoningEffort` (low | medium | high | max).
 * - anthropic: `effort` (low | medium | high | max).
 * - google: `thinkingConfig.thinkingLevel` (low | medium | high; `max` -> `high`, the highest level every model has).
 * - openai-compatible: `reasoningEffort` (`max` -> `high`, the widest-supported value of third-party servers).
 * Returns `undefined` when no effort is configured, so the provider default (and request shape) is untouched.
 */
export function buildProviderOptions(config: LlmConfig): ProviderOptions {
  const { effort } = config
  if (effort === undefined) return undefined
  const capped = effort === 'max' ? 'high' : effort
  switch (config.provider) {
    case 'openai':
      return { openai: { reasoningEffort: effort } satisfies OpenAILanguageModelResponsesOptions }
    case 'anthropic':
      return { anthropic: { effort } satisfies AnthropicLanguageModelOptions }
    case 'google':
      return { google: { thinkingConfig: { thinkingLevel: capped } } satisfies GoogleLanguageModelOptions }
    case 'openai-compatible':
      return { openaiCompatible: { reasoningEffort: capped } satisfies OpenAICompatibleLanguageModelChatOptions }
  }
}
