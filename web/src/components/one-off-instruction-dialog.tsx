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
import type { KeyboardEvent } from 'react'

export const MAX_ONE_OFF_INSTRUCTION_CHARS = 1000

interface OneOffInstructionDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: string
  readonly description: string
  readonly placeholder: string
  readonly value: string
  readonly onChange: (next: string) => void
  readonly onSubmit: (value: string) => void
  readonly emptySubmitLabel: string
  readonly filledSubmitLabel: string
  readonly submitHint: string
  readonly busy?: boolean
}

const formatCount = (count: number): string => count.toLocaleString('ja-JP')

/** Roomy editor for a prompt that applies to a single run (never persisted in settings). */
export function OneOffInstructionDialog({
  open,
  onOpenChange,
  title,
  description,
  placeholder,
  value,
  onChange,
  onSubmit,
  emptySubmitLabel,
  filledSubmitLabel,
  submitHint,
  busy = false
}: OneOffInstructionDialogProps) {
  const over = value.length > MAX_ONE_OFF_INSTRUCTION_CHARS
  const blocked = over || busy

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
    event.preventDefault()
    if (!blocked) onSubmit(value)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='sm:max-w-xl'>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <div className='space-y-2'>
          <Textarea
            aria-label={title}
            rows={7}
            className='max-h-[50dvh] text-sm leading-relaxed'
            placeholder={placeholder}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <div className='flex items-center justify-between gap-3 text-xs text-muted-foreground'>
            <span>{submitHint}</span>
            <span className={cn('shrink-0 tabular-nums', over && 'text-destructive')}>
              {`${formatCount(value.length)} / ${formatCount(MAX_ONE_OFF_INSTRUCTION_CHARS)} 文字`}
            </span>
          </div>
        </div>
        <DialogFooter className='sm:items-center'>
          {value.length > 0 ? (
            <Button type='button' variant='ghost' className='sm:mr-auto' onClick={() => onChange('')}>
              クリア
            </Button>
          ) : null}
          <DialogClose asChild>
            <Button type='button' variant='outline'>
              キャンセル
            </Button>
          </DialogClose>
          <Button type='button' disabled={blocked} onClick={() => onSubmit(value)}>
            {value.trim() === '' ? emptySubmitLabel : filledSubmitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
