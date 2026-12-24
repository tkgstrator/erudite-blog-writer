import { createHash } from 'node:crypto'
import { z } from 'zod'
import { type ParsedArticle, parseFrontmatter, serializeFrontmatter } from '@/article/frontmatter'
import {
  escapeMarkdownInline,
  findClosingSummaryHeadingLine,
  hasUnterminatedFence,
  splitLines,
  validateMarkdownSafety
} from '@/article/markdown'
import { InvariantViolationError, LlmSchemaValidationError } from '@/errors'
import { redactSecrets } from '@/security/redact'

export const MANAGED_BRANCH_REGEX = /^blogwriter\/[a-z0-9-]+-\d{8}-[a-f0-9]{6}$/
export const CANONICAL_POST_PATH_REGEX = /^blog\/\d{4}\/\d{2}\/[a-z0-9][a-z0-9-]*\.md$/

const MAX_BRANCH_SLUG = 36
const MAX_SHORT_SLUG = 48
const MAX_HEADLINE_LENGTH = 128
const MAX_PR_TITLE_LENGTH = 120
const SUMMARY_HEADING_TEXT = 'まとめ'
const STATUS_MARKER = /<!-- blogwriter:status (\{[\s\S]*?\}) -->/

export const InitialDraftOutputSchema = z.object({
  title: z.string().trim().min(4).max(120),
  description: z.string().trim().min(10).max(240),
  tags: z.array(z.string().trim().min(2).max(32)).min(1).max(8),
  introMarkdown: z.string().trim().min(40),
  sectionHeading: z.string().trim().min(2).max(100),
  sectionMarkdown: z.string().trim().min(80),
  summaryMarkdown: z.string().trim().min(30)
})
export type InitialDraftOutput = z.infer<typeof InitialDraftOutputSchema>

export const AppendSectionOutputSchema = z.object({
  sectionHeading: z.string().trim().min(2).max(100),
  sectionMarkdown: z.string().trim().min(60)
})
export type AppendSectionOutput = z.infer<typeof AppendSectionOutputSchema>

const sha256Hex = (input: string): string => createHash('sha256').update(input).digest('hex')

/** Lowercases, maps non-`[a-z0-9]` to `-`, collapses/trims dashes, caps length (fallback `repo`). */
export function slugifyRepoName(name: string, maxLength: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '')
  return slug.length === 0 ? 'repo' : slug
}

/** `sha256("<repoId>:<pr>:<mergeSha lowercased>")[0..12]` — repository-qualified operation token. */
export function computeOpHash12(sourceRepoId: number, prNumber: number, mergeCommitSha: string): string {
  return sha256Hex(`${sourceRepoId}:${prNumber}:${mergeCommitSha.toLowerCase()}`).slice(0, 12)
}

/** `blogwriter/<repo-slug>-<YYYYMMDD>-<6hex>` */
export function buildBranchName(
  repoName: string,
  compactDate: string,
  sourceRepoId: number,
  prNumber: number,
  mergeCommitSha: string,
  salt = 0
): string {
  if (!/^\d{8}$/.test(compactDate)) {
    throw new InvariantViolationError(`compactDate must be YYYYMMDD, got "${compactDate}"`)
  }
  const hex6 = sha256Hex(`${sourceRepoId}:${prNumber}:${mergeCommitSha.toLowerCase()}:${salt}`).slice(0, 6)
  const branch = `blogwriter/${slugifyRepoName(repoName, MAX_BRANCH_SLUG)}-${compactDate}-${hex6}`
  if (!MANAGED_BRANCH_REGEX.test(branch)) {
    throw new InvariantViolationError(`Generated branch name is not canonical: ${branch}`)
  }
  return branch
}

/**
 * Candidate path probing order: attempt 0 -> `<slug>.md`, 1..98 -> `<slug>-2.md` .. `<slug>-99.md`,
 * >= 99 -> `<slug>-<fallbackHex>.md`.
 */
