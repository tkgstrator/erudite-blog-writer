import type { Context, Hono } from 'hono'
import { describeIssues, readJsonBody } from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import {
  type DiscoveredOwner,
  GITHUB_OWNER_PATTERN,
  type GitHubOwnerRepoItem,
  hasDiscoveryApi
} from '@/github/client-types'
import { GitHubNotFoundError } from '@/github/github-errors'
import {
  accessPolicyStore,
  findRepoPolicyProblems,
  isBlogRepoName,
  isDeniedRepoName,
  loadRuntimeRepoPolicy,
  toPublicRepoPolicyView
} from '@/settings/repo-policy'
import { REPO_POLICY_KEY, RuntimeRepoPolicySchema } from '@/settings/repo-policy-schema'

/**
 * `/api/policy`: the runtime SOURCE repository policy (applies to the next webhook, scan and job) and the GitHub
 * discovery behind its editor. Tokens are never part of a response; env `DENIED_REPOS` is read-only here.
 */

const MAX_JSON_BODY_BYTES = 65_536
const NO_STORE = { 'Cache-Control': 'no-store' } as const

/**
 * Always answers from a fresh store read, i.e. from exactly what the enforcement points will see. A failed read
 * escapes as `503 policy_unavailable`: an env seed shown then could be saved over the real policy.
 */
const respond = (deps: ApiDeps, c: Context): Response => {
  const loaded = loadRuntimeRepoPolicy(deps.config, deps.store, deps.logger)
  return c.json(toPublicRepoPolicyView(deps.config, loaded, deps.getBlogRepoPrivate?.()), 200, NO_STORE)
}

const getPolicy = (deps: ApiDeps) => (c: Context) => respond(deps, c)

const putPolicy = (deps: ApiDeps) => async (c: Context) => {
  const body = await readJsonBody(c.req.raw, MAX_JSON_BODY_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status, NO_STORE)
  const parsed = RuntimeRepoPolicySchema.safeParse(body.value)
  if (!parsed.success) {
    const issues = describeIssues(parsed.error.issues)
    return c.json({ ok: false, error: 'invalid_policy', issues }, 400, NO_STORE)
  }
  const problems = findRepoPolicyProblems(deps.config, parsed.data)
  if (problems.length > 0) return c.json({ ok: false, error: 'invalid_policy_config', problems }, 422, NO_STORE)
  const document = JSON.stringify(parsed.data)
  accessPolicyStore(() => deps.store.setSettingJson(REPO_POLICY_KEY, document, deps.clock.nowMs()))
  deps.logger.info('repository policy updated via admin api', {
    owners: parsed.data.owners.length,
    allowPrivateRepos: parsed.data.allowPrivateRepos,
    privateOwners: parsed.data.owners.filter((rule) => rule.includePrivate).length
  })
  return respond(deps, c)
}

const deletePolicy = (deps: ApiDeps) => (c: Context) => {
  accessPolicyStore(() => deps.store.deleteSetting(REPO_POLICY_KEY))
  deps.logger.info('repository policy reset to env defaults via admin api')
  return respond(deps, c)
}

const toOwnerDto = (owner: DiscoveredOwner) => ({
  login: owner.login,
  type: owner.type,
  avatarUrl: owner.avatarUrl,
  installationId: owner.installationId,
  repositorySelection: owner.repositorySelection
})

const toRepoDto = (deps: ApiDeps) => (repo: GitHubOwnerRepoItem) => ({
  name: repo.fullName.slice(repo.fullName.indexOf('/') + 1),
  fullName: repo.fullName,
  private: repo.private,
  archived: repo.archived,
  disabled: repo.disabled,
  fork: repo.fork,
  pushedAtMs: repo.pushedAtMs,
  isBlogRepo: isBlogRepoName(deps.config, repo.fullName),
  isDenied: isDeniedRepoName(deps.config, repo.fullName)
})

/** GitHub failures escape to the shared `/api` error handler (`429` / `502`, never echoing upstream messages). */
const discoverOwners = (deps: ApiDeps) => async (c: Context) => {
  const client = deps.githubClient
  if (client === undefined || !hasDiscoveryApi(client)) {
    return c.json({ ok: false, error: 'github_client_unavailable' }, 503, NO_STORE)
  }
  const { authMode, owners, truncated, warnings } = await client.discoverAccessibleOwners({ signal: c.req.raw.signal })
  return c.json({ ok: true, authMode, owners: owners.map(toOwnerDto), truncated, warnings }, 200, NO_STORE)
}

const discoverRepos = (deps: ApiDeps) => async (c: Context) => {
  const owner = c.req.param('owner')
  if (owner === undefined || !GITHUB_OWNER_PATTERN.test(owner)) {
    return c.json({ ok: false, error: 'invalid_owner' }, 400, NO_STORE)
  }
  const client = deps.githubClient
  if (client === undefined || !hasDiscoveryApi(client)) {
    return c.json({ ok: false, error: 'github_client_unavailable' }, 503, NO_STORE)
  }
  const result = await client.discoverOwnerRepositories(owner, { signal: c.req.raw.signal }).catch((error: unknown) => {
    if (error instanceof GitHubNotFoundError) return null
    throw error
  })
  if (result === null) return c.json({ ok: false, error: 'owner_not_found' }, 404, NO_STORE)
  const { truncated, includesPrivate, warnings } = result
  const repos = result.repos.map(toRepoDto(deps))
  return c.json({ ok: true, owner: result.owner, repos, truncated, includesPrivate, warnings }, 200, NO_STORE)
}

export function registerPolicyRoutes(app: Hono, deps: ApiDeps): void {
  app.get('/api/policy', getPolicy(deps))
  app.put('/api/policy', putPolicy(deps))
  app.delete('/api/policy', deletePolicy(deps))
  app.get('/api/policy/github/owners', discoverOwners(deps))
  app.get('/api/policy/github/owners/:owner/repos', discoverRepos(deps))
}
