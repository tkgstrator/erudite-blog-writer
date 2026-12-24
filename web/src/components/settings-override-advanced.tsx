import { isStructuredMode, type OverrideDraft } from '@web/components/override-draft'
import { Field, ModeSelect, ProviderSelect, styleModeFor } from '@web/components/settings-fields'
import { Input } from '@web/components/ui/input'
import { Label } from '@web/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select'
import { Switch } from '@web/components/ui/switch'

interface BaseUrlFieldProps {
  readonly id: string
  readonly mode: OverrideDraft['baseUrlMode']
  readonly value: string
  readonly disabled: boolean
  readonly onMode: (mode: OverrideDraft['baseUrlMode']) => void
  readonly onValue: (value: string) => void
}

/** Gateway URL: 既定 / なし / 指定 plus the URL, editable only while `指定` is chosen. */
export function BaseUrlField({ id, mode, value, disabled, onMode, onValue }: BaseUrlFieldProps) {
  return (
    <Field id={id} label='Base URL (Gateway)' hint='LLM Gateway などを経由する場合にだけ指定します。'>
      <div className='flex gap-2'>
        <ModeSelect id={`${id}-mode`} value={mode} disabled={disabled} onChange={onMode} />
        <Input
          id={id}
          placeholder='https://gateway.example.com/v1'
          value={value}
          disabled={disabled || mode !== 'override'}
          onChange={(event) => onValue(event.target.value)}
        />
      </div>
    </Field>
  )
}

interface OverrideAdvancedFieldsProps {
  readonly idPrefix: string
  readonly draft: OverrideDraft
  readonly disabled: boolean
  /** Label of the "not set" choice: `共通設定に従う` (repository) or `サーバー既定` (global). */
  readonly inheritLabel: string
  readonly scope: 'global' | 'repo'
  readonly onChange: (next: OverrideDraft) => void
}

/** Power-user plumbing for one override layer: provider, gateway, structured outputs and sampling. */
export function OverrideAdvancedFields({
  idPrefix,
  draft,
  disabled,
  inheritLabel,
  scope,
  onChange
}: OverrideAdvancedFieldsProps) {
  const patch = (partial: Partial<OverrideDraft>) => onChange({ ...draft, ...partial })
  const styleOff = draft.stylePromptMode === 'clear'
  // For the global layer "not set" already means the server default; keep `clear` only so a saved value round-trips.
  const showClear = scope === 'repo' || draft.structured === 'clear'
  return (
    <div className='grid gap-x-6 gap-y-5 sm:grid-cols-2'>
      <Field id={`${idPrefix}-provider`} label='Provider'>
        <ProviderSelect
          id={`${idPrefix}-provider`}
          value={draft.provider}
          inheritLabel={inheritLabel}
          disabled={disabled}
          onChange={(provider) => patch({ provider })}
        />
      </Field>
      <BaseUrlField
        id={`${idPrefix}-base-url`}
        mode={draft.baseUrlMode}
        value={draft.baseUrl}
        disabled={disabled}
        onMode={(baseUrlMode) => patch({ baseUrlMode })}
        onValue={(baseUrl) => patch({ baseUrl })}
      />
      <Field id={`${idPrefix}-temperature`} label='Temperature' hint='0 から 2。低いほど安定した文章になります。'>
        <Input
          id={`${idPrefix}-temperature`}
          className='tabular-nums'
          inputMode='decimal'
          placeholder={inheritLabel}
          value={draft.temperature}
          disabled={disabled}
          onChange={(event) => patch({ temperature: event.target.value })}
        />
      </Field>
      <Field id={`${idPrefix}-max-tokens`} label='Max Tokens' hint='512 から 32768 の整数。'>
        <Input
          id={`${idPrefix}-max-tokens`}
          className='tabular-nums'
          inputMode='numeric'
          placeholder={inheritLabel}
          value={draft.maxTokens}
          disabled={disabled}
          onChange={(event) => patch({ maxTokens: event.target.value })}
        />
      </Field>
      <Field id={`${idPrefix}-structured`} label='Structured Outputs'>
        <Select
          value={draft.structured}
          disabled={disabled}
          onValueChange={(next) => {
            if (isStructuredMode(next)) patch({ structured: next })
          }}
        >
          <SelectTrigger id={`${idPrefix}-structured`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='auto'>{inheritLabel}</SelectItem>
            {showClear ? <SelectItem value='clear'>サーバー既定</SelectItem> : null}
            <SelectItem value='enabled'>有効</SelectItem>
            <SelectItem value='disabled'>無効</SelectItem>
          </SelectContent>
        </Select>
      </Field>
      <div className='flex items-center justify-between gap-4 self-end py-2'>
        <Label htmlFor={`${idPrefix}-style-off`} className='font-normal'>
          スタイル指示を使わない
        </Label>
        <Switch
          id={`${idPrefix}-style-off`}
          checked={styleOff}
          disabled={disabled}
          onCheckedChange={(checked) => patch({ stylePromptMode: checked ? 'clear' : styleModeFor(draft.stylePrompt) })}
        />
      </div>
    </div>
  )
}
