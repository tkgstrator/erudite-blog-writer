import { parseDocument, stringify } from 'yaml'
import { z } from 'zod'
import { hasUnterminatedFence, validateMarkdownSafety } from '@/article/markdown'
import { MalformedDraftError, UnsafeMarkdownError } from '@/errors'

export const MAX_FRONTMATTER_BYTES = 16_384

const OPEN_DELIMITER = /^---\r?\n/
const CLOSE_DELIMITER = /^---[ \t]*\r?$/
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

const isLeapYear = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0

const daysInMonth = (year: number, month: number): number =>
  month === 2 ? (isLeapYear(year) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31

const isRealCalendarDate = (value: string): boolean => {
  const match = DATE_PATTERN.exec(value)
  if (match === null) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
}

const nonEmptyText = z.string().trim().nonempty()

/** Mirrors the `erudite-blog` content schema. Unknown keys (e.g. `image`) pass through untouched. */
export const EruditeFrontmatterSchema = z
  .object({
    title: nonEmptyText,
    date: z.string().regex(DATE_PATTERN).refine(isRealCalendarDate, { message: 'date must be a real calendar date' }),
    description: nonEmptyText,
    tags: z.array(nonEmptyText).default([]),
    authors: z.array(nonEmptyText).default([]),
    /** Tri-state on the wire: absent, `true`, or `false` (absent is preserved, never defaulted). */
    draft: z.boolean().describe('Draft flag; absent means the key is omitted').optional(),
    order: z.number().optional()
  })
  .passthrough()

export type EruditeFrontmatter = z.infer<typeof EruditeFrontmatterSchema>

export interface ParsedArticle {
  readonly data: EruditeFrontmatter
  /** Exact bytes from the opening `---` through the closing `---` line (inclusive of its newline, if any). */
  readonly rawFrontmatterBlock: string
  readonly body: string
}

export interface ParseFrontmatterOptions {
  /** When true, a `draft` key (any value) is rejected. Used to assert freshly generated articles. */
  readonly requireNoDraft?: boolean
}

const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength

interface Split {
  readonly yamlText: string
  readonly rawFrontmatterBlock: string
  readonly body: string
}

const splitFrontmatter = (raw: string): Split => {
  const opening = OPEN_DELIMITER.exec(raw)
  if (opening === null) {
    throw new MalformedDraftError('Frontmatter must start with an exact "---" line at the start of the file')
  }
  const lines = raw.slice(opening[0].length).split('\n')
  const closeIndex = lines.findIndex((line) => CLOSE_DELIMITER.test(line))
  if (closeIndex < 0) {
    throw new MalformedDraftError('Frontmatter closing "---" delimiter not found')
  }
  const yamlText = lines.slice(0, closeIndex).join('\n')
  const blockEnd = opening[0].length + lines.slice(0, closeIndex + 1).join('\n').length
  const hasNewlineAfterClose = closeIndex < lines.length - 1
  const rawFrontmatterBlock = raw.slice(0, blockEnd + (hasNewlineAfterClose ? 1 : 0))
  if (byteLength(rawFrontmatterBlock) > MAX_FRONTMATTER_BYTES) {
    throw new MalformedDraftError(`Frontmatter exceeds ${MAX_FRONTMATTER_BYTES} bytes`)
  }
  return { yamlText, rawFrontmatterBlock, body: raw.slice(rawFrontmatterBlock.length) }
}

const parseYamlObject = (yamlText: string): Record<string, unknown> => {
  const doc = parseDocument(yamlText, {
    schema: 'core',
    customTags: [],
    uniqueKeys: true,
    strict: true
  })
  // Unresolvable tags (e.g. `!!js/function`) only surface as warnings; treat them as fatal.
  const [firstError] = [...doc.errors, ...doc.warnings]
  if (firstError !== undefined) {
    throw new MalformedDraftError(`Invalid frontmatter YAML: ${firstError.message}`, { cause: firstError })
  }
  const value = ((): unknown => {
    try {
      return doc.toJS({ maxAliasCount: 25 })
    } catch (error) {
      throw new MalformedDraftError('Frontmatter YAML exceeds the alias limit or cannot be resolved', { cause: error })
    }
  })()
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new MalformedDraftError('Frontmatter must be a YAML mapping')
  }
  return Object.fromEntries(Object.entries(value))
}

/**
 * Strict, bounded frontmatter parser (no `gray-matter`, no JS/TOML/coffee engines).
 * Throws {@link MalformedDraftError} for anything malformed so callers fail before invoking the LLM.
 */
export function parseFrontmatter(raw: string, opts: ParseFrontmatterOptions = {}): ParsedArticle {
  const { yamlText, rawFrontmatterBlock, body } = splitFrontmatter(raw)
  const object = parseYamlObject(yamlText)
  const result = EruditeFrontmatterSchema.safeParse(object)
  if (!result.success) {
    const detail = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    throw new MalformedDraftError(`Frontmatter failed schema validation: ${detail}`)
  }
  if (opts.requireNoDraft === true && 'draft' in object) {
    throw new MalformedDraftError('Frontmatter must not contain a "draft" key')
  }
  return { data: result.data, rawFrontmatterBlock, body }
}

