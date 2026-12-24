import { Alert, AlertDescription, AlertTitle } from '@web/components/ui/alert'
import { Button } from '@web/components/ui/button'
import { StatusDot } from '@web/components/ui/status-dot'
import type { RepoPolicyResponse } from '@web/lib/types'
import { cn, formatTimestamp } from '@web/lib/utils'
import { LoaderCircle, RefreshCw } from 'lucide-react'

interface PolicyHeaderProps {
  readonly dirty: boolean
  readonly canSave: boolean
  readonly saving: boolean
  readonly discovering: boolean
  readonly canDiscover: boolean
  readonly onRefreshOwners: () => void
  readonly onSave: () => void
}

export function PolicyHeader({
  dirty,
  canSave,
  saving,
  discovering,
  canDiscover,
  onRefreshOwners,
  onSave
}: PolicyHeaderProps) {
  return (
    <header className='flex flex-wrap items-center justify-between gap-x-6 gap-y-4'>
      <div className='min-w-0 flex-1 basis-64 space-y-1'>
        <h2 className='text-lg font-semibold tracking-tight'>対象リポジトリ設定</h2>
        <p className='text-sm text-muted-foreground'>
          記事生成の対象にする GitHub
          オーナー・リポジトリと、プライベートリポジトリの扱いを設定します。保存すると再デプロイなしで次の
          Webhook・同期・ジョブから反映されます。
        </p>
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <Button
          type='button'
          variant='ghost'
          className='h-8 px-2.5 text-[13px] text-muted-foreground hover:text-foreground'
          disabled={!canDiscover || discovering}
          onClick={onRefreshOwners}
        >
          <RefreshCw className={cn('size-3.5', discovering && 'animate-spin')} />
          オーナー一覧を更新
        </Button>
        <div className='flex items-center gap-3 pl-2'>
          {dirty ? <StatusDot tone='warning' label='未保存' /> : null}
          <Button type='button' disabled={!canSave} onClick={onSave}>
            {saving ? <LoaderCircle className='animate-spin' /> : null}
            保存
          </Button>
        </div>
      </div>
    </header>
  )
}

const appliedText = (data: RepoPolicyResponse): string => {
  if (data.source === 'env') return '適用中: 環境変数の既定値'
  if (data.source === 'invalid_fail_closed') return '適用中: 保護モード (保存済み設定が不正のため全リポジトリを拒否中)'
  return `適用中: Web UI で保存した設定 (最終保存: ${formatTimestamp(data.updatedAtMs)})`
}

interface PolicyStateProps {
  readonly data: RepoPolicyResponse | null
  readonly loadFailure: readonly string[] | null
  readonly reloading: boolean
  readonly onReload: () => void
}

/** Which policy is in effect, and why the form may need attention. */
export function PolicyState({ data, loadFailure, reloading, onReload }: PolicyStateProps) {
  return (
    <div className='space-y-3 empty:hidden [&:not(:empty)]:mt-6'>
      {loadFailure === null ? null : (
        <Alert variant='destructive'>
          <AlertTitle>対象リポジトリ設定を読み込めませんでした</AlertTitle>
          <AlertDescription>
            <ul className='list-disc pl-4'>
              {loadFailure.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <p>保存済みの設定を守るため、読み込めるまで編集と保存はできません。</p>
            <Button type='button' variant='outline' size='sm' className='mt-2' disabled={reloading} onClick={onReload}>
              <RefreshCw className={cn('size-3.5', reloading && 'animate-spin')} />
              再読み込み
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {data === null ? null : (
        <StatusDot
          tone={data.source === 'invalid_fail_closed' ? 'danger' : 'accent'}
          label={appliedText(data)}
          className='whitespace-normal text-[13px]'
        />
      )}
      {data?.storedInvalid ? (
        <Alert variant='destructive'>
          <AlertTitle>保存済みの対象リポジトリ設定が不正なため、すべてのリポジトリを拒否しています</AlertTitle>
          <AlertDescription>
            <p>
              安全のため環境変数への自動フォールバックは行いません。設定を見直して保存するか、「環境変数の既定値に戻す」を実行してください。
            </p>
            <p>下のフォームには、環境変数から作成した初期値を表示しています。</p>
          </AlertDescription>
        </Alert>
      ) : null}
      {data !== null && data.source === 'env' && data.envDefaults.hasMixedWildcardPrivateEnv ? (
        <Alert variant='info'>
          <AlertTitle>環境変数にワイルドカードと個別リポジトリが混在しています</AlertTitle>
          <AlertDescription>
            <p>
              安全のため、初期フォームではオーナー全体のプライベート設定をオフにしています。保存前に各オーナーの設定を確認してください。
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
