import { z } from 'zod'
import { formatDateInZone } from '@/clock'
import type { LlmConfig } from '@/config-llm'
import { AGENT_EFFORTS, buildLlmConfig, describeLlmEnvProblem } from '@/config-llm'
import { NonRetryableError } from '@/types'

export type { AgentEffort, LlmConfig, LlmProviderName, ProviderKeyMap } from '@/config-llm'
export { AGENT_EFFORTS, CLOUD_PROVIDERS } from '@/config-llm'

// Runtime-portable config core (Docker/Bun + Workers): no `node:*`, `bun:*` or env access; files via `readFile`.

/** Startup configuration error. Entrypoints must exit with code 1. */
export class ConfigError extends NonRetryableError {
  constructor(message: string) {
    super('CONFIG_INVALID', message)
  }
}

export type TargetBranchMode = 'default' | 'allowlist' | 'any'
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export const ADMIN_API_TOKEN_MIN_LENGTH = 32

const REPO_PATTERN = /^[a-z0-9_.-]+\/(?:[a-z0-9_.-]+|\*)$/

const nonEmpty = z.string().trim().nonempty()
const optionalText = nonEmpty.optional()
const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false'])
    .default(fallback ? 'true' : 'false')
    .transform((value) => value === 'true')
const int = (min: number, max: number, fallback: number) => z.coerce.number().int().min(min).max(max).default(fallback)
const httpUrl = z.url({ protocol: /^https?$/ }).optional()
const optionalId = z.coerce.number().int().positive().optional()
const csv = (fallback = '') =>
  z
    .string()
    .describe('Comma-separated list; empty means none')
    .default(fallback)
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    )
const repoList = csv().transform((items, ctx) => {
  const lowered = items.map((item) => item.toLowerCase())
  const invalid = lowered.filter((item) => !REPO_PATTERN.test(item))
  if (invalid.length > 0) ctx.addIssue({ code: 'custom', message: `Invalid repo pattern(s): ${invalid.join(', ')}` })
  return lowered
})

const EnvSchema = z.object({
  PORT: int(1, 65_535, 3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATA_DIR: optionalText,
  WEBHOOK_MAX_BODY_BYTES: int(1024, 26_214_400, 1_048_576),
  GITHUB_WEBHOOK_SECRET: nonEmpty,
  GITHUB_AUTH_MODE: z.enum(['pat', 'app']).default('pat'),
  GITHUB_TOKEN: optionalText,
  BLOG_GITHUB_TOKEN: optionalText,
  GITHUB_APP_ID: optionalId,
  GITHUB_APP_PRIVATE_KEY: optionalText,
  GITHUB_APP_PRIVATE_KEY_PATH: optionalText,
  GITHUB_APP_INSTALLATION_ID: optionalId,
  BLOG_GITHUB_APP_INSTALLATION_ID: optionalId,
  GITHUB_TIMEOUT_MS: int(1000, 120_000, 20_000),
  BLOG_REPO_OWNER: nonEmpty.default('tkgstrator'),
  BLOG_REPO_NAME: nonEmpty.default('erudite-blog-contents'),
  BLOG_BASE_BRANCH: nonEmpty.default('master'),
  BLOG_TIMEZONE: nonEmpty.default('Asia/Tokyo'),
  BLOG_DEFAULT_AUTHORS: csv('tkgstrator'),
  BLOG_STYLE_PROMPT: optionalText,
  BLOG_STYLE_PROMPT_FILE: optionalText,
  ADMIN_API_TOKEN: nonEmpty.min(ADMIN_API_TOKEN_MIN_LENGTH).optional(),
  FREEZE_WHEN_READY_FOR_REVIEW: flag(true),
  ALLOWED_REPOS: repoList,
  ALLOW_ALL_PUBLIC_REPOS: flag(false),
  ALLOW_PRIVATE_REPOS: flag(false),
  DENIED_REPOS: repoList,
  TARGET_BRANCH_MODE: z.enum(['default', 'allowlist', 'any']).default('default'),
  TARGET_BRANCH_ALLOWLIST: csv(),
  SKIP_LABELS: csv('no-blog,skip-blog').transform((items) => items.map((item) => item.toLowerCase())),
  IGNORE_BOT_PRS: flag(true),
  IGNORED_ACTORS: csv('dependabot[bot],renovate[bot],github-actions[bot]').transform((items) =>
    items.map((item) => item.toLowerCase())
  ),
  LLM_PROVIDER: z.enum(['openai', 'anthropic', 'google', 'openai-compatible']),
  LLM_MODEL: nonEmpty,
  // API keys / base URLs are env-only (Docker `.env` / Workers Secrets); never editable or exposed in the Web UI.
  LLM_API_KEY: optionalText,
  OPENAI_API_KEY: optionalText,
  ANTHROPIC_API_KEY: optionalText,
  GOOGLE_API_KEY: optionalText,
  GEMINI_API_KEY: optionalText,
  LLM_BASE_URL: httpUrl,
  OPENAI_BASE_URL: httpUrl,
  ANTHROPIC_BASE_URL: httpUrl,
  GOOGLE_BASE_URL: httpUrl,
  LLM_EFFORT: z.enum(AGENT_EFFORTS).optional(),
  LLM_SUPPORTS_STRUCTURED_OUTPUTS: z.enum(['true', 'false']).optional(),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.4),
  LLM_MAX_TOKENS: int(512, 32_768, 4096),
  LLM_TIMEOUT_MS: int(5000, 300_000, 90_000),
  WORKER_CONCURRENCY: int(1, 8, 2),
  JOB_LEASE_MS: int(30_000, 3_600_000, 120_000),
  SHUTDOWN_GRACE_MS: int(1000, 300_000, 25_000),
  // Capped at the 1 MB GitHub Contents API inline limit.
  MAX_DRAFT_FILE_BYTES: int(1024, 1_000_000, 524_288)
})

