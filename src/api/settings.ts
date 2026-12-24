import type { Context, Hono } from 'hono'
import { describeIssues, readJsonBody } from '@/api/dto'
import type { ApiDeps } from '@/api/routes'
import type { BlogwriterStore } from '@/db/store'
import type { Logger } from '@/logger'
import {
  findAgentSettingsProblems,
  type RuntimeAgentSettings,
  RuntimeAgentSettingsSchema,
  toPublicSettingsView
} from '@/settings/agent-settings'

export const AGENT_SETTINGS_KEY = 'agent_settings'
const MAX_JSON_BODY_BYTES = 65_536

interface LoadedOverrides {
  readonly overrides: RuntimeAgentSettings | null
  readonly updatedAtMs: number | null
  /** True when a stored document exists but no longer validates (it is then ignored, like the pipeline does). */
  readonly storedInvalid: boolean
}

const decodeStored = (valueJson: string): unknown => {
  try {
    return JSON.parse(valueJson)
  } catch {
    return undefined
  }
}

/** Reads `app_settings['agent_settings']`, re-validated with the strict schema on every read. */
export function loadAgentOverrides(store: BlogwriterStore, logger?: Logger): LoadedOverrides {
  const stored = store.getSettingJson(AGENT_SETTINGS_KEY)
  if (stored === null) return { overrides: null, updatedAtMs: null, storedInvalid: false }
  const parsed = RuntimeAgentSettingsSchema.safeParse(decodeStored(stored.valueJson))
  if (!parsed.success) {
    logger?.warn('stored agent settings are invalid; falling back to env defaults')
    return { overrides: null, updatedAtMs: stored.updatedAtMs, storedInvalid: true }
  }
  return { overrides: parsed.data, updatedAtMs: stored.updatedAtMs, storedInvalid: false }
}

/** Response body: secret-free view (`hasApiKey` only — the key itself never leaves the server). */
const view = (deps: ApiDeps, loaded: LoadedOverrides) => ({
  ok: true,
  ...toPublicSettingsView(deps.config, loaded.overrides),
  updatedAtMs: loaded.updatedAtMs,
  storedInvalid: loaded.storedInvalid
})

const getSettings = (deps: ApiDeps) => (c: Context) => c.json(view(deps, loadAgentOverrides(deps.store, deps.logger)))

/** Strict schema (unknown keys such as `apiKey` => 400) + effective-config invariants (=> 422) before persisting. */
const putSettings = (deps: ApiDeps) => async (c: Context) => {
  const body = await readJsonBody(c.req.raw, MAX_JSON_BODY_BYTES)
  if (!body.ok) return c.json({ ok: false, error: body.error }, body.status)
  const parsed = RuntimeAgentSettingsSchema.safeParse(body.value)
  if (!parsed.success) {
    return c.json({ ok: false, error: 'invalid_settings', issues: describeIssues(parsed.error.issues) }, 400)
  }
  const problems = findAgentSettingsProblems(deps.config, parsed.data)
  if (problems.length > 0) return c.json({ ok: false, error: 'invalid_agent_config', problems }, 422)
  const saved = deps.store.setSettingJson(AGENT_SETTINGS_KEY, JSON.stringify(parsed.data), deps.clock.nowMs())
  deps.logger.info('agent settings updated via admin api', {
    repoOverrides: parsed.data.repoOverrides === undefined ? 0 : Object.keys(parsed.data.repoOverrides).length
  })
  return c.json(view(deps, { overrides: parsed.data, updatedAtMs: saved.updatedAtMs, storedInvalid: false }), 200)
}

const deleteSettings = (deps: ApiDeps) => (c: Context) => {
  deps.store.deleteSetting(AGENT_SETTINGS_KEY)
  deps.logger.info('agent settings reset to env defaults via admin api')
  return c.json(view(deps, { overrides: null, updatedAtMs: null, storedInvalid: false }), 200)
}

export function registerSettingsRoutes(app: Hono, deps: ApiDeps): void {
  app.get('/api/settings', getSettings(deps))
  app.put('/api/settings', putSettings(deps))
  app.delete('/api/settings', deleteSettings(deps))
}
