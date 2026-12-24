import { describe, expect, test } from 'bun:test'
import { captureLogs, fakeFetch, htmlResponse, jsonResponse, modelsConfig, openAiList } from '@tests/models-harness'
import { createManualClock } from '@/clock'
import { classifyModelHarness, createModelCatalog, type FetchLike } from '@/llm/models'
import { MAX_MODELS_BODY_BYTES, openAiModelCandidates } from '@/llm/models-probe'

const T0 = 1_796_860_800_000

const catalogFor = (impl: FetchLike, config = modelsConfig()) =>
  createModelCatalog({ config, clock: createManualClock(T0), logger: captureLogs().logger, fetchImpl: impl })

describe('openAiModelCandidates', () => {
  test('root gateways try /v1/models first; versioned bases never duplicate /v1', () => {
    expect(openAiModelCandidates('https://gw.example/')).toEqual([
      'https://gw.example/v1/models',
      'https://gw.example/models'
    ])
    expect(openAiModelCandidates('https://gw.example/v1/')).toEqual(['https://gw.example/v1/models'])
    expect(openAiModelCandidates('https://gw.example/api')).toEqual([
      'https://gw.example/api/models',
      'https://gw.example/api/v1/models'
    ])
    expect(openAiModelCandidates('ftp://gw.example')).toBeNull()
    expect(openAiModelCandidates('not a url')).toBeNull()
  })
})

describe('classifyModelHarness', () => {
  test('classifies by model family, then by provider', () => {
    expect(classifyModelHarness('Claude-Opus-5-6', 'openai')).toBe('claude-code')
    expect(classifyModelHarness('gpt-6.3-astra', 'openai-compatible')).toBe('codex')
    expect(classifyModelHarness('o3-mini', 'anthropic')).toBe('codex')
    expect(classifyModelHarness('my-codex-tune', 'google')).toBe('codex')
    expect(classifyModelHarness('gemma-4', 'openai')).toBe('antigravity')
    expect(classifyModelHarness('deepseek-v4', 'anthropic')).toBe('claude-code')
    expect(classifyModelHarness('deepseek-v4', 'openai')).toBe('codex')
    expect(classifyModelHarness('deepseek-v4', 'google')).toBe('antigravity')
    expect(classifyModelHarness('deepseek-v4', 'openai-compatible')).toBe('custom')
  })
})

