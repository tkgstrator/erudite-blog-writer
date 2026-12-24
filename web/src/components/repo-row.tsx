import { type RepoSelection, splitRepo } from '@web/components/commit-target'
import type { SyncedRepoSummaryDto } from '@web/lib/types'
import { cn, formatShortTimestamp, formatTimestamp } from '@web/lib/utils'
import type { ReactNode } from 'react'

/** Same geometry as `DraftRow`: hairline row with a 2px primary indicator when open. */
const ROW_CLASS =
  'relative flex w-full flex-col gap-1 px-4 py-3 text-left outline-none transition-ink before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-primary before:opacity-0 before:transition-ink hover:bg-background/70 focus-visible:bg-background/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40'
const ACTIVE_CLASS = 'bg-background before:opacity-100 hover:bg-background'

interface RowShellProps {
  readonly fullName: string
  readonly active: boolean
  readonly onClick: () => void
  readonly trailing: ReactNode
  readonly meta: ReactNode
  readonly stamp?: ReactNode
}

function RowShell({ fullName, active, onClick, trailing, meta, stamp }: RowShellProps) {
  const { name } = splitRepo(fullName)
  return (
    <li>
      <button
        type='button'
        aria-current={active ? 'true' : undefined}
        title={fullName}
        onClick={onClick}
        className={cn(ROW_CLASS, active && ACTIVE_CLASS)}
      >
        <span className='flex min-w-0 items-baseline justify-between gap-2'>
          <span className={cn('truncate text-sm', active ? 'font-semibold' : 'font-medium')}>{name}</span>
          {trailing}
        </span>
        <span className='flex min-w-0 items-center gap-2 text-xs text-muted-foreground'>
          <span className='truncate font-mono'>{meta}</span>
          {stamp}
        </span>
      </button>
    </li>
  )
}

interface SyncedRepoRowProps {
  readonly repo: SyncedRepoSummaryDto
  readonly active: boolean
  readonly onSelect: (selection: RepoSelection) => void
}

export function SyncedRepoRow({ repo, active, onSelect }: SyncedRepoRowProps) {
  const { owner } = splitRepo(repo.sourceRepoFullName)
  const unwritten = repo.counts.unwritten
  return (
    <RowShell
      fullName={repo.sourceRepoFullName}
      active={active}
      onClick={() => onSelect({ repo: repo.sourceRepoFullName, branch: repo.branchName })}
      trailing={
        <span
          className={cn(
            'shrink-0 text-xs font-medium tabular-nums',
            unwritten > 0 ? 'text-primary-ink' : 'text-muted-foreground'
          )}
          title={`未執筆 ${unwritten} 件`}
        >
          {unwritten} 件
        </span>
      }
      meta={owner === '' ? repo.branchName : `${owner} · ${repo.branchName}`}
      stamp={
        <time
          className='ml-auto whitespace-nowrap tabular-nums'
          title={`最終同期: ${formatTimestamp(repo.lastSyncedAtMs)}`}
        >
          {formatShortTimestamp(repo.lastSyncedAtMs)}
        </time>
      }
    />
  )
}

interface UnsyncedRepoRowProps {
  readonly fullName: string
  readonly active: boolean
  readonly onSelect: (selection: RepoSelection) => void
}

/** A configured repository that has never been synced (no counts or timestamp yet). */
export function UnsyncedRepoRow({ fullName, active, onSelect }: UnsyncedRepoRowProps) {
  const { owner } = splitRepo(fullName)
  return (
    <RowShell
      fullName={fullName}
      active={active}
      onClick={() => onSelect({ repo: fullName, branch: null })}
      trailing={<span className='shrink-0 text-xs text-muted-foreground'>未同期</span>}
      meta={owner}
    />
  )
}
