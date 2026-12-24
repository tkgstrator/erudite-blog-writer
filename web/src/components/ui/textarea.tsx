import { cn } from '@web/lib/utils'
import type * as React from 'react'

export function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot='textarea'
      className={cn(
        'flex min-h-16 w-full rounded-md border border-input bg-background px-3 py-2 text-sm leading-relaxed outline-none transition-ink placeholder:text-muted-foreground/80 hover:border-foreground/25 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/60 aria-invalid:border-destructive',
        className
      )}
      {...props}
    />
  )
}
