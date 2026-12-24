import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  type ArticleView,
  buildStructuredMarkdown,
  describeIssues,
  EditRequestSchema,
  EMPTY_ARTICLE_VIEW,
  type ExistingArticle,
  parsePositiveId,
  readJsonBody,
  toArticleView,
  toDraftLifecycleDto
} from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import { loadAgentOverrides } from '@/api/settings'
import { assertSafeBlogWriteTarget, slugifyRepoName } from '@/article/assembler'
import { type ParsedArticle, parseFrontmatter, validateEditedArticle } from '@/article/frontmatter'
import type { GitHubClient } from '@/github/client'
import { polishDraftMarkdown } from '@/llm/editor-polish'
import { createLlmModel } from '@/llm/provider'
import { checkLiveSource } from '@/pipeline/source-check'
import { redactSecrets } from '@/security/redact'
import { resolveEditorAgentConfig } from '@/settings/agent-settings'
import {
  type DraftLifecycleRecord,
  type GitHubPrDetails,
  HeadMismatchError,
  isBlogwriterError,
  LIFECYCLE_STATES,
  type LifecycleState
} from '@/types'

const EDIT_BODY_SLACK_BYTES = 65_536
const EDITABLE_STATES: readonly LifecycleState[] = ['active', 'frozen']
/** Draft reads that cannot be shown as an article (oversized, not a regular file, invalid UTF-8). */
const UNREADABLE_CODES: readonly string[] = ['DRAFT_FILE_TOO_LARGE', 'DRAFT_NOT_A_FILE', 'DRAFT_NOT_UTF8']
const SECRET_MESSAGE = 'Secret-like token detected; remove credentials before saving.'
const MAX_POLISH_INSTRUCTION_CHARS = 1000

const PolishRequestSchema = z.strictObject({
  title: z.string().nonempty().max(300),
  body: z.string().nonempty(),
  instruction: z.string().max(MAX_POLISH_INSTRUCTION_CHARS).optional()
})

const blogOf = (deps: ApiDeps) => ({ owner: deps.config.blog.owner, repo: deps.config.blog.repo })

const isLivePrForBranch = (pr: GitHubPrDetails, branch: string): boolean =>
  pr.state === 'open' && pr.head.ref === branch && pr.head.repo !== null && pr.head.repo.id === pr.base.repo.id

const tryParse = (text: string): ParsedArticle | null => {
  try {
    return parseFrontmatter(text)
  } catch {
    return null
  }
}

/** Reads the draft file at an immutable OID; `undefined` = absent, string = unreadable reason. */
const readFileAt = async (deps: ApiDeps, client: GitHubClient, path: string, oid: string) => {
  const { owner, repo } = blogOf(deps)
  try {
    const file = await client.getFileContentAtOid(owner, repo, path, oid, deps.config.blog.maxDraftFileBytes)
    return file === null ? undefined : { text: file.content }
  } catch (error) {
    if (isBlogwriterError(error) && UNREADABLE_CODES.includes(error.code)) return error.message
    throw error
  }
}

const viewAt = async (deps: ApiDeps, client: GitHubClient, path: string, oid: string | null): Promise<ArticleView> => {
  if (oid === null) return { ...EMPTY_ARTICLE_VIEW, parseError: 'branch_not_found' }
  const file = await readFileAt(deps, client, path, oid)
  if (file === undefined) return { ...EMPTY_ARTICLE_VIEW, parseError: 'file_not_found' }
  return typeof file === 'string' ? { ...EMPTY_ARTICLE_VIEW, parseError: file } : toArticleView(file.text)
}

/**
 * Live branch HEAD + parsed article. When the branch was deleted (merge/close), falls back read-only to the PR's
 * recorded `head.sha` (includes human Web UI edits) and only then to the automated `lastCommitOid`.
 */
const liveSnapshot = async (
  deps: ApiDeps,
  client: GitHubClient,
  lifecycle: DraftLifecycleRecord,
  pr: GitHubPrDetails | null
) => {
  const { owner, repo } = blogOf(deps)
  const liveHead = await client.getBranchHeadOid(owner, repo, lifecycle.branchName)
  const prHead = pr !== null && pr.head.ref === lifecycle.branchName ? pr.head.sha : null
  const fallbackHead = prHead === null ? lifecycle.lastCommitOid : prHead
  const headOid = liveHead === null ? fallbackHead : liveHead
  return { headOid, branchExists: liveHead !== null, ...(await viewAt(deps, client, lifecycle.filePath, headOid)) }
}

const commitHeadline = (lifecycle: DraftLifecycleRecord): string => {
  const full = lifecycle.sourceRepoFullName
  return `docs(blog): edit draft via web ui (${slugifyRepoName(full.slice(full.indexOf('/') + 1), 48)})`
}

const missingClient = (c: Context) => c.json({ ok: false, error: 'github_client_unavailable' }, 503)

