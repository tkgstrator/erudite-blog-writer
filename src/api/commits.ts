import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { scanOwnerCommits } from '@/api/commits-owner'
import { describeIssues, parsePositiveId, readJsonBody } from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import { listConfiguredConcreteRepos, MAX_SCAN_DAYS, MIN_SCAN_DAYS, syncRepoCommits } from '@/commits/sync-commits'
import { MAX_DIGEST_COMMITS } from '@/db/commit-digest-store'
import { MAX_COMMIT_LIST_LIMIT, MAX_STATUS_UPDATE_SHAS, normalizeCommitShas } from '@/db/commit-store'
import { BRANCH_NAME_PATTERN } from '@/github/client-types'
import { hasCommitApi } from '@/pipeline/context'
import { checkLiveSource } from '@/pipeline/source-check'
import { redactSecrets } from '@/security/redact'
import { resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import { REPO_COMMIT_STATUSES, type RepoCommitRecord, type RepoCommitStatus, type RepoCommitSyncRecord } from '@/types'
import { evaluateRepositoryPolicy } from '@/webhook/payload'

/**
 * Commit cache & digest admin API (`/api/commits/*`). Listing and status edits only touch the SQLite cache and
 * evaluate the repository policy assuming PUBLIC visibility (visibility is not cached): commits cached while a
 * repository was allowed stay readable after a private opt-out. Scan and generate read identity + visibility live.
 */

const MAX_JSON_BODY_BYTES = 65_536
const MAX_LIST_DAYS = 365
const MS_PER_DAY = 86_400_000
const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/
const INT_PATTERN = /^\d{1,6}$/
const SHA_INPUT = z.string().nonempty().max(64)

const ScanRequestSchema = z.strictObject({
  repo: z.string().regex(REPO_PATTERN, 'repo must be "owner/repo"'),
  days: z.number().int().min(MIN_SCAN_DAYS).max(MAX_SCAN_DAYS).optional(),
  branch: z.string().regex(BRANCH_NAME_PATTERN, 'invalid branch name').optional()
})

const StatusRequestSchema = z.strictObject({
  repoId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  shas: z.array(SHA_INPUT).nonempty().max(MAX_STATUS_UPDATE_SHAS),
  status: z.enum(['unwritten', 'ignored'])
})

/**
 * The SHA list is bounded by the handler before any SQL (`422 invalid_commit_shas`); the note length by the store
 * (`422 invalid_note`).
 */
const GenerateRequestSchema = z.strictObject({
  repoId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  shas: z.array(SHA_INPUT),
  note: z.string().max(MAX_JSON_BODY_BYTES).optional()
})

interface CachedRepo {
  readonly repoId: number
  readonly fullName: string
  /** Scanned branches, most recently synced first (never empty). */
  readonly syncs: readonly RepoCommitSyncRecord[]
}

const cachedRepoById = (deps: ApiDeps, repoId: number): CachedRepo | null => {
  const syncs = deps.store.listRepoCommitSyncs(repoId)
  const [latest] = syncs
  return latest === undefined ? null : { repoId, fullName: latest.sourceRepoFullName, syncs }
}

const cachedRepoByName = (deps: ApiDeps, fullName: string): CachedRepo | null => {
  const [latest] = deps.store.findRepoCommitSyncsByName(fullName)
  return latest === undefined ? null : cachedRepoById(deps, latest.sourceRepoId)
}

/** Cached-data policy gate (`null` = allowed); see the module comment for the visibility convention. */
const cachedPolicyReason = (deps: ApiDeps, fullName: string, repoId: number): string | null => {
  const blog = `${deps.config.blog.owner}/${deps.config.blog.repo}`
  const blogRepoId = deps.getBlogRepoId === undefined ? undefined : deps.getBlogRepoId()
  const policy = resolveEffectiveRepoPolicy(deps.config, deps.store)
  return evaluateRepositoryPolicy(policy, fullName, false, blog, blogRepoId, repoId)
}

export const toRepoCommitDto = (commit: RepoCommitRecord) => ({
  sourceRepoId: commit.sourceRepoId,
  sourceRepoFullName: commit.sourceRepoFullName,
  sha: commit.sha,
  shortSha: commit.sha.slice(0, 7),
  parentSha: commit.parentSha,
  parentCount: commit.parentCount,
  messageHeadline: redactSecrets(commit.messageHeadline),
  messageBody: commit.messageBody === null ? null : redactSecrets(commit.messageBody),
  authorLogin: commit.authorLogin,
  authorName: commit.authorName,
  committedAtMs: commit.committedAtMs,
  htmlUrl: commit.htmlUrl,
  branchName: commit.branchName,
  status: commit.status,
  jobId: commit.jobId,
  lifecycleId: commit.lifecycleId,
  fetchedAtMs: commit.fetchedAtMs,
  updatedAtMs: commit.updatedAtMs
})

const toSyncDto = (sync: RepoCommitSyncRecord) => ({
  sourceRepoId: sync.sourceRepoId,
  sourceRepoFullName: sync.sourceRepoFullName,
  branchName: sync.branchName,
  latestSha: sync.latestSha,
  oldestScannedAtMs: sync.oldestScannedAtMs,
  lastSyncedAtMs: sync.lastSyncedAtMs
})

/** `undefined` when absent, `null` when malformed or outside `min..max`. */
const parseIntQuery = (raw: string | undefined, min: number, max: number): number | null | undefined => {
  if (raw === undefined) return undefined
  if (!INT_PATTERN.test(raw)) return null
  const value = Number(raw)
  return value >= min && value <= max ? value : null
}

const parseStatus = (raw: string | undefined): RepoCommitStatus | null | undefined => {
  if (raw === undefined) return undefined
  const match = REPO_COMMIT_STATUSES.find((status) => status === raw)
  return match === undefined ? null : match
}

const resolveQueryRepo = (deps: ApiDeps, c: Context): CachedRepo | 'invalid' | null => {
  const name = c.req.query('repo')
  const id = c.req.query('repoId')
  if ((name === undefined) === (id === undefined)) return 'invalid'
  if (name !== undefined) return REPO_PATTERN.test(name) ? cachedRepoByName(deps, name) : 'invalid'
  const repoId = parsePositiveId(id)
  return repoId === null ? 'invalid' : cachedRepoById(deps, repoId)
}

const listRepos = (deps: ApiDeps) => (c: Context) =>
  c.json({
    ok: true,
    repos: deps.store
      .listSyncedRepoSummaries()
      .filter((summary) => cachedPolicyReason(deps, summary.sourceRepoFullName, summary.sourceRepoId) === null)
      .map((summary) => ({ ...toSyncDto(summary), counts: { ...summary.counts } })),
    configuredRepos: listConfiguredConcreteRepos(deps.config, deps.store)
  })

const listCommits = (deps: ApiDeps) => (c: Context) => {
  const repo = resolveQueryRepo(deps, c)
  if (repo === 'invalid')
    return c.json({ ok: false, error: 'invalid_repo', message: 'Pass exactly one of repo / repoId' }, 400)
  const days = parseIntQuery(c.req.query('days'), 1, MAX_LIST_DAYS)
  const limit = parseIntQuery(c.req.query('limit'), 1, MAX_COMMIT_LIST_LIMIT)
  const status = parseStatus(c.req.query('status'))
  const branch = c.req.query('branch')
  if (days === null) return c.json({ ok: false, error: 'invalid_days' }, 400)
  if (limit === null) return c.json({ ok: false, error: 'invalid_limit' }, 400)
  if (status === null) return c.json({ ok: false, error: 'invalid_status' }, 400)
  if (branch !== undefined && !BRANCH_NAME_PATTERN.test(branch))
    return c.json({ ok: false, error: 'invalid_branch' }, 400)
  if (repo === null) return c.json({ ok: false, error: 'repo_not_synced' }, 404)
  const reason = cachedPolicyReason(deps, repo.fullName, repo.repoId)
  if (reason !== null) return c.json({ ok: false, error: reason }, 403)
  const commits = deps.store.listRepoCommits({
    sourceRepoId: repo.repoId,
    branchName: branch,
    sinceMs: days === undefined ? undefined : deps.clock.nowMs() - days * MS_PER_DAY,
    status,
    limit
  })
  return c.json({
    ok: true,
    repoId: repo.repoId,
    repoFullName: repo.fullName,
    commits: commits.map(toRepoCommitDto),
    syncs: repo.syncs.map(toSyncDto)
  })
}

type JsonParse<T> = { readonly ok: true; readonly data: T } | { readonly ok: false; readonly response: Response }

const parseJson = async <T>(c: Context, schema: z.ZodType<T>): Promise<JsonParse<T>> => {
  const body = await readJsonBody(c.req.raw, MAX_JSON_BODY_BYTES)
  if (!body.ok) return { ok: false, response: c.json({ ok: false, error: body.error }, body.status) }
  const parsed = schema.safeParse(body.value)
  if (parsed.success) return { ok: true, data: parsed.data }
  const issues = describeIssues(parsed.error.issues)
  return { ok: false, response: c.json({ ok: false, error: 'invalid_request', issues }, 400) }
}

const scanCommits = (deps: ApiDeps) => async (c: Context) => {
  const client = deps.githubClient
  if (client === undefined) return c.json({ ok: false, error: 'github_client_unavailable' }, 503)
  if (!hasCommitApi(client)) return c.json({ ok: false, error: 'commit_api_unavailable' }, 503)
  const request = await parseJson(c, ScanRequestSchema)
  if (!request.ok) return request.response
  const { repo, days, branch } = request.data
  const result = await syncRepoCommits(
    { config: deps.config, client, store: deps.store, clock: deps.clock, getBlogRepoId: deps.getBlogRepoId },
    { repoFullName: repo, days, branch, signal: c.req.raw.signal }
  )
  if (!result.ok) {
    return c.json({ ok: false, error: result.reason }, result.reason.startsWith('invalid_') ? 400 : 422)
  }
  deps.logger.info('commit scan via admin api', { repo: result.repo, branch: result.branch, mode: result.mode })
  return c.json({ ...result, ok: true }, 200)
}

/** Shared repo lookup + cached-data policy gate for status edits and (before its live check) generate. */
const gateRepo = (deps: ApiDeps, c: Context, repoId: number): CachedRepo | Response => {
  const repo = cachedRepoById(deps, repoId)
  if (repo === null) return c.json({ ok: false, error: 'repo_not_synced' }, 404)
  const reason = cachedPolicyReason(deps, repo.fullName, repo.repoId)
  return reason === null ? repo : c.json({ ok: false, error: reason }, 403)
}

const updateStatus = (deps: ApiDeps) => async (c: Context) => {
  const request = await parseJson(c, StatusRequestSchema)
  if (!request.ok) return request.response
  const { repoId, shas, status } = request.data
  const repo = gateRepo(deps, c, repoId)
  if (repo instanceof Response) return repo
  const result = deps.store.updateRepoCommitStatus({ sourceRepoId: repoId, shas, status, nowMs: deps.clock.nowMs() })
  if (result.ok) return c.json({ ok: true, updatedCount: result.updatedCount }, 200)
  if (result.reason === 'invalid_commit_shas') return c.json({ ok: false, error: result.reason }, 400)
  return c.json({ ok: false, error: result.reason, shas: result.shas }, 409)
}

const generateDigest = (deps: ApiDeps) => async (c: Context) => {
  const request = await parseJson(c, GenerateRequestSchema)
  if (!request.ok) return request.response
  const { repoId, shas, note } = request.data
  // Never silently rewrite an operator note: credentials must be removed explicitly.
  if (note !== undefined && redactSecrets(note) !== note) {
    return c.json({ ok: false, error: 'secret_detected', message: 'Remove credentials from the note.' }, 422)
  }
  const repo = gateRepo(deps, c, repoId)
  if (repo instanceof Response) return repo
  // Bound the selection BEFORE any SQL (same rule as the store: 1..MAX_DIGEST_COMMITS unique 40-hex SHAs).
  const selected = normalizeCommitShas(shas, MAX_DIGEST_COMMITS)
  if (selected === null) return c.json({ ok: false, error: 'invalid_commit_shas' }, 422)
  const client = deps.githubClient
  if (client === undefined) return c.json({ ok: false, error: 'github_client_unavailable' }, 503)
  // Fresh identity + visibility; unavailable metadata throws. No await between this verdict and the enqueue below.
  const verdict = await checkLiveSource(
    { config: deps.config, store: deps.store, client, getBlogRepoId: deps.getBlogRepoId, logger: deps.logger },
    repo
  )
  if (!verdict.ok) return c.json({ ok: false, error: verdict.reason, message: verdict.message }, 403)
  const newest = deps.store.getRepoCommitsByShas(repoId, selected).at(-1)
  const [latestSync] = repo.syncs
  const branchName =
    newest !== undefined ? newest.branchName : latestSync === undefined ? 'main' : latestSync.branchName
  const result = deps.store.enqueueCommitDigestJob({
    sourceRepoId: repoId,
    sourceRepoFullName: repo.fullName,
    branchName,
    shas,
    note: note === undefined ? null : note,
    requestedAtMs: deps.clock.nowMs()
  })
  deps.logger.info('commit digest requested via admin api', { repo: repo.fullName, kind: result.kind })
  switch (result.kind) {
    case 'accepted': {
      await deps.onJobEnqueued?.()
      const { jobId, commitCount, reactivated } = result
      return c.json({ ok: true, status: 'accepted', jobId, commitCount, reactivated }, 202)
    }
    case 'duplicate':
      await deps.onDuplicateDelivery?.()
      return c.json({ ok: true, status: 'duplicate', reason: result.reason, jobId: result.jobId }, 200)
    case 'conflict':
      return c.json({ ok: false, error: result.reason, shas: result.shas }, 409)
    case 'invalid':
      return c.json({ ok: false, error: result.reason }, 422)
  }
}

export function registerCommitRoutes(app: Hono, deps: ApiDeps): void {
  app.get('/api/commits/repos', listRepos(deps))
  app.get('/api/commits', listCommits(deps))
  app.post('/api/commits/scan', scanCommits(deps))
  app.post('/api/commits/scan-owner', scanOwnerCommits(deps))
  app.patch('/api/commits/status', updateStatus(deps))
  app.post('/api/commits/generate', generateDigest(deps))
}
