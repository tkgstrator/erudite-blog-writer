import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  describeIssues,
  parsePositiveId,
  readJsonBody,
  toDraftLifecycleDto,
  toJobDto,
  toQueueStatsDto
} from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import { clampListLimit, MAX_DIGEST_NOTE_CHARS } from '@/db/queue-store'
import { replayMergedPullRequest } from '@/replay/replay-pr'
import { redactSecrets } from '@/security/redact'

const MAX_JSON_BODY_BYTES = 65_536
const LIMIT_PATTERN = /^\d{1,6}$/

const ReplayRequestSchema = z.strictObject({
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/, 'repo must be "owner/repo"'),
  prNumber: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  force: z.boolean().default(false),
  note: z.string().max(MAX_DIGEST_NOTE_CHARS).optional()
})

const parseLimit = (value: string | undefined): number | undefined =>
  value !== undefined && LIMIT_PATTERN.test(value) ? Number(value) : undefined

/** `GET /api/status`: queue counters, lifecycles and recent jobs (all sanitized DTOs). */
const getStatus = (deps: ApiDeps) => (c: Context) => {
  const limit = clampListLimit(parseLimit(c.req.query('limit')))
  const blog = { owner: deps.config.blog.owner, repo: deps.config.blog.repo }
  return c.json({
    ok: true,
    queue: toQueueStatsDto(deps.store.getQueueStats()),
    lifecycles: deps.store.listAllLifecycles(undefined, limit).map((lifecycle) => toDraftLifecycleDto(lifecycle, blog)),
    recentJobs: deps.store.listJobs({ limit }).map(toJobDto)
  })
}

/**
 * `POST /api/jobs/:id/retry`: re-queues a dead-lettered (`failed`) job (re-claiming digest commits) and wakes.
 * `409 commits_*` with the conflicting `shas` when its commits were claimed / published by another job.
 */
const retryJob = (deps: ApiDeps) => async (c: Context) => {
  const id = parsePositiveId(c.req.param('id'))
  if (id === null) return c.json({ ok: false, error: 'invalid_id' }, 400)
  const job = deps.store.getJob(id)
  if (job === null) return c.json({ ok: false, error: 'job_not_found' }, 404)
  if (job.status !== 'failed') return c.json({ ok: false, error: 'job_not_failed', status: job.status }, 409)
  const result = deps.store.retryFailedJobDetailed(id, deps.clock.nowMs())
  if (!result.ok) {
    if (result.reason === 'not_found') return c.json({ ok: false, error: 'job_not_found' }, 404)
    // Commit conflicts report the SHAs that actually conflict (a digest's subset, or a PR's merge commit).
    if ('shas' in result) return c.json({ ok: false, error: result.reason, shas: [...result.shas] }, 409)
    return c.json({ ok: false, error: 'job_not_failed' }, 409)
  }
  deps.logger.info('failed job re-queued via admin api', { jobId: id, jobKind: job.jobKind })
  await deps.onJobEnqueued?.()
  return c.json({ ok: true, jobId: id, status: 'pending' }, 200)
}

/** `POST /api/replay`: shared live replay; `force` never bypasses the structural (hard) ignore reasons. */
const replay = (deps: ApiDeps) => async (c: Context) => {
  const client = deps.githubClient
  if (client === undefined) return c.json({ ok: false, error: 'github_client_unavailable' }, 503)
  const body = await readJsonBody(c.req.raw, MAX_JSON_BODY_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status)
  const parsed = ReplayRequestSchema.safeParse(body.value)
  if (!parsed.success) {
    return c.json({ ok: false, error: 'invalid_request', issues: describeIssues(parsed.error.issues) }, 400)
  }
  const { repo: fullName, prNumber, force } = parsed.data
  const [owner = '', repo = ''] = fullName.split('/')
  if ([owner, repo].some((part) => part === '.' || part === '..')) {
    return c.json({ ok: false, error: 'invalid_request', issues: ['repo: invalid owner/repo'] }, 400)
  }
  const trimmed = parsed.data.note === undefined ? '' : parsed.data.note.trim()
  const note = trimmed === '' ? undefined : trimmed
  // Never silently rewrite an operator note: credentials must be removed explicitly (checked before any GitHub call).
  if (note !== undefined && redactSecrets(note) !== note) {
    return c.json({ ok: false, error: 'secret_detected', message: 'Remove credentials from the note.' }, 422)
  }
  const outcome = await replayMergedPullRequest(
    {
      config: deps.config,
      store: deps.store,
      githubClient: client,
      clock: deps.clock,
      getBlogRepoId: deps.getBlogRepoId
    },
    { owner, repo, prNumber, force, note }
  )
  deps.logger.info('manual replay via admin api', { repo: fullName, prNumber, force, ...outcome })
  if (outcome.status === 'enqueued') {
    await deps.onJobEnqueued?.()
    return c.json({ ok: true, ...outcome }, 202)
  }
  if (outcome.status === 'duplicate') {
    await deps.onDuplicateDelivery?.()
    return c.json({ ok: true, ...outcome }, 200)
  }
  return c.json({ ok: false, error: 'replay_ignored', ...outcome }, 422)
}

export function registerReplayRoutes(app: Hono, deps: ApiDeps): void {
  app.get('/api/status', getStatus(deps))
  app.post('/api/jobs/:id/retry', retryJob(deps))
  app.post('/api/replay', replay(deps))
}