export interface SerializableFrontmatter {
  readonly title: string
  /** `YYYY-MM-DD` */
  readonly date: string
  readonly description: string
  readonly tags: readonly string[]
  readonly authors: readonly string[]
  /** Extra user-added fields (`order`, `image`, ...). `draft` is dropped unless `preserveDraft` is set. */
  readonly [extra: string]: unknown
}

export interface SerializeFrontmatterOptions {
  /**
   * Default `false`: `draft` is always omitted (initial drafts publish on merge). When `true` (editor saves) the
   * tri-state is kept: boolean `draft` is emitted as-is, `undefined`/absent stays absent.
   */
  readonly preserveDraft?: boolean
}

const ORDERED_KEYS: readonly string[] = ['title', 'date', 'description', 'tags', 'authors']

/**
 * Deterministic serializer: fixed key order (`title`, `date`, `description`, `tags`, `authors`), then
 * any extra user fields (e.g. `order`, `image`) in insertion order, then `extraFields` (which win on conflict).
 * `draft` is omitted unless `options.preserveDraft` is true and its value is a boolean.
 * Returns `---\n<yaml>---\n`.
 */
export function serializeFrontmatter(
  meta: SerializableFrontmatter,
  extraFields: Readonly<Record<string, unknown>> = {},
  options: SerializeFrontmatterOptions = {}
): string {
  const preserveDraft = options.preserveDraft === true
  const merged = Object.entries({ ...meta, ...extraFields })
  const entries = merged.filter(([key, value]) => {
    if (value === undefined) return false
    return key !== 'draft' || (preserveDraft && typeof value === 'boolean')
  })
  const ordered = Object.fromEntries([
    ...ORDERED_KEYS.flatMap((key) => entries.filter(([k]) => k === key)),
    ...entries.filter(([key]) => !ORDERED_KEYS.includes(key))
  ])
  const yamlText = stringify(ordered, { schema: 'core', aliasDuplicateObjects: false, lineWidth: 0 })
  return `---\n${yamlText}---\n`
}

const stableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const body = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
    return `{${body.join(',')}}`
  }
  const json: string | undefined = JSON.stringify(value)
  return json === undefined ? 'null' : json
}

/**
 * True when `next` differs from `existing.data` in any field (including the `draft` tri-state and unknown keys).
 * When it returns `false`, callers should keep `existing.rawFrontmatterBlock` verbatim so YAML comments and
 * formatting survive byte-for-byte.
 */
export function frontmatterHasChanges(
  existing: Pick<ParsedArticle, 'data'>,
  next: Readonly<Record<string, unknown>>
): boolean {
  return stableJson(existing.data) !== stableJson(next)
}

const collectStrings = (value: unknown): readonly string[] => {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(collectStrings)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(collectStrings)
  return []
}

export type EditedArticleErrorCode =
  'invalid_frontmatter' | 'unterminated_fence' | 'unsafe_markdown' | 'draft_too_large'

export type EditedArticleValidation =
  | { readonly ok: true; readonly parsed: ParsedArticle }
  | { readonly ok: false; readonly error: EditedArticleErrorCode; readonly message: string }

const fail = (error: EditedArticleErrorCode, message: string): EditedArticleValidation => ({
  ok: false,
  error,
  message
})

/**
 * Strict gate for human-edited articles: UTF-8 size cap, strict YAML + `EruditeFrontmatterSchema` + 16 KiB frontmatter
 * cap, no unterminated fence, and `validateMarkdownSafety` over all frontmatter strings AND the body.
 */
export function validateEditedArticle(rawMarkdown: string, maxBytes: number): EditedArticleValidation {
  if (byteLength(rawMarkdown) > maxBytes) return fail('draft_too_large', `Article exceeds ${maxBytes} bytes`)
  const parsed = ((): ParsedArticle | MalformedDraftError => {
    try {
      return parseFrontmatter(rawMarkdown)
    } catch (error) {
      if (error instanceof MalformedDraftError) return error
      throw error
    }
  })()
  if (parsed instanceof MalformedDraftError) return fail('invalid_frontmatter', parsed.message)
  if (hasUnterminatedFence(parsed.body)) return fail('unterminated_fence', 'Body contains an unterminated code fence')
  try {
    collectStrings(parsed.data).forEach((text) => {
      validateMarkdownSafety(text)
    })
    validateMarkdownSafety(parsed.body)
  } catch (error) {
    if (error instanceof UnsafeMarkdownError) return fail('unsafe_markdown', error.message)
    throw error
  }
  return { ok: true, parsed }
}
