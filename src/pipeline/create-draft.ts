import {
  assembleInitialArticle,
  assertSafeBlogWriteTarget,
  buildCommitHeadline,
  buildInitialPrBody,
  buildInitialPrTitle,
  type InitialDraftOutput,
  InitialDraftOutputSchema
} from '@/article/assembler'
import { extractH2Headings } from '@/article/markdown'
import { LlmSchemaValidationError, NonRetryableError, RetryableError } from '@/errors'
import { PullRequestAlreadyExistsError } from '@/github/github-errors'
import { findOpHashInBranch, findPrForManagedBranch, transitionLifecycle } from '@/github/reconcile'
import { findMarkerInPullRequestCommits } from '@/github/reconcile-marker'
import { ensureLifecycleBranch } from '@/github/reconcile-reserve'
import {
  assertDraftSize,
  completeJob,
  type PipelineContext,
  polishOrKeep,
  readDraft,
  repoNameOf,
  syncStatusComment,
  toReconcileContext,
  toReservationContext,
  withJobPr
} from '@/pipeline/context'
import type { DraftLifecycleRecord, GitHubPullRequestSummary } from '@/types'

const SUMMARY_HEADING = 'まとめ'

/** `done`: job completed. `reroute`: lifecycle state changed; reconcile again from scratch. */
export type FlowOutcome = 'done' | 'reroute'

/** Error code of a reconcile-only pass that positively proved no commit of this job landed on GitHub. */
export const NOTHING_LANDED_CODE = 'RECONCILE_NOTHING_LANDED'

export const nothingLanded = (what: string): NonRetryableError =>
  new NonRetryableError(NOTHING_LANDED_CODE, `Reconcile-only pass: ${what}`)

interface CommittedDraft {
  readonly commitOid: string
  readonly articleTitle: string
}

/** Pins the branch head (creating the branch when allowed) for a `reserving` lifecycle. */
async function pinBranch(p: PipelineContext, lifecycle: DraftLifecycleRecord) {
  if (!p.job.reconcileOnly) {
    assertSafeBlogWriteTarget(lifecycle.branchName, p.blog.baseBranch, lifecycle.filePath)
    return ensureLifecycleBranch(toReservationContext(p), lifecycle)
  }
  const headOid = await p.client.getBranchHeadOid(p.blog.owner, p.blog.repo, lifecycle.branchName)
  if (headOid === null) {
    transitionLifecycle(p, lifecycle, ['reserving'], 'abandoned')
    throw nothingLanded(`branch ${lifecycle.branchName} was never created`)
  }
  return { lifecycle, headOid }
}

/** Splits `intro / ## heading / section / ## まとめ / summary` back into fields; throws when the shape changed. */
const splitPolishedDraft = (output: InitialDraftOutput, polished: string): InitialDraftOutput => {
  const headings = [output.sectionHeading, SUMMARY_HEADING]
  if (JSON.stringify(extractH2Headings(polished)) !== JSON.stringify(headings)) {
    throw new LlmSchemaValidationError('Editor changed the H2 structure of the initial draft')
  }
  const [intro = '', rest = ''] = polished.split(`\n## ${output.sectionHeading}\n`)
  const [section = '', summary = ''] = rest.split(`\n## ${SUMMARY_HEADING}\n`)
  const parsed = InitialDraftOutputSchema.safeParse({
    ...output,
    introMarkdown: intro.trim(),
    sectionMarkdown: section.trim(),
    summaryMarkdown: summary.trim()
  })
  if (!parsed.success) throw new LlmSchemaValidationError('Polished initial draft failed validation')
  return parsed.data
}

/** Editor auto-polish of the intro/section/summary as one document (the frontmatter is never sent). */
const polishInitialDraft = (
  p: PipelineContext,
  output: InitialDraftOutput,
  original: string,
  assemble: (polished: InitialDraftOutput) => string
): Promise<string> => {
  const body = [
    output.introMarkdown,
    `## ${output.sectionHeading}`,
    output.sectionMarkdown,
    `## ${SUMMARY_HEADING}`,
    output.summaryMarkdown
  ].join('\n\n')
  return polishOrKeep(p, output.title, body, original, (polished) => assemble(splitPolishedDraft(output, polished)))
}

