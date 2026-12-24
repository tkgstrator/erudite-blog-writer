import { z } from 'zod'
import { CANONICAL_POST_PATH_REGEX, MANAGED_BRANCH_REGEX } from '@/article/assembler'
import { escapeMarkdownInline } from '@/article/markdown'
import { InvariantViolationError } from '@/errors'
import type { GitHubClient } from '@/github/client-types'
import { GitHubNotFoundError } from '@/github/github-errors'
import { redactSecrets } from '@/security/redact'
import type { GitHubIssueComment, MergedPrRef } from '@/types'

/** Only the most recent entries are rendered as a checklist (the comment must stay well below 64 KiB). */
export const MAX_CHECKLIST_ITEMS = 50
/** Upper bound of PR references kept in the machine-readable marker. */
export const MAX_META_MERGED_PRS = 500
const MAX_TITLE_CHARS = 120

const META_MARKER = /<!-- blogwriter:meta (\{[^\n]*?\}) -->/
const ANY_MANAGED_MARKER = /<!-- blogwriter:(?:meta|status)\b/g

/** Machine-readable state embedded in the single bot-owned status comment of a draft PR. */
export interface BotCommentMeta {
  readonly version: 1
  readonly sourceRepoId: number
  readonly sourceRepo: string
  readonly branchName: string
  readonly filePath: string
  readonly mergedPrs: readonly MergedPrRef[]
}

/** `number: 0` = a commit digest batch whose `sha` is the digest identity hash (not a commit). */
const MergedPrSchema = z.object({
  number: z.number().int().nonnegative(),
  sha: z.string().regex(/^[0-9a-f]{7,40}$/i),
  title: z.string().max(400).optional()
})

const MetaSchema = z.object({
  version: z.literal(1),
  sourceRepoId: z.number().int().positive(),
  sourceRepo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  branchName: z.string().regex(MANAGED_BRANCH_REGEX),
  filePath: z.string().regex(CANONICAL_POST_PATH_REGEX),
  mergedPrs: z.array(MergedPrSchema).max(MAX_META_MERGED_PRS)
})

const clipTitle = (title: string | undefined): string | undefined => {
  if (title === undefined) return undefined
  const clean = redactSecrets(title).replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  return chars.length <= MAX_TITLE_CHARS ? clean : `${chars.slice(0, MAX_TITLE_CHARS - 1).join('')}…`
}

/** Dedupes by `(number, sha)` keeping the first occurrence and bounds the list to the newest entries. */
export function mergePrRefs(existing: readonly MergedPrRef[], added: readonly MergedPrRef[]): readonly MergedPrRef[] {
  const seen = new Set<string>()
  const unique = [...existing, ...added].filter((pr) => {
    const key = `${pr.number}:${pr.sha.toLowerCase()}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return unique.slice(-MAX_META_MERGED_PRS)
}

const normalizeMeta = (meta: BotCommentMeta): BotCommentMeta => {
  const mergedPrs = mergePrRefs([], meta.mergedPrs).map((pr) => {
    const title = clipTitle(pr.title)
    return title === undefined ? { number: pr.number, sha: pr.sha } : { number: pr.number, sha: pr.sha, title }
  })
  const parsed = MetaSchema.safeParse({ ...meta, mergedPrs })
  if (!parsed.success) throw new InvariantViolationError(`Invalid bot comment metadata: ${parsed.error.message}`)
  return parsed.data
}

/** Renders the human checklist plus a single `<!-- blogwriter:meta {...} -->` marker. */
export function renderBotComment(meta: BotCommentMeta): string {
  const normalized = normalizeMeta(meta)
  const repo = escapeMarkdownInline(normalized.sourceRepo)
  const shown = normalized.mergedPrs.slice(-MAX_CHECKLIST_ITEMS)
  const hidden = normalized.mergedPrs.length - shown.length
  const checklist = shown.map((pr) => {
    const title = pr.title === undefined || pr.title === '' ? '' : ` — ${escapeMarkdownInline(pr.title)}`
    // Digest titles carry the real commit short SHAs; the digest hash itself is never shown as a commit.
    if (pr.number === 0) return `- [x] ${repo} (commits)${title}`
    return `- [x] ${repo}#${pr.number}${title} (\`${pr.sha.slice(0, 7)}\`)`
  })
  const hasDigest = normalized.mergedPrs.some((pr) => pr.number === 0)
  // `<` / `>` are escaped so untrusted titles can never terminate the HTML comment.
  const json = JSON.stringify(normalized).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
  return [
    '### blogwriter progress',
    '',
    `Incorporated ${hasDigest ? 'pull requests and commits' : 'pull requests'} for \`${normalized.filePath}\`:`,
    '',
    ...(hidden > 0 ? [`- … and ${hidden} earlier ${hasDigest ? 'entries' : 'pull requests'}`] : []),
    ...checklist,
    '',
    '_This comment is maintained by blogwriter. The pull request description is never modified._',
    '',
    `<!-- blogwriter:meta ${json} -->`,
    ''
  ].join('\n')
}

