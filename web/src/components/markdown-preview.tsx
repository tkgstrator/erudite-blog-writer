import { StatusDot, type StatusTone } from '@web/components/ui/status-dot'
import type { DraftState } from '@web/lib/types'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

interface MarkdownPreviewProps {
  readonly title: string
  readonly date: string
  readonly description: string
  readonly tags: readonly string[]
  readonly authors: readonly string[]
  readonly draftState: DraftState
  readonly body: string
}

const REMARK_PLUGINS = [remarkGfm]

const DRAFT_STATUS: Readonly<Record<DraftState, { readonly label: string; readonly tone: StatusTone }>> = {
  absent: { label: 'マージ時に公開', tone: 'neutral' },
  true: { label: '下書き', tone: 'warning' },
  false: { label: '公開', tone: 'success' }
}

/**
 * Safe preview: `react-markdown` + GFM only. There is intentionally NO `rehype-raw`, so raw HTML in a draft is
 * rendered as inert text and can never execute in the admin origin. Links always open in a new, isolated tab.
 */
export function MarkdownPreview({ title, date, description, tags, authors, draftState, body }: MarkdownPreviewProps) {
  const status = DRAFT_STATUS[draftState]
  const hasHeader = title !== '' || date !== '' || description !== '' || tags.length > 0 || authors.length > 0
  const meta = [
    { key: 'date', text: date, mono: true },
    { key: 'authors', text: authors.join(', '), mono: false },
    { key: 'tags', text: tags.join(', '), mono: false }
  ].filter((part) => part.text !== '')
  return (
    <article className='flex flex-col gap-10'>
      {hasHeader && (
        <header className='flex flex-col gap-4 border-b pb-8'>
          {title !== '' && (
            <h1 className='text-[1.75rem] font-bold leading-[1.4] tracking-[-0.015em] text-balance sm:text-[2rem]'>
              {title}
            </h1>
          )}
          {description !== '' && <p className='text-prose text-muted-foreground'>{description}</p>}
          <div className='flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground'>
            {meta.map((part, index) => (
              <span key={part.key} className='flex items-center gap-2'>
                {index > 0 && <span aria-hidden='true'>·</span>}
                <span className={part.mono ? 'font-mono tabular-nums' : undefined}>{part.text}</span>
              </span>
            ))}
            <StatusDot tone={status.tone} label={status.label} className='ml-auto' />
          </div>
        </header>
      )}
      <div className='blog-prose'>
        <ReactMarkdown
          remarkPlugins={REMARK_PLUGINS}
          components={{
            a: ({ href, children }) => (
              <a href={href} target='_blank' rel='noopener noreferrer nofollow'>
                {children}
              </a>
            )
          }}
        >
          {body}
        </ReactMarkdown>
      </div>
    </article>
  )
}
