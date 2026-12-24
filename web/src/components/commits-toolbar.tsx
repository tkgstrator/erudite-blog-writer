import { type RepoSelection, totalCount } from '@web/components/commit-target'
import { Button } from '@web/components/ui/button'
import type { SyncedRepoSummaryDto } from '@web/lib/types'
import { cn, formatTimestamp } from '@web/lib/utils'
import { RefreshCw } from 'lucide-react'

interface CommitsToolbarProps {
  readonly selection: RepoSelection | null
  readonly summary: SyncedRepoSummaryDto | undefined
  readonly syncing: boolean
  readonly onResync: () => void
}

/** Workspace toolbar (mirrors `DraftEditorHeader`): repository identity on the left, re-sync on the right. */
export function CommitsToolbar({ selection, summary, syncing, onResync }: CommitsToolbarProps) {
  return (
    <div className='flex shrink-0 flex-wrap items-center gap-x-6 gap-y-3 border-b bg-background px-5 py-3'>
      <div className='flex min-w-0 flex-1 basis-64 flex-col gap-1'>
        <h2 className='truncate text-sm font-semibold'>{selection === null ? 'リポジトリ未選択' : selection.repo}</h2>
        <div className='flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums'>
          {selection === null && <span>左の一覧からリポジトリを選んでください</span>}
          {selection !== null && selection.branch !== null && <span className='font-mono'>{selection.branch}</span>}
          {selection !== null && summary === undefined && <span>未同期</span>}
          {summary !== undefined && <span>最終同期 {formatTimestamp(summary.lastSyncedAtMs)}</span>}
          {summary !== undefined && (
            <span>
              未執筆 {summary.counts.unwritten} 件 / 全 {totalCount(summary.counts)} 件
            </span>
          )}
        </div>
      </div>
      {selection !== null && (
        <Button type='button' variant='outline' size='sm' className='text-[13px]' disabled={syncing} onClick={onResync}>
          <RefreshCw className={cn(syncing && 'animate-spin')} />
          {syncing ? '同期中...' : 'このリポジトリを再同期'}
        </Button>
      )}
    </div>
  )
}
