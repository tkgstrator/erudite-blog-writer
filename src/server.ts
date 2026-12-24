import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { type CoreAppDeps, createCoreApp } from '@/http/app'
import { createStaticWebMiddleware } from '@/static-web'

/** Bun/Docker server dependencies: the shared core app deps (minus the runtime tag) plus Bun-only options. */
export interface ServerDeps extends Omit<CoreAppDeps, 'runtime'> {
  /** Listen address for `startServer` (default `0.0.0.0`). */
  readonly hostname?: string | undefined
  /** Built web UI directory (`dist/web`). When set, static files + SPA fallback are served after the API routes. */
  readonly staticWebDir?: string | undefined
}

const BODY_SLACK_BYTES = 65_536

export function createApp(deps: ServerDeps): Hono {
  const core = createCoreApp({ ...deps, runtime: 'docker' })
  if (deps.staticWebDir === undefined) return core

  // Static middleware runs first but never touches /api, /webhooks or /healthz and falls through otherwise.
  const app = new Hono()
  app.use('*', createStaticWebMiddleware(deps.staticWebDir))
  app.route('/', core)
  app.notFound((c) => c.json({ ok: false, error: 'not_found' }, 404))
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse()
    deps.logger.error('unhandled request error', { error, method: c.req.method, path: c.req.path })
    return c.json({ ok: false, error: 'internal_error' }, 500)
  })
  return app
}

export interface RunningServer {
  readonly server: ReturnType<typeof Bun.serve>
  readonly stop: () => Promise<void>
}

export function startServer(deps: ServerDeps): RunningServer {
  const app = createApp(deps)
  // The largest accepted body is either a webhook payload or a draft edit (`PUT /api/drafts/:id/content`).
  const maxBody = Math.max(deps.config.webhook.maxBodyBytes, deps.config.blog.maxDraftFileBytes)
  const server = Bun.serve({
    port: deps.config.port,
    hostname: deps.hostname === undefined ? '0.0.0.0' : deps.hostname,
    maxRequestBodySize: maxBody + BODY_SLACK_BYTES,
    fetch: app.fetch
  })
  deps.logger.info('http server listening', { port: server.port })
  return { server, stop: async () => void (await server.stop()) }
}
