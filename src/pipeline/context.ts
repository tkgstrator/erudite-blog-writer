import { parseFrontmatter } from '@/article/frontmatter'
import type { Clock } from '@/clock'
import type { AppConfig, LlmConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import { DraftFileTooLargeError, LeaseLostError, RetryableError } from '@/errors'
import { type BotCommentMeta, mergePrRefs, upsertBotStatusComment } from '@/github/bot-comment'
import type { GitHubClient, GitHubClientWithCommits } from '@/github/client-types'
import type { BlogRepoState, ReconcileContext } from '@/github/reconcile'
import type { ReservationContext } from '@/github/reconcile-reserve'
import type { polishDraftMarkdown } from '@/llm/editor-polish'
import type { ArticleGenerator } from '@/llm/generator'
import type { Logger } from '@/logger'
import type { DraftLifecycleRecord, GitHubIssueComment, JobRecord, MergedPrRef, PrPromptContext } from '@/types'

/**
 * Builds the per-job `ArticleGenerator` from the effective (settings-resolved) LLM config and style prompt. A factory
 * whose generator can send more than one provider request per call must run `beforeRequest` before each of them.
 */
export type GeneratorFactory = (
  llmConfig: LlmConfig,
  stylePrompt: string | undefined,
  beforeRequest: () => Promise<void>
) => ArticleGenerator

/** Editor polish implementation (`polishDraftMarkdown`; injectable for tests). */
export type PolishMarkdownFn = typeof polishDraftMarkdown

/** Narrows a client to one that also exposes the source-repository commit API (`createGitHubClient` does). */
export const hasCommitApi = (client: GitHubClient): client is GitHubClientWithCommits =>
  'listRepoCommits' in client &&
  typeof client.listRepoCommits === 'function' &&
  'getCommitDetail' in client &&
  typeof client.getCommitDetail === 'function' &&
  'listOwnerRepositories' in client &&
  typeof client.listOwnerRepositories === 'function'

/** Dependencies shared by every pipeline step (the generator is always resolved here). */
export interface PipelineDeps {
  readonly config: AppConfig
  readonly store: BlogwriterStore
  readonly client: GitHubClient
  readonly generator: ArticleGenerator
  readonly clock: Clock
  readonly logger: Logger
}

/**
 * `processJob` input. Generator precedence: `createGenerator` (per-job, resolved from SQLite `agent_settings`)
 * -> a fixed injected `generator` (tests / legacy callers, no settings read) -> the default AI SDK factory
 * (also resolved from `agent_settings`).
 */
export interface ProcessJobDeps extends Omit<PipelineDeps, 'generator'> {
  readonly generator?: ArticleGenerator
  readonly createGenerator?: GeneratorFactory
  /** Editor auto-polish implementation (defaults to `polishDraftMarkdown`; runs only when the Editor is enabled). */
  readonly polishMarkdown?: PolishMarkdownFn
}

/**
 * Everything one claimed job needs; built once per attempt by `processJob`. Its `client` is wrapped by
 * `withExternalWriteFence`, so every GitHub mutation runs `beforeExternalWrite` first.
 */
export interface PipelineContext extends PipelineDeps {
  readonly job: JobRecord
  readonly claimToken: string
  readonly signal: AbortSignal
  /** Worker hook flagging that an external write started (throws once the job is detached). Use `beforeExternalWrite`. */
  readonly markExternalWriteStarted: () => void
  readonly opHash12: string
  readonly blog: BlogRepoState
  readonly botLogin: string
  /** Lazily fetched, budgeted and redacted source PR / commit-digest context (only built when the LLM is needed). */
  readonly prContext: () => Promise<PrPromptContext>
  /** Live source repository identity + current policy gate (run before any branch creation and every LLM request). */
  readonly assertSource: () => Promise<void>
  /** Sanitized, untrusted operator focus note of a commit digest (`undefined` for PR jobs / no note). */
  readonly focusNote: string | undefined
  /** Number of commits of a `commit_digest` job (`undefined` for PR jobs). */
  readonly commitCount: number | undefined
  /**
   * Editor auto-polish: the polished Markdown, or `body` unchanged when disabled / rejected / failed. Rejects when the
   * source gate does.
   */
  readonly polish: (title: string, body: string) => Promise<string>
}

export const toReconcileContext = (p: PipelineContext): ReconcileContext => ({
  client: p.client,
  store: p.store,
  clock: p.clock,
  logger: p.logger,
  blog: p.blog,
  botLogin: p.botLogin,
  freezeWhenReadyForReview: p.config.blog.freezeWhenReadyForReview,
  maxDraftFileBytes: p.config.blog.maxDraftFileBytes,
  job: p.job,
  claimToken: p.claimToken,
  opHash12: p.opHash12
})

export const toReservationContext = (p: PipelineContext): ReservationContext => ({
  client: p.client,
  store: p.store,
  clock: p.clock,
  blog: { ...p.blog, timeZone: p.config.blog.timeZone },
  job: p.job,
  claimToken: p.claimToken
})

/** The GitHub mutations routed through the external-write fence. */
export type ExternalWriteAction =
  'createBranch' | 'createCommitOnBranch' | 'createDraftPullRequest' | 'createIssueComment' | 'updateIssueComment'

/**
 * The single external-write fence, called immediately before EVERY GitHub mutation (branch, commit, PR, comment):
 * throws when the job was aborted or the DB lease can no longer be extended (`LeaseLostError`), then flags the
 * attempt as having started an external write (graceful shutdown keeps the lease; exhaustion reconciles).
 * The DURABLE `external_write_started` marker is set only before `createCommitOnBranch`: the article commit is the
 * only mutation that can ambiguously publish a digest's commits (a bare branch / PR / comment never does).
 */
export function beforeExternalWrite(p: Pick<PipelineContext, ExternalWriteDeps>, action: ExternalWriteAction): void {
  if (p.signal.aborted) {
    throw p.signal.reason instanceof Error ? p.signal.reason : new LeaseLostError('Job aborted before write')
  }
  const ok = p.store.heartbeatJob(p.job.id, p.claimToken, p.clock.nowMs(), p.config.worker.leaseMs)
  if (!ok) throw new LeaseLostError(`Lease lost for job ${p.job.id} before external write`)
  // Durable (fenced, sticky) marker first: an uncertain commit survives a crash in SQLite, not only in memory.
  if (action === 'createCommitOnBranch') p.store.markJobExternalWriteStarted(p.job.id, p.claimToken, p.clock.nowMs())
  p.markExternalWriteStarted()
}

type ExternalWriteDeps = 'signal' | 'store' | 'job' | 'claimToken' | 'clock' | 'config' | 'markExternalWriteStarted'

/**
 * Wraps every GitHub mutation of `client` so `fence(action)` (normally `beforeExternalWrite`) runs immediately
 * before it. `processJob` installs this once, so no pipeline/reconcile/status-comment write path can skip the fence.
 */
export function withExternalWriteFence(
  client: GitHubClient,
  fence: (action: ExternalWriteAction) => void
): GitHubClient {
  return {
    ...client,
    createBranch: async (...args: Parameters<GitHubClient['createBranch']>) => {
      fence('createBranch')
      return client.createBranch(...args)
    },
    createCommitOnBranch: async (...args: Parameters<GitHubClient['createCommitOnBranch']>) => {
      fence('createCommitOnBranch')
      return client.createCommitOnBranch(...args)
    },
    createDraftPullRequest: async (...args: Parameters<GitHubClient['createDraftPullRequest']>) => {
      fence('createDraftPullRequest')
      return client.createDraftPullRequest(...args)
    },
    createIssueComment: async (...args: Parameters<GitHubClient['createIssueComment']>) => {
      fence('createIssueComment')
      return client.createIssueComment(...args)
    },
    updateIssueComment: async (...args: Parameters<GitHubClient['updateIssueComment']>) => {
      fence('updateIssueComment')
      return client.updateIssueComment(...args)
    }
  }
}

/** Throws `DraftFileTooLargeError` when the assembled article exceeds `MAX_DRAFT_FILE_BYTES` (before committing). */
export function assertDraftSize(p: PipelineContext, filePath: string, content: string): void {
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > p.config.blog.maxDraftFileBytes) {
    throw new DraftFileTooLargeError(
      `${filePath} would be ${bytes} bytes (MAX_DRAFT_FILE_BYTES=${p.config.blog.maxDraftFileBytes})`
    )
  }
}

