import type { AppendSectionOutput } from '@/article/assembler'
import { assertSafeBlogWriteTarget, buildCommitHeadline, spliceSectionIntoArticle } from '@/article/assembler'
import type { ParsedArticle } from '@/article/frontmatter'
import { extractH2Headings } from '@/article/markdown'
import { HeadMismatchError, LlmSchemaValidationError, NonRetryableError } from '@/errors'
import { findOpHashInBranch, transitionLifecycle } from '@/github/reconcile'
import { findMarkerInPullRequestCommits } from '@/github/reconcile-marker'
import { finalizeSection } from '@/llm/generator'
import {
  assertDraftSize,
  completeJob,
  type PipelineContext,
  polishOrKeep,
  readDraft,
  repoNameOf,
  syncStatusComment,
  withJobPr
} from '@/pipeline/context'
import { type FlowOutcome, nothingLanded } from '@/pipeline/create-draft'
import type { DraftLifecycleRecord } from '@/types'

/** Total `createCommitOnBranch` attempts per job attempt (1 initial + 2 head-mismatch retries). */
export const MAX_COMMIT_ATTEMPTS = 3
const TAIL_EXCERPT_CHARS = 1500

export interface UpdateTarget {
  readonly lifecycle: DraftLifecycleRecord
  readonly prNumber: number
  readonly headOid: string
  readonly filePath: string
}

const summarize = (article: ParsedArticle) => ({
  title: article.data.title,
  description: article.data.description,
  tags: article.data.tags,
  headings: extractH2Headings(article.body),
  tailExcerpt: article.body.slice(-TAIL_EXCERPT_CHARS)
})

/**
 * Editor auto-polish of the new section only (prior prose is never re-sent). The polished Markdown must keep the
 * exact H2 set, pass the Writer's own finalization and splice cleanly; otherwise the Writer section is kept.
 */
const polishSection = (p: PipelineContext, article: ParsedArticle, section: AppendSectionOutput) =>
  polishOrKeep(p, article.data.title, section.sectionMarkdown, section, (polished) => {
    if (JSON.stringify(extractH2Headings(polished)) !== JSON.stringify(extractH2Headings(section.sectionMarkdown))) {
      throw new LlmSchemaValidationError('Editor changed the H2 structure of the section')
    }
    const next = finalizeSection({ sectionHeading: section.sectionHeading, sectionMarkdown: polished })
    spliceSectionIntoArticle(article, next)
    return next
  })

/** This job's marker already landed: refresh progress bookkeeping and complete without any LLM call. */
async function finishAlreadyLanded(p: PipelineContext, target: UpdateTarget, commitOid: string): Promise<FlowOutcome> {
  const { lifecycle } = target
  const mergedPrs = withJobPr(p, lifecycle.mergedPrs)
  const known = mergedPrs.length === lifecycle.mergedPrs.length && lifecycle.statusCommentId !== null
  const comment = known ? null : await syncStatusComment(p, lifecycle, target.prNumber, target.filePath, mergedPrs)
  p.store.updateLifecycleProgress(p.job.id, p.claimToken, p.clock.nowMs(), lifecycle.id, {
    mergedPrs,
    ...(comment === null ? {} : { statusCommentId: comment.id })
  })
  completeJob(p, target.prNumber, commitOid)
  return 'done'
}

type CommitResult =
  | { readonly kind: 'committed'; readonly oid: string }
  | { readonly kind: 'landed'; readonly oid: string }
  | { readonly kind: 'ready_for_review' }

/** `FREEZE_WHEN_READY_FOR_REVIEW`: live check that the open PR was marked ready (never cached across commits). */
async function isReadyForReview(p: PipelineContext, prNumber: number): Promise<boolean> {
  if (!p.config.blog.freezeWhenReadyForReview) return false
  const pr = await p.client.getPullRequest(p.blog.owner, p.blog.repo, prNumber, 'blog')
  return pr.state === 'open' && !pr.draft
}

/**
 * HEAD-conditioned commit of the already-generated section. On `HeadMismatchError`: re-pin the head, re-check
 * the marker, re-read the (possibly human-edited) draft and re-splice the SAME section — never a new LLM call.
 */
