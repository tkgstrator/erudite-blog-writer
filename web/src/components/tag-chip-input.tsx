import { Input } from '@web/components/ui/input'
import { cn } from '@web/lib/utils'
import { X } from 'lucide-react'
import { type KeyboardEvent, useState } from 'react'

interface TagChipInputProps {
  readonly id: string
  readonly values: readonly string[]
  readonly onChange: (values: readonly string[]) => void
  readonly placeholder?: string
  readonly disabled?: boolean
}

const SEPARATORS = /[,、，\n]/

/** Chip editor: Enter / comma / blur commits, Backspace on an empty field removes the last chip. */
export function TagChipInput({ id, values, onChange, placeholder, disabled = false }: TagChipInputProps) {
  const [draft, setDraft] = useState('')

  const commit = (text: string) => {
    const tokens = text
      .split(SEPARATORS)
      .map((token) => token.trim())
      .filter((token) => token !== '' && !values.includes(token))
    if (tokens.length > 0) onChange([...values, ...new Set(tokens)])
    setDraft('')
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' || event.key === ',') {
      event.preventDefault()
      commit(draft)
    } else if (event.key === 'Backspace' && draft === '' && values.length > 0) {
      onChange(values.slice(0, -1))
    }
  }

  return (
    <div className='flex flex-col gap-2'>
      {values.length > 0 && (
        <ul className='flex flex-wrap gap-1.5'>
          {values.map((value) => (
            <li
              key={value}
              className={cn(
                'inline-flex h-7 items-center gap-0.5 rounded-md border border-input bg-background pr-0.5 pl-2.5 text-xs font-medium',
                disabled && 'opacity-55'
              )}
            >
              {value}
              <button
                type='button'
                disabled={disabled}
                aria-label={`${value} を削除`}
                onClick={() => onChange(values.filter((item) => item !== value))}
                className='grid size-6 place-items-center rounded-sm text-muted-foreground outline-none transition-ink hover:bg-destructive/10 hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none'
              >
                <X aria-hidden='true' className='size-3.5' />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Input
        id={id}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => commit(draft)}
      />
    </div>
  )
}
