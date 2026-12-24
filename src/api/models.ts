import type { Hono } from 'hono'
import type { ApiDeps } from '@/api/routes'
import { createModelCatalog, type ModelCatalog } from '@/llm/models'

const isRefresh = (value: string | undefined): boolean => value === 'true' || value === '1'

/**
 * `GET /api/models[?refresh=true|1]`: live model discovery over the env-configured providers. Lazily builds a per-app
 * catalog when the runtime did not inject one, so every app instance serves the route.
 */
export function registerModelRoutes(api: Hono, deps: ApiDeps): void {
  const holder: { catalog: ModelCatalog | undefined } = { catalog: deps.modelCatalog }
  const catalog = (): ModelCatalog => {
    if (holder.catalog === undefined) {
      holder.catalog = createModelCatalog({ config: deps.config, clock: deps.clock, logger: deps.logger })
    }
    return holder.catalog
  }

  api.get('/api/models', async (c) => {
    const snapshot = await catalog().getSnapshot({ refresh: isRefresh(c.req.query('refresh')) })
    return c.json(
      { ok: true, models: snapshot.models, providers: snapshot.providers, fetchedAtMs: snapshot.fetchedAtMs },
      200,
      { 'Cache-Control': 'no-store' }
    )
  })
}
