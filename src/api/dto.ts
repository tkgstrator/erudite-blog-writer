import { z } from 'zod'
import {
  frontmatterHasChanges,
  type ParsedArticle,
  parseFrontmatter,
  serializeFrontmatter
} from '@/article/frontmatter'
import type { BlogConfig } from '@/config-core'
import { PayloadTooLargeError, readBodyWithLimit } from '@/security/hmac'
import { redactSecrets } from '@/security/redact'
import { type DraftLifecycleRecord, type JobRecord, MalformedDraftError, type QueueStats } from '@/types'

/** Sanitized HTTP projections. Built field-by-field (never spread) so new secret columns can't leak by default. */

/**
 * `JobRecord` WITHOUT the lease fence (`claimToken`, `leaseOwner`) and WITHOUT the raw operator `digestNote`
 * (listings only expose `hasDigestNote`).
 */
export type JobDto = Omit<JobRecord, 'claimToken' | 'leaseOwner' | 'digestNote'> & {
  readonly hasDigestNote: boolean
}

export interface DraftLifecycleDto extends DraftLifecycleRecord {
  /** Blog draft PR URL (`null` until the PR exists). */
  readonly prUrl: string | null
}

export type QueueStatsDto = QueueStats

export function toJobDto(job: JobRecord): JobDto {
  return {
    id: job.id,
    sourceRepoId: job.sourceRepoId,
    sourceRepoFullName: job.sourceRepoFullName,
    prNumber: job.prNumber,
    mergeCommitSha: job.mergeCommitSha,
    deliveryId: job.deliveryId,
    prTitle: redactSecrets(job.prTitle),
    prUrl: job.prUrl,
    baseBranch: job.baseBranch,
    mergedAtMs: job.mergedAtMs,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    reconcileOnly: job.reconcileOnly,
    nextRunAtMs: job.nextRunAtMs,
    leaseUntilMs: job.leaseUntilMs,
    lifecycleId: job.lifecycleId,
    resultPrNumber: job.resultPrNumber,
    resultCommitOid: job.resultCommitOid,
    lastErrorCode: job.lastErrorCode,
    lastErrorMessage: job.lastErrorMessage,
    createdAtMs: job.createdAtMs,
    updatedAtMs: job.updatedAtMs,
    completedAtMs: job.completedAtMs,
    jobKind: job.jobKind,
    commitShas: [...job.commitShas],
    externalWriteStarted: job.externalWriteStarted,
    hasDigestNote: job.digestNote !== null
  }
}

export function toDraftLifecycleDto(
  lifecycle: DraftLifecycleRecord,
  blog?: Pick<BlogConfig, 'owner' | 'repo'>
): DraftLifecycleDto {
  const prUrl =
    blog === undefined || lifecycle.prNumber === null
      ? null
      : `https://github.com/${blog.owner}/${blog.repo}/pull/${lifecycle.prNumber}`
  return {
    id: lifecycle.id,
    sourceRepoId: lifecycle.sourceRepoId,
    sourceRepoFullName: lifecycle.sourceRepoFullName,
    lifecycleState: lifecycle.lifecycleState,
    baseOid: lifecycle.baseOid,
    branchName: lifecycle.branchName,
    filePath: lifecycle.filePath,
    prNumber: lifecycle.prNumber,
    statusCommentId: lifecycle.statusCommentId,
    lastCommitOid: lifecycle.lastCommitOid,
    mergedPrs: lifecycle.mergedPrs.map((ref) => ({ number: ref.number, sha: ref.sha, title: ref.title })),
    createdAtMs: lifecycle.createdAtMs,
    updatedAtMs: lifecycle.updatedAtMs,
    prUrl
  }
}

export function toQueueStatsDto(stats: QueueStats): QueueStatsDto {
  return { jobs: { ...stats.jobs }, lifecycles: { ...stats.lifecycles } }
}

// ─── Article views ──────────────────────────────────────────────────────────

export type DraftState = 'absent' | 'true' | 'false'

/** Keys edited by the structured frontmatter form; everything else is an "extra" field preserved verbatim. */
export const KNOWN_FRONTMATTER_KEYS: readonly string[] = ['title', 'date', 'description', 'tags', 'authors']

export interface ArticleView {
  readonly rawMarkdown: string | null
  /** Known fields (`title`, `date`, `description`, `tags`, `authors`, and `draft` when present). */
  readonly frontmatter: Readonly<Record<string, unknown>> | null
  /** Unknown/user fields (`order`, `image`, ...), excluding `draft`. */
  readonly extraFields: Readonly<Record<string, unknown>> | null
  readonly draftState: DraftState | null
  readonly body: string | null
  readonly parseError: string | null
}

export const toDraftState = (draft: unknown): DraftState =>
  draft === true ? 'true' : draft === false ? 'false' : 'absent'

export const splitFrontmatterFields = (
  data: Readonly<Record<string, unknown>>
): { readonly known: Record<string, unknown>; readonly extra: Record<string, unknown> } => {
  const entries = Object.entries(data)
  return {
    known: Object.fromEntries(entries.filter(([key]) => KNOWN_FRONTMATTER_KEYS.includes(key) || key === 'draft')),
    extra: Object.fromEntries(entries.filter(([key]) => !KNOWN_FRONTMATTER_KEYS.includes(key) && key !== 'draft'))
  }
}

export const EMPTY_ARTICLE_VIEW: ArticleView = {
  rawMarkdown: null,
  frontmatter: null,
  extraFields: null,
  draftState: null,
  body: null,
  parseError: null
}

