import {
  type EffortValue,
  effortToValue,
  isValidRepoKey,
  type LlmProviderName,
  MAX_STYLE_PROMPT,
  type NullableMode,
  normalizeRepoKey,
  type OverrideDraft,
  type RepoDraft,
  toDraft,
  toEffortValue,
  toOverride,
  validateDraft
} from '@web/components/override-draft'
import type { AgentHarness, RoleAgentConfig, RuntimeAgentSettings } from '@web/lib/types'

/** Agent harnesses offered in the role editor: the default provider and the quick-fill models of each. */
export interface HarnessMeta {
  readonly value: AgentHarness
  readonly label: string
  readonly provider: LlmProviderName
  readonly presets: readonly string[]
}

export const HARNESSES: readonly HarnessMeta[] = [
  {
    value: 'claude-code',
    label: 'Claude Code',
    provider: 'anthropic',
    presets: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5']
  },
  { value: 'codex', label: 'Codex', provider: 'openai', presets: ['gpt-5.4', 'gpt-5.3-codex', 'gpt-4o'] },
  {
    value: 'antigravity',
    label: 'Antigravity',
    provider: 'google',
    presets: ['gemini-2.5-pro', 'gemini-2.5-flash']
  },
  { value: 'custom', label: 'Gateway / Custom', provider: 'openai-compatible', presets: [] }
]

export type RoleName = 'writer' | 'editor'

type Passthrough = Pick<RoleAgentConfig, 'supportsStructuredOutputs' | 'temperature' | 'maxTokens'>

/** Form-state mirror of one role (Writer / Editor). */
export interface RoleDraft {
  readonly harness: AgentHarness | ''
  readonly provider: LlmProviderName | ''
  readonly model: string
  readonly effort: EffortValue
  readonly baseUrlMode: NullableMode
  readonly baseUrl: string
  readonly instructions: string
  /** Editor only: run the Editor automatically after a draft is written. */
  readonly enabled: boolean
  /** Stored fields without a form control; echoed back so saving never drops them. */
  readonly passthrough: Passthrough
}

export const EMPTY_ROLE: RoleDraft = {
  harness: '',
  provider: '',
  model: '',
  effort: '',
  baseUrlMode: 'inherit',
  baseUrl: '',
  instructions: '',
  enabled: false,
  passthrough: {}
}

export interface FormState {
  readonly global: OverrideDraft
  readonly roles: Readonly<Record<RoleName, RoleDraft>>
  readonly repos: readonly RepoDraft[]
}

export const EMPTY_FORM: FormState = {
  global: toDraft({}),
  roles: { writer: EMPTY_ROLE, editor: EMPTY_ROLE },
  repos: []
}

const toRoleDraft = (role: RoleAgentConfig | undefined): RoleDraft => {
  if (role === undefined) return EMPTY_ROLE
  const baseUrl = role.baseUrl
  return {
    harness: role.harness === undefined ? '' : role.harness,
    provider: role.provider === undefined ? '' : role.provider,
    model: role.model === undefined ? '' : role.model,
    effort: toEffortValue(role.effort),
    baseUrlMode: baseUrl === undefined ? 'inherit' : baseUrl === null ? 'clear' : 'override',
    baseUrl: baseUrl === undefined || baseUrl === null ? '' : baseUrl,
    instructions: role.instructions === undefined || role.instructions === null ? '' : role.instructions,
    enabled: role.enabled === true,
    passthrough: {
      ...(role.supportsStructuredOutputs === undefined
        ? {}
        : { supportsStructuredOutputs: role.supportsStructuredOutputs }),
      ...(role.temperature === undefined ? {} : { temperature: role.temperature }),
      ...(role.maxTokens === undefined ? {} : { maxTokens: role.maxTokens })
    }
  }
}

const toRole = (draft: RoleDraft, name: RoleName): RoleAgentConfig => {
  const effort = effortToValue(draft.effort)
  const baseUrl =
    draft.baseUrlMode === 'clear' ? null : draft.baseUrlMode === 'override' ? draft.baseUrl.trim() : undefined
  const instructions = draft.instructions.trim()
  return {
    ...(draft.harness === '' ? {} : { harness: draft.harness }),
    ...(draft.provider === '' ? {} : { provider: draft.provider }),
    ...(draft.model.trim() === '' ? {} : { model: draft.model.trim() }),
    ...(effort === undefined ? {} : { effort }),
    ...(baseUrl === undefined || baseUrl === '' ? {} : { baseUrl }),
    ...draft.passthrough,
    ...(instructions === '' ? {} : { instructions }),
    ...(name === 'editor' && draft.enabled ? { enabled: true } : {})
  }
}

export const toFormState = (settings: RuntimeAgentSettings): FormState => ({
  global: toDraft(settings),
  roles: { writer: toRoleDraft(settings.roles?.writer), editor: toRoleDraft(settings.roles?.editor) },
  repos: Object.entries(settings.repoOverrides === undefined ? {} : settings.repoOverrides).map(([repo, override]) => ({
    ...toDraft(override),
    rowId: crypto.randomUUID(),
    repo
  }))
})

/** Builds the PUT body from the form. Repository keys are lowercased; empty rows and roles are dropped. */
export const toSettings = (form: FormState): RuntimeAgentSettings => {
  const repoOverrides = Object.fromEntries(
    form.repos.filter((row) => row.repo.trim() !== '').map((row) => [normalizeRepoKey(row.repo), toOverride(row)])
  )
  const writer = toRole(form.roles.writer, 'writer')
  const editor = toRole(form.roles.editor, 'editor')
  const roles = {
    ...(Object.keys(writer).length === 0 ? {} : { writer }),
    ...(Object.keys(editor).length === 0 ? {} : { editor })
  }
  return {
    ...toOverride(form.global),
    ...(Object.keys(roles).length === 0 ? {} : { roles }),
    ...(Object.keys(repoOverrides).length === 0 ? {} : { repoOverrides })
  }
}

const validateRole = (draft: RoleDraft, label: string): readonly string[] => [
  ...(draft.baseUrlMode === 'override' && !/^https?:\/\/[^\s/]+/i.test(draft.baseUrl.trim())
    ? [`${label}: Base URL は http:// または https:// で始めてください`]
    : []),
  ...(draft.instructions.length > MAX_STYLE_PROMPT
    ? [`${label}: 指示は ${MAX_STYLE_PROMPT} 文字以内にしてください`]
    : [])
]

export const validateForm = (form: FormState): readonly string[] => {
  const keys = form.repos.filter((row) => row.repo.trim() !== '').map((row) => normalizeRepoKey(row.repo))
  return [
    ...validateDraft(form.global, 'グローバル設定'),
    ...validateRole(form.roles.writer, 'Writer'),
    ...validateRole(form.roles.editor, 'Editor'),
    ...form.repos.flatMap((row) => [
      ...(row.repo.trim() !== '' && !isValidRepoKey(normalizeRepoKey(row.repo))
        ? [`"${row.repo}" は owner/repo の形式ではありません`]
        : []),
      ...validateDraft(row, row.repo.trim() === '' ? 'リポジトリ別の指定' : row.repo)
    ]),
    ...keys
      .filter((key, index) => keys.indexOf(key) !== index)
      .map((key) => `リポジトリ別の指定が重複しています: ${key}`)
  ]
}