const listDrafts = (deps: ApiDeps) => (c: Context) => {
  const raw = c.req.query('state')
  const states = raw === undefined || raw.trim() === '' ? undefined : raw.split(',').map((s) => s.trim())
  if (states?.some((s) => !LIFECYCLE_STATES.some((known) => known === s))) {
    return c.json({ ok: false, error: 'invalid_state' }, 400)
  }
  const filter = states === undefined ? undefined : LIFECYCLE_STATES.filter((known) => states.includes(known))
  const drafts = deps.store.listAllLifecycles(filter).map((l) => toDraftLifecycleDto(l, blogOf(deps)))
  return c.json({ ok: true, drafts, blogRepo: `${deps.config.blog.owner}/${deps.config.blog.repo}` }, 200)
}

const getContent = (deps: ApiDeps) => async (c: Context) => {
  const id = parsePositiveId(c.req.param('id'))
  if (id === null) return c.json({ ok: false, error: 'invalid_id' }, 400)
  const client = deps.githubClient
  if (client === undefined) return missingClient(c)
  const lifecycle = deps.store.getLifecycleById(id)
  if (lifecycle === null) return c.json({ ok: false, error: 'draft_not_found' }, 404)
  const { owner, repo } = blogOf(deps)
  const pr = lifecycle.prNumber === null ? null : await client.getPullRequest(owner, repo, lifecycle.prNumber, 'blog')
  const snapshot = await liveSnapshot(deps, client, lifecycle, pr)
  const writable =
    EDITABLE_STATES.includes(lifecycle.lifecycleState) &&
    pr !== null &&
    isLivePrForBranch(pr, lifecycle.branchName) &&
    snapshot.branchExists
  const dto = toDraftLifecycleDto(lifecycle, blogOf(deps))
  return c.json({
    ok: true,
    draft: dto,
    lifecycle: dto,
    ...snapshot,
    writable,
    prUrl: pr === null ? null : pr.htmlUrl,
    prState: pr === null ? null : pr.state,
    merged: pr === null ? null : pr.merged,
    isDraft: pr === null ? null : pr.draft
  })
}

const saveContent = (deps: ApiDeps) => async (c: Context) => {
  const id = parsePositiveId(c.req.param('id'))
  if (id === null) return c.json({ ok: false, error: 'invalid_id' }, 400)
  const client = deps.githubClient
  if (client === undefined) return missingClient(c)
  const { config, store } = deps
  const lifecycle = store.getLifecycleById(id)
  if (lifecycle === null) return c.json({ ok: false, error: 'draft_not_found' }, 404)
  const body = await readJsonBody(c.req.raw, config.blog.maxDraftFileBytes + EDIT_BODY_SLACK_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status)
  const request = EditRequestSchema.safeParse(body.value)
  if (!request.success) {
    return c.json({ ok: false, error: 'invalid_request', issues: describeIssues(request.error.issues) }, 400)
  }
  const prNumber = lifecycle.prNumber
  if (!EDITABLE_STATES.includes(lifecycle.lifecycleState) || prNumber === null) {
    return c.json({ ok: false, error: 'lifecycle_not_editable', lifecycleState: lifecycle.lifecycleState }, 409)
  }
  assertSafeBlogWriteTarget(lifecycle.branchName, config.blog.baseBranch, lifecycle.filePath)
  const { owner, repo } = blogOf(deps)
  const pr = await client.getPullRequest(owner, repo, prNumber, 'blog')
  if (!isLivePrForBranch(pr, lifecycle.branchName)) {
    return c.json({ ok: false, error: 'pr_not_open', prState: pr.state, merged: pr.merged }, 409)
  }
  const { expectedHeadOid } = request.data
  const headMismatch = async () =>
    c.json({ ok: false, error: 'head_mismatch', latest: await liveSnapshot(deps, client, lifecycle, pr) }, 409)
  const file = await readFileAt(deps, client, lifecycle.filePath, expectedHeadOid)
  if (file === undefined) return headMismatch()
  const existing: ExistingArticle = typeof file === 'string' ? null : { text: file.text, parsed: tryParse(file.text) }
  const rawMarkdown = request.data.rawMarkdown
  const finalMarkdown = rawMarkdown === undefined ? buildStructuredMarkdown(request.data, existing) : rawMarkdown
  // Never silently rewrite human edits: the editor must remove the credential explicitly.
  if (redactSecrets(finalMarkdown) !== finalMarkdown) {
    return c.json({ ok: false, error: 'secret_detected', message: SECRET_MESSAGE }, 422)
  }
  const validation = validateEditedArticle(finalMarkdown, config.blog.maxDraftFileBytes)
  if (!validation.ok) return c.json({ ok: false, error: validation.error, message: validation.message }, 422)
  if (existing !== null && existing.text === finalMarkdown) {
    // No-op save: no commit, but the caller's base must still be the live HEAD.
    if ((await client.getBranchHeadOid(owner, repo, lifecycle.branchName)) !== expectedHeadOid) return headMismatch()
    const view = toArticleView(finalMarkdown)
    return c.json({ ok: true, unchanged: true, commitOid: expectedHeadOid, headOid: expectedHeadOid, ...view })
  }
  const created = await client
    .createCommitOnBranch({
      owner,
      repo,
      branch: lifecycle.branchName,
      blogBaseBranch: config.blog.baseBranch,
      expectedHeadOid,
      headline: commitHeadline(lifecycle),
      filePath: lifecycle.filePath,
      contentUtf8: finalMarkdown
    })
    .catch((error: unknown) => {
      if (error instanceof HeadMismatchError) return null
      throw error
    })
  if (created === null) return headMismatch()
  deps.logger.info('draft edited via admin api', { lifecycleId: lifecycle.id, commitOid: created.oid })
  const after = await client.getPullRequest(owner, repo, prNumber, 'blog')
  if (!isLivePrForBranch(after, lifecycle.branchName)) {
    const message = 'The commit landed, but the draft PR is no longer open; it will not be published.'
    return c.json(
      {
        ok: false,
        error: 'pr_closed_after_commit',
        commitOid: created.oid,
        prState: after.state,
        merged: after.merged,
        message
      },
      409
    )
  }
  const view = toArticleView(finalMarkdown)
  return c.json({ ok: true, commitOid: created.oid, headOid: created.oid, ...view })
}

