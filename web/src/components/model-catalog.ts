import type { AgentHarness, DiscoveredModel, LlmProvider, SettingsResponse } from '@web/lib/types'

type ProviderKeys = SettingsResponse['providerKeys'] | null

/** Live models that fit a harness (`custom` and nothing at all accept everything). */
export const modelsForHarness = (
  models: readonly DiscoveredModel[],
  harness: AgentHarness | ''
): readonly DiscoveredModel[] => {
  if (harness === '' || harness === 'custom') return models
  return models.filter((model) => model.harness === harness)
}

/** Candidates for a role: harness-matched, and for `継承` narrowed to the effective provider when known. */
export const roleCandidates = (
  models: readonly DiscoveredModel[],
  harness: AgentHarness | '',
  provider: LlmProvider | null
): readonly DiscoveredModel[] => {
  const matched = modelsForHarness(models, harness)
  if (harness !== '' || provider === null) return matched
  return matched.filter((model) => model.provider === provider)
}

export const uniqueIds = (models: readonly DiscoveredModel[]): readonly string[] => [
  ...new Set(models.map((model) => model.id))
]

const keyed = (keys: ProviderKeys, provider: LlmProvider): boolean => keys !== null && keys[provider] === true

export interface HarnessChoice {
  readonly provider: LlmProvider
  /** Live model to fill in, or `undefined` to fall back to the static preset. */
  readonly model: string | undefined
}

/**
 * Provider and model to select when a harness is picked. A harness whose native provider has no API key
 * (e.g. Claude Code on an OpenAI-only gateway) switches to the keyed provider that serves a matching live model.
 */
export const chooseForHarness = (
  harness: AgentHarness,
  native: LlmProvider,
  models: readonly DiscoveredModel[],
  keys: ProviderKeys
): HarnessChoice => {
  const matching = modelsForHarness(models, harness)
  if (keyed(keys, native)) {
    const onNative = matching.filter((model) => model.provider === native)
    const pool = onNative.length > 0 ? onNative : matching
    return { provider: native, model: pool.length > 0 ? pool[0].id : undefined }
  }
  const gateway = matching.find((model) => keyed(keys, model.provider))
  if (gateway !== undefined) return { provider: gateway.provider, model: gateway.id }
  return { provider: native, model: undefined }
}

/** The live entry behind a clicked id, preferring the provider already in effect. */
export const findCandidate = (
  candidates: readonly DiscoveredModel[],
  id: string,
  provider: LlmProvider | null
): DiscoveredModel | undefined => {
  const same = candidates.filter((model) => model.id === id)
  const preferred = same.filter((model) => model.provider === provider)
  return preferred.length > 0 ? preferred[0] : same[0]
}

/** A clicked live model may move the provider, but only to one that is usable (key set or a gateway). */
export const providerForModel = (
  model: DiscoveredModel,
  current: LlmProvider | null,
  keys: ProviderKeys
): LlmProvider | null => {
  if (model.provider === current) return null
  return keyed(keys, model.provider) || model.provider === 'openai-compatible' ? model.provider : null
}
