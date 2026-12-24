import { describe, expect, test } from 'bun:test'
import { SOURCE } from '@tests/fake-github'
import { createMockGenerator, createPipelineHarness } from '@tests/pipeline-harness'
import { ConfigError, type LlmConfig, loadConfigCore } from '@/config-core'
import { createNoopLogger } from '@/logger'
import { AGENT_SETTINGS_KEY, type GeneratorFactory, processJob } from '@/pipeline/process-job'
import {
  findAgentSettingsProblems,
  MAX_REPO_OVERRIDES,
  type RuntimeAgentSettings,
  RuntimeAgentSettingsSchema,
  resolveEditorAgentConfig,
  resolveEffectiveAgentConfig,
  toPublicSettingsView
} from '@/settings/agent-settings'

const API_KEY = 'sk-settings-test-0123456789abcdef'
const config = (env: Record<string, string> = {}) =>
  loadConfigCore(
    {
      GITHUB_WEBHOOK_SECRET: 'secret',
      GITHUB_TOKEN: 'ghp_settings',
      LLM_PROVIDER: 'openai',
      LLM_MODEL: 'env-model',
      LLM_API_KEY: API_KEY,
      ALLOWED_REPOS: 'owner/my-repo',
      BLOG_STYLE_PROMPT: 'env style',
      ...env
    },
    { requireDataDir: false }
  )
const COMPAT_ENV = { LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'http://localhost:11434/v1', LLM_API_KEY: '' }
const parse = (value: unknown): RuntimeAgentSettings => {
  const result = RuntimeAgentSettingsSchema.safeParse(value)
  if (!result.success) throw result.error
  return result.data
}

describe('resolveEffectiveAgentConfig precedence', () => {
  test('env defaults apply without overrides', () => {
    const effective = resolveEffectiveAgentConfig(config(), null, 'owner/my-repo')
    expect(effective.llm).toMatchObject({ provider: 'openai', model: 'env-model', apiKey: API_KEY })
    expect(effective.stylePrompt).toBe('env style')
  })

  test('per-repo beats global beats env, field by field (repo key is case-insensitive)', () => {
    const settings = parse({
      model: 'global-model',
      temperature: 0.9,
      stylePrompt: 'global style',
      repoOverrides: { 'owner/my-repo': { model: 'repo-model', maxTokens: 2048 } }
    })
    const repo = resolveEffectiveAgentConfig(config(), settings, 'Owner/My-Repo')
    expect(repo.llm).toMatchObject({ model: 'repo-model', maxTokens: 2048, temperature: 0.9 })
    expect(repo.stylePrompt).toBe('global style')
    const other = resolveEffectiveAgentConfig(config(), settings, 'owner/other')
    expect(other.llm).toMatchObject({ model: 'global-model', maxTokens: 4096, temperature: 0.9 })
    expect(resolveEffectiveAgentConfig(config(), settings).llm.model).toBe('global-model')
  })

  test('null clears inherited baseUrl / stylePrompt / structured flag', () => {
    const settings = parse({ stylePrompt: null, baseUrl: null, supportsStructuredOutputs: null })
    const effective = resolveEffectiveAgentConfig(config({ LLM_BASE_URL: 'https://proxy.example/v1' }), settings)
    expect(effective.stylePrompt).toBeUndefined()
    expect(effective.llm.baseUrl).toBeUndefined()
    expect(effective.llm.supportsStructuredOutputs).toBe(true)
    expect(parse({ stylePrompt: '   ' }).stylePrompt).toBeNull()
  })

  test('apiKey and timeoutMs always come from env (the key of the effective provider)', () => {
    const env = { LLM_TIMEOUT_MS: '60000', ANTHROPIC_API_KEY: 'sk-ant-env-key' }
    const effective = resolveEffectiveAgentConfig(config(env), parse({ provider: 'anthropic' }))
    expect(effective.llm).toMatchObject({ provider: 'anthropic', apiKey: 'sk-ant-env-key', timeoutMs: 60_000 })
  })

  test('a provider switch never borrows the key of another provider', () => {
    expect(() => resolveEffectiveAgentConfig(config(), parse({ provider: 'anthropic' }))).toThrow(/ANTHROPIC_API_KEY/)
  })

  test('unusable effective configs throw ConfigError', () => {
    expect(() => resolveEffectiveAgentConfig(config(), parse({ provider: 'openai-compatible' }))).toThrow(ConfigError)
    expect(() => resolveEffectiveAgentConfig(config(COMPAT_ENV), parse({ provider: 'google' }), 'a/b')).toThrow(
      /settings for a\/b.*LLM_API_KEY/
    )
  })
})

