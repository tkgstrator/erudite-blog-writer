import { InstructionField } from '@web/components/instruction-dialog'
import {
  chooseForHarness,
  findCandidate,
  providerForModel,
  roleCandidates,
  uniqueIds
} from '@web/components/model-catalog'
import { MAX_STYLE_PROMPT } from '@web/components/override-draft'
import { Disclosure } from '@web/components/settings-disclosure'
import { EffortField, Field, ModelSelect, PROVIDER_LABEL, ProviderSelect } from '@web/components/settings-fields'
import { HARNESSES, type RoleDraft, type RoleName } from '@web/components/settings-form'
import { HarnessPicker } from '@web/components/settings-harness-picker'
import { BaseUrlField } from '@web/components/settings-override-advanced'
import { Button } from '@web/components/ui/button'
import { Label } from '@web/components/ui/label'
import { StatusDot } from '@web/components/ui/status-dot'
import { Switch } from '@web/components/ui/switch'
import type { AgentHarness, DiscoveredModel, LlmProvider, SettingsResponse } from '@web/lib/types'
import { LoaderCircle } from 'lucide-react'

interface RoleCopy {
  readonly title: string
  readonly tag: string
  readonly summary: string
  readonly instructions: string
  readonly instructionsHint: string
  readonly placeholder: string
}

const ROLE_COPY: Readonly<Record<RoleName, RoleCopy>> = {
  writer: {
    title: 'Writer',
    tag: '執筆',
    summary: 'PR やコミットから下書きを作成',
    instructions: '執筆の指示',
    instructionsHint: '下書きを書くときの文体・構成・口調のルールです。',
    placeholder: '例: 背景と設計意図を中心に、です・ます調で簡潔に書く'
  },
  editor: {
    title: 'Editor',
    tag: '推敲',
    summary: '下書きの文章を校正・推敲',
    instructions: '推敲の指示',
    instructionsHint: '下書きを推敲するときの観点と直し方のルールです。',
    placeholder: '例: 冗長な表現を整え、見出し構成とコード例の整合性を確認する'
  }
}

interface RoleAgentEditorProps {
  readonly role: RoleName
  readonly draft: RoleDraft
  readonly disabled: boolean
  readonly providerKeys: SettingsResponse['providerKeys'] | null
  /** Provider the server resolves while this role leaves `provider` unset. */
  readonly inheritedProvider: LlmProvider | null
  /** Model used while this role leaves `model` unset (global override, then server default). */
  readonly defaultModel: string | null
  /** Live models from `GET /api/models`; empty while loading or when discovery is unavailable. */
  readonly discoveredModels: readonly DiscoveredModel[]
  readonly onChange: (next: RoleDraft) => void
  /** True while a connectivity probe for this role is in flight. */
  readonly testing: boolean
  /** Probes the current (unsaved) form state of this role. */
  readonly onTest: () => void
}

