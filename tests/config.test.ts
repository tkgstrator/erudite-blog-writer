import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, loadConfig, resolvePrivateKeyPem } from '@/config'
import { ADMIN_API_TOKEN_MIN_LENGTH, loadConfigCore } from '@/config-core'

const baseEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  GITHUB_WEBHOOK_SECRET: 'whsec-test',
  GITHUB_TOKEN: 'ghp_testtokenvalue000000000000',
  LLM_PROVIDER: 'openai',
  LLM_MODEL: 'gpt-test',
  LLM_API_KEY: 'sk-test',
  ALLOWED_REPOS: 'Owner/Repo',
  ...overrides
})

describe('loadConfig fail-closed repo policy', () => {
  test('rejects empty ALLOWED_REPOS without ALLOW_ALL_PUBLIC_REPOS', () => {
    expect(() => loadConfig(baseEnv({ ALLOWED_REPOS: '' }))).toThrow(ConfigError)
    expect(() => loadConfig(baseEnv({ ALLOWED_REPOS: undefined, ALLOW_ALL_PUBLIC_REPOS: 'false' }))).toThrow(
      /ALLOWED_REPOS/
    )
  })

  test('accepts ALLOW_ALL_PUBLIC_REPOS=true with empty allowlist', () => {
    const config = loadConfig(baseEnv({ ALLOWED_REPOS: '', ALLOW_ALL_PUBLIC_REPOS: 'true' }))
    expect(config.policy.allowAllPublicRepos).toBe(true)
    expect(config.policy.allowedRepos).toEqual([])
    expect(config.policy.allowPrivateRepos).toBe(false)
  })

  test('ALLOW_PRIVATE_REPOS defaults to false and requires explicit ALLOWED_REPOS', () => {
    expect(loadConfig(baseEnv()).policy.allowPrivateRepos).toBe(false)
    expect(() =>
      loadConfig(baseEnv({ ALLOWED_REPOS: '', ALLOW_ALL_PUBLIC_REPOS: 'true', ALLOW_PRIVATE_REPOS: 'true' }))
    ).toThrow(/ALLOW_PRIVATE_REPOS/)
    expect(loadConfig(baseEnv({ ALLOW_PRIVATE_REPOS: 'true' })).policy.allowPrivateRepos).toBe(true)
  })

  test('normalizes repo lists to lowercase and validates patterns', () => {
    const config = loadConfig(baseEnv({ ALLOWED_REPOS: ' Owner/Repo , other/* ', DENIED_REPOS: 'Evil/*' }))
    expect(config.policy.allowedRepos).toEqual(['owner/repo', 'other/*'])
    expect(config.policy.deniedRepos).toEqual(['evil/*'])
    expect(() => loadConfig(baseEnv({ ALLOWED_REPOS: 'not-a-repo' }))).toThrow(/Invalid repo pattern/)
  })

  test('rejects invalid booleans instead of treating them as false', () => {
    expect(() => loadConfig(baseEnv({ ALLOW_ALL_PUBLIC_REPOS: 'yes' }))).toThrow(ConfigError)
  })

  test('allowlist branch mode requires a non-empty branch allowlist', () => {
    expect(() => loadConfig(baseEnv({ TARGET_BRANCH_MODE: 'allowlist' }))).toThrow(/TARGET_BRANCH_ALLOWLIST/)
    const config = loadConfig(baseEnv({ TARGET_BRANCH_MODE: 'allowlist', TARGET_BRANCH_ALLOWLIST: 'main,release' }))
    expect(config.policy.targetBranchAllowlist).toEqual(['main', 'release'])
  })
})

