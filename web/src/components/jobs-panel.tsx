import { GHOST_CLASS, type JobStatus, JobsTable, STATUS_DOT, STATUS_LABEL } from '@web/components/jobs-table'
import { GitHubIcon } from '@web/components/provider-icon'
import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'
import { Label } from '@web/components/ui/label'
import { Switch } from '@web/components/ui/switch'
import { type ApiClient, ApiError, describeApiError } from '@web/lib/api-client'
import type { JobDto, ReplayResponse, StatusResponse } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { RefreshCw } from 'lucide-react'
import { createElement, type FormEvent, useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'

const QUEUE_KEYS: readonly JobStatus[] = ['pending', 'running', 'completed', 'failed']

const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/

const describeError = (error: unknown): string =>
  error instanceof ApiError ? `${error.status}: ${describeApiError(error)}` : describeApiError(error)

/** `202` enqueued / `200` duplicate come back as a response; `422` ignored is thrown as `ApiError`. */
const announceReplay = (result: ReplayResponse): void => {
  if (result.status === 'enqueued')
    toast.success('キューに投入しました', {
      description: `ジョブ #${result.jobId} を追加しました`,
      icon: createElement(GitHubIcon, { className: 'size-4' })
    })
  else
    toast.info('すでに投入済みです', {
      description: result.reason,
      icon: createElement(GitHubIcon, { className: 'size-4' })
    })
}

/** `422`: rejected by policy, with the server's reason when it gave one. */
const replayErrorDetail = (error: unknown): string =>
  error instanceof ApiError && error.status === 422
    ? `ポリシーにより拒否されました: ${error.body.reason === undefined ? error.code : error.body.reason}`
    : describeError(error)

interface SummaryStripProps {
  readonly status: StatusResponse | null
  readonly loading: boolean
  readonly onRefresh: () => void
}

function SummaryStrip({ status, loading, onRefresh }: SummaryStripProps) {
  return (
    <section className='space-y-4'>
      <div className='flex items-center justify-between'>
        <h2 className='text-lg font-semibold tracking-tight'>キューの状況</h2>
        <Button variant='ghost' className={GHOST_CLASS} disabled={loading} onClick={onRefresh}>
          <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} />
          更新
        </Button>
      </div>
      <dl className='grid grid-cols-2 border-y border-border md:grid-cols-4'>
        {QUEUE_KEYS.map((key) => (
          <div
            key={key}
            className='border-border px-5 py-5 max-md:nth-[n+3]:border-t max-md:even:border-l md:not-first:border-l'
          >
            <dt className='flex items-center gap-2 text-[13px] text-muted-foreground'>
              <span aria-hidden='true' className={cn('size-1.5 rounded-full', STATUS_DOT[key])} />
              {STATUS_LABEL[key]}
            </dt>
            <dd className='mt-1 text-[28px] font-semibold leading-none tracking-tight tabular-nums'>
              {status === null ? '-' : status.queue.jobs[key]}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

interface ReplaySectionProps {
  readonly client: ApiClient
  readonly onDone: () => void
}

function ReplaySection({ client, onDone }: ReplaySectionProps) {
  const [repo, setRepo] = useState('')
  const [prNumber, setPrNumber] = useState('')
  const [force, setForce] = useState(false)
  const [busy, setBusy] = useState(false)

  const parsedPr = Number(prNumber)
  const valid = REPO_PATTERN.test(repo.trim()) && Number.isInteger(parsedPr) && parsedPr > 0

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!valid || busy) return
    setBusy(true)
    try {
      const result = await client.replayPr({ repo: repo.trim(), prNumber: parsedPr, force })
      announceReplay(result)
      onDone()
    } catch (error) {
      toast.error('投入できませんでした', { description: replayErrorDetail(error) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className='space-y-4'>
      <div className='space-y-1'>
        <h2 className='text-lg font-semibold tracking-tight'>マージ済み PR を手動投入</h2>
        <p className='text-sm text-muted-foreground'>
          GitHub からマージ済み PR を取得し、webhook と同じ手順でキューに追加します (冪等)。
        </p>
      </div>
      <form className='flex flex-col gap-4 border-t border-border pt-5 lg:flex-row lg:items-end' onSubmit={submit}>
        <div className='min-w-0 flex-[2] space-y-1.5'>
          <Label htmlFor='replay-repo'>owner/repo</Label>
          <Input
            id='replay-repo'
            placeholder='owner/repo'
            value={repo}
            onChange={(event) => setRepo(event.target.value)}
            autoComplete='off'
          />
        </div>
        <div className='min-w-0 flex-1 space-y-1.5 lg:max-w-36'>
          <Label htmlFor='replay-pr'>PR 番号</Label>
          <Input
            id='replay-pr'
            className='tabular-nums'
            inputMode='numeric'
            placeholder='123'
            value={prNumber}
            onChange={(event) => setPrNumber(event.target.value.replace(/\D/g, ''))}
          />
        </div>
        <div className='flex h-9 items-center gap-2.5'>
          <Switch id='replay-force' checked={force} onCheckedChange={setForce} />
          <Label htmlFor='replay-force'>ポリシー強制</Label>
        </div>
        <Button type='submit' disabled={!valid || busy}>
          {busy ? '投入中...' : 'キューに投入'}
        </Button>
      </form>
      <p className='text-[13px] text-muted-foreground'>
        ポリシー強制はリポジトリのポリシー (許可/拒否リスト、ラベル、bot、ブランチ) だけを無視します。未マージの PR
        とブログ用リポジトリ自身は常に拒否されます。
      </p>
    </section>
  )
}

export function JobsPanel({ client }: { readonly client: ApiClient }) {
  const [status, setStatus] = useState<StatusResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [retrying, setRetrying] = useState<number | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setStatus(await client.getStatus())
      setLoadFailed(false)
    } catch (caught) {
      setLoadFailed(true)
      // Stable id: the mount-time refresh runs twice under StrictMode and must not stack two toasts.
      toast.error('リクエストに失敗しました', { description: describeError(caught), id: 'jobs-refresh' })
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const retry = async (job: JobDto) => {
    setRetrying(job.id)
    try {
      await client.retryJob(job.id)
      toast.success(`ジョブ #${job.id} を再実行キューに戻しました`)
      await refresh()
    } catch (caught) {
      toast.error('リクエストに失敗しました', { description: `ジョブ #${job.id}: ${describeError(caught)}` })
    } finally {
      setRetrying(null)
    }
  }

  return (
    <div className='mx-auto w-full max-w-5xl space-y-10 px-4 py-8 sm:px-6'>
      <SummaryStrip status={status} loading={loading} onRefresh={() => void refresh()} />
      <ReplaySection client={client} onDone={() => void refresh()} />
      <JobsTable status={status} loadFailed={loadFailed} retrying={retrying} onRetry={(job) => void retry(job)} />
    </div>
  )
}
