import type { Context } from 'hono'
import type { Clock } from '@/clock'
import type { AppConfig } from '@/config-core'
import type { BlogwriterStore } from '@/db/store'
import type { Logger } from '@/logger'
import { PayloadTooLargeError, readBodyWithLimit, verifyGitHubSignature } from '@/security/hmac'
import { resolveEffectiveRepoPolicy } from '@/settings/repo-policy'
import type { EnqueueResult } from '@/types'
import { ignoreReason, type PullRequestEvent, PullRequestEventSchema } from '@/webhook/payload'

export interface WebhookHandlerDeps {
  readonly config: AppConfig
  readonly store: BlogwriterStore
  readonly clock: Clock
  readonly logger: Logger
  /** Static blog repository numeric id (legacy; prefer {@link WebhookHandlerDeps.getBlogRepoId}). */
  readonly blogRepoId?: number | undefined
  /** Live blog repository id for the self-loop guard; evaluated per request (e.g. after async warmup). */
  readonly getBlogRepoId?: (() => number | undefined) | undefined
  /** Wakes the worker right after a new job was persisted. Awaited before `202`; a rejection fails the request. */
  readonly onJobEnqueued?: (() => void | Promise<void>) | undefined
  /** Awaited on duplicate deliveries so a runtime can heal wakeup scheduling (e.g. a missing DO alarm). */
  readonly onDuplicateDelivery?: (() => void | Promise<void>) | undefined
}

const DELIVERY_ID_PATTERN = /^[\x21-\x7e]{1,128}$/
const EVENT_NAME_PATTERN = /^[a-z_]{1,64}$/
const JSON_CONTENT_TYPE = /^application\/json\s*(?:;.*)?$/i

const decodeJson = (raw: Uint8Array): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) }
  } catch {
    return { ok: false }
  }
}

const headerOrEmpty = (headers: Headers, name: string): string => {
  const value = headers.get(name)
  return value === null ? '' : value
}

/** Source columns recorded for an ignored delivery (all `null` when the payload was not a parsed PR event). */
const ignoredSource = (pr: PullRequestEvent | undefined) => {
  if (pr === undefined) return { sourceRepoId: null, sourceRepoFullName: null, prNumber: null, mergeCommitSha: null }
  const sha = pr.pull_request.merge_commit_sha
  return {
    sourceRepoId: pr.repository.id,
    sourceRepoFullName: pr.repository.full_name,
    prNumber: pr.pull_request.number,
    mergeCommitSha: sha === undefined || sha === null ? null : sha
  }
}

/** Builds the `POST /webhooks/github` handler. Performs no outbound network calls. */
export function createWebhookHandler(deps: WebhookHandlerDeps): (c: Context) => Promise<Response> {
  const { config, store, clock, logger } = deps
  const blogFullName = `${config.blog.owner}/${config.blog.repo}`.toLowerCase()
  const liveBlogRepoId = (): number | undefined => {
    const live = deps.getBlogRepoId === undefined ? undefined : deps.getBlogRepoId()
    return live === undefined ? deps.blogRepoId : live
  }

  const ignored = async (
    c: Context,
    deliveryId: string,
    event: string,
    reason: string,
    pr?: PullRequestEvent
  ): Promise<Response> => {
    const result = store.enqueueWebhookDelivery({
      kind: 'ignored',
      deliveryId,
      event,
      receivedAtMs: clock.nowMs(),
      reason,
      ...ignoredSource(pr)
    })
    logger.debug('webhook ignored', { deliveryId, event, reason })
    if (result.kind === 'duplicate') {
      await deps.onDuplicateDelivery?.()
      return c.json({ ok: true, status: 'duplicate', reason: result.reason }, 200)
    }
    return c.json({ ok: true, status: 'ignored', reason }, 200)
  }

  const enqueue = async (c: Context, deliveryId: string, pr: PullRequestEvent): Promise<Response> => {
    const { pull_request: pull, repository } = pr
    const result: EnqueueResult = store.enqueueWebhookDelivery({
      kind: 'accepted',
      deliveryId,
      event: 'pull_request',
      receivedAtMs: clock.nowMs(),
      job: {
        sourceRepoId: repository.id,
        sourceRepoFullName: repository.full_name,
        prNumber: pull.number,
        mergeCommitSha: String(pull.merge_commit_sha),
        prTitle: pull.title,
        prUrl: `https://github.com/${repository.full_name}/pull/${pull.number}`,
        baseBranch: pull.base.ref,
        mergedAtMs: Date.parse(String(pull.merged_at))
      }
    })
    if (result.kind === 'accepted') {
      logger.info('webhook accepted', { deliveryId, repo: repository.full_name, pr: pull.number, jobId: result.jobId })
      await deps.onJobEnqueued?.()
      return c.json({ ok: true, status: 'accepted', jobId: result.jobId }, 202)
    }
    logger.info('webhook duplicate', { deliveryId, repo: repository.full_name, pr: pull.number, reason: result.reason })
    await deps.onDuplicateDelivery?.()
    return c.json({ ok: true, status: 'duplicate', reason: result.reason }, 200)
  }

  return async (c) => {
    const request = c.req.raw
    if (!JSON_CONTENT_TYPE.test(headerOrEmpty(request.headers, 'content-type'))) {
      return c.json({ ok: false, error: 'unsupported_media_type' }, 415)
    }
    const raw = await readBodyWithLimit(request, config.webhook.maxBodyBytes).catch((error: unknown) => {
      if (error instanceof PayloadTooLargeError) return null
      throw error
    })
    if (raw === null) return c.json({ ok: false, error: 'payload_too_large' }, 413)
    if (!verifyGitHubSignature(raw, request.headers.get('x-hub-signature-256'), config.webhook.secret)) {
      return c.json({ ok: false, error: 'invalid_signature' }, 401)
    }
    const event = headerOrEmpty(request.headers, 'x-github-event').trim()
    const deliveryId = headerOrEmpty(request.headers, 'x-github-delivery').trim()
    if (!EVENT_NAME_PATTERN.test(event) || !DELIVERY_ID_PATTERN.test(deliveryId)) {
      return c.json({ ok: false, error: 'missing_or_invalid_headers' }, 400)
    }
    const json = decodeJson(raw)
    if (!json.ok) return c.json({ ok: false, error: 'invalid_json' }, 400)
    if (event === 'ping') return c.json({ ok: true, event: 'ping' }, 200)
    if (event !== 'pull_request') return ignored(c, deliveryId, event, 'unsupported_event')

    const parsed = PullRequestEventSchema.safeParse(json.value)
    if (!parsed.success) return c.json({ ok: false, error: 'invalid_payload' }, 400)
    // Resolved per delivery, so a policy saved in the Web UI applies to the very next webhook. A storage failure
    // escapes (`503 policy_unavailable`) before the delivery is recorded; it must not be acknowledged as ignored.
    const repoPolicy = resolveEffectiveRepoPolicy(config, store, logger)
    const reason = ignoreReason(config, parsed.data, { blogRepoId: liveBlogRepoId() }, blogFullName, repoPolicy)
    return reason === null ? enqueue(c, deliveryId, parsed.data) : ignored(c, deliveryId, event, reason, parsed.data)
  }
}