type Env = z.infer<typeof EnvSchema>

export type GitHubAuthConfig =
  | { readonly mode: 'pat'; readonly sourceToken: string; readonly blogToken: string }
  | {
      readonly mode: 'app'
      readonly appId: number
      readonly privateKeyPem: string
      readonly installationId: number | undefined
      readonly blogInstallationId: number | undefined
    }

export type BlogConfig = Readonly<{
  owner: string
  repo: string
  baseBranch: string
  timeZone: string
  defaultAuthors: readonly string[]
  stylePrompt: string | undefined
  freezeWhenReadyForReview: boolean
  maxDraftFileBytes: number
}>

export type PolicyConfig = Readonly<{
  allowedRepos: readonly string[]
  allowAllPublicRepos: boolean
  allowPrivateRepos: boolean
  deniedRepos: readonly string[]
  targetBranchMode: TargetBranchMode
  targetBranchAllowlist: readonly string[]
  skipLabels: readonly string[]
  ignoreBotPrs: boolean
  ignoredActors: readonly string[]
}>

export type WorkerConfig = Readonly<{ concurrency: number; leaseMs: number; shutdownGraceMs: number }>

export type AdminConfig = Readonly<{ token: string | undefined }>

export type AppConfig = Readonly<{
  port: number
  logLevel: LogLevel
  /** Empty string when the runtime has no filesystem (`requireDataDir: false` and `DATA_DIR` unset). */
  dataDir: string
  databasePath: string
  webhook: Readonly<{ secret: string; maxBodyBytes: number }>
  github: Readonly<{ auth: GitHubAuthConfig; timeoutMs: number }>
  blog: BlogConfig
  policy: PolicyConfig
  llm: LlmConfig
  worker: WorkerConfig
  admin: AdminConfig
}>

export interface LoadConfigCoreOptions {
  /** Synchronous file reader. Omit on Workers: `*_PATH` / `*_FILE` variables are then rejected. */
  readonly readFile?: (path: string) => string
  /** Default `true`: `DATA_DIR` falls back to `./data`. `false`: no default (Workers have no data directory). */
  readonly requireDataDir?: boolean
}

