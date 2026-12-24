import { cn } from '@web/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import type * as React from 'react'

/** Hairline notice: a 2px semantic left rule on a faint tint, never a heavy filled box. */
const alertVariants = cva(
  'relative grid w-full grid-cols-[0_1fr] items-start gap-y-1 rounded-none border-0 border-l-2 px-4 py-3 text-sm has-[>svg]:grid-cols-[1rem_1fr] has-[>svg]:gap-x-3 [&>svg]:size-4 [&>svg]:translate-y-[0.2rem] [&>svg]:text-current',
  {
    variants: {
      variant: {
        default: 'border-l-foreground/30 bg-surface text-foreground [&>svg]:text-muted-foreground',
        destructive: 'border-l-destructive bg-destructive/[0.06] text-foreground [&>svg]:text-destructive',
        success: 'border-l-success bg-success/[0.06] text-foreground [&>svg]:text-success',
        warning: 'border-l-warning bg-warning/[0.08] text-foreground [&>svg]:text-warning',
        info: 'border-l-info bg-info/[0.06] text-foreground [&>svg]:text-info'
      }
    },
    defaultVariants: { variant: 'default' }
  }
)

export function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return <div data-slot='alert' role='alert' className={cn(alertVariants({ variant }), className)} {...props} />
}

export function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot='alert-title' className={cn('col-start-2 min-h-4 font-semibold', className)} {...props} />
}

export function AlertDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot='alert-description'
      className={cn(
        'col-start-2 grid justify-items-start gap-1 whitespace-pre-line text-sm text-muted-foreground',
        className
      )}
      {...props}
    />
  )
}
