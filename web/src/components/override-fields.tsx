import { uniqueIds } from '@web/components/model-catalog'
import { MAX_STYLE_PROMPT, MODEL_PRESETS, type OverrideDraft } from '@web/components/override-draft'
import { Disclosure } from '@web/components/settings-disclosure'
import { EffortField, Field, ModelSelect, styleModeFor } from '@web/components/settings-fields'
import { OverrideAdvancedFields } from '@web/components/settings-override-advanced'
import { Textarea } from '@web/components/ui/textarea'
import type { DiscoveredModel } from '@web/lib/types'

const NO_MODELS: readonly DiscoveredModel[] = []

interface OverrideFieldsProps {
  readonly disabled?: boolean
  readonly idPrefix: string
  readonly draft: OverrideDraft
  readonly onChange: (next: OverrideDraft) => void
  /** `global` shows every field flat; `repo` tucks connection and parameters into a disclosure. */
  readonly scope: 'global' | 'repo'
  /** Human name for accessible labels, e.g. the repository or `共通設定`. */
  readonly name: string
  /** Label of the "not set" model choice, e.g. `共通設定に従う` or `サーバー既定 (gpt-4o)`. */
  readonly modelInheritLabel: string
  /** Live models from `GET /api/models`; replace the static presets when any match. */
  readonly discoveredModels?: readonly DiscoveredModel[]
}

/** Override layer editor: the everyday fields first, plumbing (provider, gateway, sampling) below. */
export function OverrideFields({
  idPrefix,
  draft,
  onChange,
  scope,
  name,
  modelInheritLabel,
  discoveredModels = NO_MODELS,
  disabled
}: OverrideFieldsProps) {
  const off = disabled === true
  const patch = (partial: Partial<OverrideDraft>) => onChange({ ...draft, ...partial })
  const live = uniqueIds(discoveredModels.filter((model) => draft.provider === '' || model.provider === draft.provider))
  const modelOptions = live.length > 0 ? live : MODEL_PRESETS
  const styleOff = draft.stylePromptMode === 'clear'
  const count = draft.stylePrompt.length
  const advanced = (
    <OverrideAdvancedFields
      idPrefix={idPrefix}
      draft={draft}
      disabled={off}
      inheritLabel={scope === 'repo' ? '共通設定に従う' : 'サーバー既定'}
      scope={scope}
      onChange={onChange}
    />
  )
  const customized =
    draft.provider !== '' ||
    draft.baseUrlMode !== 'inherit' ||
    draft.structured !== 'auto' ||
    draft.temperature.trim() !== '' ||
    draft.maxTokens.trim() !== '' ||
    styleOff
  return (
    <div className='space-y-5'>
      <div className='grid gap-x-6 gap-y-5 sm:grid-cols-2'>
        <Field id={`${idPrefix}-model`} label='モデル'>
          <ModelSelect
            id={`${idPrefix}-model`}
            value={draft.model}
            options={modelOptions}
            inheritLabel={modelInheritLabel}
            disabled={off}
            onChange={(model) => patch({ model })}
          />
        </Field>
        <EffortField
          legend={`${name} の推論の深さ`}
          value={draft.effort}
          disabled={off}
          onChange={(effort) => patch({ effort })}
        />
      </div>
      <Field
        id={`${idPrefix}-style`}
        label={scope === 'repo' ? 'スタイル指示' : '共通の執筆スタイル指示'}
        hint={
          styleOff
            ? 'スタイル指示を使わない設定になっています。'
            : count > 0
              ? `${count} / ${MAX_STYLE_PROMPT} 文字`
              : undefined
        }
      >
        <Textarea
          id={`${idPrefix}-style`}
          rows={3}
          placeholder='例: 一人称は「私」、です・ます調で、コード例を多めに'
          value={draft.stylePrompt}
          disabled={off || styleOff}
          onChange={(event) =>
            patch({ stylePrompt: event.target.value, stylePromptMode: styleModeFor(event.target.value) })
          }
        />
      </Field>
      {scope === 'repo' ? (
        <Disclosure label='接続先と生成パラメータ' badge={customized ? 'カスタマイズ中' : undefined}>
          {advanced}
        </Disclosure>
      ) : (
        advanced
      )}
    </div>
  )
}
