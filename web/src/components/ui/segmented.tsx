import { ToggleGroup, ToggleGroupItem } from '@web/components/ui/toggle-group'
import { cn } from '@web/lib/utils'
import type { LucideIcon } from 'lucide-react'

export interface SegmentedOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly icon?: LucideIcon
}

interface SegmentedControlProps<T extends string> {
  /** Accessible group name. */
  readonly legend: string
  readonly options: readonly SegmentedOption<T>[]
  readonly value: T
  readonly onChange: (value: T) => void
  readonly disabled?: boolean
  /** Stretch segments to fill the container width. */
  readonly fill?: boolean
  readonly className?: string
}

/** Radix single toggle groups treat `''` as "nothing pressed", so an empty option value travels as a sentinel. */
const EMPTY_ITEM = '__empty__'
const toItem = (value: string): string => (value === '' ? EMPTY_ITEM : value)

/** Single-choice segmented control on top of shadcn `ToggleGroup` (deselecting the pressed segment is ignored). */
export function SegmentedControl<T extends string>({
  legend,
  options,
  value,
  onChange,
  disabled = false,
  fill = false,
  className
}: SegmentedControlProps<T>) {
  return (
    <ToggleGroup
      type='single'
      aria-label={legend}
      value={toItem(value)}
      disabled={disabled}
      className={cn(fill && 'flex w-full', disabled && 'opacity-55', className)}
      onValueChange={(next) => {
        if (next === '') return
        const picked = options.find((option) => toItem(option.value) === next)
        if (picked !== undefined) onChange(picked.value)
      }}
    >
      {options.map(({ value: option, label, icon: Icon }) => (
        <ToggleGroupItem key={option} value={toItem(option)} className={cn(fill && 'flex-1 px-2')}>
          {Icon !== undefined && <Icon aria-hidden='true' className='size-3.5 shrink-0' />}
          {label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
