import type { Context } from 'hono'
import { z } from 'zod'
import { describeIssues, readJsonBody } from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import { MAX_SCAN_DAYS, MIN_SCAN_DAYS } from '@/commits/sync-commits'
import { OWNER_PATTERN, syncOwnerCommits } from '@/commits/sync-owner'
import { GitHubNotFoundError } from '@/github/github-errors'
import { hasCommitApi } from '@/pipeline/context'

/**
 * `POST /api/commits/scan-owner`: batch commit scan of every eligible, recently pushed repository of a GitHub
 * user / organization (see `syncOwnerCommits`). An unknown owner answers `404 owner_not_found`.
 */

const MAX_JSON_BODY_BYTES = 4096
const NO_STORE = { 'Cache-Control': 'no-store' } as const

const OwnerScanRequestSchema = z.strictObject({
  owner: z.string().regex(OWNER_PATTERN, 'owner must be a GitHub user or organization name'),
  days: z.number().int().min(MIN_SCAN_DAYS).max(MAX_SCAN_DAYS).optional(),
  includeForks: z.boolean().default(false)
})

export const scanOwnerCommits = (deps: ApiDeps) => async (c: Context) => {
  const client = deps.githubClient
  if (client === undefined) return c.json({ ok: false, error: 'github_client_unavailable' }, 503, NO_STORE)
  if (!hasCommitApi(client)) return c.json({ ok: false, error: 'commit_api_unavailable' }, 503, NO_STORE)
  const body = await readJsonBody(c.req.raw, MAX_JSON_BODY_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status, NO_STORE)
  const parsed = OwnerScanRequestSchema.safeParse(body.value)
  if (!parsed.success) {
    const issues = describeIssues(parsed.error.issues)
    return c.json({ ok: false, error: 'invalid_request', issues }, 400, NO_STORE)
  }
  const { owner, days, includeForks } = parsed.data
  const scanDeps = {
    config: deps.config,
    client,
    store: deps.store,
    clock: deps.clock,
    getBlogRepoId: deps.getBlogRepoId
  }
  const result = await syncOwnerCommits(scanDeps, { owner, days, includeForks, signal: c.req.raw.signal }).catch(
    (error: unknown) => {
      if (error instanceof GitHubNotFoundError) return null
      throw error
    }
  )
  if (result === null) return c.json({ ok: false, error: 'owner_not_found' }, 404, NO_STORE)
  if (!result.ok) {
    return c.json({ ok: false, error: result.reason }, result.reason.startsWith('invalid_') ? 400 : 422, NO_STORE)
  }
  const failedRepos = result.repos.filter((repo) => !repo.ok).length
  deps.logger.info('owner commit scan via admin api', { owner, scanned: result.repos.length, failedRepos })
  return c.json(result, 200, NO_STORE)
}
