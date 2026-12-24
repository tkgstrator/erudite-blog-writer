import { cn } from '@web/lib/utils'
import type * as React from 'react'

export function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot='input'
      className={cn(
        'flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 text-sm outline-none transition-ink placeholder:text-muted-foreground/80 hover:border-foreground/25 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50 read-only:bg-muted/60 aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive/20',
        className
      )}
      {...props}
    />
  )
}
