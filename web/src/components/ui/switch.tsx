import * as SwitchPrimitive from '@radix-ui/react-switch'
import { cn } from '@web/lib/utils'
import type * as React from 'react'

export function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot='switch'
      className={cn(
        'peer inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-transparent outline-none transition-ink focus-visible:ring-2 focus-visible:ring-ring/45 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=unchecked]:bg-input',
        className
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot='switch-thumb'
        className='pointer-events-none block size-4 rounded-full bg-background shadow-[0_1px_2px_oklch(0_0_0/0.18)] transition-transform duration-150 ease-ink data-[state=checked]:translate-x-[1.0625rem] data-[state=unchecked]:translate-x-0.5'
      />
    </SwitchPrimitive.Root>
  )
}
