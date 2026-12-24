import { computeOpHash12 } from '@/article/assembler'
import { buildCommitDigestContext, sanitizeDigestNote, topoSortCommits } from '@/commits/digest-context'
import { InvariantViolationError, NonRetryableError, RetryableError } from '@/errors'
import { actorLogin } from '@/github/auth'
import { buildPrPromptContext, DEFAULT_DIFF_BUDGETS } from '@/github/diff-budget'
import { type ReconcileResult, reconcileLifecycle, validateBlogRepo } from '@/github/reconcile'
import { findMarkerInPullRequestCommits } from '@/github/reconcile-marker'
import { reserveDraftLifecycle } from '@/github/reconcile-reserve'
import { polishDraftMarkdown } from '@/llm/editor-polish'
import { type ArticleGenerator, createArticleGenerator } from '@/llm/generator'
import { createLlmModel } from '@/llm/provider'
import type { Logger } from '@/logger'
import {
  beforeExternalWrite,
  completeJob,
  type GeneratorFactory,
  hasCommitApi,
  type PipelineContext,
  type ProcessJobDeps,
  toReconcileContext,
  toReservationContext,
  withExternalWriteFence
} from '@/pipeline/context'
import {
  type FlowOutcome,
  NOTHING_LANDED_CODE,
  nothingLanded,
  runCreateFlow,
  runResumeFlow
} from '@/pipeline/create-draft'
import { runUpdateFlow } from '@/pipeline/update-draft'
import {
  type RuntimeAgentSettings,
  RuntimeAgentSettingsSchema,
  resolveEditorAgentConfig,
  resolveEffectiveAgentConfig
} from '@/settings/agent-settings'
import type { JobRecord, PrPromptContext, RepoCommitRecord } from '@/types'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

export type { GeneratorFactory, ProcessJobDeps } from '@/pipeline/context'

/** `app_settings` key holding the Web UI's runtime agent / LLM overrides. */
export const AGENT_SETTINGS_KEY = 'agent_settings'

/** Lifecycle re-routes allowed per attempt (merged/closed/frozen mid-flight -> fresh draft). */
export const MAX_REROUTES = 3
const SOURCE_FILE_MAX_PAGES = 30
const MAX_DIGEST_TITLE_CHARS = 200

const splitFullName = (fullName: string): { owner: string; repo: string } => {
  const [owner, repo, ...rest] = fullName.split('/')
  if (owner === undefined || repo === undefined || owner === '' || repo === '' || rest.length > 0) {
    throw new InvariantViolationError(`Invalid source repository name: ${fullName}`)
  }
  return { owner, repo }
}

/** Memoizes an async load; a rejection is forgotten so the next call retries. */
const memoize = <T>(load: () => Promise<T>): (() => Promise<T>) => {
  const memo: { value?: Promise<T> } = {}
  return () => {
    if (memo.value === undefined) {
      memo.value = load()
      memo.value.catch(() => {
        memo.value = undefined
      })
    }
    return memo.value
  }
}

/**
 * Live (uncached) source repository re-validation, run before any branch creation and before any source content
 * reaches the LLM: the repo id must still match the queued job, a private repository needs `ALLOW_PRIVATE_REPOS`
 * AND an exact `ALLOWED_REPOS` entry, and the shared repository policy must still allow it.
 */
async function assertSourceRepoPolicy(deps: ProcessJobDeps, job: JobRecord, blogRepoId: number | undefined) {
  const { owner, repo } = splitFullName(job.sourceRepoFullName)
  const info = await deps.client.getRepository(owner, repo, 'source', { bypassCache: true })
  if (info.id !== job.sourceRepoId) {
    throw new NonRetryableError(
      'REPO_IDENTITY_MISMATCH',
      `${job.sourceRepoFullName} now resolves to repository id ${info.id}, expected ${job.sourceRepoId}`
    )
  }
  const { allowPrivateRepos, allowedRepos } = deps.config.policy
  if (info.private && (!allowPrivateRepos || !allowedRepos.includes(info.fullName.toLowerCase()))) {
    throw new NonRetryableError(
      'PRIVATE_REPO_POLICY_VIOLATION',
      `${info.fullName} is private and not explicitly allowed (ALLOW_PRIVATE_REPOS + exact ALLOWED_REPOS entry)`
    )
  }
  const blog = `${deps.config.blog.owner}/${deps.config.blog.repo}`
  const policy = deps.config.policy
  const reason = evaluateRepositoryPolicy(policy, info.fullName, info.private, blog, blogRepoId, info.id)
  if (reason !== null) {
    throw new NonRetryableError('SOURCE_REPO_POLICY_VIOLATION', `${info.fullName} is rejected by policy (${reason})`)
  }
}

