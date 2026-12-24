import { describe, expect, test } from 'bun:test'
import { must } from '@tests/support'
import { APICallError } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { LlmConfig } from '@/config-core'
import { InvariantViolationError } from '@/errors'
import { classifyPingError, PING_PROMPT, pingLlmModel } from '@/llm/ping'

/** `pingLlmModel` runs the real `generateText` path against `MockLanguageModelV4` (strictly offline). */

const NO_KEYS = { openai: undefined, anthropic: undefined, google: undefined, 'openai-compatible': undefined }
const API_KEY = `sk-proj-${'Q7w'.repeat(10)}`
const SHORT_LOOKING_KEY = 'plainkey-0123456789'
const llm = (overrides: Partial<LlmConfig> = {}): LlmConfig => ({
  provider: 'anthropic',
  model: 'claude-test',
  apiKey: API_KEY,
  baseUrl: undefined,
  supportsStructuredOutputs: true,
  temperature: 0.7,
  maxTokens: 4096,
  timeoutMs: 30_000,
  providerApiKeys: { ...NO_KEYS, google: SHORT_LOOKING_KEY },
  providerBaseUrls: NO_KEYS,
  ...overrides
})

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 }
}
const replying = (text: string) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: []
    })
  })
const failing = (error: unknown) =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      throw error
    }
  })

describe('pingLlmModel', () => {
  test('success: same request path as real jobs (effort providerOptions, maxRetries 0, small budget)', async () => {
    const model = replying(`  OK!\n\n  my key is ${API_KEY} and ${SHORT_LOOKING_KEY}  ${'x'.repeat(200)}`)
    const result = await pingLlmModel(llm({ effort: 'high' }), { createModelImpl: () => model })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected success')
    expect(result.replyPreview.startsWith('OK! my key is [REDACTED_SECRET] and [REDACTED_SECRET]')).toBe(true)
    expect(result.replyPreview.length).toBeLessThanOrEqual(80)
    expect(result.replyPreview).not.toContain(API_KEY)
    expect(result.replyPreview).not.toContain(SHORT_LOOKING_KEY)
    const call = must(model.doGenerateCalls[0], 'call')
    expect(call.providerOptions).toEqual({ anthropic: { effort: 'high' } })
    expect(call.maxOutputTokens).toBe(32)
    expect(call.temperature).toBe(0)
    expect(JSON.stringify(call.prompt)).toContain(PING_PROMPT)
    expect(model.doGenerateCalls).toHaveLength(1)
  })

  test('no effort => no providerOptions; createLlmModel receives the resolved config', async () => {
    const model = replying('OK')
    const seen: LlmConfig[] = []
    const config = llm()
    const result = await pingLlmModel(config, {
      createModelImpl: (value) => {
        seen.push(value)
        return model
      }
    })
    expect(result).toEqual({ ok: true, replyPreview: 'OK' })
    expect(seen).toEqual([config])
    expect(must(model.doGenerateCalls[0], 'call').providerOptions).toBeUndefined()
  })

  test('HTTP status errors are classified as http_<status> with secrets redacted', async () => {
    const error = new APICallError({
      message: `Invalid x-api-key ${API_KEY} (Authorization: Bearer ${API_KEY}) via https://user:pw@proxy.example/v1 ${SHORT_LOOKING_KEY}`,
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode: 401,
      isRetryable: false
    })
    const result = await pingLlmModel(llm(), { createModelImpl: () => failing(error) })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(result.errorCode).toBe('http_401')
    expect(result.errorMessage).not.toContain(API_KEY)
    expect(result.errorMessage).not.toContain(SHORT_LOOKING_KEY)
    expect(result.errorMessage).not.toContain('user:pw')
    expect(result.errorMessage).toContain('[REDACTED_SECRET]')
    expect(result.errorMessage.length).toBeLessThanOrEqual(240)
  })

  test('long upstream messages are capped at 240 characters', async () => {
    const result = await pingLlmModel(llm(), { createModelImpl: () => failing(new Error('e'.repeat(1000))) })
    if (result.ok) throw new Error('expected failure')
    expect(result).toMatchObject({ errorCode: 'llm_error' })
    expect(result.errorMessage).toHaveLength(240)
  })

  test('timeout: the request is aborted after min(timeoutMs, 20s) and classified as timeout', async () => {
    const hanging = new MockLanguageModelV4({
      doGenerate: (options) =>
        new Promise((_resolve, reject) => {
          options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason))
        })
    })
    const result = await pingLlmModel(llm({ timeoutMs: 20 }), { createModelImpl: () => hanging })
    expect(result).toMatchObject({ ok: false, errorCode: 'timeout' })
  })

  test('caller abort signal is forwarded', async () => {
    const controller = new AbortController()
    const seen: (AbortSignal | undefined)[] = []
    const hanging = new MockLanguageModelV4({
      doGenerate: (options) => {
        seen.push(options.abortSignal)
        return new Promise((_resolve, reject) => {
          options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason))
          controller.abort()
        })
      }
    })
    const result = await pingLlmModel(llm(), { signal: controller.signal, createModelImpl: () => hanging })
    expect(result).toMatchObject({ ok: false, errorCode: 'timeout' })
    expect(must(seen[0], 'signal').aborted).toBe(true)
  })

  test('model construction failures never throw (blogwriter error codes are kept)', async () => {
    const result = await pingLlmModel(llm(), {
      createModelImpl: () => {
        throw new InvariantViolationError('openai-compatible provider requires a base URL')
      }
    })
    expect(result).toMatchObject({ ok: false, errorCode: 'INVARIANT_VIOLATION' })
  })
})

describe('classifyPingError', () => {
  test('maps status / abort / blogwriter / unknown errors to short codes', () => {
    expect(classifyPingError({ statusCode: 503 }, false)).toBe('http_503')
    expect(classifyPingError({ statusCode: '503' }, false)).toBe('llm_error')
    expect(classifyPingError(new DOMException('t', 'TimeoutError'), false)).toBe('timeout')
    expect(classifyPingError(new Error('x'), true)).toBe('timeout')
    expect(classifyPingError('boom', false)).toBe('llm_error')
  })
})
