import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { instance } from '@tests/support'
import { ConfigError, loadConfig } from '@/config'

const baseEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  GITHUB_WEBHOOK_SECRET: 'whsec-test',
  GITHUB_TOKEN: 'ghp_testtokenvalue000000000000',
  LLM_PROVIDER: 'openai',
  LLM_MODEL: 'gpt-test',
  LLM_API_KEY: 'sk-test',
  ALLOWED_REPOS: 'Owner/Repo',
  ...overrides
})

describe('loadConfig allowlist precedence and filters', () => {
  test('ALLOWED_REPOS and ALLOW_ALL_PUBLIC_REPOS may be combined without enabling private repos', () => {
    const config = loadConfig(baseEnv({ ALLOW_ALL_PUBLIC_REPOS: 'true' }))
    expect(config.policy).toMatchObject({
      allowAllPublicRepos: true,
      allowPrivateRepos: false,
      allowedRepos: ['owner/repo']
    })
  })

  test('ALLOW_PRIVATE_REPOS requires explicit ALLOWED_REPOS even with ALLOW_ALL_PUBLIC_REPOS', () => {
    expect(() =>
      loadConfig(baseEnv({ ALLOWED_REPOS: undefined, ALLOW_ALL_PUBLIC_REPOS: 'true', ALLOW_PRIVATE_REPOS: 'true' }))
    ).toThrow(ConfigError)
  })

  test('whitespace-only ALLOWED_REPOS counts as empty (fail closed)', () => {
    expect(() => loadConfig(baseEnv({ ALLOWED_REPOS: '   ' }))).toThrow(/ALLOWED_REPOS/)
    expect(() => loadConfig(baseEnv({ ALLOWED_REPOS: ' , ,' }))).toThrow(/ALLOWED_REPOS/)
  })

  test.each(['owner', 'owner/', '/repo', 'a/b/c', '*/repo', 'owner/re po'])(
    'rejects malformed repo pattern %p',
    (pattern) => {
      expect(() => loadConfig(baseEnv({ ALLOWED_REPOS: pattern }))).toThrow(ConfigError)
      expect(() => loadConfig(baseEnv({ DENIED_REPOS: pattern }))).toThrow(ConfigError)
    }
  )

  test('parses filter settings and lowercases labels and actors', () => {
    const config = loadConfig(
      baseEnv({
        TARGET_BRANCH_MODE: 'any',
        SKIP_LABELS: 'No-Blog, WIP',
        IGNORE_BOT_PRS: 'false',
        IGNORED_ACTORS: 'Dependabot[bot]'
      })
    )
    expect(config.policy).toMatchObject({
      targetBranchMode: 'any',
      skipLabels: ['no-blog', 'wip'],
      ignoreBotPrs: false,
      ignoredActors: ['dependabot[bot]']
    })
    expect(() => loadConfig(baseEnv({ TARGET_BRANCH_MODE: 'everything' }))).toThrow(/TARGET_BRANCH_MODE/)
  })
})