/** Cached commits of a digest job (exactly `job.commitShas`, oldest first); `[]` when any row is missing. */
const digestRows = (deps: ProcessJobDeps, job: JobRecord): readonly RepoCommitRecord[] => {
  if (job.jobKind !== 'commit_digest' || job.commitShas.length === 0) return []
  const rows = deps.store.getRepoCommitsByShas(job.sourceRepoId, job.commitShas)
  return rows.length === new Set(job.commitShas.map((sha) => sha.toLowerCase())).size ? rows : []
}

/** Digest title carrying real short SHAs: `abc1234: <headline>` or `abc1234..def5678 (N commits)`. */
export function digestTitle(rows: readonly RepoCommitRecord[]): string | null {
  const ordered = topoSortCommits(rows)
  const oldest = ordered[0]
  const newest = ordered.at(-1)
  if (oldest === undefined || newest === undefined) return null
  if (ordered.length === 1) {
    return `${oldest.sha.slice(0, 7)}: ${oldest.messageHeadline}`.slice(0, MAX_DIGEST_TITLE_CHARS)
  }
  return `${oldest.sha.slice(0, 7)}..${newest.sha.slice(0, 7)} (${ordered.length} commits)`
}

async function loadDigestContext(deps: ProcessJobDeps, job: JobRecord, signal: AbortSignal) {
  const rows = digestRows(deps, job)
  if (rows.length === 0) {
    throw new NonRetryableError('DIGEST_COMMITS_MISSING', `Cached commits of digest job ${job.id} are missing`)
  }
  const client = deps.client
  if (!hasCommitApi(client)) {
    throw new NonRetryableError('COMMIT_API_UNAVAILABLE', 'The GitHub client does not expose the commit API')
  }
  const built = await buildCommitDigestContext({ client, signal }, job, rows)
  return { ...built.context, sourceKind: job.jobKind, digestNote: built.digestNote, commitCount: rows.length }
}

/** Fetches + budgets + redacts the source PR (or commit digest) once, and only when an LLM call is needed. */
function lazyPrContext(
  deps: ProcessJobDeps,
  job: JobRecord,
  signal: AbortSignal,
  assertSource: () => Promise<void>
): () => Promise<PrPromptContext> {
  return memoize(async (): Promise<PrPromptContext> => {
    await assertSource()
    if (job.jobKind === 'commit_digest') return loadDigestContext(deps, job, signal)
    const { owner, repo } = splitFullName(job.sourceRepoFullName)
    const pr = await deps.client.getPullRequest(owner, repo, job.prNumber, 'source')
    if (!pr.merged) throw new NonRetryableError('SOURCE_PR_NOT_MERGED', `${job.sourceRepoFullName}#${job.prNumber}`)
    if (pr.mergeCommitSha?.toLowerCase() !== job.mergeCommitSha.toLowerCase()) {
      throw new NonRetryableError(
        'MERGE_SHA_MISMATCH',
        `${job.sourceRepoFullName}#${job.prNumber} merge commit is ${pr.mergeCommitSha === null ? 'unknown' : pr.mergeCommitSha}, expected ${job.mergeCommitSha}`
      )
    }
    const commits = await deps.client.listPullRequestCommits(owner, repo, job.prNumber)
    const listing = await deps.client.listPullRequestFiles(owner, repo, job.prNumber, 'source', SOURCE_FILE_MAX_PAGES)
    const context = buildPrPromptContext(
      { sourceRepoFullName: job.sourceRepoFullName, pr, commits, files: listing.files },
      DEFAULT_DIFF_BUDGETS
    )
    return listing.truncated ? { ...context, stats: { ...context.stats, truncated: true } } : context
  })
}

