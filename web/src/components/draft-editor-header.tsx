import { LifecycleBadge } from '@web/components/lifecycle-badge'
import { Button } from '@web/components/ui/button'
import { SegmentedControl, type SegmentedOption } from '@web/components/ui/segmented'
import { StatusDot } from '@web/components/ui/status-dot'
import type { DraftContentResponse } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { ArrowUpRight, Columns2, Eye, LoaderCircle, Pencil, RefreshCw, Sparkles } from 'lucide-react'

export type ViewMode = 'split' | 'edit' | 'preview'

const VIEW_MODES: readonly SegmentedOption<ViewMode>[] = [
  { value: 'split', label: '分割', icon: Columns2 },
  { value: 'edit', label: '編集', icon: Pencil },
  { value: 'preview', label: 'プレビュー', icon: Eye }
]

interface DraftEditorHeaderProps {
  readonly content: DraftContentResponse
  readonly headOid: string | null
  readonly dirty: boolean
  readonly writable: boolean
  readonly saving: boolean
  readonly refreshing: boolean
  /** The Editor role is currently polishing the body. */
  readonly polishing: boolean
  /** Polishing needs the structured (frontmatter + body) view; raw-mode drafts cannot be polished. */
  readonly canPolish: boolean
  readonly viewMode: ViewMode
  readonly savedLabel: string | null
  readonly onViewModeChange: (mode: ViewMode) => void
  readonly onSave: () => void
  readonly onReload: () => void
  readonly onPolish: () => void
}

/** Plain-text pull request state (no pills). */
function prStateLabel(content: DraftContentResponse): string | null {
  if (content.merged === true) return 'マージ済み'
  if (content.prState === 'closed') return 'クローズ'
  if (content.isDraft === true) return 'Draft PR'
  if (content.prState === 'open') return 'レビュー待ち'
  return null
}

function SaveState({ dirty, savedLabel }: { readonly dirty: boolean; readonly savedLabel: string | null }) {
  if (dirty) return <StatusDot tone='warning' label='未保存の変更' />
  if (savedLabel === null) return null
  return <StatusDot tone='success' label={savedLabel} className='font-mono tabular-nums' />
}

/** Document toolbar: identity on the left, view mode + refresh + the single primary CTA on the right. */
export function DraftEditorHeader(props: DraftEditorHeaderProps) {
  const { content, headOid, dirty, writable, saving, refreshing, polishing, canPolish, viewMode, savedLabel } = props
  const busy = saving || refreshing || polishing
  const { draft } = content
  const prState = prStateLabel(content)
  return (
    <div className='flex shrink-0 flex-wrap items-center gap-x-6 gap-y-3 border-b bg-background px-5 py-3'>
      <div className='flex min-w-0 flex-1 basis-80 flex-col gap-1'>
        <div className='flex min-w-0 items-baseline gap-3'>
          <h2 className='truncate text-sm font-semibold'>{draft.sourceRepoFullName}</h2>
          {draft.prNumber !== null && content.prUrl !== null && (
            <a
              href={content.prUrl}
              target='_blank'
              rel='noopener noreferrer'
              title='GitHub で Draft PR を開く'
              className='inline-flex shrink-0 items-center gap-0.5 rounded-sm font-mono text-xs text-primary-ink tabular-nums outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/45'
            >
              #{draft.prNumber}
              <ArrowUpRight aria-hidden='true' className='size-3.5' />
            </a>
          )}
        </div>
        <div className='flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground'>
          <span className='truncate font-mono' title={`${draft.branchName} / ${draft.filePath}`}>
            {draft.filePath}
          </span>
          {headOid !== null && <span className='font-mono tabular-nums'>HEAD {headOid.slice(0, 7)}</span>}
          <LifecycleBadge state={draft.lifecycleState} />
          {prState !== null && <span>{prState}</span>}
        </div>
      </div>
      <div className='flex flex-wrap items-center gap-2'>
        <SaveState dirty={dirty} savedLabel={savedLabel} />
        <SegmentedControl
          legend='表示モード'
          options={VIEW_MODES}
          value={viewMode}
          onChange={props.onViewModeChange}
          className='ml-2'
        />
        <Button
          type='button'
          variant='ghost'
          size='icon-sm'
          aria-label='最新を再取得'
          title='最新を再取得'
          disabled={busy}
          onClick={props.onReload}
        >
          <RefreshCw className={cn(refreshing && 'animate-spin')} />
        </Button>
        <Button
          type='button'
          variant='outline'
          size='sm'
          className='text-[13px]'
          title={
            canPolish
              ? '設定した Editor が本文を推敲します。保存するまでコミットされません。'
              : '構造化された下書きのみ推敲できます'
          }
          disabled={!writable || !canPolish || busy}
          aria-haspopup='dialog'
          onClick={props.onPolish}
        >
          {polishing ? <LoaderCircle className='animate-spin' /> : <Sparkles />}
          Editor で推敲
        </Button>
        <Button
          type='button'
          size='sm'
          className='text-sm'
          title='⌘/Ctrl + S'
          disabled={!writable || !dirty || busy}
          onClick={props.onSave}
        >
          {saving && <LoaderCircle className='animate-spin' />}
          Draft PR に保存
        </Button>
      </div>
    </div>
  )
}
