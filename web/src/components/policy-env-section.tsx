import { Disclosure } from '@web/components/settings-disclosure'
import { Button } from '@web/components/ui/button'
import type { EnvPolicySummaryDto } from '@web/lib/types'
import { RotateCcw } from 'lucide-react'

const RESET_CONFIRM =
  '保存済みの対象リポジトリ設定を削除し、環境変数の既定値に戻します。未保存の変更も破棄されます。よろしいですか?'

const listText = (items: readonly string[]): string => (items.length === 0 ? '未設定' : items.join(', '))

function EnvRow({ term, value }: { readonly term: string; readonly value: string }) {
  return (
    <div className='grid gap-x-6 gap-y-1 py-2.5 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]'>
      <dt className='break-all font-mono text-xs text-muted-foreground'>{term}</dt>
      <dd className='min-w-0 break-all text-[13px]'>{value}</dd>
    </div>
  )
}

interface EnvSectionProps {
  readonly env: EnvPolicySummaryDto
  readonly disabled: boolean
  readonly onReset: () => void
}

/** Read-only `DENIED_REPOS` plus the env defaults and reset. */
export function PolicyEnvSection({ env, disabled, onReset }: EnvSectionProps) {
  return (
    <div className='space-y-6'>
      <section aria-label='拒否リスト' className='space-y-2 border-t border-border pt-5'>
        <h3 className='text-sm font-semibold'>拒否リスト (DENIED_REPOS · 環境変数のみ)</h3>
        {env.deniedRepos.length === 0 ? (
          <p className='text-[13px] text-muted-foreground'>未設定</p>
        ) : (
          <ul className='space-y-1'>
            {env.deniedRepos.map((repo) => (
              <li key={repo} className='break-all font-mono text-[13px]'>
                {repo}
              </li>
            ))}
          </ul>
        )}
      </section>
      <Disclosure variant='section' label='環境変数の既定値・リセット'>
        <div className='space-y-4'>
          <dl className='divide-y divide-border border-y border-border'>
            <EnvRow term='ALLOWED_REPOS' value={listText(env.allowedRepos)} />
            <EnvRow term='ALLOW_ALL_PUBLIC_REPOS' value={String(env.allowAllPublicRepos)} />
            <EnvRow term='ALLOW_PRIVATE_REPOS' value={String(env.allowPrivateRepos)} />
          </dl>
          <Button
            type='button'
            variant='ghost'
            size='sm'
            className='text-destructive hover:text-destructive'
            disabled={disabled}
            onClick={() => {
              if (window.confirm(RESET_CONFIRM)) onReset()
            }}
          >
            <RotateCcw className='size-3.5' />
            環境変数の既定値に戻す
          </Button>
        </div>
      </Disclosure>
    </div>
  )
}