type FileReader = (path: string) => string
const readTextFile = (readFile: FileReader | undefined, path: string, label: string): string => {
  if (readFile === undefined) {
    throw new ConfigError(`${label}: file paths are not supported on this runtime (provide the value inline instead)`)
  }
  try {
    return readFile(path)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new ConfigError(`${label}: unable to read file (${reason})`)
  }
}

/** Portable base64 decode (no `Buffer`): lenient about URL-safe alphabet and missing padding. */
const decodeBase64Utf8 = (value: string): string => {
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
    return new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))
  } catch {
    return ''
  }
}

/** Accepts raw PEM (with literal `\n` escapes), base64-encoded PEM, or (with `readFile`) a PEM file path. */
export function resolvePrivateKeyPemCore(
  raw: string | undefined,
  path: string | undefined,
  readFile?: FileReader
): string {
  if (raw !== undefined && path !== undefined) {
    throw new ConfigError('Set only one of GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH')
  }
  const source = path === undefined ? raw : readTextFile(readFile, path, 'GITHUB_APP_PRIVATE_KEY_PATH')
  if (source === undefined) throw new ConfigError('GITHUB_AUTH_MODE=app requires GITHUB_APP_PRIVATE_KEY(_PATH)')
  const trimmed = source.trim()
  const pem = trimmed.includes('-----BEGIN') ? trimmed.replace(/\\n/g, '\n') : decodeBase64Utf8(trimmed).trim()
  if (!/^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+-----END [A-Z0-9 ]*PRIVATE KEY-----$/.test(pem)) {
    throw new ConfigError('GitHub App private key is not a valid PEM private key')
  }
  return `${pem}\n`
}

const resolveAuth = (env: Env, readFile: FileReader | undefined): GitHubAuthConfig => {
  if (env.GITHUB_AUTH_MODE === 'pat') {
    if (env.GITHUB_TOKEN === undefined) throw new ConfigError('GITHUB_AUTH_MODE=pat requires GITHUB_TOKEN')
    const blogToken = env.BLOG_GITHUB_TOKEN === undefined ? env.GITHUB_TOKEN : env.BLOG_GITHUB_TOKEN
    return { mode: 'pat', sourceToken: env.GITHUB_TOKEN, blogToken }
  }
  if (env.GITHUB_APP_ID === undefined) throw new ConfigError('GITHUB_AUTH_MODE=app requires GITHUB_APP_ID')
  return {
    mode: 'app',
    appId: env.GITHUB_APP_ID,
    privateKeyPem: resolvePrivateKeyPemCore(env.GITHUB_APP_PRIVATE_KEY, env.GITHUB_APP_PRIVATE_KEY_PATH, readFile),
    installationId: env.GITHUB_APP_INSTALLATION_ID,
    blogInstallationId: env.BLOG_GITHUB_APP_INSTALLATION_ID
  }
}

const assertRepoPolicy = (env: Env): void => {
  if (env.ALLOWED_REPOS.length === 0 && !env.ALLOW_ALL_PUBLIC_REPOS) {
    throw new ConfigError('Refusing to start: set ALLOWED_REPOS or explicitly ALLOW_ALL_PUBLIC_REPOS=true')
  }
  if (env.ALLOW_PRIVATE_REPOS && env.ALLOWED_REPOS.length === 0) {
    throw new ConfigError('ALLOW_PRIVATE_REPOS=true requires an explicit, non-empty ALLOWED_REPOS')
  }
  if (env.TARGET_BRANCH_MODE === 'allowlist' && env.TARGET_BRANCH_ALLOWLIST.length === 0) {
    throw new ConfigError('TARGET_BRANCH_MODE=allowlist requires a non-empty TARGET_BRANCH_ALLOWLIST')
  }
}

const resolveLlm = (env: Env): LlmConfig => {
  const problem = describeLlmEnvProblem(env)
  if (problem !== undefined) throw new ConfigError(problem)
  return buildLlmConfig(env)
}

const assertTimeZone = (timeZone: string): void => {
  try {
    formatDateInZone(0, timeZone)
  } catch {
    throw new ConfigError(`BLOG_TIMEZONE is not a valid IANA time zone: ${timeZone}`)
  }
}

