import type { AgentEffort, RepoAgentOverride } from '@web/lib/types'

export type LlmProviderName = NonNullable<RepoAgentOverride['provider']>

/** `auto` = inherit (field omitted), `clear` = explicit `null`, otherwise an explicit boolean override. */
export type StructuredMode = 'auto' | 'clear' | 'enabled' | 'disabled'

/** inherit = omit the field, clear = send `null`, override = send the value. */
export type NullableMode = 'inherit' | 'clear' | 'override'

/** `''` = inherit (field omitted), `clear` = explicit `null`, otherwise an explicit effort. */
export type EffortValue = '' | 'clear' | AgentEffort

/** Form-state mirror of one override layer: inherit / clear (`null`) / override are kept distinct per nullable field. */
export interface OverrideDraft {
  readonly provider: LlmProviderName | ''
  readonly model: string
  readonly effort: EffortValue
  readonly baseUrlMode: NullableMode
  readonly baseUrl: string
  readonly structured: StructuredMode
  readonly temperature: string
  readonly maxTokens: string
  readonly stylePromptMode: NullableMode
  readonly stylePrompt: string
}

export interface RepoDraft extends OverrideDraft {
  readonly rowId: string
  readonly repo: string
}

export const EMPTY_DRAFT: OverrideDraft = {
  provider: '',
  model: '',
  effort: '',
  baseUrlMode: 'inherit',
  baseUrl: '',
  structured: 'auto',
  temperature: '',
  maxTokens: '',
  stylePromptMode: 'inherit',
  stylePrompt: ''
}

export const PROVIDERS: readonly LlmProviderName[] = ['openai-compatible', 'openai', 'anthropic', 'google']

export const isProviderOrEmpty = (value: string): value is LlmProviderName | '' =>
  value === '' || PROVIDERS.some((provider) => provider === value)

export const isEffortValue = (value: string): value is EffortValue =>
  value === '' || value === 'clear' || value === 'low' || value === 'medium' || value === 'high' || value === 'max'

export const isStructuredMode = (value: string): value is StructuredMode =>
  value === 'auto' || value === 'clear' || value === 'enabled' || value === 'disabled'

export const isNullableMode = (value: string): value is NullableMode =>
  value === 'inherit' || value === 'clear' || value === 'override'

export const MODEL_PRESETS: readonly string[] = ['gpt-4o', 'claude-sonnet-4-6', 'gemini-2.5-pro']

export const MAX_STYLE_PROMPT = 8000

const REPO_KEY_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/

export const isValidRepoKey = (value: string): boolean => REPO_KEY_PATTERN.test(value)

export const normalizeRepoKey = (value: string): string => value.trim().toLowerCase()

const textOrEmpty = (value: string | null | undefined): string => (value === undefined || value === null ? '' : value)

const structuredToMode = (value: boolean | null | undefined): StructuredMode =>
  value === true ? 'enabled' : value === false ? 'disabled' : value === null ? 'clear' : 'auto'

const toNullableMode = (value: string | null | undefined): NullableMode =>
  value === undefined ? 'inherit' : value === null ? 'clear' : 'override'

/** Serializes one nullable text field: omitted (inherit), `null` (clear) or the trimmed value (override). */
const nullableText = (mode: NullableMode, text: string): string | null | undefined => {
  if (mode === 'clear') return null
  if (mode === 'override' && text.trim() !== '') return text.trim()
  return undefined
}

export const toEffortValue = (value: AgentEffort | null | undefined): EffortValue =>
  value === undefined ? '' : value === null ? 'clear' : value

export const effortToValue = (value: EffortValue): AgentEffort | null | undefined =>
  value === '' ? undefined : value === 'clear' ? null : value

const structuredToValue = (mode: StructuredMode): boolean | null | undefined =>
  mode === 'clear' ? null : mode === 'auto' ? undefined : mode === 'enabled'

/** Loads a stored override into form state. */
export const toDraft = (override: RepoAgentOverride): OverrideDraft => ({
  provider: override.provider === undefined ? '' : override.provider,
  model: textOrEmpty(override.model),
  effort: toEffortValue(override.effort),
  baseUrlMode: toNullableMode(override.baseUrl),
  baseUrl: textOrEmpty(override.baseUrl),
  structured: structuredToMode(override.supportsStructuredOutputs),
  temperature: override.temperature === undefined ? '' : String(override.temperature),
  maxTokens: override.maxTokens === undefined ? '' : String(override.maxTokens),
  stylePromptMode: toNullableMode(override.stylePrompt),
  stylePrompt: textOrEmpty(override.stylePrompt)
})

/** Serializes form state to the API shape. Inherited fields are omitted; cleared fields are sent as `null`. */
export const toOverride = (draft: OverrideDraft): RepoAgentOverride => {
  const baseUrl = nullableText(draft.baseUrlMode, draft.baseUrl)
  const structured = structuredToValue(draft.structured)
  const effort = effortToValue(draft.effort)
  const stylePrompt = nullableText(draft.stylePromptMode, draft.stylePrompt)
  return {
    ...(draft.provider === '' ? {} : { provider: draft.provider }),
    ...(draft.model.trim() === '' ? {} : { model: draft.model.trim() }),
    ...(effort === undefined ? {} : { effort }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(structured === undefined ? {} : { supportsStructuredOutputs: structured }),
    ...(draft.temperature.trim() === '' ? {} : { temperature: Number(draft.temperature) }),
    ...(draft.maxTokens.trim() === '' ? {} : { maxTokens: Number(draft.maxTokens) }),
    ...(stylePrompt === undefined ? {} : { stylePrompt })
  }
}

/** Client-side range checks (the server re-validates strictly). */
export const validateDraft = (draft: OverrideDraft, label: string): readonly string[] => {
  const temperature = Number(draft.temperature)
  const maxTokens = Number(draft.maxTokens)
  return [
    ...(draft.baseUrlMode === 'override' && !/^https?:\/\/[^\s/]+/i.test(draft.baseUrl.trim())
      ? [`${label}: Base URL は http:// または https:// で始めてください`]
      : []),
    ...(draft.temperature.trim() !== '' && !(temperature >= 0 && temperature <= 2)
      ? [`${label}: Temperature は 0 から 2 の範囲で指定してください`]
      : []),
    ...(draft.maxTokens.trim() !== '' && !(Number.isInteger(maxTokens) && maxTokens >= 512 && maxTokens <= 32768)
      ? [`${label}: Max Tokens は 512 から 32768 の整数で指定してください`]
      : []),
    ...(draft.stylePromptMode === 'override' && draft.stylePrompt.trim() === ''
      ? [`${label}: 執筆スタイル指示を入力するか、継承 / クリアを選んでください`]
      : []),
    ...(draft.stylePromptMode === 'override' && draft.stylePrompt.length > MAX_STYLE_PROMPT
      ? [`${label}: 執筆スタイル指示は ${MAX_STYLE_PROMPT} 文字以内にしてください`]
      : [])
  ]
}