describe('model discovery probes', () => {
  test('unconfigured providers make zero network calls', async () => {
    const fake = fakeFetch(() => openAiList('never'))
    const snapshot = await catalogFor(fake.impl).getSnapshot()
    expect(fake.calls).toHaveLength(0)
    expect(snapshot.models).toEqual([])
    expect(snapshot.providers.map((p) => [p.provider, p.status, p.count])).toEqual([
      ['openai', 'unconfigured', 0],
      ['anthropic', 'unconfigured', 0],
      ['google', 'unconfigured', 0],
      ['openai-compatible', 'unconfigured', 0]
    ])
  })

  test('multi-family gateway: harness follows the model family, provider stays the gateway', async () => {
    const fake = fakeFetch((url) =>
      url === 'https://gw.example/v1/models'
        ? openAiList('claude-opus-5-6', 'gpt-6.3-astra', 'gemini-4-neon', 'deepseek-v4', 'gpt-6.3-astra', '  ', '')
        : jsonResponse({}, 404)
    )
    const config = modelsConfig({ 'openai-compatible': 'gw-key' }, { 'openai-compatible': 'https://gw.example/' })
    const snapshot = await catalogFor(fake.impl, config).getSnapshot()
    expect(fake.calls.map((c) => c.url)).toEqual(['https://gw.example/v1/models'])
    expect(fake.calls[0]?.headers).toMatchObject({
      accept: 'application/json',
      'user-agent': 'blogwriter/0.1',
      authorization: 'Bearer gw-key'
    })
    expect(snapshot.models).toEqual([
      { id: 'claude-opus-5-6', provider: 'openai-compatible', harness: 'claude-code' },
      { id: 'gpt-6.3-astra', provider: 'openai-compatible', harness: 'codex' },
      { id: 'gemini-4-neon', provider: 'openai-compatible', harness: 'antigravity' },
      { id: 'deepseek-v4', provider: 'openai-compatible', harness: 'custom' }
    ])
    expect(snapshot.providers[3]).toEqual({ provider: 'openai-compatible', status: 'ok', count: 4 })
  })

  test('root gateway falls back from /v1/models to /models; keyless gateways send no Authorization', async () => {
    const fake = fakeFetch((url) => (url.endsWith('/v1/models') ? jsonResponse({}, 404) : openAiList('local-llm')))
    const config = modelsConfig({ 'openai-compatible': '' }, { 'openai-compatible': 'http://localhost:11434' })
    const snapshot = await catalogFor(fake.impl, config).getSnapshot()
    expect(fake.calls.map((c) => c.url)).toEqual(['http://localhost:11434/v1/models', 'http://localhost:11434/models'])
    expect(fake.calls.every((c) => c.headers.authorization === undefined)).toBe(true)
    expect(snapshot.models).toEqual([{ id: 'local-llm', provider: 'openai-compatible', harness: 'custom' }])
  })

  test('an HTML /models answer on a path-prefixed gateway falls back to /v1/models (top-level array)', async () => {
    const fake = fakeFetch((url) => (url.endsWith('/api/models') ? htmlResponse() : jsonResponse([{ id: 'gpt-x' }])))
    const config = modelsConfig({ openai: 'sk-openai' }, { openai: 'https://proxy.example/api' })
    const snapshot = await catalogFor(fake.impl, config).getSnapshot()
    expect(fake.calls.map((c) => c.url)).toEqual([
      'https://proxy.example/api/models',
      'https://proxy.example/api/v1/models'
    ])
    expect(snapshot.models).toEqual([{ id: 'gpt-x', provider: 'openai', harness: 'codex' }])
  })

  test('openai defaults to api.openai.com/v1/models with a Bearer key', async () => {
    const fake = fakeFetch(() => openAiList('gpt-6.3-astra', 'text-embedding-4'))
    const snapshot = await catalogFor(fake.impl, modelsConfig({ openai: 'sk-openai' })).getSnapshot()
    expect(fake.calls.map((c) => c.url)).toEqual(['https://api.openai.com/v1/models'])
    expect(fake.calls[0]?.headers.authorization).toBe('Bearer sk-openai')
    expect(snapshot.models.map((m) => [m.id, m.harness])).toEqual([
      ['gpt-6.3-astra', 'codex'],
      ['text-embedding-4', 'codex']
    ])
  })

  test('anthropic uses x-api-key + anthropic-version and never a Bearer header', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ id: 'claude-opus-5-6' }, { id: 'mystery-model' }] }))
    const snapshot = await catalogFor(fake.impl, modelsConfig({ anthropic: 'sk-ant-key' })).getSnapshot()
    expect(fake.calls[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000')
    expect(fake.calls[0]?.headers).toMatchObject({ 'x-api-key': 'sk-ant-key', 'anthropic-version': '2023-06-01' })
    expect(fake.calls[0]?.headers.authorization).toBeUndefined()
    expect(snapshot.models.map((m) => m.harness)).toEqual(['claude-code', 'claude-code'])
  })

  test('anthropic base already ending in /v1 is not doubled', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [] }))
    await catalogFor(fake.impl, modelsConfig({ anthropic: 'k' }, { anthropic: 'https://a.example/v1/' })).getSnapshot()
    expect(fake.calls[0]?.url).toBe('https://a.example/v1/models?limit=1000')
  })

  test('google sends x-goog-api-key (never in the URL) and strips the models/ prefix', async () => {
    const fake = fakeFetch(() =>
      jsonResponse({ models: [{ name: 'models/gemini-4-neon' }, { name: 'models/gemini-4-neon' }, { name: 'x' }, {}] })
    )
    const snapshot = await catalogFor(fake.impl, modelsConfig({ google: 'AIza-google-key' })).getSnapshot()
    const call = fake.calls[0]
    expect(call?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000')
    expect(call?.url).not.toContain('AIza-google-key')
    expect(call?.url).not.toContain('key=')
    expect(call?.headers['x-goog-api-key']).toBe('AIza-google-key')
    expect(snapshot.models).toEqual([
      { id: 'gemini-4-neon', provider: 'google', harness: 'antigravity' },
      { id: 'x', provider: 'google', harness: 'antigravity' }
    ])
  })

  test('ids are trimmed, length-capped and capped at 500 per provider', async () => {
    const ids = Array.from({ length: 600 }, (_, i) => ` m-${i} `)
    const fake = fakeFetch(() => openAiList(...ids, 'x'.repeat(201)))
    const snapshot = await catalogFor(fake.impl, modelsConfig({ openai: 'k' })).getSnapshot()
    expect(snapshot.models).toHaveLength(500)
    expect(snapshot.models[0]?.id).toBe('m-0')
  })
})

