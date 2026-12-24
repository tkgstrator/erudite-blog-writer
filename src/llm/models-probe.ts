import type { LlmProviderName, ProviderKeyMap } from '@/config-llm'
import type { AgentHarness } from '@/settings/agent-schema'

/**
 * Env-only live model discovery probes (`GET {base}/models` per provider). Runtime-portable (Bun + Workers).
 * Fail-open: every probe resolves to a status; error codes are short and never carry URLs, headers or bodies.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface DiscoveredModel {
  readonly id: string
  readonly provider: LlmProviderName
  readonly harness: AgentHarness
}

export interface ProviderModelsStatus {
  readonly provider: LlmProviderName
  readonly status: 'ok' | 'unconfigured' | 'error'
  readonly count: number
  readonly error?: string
}

export interface ProviderProbeResult {
  readonly status: ProviderModelsStatus
  readonly models: readonly DiscoveredModel[]
}

export interface ProbeCredentials {
  readonly providerApiKeys: ProviderKeyMap
  readonly providerBaseUrls: ProviderKeyMap
}

export const MODEL_PROVIDERS: readonly LlmProviderName[] = ['openai', 'anthropic', 'google', 'openai-compatible']
export const PROBE_TIMEOUT_MS = 5_000
export const MAX_MODELS_BODY_BYTES = 512 * 1024
export const MAX_MODELS_PER_PROVIDER = 500
export const MAX_MODEL_ID_LENGTH = 200

const USER_AGENT = 'blogwriter/0.1'
const DEFAULT_BASE_URLS: Readonly<Record<Exclude<LlmProviderName, 'openai-compatible'>, string>> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  google: 'https://generativelanguage.googleapis.com'
}

const OPENAI_FAMILY = /^(gpt|o1|o3|o4|chatgpt)/

/** Maps a model id to the agent harness that runs it, falling back to the provider's native harness. */
export function classifyModelHarness(id: string, provider: LlmProviderName): AgentHarness {
  const lower = id.toLowerCase()
  if (lower.includes('claude')) return 'claude-code'
  if (OPENAI_FAMILY.test(lower) || lower.includes('codex')) return 'codex'
  if (lower.includes('gemini') || lower.includes('gemma')) return 'antigravity'
  if (provider === 'anthropic') return 'claude-code'
  if (provider === 'openai') return 'codex'
  if (provider === 'google') return 'antigravity'
  return 'custom'
}

interface ProbePlan {
  readonly candidates: readonly string[]
  readonly headers: Readonly<Record<string, string>>
}

type PlanResult = ProbePlan | 'unconfigured' | 'invalid_base_url'

const stripTrailingSlashes = (value: string): string => value.trim().replace(/\/+$/, '')

/** Returns the trimmed base and its URL pathname (sans trailing slash), or `null` for non-http(s) / invalid URLs. */
const parseBase = (raw: string): { readonly base: string; readonly path: string } | null => {
  const base = stripTrailingSlashes(raw)
  try {
    const url = new URL(base)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return { base, path: stripTrailingSlashes(url.pathname) }
  } catch {
    return null
  }
}

/** Gateways may be configured with or without `/v1`: try the most likely `/models` URL first, then the other. */
export function openAiModelCandidates(rawBase: string): readonly string[] | null {
  const parsed = parseBase(rawBase)
  if (parsed === null) return null
  const { base, path } = parsed
  if (path === '') return [`${base}/v1/models`, `${base}/models`]
  if (path.endsWith('/v1')) return [`${base}/models`]
  return [`${base}/models`, `${base}/v1/models`]
}

const baseHeaders = { Accept: 'application/json', 'User-Agent': USER_AGENT } as const

const withBase = (configured: string | undefined, fallback: string): string =>
  configured === undefined ? fallback : configured