async function commitSection(
  p: PipelineContext,
  target: UpdateTarget,
  section: AppendSectionOutput,
  initial: ParsedArticle
): Promise<CommitResult> {
  const { lifecycle, filePath } = target
  const headline = buildCommitHeadline('update', repoNameOf(p.job.sourceRepoFullName), p.job.prNumber, p.opHash12)
  const attempt = async (n: number, headOid: string, article: ParsedArticle): Promise<CommitResult> => {
    const content = spliceSectionIntoArticle(article, section)
    assertSafeBlogWriteTarget(lifecycle.branchName, p.blog.baseBranch, filePath)
    assertDraftSize(p, filePath, content)
    // Re-checked before EVERY attempt: a ready-for-review PR must not receive new sections.
    if (await isReadyForReview(p, target.prNumber)) return { kind: 'ready_for_review' }
    // `p.client` runs `beforeExternalWrite` (abort + DB lease fence) immediately before the mutation.
    try {
      const commit = await p.client.createCommitOnBranch({
        owner: p.blog.owner,
        repo: p.blog.repo,
        branch: lifecycle.branchName,
        blogBaseBranch: p.blog.baseBranch,
        expectedHeadOid: headOid,
        headline,
        filePath,
        contentUtf8: content
      })
      return { kind: 'committed', oid: commit.oid }
    } catch (error) {
      if (!(error instanceof HeadMismatchError) || n + 1 >= MAX_COMMIT_ATTEMPTS) throw error
      p.logger.warn('draft branch head moved; re-splicing', { attempt: n + 1, branch: lifecycle.branchName })
      const newHead = await p.client.getBranchHeadOid(p.blog.owner, p.blog.repo, lifecycle.branchName)
      if (newHead === null) {
        throw new NonRetryableError('BRANCH_DELETED_MID_FLIGHT', `Draft branch ${lifecycle.branchName} was deleted`)
      }
      const marker = await findOpHashInBranch(
        p.client,
        p.blog.owner,
        p.blog.repo,
        lifecycle.baseOid,
        newHead,
        p.opHash12
      )
      if (marker !== null) return { kind: 'landed', oid: marker }
      return attempt(n + 1, newHead, await readDraft(p, filePath, newHead))
    }
  }
  return attempt(0, target.headOid, initial)
}

/**
 * Post-commit race check: a human may have merged/closed the PR while we generated. If our commit did not make
 * it into the merged PR, close the lifecycle and reroute so the section lands in a fresh draft instead.
 * `ready`: still open but marked ready for review mid-commit (freeze mode) — our commit is in it; freeze after.
 */
async function verifyLanded(
  p: PipelineContext,
  target: UpdateTarget,
  commitOid: string
): Promise<FlowOutcome | 'open' | 'ready'> {
  const pr = await p.client.getPullRequest(p.blog.owner, p.blog.repo, target.prNumber, 'blog')
  if (pr.state === 'open') return p.config.blog.freezeWhenReadyForReview && !pr.draft ? 'ready' : 'open'
  const inPr = pr.merged
    ? await findMarkerInPullRequestCommits(p.client, p.blog.owner, p.blog.repo, pr.number, p.opHash12)
    : null
  transitionLifecycle(p, target.lifecycle, ['active'], pr.merged ? 'completed' : 'abandoned')
  if (inPr !== null) {
    completeJob(p, pr.number, commitOid)
    return 'done'
  }
  p.logger.warn('draft PR closed while the section was being committed; rerouting to a new draft', {
    prNumber: pr.number,
    merged: pr.merged,
    strandedCommit: commitOid
  })
  return 'reroute'
}

/** Section-only append to an existing Draft PR (frontmatter and prior prose preserved byte-for-byte). */
export async function runUpdateFlow(p: PipelineContext, target: UpdateTarget): Promise<FlowOutcome> {
  const { lifecycle } = target
  const landed = await findOpHashInBranch(
    p.client,
    p.blog.owner,
    p.blog.repo,
    lifecycle.baseOid,
    target.headOid,
    p.opHash12
  )
  if (landed !== null) return finishAlreadyLanded(p, target, landed)
  if (p.job.reconcileOnly) throw nothingLanded(`no commit marker [${p.opHash12}] on ${lifecycle.branchName}`)
  const article = await readDraft(p, target.filePath, target.headOid)
  const generated = await p.generator.generateAppendedSection(
    await p.prContext(),
    summarize(article),
    p.signal,
    p.focusNote
  )
  const section = await polishSection(p, article, generated)
  const result = await commitSection(p, target, section, article)
  if (result.kind === 'landed') return finishAlreadyLanded(p, target, result.oid)
  if (result.kind === 'ready_for_review') {
    transitionLifecycle(p, lifecycle, ['active'], 'frozen')
    p.logger.info('draft PR marked ready for review before commit; frozen, rerouting', { prNumber: target.prNumber })
    return 'reroute'
  }
  const state = await verifyLanded(p, target, result.oid)
  if (state !== 'open' && state !== 'ready') return state
  const mergedPrs = withJobPr(p, lifecycle.mergedPrs)
  const comment = await syncStatusComment(p, lifecycle, target.prNumber, target.filePath, mergedPrs)
  p.store.updateLifecycleProgress(p.job.id, p.claimToken, p.clock.nowMs(), lifecycle.id, {
    lastCommitOid: result.oid,
    mergedPrs,
    statusCommentId: comment.id
  })
  if (state === 'ready') {
    // Our section landed in the PR just before it was marked ready: keep it, but accept no further appends.
    transitionLifecycle(p, lifecycle, ['active'], 'frozen')
  }
  completeJob(p, target.prNumber, result.oid)
  return 'done'
}