/** Stored runtime overrides. Unreadable / schema-invalid JSON is logged and ignored (env defaults apply). */
function loadAgentOverrides(deps: ProcessJobDeps, logger: Logger): RuntimeAgentSettings | null {
  const stored = deps.store.getSettingJson(AGENT_SETTINGS_KEY)
  if (stored === null) return null
  try {
    const parsed = RuntimeAgentSettingsSchema.safeParse(JSON.parse(stored.valueJson))
    if (parsed.success) return parsed.data
    logger.warn('ignoring invalid stored agent settings', { issues: parsed.error.issues.map((i) => i.message) })
  } catch (error) {
    logger.warn('ignoring unreadable stored agent settings', { error })
  }
  return null
}

/**
 * Editor auto-polish: runs only when `roles.editor.enabled` resolves to a usable Editor (read per call, so saved
 * settings apply to the next generation). Best effort: any failure keeps the Writer draft unless the job aborted.
 */
export function createJobPolisher(
  deps: ProcessJobDeps,
  logger: Logger,
  signal: AbortSignal
): (title: string, body: string) => Promise<string> {
  const polish = deps.polishMarkdown === undefined ? polishDraftMarkdown : deps.polishMarkdown
  return async (title, body) => {
    const editor = resolveEditorAgentConfig(deps.config, loadAgentOverrides(deps, logger))
    if (editor === null || editor.enabled !== true) return body
    try {
      const input = { title, body, signal, stylePrompt: editor.instructions }
      const result = await polish(createLlmModel(editor.llm), editor.llm, input)
      logger.info('draft polished by editor', { provider: editor.llm.provider, summary: result.summary })
      return result.body
    } catch (error) {
      if (signal.aborted) throw error
      logger.warn('editor auto-polish failed; keeping the writer draft', { error })
      return body
    }
  }
}

export const defaultGeneratorFactory: GeneratorFactory = (llmConfig, stylePrompt) =>
  createArticleGenerator(createLlmModel(llmConfig), llmConfig, stylePrompt)

/**
 * This attempt's generator. A fixed injected `generator` (without `createGenerator`) is used as-is; otherwise the
 * effective config `repoOverride ?? globalOverride ?? env` is resolved lazily on the first LLM call, so jobs that
 * never reach the LLM never read settings. An unusable effective config throws `ConfigError` (non-retryable).
 */
export function resolveJobGenerator(deps: ProcessJobDeps, job: JobRecord, logger: Logger): ArticleGenerator {
  if (deps.createGenerator === undefined && deps.generator !== undefined) return deps.generator
  const factory = deps.createGenerator === undefined ? defaultGeneratorFactory : deps.createGenerator
  const memo: { value?: ArticleGenerator } = {}
  const get = (): ArticleGenerator => {
    if (memo.value === undefined) {
      const overrides = loadAgentOverrides(deps, logger)
      const effective = resolveEffectiveAgentConfig(deps.config, overrides, job.sourceRepoFullName)
      memo.value = factory(effective.llm, effective.stylePrompt)
    }
    return memo.value
  }
  return {
    generateInitialDraft: async (pr, signal, focusNote) => get().generateInitialDraft(pr, signal, focusNote),
    generateAppendedSection: async (pr, existing, signal, focusNote) =>
      get().generateAppendedSection(pr, existing, signal, focusNote)
  }
}

/** Reconcile-only pass with no open lifecycle: complete iff the job's last lifecycle PR carries our marker. */
async function reconcileOnlyFallback(p: PipelineContext): Promise<FlowOutcome> {
  const lifecycle = p.job.lifecycleId === null ? null : p.store.getLifecycleById(p.job.lifecycleId)
  if (lifecycle === null || lifecycle.prNumber === null) throw nothingLanded('no draft PR was ever opened')
  const landed = await findMarkerInPullRequestCommits(
    p.client,
    p.blog.owner,
    p.blog.repo,
    lifecycle.prNumber,
    p.opHash12
  )
  if (landed === null) throw nothingLanded(`marker [${p.opHash12}] not found in PR #${lifecycle.prNumber}`)
  completeJob(p, lifecycle.prNumber, landed)
  return 'done'
}

