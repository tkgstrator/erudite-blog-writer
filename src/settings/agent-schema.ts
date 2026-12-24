import { z } from 'zod'
import { AGENT_EFFORTS } from '@/config-core'

/**
 * Zod schemas for the runtime Agent settings (Web UI -> SQLite `app_settings`). Pure and runtime-portable.
 * Secrets are NEVER part of these settings: API keys live only in env / secrets and are rejected (strict objects).
 */

export type AgentHarness = 'claude-code' | 'codex' | 'antigravity' | 'custom'

export const MAX_REPO_OVERRIDES = 100
export const MAX_BASE_URL_LENGTH = 512
export const MAX_MODEL_LENGTH = 200
export const MAX_STYLE_PROMPT_LENGTH = 8000

/** Lowercase `owner/repo` (no wildcards). */
export const REPO_OVERRIDE_KEY_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/

const isHttpUrlWithoutCredentials = (value: string): boolean => {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.hostname.length > 0 &&
      url.username === '' &&
      url.password === ''
    )
  } catch {
    return false
  }
}

const baseUrlField = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BASE_URL_LENGTH)
  .refine(isHttpUrlWithoutCredentials, { message: 'baseUrl must be an http(s) URL without credentials' })
  .nullable()

const stylePromptField = z
  .string()
  .trim()
  .max(MAX_STYLE_PROMPT_LENGTH)
  .nullable()
  .transform((value) => (value === null || value === '' ? null : value))

const providerField = z.enum(['openai', 'anthropic', 'google', 'openai-compatible'])
const modelField = z.string().trim().nonempty().max(MAX_MODEL_LENGTH)
const effortField = z.enum(AGENT_EFFORTS).describe('null clears the inherited value').nullable()
const structuredField = z.boolean().describe('null clears the inherited value').nullable()
const temperatureField = z.number().min(0).max(2)
const maxTokensField = z.number().int().min(512).max(32_768)

/**
 * Strict by design: unknown keys (notably `apiKey` / `LLM_API_KEY`) are rejected instead of silently dropped.
 * `null` explicitly clears an inherited value (`baseUrl`, `supportsStructuredOutputs`, `stylePrompt`, `effort`).
 */
export const RepoAgentOverrideSchema = z.strictObject({
  provider: providerField.optional(),
  model: modelField.optional(),
  effort: effortField.optional(),
  baseUrl: baseUrlField.optional(),
  supportsStructuredOutputs: structuredField.optional(),
  temperature: temperatureField.optional(),
  maxTokens: maxTokensField.optional(),
  stylePrompt: stylePromptField.optional()
})

/** One role (Writer / Editor). Strict: API keys live ONLY in env / secrets and are rejected here. */
export const RoleAgentConfigSchema = z.strictObject({
  harness: z.enum(['claude-code', 'codex', 'antigravity', 'custom']).optional(),
  provider: providerField.optional(),
  model: modelField.optional(),
  effort: effortField.optional(),
  baseUrl: baseUrlField.optional(),
  supportsStructuredOutputs: structuredField.optional(),
  temperature: temperatureField.optional(),
  maxTokens: maxTokensField.optional(),
  /** Editor: automatic post-write polish. Ignored for the Writer, which is always active. */
  enabled: z.boolean().default(false),
  instructions: stylePromptField.optional()
})

const repoOverridesField = z
  .record(
    z.string().regex(REPO_OVERRIDE_KEY_PATTERN, 'repoOverrides keys must be lowercase owner/repo'),
    RepoAgentOverrideSchema
  )
  .refine((record) => Object.keys(record).length <= MAX_REPO_OVERRIDES, {
    message: `repoOverrides allows at most ${MAX_REPO_OVERRIDES} entries`
  })

export const RuntimeAgentSettingsSchema = z.strictObject({
  ...RepoAgentOverrideSchema.shape,
  roles: z
    .strictObject({ writer: RoleAgentConfigSchema.optional(), editor: RoleAgentConfigSchema.optional() })
    .optional(),
  repoOverrides: repoOverridesField.optional()
})

export type RoleAgentConfig = Readonly<z.infer<typeof RoleAgentConfigSchema>>

export type AgentOverrideFields = Readonly<z.infer<typeof RepoAgentOverrideSchema>>
export type RuntimeAgentSettings = Readonly<z.infer<typeof RuntimeAgentSettingsSchema>>