/** One role: agent brand, model, effort and instructions up front; provider and gateway behind a disclosure. */
export function RoleAgentEditor({
  role,
  draft,
  disabled,
  providerKeys,
  inheritedProvider,
  defaultModel,
  discoveredModels,
  onChange,
  testing,
  onTest
}: RoleAgentEditorProps) {
  const copy = ROLE_COPY[role]
  const id = `role-${role}`
  const patch = (partial: Partial<RoleDraft>) => onChange({ ...draft, ...partial })
  const meta = HARNESSES.find((harness) => harness.value === draft.harness)
  const provider = draft.provider === '' ? inheritedProvider : draft.provider
  const candidates = roleCandidates(discoveredModels, draft.harness, provider)
  const live = uniqueIds(candidates)
  const options = live.length > 0 ? live : meta === undefined ? [] : meta.presets
  const keyMissing = providerKeys !== null && provider !== null && !providerKeys[provider]

  const pickHarness = (harness: AgentHarness | '') => {
    const next = HARNESSES.find((item) => item.value === harness)
    if (next === undefined) return patch({ harness: '' })
    const choice = chooseForHarness(next.value, next.provider, discoveredModels, providerKeys)
    const preset = next.presets.length === 0 ? '' : next.presets[0]
    const fallback = choice.model === undefined ? preset : choice.model
    const foreign =
      HARNESSES.some((item) => item.value !== harness && item.presets.includes(draft.model)) ||
      discoveredModels.some((m) => m.id === draft.model && m.harness !== harness && harness !== 'custom')
    const model = draft.model.trim() === '' || foreign ? fallback : draft.model
    return patch({ harness, provider: choice.provider, model })
  }

  const pickModel = (picked: string) => {
    if (picked === '') return patch({ model: '' })
    const model = findCandidate(candidates, picked, provider)
    const moved = model === undefined ? null : providerForModel(model, provider, providerKeys)
    return patch(moved === null ? { model: picked } : { model: picked, provider: moved })
  }

  return (
    <section aria-labelledby={`${id}-title`} className='space-y-5 border-t border-border py-8'>
      <div className='flex flex-wrap items-center justify-between gap-x-6 gap-y-3'>
        <div className='min-w-0 flex-1 basis-56 space-y-1'>
          <h3 id={`${id}-title`} className='flex items-baseline gap-2 text-base font-semibold tracking-tight'>
            {copy.title}
            <span className='text-[13px] font-normal text-muted-foreground'>{copy.tag}</span>
          </h3>
          <p className='text-[13px] text-muted-foreground'>{copy.summary}</p>
        </div>
        <div className='flex flex-wrap items-center gap-x-5 gap-y-2'>
          {role === 'editor' ? (
            <div className='flex items-center gap-2.5'>
              <Switch
                id={`${id}-enabled`}
                checked={draft.enabled}
                disabled={disabled}
                onCheckedChange={(enabled) => patch({ enabled })}
              />
              <Label htmlFor={`${id}-enabled`} className='text-[13px] font-normal'>
                生成後に自動推敲
              </Label>
            </div>
          ) : null}
          <Button type='button' variant='outline' size='sm' disabled={disabled || testing} onClick={onTest}>
            {testing ? <LoaderCircle className='animate-spin' /> : null}
            {testing ? 'テスト中...' : '接続テスト'}
          </Button>
        </div>
      </div>
      <HarnessPicker role={role} value={draft.harness} disabled={disabled} onPick={pickHarness} />
      <div className='grid gap-x-6 gap-y-5 sm:grid-cols-2'>
        <Field id={`${id}-model`} label='モデル'>
          <ModelSelect
            id={`${id}-model`}
            value={draft.model}
            options={options}
            inheritLabel={defaultModel === null ? '既定のモデル' : `既定のモデル (${defaultModel})`}
            disabled={disabled}
            onChange={pickModel}
          />
        </Field>
        <EffortField
          legend={`${copy.title} の推論の深さ`}
          value={draft.effort}
          disabled={disabled}
          onChange={(effort) => patch({ effort })}
        />
      </div>
      {keyMissing && provider !== null ? (
        <StatusDot tone='warning' label={`${PROVIDER_LABEL[provider]} の API Key がサーバー側で未設定です`} />
      ) : null}
      <InstructionField
        label={copy.instructions}
        title={`${copy.title} の${copy.instructions}`}
        description={copy.instructionsHint}
        placeholder={copy.placeholder}
        value={draft.instructions}
        maxLength={MAX_STYLE_PROMPT}
        disabled={disabled}
        onApply={(instructions) => patch({ instructions })}
      />
      <Disclosure
        label='接続先の詳細'
        hint='Provider と Base URL'
        badge={draft.baseUrlMode === 'inherit' ? undefined : 'カスタマイズ中'}
      >
        <div className='grid gap-x-6 gap-y-5 sm:grid-cols-2'>
          <Field id={`${id}-provider`} label='Provider' hint='通常はエージェントに合わせて自動で選ばれます。'>
            <ProviderSelect
              id={`${id}-provider`}
              value={draft.provider}
              inheritLabel='自動'
              disabled={disabled}
              onChange={(next) => patch({ provider: next })}
            />
          </Field>
          <BaseUrlField
            id={`${id}-base-url`}
            mode={draft.baseUrlMode}
            value={draft.baseUrl}
            disabled={disabled}
            onMode={(baseUrlMode) => patch({ baseUrlMode })}
            onValue={(baseUrl) => patch({ baseUrl })}
          />
        </div>
      </Disclosure>
    </section>
  )
}
