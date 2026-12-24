import { type AppInstallationApi, DISCOVERY_MAX_PAGES } from '@/github/app-installations'
import type { GitHubAuthProvider } from '@/github/auth'
import type { GitHubDiscoveryApi, GitHubOwnerRepoItem } from '@/github/client-types'
import {
  type AppDiscoveryDeps,
  discoverAppOwnerRepos,
  discoverAppOwners,
  listInstalledRepos
} from '@/github/discovery-app'
import type { DiscoverySource } from '@/github/discovery-pages'
import { discoverPatOwnerRepos, discoverPatOwners } from '@/github/discovery-pat'
import { assertOwnerLogin } from '@/github/owner-repos'
import { createGitHubTransport, type GitHubTransport, type GitHubTransportDeps } from '@/github/transport'

/**
 * GitHub owner / repository discovery for the policy UI. PAT mode lists with the SOURCE token; App mode lists
 * installations with the App JWT and repositories with metadata-only installation tokens.
 */

export interface GitHubDiscoveryDeps {
  readonly auth: GitHubAuthProvider
  /** The client's transport (PAT mode; shares its rate-limit cooldown). */
  readonly transport: GitHubTransport
  /** Used to build one transport per App installation. */
  readonly transportDeps: Omit<GitHubTransportDeps, 'auth'>
  readonly credential: DiscoverySource['credential']
}

export interface GitHubDiscovery extends GitHubDiscoveryApi {
  /** App mode: repositories of `owner`'s installation; `null` in PAT mode or without an installation. */
  listInstalledRepositories(
    owner: string,
    signal: AbortSignal | undefined
  ): Promise<readonly GitHubOwnerRepoItem[] | null>
}

const appApiOf = (auth: GitHubAuthProvider): AppInstallationApi | null => {
  const { listAppInstallations, getInstallationMetadataToken, invalidateInstallationMetadataToken } = auth
  if (
    listAppInstallations === undefined ||
    getInstallationMetadataToken === undefined ||
    invalidateInstallationMetadataToken === undefined
  ) {
    return null
  }
  return { listAppInstallations, getInstallationMetadataToken, invalidateInstallationMetadataToken }
}

const createAppDeps = (deps: GitHubDiscoveryDeps, api: AppInstallationApi): AppDiscoveryDeps => {
  const transports = new Map<number, GitHubTransport>()
  const transportFor = (installationId: number): GitHubTransport => {
    const existing = transports.get(installationId)
    if (existing !== undefined) return existing
    const created = createGitHubTransport({
      ...deps.transportDeps,
      auth: {
        ...deps.auth,
        getToken: () => api.getInstallationMetadataToken(installationId),
        invalidateToken: () => api.invalidateInstallationMetadataToken(installationId)
      }
    })
    transports.set(installationId, created)
    return created
  }
  return { api, sourceFor: (id) => ({ transport: transportFor(id), credential: deps.credential }) }
}

const clampPages = (value: number | undefined): number =>
  value === undefined || !Number.isInteger(value)
    ? DISCOVERY_MAX_PAGES
    : Math.min(DISCOVERY_MAX_PAGES, Math.max(1, value))

export function createGitHubDiscovery(deps: GitHubDiscoveryDeps): GitHubDiscovery {
  const api = appApiOf(deps.auth)
  const app = api === null ? null : createAppDeps(deps, api)
  const pat: DiscoverySource = { transport: deps.transport, credential: deps.credential }
  return {
    discoverAccessibleOwners: async ({ signal } = {}) =>
      app === null ? discoverPatOwners(pat, signal) : discoverAppOwners(app, signal),
    discoverOwnerRepositories: async (owner, options = {}) => {
      assertOwnerLogin(owner)
      const maxPages = clampPages(options.maxPages)
      return app === null
        ? discoverPatOwnerRepos(pat, owner, maxPages, options.signal)
        : discoverAppOwnerRepos(app, owner, maxPages, options.signal)
    },
    listInstalledRepositories: async (owner, signal) => (app === null ? null : listInstalledRepos(app, owner, signal))
  }
}
