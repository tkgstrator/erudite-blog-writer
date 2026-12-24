import { Button } from '@web/components/ui/button'
import { Checkbox } from '@web/components/ui/checkbox'
import { StatusDot, type StatusTone } from '@web/components/ui/status-dot'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@web/components/ui/table'
import type { RepoCommitDto, RepoCommitStatus } from '@web/lib/types'
import { formatTimestamp, shortOid } from '@web/lib/utils'

const STATUS_LABEL: Readonly<Record<RepoCommitStatus, string>> = {
  unwritten: '未執筆',
  queued: 'キュー中',
  written: '執筆済み',
  ignored: '無視'
}

const STATUS_TONE: Readonly<Record<RepoCommitStatus, StatusTone>> = {
  unwritten: 'accent',
  queued: 'warning',
  written: 'success',
  ignored: 'hollow'
}

const GHOST_CLASS = 'h-8 px-2.5 text-[13px] text-muted-foreground hover:text-foreground'

/** Only commits that are not already in flight or published can be put into a digest. */
export const isSelectable = (commit: RepoCommitDto): boolean =>
  commit.status === 'unwritten' || commit.status === 'ignored'

interface CommitsTableProps {
  readonly commits: readonly RepoCommitDto[]
  readonly selected: readonly string[]
  readonly busy: boolean
  readonly limit: number
  readonly onToggle: (sha: string) => void
  readonly onToggleAll: () => void
  readonly onSetStatus: (sha: string, status: 'unwritten' | 'ignored') => void
}

export function CommitsTable({
  commits,
  selected,
  busy,
  limit,
  onToggle,
  onToggleAll,
  onSetStatus
}: CommitsTableProps) {
  const target = commits.filter(isSelectable).slice(0, limit)
  const allSelected = target.length > 0 && target.every((commit) => selected.includes(commit.sha))
  return (
    <Table className='min-w-176'>
      <TableHeader>
        <TableRow>
          <TableHead className='w-10'>
            <Checkbox
              className='mt-0.5'
              aria-label='選択可能なコミットをすべて選択'
              checked={allSelected}
              disabled={target.length === 0}
              onCheckedChange={onToggleAll}
            />
          </TableHead>
          <TableHead>コミット</TableHead>
          <TableHead>作者</TableHead>
          <TableHead>日時</TableHead>
          <TableHead>状態</TableHead>
          <TableHead className='text-right'>操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {commits.map((commit) => {
          const checked = selected.includes(commit.sha)
          return (
            <TableRow key={commit.sha}>
              <TableCell>
                <Checkbox
                  className='mt-0.5'
                  aria-label={`${commit.messageHeadline} を選択`}
                  checked={checked}
                  disabled={!isSelectable(commit)}
                  onCheckedChange={() => onToggle(commit.sha)}
                />
              </TableCell>
              <TableCell className='max-w-md'>
                <div className='truncate text-sm font-medium'>{commit.messageHeadline}</div>
                <a
                  className='font-mono text-[13px] tabular-nums text-muted-foreground underline-offset-4 transition-ink hover:text-primary-ink hover:underline'
                  href={commit.htmlUrl}
                  target='_blank'
                  rel='noreferrer'
                >
                  {shortOid(commit.sha)}
                </a>
              </TableCell>
              <TableCell className='max-w-40 truncate'>
                {commit.authorLogin === null ? commit.authorName : commit.authorLogin}
              </TableCell>
              <TableCell className='whitespace-nowrap tabular-nums text-muted-foreground'>
                {formatTimestamp(commit.committedAtMs)}
              </TableCell>
              <TableCell>
                <StatusDot tone={STATUS_TONE[commit.status]} label={STATUS_LABEL[commit.status]} />
              </TableCell>
              <TableCell className='whitespace-nowrap py-2 text-right'>
                {commit.status === 'unwritten' ? (
                  <Button
                    variant='ghost'
                    className={GHOST_CLASS}
                    disabled={busy}
                    onClick={() => onSetStatus(commit.sha, 'ignored')}
                  >
                    無視
                  </Button>
                ) : null}
                {commit.status === 'ignored' ? (
                  <Button
                    variant='ghost'
                    className={GHOST_CLASS}
                    disabled={busy}
                    onClick={() => onSetStatus(commit.sha, 'unwritten')}
                  >
                    戻す
                  </Button>
                ) : null}
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
