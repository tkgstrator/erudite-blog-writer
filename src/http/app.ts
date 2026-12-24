import { type Context, Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { apiErrorResponse, createApiRoutes } from '@/api/routes'
import type { Clock } from '@/clock'
import type { AppConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import { PolicyUnavailableError } from '@/errors'
import type { GitHubClient } from '@/github/client'
import type { polishDraftMarkdown } from '@/llm/editor-polish'
import type { ModelCatalog } from '@/llm/models'
import type { pingLlmModel } from '@/llm/ping'
import type { Logger } from '@/logger'
import { createWebhookHandler } from '@/webhook/handler'

/** Portable core HTTP app shared by Docker/Bun (`Bun.serve`) and Cloudflare Workers (Durable Object `fetch`). */
export interface CoreAppDeps {
  readonly config: AppConfig
  readonly store: BlogwriterStore
  readonly clock: Clock
  readonly logger: Logger
  readonly runtime: 'docker' | 'cloudflare-workers'
  readonly githubClient?: GitHubClient
  readonly getBlogRepoId?: () => number | undefined
  /** Blog repository visibility from the startup / warmup read (`undefined` while unknown). */
  readonly getBlogRepoPrivate?: () => boolean | undefined
  readonly blogRepoId?: number
  readonly onJobEnqueued?: () => void | Promise<void>
  readonly onDuplicateDelivery?: () => void | Promise<void>
  readonly isShuttingDown?: () => boolean
  readonly webhookTimeoutMs?: number
  /** Test seam for `POST /api/drafts/:id/polish` (defaults to `polishDraftMarkdown`). */
  readonly polishDraft?: typeof polishDraftMarkdown
  /** Shared live model catalog for `GET /api/models` (built lazily per app when omitted). */
  readonly modelCatalog?: ModelCatalog
  /** Test seam for `POST /api/settings/test` (defaults to `pingLlmModel`). */
  readonly pingLlm?: typeof pingLlmModel
}

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 15_000

const TIMED_OUT = Symbol('timed_out')

/** Races `work` against a timer; the timer is always cleared. */
const withTimeout = async <T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
  const timer: { id?: ReturnType<typeof setTimeout> } = {}
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer.id = setTimeout(() => resolve(TIMED_OUT), ms)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer.id)
  }
}

const notFound = (c: Context): Response => c.json({ ok: false, error: 'not_found' }, 404)

const isApiPath = (path: string): boolean => path === '/api' || path.startsWith('/api/')

/** Prefers the live getter; falls back to a getter over the static (legacy) id when one is configured. */
const resolveBlogRepoIdGetter = (deps: CoreAppDeps): (() => number | undefined) | undefined => {
  if (deps.getBlogRepoId !== undefined) return deps.getBlogRepoId
  return deps.blogRepoId === undefined ? undefined : () => deps.blogRepoId
}

/**
 * Mounts `GET /healthz`, `POST /webhooks/github`, the authenticated `/api` surface and JSON 404s for unknown
 * `/webhooks*` and `/api*` paths. Runtime shells may register static/SPA routes AFTER calling this.
 */
export function createCoreApp(deps: CoreAppDeps): Hono {
  const { store, clock, logger } = deps
  const startedAtMs = clock.nowMs()
  const shuttingDown = (): boolean => deps.isShuttingDown?.() === true
  const timeoutMs = deps.webhookTimeoutMs === undefined ? DEFAULT_WEBHOOK_TIMEOUT_MS : deps.webhookTimeoutMs
  const handleWebhook = createWebhookHandler({
    config: deps.config,
    store,
    clock,
    logger,
    blogRepoId: deps.blogRepoId,
    getBlogRepoId: deps.getBlogRepoId,
    onJobEnqueued: deps.onJobEnqueued,
    onDuplicateDelivery: deps.onDuplicateDelivery
  })
  const app = new Hono()

  app.get('/healthz', (c) => {
    if (shuttingDown()) return c.json({ status: 'shutting_down' }, 503)
    try {
      return c.json({ status: 'ok', uptimeMs: clock.nowMs() - startedAtMs, queue: store.getQueueStats() }, 200)
    } catch (error) {
      logger.error('health probe failed', { error })
      return c.json({ status: 'unavailable' }, 503)
    }
  })

  app.post('/webhooks/github', async (c) => {
    if (shuttingDown()) return c.json({ ok: false, error: 'shutting_down' }, 503)
    const response = await withTimeout(handleWebhook(c), timeoutMs)
    if (response === TIMED_OUT) {
      logger.warn('webhook request timed out', { timeoutMs })
      return c.json({ ok: false, error: 'request_timeout' }, 408)
    }
    return response
  })
  app.all('/webhooks', notFound)
  app.all('/webhooks/*', notFound)

  app.route(
    '/',
    createApiRoutes({
      config: deps.config,
      store,
      clock,
      logger,
      runtime: deps.runtime,
      githubClient: deps.githubClient,
      getBlogRepoId: resolveBlogRepoIdGetter(deps),
      getBlogRepoPrivate: deps.getBlogRepoPrivate,
      onJobEnqueued: deps.onJobEnqueued,
      onDuplicateDelivery: deps.onDuplicateDelivery,
      polishDraft: deps.polishDraft,
      modelCatalog: deps.modelCatalog,
      pingLlm: deps.pingLlm
    })
  )

  app.notFound(notFound)
  app.onError((error, c) => {
    if (error instanceof HTTPException) return error.getResponse()
    // The logger redacts secrets; the client only ever sees a stable error code.
    logger.error('unhandled request error', { error, method: c.req.method, path: c.req.path })
    // A webhook whose policy could not be read is answered `503` and never recorded, so a redelivery is processed.
    if (isApiPath(c.req.path) || error instanceof PolicyUnavailableError) return apiErrorResponse(error, c)
    return c.json({ ok: false, error: 'internal_error' }, 500)
  })

  return app
}
