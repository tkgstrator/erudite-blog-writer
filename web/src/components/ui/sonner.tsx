import { useTheme } from '@web/lib/theme'
import type { CSSProperties } from 'react'
import { Toaster as Sonner, type ToasterProps } from 'sonner'

/** Maps Sonner's surface onto the design tokens so toasts follow the light / dark theme. */
const TOKENS: CSSProperties & Readonly<Record<`--${string}`, string>> = {
  '--normal-bg': 'var(--popover)',
  '--normal-text': 'var(--popover-foreground)',
  '--normal-border': 'var(--border)'
}

/** App-wide toast outlet (shadcn/ui `Sonner`): mount once at the root. */
export function Toaster({ position = 'bottom-right', closeButton = true, style, ...props }: ToasterProps) {
  const { theme } = useTheme()
  return (
    <Sonner
      theme={theme}
      className='toaster group'
      position={position}
      closeButton={closeButton}
      style={{ ...TOKENS, ...style }}
      {...props}
    />
  )
}