export function buildCandidatePostPath(
  repoName: string,
  year: string,
  month: string,
  attemptIndex: number,
  fallbackHex: string
): string {
  if (!/^\d{4}$/.test(year) || !/^\d{2}$/.test(month)) {
    throw new InvariantViolationError(`Invalid year/month: ${year}/${month}`)
  }
  if (!Number.isInteger(attemptIndex) || attemptIndex < 0) {
    throw new InvariantViolationError(`Invalid attempt index: ${attemptIndex}`)
  }
  if (!/^[a-f0-9]{6}$/.test(fallbackHex)) {
    throw new InvariantViolationError('fallbackHex must be 6 lowercase hex chars')
  }
  const slug = slugifyRepoName(repoName, MAX_SHORT_SLUG)
  const suffix = attemptIndex === 0 ? '' : attemptIndex < 99 ? `-${attemptIndex + 1}` : `-${fallbackHex}`
  const path = `blog/${year}/${month}/${slug}${suffix}.md`
  if (!CANONICAL_POST_PATH_REGEX.test(path)) {
    throw new InvariantViolationError(`Generated post path is not canonical: ${path}`)
  }
  return path
}

/** `docs(blog): create|update <short-slug> (#<pr>|(commits)) [<opHash12>]` (`0` = commit digest), ASCII <= 128. */
export function buildCommitHeadline(
  action: 'create' | 'update',
  repoName: string,
  prNumber: number,
  opHash12: string
): string {
  if (!Number.isInteger(prNumber) || prNumber < 0) throw new InvariantViolationError(`Invalid PR number: ${prNumber}`)
  if (!/^[0-9a-f]{12}$/.test(opHash12)) throw new InvariantViolationError('opHash12 must be 12 lowercase hex chars')
  const ref = prNumber === 0 ? '(commits)' : `(#${prNumber})`
  const headline = `docs(blog): ${action} ${slugifyRepoName(repoName, MAX_SHORT_SLUG)} ${ref} [${opHash12}]`
  if (headline.length > MAX_HEADLINE_LENGTH || !/^[\x20-\x7e]+$/.test(headline)) {
    throw new InvariantViolationError('Commit headline must be printable ASCII and at most 128 characters')
  }
  return headline
}

/** Hard runtime guard: only managed branches (never the base branch) and canonical post paths. */
export function assertSafeBlogWriteTarget(branchName: string, blogBaseBranch: string, filePath: string): void {
  if (branchName === blogBaseBranch || branchName.toLowerCase() === blogBaseBranch.toLowerCase()) {
    throw new InvariantViolationError(`Refusing to write to base branch "${blogBaseBranch}"`)
  }
  if (!MANAGED_BRANCH_REGEX.test(branchName)) {
    throw new InvariantViolationError(`Refusing to write to non-managed branch "${branchName}"`)
  }
  if (filePath.startsWith('/') || filePath.includes('..') || !CANONICAL_POST_PATH_REGEX.test(filePath)) {
    throw new InvariantViolationError(`Refusing to write to non-canonical path "${filePath}"`)
  }
}

