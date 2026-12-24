import { BlogwriterCoordinator } from '@/cloudflare/coordinator'
import { COORDINATOR_NAME, isCoordinatorPath, type WorkerEnv } from '@/cloudflare/env'

// Wrangler resolves the Durable Object class binding from the entry module's exports.
export { BlogwriterCoordinator }

/**
 * Thin Workers router. Dynamic routes (`/webhooks*`, `/api*`, `/healthz`; see `run_worker_first`) go to the single
 * global SQLite Durable Object; everything else is served by Workers Static Assets (SPA) when bound.
 */
const handler: ExportedHandler<WorkerEnv> = {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (isCoordinatorPath(pathname)) {
      const stub = env.BLOGWRITER_COORDINATOR.get(env.BLOGWRITER_COORDINATOR.idFromName(COORDINATOR_NAME))
      return stub.fetch(request)
    }
    if (env.ASSETS !== undefined) return env.ASSETS.fetch(request)
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }
}

export default handler
