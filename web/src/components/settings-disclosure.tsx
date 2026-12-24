import { Button } from '@web/components/ui/button'
import { StatusDot } from '@web/components/ui/status-dot'
import { cn } from '@web/lib/utils'
import { ChevronRight } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'

interface DisclosureProps {
  readonly label: string
  readonly hint?: string
  /** Quiet accent dot shown next to the label (e.g. `カスタマイズ中`). */
  readonly badge?: string
  /** `section` = page-level heading on a hairline; `inline` = quiet sub-disclosure inside a form. */
  readonly variant?: 'section' | 'inline'
  readonly children: ReactNode
}

/** Hairline disclosure: closed by default, a rotating chevron, content rendered only while open. */
export function Disclosure({ label, hint, badge, variant = 'inline', children }: DisclosureProps) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const section = variant === 'section'
  return (
    <div className='border-t border-border'>
      <Button
        type='button'
        variant='ghost'
        aria-expanded={open}
        aria-controls={panelId}
        className={cn(
          'h-auto w-full min-w-0 justify-start gap-2 rounded-none px-0 text-left hover:bg-transparent',
          section ? 'py-5 text-foreground' : 'py-3 text-[13px]'
        )}
        onClick={() => setOpen(!open)}
      >
        <ChevronRight
          aria-hidden='true'
          className={cn('size-4 shrink-0 transition-transform duration-150', open && 'rotate-90')}
        />
        <span className={section ? 'text-base font-semibold tracking-tight' : 'font-medium'}>{label}</span>
        {hint === undefined ? null : (
          <span className='min-w-0 truncate text-[13px] font-normal text-muted-foreground'>{hint}</span>
        )}
        {badge === undefined ? null : <StatusDot tone='accent' label={badge} className='font-normal' />}
      </Button>
      {open ? (
        <div id={panelId} className={section ? 'pb-8' : 'pb-4'}>
          {children}
        </div>
      ) : null}
    </div>
  )
}
