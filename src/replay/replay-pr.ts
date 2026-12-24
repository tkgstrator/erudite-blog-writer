import type { Clock } from '@/clock'
import type { AppConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import type { GitHubClient } from '@/github/client'
import type { GitHubRepoInfo } from '@/github/schemas'
import { resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import { type GitHubPrDetails, InvariantViolationError } from '@/types'
import { ignoreReason, type PullRequestEvent } from '@/webhook/payload'

/**
 * Shared manual replay of one merged source PR (Web UI `POST /api/replay` and CLI `replay`; runtime-portable).
 * Runs the exact webhook filter chain against LIVE GitHub data. `force` relaxes only the soft repository /
 * branch / author / label policy — never the {@link HARD_IGNORE_REASONS} (structural checks, `DENIED_REPOS` and an
 * invalid stored policy). A forced job is still re-checked against the live policy before any LLM call.
 */
export const HARD_IGNORE_REASONS: readonly string[] = [
  'not_merged',
  'missing_merge_sha',
  'missing_merged_at',
  'self_loop',
  'fork_pr',
  'repo_denied',
  'policy_invalid'
]

const NAME_SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/

export interface ReplayPrDeps {
  readonly config: AppConfig
  readonly store: BlogwriterStore
  readonly githubClient: GitHubClient
  readonly clock: Clock
  /** Live blog repository id for the self-loop guard (name comparison always applies too). */
  readonly getBlogRepoId?: (() => number | undefined) | undefined
}

export interface ReplayPrInput {
  readonly owner: string
  readonly repo: string
  readonly prNumber: number
  readonly force?: boolean | undefined
  /** Operator focus note for the article (trimmed; blank -> none). Callers reject secret-bearing notes up front. */
  readonly note?: string | undefined
}

export type ReplayPrOutcome =
  | { readonly status: 'enqueued'; readonly jobId: number }
  | { readonly status: 'duplicate'; readonly reason: string }
  | { readonly status: 'ignored'; readonly reason: string }

const isSafeSegment = (value: string): boolean => NAME_SEGMENT.test(value) && value !== '.' && value !== '..'

const normalizeNote = (note: string | undefined): string | null => {
  const trimmed = note === undefined ? '' : note.trim()
  return trimmed === '' ? null : trimmed
}

const assertInput = (input: ReplayPrInput): void => {
  if (!isSafeSegment(input.owner) || !isSafeSegment(input.repo)) {
    throw new InvariantViolationError('Replay target must be a valid owner/repo')
  }
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) {
    throw new InvariantViolationError('Replay PR number must be a positive integer')
  }
}

/** Maps live REST data onto the webhook payload shape so the SAME `ignoreReason` chain applies. */
const toEvent = (info: GitHubRepoInfo, pr: GitHubPrDetails): PullRequestEvent => ({
  action: 'closed',
  repository: { id: info.id, full_name: info.fullName, private: info.private, default_branch: info.defaultBranch },
  pull_request: {
    number: pr.number,
    title: pr.title,
    merged: pr.merged,
    merge_commit_sha: pr.mergeCommitSha,
    merged_at: pr.mergedAt,
    base: { ref: pr.base.ref },
    // `null` => deleted fork (fail-closed as `fork_pr`).
    head: { repo: pr.head.repo === null ? null : { id: pr.head.repo.id } },
    user: pr.user === null ? { login: 'ghost', type: 'User' } : { login: pr.user.login, type: pr.user.type },
    labels: pr.labels.map((name) => ({ name }))
  }
})

const verdict = (deps: ReplayPrDeps, event: PullRequestEvent, force: boolean): string | null => {
  const { config } = deps
  const blogFullName = `${config.blog.owner}/${config.blog.repo}`.toLowerCase()
  const repoPolicy = resolveEffectiveRepoPolicy(config, deps.store)
  const reason = ignoreReason(config, event, { blogRepoId: deps.getBlogRepoId?.() }, blogFullName, repoPolicy)
  if (reason === null) return null
  return force && !HARD_IGNORE_REASONS.includes(reason) ? null : reason
}

/** Fetches live repo metadata (cache bypassed) and PR details, filters, then enqueues idempotently. */
export async function replayMergedPullRequest(deps: ReplayPrDeps, input: ReplayPrInput): Promise<ReplayPrOutcome> {
  assertInput(input)
  const { githubClient, store, clock } = deps
  const info = await githubClient.getRepository(input.owner, input.repo, 'source', { bypassCache: true })
  const pr = await githubClient.getPullRequest(input.owner, input.repo, input.prNumber, 'source')
  const event = toEvent(info, pr)
  const reason = verdict(deps, event, input.force === true)
  if (reason !== null) return { status: 'ignored', reason }
  const result = store.enqueueManualReplay({
    requestedAtMs: clock.nowMs(),
    job: {
      sourceRepoId: info.id,
      sourceRepoFullName: info.fullName,
      prNumber: pr.number,
      mergeCommitSha: String(pr.mergeCommitSha),
      prTitle: pr.title,
      prUrl: pr.htmlUrl,
      baseBranch: pr.base.ref,
      mergedAtMs: Date.parse(String(pr.mergedAt)),
      digestNote: normalizeNote(input.note)
    }
  })
  if (result.kind === 'accepted') return { status: 'enqueued', jobId: result.jobId }
  return { status: result.kind, reason: result.reason }
}