const planProbe = (provider: LlmProviderName, creds: ProbeCredentials): PlanResult => {
  const apiKey = creds.providerApiKeys[provider]
  const configuredBase = creds.providerBaseUrls[provider]
  if (provider === 'openai-compatible') {
    if (configuredBase === undefined) return 'unconfigured'
    const candidates = openAiModelCandidates(configuredBase)
    if (candidates === null) return 'invalid_base_url'
    const keyless = apiKey === undefined || apiKey === ''
    return { candidates, headers: keyless ? { ...baseHeaders } : { ...baseHeaders, Authorization: `Bearer ${apiKey}` } }
  }
  if (apiKey === undefined) return 'unconfigured'
  const parsed = parseBase(withBase(configuredBase, DEFAULT_BASE_URLS[provider]))
  if (parsed === null) return 'invalid_base_url'
  if (provider === 'openai') {
    const candidates = openAiModelCandidates(parsed.base)
    if (candidates === null) return 'invalid_base_url'
    return { candidates, headers: { ...baseHeaders, Authorization: `Bearer ${apiKey}` } }
  }
  if (provider === 'anthropic') {
    const prefix = parsed.path.endsWith('/v1') ? parsed.base : `${parsed.base}/v1`
    return {
      candidates: [`${prefix}/models?limit=1000`],
      headers: { ...baseHeaders, 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    }
  }
  const versioned = parsed.path.endsWith('/v1beta') || parsed.path.endsWith('/v1')
  const prefix = versioned ? parsed.base : `${parsed.base}/v1beta`
  return { candidates: [`${prefix}/models?pageSize=1000`], headers: { ...baseHeaders, 'x-goog-api-key': apiKey } }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const pickStrings = (items: unknown, key: string): readonly string[] | null => {
  if (!Array.isArray(items)) return null
  return items.flatMap((item) => {
    if (!isRecord(item)) return []
    const value = item[key]
    return typeof value === 'string' ? [value] : []
  })
}

/** Trims, drops empty / over-long ids, de-duplicates preserving order and caps the list. */
const normalizeIds = (ids: readonly string[]): readonly string[] =>
  [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0 && id.length <= MAX_MODEL_ID_LENGTH))].slice(
    0,
    MAX_MODELS_PER_PROVIDER
  )

/** Extracts model ids from a provider's list response, or `null` when the JSON has an unexpected shape. */
export function extractModelIds(provider: LlmProviderName, payload: unknown): readonly string[] | null {
  if (provider === 'google') {
    const names = isRecord(payload) ? pickStrings(payload.models, 'name') : null
    return names === null ? null : normalizeIds(names.map((name) => name.trim().replace(/^models\//, '')))
  }
  const ids = Array.isArray(payload)
    ? pickStrings(payload, 'id')
    : isRecord(payload)
      ? pickStrings(payload.data, 'id')
      : null
  return ids === null ? null : normalizeIds(ids)
}

const cancelBody = (response: Response): void => {
  response.body?.cancel().catch(() => undefined)
}

type ReadOutcome = { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false }

const concat = (chunks: readonly Uint8Array[], total: number): Uint8Array => {
  const out = new Uint8Array(total)
  chunks.reduce((offset, chunk) => {
    out.set(chunk, offset)
    return offset + chunk.byteLength
  }, 0)
  return out
}

/** Streams the body, cancelling it the moment the cumulative size exceeds `maxBytes`. */
async function readResponseWithLimit(response: Response, maxBytes: number): Promise<ReadOutcome> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    cancelBody(response)
    return { ok: false }
  }
  if (response.body === null) return { ok: true, bytes: new Uint8Array(0) }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  const pump = async (total: number): Promise<ReadOutcome> => {
    const next = await reader.read()
    if (next.done) return { ok: true, bytes: concat(chunks, total) }
    const size = total + next.value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined)
      return { ok: false }
    }
    chunks.push(next.value)
    return pump(size)
  }
  return pump(0)
}

type CandidateOutcome =
  | { readonly kind: 'ok'; readonly ids: readonly string[] }
  | { readonly kind: 'retry'; readonly error: string }
  | { readonly kind: 'fatal'; readonly error: string }

const parseJson = (bytes: Uint8Array): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) }
  } catch {
    return { ok: false }
  }
}

