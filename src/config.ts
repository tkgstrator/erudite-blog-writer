import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type AppConfig, loadConfigCore, resolvePrivateKeyPemCore } from '@/config-core'

/**
 * Bun/Node wrapper over the runtime-portable `@/config-core`. Only Bun-only entrypoints and tests may import this
 * module; shared code (webhook, pipeline, github, llm, api, ...) must import from `@/config-core`.
 */
export type {
  AdminConfig,
  AppConfig,
  BlogConfig,
  GitHubAuthConfig,
  LlmConfig,
  LlmProviderName,
  LogLevel,
  PolicyConfig,
  TargetBranchMode,
  WorkerConfig
} from '@/config-core'
export { ConfigError } from '@/config-core'

const readUtf8 = (path: string): string => readFileSync(path, 'utf8')

/** Accepts raw PEM (with literal `\n` escapes), base64-encoded PEM, or a PEM file path. */
export function resolvePrivateKeyPem(raw: string | undefined, path: string | undefined): string {
  return resolvePrivateKeyPemCore(raw, path, readUtf8)
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const config = loadConfigCore(env, { readFile: readUtf8, requireDataDir: true })
  return { ...config, databasePath: join(config.dataDir, 'blogwriter.db') }
}
