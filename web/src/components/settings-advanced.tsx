import type { OverrideDraft } from '@web/components/override-draft'
import { OverrideFields } from '@web/components/override-fields'
import { Disclosure } from '@web/components/settings-disclosure'
import { PROVIDER_LABEL } from '@web/components/settings-fields'
import { Button } from '@web/components/ui/button'
import { StatusDot } from '@web/components/ui/status-dot'
import type { DiscoveredModel, LlmProvider, SettingsResponse } from '@web/lib/types'
import { formatTimestamp } from '@web/lib/utils'
import { LoaderCircle, RotateCcw } from 'lucide-react'
import type { ReactNode } from 'react'

const KEY_ORDER: readonly LlmProvider[] = ['openai', 'anthropic', 'google', 'openai-compatible']

/** Shows only scheme, host and path: credentials or query tokens embedded in a URL never reach the screen. */
const sanitizeUrl = (raw: string): string => {
  if (!URL.canParse(raw)) return '(形式が不正な URL)'
  const url = new URL(raw)
  return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`
}

function Subsection({
  title,
  description,
  action,
  children
}: {
  readonly title: string
  readonly description: string
  readonly action?: ReactNode
  readonly children?: ReactNode
}) {
  return (
    <div className='space-y-4 pt-2'>
      <div className='flex flex-wrap items-start justify-between gap-x-6 gap-y-2'>
        <div className='min-w-0 flex-1 basis-56 space-y-1'>
          <h4 className='text-sm font-semibold'>{title}</h4>
          <p className='text-[13px] text-muted-foreground'>{description}</p>
        </div>
        {action}
      </div>
      {children}
    </div>
  )
}

function StatusRow({ term, children }: { readonly term: string; readonly children: ReactNode }) {
  return (
    <div className='grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-6 py-2.5'>
      <dt className='text-[13px] text-muted-foreground'>{term}</dt>
      <dd className='min-w-0 break-all text-[13px]'>{children}</dd>
    </div>
  )
}

function ServerStatus({ data }: { readonly data: SettingsResponse }) {
  const env = data.envDefaults
  return (
    <dl className='divide-y divide-border border-y border-border'>
      {KEY_ORDER.map((provider) => (
        <StatusRow key={provider} term={PROVIDER_LABEL[provider]}>
          {data.providerKeys[provider] ? (
            <StatusDot tone='success' label='設定済み' className='text-[13px] text-foreground' />
          ) : (
            <StatusDot tone='hollow' label='未設定' className='text-[13px]' />
          )}
        </StatusRow>
      ))}
      <StatusRow term='既定のモデル'>{`${PROVIDER_LABEL[env.provider]} · ${env.model}`}</StatusRow>
      {env.baseUrl === undefined ? null : <StatusRow term='Base URL'>{sanitizeUrl(env.baseUrl)}</StatusRow>}
      {data.updatedAtMs === null ? null : (
        <StatusRow term='最終保存'>
          <span className='tabular-nums'>{formatTimestamp(data.updatedAtMs)}</span>
        </StatusRow>
      )}
    </dl>
  )
}

interface AdvancedSettingsProps {
  readonly data: SettingsResponse | null
  readonly draft: OverrideDraft
  readonly disabled: boolean
  readonly discoveredModels: readonly DiscoveredModel[]
  readonly onChange: (next: OverrideDraft) => void
  readonly testing: boolean
  readonly onTest: () => void
  readonly onReset: () => void
}

/** Closed-by-default home for shared parameters, server status and the full reset. */
export function AdvancedSettings({
  data,
  draft,
  disabled,
  discoveredModels,
  onChange,
  testing,
  onTest,
  onReset
}: AdvancedSettingsProps) {
  const confirmReset = () => {
    const ok = window.confirm(
      'すべての設定を既定値に戻します。Writer / Editor とリポジトリ別の設定も削除されます。よろしいですか?'
    )
    if (ok) onReset()
  }
  return (
    <Disclosure variant='section' label='詳細設定' hint='共通パラメータ・接続状態・初期設定に戻す'>
      <div className='space-y-10'>
        <Subsection
          title='共通の既定値 (グローバル設定)'
          description='Writer / Editor やリポジトリ別の設定で指定していない項目に使われます。'
          action={
            <Button type='button' variant='outline' size='sm' disabled={disabled || testing} onClick={onTest}>
              {testing ? <LoaderCircle className='animate-spin' /> : null}
              {testing ? 'テスト中...' : '接続テスト'}
            </Button>
          }
        >
          <OverrideFields
            idPrefix='global'
            name='共通設定'
            scope='global'
            draft={draft}
            disabled={disabled}
            discoveredModels={discoveredModels}
            modelInheritLabel={data === null ? 'サーバー既定' : `サーバー既定 (${data.envDefaults.model})`}
            onChange={onChange}
          />
        </Subsection>
        {data === null ? null : (
          <Subsection title='サーバー接続状態' description='API Key はサーバーの環境変数で管理されています。'>
            <ServerStatus data={data} />
          </Subsection>
        )}
        <Subsection
          title='初期設定に戻す'
          description='この画面で保存したすべての設定を削除し、サーバーの既定値に戻します。'
          action={
            <Button
              type='button'
              variant='ghost'
              size='sm'
              className='text-destructive hover:text-destructive'
              disabled={disabled}
              onClick={confirmReset}
            >
              <RotateCcw className='size-3.5' />
              すべての設定をリセット
            </Button>
          }
        />
      </div>
    </Disclosure>
  )
}
