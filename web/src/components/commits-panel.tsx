import { ActionBar, FILTER_OPTIONS } from '@web/components/commit-action-bar'
import { emptyMessage } from '@web/components/commit-target'
import { CommitsTable } from '@web/components/commits-table'
import { CommitsToolbar } from '@web/components/commits-toolbar'
import { RepoSidebar } from '@web/components/repo-picker'
import { Button } from '@web/components/ui/button'
import { SegmentedControl } from '@web/components/ui/segmented'
import { MAX_SELECT, useCommitsWorkspace } from '@web/components/use-commits-workspace'
import type { ApiClient } from '@web/lib/api-client'

const GHOST_CLASS = 'h-8 px-2.5 text-[13px] text-muted-foreground hover:text-foreground'

interface CommitsPanelProps {
  readonly client: ApiClient
  readonly onOpenQueue: () => void
}

/** Master-detail Commits tab: synced repository rail on the left, the selected repository's commits on the right. */
export function CommitsPanel({ client, onOpenQueue }: CommitsPanelProps) {
  const ws = useCommitsWorkspace(client, onOpenQueue)
  const { selection, repos, commits, showing } = ws
  const unwrittenCount = commits.filter((commit) => commit.status === 'unwritten').length
  const summary =
    selection === null || repos === null
      ? undefined
      : repos.repos.find((item) => item.sourceRepoFullName === selection.repo && item.branchName === selection.branch)

  return (
    <>
      <RepoSidebar
        repos={repos}
        error={ws.reposError}
        refreshing={ws.refreshing}
        selection={selection}
        days={ws.days}
        syncing={ws.syncing}
        onDaysChange={ws.setDays}
        onSelect={ws.select}
        onSync={ws.syncTarget}
        onRefresh={ws.reload}
      />
      <section aria-label='コミット一覧' className='flex min-h-0 min-w-0 flex-1 flex-col'>
        <CommitsToolbar
          selection={selection}
          summary={summary}
          syncing={ws.syncing}
          onResync={() => void ws.resyncSelected()}
        />
        <div className='min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4'>
          <div className='flex flex-wrap items-center gap-x-4 gap-y-2'>
            <SegmentedControl
              legend='状態で絞り込み'
              options={FILTER_OPTIONS}
              value={ws.filter}
              onChange={ws.setFilter}
            />
            <div className='flex items-center gap-1'>
              <Button
                type='button'
                variant='ghost'
                className={GHOST_CLASS}
                disabled={!showing}
                onClick={ws.selectUnwritten}
              >
                未執筆をすべて選択
                {unwrittenCount > MAX_SELECT ? ` (上限 ${MAX_SELECT} 件)` : ''}
              </Button>
              <Button
                type='button'
                variant='ghost'
                className={GHOST_CLASS}
                disabled={ws.selected.length === 0}
                onClick={ws.clearSelected}
              >
                選択解除
              </Button>
            </div>
          </div>
          {!showing || commits.length === 0 ? (
            <p className='border-y py-6 text-sm text-muted-foreground'>
              {emptyMessage(selection !== null, showing, ws.listFailed)}
            </p>
          ) : (
            <CommitsTable
              commits={commits}
              selected={ws.selected}
              busy={ws.busy}
              limit={MAX_SELECT}
              onToggle={ws.toggle}
              onToggleAll={ws.toggleAll}
              onSetStatus={(sha, status) => void ws.setStatus(sha, status)}
            />
          )}
        </div>
        {showing && ws.selected.length > 0 && (
          <ActionBar
            count={ws.selected.length}
            note={ws.note}
            busy={ws.busy}
            onNote={ws.setNote}
            onGenerate={() => void ws.generate()}
          />
        )}
      </section>
    </>
  )
}
