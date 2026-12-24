import { MAX_ONE_OFF_INSTRUCTION_CHARS, OneOffInstructionDialog } from '@web/components/one-off-instruction-dialog'
import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'
import { cn } from '@web/lib/utils'
import { Expand } from 'lucide-react'
import { useState } from 'react'

export const DAY_OPTIONS = [
  { value: '7', label: '7日' },
  { value: '14', label: '14日' },
  { value: '30', label: '30日' }
] as const

export const FILTER_OPTIONS = [
  { value: 'unwritten', label: '未執筆' },
  { value: 'all', label: 'すべて' },
  { value: 'written', label: '執筆済み' },
  { value: 'ignored', label: '無視' }
] as const

interface ActionBarProps {
  readonly count: number
  readonly note: string
  readonly busy: boolean
  readonly onNote: (value: string) => void
  readonly onGenerate: () => void
}

export function ActionBar({ count, note, busy, onNote, onGenerate }: ActionBarProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(note)
  const multiline = note.includes('\n')
  const over = note.length > MAX_ONE_OFF_INSTRUCTION_CHARS
  const firstLine = note.split('\n').find((line) => line.trim() !== '')

  // The dialog edits its own copy so that cancelling leaves the note untouched.
  const openDialog = () => {
    setDraft(note)
    setOpen(true)
  }

  const applyDraft = (value: string) => {
    onNote(value)
    setOpen(false)
  }

  return (
    <div className='sticky bottom-0 z-20 shrink-0 border-t bg-background/95 backdrop-blur-sm'>
      <div className='flex flex-col gap-3 px-5 py-3 sm:flex-row sm:items-center'>
        <span className='shrink-0 text-sm font-medium tabular-nums'>{count} 件選択中</span>
        <div className='flex min-w-0 flex-1 items-center gap-2'>
          {multiline ? (
            <button
              type='button'
              aria-haspopup='dialog'
              className='flex h-9 min-w-0 flex-1 items-center gap-3 rounded-md border border-input bg-muted/60 px-3 text-left text-sm outline-none transition-ink hover:border-foreground/25 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/20'
              onClick={openDialog}
            >
              <span className='min-w-0 flex-1 truncate'>{firstLine === undefined ? '' : firstLine.trim()}</span>
              <span
                className={cn('shrink-0 text-xs tabular-nums', over ? 'text-destructive' : 'text-muted-foreground')}
              >
                {`${note.length.toLocaleString('ja-JP')} / ${MAX_ONE_OFF_INSTRUCTION_CHARS.toLocaleString('ja-JP')} 文字`}
              </span>
            </button>
          ) : (
            <Input
              aria-label='追加の執筆指示'
              placeholder='追加の執筆指示（例: 初心者向けに背景を丁寧に書いて・任意）'
              value={note}
              onChange={(event) => onNote(event.target.value)}
              maxLength={MAX_ONE_OFF_INSTRUCTION_CHARS}
              autoComplete='off'
            />
          )}
          <Button type='button' variant='outline' className='shrink-0' aria-haspopup='dialog' onClick={openDialog}>
            <Expand />
            {multiline ? '編集' : '詳細編集'}
          </Button>
        </div>
        <Button type='button' className='shrink-0' disabled={busy || over} onClick={onGenerate}>
          {busy ? '投入中...' : `選択した ${count} 件から記事を生成`}
        </Button>
      </div>
      <OneOffInstructionDialog
        open={open}
        onOpenChange={setOpen}
        title='追加の執筆指示'
        description='初回生成時に Writer・Editor へ伝える内容や方向性を指定できます。空欄のままでも生成できます。'
        placeholder='例: 設計の背景と判断理由を中心に書いて / 初心者向けに専門用語を補足して（空欄可）'
        value={draft}
        onChange={setDraft}
        onSubmit={applyDraft}
        emptySubmitLabel='反映'
        filledSubmitLabel='反映'
        submitHint='⌘/Ctrl + Enter で反映'
        busy={busy}
      />
    </div>
  )
}
