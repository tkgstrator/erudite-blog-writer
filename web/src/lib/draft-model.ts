import type { ArticleView, DraftState, SaveDraftRequest } from '@web/lib/types'

/** Editable projection of one article. `raw` is only used in `raw` mode (malformed frontmatter). */
export interface EditorDoc {
  readonly title: string
  readonly date: string
  readonly description: string
  readonly tags: readonly string[]
  readonly authors: readonly string[]
  readonly draftState: DraftState
  readonly body: string
  readonly raw: string
}

/** `structured`: form + body. `raw`: whole-file text (frontmatter could not be parsed). */
export type EditorMode = 'structured' | 'raw'

export interface LoadedDoc {
  readonly mode: EditorMode
  readonly doc: EditorDoc
  /** Unknown frontmatter keys (`order`, `image`, ...) echoed back verbatim on save. */
  readonly extraFields: Readonly<Record<string, unknown>>
}

export const EMPTY_DOC: EditorDoc = {
  title: '',
  date: '',
  description: '',
  tags: [],
  authors: [],
  draftState: 'absent',
  body: '',
  raw: ''
}

const asText = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''

const asTextList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

/** `null` when the file cannot be read at all (nothing to edit). */
export function toLoadedDoc(view: ArticleView): LoadedDoc | null {
  if (view.rawMarkdown === null) return null
  const { frontmatter, body, draftState, extraFields } = view
  if (view.parseError !== null || frontmatter === null || body === null) {
    return { mode: 'raw', doc: { ...EMPTY_DOC, raw: view.rawMarkdown }, extraFields: {} }
  }
  return {
    mode: 'structured',
    extraFields: extraFields === null ? {} : extraFields,
    doc: {
      title: asText(frontmatter.title),
      date: asText(frontmatter.date),
      description: asText(frontmatter.description),
      tags: asTextList(frontmatter.tags),
      authors: asTextList(frontmatter.authors),
      draftState: draftState === null ? 'absent' : draftState,
      body,
      raw: view.rawMarkdown
    }
  }
}

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index])

export function docsEqual(mode: EditorMode, a: EditorDoc, b: EditorDoc): boolean {
  if (mode === 'raw') return a.raw === b.raw
  return (
    a.title === b.title &&
    a.date === b.date &&
    a.description === b.description &&
    a.draftState === b.draftState &&
    a.body === b.body &&
    sameList(a.tags, b.tags) &&
    sameList(a.authors, b.authors)
  )
}

export function buildSaveRequest(loaded: LoadedDoc, doc: EditorDoc, expectedHeadOid: string): SaveDraftRequest {
  if (loaded.mode === 'raw') return { expectedHeadOid, rawMarkdown: doc.raw }
  return {
    expectedHeadOid,
    frontmatter: {
      title: doc.title,
      date: doc.date,
      description: doc.description,
      tags: doc.tags,
      authors: doc.authors
    },
    body: doc.body,
    extraFields: loaded.extraFields,
    draftState: doc.draftState
  }
}

/** Plain-text export of unsaved edits (YAML-compatible: JSON scalars are valid YAML flow scalars). */
export function toClipboardText(mode: EditorMode, doc: EditorDoc): string {
  if (mode === 'raw') return doc.raw
  const lines = [
    '---',
    `title: ${JSON.stringify(doc.title)}`,
    `date: ${JSON.stringify(doc.date)}`,
    `description: ${JSON.stringify(doc.description)}`,
    `tags: ${JSON.stringify(doc.tags)}`,
    `authors: ${JSON.stringify(doc.authors)}`
  ]
  const draft = doc.draftState === 'absent' ? [] : [`draft: ${doc.draftState}`]
  return [...lines, ...draft, '---', '', doc.body].join('\n')
}