/**
 * `POST /api/drafts/:id/polish`: on-demand Editor pass over the editor's CURRENT text. Returns the suggestion only;
 * nothing is committed (the operator reviews it and saves through `PUT /api/drafts/:id/content`).
 *
 * The draft's source must still be allowed (`403` with the policy reason otherwise). The schema ties a lifecycle and
 * all of its `mergedPrs` to ONE `source_repo_id`, so checking that repository covers every source of the draft.
 */
const polishContent = (deps: ApiDeps) => async (c: Context) => {
  const id = parsePositiveId(c.req.param('id'))
  if (id === null) return c.json({ ok: false, error: 'invalid_id' }, 400)
  const body = await readJsonBody(c.req.raw, deps.config.blog.maxDraftFileBytes + EDIT_BODY_SLACK_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status)
  const request = PolishRequestSchema.safeParse(body.value)
  if (!request.success) {
    return c.json({ ok: false, error: 'invalid_request', issues: describeIssues(request.error.issues) }, 400)
  }
  const { title, body: markdown } = request.data
  const trimmed = request.data.instruction === undefined ? '' : request.data.instruction.trim()
  const instruction = trimmed === '' ? undefined : trimmed
  if (instruction !== undefined && redactSecrets(instruction) !== instruction) {
    return c.json({ ok: false, error: 'secret_detected', message: SECRET_MESSAGE }, 422)
  }
  const lifecycle = deps.store.getLifecycleById(id)
  if (lifecycle === null) return c.json({ ok: false, error: 'draft_not_found' }, 404)
  const editor = resolveEditorAgentConfig(deps.config, loadAgentOverrides(deps.store, deps.logger).overrides)
  if (editor === null) {
    const message = 'The Editor agent has no usable provider/model (check its API key or base URL in Settings).'
    return c.json({ ok: false, error: 'editor_not_configured', message }, 422)
  }
  const client = deps.githubClient
  if (client === undefined) return missingClient(c)
  // Immediately before the Editor request; GitHub / policy store outages escape to the shared error handler.
  const verdict = await checkLiveSource(
    { config: deps.config, store: deps.store, client, getBlogRepoId: deps.getBlogRepoId, logger: deps.logger },
    { repoId: lifecycle.sourceRepoId, fullName: lifecycle.sourceRepoFullName }
  )
  if (!verdict.ok) return c.json({ ok: false, error: verdict.reason, message: verdict.message }, 403)
  const polish = deps.polishDraft === undefined ? polishDraftMarkdown : deps.polishDraft
  const input = { title, body: markdown, instruction, stylePrompt: editor.instructions, signal: c.req.raw.signal }
  const result = await polish(createLlmModel(editor.llm), editor.llm, input).catch((error: unknown) => {
    if (!isBlogwriterError(error)) throw error
    deps.logger.warn('draft polish failed', { lifecycleId: id, error })
    return error
  })
  if (isBlogwriterError(result)) {
    const status = result.retryable ? 502 : 422
    return c.json({ ok: false, error: 'polish_failed', code: result.code }, status)
  }
  const llm = editor.llm
  return c.json({
    ok: true,
    body: result.body,
    summary: result.summary,
    provider: llm.provider,
    model: llm.model,
    effort: llm.effort === undefined ? null : llm.effort
  })
}

export function registerDraftRoutes(app: Hono, deps: ApiDeps): void {
  app.get('/api/drafts', listDrafts(deps))
  app.get('/api/drafts/:id/content', getContent(deps))
  app.put('/api/drafts/:id/content', saveContent(deps))
  app.post('/api/drafts/:id/polish', polishContent(deps))
}