async function dispatch(p: PipelineContext, result: ReconcileResult): Promise<FlowOutcome> {
  switch (result.kind) {
    case 'already_incorporated':
      p.logger.info('job already incorporated into a merged draft', { prNumber: result.prNumber })
      completeJob(p, result.prNumber, result.commitOid)
      return 'done'
    case 'update_existing':
      return runUpdateFlow(p, result)
    case 'resume_reserving':
      return runResumeFlow(p, result.lifecycle)
    case 'create_new': {
      if (p.job.reconcileOnly) return reconcileOnlyFallback(p)
      // Live identity + policy gate BEFORE reserving a draft (the create flow creates the branch next).
      await p.assertSource()
      const reserved = await reserveDraftLifecycle(toReservationContext(p), p.blog.baseOid)
      p.logger.info('draft lifecycle reserved', { lifecycleId: reserved.id, filePath: reserved.filePath })
      return runCreateFlow(p, reserved)
    }
  }
}

/**
 * Processes one claimed job end-to-end. Every SQLite write is fenced by `claimToken`; every GitHub commit is
 * HEAD-conditioned; `beforeExternalWrite` (lease fence + `markExternalWriteStarted`, plus the durable marker before
 * the article commit) runs right before each GitHub mutation. Throws on failure (the worker loop classifies the
 * error); returns normally only after the job was marked `completed`.
 */
export async function processJob(
  deps: ProcessJobDeps,
  job: JobRecord,
  claimToken: string,
  signal: AbortSignal,
  markExternalWriteStarted: () => void
): Promise<void> {
  const botLogin = actorLogin(await deps.client.getActorIdentity())
  // Every GitHub mutation of this attempt (branch, commit, PR, status comment) passes the external-write fence.
  const fencedClient = withExternalWriteFence(deps.client, (action) =>
    beforeExternalWrite({ ...deps, job, claimToken, signal, markExternalWriteStarted }, action)
  )
  const logger = deps.logger.child({ jobId: job.id, sourceRepo: job.sourceRepoFullName, prNumber: job.prNumber })
  const blogRepo: { id?: number } = {}
  const assertSource = memoize(() => assertSourceRepoPolicy(deps, job, blogRepo.id))
  const digest = job.jobKind === 'commit_digest'
  const title = digestTitle(digestRows(deps, job))
  // Digest jobs carry real short SHAs as their title (prompt, Draft PR body, bot status comment, lifecycle refs).
  const present = (record: JobRecord): JobRecord => (title === null ? record : { ...record, prTitle: title })
  const note = digest ? sanitizeDigestNote(job.digestNote !== null ? job.digestNote : undefined) : null
  const base: Omit<PipelineContext, 'job' | 'blog'> = {
    ...deps,
    generator: resolveJobGenerator(deps, job, logger),
    client: fencedClient,
    claimToken,
    signal,
    markExternalWriteStarted,
    opHash12: computeOpHash12(job.sourceRepoId, job.prNumber, job.mergeCommitSha),
    botLogin,
    prContext: lazyPrContext(deps, present(job), signal, assertSource),
    assertSource,
    focusNote: note === null ? undefined : note,
    commitCount: digest ? job.commitShas.length : undefined,
    polish: createJobPolisher(deps, logger, signal)
  }
  const step = async (round: number): Promise<void> => {
    if (round >= MAX_REROUTES) throw new RetryableError('REROUTE_LIMIT', `Lifecycle kept changing for job ${job.id}`)
    if (signal.aborted) throw signal.reason
    // Re-pin the base branch every round: a reroute usually follows a merge that moved it.
    const blog = await validateBlogRepo(deps.client, deps.config.blog)
    blogRepo.id = blog.blogRepoId
    // Re-read the job so attach/lifecycle changes from earlier rounds are visible (read-only, not a write).
    const fresh = deps.store.getJob(job.id)
    const p: PipelineContext = {
      ...base,
      blog,
      logger,
      job: present(fresh === null ? job : { ...fresh, reconcileOnly: job.reconcileOnly })
    }
    const outcome = await dispatch(p, await reconcileLifecycle(toReconcileContext(p)))
    if (outcome === 'reroute') {
      logger.info('lifecycle changed mid-flight; re-reconciling', { round })
      return step(round + 1)
    }
  }
  try {
    await step(0)
  } catch (error) {
    // A reconcile-only pass that PROVED nothing landed clears the durable marker (fenced), so the dead-letter that
    // follows releases the digest's commits instead of locking them forever.
    if (job.reconcileOnly && error instanceof NonRetryableError && error.code === NOTHING_LANDED_CODE) {
      deps.store.clearJobExternalWriteStarted(job.id, claimToken, deps.clock.nowMs())
    }
    throw error
  }
}
