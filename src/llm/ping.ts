import { generateText } from 'ai'
import type { LlmConfig } from '@/config-core'
import { isBlogwriterError } from '@/errors'
import { buildProviderOptions, createLlmModel } from '@/llm/provider'
import { REDACTED, redactSecrets } from '@/security/redact'

/**
 * One-shot LLM connectivity probe for `POST /api/settings/test`. Runtime-portable (Bun + Workers). Uses the exact
 * model/provider-options path real jobs use; never throws and never echoes credentials.
 */

export type PingLlmResult =
  | { readonly ok: true; readonly replyPreview: string }
  | { readonly ok: false; readonly errorCode: string; readonly errorMessage: string }

export interface PingLlmOptions {
  readonly signal?: AbortSignal | undefined
  readonly generateTextImpl?: typeof generateText | undefined
  readonly createModelImpl?: typeof createLlmModel | undefined
}

export const PING_PROMPT = 'Reply with OK.'
export const PING_MAX_TIMEOUT_MS = 20_000
export const MAX_REPLY_PREVIEW_CHARS = 80
export const MAX_ERROR_MESSAGE_CHARS = 240
/** Literal key values shorter than this are not substituted (too likely to collide with ordinary words). */
const MIN_LITERAL_KEY_LENGTH = 8
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** Every configured credential value (the resolved key plus each env provider key). */
const knownSecrets = (llm: LlmConfig): readonly string[] =>
  [llm.apiKey, ...Object.values(llm.providerApiKeys)].filter(
    (value): value is string => typeof value === 'string' && value.length >= MIN_LITERAL_KEY_LENGTH
  )

/** Pattern-based redaction, URL userinfo stripping and literal substitution of the configured keys. */
export function redactPingText(text: string, llm: LlmConfig): string {
  const patterned = redactSecrets(text).replace(URL_USERINFO, (_m, scheme: string) => `${scheme}${REDACTED}@`)
  return knownSecrets(llm).reduce((acc, secret) => acc.replaceAll(secret, REDACTED), patterned)
}

const numericStatus = (error: unknown): number | undefined => {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined
  const status = error.statusCode
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined
}

const isAbortLike = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')

/** Short, stable error code: `http_<status>`, `timeout`, the blogwriter error code, or `llm_error`. */
export function classifyPingError(error: unknown, timedOut: boolean): string {
  const status = numericStatus(error)
  if (status !== undefined) return `http_${status}`
  if (timedOut || isAbortLike(error)) return 'timeout'
  if (isBlogwriterError(error)) return error.code
  return 'llm_error'
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : 'unknown error'
}

const safeMessage = (error: unknown, llm: LlmConfig): string => {
  const text = collapse(redactPingText(messageOf(error), llm)).slice(0, MAX_ERROR_MESSAGE_CHARS)
  return text === '' ? 'request failed' : text
}

export async function pingLlmModel(llm: LlmConfig, options: PingLlmOptions = {}): Promise<PingLlmResult> {
  const generate = options.generateTextImpl === undefined ? generateText : options.generateTextImpl
  const createModel = options.createModelImpl === undefined ? createLlmModel : options.createModelImpl
  const timeoutSignal = AbortSignal.timeout(Math.min(llm.timeoutMs, PING_MAX_TIMEOUT_MS))
  const abortSignal = options.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, options.signal])
  try {
    const model = createModel(llm)
    const providerOptions = buildProviderOptions(llm)
    const result = await generate({
      model,
      prompt: PING_PROMPT,
      maxRetries: 0,
      maxOutputTokens: 32,
      temperature: 0,
      abortSignal,
      ...(providerOptions === undefined ? {} : { providerOptions })
    })
    const replyPreview = collapse(redactPingText(result.text, llm)).slice(0, MAX_REPLY_PREVIEW_CHARS)
    return { ok: true, replyPreview }
  } catch (error) {
    return {
      ok: false,
      errorCode: classifyPingError(error, timeoutSignal.aborted),
      errorMessage: safeMessage(error, llm)
    }
  }
}