/** This job's source PR as a status-comment / lifecycle reference. */
export const jobPrRef = (job: JobRecord): MergedPrRef => ({
  number: job.prNumber,
  sha: job.mergeCommitSha,
  title: job.prTitle
})

export const withJobPr = (p: PipelineContext, existing: readonly MergedPrRef[]): readonly MergedPrRef[] =>
  mergePrRefs(existing, [jobPrRef(p.job)])

/** Creates/PATCHes the single bot status comment for a lifecycle's PR. */
export function syncStatusComment(
  p: PipelineContext,
  lifecycle: DraftLifecycleRecord,
  prNumber: number,
  filePath: string,
  mergedPrs: readonly MergedPrRef[]
): Promise<GitHubIssueComment> {
  const meta: BotCommentMeta = {
    version: 1,
    sourceRepoId: p.job.sourceRepoId,
    sourceRepo: p.job.sourceRepoFullName,
    branchName: lifecycle.branchName,
    filePath,
    mergedPrs
  }
  return upsertBotStatusComment(
    p.client,
    p.blog.owner,
    p.blog.repo,
    prNumber,
    p.botLogin,
    lifecycle.statusCommentId,
    meta
  )
}

/** Fenced job completion. */
export function completeJob(p: PipelineContext, prNumber: number, commitOid: string): void {
  p.store.completeJob(p.job.id, p.claimToken, p.clock.nowMs(), { prNumber, commitOid })
  p.logger.info('job completed', { jobId: p.job.id, prNumber, commitOid })
}

/** Reads and strictly parses the draft at an immutable OID (before any LLM call). */
export async function readDraft(p: PipelineContext, filePath: string, oid: string) {
  const file = await p.client.getFileContentAtOid(
    p.blog.owner,
    p.blog.repo,
    filePath,
    oid,
    p.config.blog.maxDraftFileBytes
  )
  if (file === null) {
    throw new RetryableError('DRAFT_FILE_MISSING', `Draft file ${filePath} is missing at ${oid.slice(0, 7)}`)
  }
  return parseFrontmatter(file.content)
}

/**
 * Editor auto-polish of a generated block: `build` re-validates the polished Markdown into the flow's value; any
 * rejection keeps `original` (the Writer output). Runs once per generation, never inside commit retries.
 */
export async function polishOrKeep<T>(
  p: PipelineContext,
  title: string,
  body: string,
  original: T,
  build: (polished: string) => T
): Promise<T> {
  const polished = await p.polish(title, body)
  if (polished === body) return original
  try {
    return build(polished)
  } catch (error) {
    p.logger.warn('editor output rejected by draft validation; keeping the writer draft', { error })
    return original
  }
}

/** Repository name part of `owner/repo`. */
export const repoNameOf = (fullName: string): string => fullName.slice(fullName.indexOf('/') + 1)
