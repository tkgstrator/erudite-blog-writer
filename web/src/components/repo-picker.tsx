import { DAY_OPTIONS } from '@web/components/commit-action-bar'
import { classifyTarget, type RepoSelection, sameSelection, sortRepos } from '@web/components/commit-target'
import { SyncedRepoRow, UnsyncedRepoRow } from '@web/components/repo-row'
import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'
import { SegmentedControl, type SegmentedOption } from '@web/components/ui/segmented'
import type { Days } from '@web/components/use-commits-workspace'
import type { CommitReposResponse } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'

type RepoFilter = 'unwritten' | 'all'

const REPO_FILTERS: readonly SegmentedOption<RepoFilter>[] = [
  { value: 'unwritten', label: '未執筆あり' },
  { value: 'all', label: 'すべて' }
]

interface RepoSidebarProps {
  readonly repos: CommitReposResponse | null
  readonly error: string | null
  readonly refreshing: boolean
  readonly selection: RepoSelection | null
  readonly days: Days
  readonly syncing: boolean
  readonly onDaysChange: (days: Days) => void
  readonly onSelect: (selection: RepoSelection) => void
  readonly onSync: (target: string) => Promise<void>
  readonly onRefresh: () => void
}

function SyncForm({
  days,
  syncing,
  onDaysChange,
  onSync
}: Pick<RepoSidebarProps, 'days' | 'syncing' | 'onDaysChange' | 'onSync'>) {
  const [text, setText] = useState('')
  const target = text.trim()
  const kind = classifyTarget(target)
  const valid = kind === 'repo' || kind === 'owner'
  return (
    <form
      className='flex flex-col gap-2'
      onSubmit={(event) => {
        event.preventDefault()
        if (valid && !syncing) void onSync(target)
      }}
    >
      <Input
        aria-label='owner または owner/repo'
        placeholder='owner または owner/repo'
        value={text}
        onChange={(event) => setText(event.target.value)}
        autoComplete='off'
        spellCheck={false}
      />
      <div className='flex items-center gap-2'>
        <SegmentedControl legend='取得期間' options={DAY_OPTIONS} value={days} onChange={onDaysChange} />
        <Button type='submit' variant='outline' size='sm' className='ml-auto' disabled={!valid || syncing}>
          <RefreshCw className={cn(syncing && 'animate-spin')} />
          {syncing ? '同期中...' : kind === 'owner' ? '一括同期' : '同期'}
        </Button>
      </div>
      {kind === 'invalid' && (
        <p className='text-xs text-muted-foreground'>owner または owner/repo の形式で入力してください</p>
      )}
    </form>
  )
}

/** 320px hairline-separated rail of synced repositories, mirroring `DraftSidebar`. */
export function RepoSidebar(props: RepoSidebarProps) {
  const { repos, error, refreshing, selection, onSelect, onRefresh } = props
  const [filter, setFilter] = useState<RepoFilter>('all')

  const { synced, unsynced } = useMemo(() => {
    if (repos === null) return { synced: [], unsynced: [] }
    const names = new Set(repos.repos.map((item) => item.sourceRepoFullName))
    const sorted = sortRepos(repos.repos)
    return {
      synced: filter === 'unwritten' ? sorted.filter((item) => item.counts.unwritten > 0) : sorted,
      unsynced: filter === 'unwritten' ? [] : repos.configuredRepos.filter((name) => !names.has(name))
    }
  }, [repos, filter])

  const visible = synced.length + unsynced.length
  const nothingSynced = repos !== null && repos.repos.length === 0 && repos.configuredRepos.length === 0

  return (
    <aside
      aria-label='同期済みリポジトリ'
      className='flex max-h-[48dvh] w-full shrink-0 flex-col border-b bg-surface lg:max-h-none lg:w-[320px] lg:border-r lg:border-b-0'
    >
      <div className='flex flex-col gap-3 border-b px-4 pt-4 pb-3'>
        <div className='flex items-center gap-2'>
          <h2 className='text-sm font-semibold'>リポジトリ</h2>
          {repos !== null && <span className='text-xs text-muted-foreground tabular-nums'>{visible}</span>}
          <Button
            type='button'
            variant='ghost'
            size='icon-sm'
            className='-mr-2 ml-auto'
            aria-label='一覧を更新'
            title='一覧を更新'
            onClick={onRefresh}
          >
            <RefreshCw className={cn(refreshing && 'animate-spin')} />
          </Button>
        </div>
        <SyncForm days={props.days} syncing={props.syncing} onDaysChange={props.onDaysChange} onSync={props.onSync} />
        <SegmentedControl
          legend='リポジトリを絞り込み'
          options={REPO_FILTERS}
          value={filter}
          onChange={setFilter}
          fill
        />
      </div>
      {repos !== null && error !== null && (
        <p role='alert' className='border-b px-4 py-2 text-xs text-destructive'>
          一覧を更新できませんでした: {error}
        </p>
      )}
      <div className='min-h-0 flex-1 overflow-y-auto'>
        {repos === null && error === null && <p className='px-4 py-6 text-sm text-muted-foreground'>読み込み中...</p>}
        {repos === null && error !== null && (
          <div className='flex flex-col items-start gap-3 px-4 py-5 text-sm'>
            <p className='flex items-start gap-2 text-destructive'>
              <span aria-hidden='true' className='mt-[0.55rem] size-1.5 shrink-0 rounded-full bg-destructive' />
              {error}
            </p>
            <Button type='button' size='sm' variant='outline' onClick={onRefresh}>
              再試行
            </Button>
          </div>
        )}
        {nothingSynced && (
          <div className='flex flex-col gap-1.5 px-4 py-6'>
            <p className='text-sm font-medium'>まだリポジトリがありません</p>
            <p className='text-xs text-muted-foreground'>
              オーナー名または owner/repo を入力して同期すると、ここにリポジトリ一覧が表示されます。
            </p>
          </div>
        )}
        {repos !== null && !nothingSynced && visible === 0 && (
          <div className='flex flex-col gap-1.5 px-4 py-6'>
            <p className='text-sm font-medium'>未執筆のコミットはありません</p>
            <p className='text-xs text-muted-foreground'>
              「すべて」に切り替えると同期済みの全リポジトリを表示します。
            </p>
          </div>
        )}
        {visible > 0 && (
          <ul className='divide-y border-b'>
            {synced.map((item) => (
              <SyncedRepoRow
                key={`${item.sourceRepoId}:${item.branchName}`}
                repo={item}
                active={sameSelection(selection, { repo: item.sourceRepoFullName, branch: item.branchName })}
                onSelect={onSelect}
              />
            ))}
            {unsynced.map((name) => (
              <UnsyncedRepoRow
                key={name}
                fullName={name}
                active={sameSelection(selection, { repo: name, branch: null })}
                onSelect={onSelect}
              />
            ))}
          </ul>
        )}
      </div>
    </aside>
  )
}
