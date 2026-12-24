import * as CheckboxPrimitive from '@radix-ui/react-checkbox'
import { cn } from '@web/lib/utils'
import { Check } from 'lucide-react'
import type * as React from 'react'

export function Checkbox({ className, ...props }: React.ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot='checkbox'
      className={cn(
        'peer inline-grid size-4 shrink-0 place-items-center rounded-[4px] border border-input bg-background outline-none transition-ink hover:border-foreground/35 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/25 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground disabled:cursor-not-allowed disabled:opacity-40',
        className
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator data-slot='checkbox-indicator' className='grid place-items-center text-current'>
        <Check className='size-3 stroke-[2.5]' />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}
