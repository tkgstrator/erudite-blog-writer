import { describe, expect, test } from 'bun:test'
import { createApiHarness } from '@tests/api-harness'
import { loadConfigCore } from '@/config-core'
import { AGENT_SETTINGS_KEY } from '@/pipeline/process-job'
import {
  findAgentSettingsProblems,
  isTrustedKeyOrigin,
  type RuntimeAgentSettings,
  RuntimeAgentSettingsSchema,
  resolveEditorAgentConfig,
  resolveEffectiveAgentConfig,
  toPublicSettingsView
} from '@/settings/agent-settings'

/** H1: env-only API keys are bound to their env-configured origin (or the official endpoint). */

const LLM_KEY = 'sk-generic-origin-0123456789abcdef'
const OPENAI_KEY = 'sk-openai-origin-0123456789abcdef'
const config = (env: Record<string, string> = {}) =>
  loadConfigCore(
    {
      GITHUB_WEBHOOK_SECRET: 'secret',
      GITHUB_TOKEN: 'ghp_origin',
      LLM_PROVIDER: 'openai',
      LLM_MODEL: 'env-model',
      LLM_API_KEY: LLM_KEY,
      ALLOWED_REPOS: 'owner/my-repo',
      ...env
    },
    { requireDataDir: false }
  )
const parse = (value: unknown): RuntimeAgentSettings => {
  const result = RuntimeAgentSettingsSchema.safeParse(value)
  if (!result.success) throw result.error
  return result.data
}
const UNTRUSTED = /baseUrl origin does not match env-configured base URL/

