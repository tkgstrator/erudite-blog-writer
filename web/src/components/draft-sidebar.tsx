import { LifecycleBadge } from '@web/components/lifecycle-badge'
import { Button } from '@web/components/ui/button'
import { SegmentedControl, type SegmentedOption } from '@web/components/ui/segmented'
import { type ApiClient, describeApiError } from '@web/lib/api-client'
import type { DraftLifecycleDto, LifecycleState } from '@web/lib/types'
import { cn, formatShortTimestamp, formatTimestamp } from '@web/lib/utils'
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

type StateFilter = Extract<LifecycleState, 'active' | 'frozen' | 'completed'> | 'all'

/** `reserving` / `abandoned` drafts stay reachable under `すべて`. */
const FILTERS: readonly SegmentedOption<StateFilter>[] = [
  { value: 'all', label: 'すべて' },
  { value: 'active', label: '進行中' },
  { value: 'frozen', label: '凍結' },
  { value: 'completed', label: '完了' }
]

interface DraftSidebarProps {
  readonly client: ApiClient
  readonly selectedId: number | null
  readonly onSelect: (id: number) => void
  /** Called with each successfully loaded list (used to open a first draft automatically). */
  readonly onLoaded?: (drafts: readonly DraftLifecycleDto[]) => void
}

type ListState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ready'; readonly drafts: readonly DraftLifecycleDto[] }

const fileName = (path: string): string => {
  const last = path.split('/').at(-1)
  return last === undefined || last === '' ? path : last
}

function DraftRow({
  draft,
  selected,
  onSelect
}: {
  readonly draft: DraftLifecycleDto
  readonly selected: boolean
  readonly onSelect: (id: number) => void
}) {
  return (
    <li>
      <button
        type='button'
        aria-current={selected ? 'true' : undefined}
        onClick={() => onSelect(draft.id)}
        className={cn(
          'relative flex w-full flex-col gap-1 px-4 py-3 text-left outline-none transition-ink before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary before:opacity-0 before:transition-ink hover:bg-background/70 focus-visible:bg-background/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40',
          selected && 'bg-background before:opacity-100 hover:bg-background'
        )}
      >
        <span className={cn('truncate text-sm', selected ? 'font-semibold' : 'font-medium')}>
          {draft.sourceRepoFullName}
        </span>
        <span className='truncate font-mono text-xs text-muted-foreground' title={draft.filePath}>
          {fileName(draft.filePath)}
        </span>
        <span className='mt-0.5 flex items-center gap-3 text-xs text-muted-foreground tabular-nums'>
          <LifecycleBadge state={draft.lifecycleState} />
          <span className='font-mono' title={`取り込み済みのマージ PR: ${draft.mergedPrs.length} 件`}>
            {draft.prNumber === null ? 'PR なし' : `#${draft.prNumber}`}
          </span>
          <time className='ml-auto whitespace-nowrap' title={`更新: ${formatTimestamp(draft.updatedAtMs)}`}>
            {formatShortTimestamp(draft.updatedAtMs)}
          </time>
        </span>
      </button>
    </li>
  )
}

/** 280px hairline-separated rail of Draft PRs. */
export function DraftSidebar({ client, selectedId, onSelect, onLoaded }: DraftSidebarProps) {
  const [filter, setFilter] = useState<StateFilter>('all')
  const [list, setList] = useState<ListState>({ kind: 'loading' })
  const [refreshing, setRefreshing] = useState(false)

  const load = useCallback(
    async (isCurrent: () => boolean) => {
      setRefreshing(true)
      try {
        const response = await client.listDrafts(filter === 'all' ? undefined : filter)
        if (isCurrent()) {
          setList({ kind: 'ready', drafts: response.drafts })
          onLoaded?.(response.drafts)
        }
      } catch (error) {
        if (isCurrent()) setList({ kind: 'error', message: describeApiError(error) })
      } finally {
        if (isCurrent()) setRefreshing(false)
      }
    },
    [client, filter, onLoaded]
  )

  useEffect(() => {
    const guard = { active: true }
    void load(() => guard.active)
    return () => {
      guard.active = false
    }
  }, [load])

  const refresh = useCallback(() => void load(() => true), [load])

  return (
    <aside
      aria-label='下書き一覧'
      className='flex max-h-[45dvh] w-full shrink-0 flex-col border-b bg-surface lg:max-h-none lg:w-[280px] lg:border-r lg:border-b-0'
    >
      <div className='flex flex-col gap-3 border-b px-4 pt-4 pb-3'>
        <div className='flex items-center gap-2'>
          <h2 className='text-sm font-semibold'>下書き</h2>
          {list.kind === 'ready' && (
            <span className='text-xs text-muted-foreground tabular-nums'>{list.drafts.length}</span>
          )}
          <Button
            type='button'
            variant='ghost'
            size='icon-sm'
            className='-mr-2 ml-auto'
            aria-label='一覧を更新'
            title='一覧を更新'
            onClick={refresh}
          >
            <RefreshCw className={cn(refreshing && 'animate-spin')} />
          </Button>
        </div>
        <SegmentedControl legend='状態で絞り込み' options={FILTERS} value={filter} onChange={setFilter} fill />
      </div>
      <div className='min-h-0 flex-1 overflow-y-auto'>
        {list.kind === 'loading' && <p className='px-4 py-6 text-sm text-muted-foreground'>読み込み中…</p>}
        {list.kind === 'error' && (
          <div className='flex flex-col items-start gap-3 px-4 py-5 text-sm'>
            <p className='flex items-start gap-2 text-destructive'>
              <span aria-hidden='true' className='mt-[0.55rem] size-1.5 shrink-0 rounded-full bg-destructive' />
              {list.message}
            </p>
            <Button type='button' size='sm' variant='outline' onClick={refresh}>
              再試行
            </Button>
          </div>
        )}
        {list.kind === 'ready' && list.drafts.length === 0 && (
          <div className='flex flex-col gap-1.5 px-4 py-6'>
            <p className='text-sm font-medium'>該当する下書きはありません</p>
            <p className='text-xs text-muted-foreground'>PR がマージされると、ここに Draft PR として自動で現れます。</p>
          </div>
        )}
        {list.kind === 'ready' && list.drafts.length > 0 && (
          <ul className='divide-y border-b'>
            {list.drafts.map((draft) => (
              <DraftRow key={draft.id} draft={draft} selected={selectedId === draft.id} onSelect={onSelect} />
            ))}
          </ul>
        )}
      </div>
    </aside>
  )
}