describe('supportsStructuredOutputs switching rule', () => {
  test('same provider keeps the env flag; a provider switch uses the new provider default', () => {
    const compat = config({ ...COMPAT_ENV, LLM_SUPPORTS_STRUCTURED_OUTPUTS: 'true' })
    expect(resolveEffectiveAgentConfig(compat, parse({ model: 'x' })).llm.supportsStructuredOutputs).toBe(true)
    const toOpenAi = resolveEffectiveAgentConfig(
      config({ LLM_SUPPORTS_STRUCTURED_OUTPUTS: 'false', ANTHROPIC_API_KEY: 'sk-ant-env-key' }),
      { provider: 'anthropic' }
    )
    expect(toOpenAi.llm.supportsStructuredOutputs).toBe(true)
    const toCompat = resolveEffectiveAgentConfig(
      config(),
      parse({ provider: 'openai-compatible', baseUrl: 'http://x/v1' })
    )
    expect(toCompat.llm.supportsStructuredOutputs).toBe(false)
    const explicit = parse({ provider: 'openai-compatible', baseUrl: 'http://x/v1', supportsStructuredOutputs: true })
    expect(resolveEffectiveAgentConfig(config(), explicit).llm.supportsStructuredOutputs).toBe(true)
  })
})

describe('RuntimeAgentSettingsSchema', () => {
  test.each([
    { apiKey: 'sk-x' },
    { LLM_API_KEY: 'sk-x' },
    { timeoutMs: 1000 },
    { repoOverrides: { 'owner/repo': { apiKey: 'sk-x' } } },
    { repoOverrides: { 'Owner/Repo': { model: 'x' } } },
    { repoOverrides: { 'owner/*': { model: 'x' } } },
    { baseUrl: 'https://user:pass@example.com/v1' },
    { baseUrl: 'file:///etc/passwd' },
    { temperature: 3 },
    { maxTokens: 100 }
  ])('rejects %j', (value) => {
    expect(RuntimeAgentSettingsSchema.safeParse(value).success).toBe(false)
  })

  test('caps the number of per-repo overrides', () => {
    const many = Object.fromEntries(Array.from({ length: MAX_REPO_OVERRIDES + 1 }, (_, i) => [`o/r${i}`, {}]))
    expect(RuntimeAgentSettingsSchema.safeParse({ repoOverrides: many }).success).toBe(false)
  })

  test('findAgentSettingsProblems reports global and per-repo problems', () => {
    const problems = findAgentSettingsProblems(
      config(),
      parse({ provider: 'openai-compatible', repoOverrides: { 'a/b': { baseUrl: 'http://ok/v1' }, 'c/d': {} } })
    )
    expect(problems).toHaveLength(2)
    expect(problems[0]).toMatch(/^global: /)
    expect(problems[1]).toMatch(/^c\/d: /)
  })
})

describe('toPublicSettingsView', () => {
  test('redacts secrets and URL credentials, and never throws on stale overrides', () => {
    const cfg = config({ LLM_BASE_URL: 'https://user:hunter2@proxy.example/v1' })
    const view = toPublicSettingsView(cfg, parse({ provider: 'openai-compatible', baseUrl: null }))
    const text = JSON.stringify(view)
    expect(text).not.toContain(API_KEY)
    expect(text).not.toContain('hunter2')
    expect(view.envDefaults).toMatchObject({ hasApiKey: true, baseUrl: 'https://proxy.example/v1', model: 'env-model' })
    expect(view.effective).toMatchObject({ provider: 'openai-compatible', baseUrl: undefined })
    expect(toPublicSettingsView(config(COMPAT_ENV), null).effective.hasApiKey).toBe(false)
    expect(toPublicSettingsView(cfg, null).overrides).toEqual({})
  })
})

const KEYS = {
  LLM_API_KEY: 'sk-generic-0123456789abcdef',
  OPENAI_API_KEY: 'sk-openai-0123456789abcdef',
  ANTHROPIC_API_KEY: 'sk-ant-0123456789abcdef',
  GEMINI_API_KEY: 'gemini-0123456789abcdef'
}
const rolesConfig = (env: Record<string, string> = {}) =>
  config({ LLM_API_KEY: KEYS.LLM_API_KEY, BLOG_STYLE_PROMPT: '', ...env })