const classifyFetchError = (error: unknown): string =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'network_error'

async function probeCandidate(
  fetchImpl: FetchLike,
  provider: LlmProviderName,
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal
): Promise<CandidateOutcome> {
  try {
    const response = await fetchImpl(url, { method: 'GET', headers: { ...headers }, redirect: 'manual', signal })
    if (!response.ok) {
      cancelBody(response)
      return { kind: 'retry', error: `http_${response.status}` }
    }
    if (response.headers.get('content-type')?.toLowerCase().includes('html') === true) {
      cancelBody(response)
      return { kind: 'retry', error: 'invalid_json' }
    }
    const body = await readResponseWithLimit(response, MAX_MODELS_BODY_BYTES)
    if (!body.ok) return { kind: 'fatal', error: 'response_too_large' }
    const json = parseJson(body.bytes)
    if (!json.ok) return { kind: 'retry', error: 'invalid_json' }
    const ids = extractModelIds(provider, json.value)
    return ids === null ? { kind: 'retry', error: 'invalid_response' } : { kind: 'ok', ids }
  } catch (error) {
    return { kind: 'fatal', error: classifyFetchError(error) }
  }
}

/** The first "informative" failure wins; `http_404` / `invalid_json` from a wrong-path guess are overridden. */
const pickError = (errors: readonly string[]): string => {
  const informative = errors.find((error) => error !== 'http_404' && error !== 'invalid_json')
  if (informative !== undefined) return informative
  const last = errors.at(-1)
  return last === undefined ? 'network_error' : last
}

const errorResult = (provider: LlmProviderName, error: string): ProviderProbeResult => ({
  status: { provider, status: 'error', count: 0, error },
  models: []
})

const runCandidates = async (
  fetchImpl: FetchLike,
  provider: LlmProviderName,
  plan: ProbePlan,
  signal: AbortSignal,
  index: number,
  errors: readonly string[]
): Promise<ProviderProbeResult> => {
  const url = plan.candidates[index]
  if (url === undefined) return errorResult(provider, pickError(errors))
  const outcome = await probeCandidate(fetchImpl, provider, url, plan.headers, signal)
  if (outcome.kind === 'fatal') return errorResult(provider, outcome.error)
  if (outcome.kind === 'retry')
    return runCandidates(fetchImpl, provider, plan, signal, index + 1, [...errors, outcome.error])
  const models = outcome.ids.map((id) => ({ id, provider, harness: classifyModelHarness(id, provider) }))
  return { status: { provider, status: 'ok', count: models.length }, models }
}

const probeSignal = (signal: AbortSignal | undefined): AbortSignal => {
  const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS)
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal])
}

/** `openai-compatible` inheriting the exact `(baseUrl, apiKey)` of `openai` would only duplicate its probe. */
const isCoveredByOpenAiProbe = (provider: LlmProviderName, creds: ProbeCredentials): boolean => {
  if (provider !== 'openai-compatible') return false
  const baseUrl = creds.providerBaseUrls['openai-compatible']
  const apiKey = creds.providerApiKeys.openai
  return (
    baseUrl !== undefined &&
    baseUrl === creds.providerBaseUrls.openai &&
    apiKey !== undefined &&
    apiKey === creds.providerApiKeys['openai-compatible']
  )
}

/** Probes one provider using env credentials only; unconfigured providers make zero network calls. */
export async function probeProvider(
  fetchImpl: FetchLike,
  provider: LlmProviderName,
  creds: ProbeCredentials,
  signal?: AbortSignal
): Promise<ProviderProbeResult> {
  if (isCoveredByOpenAiProbe(provider, creds))
    return { status: { provider, status: 'unconfigured', count: 0 }, models: [] }
  const plan = planProbe(provider, creds)
  if (plan === 'unconfigured') return { status: { provider, status: 'unconfigured', count: 0 }, models: [] }
  if (plan === 'invalid_base_url') return errorResult(provider, 'invalid_base_url')
  return runCandidates(fetchImpl, provider, plan, probeSignal(signal), 0, [])
}