describe('loadConfig defaults and validation', () => {
  test('MAX_DRAFT_FILE_BYTES is capped at the 1 MB GitHub Contents API limit', () => {
    expect(loadConfig(baseEnv({ MAX_DRAFT_FILE_BYTES: '1000000' })).blog.maxDraftFileBytes).toBe(1_000_000)
    expect(() => loadConfig(baseEnv({ MAX_DRAFT_FILE_BYTES: '1000001' }))).toThrow(/MAX_DRAFT_FILE_BYTES/)
  })

  test('applies documented defaults', () => {
    const config = loadConfig(baseEnv())
    expect(config.port).toBe(3000)
    expect(config.webhook.maxBodyBytes).toBe(1_048_576)
    expect(config.blog).toMatchObject({
      owner: 'tkgstrator',
      repo: 'erudite-blog-contents',
      baseBranch: 'master',
      timeZone: 'Asia/Tokyo',
      defaultAuthors: ['tkgstrator'],
      freezeWhenReadyForReview: true,
      maxDraftFileBytes: 524_288
    })
    expect(config.policy.skipLabels).toEqual(['no-blog', 'skip-blog'])
    expect(config.policy.ignoredActors).toEqual(['dependabot[bot]', 'renovate[bot]', 'github-actions[bot]'])
    expect(config.worker).toEqual({ concurrency: 2, leaseMs: 120_000, shutdownGraceMs: 25_000 })
    expect(config.llm).toMatchObject({ temperature: 0.4, maxTokens: 4096, timeoutMs: 90_000 })
    expect(config.llm.supportsStructuredOutputs).toBe(true)
    expect(config.databasePath).toBe(join('./data', 'blogwriter.db'))
  })

  test('treats blank values as unset', () => {
    const config = loadConfig(baseEnv({ BLOG_GITHUB_TOKEN: '', PORT: '  ', LLM_BASE_URL: '' }))
    expect(config.port).toBe(3000)
    expect(config.github.auth).toEqual({
      mode: 'pat',
      sourceToken: 'ghp_testtokenvalue000000000000',
      blogToken: 'ghp_testtokenvalue000000000000'
    })
  })

  test('uses BLOG_GITHUB_TOKEN for the blog repository when set', () => {
    const config = loadConfig(baseEnv({ BLOG_GITHUB_TOKEN: 'ghp_blog' }))
    expect(config.github.auth).toMatchObject({ mode: 'pat', blogToken: 'ghp_blog' })
  })

  test('requires the webhook secret and PAT', () => {
    expect(() => loadConfig(baseEnv({ GITHUB_WEBHOOK_SECRET: '' }))).toThrow(/GITHUB_WEBHOOK_SECRET/)
    expect(() => loadConfig(baseEnv({ GITHUB_TOKEN: undefined }))).toThrow(/GITHUB_TOKEN/)
  })

  test('enforces numeric ranges', () => {
    expect(() => loadConfig(baseEnv({ WORKER_CONCURRENCY: '9' }))).toThrow(/WORKER_CONCURRENCY/)
    expect(() => loadConfig(baseEnv({ LLM_TEMPERATURE: '2.5' }))).toThrow(/LLM_TEMPERATURE/)
    expect(() => loadConfig(baseEnv({ LLM_MAX_TOKENS: '100' }))).toThrow(/LLM_MAX_TOKENS/)
    expect(loadConfig(baseEnv({ WORKER_CONCURRENCY: '8' })).worker.concurrency).toBe(8)
  })

  test('rejects invalid time zones', () => {
    expect(() => loadConfig(baseEnv({ BLOG_TIMEZONE: 'Mars/Olympus' }))).toThrow(/BLOG_TIMEZONE/)
  })
})

describe('loadConfig LLM provider rules', () => {
  test('cloud providers require an API key', () => {
    expect(() => loadConfig(baseEnv({ LLM_API_KEY: undefined }))).toThrow(/LLM_API_KEY/)
  })

  test('openai-compatible requires base URL, allows no key, defaults structured outputs off', () => {
    expect(() => loadConfig(baseEnv({ LLM_PROVIDER: 'openai-compatible', LLM_API_KEY: undefined }))).toThrow(
      /LLM_BASE_URL/
    )
    const config = loadConfig(
      baseEnv({ LLM_PROVIDER: 'openai-compatible', LLM_API_KEY: undefined, LLM_BASE_URL: 'http://localhost:11434/v1' })
    )
    expect(config.llm).toMatchObject({ provider: 'openai-compatible', apiKey: '', supportsStructuredOutputs: false })
    const forced = loadConfig(
      baseEnv({
        LLM_PROVIDER: 'openai-compatible',
        LLM_BASE_URL: 'http://localhost:11434/v1',
        LLM_SUPPORTS_STRUCTURED_OUTPUTS: 'true'
      })
    )
    expect(forced.llm.supportsStructuredOutputs).toBe(true)
  })

  test('rejects unknown providers and non-http base URLs', () => {
    expect(() => loadConfig(baseEnv({ LLM_PROVIDER: 'mystery' }))).toThrow(/LLM_PROVIDER/)
    expect(() => loadConfig(baseEnv({ LLM_BASE_URL: 'file:///etc/passwd' }))).toThrow(/LLM_BASE_URL/)
  })
})

describe('GitHub App auth and file-based settings', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trim()

  test('accepts escaped PEM, base64 PEM and PEM file path', () => {
    const escaped = pem.replace(/\n/g, '\\n')
    expect(resolvePrivateKeyPem(escaped, undefined)).toBe(`${pem}\n`)
    expect(resolvePrivateKeyPem(Buffer.from(pem).toString('base64'), undefined)).toBe(`${pem}\n`)
    const dir = mkdtempSync(join(tmpdir(), 'blogwriter-config-'))
    const keyPath = join(dir, 'app.pem')
    writeFileSync(keyPath, pem)
    const config = loadConfig(
      baseEnv({
        GITHUB_AUTH_MODE: 'app',
        GITHUB_TOKEN: undefined,
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY_PATH: keyPath
      })
    )
    expect(config.github.auth).toMatchObject({ mode: 'app', appId: 123, privateKeyPem: `${pem}\n` })
  })

  test('rejects garbage keys, missing keys and ambiguous key sources', () => {
    expect(() => resolvePrivateKeyPem('not a key', undefined)).toThrow(ConfigError)
    expect(() => loadConfig(baseEnv({ GITHUB_AUTH_MODE: 'app', GITHUB_APP_ID: '1' }))).toThrow(/PRIVATE_KEY/)
    expect(() => resolvePrivateKeyPem(pem, '/tmp/x.pem')).toThrow(/only one/)
    expect(() => loadConfig(baseEnv({ GITHUB_AUTH_MODE: 'app' }))).toThrow(/GITHUB_APP_ID/)
  })

  test('loads BLOG_STYLE_PROMPT_FILE and fails closed on unreadable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blogwriter-style-'))
    const stylePath = join(dir, 'style.md')
    writeFileSync(stylePath, '  です・ます調で書く  \n')
    expect(loadConfig(baseEnv({ BLOG_STYLE_PROMPT_FILE: stylePath })).blog.stylePrompt).toBe('です・ます調で書く')
    expect(() => loadConfig(baseEnv({ BLOG_STYLE_PROMPT_FILE: join(dir, 'missing.md') }))).toThrow(
      /BLOG_STYLE_PROMPT_FILE/
    )
  })
})

