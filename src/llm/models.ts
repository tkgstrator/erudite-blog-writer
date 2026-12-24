import type { Clock } from '@/clock'
import {
  type DiscoveredModel,
  type FetchLike,
  MODEL_PROVIDERS,
  type ProbeCredentials,
  type ProviderModelsStatus,
  probeProvider
} from '@/llm/models-probe'
import type { Logger } from '@/logger'

export {
  classifyModelHarness,
  type DiscoveredModel,
  type FetchLike,
  type ProviderModelsStatus
} from '@/llm/models-probe'

export interface ModelsSnapshot {
  readonly models: readonly DiscoveredModel[]
  readonly providers: readonly ProviderModelsStatus[]
  readonly fetchedAtMs: number | null
}

export interface ModelCatalog {
  getSnapshot(options?: { readonly refresh?: boolean; readonly signal?: AbortSignal }): Promise<ModelsSnapshot>
  warm(): void
}

export interface ModelCatalogDeps {
  /** Only the env-derived credentials are read (never runtime settings). */
  readonly config: { readonly llm: ProbeCredentials }
  readonly clock: Clock
  readonly logger: Logger
  readonly fetchImpl?: FetchLike | undefined
  readonly ttlMs?: number | undefined
}

export const DEFAULT_MODELS_TTL_MS = 5 * 60 * 1000

interface InFlight {
  readonly promise: Promise<ModelsSnapshot>
  readonly refresh: boolean
}

const defaultFetch: FetchLike = (input, init) => globalThis.fetch(input, init)

/**
 * Live model catalog: single-flight + TTL cache over env-only provider probes. Probes never reject (fail-open per
 * provider), so `getSnapshot` only rejects on programming errors; `warm()` swallows and logs everything.
 */
export function createModelCatalog(deps: ModelCatalogDeps): ModelCatalog {
  const fetchImpl = deps.fetchImpl === undefined ? defaultFetch : deps.fetchImpl
  const ttlMs = deps.ttlMs === undefined ? DEFAULT_MODELS_TTL_MS : deps.ttlMs
  const creds: ProbeCredentials = {
    providerApiKeys: deps.config.llm.providerApiKeys,
    providerBaseUrls: deps.config.llm.providerBaseUrls
  }
  const state: { snapshot: ModelsSnapshot | null; inflight: InFlight | null; started: number; applied: number } = {
    snapshot: null,
    inflight: null,
    started: 0,
    applied: 0
  }

  const fetchSnapshot = async (signal: AbortSignal | undefined): Promise<ModelsSnapshot> => {
    const results = await Promise.all(MODEL_PROVIDERS.map((p) => probeProvider(fetchImpl, p, creds, signal)))
    return {
      models: results.flatMap((result) => result.models),
      providers: results.map((result) => result.status),
      fetchedAtMs: deps.clock.nowMs()
    }
  }

  const start = (refresh: boolean, signal: AbortSignal | undefined): Promise<ModelsSnapshot> => {
    state.started += 1
    const generation = state.started
    const promise = fetchSnapshot(signal)
      .then((snapshot) => {
        // A probe cut short by the caller's own abort is returned to that caller but never cached.
        const aborted = signal?.aborted === true
        if (!aborted && generation > state.applied) {
          state.snapshot = snapshot
          state.applied = generation
        }
        return snapshot
      })
      .finally(() => {
        if (state.inflight?.promise === promise) state.inflight = null
      })
    state.inflight = { promise, refresh }
    return promise
  }

  const getSnapshot: ModelCatalog['getSnapshot'] = (options = {}) => {
    const refresh = options.refresh === true
    const cached = state.snapshot
    if (!refresh && cached !== null && cached.fetchedAtMs !== null) {
      if (deps.clock.nowMs() - cached.fetchedAtMs < ttlMs) return Promise.resolve(cached)
    }
    const active = state.inflight
    if (active !== null && (!refresh || active.refresh)) return active.promise
    return start(refresh, options.signal)
  }

  const warm = (): void => {
    // `Promise.resolve().then` also turns a synchronous throw into a logged rejection: warm() never throws.
    Promise.resolve()
      .then(() => getSnapshot())
      .then((snapshot) => {
        const providers = Object.fromEntries(
          snapshot.providers.map((p) => [
            p.provider,
            p.status === 'error' ? `error:${p.error}` : `${p.status}:${p.count}`
          ])
        )
        const failed = snapshot.providers.filter((p) => p.status === 'error')
        if (failed.length > 0) deps.logger.warn('models catalog warmed with provider errors', { providers })
        else deps.logger.info('models catalog warmed', { providers, total: snapshot.models.length })
      })
      .catch((error: unknown) => deps.logger.warn('models catalog warmup failed', { error }))
  }

  return { getSnapshot, warm }
}