describe('env-only per-provider keys and effort', () => {
  test('provider keys resolve from their own variables; LLM_API_KEY only serves LLM_PROVIDER', () => {
    const { llm } = rolesConfig({ ...KEYS, LLM_EFFORT: 'high', OPENAI_BASE_URL: 'https://oai.example/v1' })
    expect(llm.apiKey).toBe(KEYS.OPENAI_API_KEY)
    expect(llm.effort).toBe('high')
    expect(llm.providerApiKeys).toEqual({
      openai: KEYS.OPENAI_API_KEY,
      anthropic: KEYS.ANTHROPIC_API_KEY,
      google: KEYS.GEMINI_API_KEY,
      // An explicit OPENAI_BASE_URL gateway is also reachable as `openai-compatible` (with OPENAI_API_KEY).
      'openai-compatible': KEYS.OPENAI_API_KEY
    })
    expect(llm.providerBaseUrls.openai).toBe('https://oai.example/v1')
    expect(llm.providerBaseUrls['openai-compatible']).toBe('https://oai.example/v1')
    expect(llm.baseUrl).toBe('https://oai.example/v1')
    const generic = rolesConfig().llm
    expect(generic.providerApiKeys).toMatchObject({ openai: KEYS.LLM_API_KEY, anthropic: undefined, google: undefined })
  })

  test('a provider-specific key alone satisfies the startup check; LLM_EFFORT is validated', () => {
    expect(rolesConfig({ LLM_API_KEY: '', OPENAI_API_KEY: KEYS.OPENAI_API_KEY }).llm.apiKey).toBe(KEYS.OPENAI_API_KEY)
    expect(() => rolesConfig({ LLM_API_KEY: '' })).toThrow(/LLM_API_KEY/)
    expect(() => rolesConfig({ LLM_EFFORT: 'turbo' })).toThrow(/LLM_EFFORT/)
  })
})

describe('Writer / Editor roles', () => {
  test('role schema is strict: API keys are rejected everywhere', () => {
    const bad = [
      { roles: { writer: { apiKey: 'sk-x' } } },
      { roles: { editor: { LLM_API_KEY: 'sk-x' } } },
      { roles: { editor: { effort: 'ultra' } } },
      { roles: { writer: { baseUrl: 'ftp://x' } } },
      { roles: { editor: { instructions: 'x'.repeat(8001) } } },
      { roles: { reviewer: {} } },
      { effort: 'turbo' }
    ]
    for (const value of bad) expect(RuntimeAgentSettingsSchema.safeParse(value).success).toBe(false)
    const ok = parse({
      effort: null,
      roles: { writer: { harness: 'codex', effort: 'max' }, editor: { enabled: true } }
    })
    expect(ok.roles?.editor?.enabled).toBe(true)
  })

  test('writer precedence: repo > roles.writer > global > env, with effort and the matching env-only key', () => {
    const cfg = rolesConfig({ ...KEYS, LLM_EFFORT: 'low' })
    const settings = parse({
      model: 'global-model',
      effort: 'medium',
      roles: { writer: { provider: 'anthropic', model: 'writer-model', effort: 'high', instructions: 'Be concise' } },
      repoOverrides: { 'owner/my-repo': { model: 'repo-model' } }
    })
    const repo = resolveEffectiveAgentConfig(cfg, settings, 'owner/my-repo')
    expect(repo.llm).toMatchObject({
      provider: 'anthropic',
      model: 'repo-model',
      effort: 'high',
      apiKey: KEYS.ANTHROPIC_API_KEY
    })
    expect(repo.stylePrompt).toBe('Be concise')
    expect(resolveEffectiveAgentConfig(cfg, settings).llm.model).toBe('writer-model')
    const cleared = resolveEffectiveAgentConfig(cfg, parse({ effort: null }))
    expect(cleared.llm.effort).toBeUndefined()
    expect(resolveEffectiveAgentConfig(cfg, null).llm.effort).toBe('low')
  })

  test('editor config: role over global over env, never throws, null when unusable', () => {
    const cfg = rolesConfig(KEYS)
    expect(resolveEditorAgentConfig(cfg, null)).toMatchObject({ enabled: false, llm: { model: 'env-model' } })
    const editor = resolveEditorAgentConfig(
      cfg,
      parse({
        roles: { editor: { enabled: true, provider: 'google', model: 'gem', effort: 'max', instructions: 'Polish' } }
      })
    )
    expect(editor).toMatchObject({
      enabled: true,
      instructions: 'Polish',
      llm: { provider: 'google', model: 'gem', effort: 'max', apiKey: KEYS.GEMINI_API_KEY }
    })
    const noKey = parse({ roles: { editor: { enabled: true, provider: 'google' } } })
    expect(resolveEditorAgentConfig(rolesConfig(), noKey)).toBeNull()
    expect(findAgentSettingsProblems(rolesConfig(), noKey)).toEqual([
      expect.stringMatching(/^editor: .*GOOGLE_API_KEY/)
    ])
    expect(findAgentSettingsProblems(rolesConfig(), parse({ roles: { editor: { provider: 'google' } } }))).toEqual([])
  })

  test('public view exposes key presence as booleans only and per-role views', () => {
    const cfg = rolesConfig({ ...KEYS, LLM_EFFORT: 'medium' })
    const view = toPublicSettingsView(
      cfg,
      parse({ roles: { editor: { enabled: true, provider: 'anthropic', model: 'ed' } } })
    )
    expect(view.providerKeys).toEqual({ openai: true, anthropic: true, google: true, 'openai-compatible': false })
    expect(view.effectiveRoles.writer).toMatchObject({ provider: 'openai', model: 'env-model', effort: 'medium' })
    expect(view.effectiveRoles.editor).toMatchObject({
      enabled: true,
      provider: 'anthropic',
      model: 'ed',
      hasApiKey: true
    })
    const text = JSON.stringify(view)
    for (const secret of Object.values(KEYS)) expect(text).not.toContain(secret)
    expect(toPublicSettingsView(rolesConfig(), null).providerKeys).toMatchObject({ anthropic: false, google: false })
  })
})

