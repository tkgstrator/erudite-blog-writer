import * as ToggleGroupPrimitive from '@radix-ui/react-toggle-group'
import { cn } from '@web/lib/utils'
import type * as React from 'react'

/** Connected toggle group: one hairline frame with hairline dividers between items. */
export function ToggleGroup({ className, ...props }: React.ComponentProps<typeof ToggleGroupPrimitive.Root>) {
  return (
    <ToggleGroupPrimitive.Root
      data-slot='toggle-group'
      className={cn(
        'inline-flex h-8 min-w-0 divide-x divide-border overflow-hidden rounded-md border border-input bg-background',
        className
      )}
      {...props}
    />
  )
}

/** Quiet ink fill on the pressed item; never a filled pill. */
export function ToggleGroupItem({ className, ...props }: React.ComponentProps<typeof ToggleGroupPrimitive.Item>) {
  return (
    <ToggleGroupPrimitive.Item
      data-slot='toggle-group-item'
      className={cn(
        'inline-flex min-w-0 items-center justify-center gap-1.5 whitespace-nowrap px-3 text-xs font-medium text-muted-foreground outline-none transition-ink hover:bg-muted/70 hover:text-foreground focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 disabled:cursor-not-allowed data-[state=on]:bg-muted data-[state=on]:text-foreground data-[state=on]:hover:bg-muted',
        className
      )}
      {...props}
    />
  )
}
