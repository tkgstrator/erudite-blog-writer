import { z } from 'zod'
import type { AppInstallation, AppInstallationApi, AppInstallationsPage } from '@/github/app-installations'
import { DISCOVERY_MAX_PAGES } from '@/github/app-installations'
import type { DiscoverOwnerReposResult, DiscoverOwnersResult, GitHubOwnerRepoItem } from '@/github/client-types'
import { byPushedDesc, type DiscoverySource, uniqueOwners, walkPages } from '@/github/discovery-pages'
import { orgRepos, orNotFound, publicUserRepos } from '@/github/discovery-pat'
import { GitHubAuthError } from '@/github/github-errors'
import { parseWith } from '@/github/http'
import { ownedBy } from '@/github/owner-repos'
import { OwnerRepoItemSchema } from '@/github/schemas'

/** Owner / repository discovery of a GitHub App: installations (App JWT) and their repositories. */

export interface AppDiscoveryDeps {
  readonly api: AppInstallationApi
  /** Transport authorized by a metadata-only token of that installation. */
  readonly sourceFor: (installationId: number) => DiscoverySource
}

export async function discoverAppOwners(
  deps: AppDiscoveryDeps,
  signal: AbortSignal | undefined
): Promise<DiscoverOwnersResult> {
  const page = await deps.api.listAppInstallations({ signal })
  const owners = page.installations.map(({ id, login, type, avatarUrl, repositorySelection }) => ({
    login,
    type,
    avatarUrl,
    installationId: id,
    repositorySelection
  }))
  return {
    authMode: 'app',
    owners: uniqueOwners(owners),
    truncated: page.truncated,
    warnings: [
      ...(page.pinned ? (['app_installation_pinned'] as const) : []),
      ...(page.truncated ? (['owners_truncated'] as const) : [])
    ]
  }
}

const InstallationReposSchema = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(OwnerRepoItemSchema)
})

const installationOf = (page: AppInstallationsPage, owner: string): AppInstallation | undefined =>
  page.installations.find((candidate) => candidate.login.toLowerCase() === owner.toLowerCase())

/** GitHub offers no sort order here, so the fetched pages are sorted by last push locally. */
const installationRepos = async (
  deps: AppDiscoveryDeps,
  installation: AppInstallation,
  owner: string,
  maxPages: number,
  signal: AbortSignal | undefined
): Promise<{ readonly repos: readonly GitHubOwnerRepoItem[]; readonly truncated: boolean }> => {
  const seen = { total: 0 }
  const page = await walkPages(deps.sourceFor(installation.id), {
    path: 'installation/repositories',
    what: 'GET /installation/repositories',
    maxPages,
    signal,
    parse: (data, what) => {
      const parsed = parseWith(InstallationReposSchema, data, what)
      seen.total = parsed.total_count
      return parsed.repositories
    }
  })
  return {
    repos: page.items.filter((repo) => ownedBy(repo, owner)).toSorted(byPushedDesc),
    truncated: seen.total > page.items.length
  }
}

export async function discoverAppOwnerRepos(
  deps: AppDiscoveryDeps,
  owner: string,
  maxPages: number,
  signal: AbortSignal | undefined
): Promise<DiscoverOwnerReposResult> {
  const page = await deps.api.listAppInstallations({ signal })
  const installation = installationOf(page, owner)
  if (installation !== undefined) {
    const { repos, truncated } = await installationRepos(deps, installation, owner, maxPages, signal)
    return { owner, repos, truncated, includesPrivate: true, warnings: truncated ? ['repos_truncated'] : [] }
  }
  // Not installed there: any installation token can still read the owner's PUBLIC repositories.
  const [any] = page.installations
  if (any === undefined) throw new GitHubAuthError(403, 'The GitHub App has no active installation')
  const source = deps.sourceFor(any.id)
  const org = await orNotFound(orgRepos(source, owner, maxPages, signal))
  const listed = org === null ? await publicUserRepos(source, owner, maxPages, signal) : org
  return {
    owner,
    repos: listed.items.filter((repo) => !repo.private && ownedBy(repo, owner)),
    truncated: listed.truncated,
    includesPrivate: false,
    warnings: ['app_not_installed_on_owner', ...(listed.truncated ? (['repos_truncated'] as const) : [])]
  }
}

/** Installation repositories of `owner` for owner scans; `null` when the App is not installed there. */
export async function listInstalledRepos(
  deps: AppDiscoveryDeps,
  owner: string,
  signal: AbortSignal | undefined
): Promise<readonly GitHubOwnerRepoItem[] | null> {
  const installation = installationOf(await deps.api.listAppInstallations({ signal }), owner)
  if (installation === undefined) return null
  return (await installationRepos(deps, installation, owner, DISCOVERY_MAX_PAGES, signal)).repos
}
