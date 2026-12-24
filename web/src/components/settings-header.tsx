import { Button } from '@web/components/ui/button'
import { StatusDot } from '@web/components/ui/status-dot'
import { cn } from '@web/lib/utils'
import { LoaderCircle, RefreshCw } from 'lucide-react'

const GHOST_CLASS = 'h-8 px-2.5 text-[13px] text-muted-foreground hover:text-foreground'

interface SettingsHeaderProps {
  readonly modelCount: number
  readonly modelsLoading: boolean
  readonly onRefreshModels: () => void
  readonly githubTesting: boolean
  readonly onTestGitHub: () => void
  readonly dirty: boolean
  readonly canSave: boolean
  readonly saving: boolean
  readonly onSave: () => void
}

/** Page title on the left; quiet utilities and the primary `保存` on the right. */
export function SettingsHeader({
  modelCount,
  modelsLoading,
  onRefreshModels,
  githubTesting,
  onTestGitHub,
  dirty,
  canSave,
  saving,
  onSave
}: SettingsHeaderProps) {
  const modelsHint = modelCount > 0 ? `${modelCount} モデル取得済み` : 'モデル一覧を再取得'
  return (
    <header className='flex flex-wrap items-center justify-between gap-x-6 gap-y-4'>
      <div className='min-w-0 flex-1 basis-64 space-y-1'>
        <h2 className='text-lg font-semibold tracking-tight'>エージェント設定</h2>
        <p className='text-sm text-muted-foreground'>
          記事の執筆と推敲に使うモデル・推論の深さ・執筆ルールを設定します。
        </p>
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <Button
          type='button'
          variant='ghost'
          className={GHOST_CLASS}
          title={modelsHint}
          aria-label={`モデル更新 (${modelsHint})`}
          disabled={modelsLoading}
          onClick={onRefreshModels}
        >
          <RefreshCw className={cn('size-3.5', modelsLoading && 'animate-spin')} />
          モデル更新
        </Button>
        <Button type='button' variant='ghost' className={GHOST_CLASS} disabled={githubTesting} onClick={onTestGitHub}>
          {githubTesting ? <LoaderCircle className='size-3.5 animate-spin' /> : null}
          {githubTesting ? 'テスト中...' : 'GitHub 接続テスト'}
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

interface SaveBarProps {
  readonly canSave: boolean
  readonly busy: boolean
  readonly onDiscard: () => void
  readonly onSave: () => void
}

/** Sticky bottom bar, mounted only while the form has unsaved changes. */
export function SaveBar({ canSave, busy, onDiscard, onSave }: SaveBarProps) {
  return (
    <div className='sticky bottom-0 z-20 border-t border-border bg-background/95 backdrop-blur-sm'>
      <div className='mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6'>
        <StatusDot tone='warning' label='未保存の変更があります' className='text-[13px] text-foreground' />
        <div className='flex items-center gap-2'>
          <Button type='button' variant='ghost' className={GHOST_CLASS} disabled={busy} onClick={onDiscard}>
            変更を破棄
          </Button>
          <Button type='button' disabled={!canSave} onClick={onSave}>
            {busy ? <LoaderCircle className='animate-spin' /> : null}
            設定を保存
          </Button>
        </div>
      </div>
    </div>
  )
}
