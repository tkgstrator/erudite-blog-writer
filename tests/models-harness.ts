import { createManualClock, type ManualClock } from '@/clock'
import type { LlmProviderName, ProviderKeyMap } from '@/config-llm'
import type { FetchLike } from '@/llm/models'
import { createLogger, type Logger } from '@/logger'
import type { LogLevel } from '@/types'

/** Offline fixtures for live model discovery: a scripted fake `fetch`, env-like credentials and a capturing logger. */

export interface FetchCall {
  readonly url: string
  readonly headers: Record<string, string>
}

export type FakeRoute = (url: string) => Response | Promise<Response>

export interface FakeFetch {
  readonly impl: FetchLike
  readonly calls: FetchCall[]
}

const headersOf = (init: RequestInit | undefined): Record<string, string> =>
  init === undefined || init.headers === undefined ? {} : Object.fromEntries(new Headers(init.headers).entries())

export function fakeFetch(route: FakeRoute): FakeFetch {
  const calls: FetchCall[] = []
  const impl: FetchLike = async (input, init) => {
    calls.push({ url: input, headers: headersOf(init) })
    return route(input)
  }
  return { impl, calls }
}

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export const htmlResponse = (status = 200): Response =>
  new Response('<!doctype html><html><body>gateway console</body></html>', {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  })

export const openAiList = (...ids: string[]): Response =>
  jsonResponse({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) })

type PartialKeys = Partial<Record<LlmProviderName, string>>

const keyMap = (values: PartialKeys): ProviderKeyMap => ({
  openai: values.openai,
  anthropic: values.anthropic,
  google: values.google,
  'openai-compatible': values['openai-compatible']
})

export const modelsConfig = (keys: PartialKeys = {}, baseUrls: PartialKeys = {}) => ({
  llm: { providerApiKeys: keyMap(keys), providerBaseUrls: keyMap(baseUrls) }
})

export interface CapturedLogs {
  readonly logger: Logger
  readonly lines: { readonly level: LogLevel; readonly line: string }[]
}

export function captureLogs(clock: ManualClock = createManualClock(0)): CapturedLogs {
  const lines: { level: LogLevel; line: string }[] = []
  const logger = createLogger('debug', clock, (level, line) => {
    lines.push({ level, line })
  })
  return { logger, lines }
}

/** A deferred promise for single-flight tests. */
export function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  const box: { resolve: (value: T) => void } = { resolve: () => undefined }
  const promise = new Promise<T>((resolve) => {
    box.resolve = resolve
  })
  return { promise, resolve: (value) => box.resolve(value) }
}