/** Parses a Markdown article for the editor; malformed frontmatter yields `parseError` (raw text still returned). */
export function toArticleView(rawMarkdown: string): ArticleView {
  try {
    const parsed = parseFrontmatter(rawMarkdown)
    const { known, extra } = splitFrontmatterFields(parsed.data)
    return {
      rawMarkdown,
      frontmatter: known,
      extraFields: extra,
      draftState: toDraftState(parsed.data.draft),
      body: parsed.body,
      parseError: null
    }
  } catch (error) {
    if (!(error instanceof MalformedDraftError)) throw error
    return { ...EMPTY_ARTICLE_VIEW, rawMarkdown, parseError: error.message }
  }
}

// ─── Draft edit requests ────────────────────────────────────────────────────

// Emptiness/format are validated later by `validateEditedArticle` (422), not here (400), so strings stay permissive.
const FrontmatterInputSchema = z.looseObject({
  title: z.string().describe('Article title (validated downstream)'),
  date: z.string().describe('YYYY-MM-DD (validated downstream)'),
  description: z.string().describe('Article summary (validated downstream)'),
  tags: z.array(z.string().describe('Tag (validated downstream)')).default([]),
  authors: z.array(z.string().describe('Author (validated downstream)')).default([]),
  /** `true`/`false` set the flag, `null` removes it, absent keeps the existing value. */
  draft: z.boolean().describe('Draft flag; null removes it, absent keeps it').nullable().optional()
})

/** `rawMarkdown` mode XOR structured `{ frontmatter, body }` mode. Target branch/path NEVER come from the body. */
export const EditRequestSchema = z
  .object({
    expectedHeadOid: z.string().regex(/^[0-9a-f]{40}$/),
    rawMarkdown: z.string().describe('Full Markdown file; validated downstream').optional(),
    frontmatter: FrontmatterInputSchema.optional(),
    extraFields: z.record(z.string().describe('Frontmatter key'), z.unknown()).optional(),
    draftState: z.enum(['absent', 'true', 'false']).optional(),
    body: z.string().describe('Markdown body; may be empty').optional()
  })
  .refine((r) => (r.rawMarkdown === undefined) === (r.frontmatter !== undefined && r.body !== undefined), {
    message: 'Provide either rawMarkdown, or both frontmatter and body'
  })
  .refine((r) => r.rawMarkdown === undefined || (r.frontmatter === undefined && r.body === undefined), {
    message: 'rawMarkdown cannot be combined with frontmatter/body'
  })

export type EditRequest = z.infer<typeof EditRequestSchema>
export type ExistingArticle = { readonly text: string; readonly parsed: ParsedArticle | null } | null

const resolveDraft = (request: EditRequest, existingDraft: unknown): boolean | undefined => {
  if (request.draftState !== undefined)
    return request.draftState === 'absent' ? undefined : request.draftState === 'true'
  const inline = request.frontmatter?.draft
  if (typeof inline === 'boolean') return inline
  if (inline === null) return undefined
  return typeof existingDraft === 'boolean' ? existingDraft : undefined
}

const withoutReserved = (fields: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  splitFrontmatterFields(fields).extra

/** Structured edit: lossless when frontmatter is unchanged (raw YAML block kept verbatim, comments included). */
export const buildStructuredMarkdown = (request: EditRequest, existing: ExistingArticle): string => {
  const inputResult = FrontmatterInputSchema.safeParse(request.frontmatter)
  if (!inputResult.success) throw inputResult.error
  const input = inputResult.data
  const body = String(request.body)
  const parsed = existing === null ? null : existing.parsed
  const { known, extra: inlineExtra } = splitFrontmatterFields(input)
  const baseExtras = request.extraFields === undefined ? (parsed === null ? {} : parsed.data) : request.extraFields
  const extras = { ...withoutReserved(baseExtras), ...inlineExtra }
  const draft = resolveDraft(request, parsed === null ? undefined : parsed.data.draft)
  const meta = { ...known, title: input.title, date: input.date, description: input.description, draft }
  const next = { ...meta, tags: input.tags, authors: input.authors, ...extras }
  if (parsed !== null && !frontmatterHasChanges(parsed, next)) {
    const block = parsed.rawFrontmatterBlock
    return block.endsWith('\n') || body === '' ? `${block}${body}` : `${block}\n${body}`
  }
  const header = serializeFrontmatter({ ...meta, tags: input.tags, authors: input.authors }, extras, {
    preserveDraft: true
  })
  return `${header}${body}`
}

// ─── Bounded JSON request bodies ────────────────────────────────────────────

export type JsonBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly status: 400 | 413 | 415; readonly error: string }

const JSON_CONTENT_TYPE = /^application\/json\s*(?:;.*)?$/i

/** Streams at most `maxBytes` (rejecting early on `Content-Length`), then strict UTF-8 + `JSON.parse`. */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBodyResult> {
  const contentType = request.headers.get('content-type')
  if (!JSON_CONTENT_TYPE.test(contentType === null ? '' : contentType)) {
    return { ok: false, status: 415, error: 'unsupported_media_type' }
  }
  const raw = await readBodyWithLimit(request, maxBytes).catch((error: unknown) => {
    if (error instanceof PayloadTooLargeError) return null
    throw error
  })
  if (raw === null) return { ok: false, status: 413, error: 'payload_too_large' }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) }
  } catch {
    return { ok: false, status: 400, error: 'invalid_json' }
  }
}

/** Formats Zod issues as `path: message` (keys only; submitted values are never echoed). */
export const describeIssues = (
  issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]
): readonly string[] =>
  issues.map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`).slice(0, 20)

const POSITIVE_ID = /^[1-9]\d{0,14}$/

/** Strict positive integer path parameter (`null` when malformed). */
export const parsePositiveId = (value: string | undefined): number | null =>
  value !== undefined && POSITIVE_ID.test(value) ? Number(value) : null