const resolveStylePrompt = (env: Env, readFile: FileReader | undefined): string | undefined => {
  if (env.BLOG_STYLE_PROMPT !== undefined && env.BLOG_STYLE_PROMPT_FILE !== undefined) {
    throw new ConfigError('Set only one of BLOG_STYLE_PROMPT or BLOG_STYLE_PROMPT_FILE')
  }
  const text =
    env.BLOG_STYLE_PROMPT_FILE === undefined
      ? env.BLOG_STYLE_PROMPT
      : readTextFile(readFile, env.BLOG_STYLE_PROMPT_FILE, 'BLOG_STYLE_PROMPT_FILE')
  return text === undefined || text.trim() === '' ? undefined : text.trim()
}

const normalizeEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) =>
      typeof value !== 'string' || value.trim() === '' ? [] : [[key, value.trim()] as const]
    )
  )

/** Without a file reader (Workers) path-based variables are rejected up front, regardless of auth mode. */
const assertNoFilePaths = (env: Env): void => {
  if (env.GITHUB_APP_PRIVATE_KEY_PATH !== undefined) {
    throw new ConfigError('GITHUB_APP_PRIVATE_KEY_PATH is not supported on this runtime; use GITHUB_APP_PRIVATE_KEY')
  }
  if (env.BLOG_STYLE_PROMPT_FILE !== undefined) {
    throw new ConfigError('BLOG_STYLE_PROMPT_FILE is not supported on this runtime; use BLOG_STYLE_PROMPT')
  }
}

export function loadConfigCore(
  env: Record<string, string | undefined>,
  options: LoadConfigCoreOptions = {}
): AppConfig {
  const parsed = EnvSchema.safeParse(normalizeEnv(env))
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    throw new ConfigError(`Invalid configuration: ${details}`)
  }
  const e = parsed.data
  const { readFile } = options
  if (readFile === undefined) assertNoFilePaths(e)
  assertRepoPolicy(e)
  assertTimeZone(e.BLOG_TIMEZONE)
  const stylePrompt = resolveStylePrompt(e, readFile)
  const dataDir = e.DATA_DIR === undefined ? (options.requireDataDir === false ? '' : './data') : e.DATA_DIR
  return {
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    dataDir,
    databasePath: dataDir === '' ? 'blogwriter.db' : `${dataDir.replace(/\/+$/, '')}/blogwriter.db`,
    webhook: { secret: e.GITHUB_WEBHOOK_SECRET, maxBodyBytes: e.WEBHOOK_MAX_BODY_BYTES },
    github: { auth: resolveAuth(e, readFile), timeoutMs: e.GITHUB_TIMEOUT_MS },
    blog: {
      owner: e.BLOG_REPO_OWNER,
      repo: e.BLOG_REPO_NAME,
      baseBranch: e.BLOG_BASE_BRANCH,
      timeZone: e.BLOG_TIMEZONE,
      defaultAuthors: e.BLOG_DEFAULT_AUTHORS,
      stylePrompt,
      freezeWhenReadyForReview: e.FREEZE_WHEN_READY_FOR_REVIEW,
      maxDraftFileBytes: e.MAX_DRAFT_FILE_BYTES
    },
    policy: {
      allowedRepos: e.ALLOWED_REPOS,
      allowAllPublicRepos: e.ALLOW_ALL_PUBLIC_REPOS,
      allowPrivateRepos: e.ALLOW_PRIVATE_REPOS,
      deniedRepos: e.DENIED_REPOS,
      targetBranchMode: e.TARGET_BRANCH_MODE,
      targetBranchAllowlist: e.TARGET_BRANCH_ALLOWLIST,
      skipLabels: e.SKIP_LABELS,
      ignoreBotPrs: e.IGNORE_BOT_PRS,
      ignoredActors: e.IGNORED_ACTORS
    },
    llm: resolveLlm(e),
    worker: { concurrency: e.WORKER_CONCURRENCY, leaseMs: e.JOB_LEASE_MS, shutdownGraceMs: e.SHUTDOWN_GRACE_MS },
    admin: { token: e.ADMIN_API_TOKEN }
  }
}