const LEADING_FRONTMATTER = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/
const LEADING_H1_LINES = /^(?:#[ \t]+[^\n]*(?:\n|$)\s*)+/

/** Redacts, drops accidental leading frontmatter / H1 lines and trims. */
function cleanBlock(markdown: string): string {
  const redacted = redactSecrets(markdown).replace(/\r\n/g, '\n').trim()
  return redacted.replace(LEADING_FRONTMATTER, '').trim().replace(LEADING_H1_LINES, '').trim()
}

function cleanHeading(heading: string): string {
  const cleaned = redactSecrets(heading)
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/\s*#+$/, '')
    .trim()
  if (cleaned.length === 0) {
    throw new LlmSchemaValidationError('Section heading is empty after cleaning')
  }
  return cleaned
}

function cleanInline(text: string): string {
  return redactSecrets(text).replace(/\s+/g, ' ').trim()
}

function assertCleanBlock(markdown: string, label: string): void {
  if (markdown.length === 0) {
    throw new LlmSchemaValidationError(`${label} is empty after cleaning`)
  }
  if (hasUnterminatedFence(markdown)) {
    throw new LlmSchemaValidationError(`${label} contains an unterminated code fence`)
  }
}

export interface AssembleInitialOptions {
  /** `YYYY-MM-DD` */
  readonly dateIso: string
  readonly defaultAuthors: readonly string[]
}

/**
 * Builds the first draft:
 * `---\n<yaml>---\n\n<intro>\n\n## <heading>\n\n<section>\n\n## まとめ\n\n<summary>\n`.
 * `draft` is never emitted. The result is round-trip validated.
 */
export function assembleInitialArticle(output: InitialDraftOutput, opts: AssembleInitialOptions): string {
  const intro = cleanBlock(output.introMarkdown)
  const heading = cleanHeading(output.sectionHeading)
  const section = cleanBlock(output.sectionMarkdown)
  const summary = cleanBlock(output.summaryMarkdown)
  assertCleanBlock(intro, 'introMarkdown')
  assertCleanBlock(section, 'sectionMarkdown')
  assertCleanBlock(summary, 'summaryMarkdown')
  const frontmatter = serializeFrontmatter({
    title: cleanInline(output.title),
    date: opts.dateIso,
    description: cleanInline(output.description),
    tags: output.tags.map(cleanInline).filter((tag) => tag.length > 0),
    authors: opts.defaultAuthors
  })
  const document = `${frontmatter}\n${intro}\n\n## ${heading}\n\n${section}\n\n## ${SUMMARY_HEADING_TEXT}\n\n${summary}\n`
  parseFrontmatter(document, { requireNoDraft: true })
  validateMarkdownSafety(document)
  return document
}

const endsWithBlankLine = (text: string): boolean => /\n[ \t\r]*\n$/.test(text)

/** Byte offset of the start of line `index` within `lines.join('\n')`. */
const lineOffset = (lines: readonly string[], index: number): number =>
  lines.slice(0, index).reduce((sum, line) => sum + line.length + 1, 0)

function dropDuplicateHeading(section: string, heading: string): string {
  const [first = '', ...rest] = section.split('\n')
  return first.replace(/^##[ \t]+/, '').trim() === heading && first.startsWith('##') ? rest.join('\n').trim() : section
}

/**
 * Splices a new `## <heading>` section into an existing article without modifying the frontmatter
 * block or any existing prose: before the LAST closing `## まとめ`/`## Summary`/`## おわりに`
 * heading (outside fenced code), otherwise at EOF.
 */
export function spliceAppendedSection(existing: ParsedArticle, output: AppendSectionOutput): string {
  const heading = cleanHeading(output.sectionHeading)
  const section = dropDuplicateHeading(cleanBlock(output.sectionMarkdown), heading)
  assertCleanBlock(section, 'sectionMarkdown')
  const block = `## ${heading}\n\n${section}\n`
  validateMarkdownSafety(block)
  const lines = splitLines(existing.body)
  const summaryIndex = findClosingSummaryHeadingLine(lines)
  const lead = existing.rawFrontmatterBlock.endsWith('\n') ? '' : '\n'
  const body = existing.body
  const newBody =
    summaryIndex >= 0 ? spliceBefore(body, lineOffset(lines, summaryIndex), block) : appendAtEnd(body, block)
  const document = `${existing.rawFrontmatterBlock}${lead}${newBody}`
  parseFrontmatter(document)
  return document
}

function spliceBefore(body: string, offset: number, block: string): string {
  const prefix = body.slice(0, offset)
  const suffix = body.slice(offset)
  const separator = prefix.length === 0 || endsWithBlankLine(prefix) ? '' : '\n'
  return `${prefix}${separator}${block}\n${suffix}`
}

function appendAtEnd(body: string, block: string): string {
  if (body.length === 0) return `\n${block}`
  const separator = endsWithBlankLine(body) ? '' : body.endsWith('\n') ? '\n' : '\n\n'
  return `${body}${separator}${block}`
}

export const spliceSectionIntoArticle = spliceAppendedSection

/** `docs(blog): draft for <owner/repo> — <title>` capped at 120 characters. */
export function buildInitialPrTitle(sourceRepoFullName: string, articleTitle: string): string {
  const prefix = `docs(blog): draft for ${sourceRepoFullName.replace(/\s+/g, ' ').trim()} — `
  const title = redactSecrets(articleTitle).replace(/\s+/g, ' ').trim()
  const full = Array.from(`${prefix}${title}`)
  return full.length <= MAX_PR_TITLE_LENGTH ? full.join('') : `${full.slice(0, MAX_PR_TITLE_LENGTH - 1).join('')}…`
}

export interface InitialPrBodyInput {
  readonly sourceRepoFullName: string
  readonly filePath: string
  readonly prUrl: string
  readonly prNumber: number // `0` = commit digest job
  readonly commitCount?: number
}

/** Body written once on `POST /pulls`; progress lives in the bot-owned status comment. */
export function buildInitialPrBody(input: InitialPrBodyInput): string {
  const repo = escapeMarkdownInline(input.sourceRepoFullName)
  const count = input.commitCount === undefined ? '' : ` (${input.commitCount} commits)`
  const digest = input.prNumber === 0
  const trigger = digest ? `commits: <${input.prUrl}>${count}` : `PR: <${input.prUrl}> (#${input.prNumber})`
  return [
    `Automated blog draft generated by blogwriter from ${digest ? 'selected commits' : 'merged pull requests'} in ${repo}.`,
    '',
    `- Source repository: ${repo}`,
    `- Triggering ${trigger}`,
    `- Article file: \`${input.filePath}\``,
    '',
    '> **Warning:** merging this pull request publishes the article immediately to blog.tkgstrator.work and announces it on Bluesky. Review and edit the draft before merging.',
    '',
    'Progress is tracked in the bot-owned status comment below; this description is not updated after creation.',
    ''
  ].join('\n')
}

const MergedPrEntrySchema = z.object({
  number: z.number().int().nonnegative(),
  sha: z.string().regex(/^[0-9a-f]{7,40}$/i),
  title: z.string().describe('PR title at merge time').optional()
})

export const StatusCommentMetaSchema = z.object({
  v: z.literal(1),
  sourceRepoId: z.number().int().positive(),
  sourceRepoFullName: z.string().trim().min(3),
  branchName: z.string().regex(MANAGED_BRANCH_REGEX),
  filePath: z.string().regex(CANONICAL_POST_PATH_REGEX),
  mergedPrs: z.array(MergedPrEntrySchema).max(1000)
})
export type StatusCommentMeta = z.infer<typeof StatusCommentMetaSchema>

/** Human checklist plus a machine marker (`<!-- blogwriter:status {...} -->`) at the footer. */
export function renderStatusComment(meta: StatusCommentMeta): string {
  const checklist = meta.mergedPrs.map((pr) => {
    const title = pr.title === undefined ? '' : ` — ${escapeMarkdownInline(redactSecrets(pr.title))}`
    const ref = pr.number === 0 ? ' (commits)' : `#${pr.number}`
    const sha = pr.number === 0 ? '' : ` (${pr.sha.slice(0, 7)})`
    return `- [x] ${escapeMarkdownInline(meta.sourceRepoFullName)}${ref}${title}${sha}`
  })
  const marker = JSON.stringify({
    v: 1,
    sourceRepoId: meta.sourceRepoId,
    sourceRepoFullName: meta.sourceRepoFullName,
    branchName: meta.branchName,
    filePath: meta.filePath,
    mergedPrs: meta.mergedPrs.map((pr) => ({ number: pr.number, sha: pr.sha }))
  })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
  return [
    '### blogwriter progress',
    '',
    `Incorporated pull requests for \`${meta.filePath}\`:`,
    '',
    ...checklist,
    '',
    `<!-- blogwriter:status ${marker} -->`,
    ''
  ].join('\n')
}

/** Extracts and validates the machine marker; returns `null` when absent or invalid. */
export function parseStatusComment(body: string): StatusCommentMeta | null {
  const match = STATUS_MARKER.exec(body)
  if (match === null) return null
  const json = ((): unknown => {
    try {
      return JSON.parse(match[1])
    } catch {
      return null
    }
  })()
  const result = StatusCommentMetaSchema.safeParse(json)
  return result.success ? result.data : null
}
