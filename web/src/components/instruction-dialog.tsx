import { Button } from '@web/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@web/components/ui/dialog'
import { Textarea } from '@web/components/ui/textarea'
import { cn } from '@web/lib/utils'
import { useId, useState } from 'react'

interface InstructionFieldProps {
  /** Row label, e.g. `執筆の指示`. */
  readonly label: string
  readonly title: string
  readonly description: string
  readonly placeholder: string
  readonly value: string
  readonly maxLength: number
  readonly disabled: boolean
  readonly onApply: (next: string) => void
}

/** First line that is neither empty nor a Markdown heading, so the row hints at the active prompt. */
function previewLine(value: string): string {
  const line = value.split('\n').find((text) => text.trim() !== '' && !text.trimStart().startsWith('#'))
  return line === undefined ? '' : line.trim()
}

const formatCount = (count: number): string => count.toLocaleString('ja-JP')

/** Compact status row for a long prompt; the text is edited in a roomy dialog, never inline. */
export function InstructionField({
  label,
  title,
  description,
  placeholder,
  value,
  maxLength,
  disabled,
  onApply
}: InstructionFieldProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const textareaId = useId()
  const filled = value.trim() !== ''
  const preview = previewLine(value)
  const over = draft.length > maxLength

  const changeOpen = (next: boolean) => {
    if (next) setDraft(value)
    setOpen(next)
  }

  const apply = () => {
    onApply(draft)
    setOpen(false)
  }

  return (
    <div className='flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3'>
      <div className='min-w-0 flex-1 space-y-0.5'>
        <div className='flex flex-wrap items-baseline gap-x-2.5'>
          <span className='text-[13px] font-medium'>{label}</span>
          <span className='text-xs text-muted-foreground tabular-nums'>
            {filled ? `設定済み · ${formatCount(value.length)} 文字` : '未設定'}
          </span>
        </div>
        {preview === '' ? null : <p className='truncate text-xs text-muted-foreground'>{preview}</p>}
      </div>
      <Button type='button' variant='outline' size='sm' disabled={disabled} onClick={() => changeOpen(true)}>
        {filled ? '編集' : '追加'}
      </Button>
      <Dialog open={open} onOpenChange={changeOpen}>
        <DialogContent className='sm:max-w-2xl'>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className='space-y-2'>
            <Textarea
              id={textareaId}
              aria-label={title}
              rows={16}
              className='max-h-[60dvh] font-mono text-[13px] leading-relaxed'
              placeholder={placeholder}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <p className={cn('text-right text-xs tabular-nums', over ? 'text-destructive' : 'text-muted-foreground')}>
              {`${formatCount(draft.length)} / ${formatCount(maxLength)} 文字`}
            </p>
          </div>
          <DialogFooter className='sm:items-center'>
            {draft.trim() === '' ? null : (
              <Button type='button' variant='ghost' className='sm:mr-auto' onClick={() => setDraft('')}>
                クリア
              </Button>
            )}
            <DialogClose asChild>
              <Button type='button' variant='outline'>
                キャンセル
              </Button>
            </DialogClose>
            <Button type='button' disabled={over} onClick={apply}>
              反映
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
