import { describe, expect, spyOn, test } from 'bun:test'
import { ADMIN_TOKEN, createApiHarness } from '@tests/api-harness'
import { captureLogs, deferred, fakeFetch, jsonResponse, modelsConfig, openAiList } from '@tests/models-harness'
import { record } from '@tests/support'
import { createManualClock } from '@/clock'
import { createModelCatalog, DEFAULT_MODELS_TTL_MS, type FetchLike } from '@/llm/models'

const T0 = 1_796_860_800_000

const setup = (impl: FetchLike, ttlMs?: number) => {
  const clock = createManualClock(T0)
  const logs = captureLogs(clock)
  const catalog = createModelCatalog({
    config: modelsConfig({ openai: 'sk-openai-secret' }),
    clock,
    logger: logs.logger,
    fetchImpl: impl,
    ttlMs
  })
  return { clock, logs, catalog }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('model catalog cache', () => {
  test('serves from cache within the TTL, re-probes after it and on refresh', async () => {
    const fake = fakeFetch(() => openAiList(`gpt-${fake.calls.length}`))
    const { clock, catalog } = setup(fake.impl)
    const first = await catalog.getSnapshot()
    expect(first.fetchedAtMs).toBe(T0)
    expect(first.models.map((m) => m.id)).toEqual(['gpt-1'])

    clock.advance(DEFAULT_MODELS_TTL_MS - 1)
    expect(await catalog.getSnapshot()).toBe(first)
    expect(fake.calls).toHaveLength(1)

    const refreshed = await catalog.getSnapshot({ refresh: true })
    expect(fake.calls).toHaveLength(2)
    expect(refreshed.models.map((m) => m.id)).toEqual(['gpt-2'])

    clock.advance(DEFAULT_MODELS_TTL_MS)
    const expired = await catalog.getSnapshot()
    expect(fake.calls).toHaveLength(3)
    expect(expired.fetchedAtMs).toBe(T0 + 2 * DEFAULT_MODELS_TTL_MS - 1)
  })

  test('concurrent callers share one in-flight probe; refresh starts a newer one that wins the cache', async () => {
    const gates = [deferred<Response>(), deferred<Response>()]
    const fake = fakeFetch(() => {
      const gate = gates[fake.calls.length - 1]
      if (gate === undefined) throw new Error('unexpected probe')
      return gate.promise
    })
    const { catalog } = setup(fake.impl)
    const a = catalog.getSnapshot()
    const b = catalog.getSnapshot()
    await flush()
    expect(fake.calls).toHaveLength(1)
    expect(a).toBe(b)

    const fresh = catalog.getSnapshot({ refresh: true })
    const joinsFresh = catalog.getSnapshot({ refresh: true })
    await flush()
    expect(fake.calls).toHaveLength(2)
    expect(joinsFresh).toBe(fresh)

    gates[1]?.resolve(openAiList('new'))
    expect((await fresh).models.map((m) => m.id)).toEqual(['new'])
    gates[0]?.resolve(openAiList('old'))
    expect((await a).models.map((m) => m.id)).toEqual(['old'])
    // The older probe finished last but must not overwrite the newer cached snapshot.
    expect((await catalog.getSnapshot()).models.map((m) => m.id)).toEqual(['new'])
    expect(fake.calls).toHaveLength(2)
  })

  test('warm() never throws and logs a provider summary', async () => {
    const ok = setup(fakeFetch(() => openAiList('gpt-a', 'gpt-b')).impl)
    ok.catalog.warm()
    await flush()
    await flush()
    const info = ok.logs.lines.find((l) => l.line.includes('models catalog warmed'))
    expect(info?.level).toBe('info')
    expect(info?.line).toContain('ok:2')

    const failing = setup(() => Promise.reject(new TypeError('boom')))
    expect(() => failing.catalog.warm()).not.toThrow()
    await flush()
    await flush()
    const warn = failing.logs.lines.find((l) => l.line.includes('models catalog warmed with provider errors'))
    expect(warn?.level).toBe('warn')
    expect(warn?.line).toContain('error:network_error')
    expect(failing.logs.lines.map((l) => l.line).join('\n')).not.toContain('sk-openai-secret')
  })

  test('warm() swallows unexpected failures (e.g. a broken clock)', async () => {
    const logs = captureLogs()
    const catalog = createModelCatalog({
      config: modelsConfig({ openai: 'k' }),
      clock: {
        nowMs: () => {
          throw new Error('clock broke')
        },
        formatDate: createManualClock(0).formatDate
      },
      logger: logs.logger,
      fetchImpl: fakeFetch(() => openAiList('x')).impl
    })
    expect(() => catalog.warm()).not.toThrow()
    await flush()
    await flush()
    expect(logs.lines.some((l) => l.level === 'warn' && l.line.includes('models catalog warmup failed'))).toBe(true)
  })
})

describe('GET /api/models', () => {
  const harness = () => {
    const fake = fakeFetch((url) =>
      url.endsWith('/v1/models') ? openAiList('claude-opus-5-6', 'gpt-6.3-astra') : jsonResponse({}, 404)
    )
    const clock = createManualClock(T0)
    const modelCatalog = createModelCatalog({
      config: modelsConfig({ openai: 'sk-test' }, { openai: 'https://gw.example' }),
      clock,
      logger: captureLogs(clock).logger,
      fetchImpl: fake.impl
    })
    return { fake, api: createApiHarness({ modelCatalog }) }
  }

  test('requires the admin bearer token', async () => {
    const { fake, api } = harness()
    const res = await api.call('GET', '/api/models', undefined, {})
    expect(res.status).toBe(401)
    const wrong = await api.call('GET', '/api/models', undefined, { authorization: `Bearer ${ADMIN_TOKEN}x` })
    expect(wrong.status).toBe(401)
    expect(fake.calls).toHaveLength(0)
  })

  test('returns the snapshot with Cache-Control: no-store; ?refresh=true|1 re-probes', async () => {
    const { fake, api } = harness()
    const res = await api.call('GET', '/api/models')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = record(await res.json(), 'models body')
    expect(body).toEqual({
      ok: true,
      models: [
        { id: 'claude-opus-5-6', provider: 'openai', harness: 'claude-code' },
        { id: 'gpt-6.3-astra', provider: 'openai', harness: 'codex' }
      ],
      providers: [
        { provider: 'openai', status: 'ok', count: 2 },
        { provider: 'anthropic', status: 'unconfigured', count: 0 },
        { provider: 'google', status: 'unconfigured', count: 0 },
        { provider: 'openai-compatible', status: 'unconfigured', count: 0 }
      ],
      fetchedAtMs: T0
    })
    expect(fake.calls).toHaveLength(1)

    expect((await api.call('GET', '/api/models')).status).toBe(200)
    expect(fake.calls).toHaveLength(1)
    expect((await api.call('GET', '/api/models?refresh=true')).status).toBe(200)
    expect(fake.calls).toHaveLength(2)
    expect((await api.call('GET', '/api/models?refresh=1')).status).toBe(200)
    expect(fake.calls).toHaveLength(3)
    expect((await api.call('GET', '/api/models?refresh=no')).status).toBe(200)
    expect(fake.calls).toHaveLength(3)
  })

  test('without an injected catalog a lazy per-app one is built (global fetch stubbed: no real network)', async () => {
    const spy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(async () => openAiList('gpt-lazy'), { preconnect: () => undefined })
    )
    try {
      const api = createApiHarness()
      const { status, body } = await api.json('GET', '/api/models')
      expect(status).toBe(200)
      expect(body.models).toEqual([{ id: 'gpt-lazy', provider: 'openai', harness: 'codex' }])
      expect(spy).toHaveBeenCalledTimes(1)
      await api.json('GET', '/api/models')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})