describe('processJob uses runtime overrides for createGenerator', () => {
  const runWithSpy = async (h: ReturnType<typeof createPipelineHarness>, n: number) => {
    const calls: Array<{ llm: LlmConfig; stylePrompt: string | undefined }> = []
    const createGenerator: GeneratorFactory = (llm, stylePrompt) => {
      calls.push({ llm, stylePrompt })
      return createMockGenerator()
    }
    const jobId = h.enqueue(n)
    const { job, claimToken } = h.claim()
    h.clock.advance(1)
    const deps = { config: h.config, store: h.store, client: h.gh.client(), clock: h.clock, logger: createNoopLogger() }
    await processJob({ ...deps, createGenerator }, job, claimToken, new AbortController().signal, () => undefined)
    return { calls, job: h.job(jobId) }
  }
  const save = (h: ReturnType<typeof createPipelineHarness>, value: unknown) =>
    h.store.setSettingJson(AGENT_SETTINGS_KEY, JSON.stringify(value), h.clock.nowMs())

  test('per-repo and global overrides are re-read for every job', async () => {
    const h = createPipelineHarness({ BLOG_STYLE_PROMPT: 'env style' })
    const repoKey = `${SOURCE.owner}/${SOURCE.repo}`
    save(h, { model: 'global-model', stylePrompt: 'global style', repoOverrides: { [repoKey]: { temperature: 1.1 } } })
    const first = await runWithSpy(h, 1)
    expect(first.job.status).toBe('completed')
    expect(first.calls).toHaveLength(1)
    expect(first.calls[0]?.llm).toMatchObject({ model: 'global-model', temperature: 1.1, apiKey: 'sk-test' })
    expect(first.calls[0]?.stylePrompt).toBe('global style')

    save(h, { model: 'global-2', repoOverrides: { [repoKey]: { model: 'repo-model', stylePrompt: null } } })
    const second = await runWithSpy(h, 2)
    expect(second.job.status).toBe('completed')
    expect(second.calls[0]?.llm).toMatchObject({ model: 'repo-model', temperature: 0.4 })
    expect(second.calls[0]?.stylePrompt).toBeUndefined()
  })

  test('invalid stored settings fall back to env defaults', async () => {
    const h = createPipelineHarness({ BLOG_STYLE_PROMPT: 'env style' })
    save(h, { apiKey: 'sk-should-never-be-used' })
    const { calls, job } = await runWithSpy(h, 1)
    expect(job.status).toBe('completed')
    expect(calls[0]?.llm).toMatchObject({ model: 'gpt-test', apiKey: 'sk-test' })
    expect(calls[0]?.stylePrompt).toBe('env style')
  })

  test('an unusable effective config fails the attempt with ConfigError before any LLM call', async () => {
    const h = createPipelineHarness()
    save(h, { provider: 'openai-compatible' })
    await expect(runWithSpy(h, 1)).rejects.toBeInstanceOf(ConfigError)
  })
})
