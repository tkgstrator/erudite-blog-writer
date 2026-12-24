import { Button } from '@web/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@web/components/ui/table'
import type { JobDto, StatusResponse } from '@web/lib/types'
import { cn, formatTimestamp } from '@web/lib/utils'
import { Fragment } from 'react'

export type JobStatus = JobDto['status']

export const STATUS_LABEL: Readonly<Record<JobStatus, string>> = {
  pending: '待機中',
  running: '処理中',
  completed: '完了',
  failed: '失敗'
}

export const STATUS_DOT: Readonly<Record<JobStatus, string>> = {
  pending: 'bg-warning',
  running: 'bg-info',
  completed: 'bg-success',
  failed: 'bg-destructive'
}

export const GHOST_CLASS = 'h-8 px-2.5 text-[13px] text-muted-foreground hover:text-foreground'

interface JobRowsProps {
  readonly job: JobDto
  readonly busy: boolean
  readonly onRetry: (job: JobDto) => void
}

/** One job row plus, when the last attempt failed, a full-width error sub-row sharing its bottom hairline. */
function JobRows({ job, busy, onRetry }: JobRowsProps) {
  const hasError = job.lastErrorCode !== null || job.lastErrorMessage !== null
  return (
    <Fragment>
      <TableRow className={hasError ? 'border-b-0' : undefined}>
        <TableCell className='max-w-80'>
          <div className='truncate font-medium'>{job.sourceRepoFullName}</div>
          <div className='flex min-w-0 items-center gap-2 text-[13px] text-muted-foreground'>
            <span className='truncate'>{job.prTitle}</span>
            {job.hasDigestNote === true ? (
              <span className='shrink-0 rounded-sm bg-muted px-1.5 text-[11px] leading-5 text-muted-foreground'>
                指示あり
              </span>
            ) : null}
          </div>
        </TableCell>
        <TableCell className='whitespace-nowrap tabular-nums'>
          <a
            className='underline-offset-4 transition-colors hover:text-primary-ink hover:underline'
            href={job.prUrl}
            target='_blank'
            rel='noreferrer'
          >
            {job.jobKind === 'commit_digest' || job.prNumber === 0
              ? `コミット (${job.commitShas.length}件)`
              : `#${job.prNumber}`}
          </a>
        </TableCell>
        <TableCell className='whitespace-nowrap'>
          <span className='inline-flex items-center gap-2'>
            <span aria-hidden='true' className={cn('size-1.5 rounded-full', STATUS_DOT[job.status])} />
            {STATUS_LABEL[job.status]}
          </span>
        </TableCell>
        <TableCell className='whitespace-nowrap tabular-nums'>
          {job.attempts}/{job.maxAttempts}
        </TableCell>
        <TableCell className='whitespace-nowrap tabular-nums text-muted-foreground'>
          {formatTimestamp(job.updatedAtMs)}
        </TableCell>
        <TableCell className='whitespace-nowrap py-2 text-right'>
          {job.status === 'failed' ? (
            <Button variant='ghost' className={GHOST_CLASS} disabled={busy} onClick={() => onRetry(job)}>
              再実行
            </Button>
          ) : null}
        </TableCell>
      </TableRow>
      {hasError ? (
        <TableRow>
          <TableCell colSpan={6} className='pt-0'>
            <p className='break-words border-l-2 border-destructive py-0.5 pl-3 font-mono text-[13px] text-destructive'>
              {job.lastErrorCode === null ? 'error' : job.lastErrorCode}:{' '}
              {job.lastErrorMessage === null ? '' : job.lastErrorMessage}
            </p>
          </TableCell>
        </TableRow>
      ) : null}
    </Fragment>
  )
}

interface JobsTableProps {
  readonly status: StatusResponse | null
  /** The first fetch failed (reported as a toast): stop claiming to load. */
  readonly loadFailed: boolean
  readonly retrying: number | null
  readonly onRetry: (job: JobDto) => void
}

export function JobsTable({ status, loadFailed, retrying, onRetry }: JobsTableProps) {
  return (
    <section className='space-y-4'>
      <div className='space-y-1'>
        <h2 className='text-lg font-semibold tracking-tight'>最近のジョブ</h2>
        <p className='text-sm text-muted-foreground'>
          失敗したジョブは再実行で試行回数をリセットし、キューに戻します。
        </p>
      </div>
      {status === null || status.recentJobs.length === 0 ? (
        <p className='border-y border-border py-6 text-sm text-muted-foreground'>
          {status !== null
            ? 'ジョブはまだありません。'
            : loadFailed
              ? 'ジョブを取得できませんでした。'
              : '読み込み中...'}
        </p>
      ) : (
        <Table className='min-w-176'>
          <TableHeader>
            <TableRow>
              <TableHead>リポジトリ</TableHead>
              <TableHead>PR</TableHead>
              <TableHead>状態</TableHead>
              <TableHead>試行</TableHead>
              <TableHead>更新日時</TableHead>
              <TableHead className='text-right'>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {status.recentJobs.map((job) => (
              <JobRows key={job.id} job={job} busy={retrying === job.id} onRetry={onRetry} />
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  )
}