describe('fail-open probe errors', () => {
  const failing = async (route: (url: string) => Response | Promise<Response>) => {
    const fake = fakeFetch(route)
    const config = modelsConfig({ openai: 'sk-secret-openai-key', anthropic: 'k' }, { openai: 'https://o.example/v1' })
    const snapshot = await catalogFor(fake.impl, config).getSnapshot()
    return { snapshot, openai: snapshot.providers[0] }
  }

  test.each([
    [401, 'http_401'],
    [403, 'http_403'],
    [500, 'http_500']
  ])('non-2xx %d maps to %s without leaking secrets or URLs', async (status, code) => {
    const { snapshot, openai } = await failing(() =>
      jsonResponse({ error: 'bad key sk-secret-openai-key at https://o.example' }, status)
    )
    expect(openai).toEqual({ provider: 'openai', status: 'error', count: 0, error: code })
    expect(snapshot.models).toEqual([])
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret')
    expect(JSON.stringify(snapshot)).not.toContain('o.example')
  })

  test('timeouts and network failures map to timeout / network_error', async () => {
    const timeout = await failing(() => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')))
    expect(timeout.openai?.error).toBe('timeout')
    const network = await failing(() => Promise.reject(new TypeError('connect ECONNREFUSED https://o.example')))
    expect(network.openai?.error).toBe('network_error')
  })

  test('invalid JSON and unexpected shapes are reported with stable codes', async () => {
    const bad = await failing(() => new Response('{not json', { headers: { 'content-type': 'application/json' } }))
    expect(bad.openai?.error).toBe('invalid_json')
    const html = await failing(() => htmlResponse())
    expect(html.openai?.error).toBe('invalid_json')
    const shape = await failing(() => jsonResponse({ data: 'nope' }))
    expect(shape.openai?.error).toBe('invalid_response')
  })

  test('oversized bodies are cut off with response_too_large (declared or streamed)', async () => {
    const big = 'x'.repeat(MAX_MODELS_BODY_BYTES + 1)
    const declared = await failing(
      () =>
        new Response('[]', {
          headers: { 'content-type': 'application/json', 'content-length': String(MAX_MODELS_BODY_BYTES + 1) }
        })
    )
    expect(declared.openai?.error).toBe('response_too_large')
    const undeclared = await failing(() => new Response(big, { headers: { 'content-type': 'application/json' } }))
    expect(undeclared.openai?.error).toBe('response_too_large')
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024))
    const stream = () =>
      new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(chunk)
      })
    const streamed = await failing(() => new Response(stream(), { headers: { 'content-type': 'application/json' } }))
    expect(streamed.openai?.error).toBe('response_too_large')
  })

  test('one provider failing never hides another provider’s models', async () => {
    const fake = fakeFetch((url) => (url.includes('anthropic') ? openAiList('claude-x') : jsonResponse({}, 500)))
    const config = modelsConfig({ openai: 'k', anthropic: 'k' })
    const snapshot = await catalogFor(fake.impl, config).getSnapshot()
    expect(snapshot.providers.map((p) => p.status)).toEqual(['error', 'ok', 'unconfigured', 'unconfigured'])
    expect(snapshot.models.map((m) => m.id)).toEqual(['claude-x'])
  })
})
