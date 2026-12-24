import { TagChipInput } from '@web/components/tag-chip-input'
import { Input } from '@web/components/ui/input'
import { Label } from '@web/components/ui/label'
import { SegmentedControl, type SegmentedOption } from '@web/components/ui/segmented'
import { Textarea } from '@web/components/ui/textarea'
import type { EditorDoc } from '@web/lib/draft-model'
import type { DraftState } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { ChevronRight } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'

interface FrontmatterFormProps {
  readonly doc: EditorDoc
  readonly onChange: (patch: Partial<EditorDoc>) => void
  readonly disabled: boolean
}

const DRAFT_OPTIONS: readonly SegmentedOption<DraftState>[] = [
  { value: 'absent', label: '未指定' },
  { value: 'true', label: 'true' },
  { value: 'false', label: 'false' }
]

const DRAFT_HINT: Readonly<Record<DraftState, string>> = {
  absent: 'draft キーなし。マージ時にそのまま公開されます。',
  true: 'draft: true。マージ後も下書きのまま公開されません。',
  false: 'draft: false。明示的に公開します。'
}

function Field({
  label,
  hint,
  htmlFor,
  wide = false,
  children
}: {
  readonly label: string
  readonly hint?: string
  readonly htmlFor: string
  readonly wide?: boolean
  readonly children: ReactNode
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', wide && 'md:col-span-2')}>
      <Label htmlFor={htmlFor} className='flex items-baseline gap-2 text-xs font-normal'>
        <span className='font-mono font-medium text-foreground'>{label}</span>
        {hint !== undefined && <span className='text-muted-foreground'>{hint}</span>}
      </Label>
      {children}
    </div>
  )
}

/** Collapsible Frontmatter drawer (unknown keys such as `order` / `image` are preserved server-side). */
export function FrontmatterForm({ doc, onChange, disabled }: FrontmatterFormProps) {
  const [open, setOpen] = useState(false)
  const uid = useId()
  const panelId = `${uid}-panel`
  const summary = [doc.date, doc.tags.length > 0 ? `${doc.tags.length} タグ` : ''].filter((part) => part !== '')

  return (
    <section className='shrink-0 border-b bg-surface'>
      <button
        type='button'
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className='flex h-10 w-full min-w-0 items-center gap-3 px-5 text-left outline-none transition-ink hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40'
      >
        <ChevronRight
          aria-hidden='true'
          className={cn(
            'size-4 shrink-0 text-muted-foreground transition-transform duration-150 ease-ink',
            open && 'rotate-90'
          )}
        />
        <span className='text-sm font-medium'>Frontmatter</span>
        <span className='min-w-0 truncate text-xs text-muted-foreground'>
          {doc.title === '' ? 'タイトル未設定' : doc.title}
        </span>
        {summary.length > 0 && (
          <span className='ml-auto hidden shrink-0 text-xs text-muted-foreground tabular-nums sm:inline'>
            {summary.join(' · ')}
          </span>
        )}
      </button>
      {open && (
        <div
          id={panelId}
          className='grid max-h-[45dvh] gap-x-6 gap-y-4 overflow-y-auto border-t px-5 pt-4 pb-5 md:grid-cols-2'
        >
          <Field label='title' htmlFor={`${uid}-title`} wide>
            <Input
              id={`${uid}-title`}
              value={doc.title}
              disabled={disabled}
              onChange={(event) => onChange({ title: event.target.value })}
            />
          </Field>
          <Field label='date' hint='YYYY-MM-DD' htmlFor={`${uid}-date`}>
            <Input
              id={`${uid}-date`}
              value={doc.date}
              disabled={disabled}
              placeholder='2026-01-31'
              className='font-mono tabular-nums'
              onChange={(event) => onChange({ date: event.target.value })}
            />
          </Field>
          <Field label='authors' hint='Enter またはカンマで追加' htmlFor={`${uid}-authors`}>
            <TagChipInput
              id={`${uid}-authors`}
              values={doc.authors}
              disabled={disabled}
              placeholder='GitHub ユーザー名など'
              onChange={(authors) => onChange({ authors })}
            />
          </Field>
          <Field label='description' htmlFor={`${uid}-description`} wide>
            <Textarea
              id={`${uid}-description`}
              rows={2}
              value={doc.description}
              disabled={disabled}
              onChange={(event) => onChange({ description: event.target.value })}
            />
          </Field>
          <Field label='tags' hint='Enter またはカンマで追加' htmlFor={`${uid}-tags`}>
            <TagChipInput
              id={`${uid}-tags`}
              values={doc.tags}
              disabled={disabled}
              placeholder='タグを入力'
              onChange={(tags) => onChange({ tags })}
            />
          </Field>
          <div className='flex min-w-0 flex-col gap-1.5'>
            <span className='font-mono text-xs font-medium'>draft</span>
            <SegmentedControl
              legend='draft (公開状態)'
              options={DRAFT_OPTIONS}
              value={doc.draftState}
              disabled={disabled}
              onChange={(draftState) => onChange({ draftState })}
              className='h-9 self-start'
            />
            <p className='text-xs text-muted-foreground'>{DRAFT_HINT[doc.draftState]}</p>
          </div>
        </div>
      )}
    </section>
  )
}