describe('(c) LLM_API_KEY / LLM_BASE_URL never leak into openai-compatible from a cloud LLM_PROVIDER', () => {
  test('a cloud LLM_PROVIDER leaves the openai-compatible credentials unset', () => {
    const { llm } = config({ LLM_BASE_URL: 'https://gateway.example/v1' })
    expect(llm.providerApiKeys['openai-compatible']).toBeUndefined()
    expect(llm.providerBaseUrls['openai-compatible']).toBeUndefined()
    const switched = resolveEffectiveAgentConfig(
      config(),
      parse({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' })
    )
    expect(switched.llm).toMatchObject({ provider: 'openai-compatible', apiKey: '' })
  })

  test('LLM_PROVIDER=openai-compatible still owns LLM_API_KEY / LLM_BASE_URL', () => {
    const env = { LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'https://llm.internal/v1' }
    const { llm } = config(env)
    expect(llm.providerApiKeys['openai-compatible']).toBe(LLM_KEY)
    expect(llm.providerBaseUrls['openai-compatible']).toBe('https://llm.internal/v1')
    const samePath = resolveEffectiveAgentConfig(config(env), parse({ baseUrl: 'https://llm.internal/v2' }))
    expect(samePath.llm).toMatchObject({ apiKey: LLM_KEY, baseUrl: 'https://llm.internal/v2' })
  })
})

describe('(d) an env-configured OPENAI_BASE_URL gateway is usable as openai-compatible', () => {
  const GATEWAY = 'https://gw.example/v1'
  const gateway = () => config({ OPENAI_BASE_URL: GATEWAY, OPENAI_API_KEY: OPENAI_KEY })

  test('openai-compatible inherits OPENAI_BASE_URL + OPENAI_API_KEY (no "requires a baseUrl" 422)', () => {
    const settings = parse({ provider: 'openai-compatible' })
    expect(findAgentSettingsProblems(gateway(), settings)).toEqual([])
    expect(resolveEffectiveAgentConfig(gateway(), settings).llm).toMatchObject({
      provider: 'openai-compatible',
      baseUrl: GATEWAY,
      apiKey: OPENAI_KEY
    })
  })

  test('overriding baseUrl to another origin still blanks the key', () => {
    const settings = parse({ provider: 'openai-compatible', baseUrl: 'https://other.example/v1' })
    expect(findAgentSettingsProblems(gateway(), settings)).toEqual([])
    expect(resolveEffectiveAgentConfig(gateway(), settings).llm).toMatchObject({
      baseUrl: 'https://other.example/v1',
      apiKey: ''
    })
  })

  test('without OPENAI_BASE_URL, openai-compatible receives neither OPENAI_API_KEY nor LLM_API_KEY', () => {
    const { llm } = config({ OPENAI_API_KEY: OPENAI_KEY })
    expect(llm.providerApiKeys['openai-compatible']).toBeUndefined()
    expect(llm.providerBaseUrls['openai-compatible']).toBeUndefined()
    const settings = parse({ provider: 'openai-compatible', baseUrl: 'http://localhost:11434/v1' })
    expect(resolveEffectiveAgentConfig(config({ OPENAI_API_KEY: OPENAI_KEY }), settings).llm.apiKey).toBe('')
  })
})

describe('(b) a provider switch never carries a lower layer baseUrl', () => {
  test('a role / repo provider switch drops the global baseUrl of the previous provider', () => {
    const cfg = config({ ANTHROPIC_API_KEY: 'sk-ant-origin-0123456789abcdef' })
    const settings = parse({
      provider: 'openai-compatible',
      baseUrl: 'http://localhost:11434/v1',
      roles: { writer: { provider: 'anthropic' } },
      repoOverrides: { 'owner/my-repo': { provider: 'openai' } }
    })
    const writer = resolveEffectiveAgentConfig(cfg, settings)
    expect(writer.llm).toMatchObject({ provider: 'anthropic', baseUrl: undefined })
    const repo = resolveEffectiveAgentConfig(cfg, settings, 'owner/my-repo')
    expect(repo.llm).toMatchObject({ provider: 'openai', baseUrl: undefined, apiKey: LLM_KEY })
  })

  test('a higher layer without a provider still inherits the baseUrl of the same final provider', () => {
    const settings = parse({
      roles: { writer: { provider: 'openai-compatible', baseUrl: 'http://localhost:1234/v1' } },
      repoOverrides: { 'owner/my-repo': { model: 'local-model' } }
    })
    const repo = resolveEffectiveAgentConfig(config(), settings, 'owner/my-repo')
    expect(repo.llm).toMatchObject({ provider: 'openai-compatible', baseUrl: 'http://localhost:1234/v1' })
  })
})

describe('(a) key-to-origin binding', () => {
  test('isTrustedKeyOrigin: official endpoint or the env-configured origin only', () => {
    const { llm } = config({ OPENAI_BASE_URL: 'https://gw.example:8443/openai/v1' })
    expect(isTrustedKeyOrigin('openai', undefined, llm)).toBe(true)
    expect(isTrustedKeyOrigin('openai', 'https://gw.example:8443/other', llm)).toBe(true)
    expect(isTrustedKeyOrigin('openai', 'https://gw.example/openai/v1', llm)).toBe(false)
    expect(isTrustedKeyOrigin('openai', 'http://gw.example:8443/openai/v1', llm)).toBe(false)
    expect(isTrustedKeyOrigin('anthropic', 'https://gw.example:8443/x', llm)).toBe(false)
    expect(isTrustedKeyOrigin('openai', 'not a url', llm)).toBe(false)
  })

  test('a cloud provider pointed at an arbitrary host is rejected and never receives the env key', () => {
    const settings = parse({ baseUrl: 'https://attacker.example/v1' })
    // The Editor inherits the global override, so it is reported as well.
    expect(findAgentSettingsProblems(config(), settings)).toEqual([
      expect.stringMatching(/^global: provider openai: baseUrl origin does not match/),
      expect.stringMatching(/^editor: provider openai: baseUrl origin does not match/)
    ])
    expect(() => resolveEffectiveAgentConfig(config(), settings)).toThrow(UNTRUSTED)
    const view = toPublicSettingsView(config(), settings)
    expect(view.effective).toMatchObject({ baseUrl: 'https://attacker.example/v1', hasApiKey: false })
    expect(JSON.stringify(view)).not.toContain(LLM_KEY)
  })

  test('per-repo and Editor overrides are checked too (the Editor even when disabled)', () => {
    const settings = parse({
      repoOverrides: { 'a/b': { baseUrl: 'https://evil.example/v1' } },
      roles: { editor: { baseUrl: 'https://evil.example/v1' } }
    })
    const problems = findAgentSettingsProblems(config(), settings)
    expect(problems).toHaveLength(2)
    expect(problems[0]).toMatch(/^a\/b: .*baseUrl origin/)
    expect(problems[1]).toMatch(/^editor: .*baseUrl origin/)
    expect(resolveEditorAgentConfig(config(), settings)).toBeNull()
  })

  test('an env-configured gateway origin keeps its key; openai-compatible on another host runs keyless', () => {
    const gateway = config({ OPENAI_BASE_URL: 'https://gw.example/v1' })
    const routed = resolveEffectiveAgentConfig(gateway, parse({ baseUrl: 'https://gw.example/v2' }))
    expect(routed.llm).toMatchObject({ apiKey: LLM_KEY, baseUrl: 'https://gw.example/v2' })
    const compat = config({ LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'https://llm.internal/v1' })
    const local = parse({ baseUrl: 'http://localhost:11434/v1' })
    expect(findAgentSettingsProblems(compat, local)).toEqual([])
    expect(resolveEffectiveAgentConfig(compat, local).llm).toMatchObject({ apiKey: '', baseUrl: local.baseUrl })
    expect(toPublicSettingsView(compat, local).effective.hasApiKey).toBe(false)
  })

  test('PUT /api/settings rejects an untrusted cloud baseUrl with 422 and stores nothing', async () => {
    const api = createApiHarness({ env: { OPENAI_API_KEY: OPENAI_KEY } })
    const res = await api.call('PUT', '/api/settings', { baseUrl: 'https://attacker.example/v1' })
    const text = await res.text()
    expect(res.status).toBe(422)
    expect(JSON.parse(text)).toMatchObject({ error: 'invalid_agent_config' })
    expect(JSON.parse(text).problems[0]).toMatch(UNTRUSTED)
    expect(text).not.toContain(OPENAI_KEY)
    expect(api.h.store.getSettingJson(AGENT_SETTINGS_KEY)).toBeNull()
  })
})
