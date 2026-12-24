import { type ClassValue, clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'

/** shadcn/ui class merger: conditional classes first, then Tailwind conflict resolution. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}

const TIMESTAMP_FORMAT = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit'
})

/** Formats epoch milliseconds in the viewer's locale-independent `ja-JP` style (never constructs a `Date`). */
export function formatTimestamp(ms: number | null): string {
  return ms === null ? '—' : TIMESTAMP_FORMAT.format(ms)
}

const SHORT_TIMESTAMP_FORMAT = new Intl.DateTimeFormat('ja-JP', {
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit'
})

/** Compact `MM/DD HH:mm` stamp used by the hairline list rails. */
export function formatShortTimestamp(ms: number): string {
  return SHORT_TIMESTAMP_FORMAT.format(ms)
}

/** First 7 characters of a git object id (`—` when absent). */
export function shortOid(oid: string | null): string {
  return oid === null ? '—' : oid.slice(0, 7)
}