describe('ADMIN_API_TOKEN', () => {
  test('requires at least 32 characters; blank or unset disables the admin API', () => {
    expect(ADMIN_API_TOKEN_MIN_LENGTH).toBe(32)
    expect(() => loadConfig(baseEnv({ ADMIN_API_TOKEN: 'x'.repeat(31) }))).toThrow(/ADMIN_API_TOKEN/)
    expect(loadConfig(baseEnv({ ADMIN_API_TOKEN: 'x'.repeat(32) })).admin.token).toBe('x'.repeat(32))
    expect(loadConfig(baseEnv({ ADMIN_API_TOKEN: `  ${'y'.repeat(40)}  ` })).admin.token).toBe('y'.repeat(40))
    expect(loadConfig(baseEnv({ ADMIN_API_TOKEN: '   ' })).admin.token).toBeUndefined()
    expect(loadConfig(baseEnv()).admin.token).toBeUndefined()
  })
})

describe('BLOG_STYLE_PROMPT', () => {
  test('inline prompt is trimmed; blank means unset', () => {
    expect(loadConfig(baseEnv({ BLOG_STYLE_PROMPT: '  です・ます調  ' })).blog.stylePrompt).toBe('です・ます調')
    expect(loadConfig(baseEnv({ BLOG_STYLE_PROMPT: '  ' })).blog.stylePrompt).toBeUndefined()
    expect(loadConfig(baseEnv()).blog.stylePrompt).toBeUndefined()
  })

  test('is mutually exclusive with BLOG_STYLE_PROMPT_FILE', () => {
    const dir = mkdtempSync(join(tmpdir(), 'blogwriter-style-'))
    const stylePath = join(dir, 'style.md')
    writeFileSync(stylePath, 'file prompt')
    expect(() => loadConfig(baseEnv({ BLOG_STYLE_PROMPT: 'inline', BLOG_STYLE_PROMPT_FILE: stylePath }))).toThrow(
      /only one of BLOG_STYLE_PROMPT or BLOG_STYLE_PROMPT_FILE/
    )
  })
})

describe('loadConfigCore (runtime-portable)', () => {
  const workers = (overrides: Record<string, string | undefined> = {}) =>
    loadConfigCore(baseEnv(overrides), { requireDataDir: false })

  test('requireDataDir: false has no data directory default', () => {
    const config = workers()
    expect(config.dataDir).toBe('')
    expect(config.databasePath).toBe('blogwriter.db')
    expect(workers({ DATA_DIR: '/var/lib/bw/' }).databasePath).toBe('/var/lib/bw/blogwriter.db')
    expect(loadConfigCore(baseEnv()).dataDir).toBe('./data')
  })

  test('rejects file-path variables when no readFile is provided (even in PAT mode)', () => {
    expect(() => workers({ BLOG_STYLE_PROMPT_FILE: '/etc/style.md' })).toThrow(ConfigError)
    expect(() => workers({ BLOG_STYLE_PROMPT_FILE: '/etc/style.md' })).toThrow(/use BLOG_STYLE_PROMPT/)
    expect(() => workers({ GITHUB_APP_PRIVATE_KEY_PATH: '/etc/key.pem' })).toThrow(/use GITHUB_APP_PRIVATE_KEY/)
    expect(() =>
      workers({ GITHUB_AUTH_MODE: 'app', GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_PATH: '/etc/key.pem' })
    ).toThrow(/not supported on this runtime/)
    expect(workers({ BLOG_STYLE_PROMPT: 'inline only' }).blog.stylePrompt).toBe('inline only')
  })

  test('uses the injected readFile and wraps its failures', () => {
    const reads: string[] = []
    const readFile = (path: string): string => {
      reads.push(path)
      if (path.endsWith('missing.md')) throw new Error('ENOENT')
      return '  from reader  '
    }
    const config = loadConfigCore(baseEnv({ BLOG_STYLE_PROMPT_FILE: '/x/style.md' }), { readFile })
    expect(config.blog.stylePrompt).toBe('from reader')
    expect(reads).toEqual(['/x/style.md'])
    expect(() => loadConfigCore(baseEnv({ BLOG_STYLE_PROMPT_FILE: '/x/missing.md' }), { readFile })).toThrow(
      /BLOG_STYLE_PROMPT_FILE: unable to read file \(ENOENT\)/
    )
  })
})