/** Commits the initial article exactly once (skipping the LLM when this job's marker already landed). */
async function commitInitialDraft(
  p: PipelineContext,
  lifecycle: DraftLifecycleRecord,
  headOid: string
): Promise<CommittedDraft> {
  const marker =
    headOid.toLowerCase() === lifecycle.baseOid.toLowerCase()
      ? null
      : await findOpHashInBranch(p.client, p.blog.owner, p.blog.repo, lifecycle.baseOid, headOid, p.opHash12)
  if (marker !== null) {
    const existing = await readDraft(p, lifecycle.filePath, headOid)
    return { commitOid: marker, articleTitle: existing.data.title }
  }
  if (p.job.reconcileOnly) {
    transitionLifecycle(p, lifecycle, ['reserving'], 'abandoned')
    throw nothingLanded(`no commit marker [${p.opHash12}] on ${lifecycle.branchName}`)
  }
  if (headOid.toLowerCase() !== lifecycle.baseOid.toLowerCase()) {
    throw new NonRetryableError('AMBIGUOUS_BRANCH_HISTORY', `Branch ${lifecycle.branchName} has foreign commits`)
  }
  const output = await p.generator.generateInitialDraft(await p.prContext(), p.signal, p.focusNote)
  const date = p.clock.formatDate(p.job.mergedAtMs, p.config.blog.timeZone)
  const options = { dateIso: date.isoDate, defaultAuthors: p.config.blog.defaultAuthors }
  const content = await polishInitialDraft(p, output, assembleInitialArticle(output, options), (polished) =>
    assembleInitialArticle(polished, options)
  )
  assertSafeBlogWriteTarget(lifecycle.branchName, p.blog.baseBranch, lifecycle.filePath)
  assertDraftSize(p, lifecycle.filePath, content)
  // `p.client` runs `beforeExternalWrite` (abort + DB lease fence) immediately before the mutation.
  const commit = await p.client.createCommitOnBranch({
    owner: p.blog.owner,
    repo: p.blog.repo,
    branch: lifecycle.branchName,
    blogBaseBranch: p.blog.baseBranch,
    expectedHeadOid: headOid,
    headline: buildCommitHeadline('create', repoNameOf(p.job.sourceRepoFullName), p.job.prNumber, p.opHash12),
    filePath: lifecycle.filePath,
    contentUtf8: content
  })
  p.logger.info('initial draft committed', { branch: lifecycle.branchName, commitOid: commit.oid })
  return { commitOid: commit.oid, articleTitle: output.title }
}

/** Finds or opens the Draft PR for the lifecycle branch (idempotent on 422 "already exists"). */
async function ensureDraftPr(
  p: PipelineContext,
  lifecycle: DraftLifecycleRecord,
  articleTitle: string
): Promise<GitHubPullRequestSummary> {
  const existing = await findPrForManagedBranch(p.client, p.blog, lifecycle.branchName)
  if (existing !== null && existing.state === 'open') return existing
  try {
    return await p.client.createDraftPullRequest(p.blog.owner, p.blog.repo, {
      title: buildInitialPrTitle(p.job.sourceRepoFullName, articleTitle),
      head: lifecycle.branchName,
      base: p.blog.baseBranch,
      body: buildInitialPrBody({
        sourceRepoFullName: p.job.sourceRepoFullName,
        filePath: lifecycle.filePath,
        prUrl: p.job.prUrl,
        prNumber: p.job.prNumber,
        ...(p.commitCount === undefined ? {} : { commitCount: p.commitCount })
      })
    })
  } catch (error) {
    if (!(error instanceof PullRequestAlreadyExistsError)) throw error
    const raced = await findPrForManagedBranch(p.client, p.blog, lifecycle.branchName)
    if (raced === null || raced.state !== 'open') throw new RetryableError('DRAFT_PR_LOOKUP_FAILED', error.message)
    return raced
  }
}

/** Branch -> initial commit -> Draft PR -> status comment -> `active` -> job completed. */
export async function runCreateFlow(p: PipelineContext, reserved: DraftLifecycleRecord): Promise<FlowOutcome> {
  // Live source identity + policy gate BEFORE the branch is created (no-op re-check when already validated).
  if (!p.job.reconcileOnly) await p.assertSource()
  const { lifecycle, headOid } = await pinBranch(p, reserved)
  const committed = await commitInitialDraft(p, lifecycle, headOid)
  const pr = await ensureDraftPr(p, lifecycle, committed.articleTitle)
  const mergedPrs = withJobPr(p, lifecycle.mergedPrs)
  const comment = await syncStatusComment(p, lifecycle, pr.number, lifecycle.filePath, mergedPrs)
  p.store.activateLifecycle(
    p.job.id,
    p.claimToken,
    p.clock.nowMs(),
    lifecycle.id,
    pr.number,
    comment.id,
    committed.commitOid,
    mergedPrs
  )
  completeJob(p, pr.number, committed.commitOid)
  return 'done'
}

/**
 * Crash recovery of a `reserving` lifecycle: an open PR means the draft exists (activate, then reconcile again
 * to append/verify this job's section); a closed PR closes the lifecycle; otherwise resume the create flow.
 */
export async function runResumeFlow(p: PipelineContext, lifecycle: DraftLifecycleRecord): Promise<FlowOutcome> {
  if (p.job.lifecycleId !== lifecycle.id) {
    p.store.attachLifecycleToJob(p.job.id, p.claimToken, p.clock.nowMs(), lifecycle.id)
  }
  const pr = await findPrForManagedBranch(p.client, p.blog, lifecycle.branchName)
  if (pr === null) return runCreateFlow(p, lifecycle)
  if (pr.state === 'open') {
    p.store.activateLifecycle(
      p.job.id,
      p.claimToken,
      p.clock.nowMs(),
      lifecycle.id,
      pr.number,
      lifecycle.statusCommentId,
      pr.head.sha,
      lifecycle.mergedPrs
    )
    return 'reroute'
  }
  const merged = pr.mergedAt !== null
  const landed = merged
    ? await findMarkerInPullRequestCommits(p.client, p.blog.owner, p.blog.repo, pr.number, p.opHash12)
    : null
  transitionLifecycle(toReconcileContext(p), lifecycle, ['reserving'], merged ? 'completed' : 'abandoned')
  if (landed !== null) {
    completeJob(p, pr.number, landed)
    return 'done'
  }
  return 'reroute'
}
