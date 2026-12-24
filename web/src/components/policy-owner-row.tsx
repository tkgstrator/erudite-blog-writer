import type { OwnerDraft } from '@web/components/policy-form'
import { PolicyRepoPicker } from '@web/components/policy-repo-picker'
import { Button } from '@web/components/ui/button'
import { Label } from '@web/components/ui/label'
import { SegmentedControl, type SegmentedOption } from '@web/components/ui/segmented'
import { StatusDot } from '@web/components/ui/status-dot'
import { Switch } from '@web/components/ui/switch'
import type { ApiClient } from '@web/lib/api-client'
import type { PolicyMode } from '@web/lib/types'
import { Trash2 } from 'lucide-react'
import { useId } from 'react'

const MODE_OPTIONS: readonly SegmentedOption<PolicyMode>[] = [
  { value: 'all', label: 'すべてのリポジトリ' },
  { value: 'selected', label: '選択したリポジトリ' }
]

interface OwnerRowProps {
  readonly client: ApiClient
  readonly rule: OwnerDraft
  /** `個人` / `組織` / `手動`; `null` while discovery results are unavailable. */
  readonly kind: string | null
  readonly globalPrivate: boolean
  readonly discover: boolean
  readonly disabled: boolean
  readonly onChange: (next: OwnerDraft) => void
  readonly onRemove: () => void
}

export function PolicyOwnerRow({
  client,
  rule,
  kind,
  globalPrivate,
  discover,
  disabled,
  onChange,
  onRemove
}: OwnerRowProps) {
  const privateId = useId()
  const hintId = useId()
  const wide = globalPrivate && rule.mode === 'all' && rule.includePrivate
  return (
    <li className='space-y-3 py-4'>
      <div className='flex items-center gap-2'>
        <h4 className='min-w-0 break-all font-mono text-sm font-semibold'>{rule.owner}</h4>
        {kind === null ? null : <span className='shrink-0 text-xs text-muted-foreground'>{kind}</span>}
        <Button
          type='button'
          variant='ghost'
          size='icon-sm'
          className='ml-auto'
          aria-label={`${rule.owner} を対象から削除`}
          title='対象から削除'
          disabled={disabled}
          onClick={onRemove}
        >
          <Trash2 />
        </Button>
      </div>
      <div className='flex flex-wrap items-center gap-x-6 gap-y-3'>
        <SegmentedControl
          legend={`${rule.owner} の対象範囲`}
          options={MODE_OPTIONS}
          value={rule.mode}
          disabled={disabled}
          fill
          className='sm:w-auto'
          onChange={(mode) => {
            // Widening to every repository must never widen private access implicitly: opt in again.
            const widened = mode === 'all' && rule.mode !== 'all'
            onChange({ ...rule, mode, includePrivate: widened ? false : rule.includePrivate })
          }}
        />
        <div className='flex flex-wrap items-center gap-x-3 gap-y-1'>
          <Switch
            id={privateId}
            aria-label={`${rule.owner} のプライベートを含める`}
            aria-describedby={globalPrivate ? undefined : hintId}
            checked={rule.includePrivate}
            disabled={disabled || !globalPrivate}
            onCheckedChange={(includePrivate) => onChange({ ...rule, includePrivate })}
          />
          <Label htmlFor={privateId}>プライベートを含める</Label>
          {globalPrivate ? null : (
            <span id={hintId} className='text-xs text-muted-foreground'>
              全体スイッチがオフ
            </span>
          )}
        </div>
      </div>
      {wide ? <StatusDot tone='warning' label='配下の全プライベートリポジトリが対象' className='text-[13px]' /> : null}
      {rule.mode === 'selected' ? (
        <PolicyRepoPicker
          client={client}
          rule={rule}
          globalPrivate={globalPrivate}
          discover={discover}
          disabled={disabled}
          onChange={onChange}
        />
      ) : null}
    </li>
  )
}