describe('loadConfig GitHub auth modes', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trim()
  const appEnv = (overrides: Record<string, string | undefined> = {}) =>
    baseEnv({
      GITHUB_AUTH_MODE: 'app',
      GITHUB_TOKEN: undefined,
      GITHUB_APP_ID: '42',
      GITHUB_APP_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
      ...overrides
    })

  test('pat mode is the default and ignores app settings', () => {
    const config = loadConfig(baseEnv({ GITHUB_APP_ID: '42', GITHUB_APP_PRIVATE_KEY: 'ignored' }))
    expect(config.github.auth.mode).toBe('pat')
  })

  test('pat mode requires GITHUB_TOKEN', () => {
    expect(() => loadConfig(baseEnv({ GITHUB_TOKEN: undefined, GITHUB_APP_ID: '42' }))).toThrow(/GITHUB_TOKEN/)
  })

  test('app mode does not require GITHUB_TOKEN and exposes optional installation IDs', () => {
    const config = loadConfig(appEnv({ GITHUB_APP_INSTALLATION_ID: '7', BLOG_GITHUB_APP_INSTALLATION_ID: '8' }))
    expect(config.github.auth).toEqual({
      mode: 'app',
      appId: 42,
      privateKeyPem: `${pem}\n`,
      installationId: 7,
      blogInstallationId: 8
    })
    const bare = loadConfig(appEnv())
    expect(bare.github.auth).toMatchObject({ installationId: undefined, blogInstallationId: undefined })
  })

  test('app mode rejects invalid IDs and invalid enum values', () => {
    expect(() => loadConfig(appEnv({ GITHUB_APP_ID: 'abc' }))).toThrow(/GITHUB_APP_ID/)
    expect(() => loadConfig(appEnv({ GITHUB_APP_ID: '-1' }))).toThrow(/GITHUB_APP_ID/)
    expect(() => loadConfig(appEnv({ GITHUB_APP_INSTALLATION_ID: '1.5' }))).toThrow(/GITHUB_APP_INSTALLATION_ID/)
    expect(() => loadConfig(baseEnv({ GITHUB_AUTH_MODE: 'oauth' }))).toThrow(/GITHUB_AUTH_MODE/)
  })

  test('app mode rejects both key sources and non-private-key PEMs', () => {
    expect(() => loadConfig(appEnv({ GITHUB_APP_PRIVATE_KEY_PATH: '/tmp/some.pem' }))).toThrow(/only one/)
    expect(() =>
      loadConfig(appEnv({ GITHUB_APP_PRIVATE_KEY: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----' }))
    ).toThrow(/valid PEM private key/)
  })

  test('unreadable key path fails closed', () => {
    expect(() =>
      loadConfig(appEnv({ GITHUB_APP_PRIVATE_KEY: undefined, GITHUB_APP_PRIVATE_KEY_PATH: '/nonexistent/key.pem' }))
    ).toThrow(/GITHUB_APP_PRIVATE_KEY_PATH/)
  })
})

describe('loadConfig all LLM providers', () => {
  test.each(['openai', 'anthropic', 'google'] as const)(
    '%s: requires key, structured outputs default true',
    (provider) => {
      expect(() => loadConfig(baseEnv({ LLM_PROVIDER: provider, LLM_API_KEY: undefined }))).toThrow(/LLM_API_KEY/)
      const config = loadConfig(baseEnv({ LLM_PROVIDER: provider, LLM_BASE_URL: 'https://proxy.example.com/v1' }))
      expect(config.llm).toMatchObject({
        provider,
        apiKey: 'sk-test',
        baseUrl: 'https://proxy.example.com/v1',
        supportsStructuredOutputs: true
      })
    }
  )

  test.each(['openai', 'anthropic', 'google', 'openai-compatible'] as const)(
    '%s: LLM_SUPPORTS_STRUCTURED_OUTPUTS=false overrides the default',
    (provider) => {
      const config = loadConfig(
        baseEnv({
          LLM_PROVIDER: provider,
          LLM_BASE_URL: 'http://localhost:1234/v1',
          LLM_SUPPORTS_STRUCTURED_OUTPUTS: 'false'
        })
      )
      expect(config.llm.supportsStructuredOutputs).toBe(false)
    }
  )

  test('openai-compatible: key optional, https base URL accepted', () => {
    const config = loadConfig(
      baseEnv({ LLM_PROVIDER: 'openai-compatible', LLM_API_KEY: 'k', LLM_BASE_URL: 'https://llm.example.com/v1' })
    )
    expect(config.llm).toMatchObject({ apiKey: 'k', baseUrl: 'https://llm.example.com/v1' })
  })

  test('rejects invalid structured-output flag, malformed URLs and missing model', () => {
    expect(() => loadConfig(baseEnv({ LLM_SUPPORTS_STRUCTURED_OUTPUTS: 'maybe' }))).toThrow(
      /LLM_SUPPORTS_STRUCTURED_OUTPUTS/
    )
    expect(() => loadConfig(baseEnv({ LLM_BASE_URL: 'not a url' }))).toThrow(/LLM_BASE_URL/)
    expect(() => loadConfig(baseEnv({ LLM_BASE_URL: 'ftp://example.com' }))).toThrow(/LLM_BASE_URL/)
    expect(() => loadConfig(baseEnv({ LLM_MODEL: undefined }))).toThrow(/LLM_MODEL/)
    expect(() => loadConfig(baseEnv({ LLM_PROVIDER: undefined }))).toThrow(/LLM_PROVIDER/)
  })

  test('enforces LLM numeric boundaries', () => {
    expect(
      loadConfig(baseEnv({ LLM_TEMPERATURE: '0', LLM_MAX_TOKENS: '512', LLM_TIMEOUT_MS: '5000' })).llm
    ).toMatchObject({
      temperature: 0,
      maxTokens: 512,
      timeoutMs: 5000
    })
    expect(
      loadConfig(baseEnv({ LLM_TEMPERATURE: '2', LLM_MAX_TOKENS: '32768', LLM_TIMEOUT_MS: '300000' })).llm.maxTokens
    ).toBe(32_768)
    expect(() => loadConfig(baseEnv({ LLM_TEMPERATURE: '-0.1' }))).toThrow(/LLM_TEMPERATURE/)
    expect(() => loadConfig(baseEnv({ LLM_MAX_TOKENS: '32769' }))).toThrow(/LLM_MAX_TOKENS/)
    expect(() => loadConfig(baseEnv({ LLM_TIMEOUT_MS: '4999' }))).toThrow(/LLM_TIMEOUT_MS/)
    expect(() => loadConfig(baseEnv({ LLM_MAX_TOKENS: '1e3x' }))).toThrow(/LLM_MAX_TOKENS/)
  })
})

describe('loadConfig invalid env values', () => {
  test('rejects out-of-range or non-integer ports', () => {
    expect(() => loadConfig(baseEnv({ PORT: '0' }))).toThrow(/PORT/)
    expect(() => loadConfig(baseEnv({ PORT: '65536' }))).toThrow(/PORT/)
    expect(() => loadConfig(baseEnv({ PORT: '80.5' }))).toThrow(/PORT/)
    expect(() => loadConfig(baseEnv({ PORT: 'http' }))).toThrow(/PORT/)
    expect(loadConfig(baseEnv({ PORT: '65535' })).port).toBe(65_535)
  })

  test('rejects invalid log levels and aggregates every issue in one ConfigError', () => {
    expect(() => loadConfig(baseEnv({ LOG_LEVEL: 'trace' }))).toThrow(/LOG_LEVEL/)
    try {
      loadConfig(baseEnv({ PORT: '0', LOG_LEVEL: 'trace', WORKER_CONCURRENCY: '0' }))
      throw new Error('expected loadConfig to throw')
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError)
      const configError = instance(ConfigError, error)
      const message = configError.message
      expect(message).toMatch(/PORT/)
      expect(message).toMatch(/LOG_LEVEL/)
      expect(message).toMatch(/WORKER_CONCURRENCY/)
      expect(configError.code).toBe('CONFIG_INVALID')
      expect(configError.retryable).toBe(false)
    }
  })

  test('derives the database path from DATA_DIR and trims values', () => {
    const config = loadConfig(baseEnv({ DATA_DIR: ' /data ', WEBHOOK_MAX_BODY_BYTES: '2048' }))
    expect(config.dataDir).toBe('/data')
    expect(config.databasePath).toBe('/data/blogwriter.db')
    expect(config.webhook.maxBodyBytes).toBe(2048)
    expect(() => loadConfig(baseEnv({ WEBHOOK_MAX_BODY_BYTES: '10' }))).toThrow(/WEBHOOK_MAX_BODY_BYTES/)
  })

  test('validates timeouts, lease and grace bounds', () => {
    expect(() => loadConfig(baseEnv({ GITHUB_TIMEOUT_MS: '500' }))).toThrow(/GITHUB_TIMEOUT_MS/)
    expect(() => loadConfig(baseEnv({ JOB_LEASE_MS: '1000' }))).toThrow(/JOB_LEASE_MS/)
    expect(() => loadConfig(baseEnv({ SHUTDOWN_GRACE_MS: '999' }))).toThrow(/SHUTDOWN_GRACE_MS/)
    expect(() => loadConfig(baseEnv({ MAX_DRAFT_FILE_BYTES: '10' }))).toThrow(/MAX_DRAFT_FILE_BYTES/)
    expect(() => loadConfig(baseEnv({ WORKER_CONCURRENCY: '0' }))).toThrow(/WORKER_CONCURRENCY/)
    expect(() => loadConfig(baseEnv({ WORKER_CONCURRENCY: '1.5' }))).toThrow(/WORKER_CONCURRENCY/)
  })

  test('parses blog settings and comma-separated authors', () => {
    const config = loadConfig(
      baseEnv({
        BLOG_REPO_OWNER: 'me',
        BLOG_REPO_NAME: 'blog',
        BLOG_BASE_BRANCH: 'main',
        BLOG_DEFAULT_AUTHORS: 'a, b',
        FREEZE_WHEN_READY_FOR_REVIEW: 'false'
      })
    )
    expect(config.blog).toMatchObject({
      owner: 'me',
      repo: 'blog',
      baseBranch: 'main',
      defaultAuthors: ['a', 'b'],
      freezeWhenReadyForReview: false
    })
  })

  test('empty style prompt file yields undefined', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blogwriter-style-empty-'))
    const stylePath = join(dir, 'style.md')
    writeFileSync(stylePath, '  \n')
    expect(loadConfig(baseEnv({ BLOG_STYLE_PROMPT_FILE: stylePath })).blog.stylePrompt).toBeUndefined()
  })
})
