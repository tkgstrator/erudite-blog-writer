import { createPipelineHarness, type PipelineHarness } from '@tests/pipeline-harness'
import { record } from '@tests/support'
import type { GitHubClient } from '@/github/client-types'
import { createCoreApp } from '@/http/app'
import type { polishDraftMarkdown } from '@/llm/editor-polish'
import type { ModelCatalog } from '@/llm/models'
import type { pingLlmModel } from '@/llm/ping'
import { createNoopLogger } from '@/logger'
import type { DraftLifecycleRecord } from '@/types'

/** Shared fixture for the admin REST API tests (core app + in-memory store + stateful fake GitHub). */

export const ADMIN_TOKEN = 'admin-token-for-tests-0123456789abcdef'
export const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` } as const

/** Parsed JSON response body (asserted structurally with `toMatchObject` / `toEqual`). */
// biome-ignore lint/suspicious/noExplicitAny: response payloads are checked structurally by the tests.
export type JsonBody = Record<string, any>

export interface ApiHarness {
  readonly h: PipelineHarness
  readonly app: ReturnType<typeof createCoreApp>
  readonly wakes: { enqueued: number; duplicate: number }
  readonly call: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>
  readonly json: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: JsonBody }>
}

export interface ApiHarnessOptions {
  readonly env?: Record<string, string>
  readonly blogRepoId?: number
  readonly blogRepoPrivate?: boolean
  /** Replaces the GitHub client built from the fake (e.g. to add the commit API). */
  readonly githubClient?: (h: PipelineHarness) => GitHubClient
  readonly polishDraft?: typeof polishDraftMarkdown
  readonly modelCatalog?: ModelCatalog
  readonly pingLlm?: typeof pingLlmModel
}

export function createApiHarness(options: ApiHarnessOptions = {}): ApiHarness {
  const h = createPipelineHarness({ ADMIN_API_TOKEN: ADMIN_TOKEN, ...options.env })
  const wakes = { enqueued: 0, duplicate: 0 }
  const app = createCoreApp({
    config: h.config,
    store: h.store,
    clock: h.clock,
    logger: createNoopLogger(),
    runtime: 'docker',
    githubClient: options.githubClient === undefined ? h.gh.client() : options.githubClient(h),
    blogRepoId: options.blogRepoId,
    getBlogRepoPrivate: () => options.blogRepoPrivate,
    polishDraft: options.polishDraft,
    modelCatalog: options.modelCatalog,
    pingLlm: options.pingLlm,
    onJobEnqueued: () => {
      wakes.enqueued += 1
    },
    onDuplicateDelivery: () => {
      wakes.duplicate += 1
    }
  })
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = AUTH) => {
    const init: RequestInit = { method, headers: { ...headers } }
    if (body !== undefined) {
      init.body = typeof body === 'string' ? body : JSON.stringify(body)
      init.headers = { 'content-type': 'application/json', ...headers }
    }
    return Promise.resolve(app.request(`http://localhost${path}`, init))
  }
  const json = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body)
    const parsed: JsonBody = record(await res.json(), 'response body')
    return { status: res.status, body: parsed }
  }
  return { h, app, wakes, call, json }
}

export interface DraftFixture extends ApiHarness {
  readonly lifecycle: DraftLifecycleRecord
  readonly prNumber: number
  readonly head: () => string
  readonly file: (oid?: string) => string | undefined
  /** Replaces the whole draft file through a "human" commit and returns the new head OID. */
  readonly humanWrite: (content: string) => string
  readonly setState: (state: string) => void
}

/** Runs one real pipeline job so an `active` draft lifecycle with an open blog PR exists. */
export async function createDraftFixture(options: ApiHarnessOptions = {}): Promise<DraftFixture> {
  const api = createApiHarness(options)
  const { h } = api
  h.enqueue(1)
  const job = await h.run()
  if (job.status !== 'completed') throw new Error(`fixture job did not complete: ${job.lastErrorMessage}`)
  const [lifecycle] = h.store.listAllLifecycles(['active'])
  if (lifecycle === undefined || lifecycle.prNumber === null) throw new Error('fixture lifecycle missing')
  const head = () => h.gh.head(lifecycle.branchName)
  return {
    ...api,
    lifecycle,
    prNumber: lifecycle.prNumber,
    head,
    file: (oid = head()) => h.gh.fileAt(oid, lifecycle.filePath),
    humanWrite: (content) => h.gh.humanCommit(lifecycle.branchName, lifecycle.filePath, () => content),
    setState: (state) => {
      h.store.driver.run('UPDATE draft_lifecycles SET lifecycle_state = :state WHERE id = :id', {
        state,
        id: lifecycle.id
      })
    }
  }
}
