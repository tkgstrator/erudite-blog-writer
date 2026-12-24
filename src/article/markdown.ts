import { UnsafeMarkdownError } from '@/errors'

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const SUMMARY_HEADING = /^##[ \t]+(?:まとめ|Summary|おわりに)[ \t]*$/i
const H2_HEADING = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/

const UNSAFE_TAG = /<\s*\/?\s*(?:script|iframe|object|embed|applet|form|meta|base)(?![a-z0-9])/i
const UNSAFE_SCHEME = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i
const EVENT_HANDLER_IN_TAG = /<[a-z][^>]*[\s"'/]on[a-z]+\s*=/i
const INLINE_CODE_SPAN = /(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strips control chars used to obfuscate schemes
const OBFUSCATION_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200d\u2060\ufeff]/g

const stripCr = (line: string): string => line.replace(/\r$/, '')

const closingFencePattern = (marker: string): RegExp =>
  new RegExp(`^ {0,3}${marker.charAt(0) === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`)

interface FenceScan {
  readonly mask: readonly boolean[]
  /** Opening marker of a fence that is still open at the end of the input, else `null`. */
  readonly openMarker: string | null
}

/** Single linear pass; trailing `\r` is ignored when classifying fence lines. */
const scanFences = (lines: readonly string[]): FenceScan => {
  const mask: boolean[] = []
  const state: { marker: string | null; closing: RegExp | null } = { marker: null, closing: null }
  for (const raw of lines) {
    const line = stripCr(raw)
    if (state.marker === null || state.closing === null) {
      const open = FENCE_OPEN.exec(line)
      const captured = open === null ? undefined : open[1]
      const marker = captured === undefined ? null : captured
      state.marker = marker
      state.closing = marker === null ? null : closingFencePattern(marker)
      mask.push(marker !== null)
    } else {
      mask.push(true)
      if (state.closing.test(line)) {
        state.marker = null
        state.closing = null
      }
    }
  }
  return { mask, openMarker: state.marker }
}

/**
 * For every line, true when it belongs to a fenced code block (fence marker lines included).
 * An unterminated fence runs to the end of the document (CommonMark semantics).
 */
export function computeFenceMask(lines: readonly string[]): readonly boolean[] {
  return scanFences(lines).mask
}

/** Splits into lines (LF; a trailing `\r` is left on the line and ignored by the matchers). */
export const splitLines = (text: string): readonly string[] => text.split('\n')

/** True when a fenced code block opened in `markdown` is never closed (it would swallow following content). */
export function hasUnterminatedFence(markdown: string): boolean {
  return scanFences(splitLines(markdown)).openMarker !== null
}

/** Returns the Markdown with fenced blocks removed and inline code spans blanked out. */
function stripCode(markdown: string): string {
  const lines = splitLines(markdown)
  const mask = computeFenceMask(lines)
  return lines
    .filter((_line, index) => !mask[index])
    .join('\n')
    .replace(INLINE_CODE_SPAN, ' ')
}

/**
 * Rejects active HTML / script vectors found OUTSIDE fenced code blocks and inline code spans.
 * Throws {@link UnsafeMarkdownError}; safe content (including code samples that merely mention
 * `<script>`) passes.
 */
export function validateMarkdownSafety(markdown: string): void {
  const prose = stripCode(markdown)
  // Drop escaped backslash pairs first, then backslash-escaped `<` (rendered literally by Markdown).
  const compact = prose.replace(OBFUSCATION_CHARS, '').replace(/\\\\/g, '').replace(/\\</g, '')
  if (UNSAFE_TAG.test(compact)) {
    throw new UnsafeMarkdownError('Markdown contains a forbidden raw HTML tag outside code')
  }
  if (UNSAFE_SCHEME.test(compact)) {
    throw new UnsafeMarkdownError('Markdown contains an executable URI scheme outside code')
  }
  if (EVENT_HANDLER_IN_TAG.test(compact)) {
    throw new UnsafeMarkdownError('Markdown contains an inline HTML event handler attribute outside code')
  }
}

/** Texts of all top-level `##` headings that are not inside fenced code blocks. */
export function extractH2Headings(body: string): readonly string[] {
  const lines = splitLines(body)
  const mask = computeFenceMask(lines)
  return lines.flatMap((line, index) => {
    if (mask[index]) return []
    const match = H2_HEADING.exec(line.replace(/\r$/, ''))
    return match === null ? [] : [match[1]]
  })
}

/**
 * Index of the LAST `## まとめ` / `## Summary` / `## おわりに` heading that is outside fenced code
 * blocks, or `-1`.
 */
export function findClosingSummaryHeadingLine(lines: readonly string[]): number {
  const mask = computeFenceMask(lines)
  return lines.reduce(
    (found, line, index) => (!mask[index] && SUMMARY_HEADING.test(line.replace(/\r$/, '')) ? index : found),
    -1
  )
}

/**
 * Escapes untrusted single-line text (e.g. a PR title) for inclusion in Markdown: collapses
 * whitespace/newlines and backslash-escapes characters that could open links, HTML, emphasis,
 * tables, headings, images or @-mentions.
 */
export function escapeMarkdownInline(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_[\]()<>#|~!&@]/g, (char) => `\\${char}`)
}