/** Number of managed (`blogwriter:meta` / legacy `blogwriter:status`) markers in a comment body. */
export const countManagedMarkers = (body: string): number => {
  const matches = body.match(ANY_MANAGED_MARKER)
  return matches === null ? 0 : matches.length
}

/** Parses the marker; returns `null` when it is absent, duplicated, malformed or fails validation. */
export function parseBotComment(body: string): BotCommentMeta | null {
  if (countManagedMarkers(body) !== 1) return null
  const match = META_MARKER.exec(body)
  if (match === null) return null
  const json = ((): unknown => {
    try {
      return JSON.parse(match[1])
    } catch {
      return null
    }
  })()
  const parsed = MetaSchema.safeParse(json)
  return parsed.success ? parsed.data : null
}

export const isCommentOwnedBy = (comment: GitHubIssueComment, botLogin: string): boolean =>
  comment.user !== null && comment.user.login.toLowerCase() === botLogin.toLowerCase()

export interface OwnedStatusComment {
  readonly comment: GitHubIssueComment
  readonly meta: BotCommentMeta
}

/**
 * The oldest comment authored by `botLogin` carrying a valid marker (optionally for `sourceRepoId`).
 * Comments from any other author are ignored, so a spoofed marker in a human comment never counts.
 */
export function findBotStatusComment(
  comments: readonly GitHubIssueComment[],
  botLogin: string,
  sourceRepoId?: number
): OwnedStatusComment | null {
  const owned = comments.flatMap((comment) => {
    if (!isCommentOwnedBy(comment, botLogin)) return []
    const meta = parseBotComment(comment.body)
    if (meta === null) return []
    if (sourceRepoId !== undefined && meta.sourceRepoId !== sourceRepoId) return []
    return [{ comment, meta }]
  })
  const [first] = owned
  return first === undefined ? null : first
}

/**
 * Creates the bot status comment once and PATCHes it thereafter. The human-editable PR body is never touched.
 * A stale `existingCommentId` (comment deleted by a human) falls back to lookup-then-create.
 */
export async function upsertBotStatusComment(
  client: GitHubClient,
  blogOwner: string,
  blogRepo: string,
  prNumber: number,
  botLogin: string,
  existingCommentId: number | null,
  meta: BotCommentMeta
): Promise<GitHubIssueComment> {
  const body = renderBotComment(meta)
  if (existingCommentId !== null) {
    try {
      return await client.updateIssueComment(blogOwner, blogRepo, existingCommentId, body)
    } catch (error) {
      if (!(error instanceof GitHubNotFoundError)) throw error
    }
  }
  const comments = await client.listIssueComments(blogOwner, blogRepo, prNumber)
  const found = findBotStatusComment(comments, botLogin, meta.sourceRepoId)
  if (found === null) return client.createIssueComment(blogOwner, blogRepo, prNumber, body)
  if (found.comment.body === body) return found.comment
  return client.updateIssueComment(blogOwner, blogRepo, found.comment.id, body)
}
