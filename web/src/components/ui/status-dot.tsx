import { cn } from '@web/lib/utils'
import type * as React from 'react'

export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'hollow'

const DOT_TONE: Readonly<Record<StatusTone, string>> = {
  neutral: 'bg-muted-foreground/55',
  accent: 'bg-primary',
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  hollow: 'bg-transparent shadow-[inset_0_0_0_1.5px_var(--muted-foreground)]'
}

interface StatusDotProps extends React.ComponentProps<'span'> {
  readonly tone: StatusTone
  readonly label: string
}

/** Non-interactive state: a 6px semantic dot + plain 13px label (no pill, no border). */
export function StatusDot({ tone, label, className, ...props }: StatusDotProps) {
  return (
    <span
      data-slot='status-dot'
      className={cn('inline-flex items-center gap-1.5 whitespace-nowrap text-xs text-muted-foreground', className)}
      {...props}
    >
      <span aria-hidden='true' className={cn('size-1.5 shrink-0 rounded-full', DOT_TONE[tone])} />
      {label}
    </span>
  )
}
