import {
  type EffortValue,
  isNullableMode,
  isProviderOrEmpty,
  type NullableMode,
  PROVIDERS
} from '@web/components/override-draft'
import { Label } from '@web/components/ui/label'
import { SegmentedControl, type SegmentedOption } from '@web/components/ui/segmented'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@web/components/ui/select'
import type { LlmProvider } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import type { ReactNode } from 'react'

/** Radix `SelectItem` forbids `value=''`, so the "automatic" option travels as this sentinel. */
export const INHERIT_VALUE = '__inherit__'
export const toSelectValue = (value: string): string => (value === '' ? INHERIT_VALUE : value)
export const fromSelectValue = (value: string): string => (value === INHERIT_VALUE ? '' : value)

export const PROVIDER_LABEL: Readonly<Record<LlmProvider, string>> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  'openai-compatible': 'OpenAI 互換 (Gateway)'
}

/** Effort choices; a stored explicit `clear` simply shows no pressed segment and round-trips untouched. */
export const EFFORT_OPTIONS: readonly SegmentedOption<EffortValue>[] = [
  { value: '', label: '自動' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' }
]

interface FieldProps {
  readonly id: string
  readonly label: string
  readonly hint?: string
  readonly className?: string
  readonly children: ReactNode
}

export function Field({ id, label, hint, className, children }: FieldProps) {
  return (
    <div className={cn('min-w-0 space-y-2', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint === undefined ? null : <p className='text-[13px] text-muted-foreground'>{hint}</p>}
    </div>
  )
}

/** Label + segmented effort control (a toggle group has no single focus target, so the label is plain text). */
export function EffortField({
  legend,
  value,
  disabled,
  onChange
}: {
  readonly legend: string
  readonly value: EffortValue
  readonly disabled: boolean
  readonly onChange: (effort: EffortValue) => void
}) {
  return (
    <div className='min-w-0 space-y-2'>
      <span className='block text-[13px] font-medium leading-none'>推論の深さ (Effort)</span>
      <SegmentedControl
        legend={legend}
        options={EFFORT_OPTIONS}
        value={value}
        disabled={disabled}
        fill
        className='h-9 [&_button]:text-[13px]'
        onChange={onChange}
      />
    </div>
  )
}

const NULLABLE_MODES: readonly { readonly value: NullableMode; readonly label: string }[] = [
  { value: 'inherit', label: '既定' },
  { value: 'clear', label: 'なし' },
  { value: 'override', label: '指定' }
]

interface ModeSelectProps {
  readonly id: string
  readonly value: NullableMode
  readonly disabled: boolean
  readonly onChange: (mode: NullableMode) => void
}

/** Compact 3-way selector for nullable fields: 既定 (omit) / なし (explicit null) / 指定 (value). */
export function ModeSelect({ id, value, disabled, onChange }: ModeSelectProps) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (isNullableMode(next)) onChange(next)
      }}
    >
      <SelectTrigger id={id} aria-label='指定方法' className='w-24 shrink-0'>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {NULLABLE_MODES.map((mode) => (
          <SelectItem key={mode.value} value={mode.value}>
            {mode.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

interface ModelSelectProps {
  readonly id: string
  readonly value: string
  readonly options: readonly string[]
  readonly inheritLabel: string
  readonly disabled: boolean
  readonly onChange: (model: string) => void
}

/** Model dropdown. A saved value outside `options` stays selectable so it is never silently dropped. */
export function ModelSelect({ id, value, options, inheritLabel, disabled, onChange }: ModelSelectProps) {
  return (
    <Select value={toSelectValue(value)} disabled={disabled} onValueChange={(next) => onChange(fromSelectValue(next))}>
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={INHERIT_VALUE}>{inheritLabel}</SelectItem>
        {value !== '' && !options.includes(value) ? <SelectItem value={value}>{value}</SelectItem> : null}
        {options.map((model) => (
          <SelectItem key={model} value={model}>
            {model}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

interface ProviderSelectProps {
  readonly id: string
  readonly value: LlmProvider | ''
  readonly inheritLabel: string
  readonly disabled: boolean
  readonly onChange: (provider: LlmProvider | '') => void
}

export function ProviderSelect({ id, value, inheritLabel, disabled, onChange }: ProviderSelectProps) {
  return (
    <Select
      value={toSelectValue(value)}
      disabled={disabled}
      onValueChange={(next) => {
        const picked = fromSelectValue(next)
        if (isProviderOrEmpty(picked)) onChange(picked)
      }}
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={INHERIT_VALUE}>{inheritLabel}</SelectItem>
        {PROVIDERS.map((name) => (
          <SelectItem key={name} value={name}>
            {PROVIDER_LABEL[name]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/** Typing switches the style prompt to `override`; clearing the text falls back to `inherit`. */
export const styleModeFor = (text: string): NullableMode => (text.trim() === '' ? 'inherit' : 'override')
