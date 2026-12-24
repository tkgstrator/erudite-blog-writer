import { APICallError, generateText, NoObjectGeneratedError, Output, type OutputInterface } from 'ai'
import { z } from 'zod'
import {
  type AppendSectionOutput,
  AppendSectionOutputSchema,
  type InitialDraftOutput,
  InitialDraftOutputSchema
} from '@/article/assembler'
import { validateMarkdownSafety } from '@/article/markdown'
import type { LlmConfig } from '@/config-core'
import {
  LlmRefusalError,
  LlmSchemaValidationError,
  LlmTransientError,
  LlmTruncatedError,
  LlmUnsupportedStructuredOutputError,
  NonRetryableError
} from '@/errors'
import { buildInitialPrompt, buildSectionUpdatePrompt, type ExistingArticleSummary } from '@/llm/prompt'
import { buildProviderOptions, type ProviderOptions } from '@/llm/provider'
import { redactSecrets } from '@/security/redact'
import type { PrPromptContext } from '@/types'

export type { ExistingArticleSummary } from '@/llm/prompt'

export interface ArticleGenerator {
  /** `focusNote` is an optional bounded operator request (see `buildInitialPrompt`). */
  generateInitialDraft(pr: PrPromptContext, signal: AbortSignal, focusNote?: string): Promise<InitialDraftOutput>
  generateAppendedSection(
    pr: PrPromptContext,
    existing: ExistingArticleSummary,
    signal: AbortSignal,
    focusNote?: string
  ): Promise<AppendSectionOutput>
}

/** Minimal slice of `generateText` the generator relies on (injectable for tests). */
export interface GenerateRequest {
  readonly model: Parameters<typeof generateText>[0]['model']
  readonly system: string
  readonly prompt: string
  readonly output?: OutputInterface
  readonly maxRetries: 0
  readonly maxOutputTokens: number
  readonly temperature: number
  readonly abortSignal: AbortSignal
  readonly providerOptions?: ProviderOptions
}

export interface GenerateOutcome {
  readonly text: string
  readonly finishReason: string
  /** Lazily parsed (may throw) when `output` was requested. */
  readonly output?: unknown
}

export type GenerateTextImpl = (request: GenerateRequest) => Promise<GenerateOutcome>

export interface ArticleGeneratorDeps {
  /** Runs before EVERY provider request, including the plain-text fallback; a rejection stops that request. */
  readonly beforeRequest?: (() => Promise<void>) | undefined
  readonly generateTextImpl?: GenerateTextImpl
}

const defaultGenerateText: GenerateTextImpl = async ({ system, ...rest }) =>
  generateText({ ...rest, instructions: system })

// Deliberately constraint-free: some providers reject length/count keywords in strict json_schema mode.
// Descriptions only (`.describe`) so the emitted JSON Schema never carries minLength/maxLength/minItems/maxItems.
const sectionHeading = z.string().describe('Section heading text')
const sectionMarkdown = z.string().describe('Section body (Markdown)')
const LooseInitialSchema = z.object({
  title: z.string().describe('Article title'),
  description: z.string().describe('Article description'),
  tags: z.array(z.string().describe('Tag')),
  introMarkdown: z.string().describe('Introduction (Markdown)'),
  sectionHeading,
  sectionMarkdown,
  summaryMarkdown: z.string().describe('Summary body (Markdown)')
})
const LooseSectionSchema = z.object({ sectionHeading, sectionMarkdown })

const MAX_TITLE = 120
const MAX_DESCRIPTION = 240
const MAX_HEADING = 100
const MAX_TAGS = 8
const MAX_TAG_LENGTH = 32
const MIN_TAG_LENGTH = 2

const text = (value: string, max?: number): string => {
  const redacted = redactSecrets(value).trim()
  return max === undefined ? redacted : redacted.slice(0, max).trim()
}

const oneLine = (value: string, max: number): string => text(value.replace(/\s+/g, ' '), max)
const heading = (value: string): string => oneLine(value.replace(/^(?:\s*#+)+\s*/, ''), MAX_HEADING)

export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const raw of tags) {
    const tag = redactSecrets(raw)
      .trim()
      .replace(/^#+/, '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, '-')
      .slice(0, MAX_TAG_LENGTH)
    if (tag.length >= MIN_TAG_LENGTH) seen.add(tag)
  }
  return [...seen].slice(0, MAX_TAGS)
}

const parseStrict = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
  throw new LlmSchemaValidationError(`LLM output failed validation: ${details}`)
}

const assertSafe = (...parts: readonly string[]): void => validateMarkdownSafety(parts.join('\n\n'))

/** Deterministic normalization + strict validation + redaction + Markdown safety for an initial draft. */
export function finalizeInitialDraft(raw: z.infer<typeof LooseInitialSchema>): InitialDraftOutput {
  const draft = parseStrict(InitialDraftOutputSchema, {
    title: oneLine(raw.title, MAX_TITLE),
    description: oneLine(raw.description, MAX_DESCRIPTION),
    tags: normalizeTags(raw.tags),
    introMarkdown: text(raw.introMarkdown),
    sectionHeading: heading(raw.sectionHeading),
    sectionMarkdown: text(raw.sectionMarkdown),
    summaryMarkdown: text(raw.summaryMarkdown)
  })
  assertSafe(draft.title, draft.description, draft.introMarkdown, draft.sectionHeading)
  assertSafe(draft.sectionMarkdown, draft.summaryMarkdown)
  return draft
}

export function finalizeSection(raw: z.infer<typeof LooseSectionSchema>): AppendSectionOutput {
  const section = parseStrict(AppendSectionOutputSchema, {
    sectionHeading: heading(raw.sectionHeading),
    sectionMarkdown: text(raw.sectionMarkdown)
  })
  assertSafe(section.sectionHeading, section.sectionMarkdown)
  return section
}

const OUTER_FENCE = /^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n```$/i

const tryParse = (text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/**
 * Extracts a JSON object. Order: the whole trimmed response, then the anchored OUTER code fence only
 * (inner fences inside string values are untouched), then the outermost braces for prose-wrapped output.
 */
export function extractJson(raw: string): unknown {
  const trimmed = raw.trim()
  const direct = tryParse(trimmed)
  if (direct.ok) return direct.value
  const fenced = OUTER_FENCE.exec(trimmed)
  const unfenced = fenced === null ? null : tryParse((fenced[1] === undefined ? '' : fenced[1]).trim())
  if (unfenced?.ok) return unfenced.value
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  const braces = start >= 0 && end > start ? tryParse(trimmed.slice(start, end + 1)) : null
  if (braces?.ok) return braces.value
  throw new LlmSchemaValidationError('LLM output was not valid JSON')
}

const UNSUPPORTED_FORMAT = /response_format|json_schema|structured|schema/i
const TRANSIENT_STATUS: ReadonlySet<number> = new Set([408, 409, 425, 429])

const isUnsupportedFormat = (error: unknown): boolean =>
  APICallError.isInstance(error) &&
  (error.statusCode === 400 || error.statusCode === 422) &&
  UNSUPPORTED_FORMAT.test(`${error.message} ${error.responseBody === undefined ? '' : error.responseBody}`)

/** Maps provider/network failures onto the shared error hierarchy. */
export function mapProviderError(error: unknown, signal: AbortSignal): unknown {
  if (error instanceof Error && 'retryable' in error) return error
  if (signal.aborted) return error
  if (APICallError.isInstance(error)) {
    const status = error.statusCode
    if (status === 401 || status === 403) {
      return new NonRetryableError('LLM_AUTH', `LLM provider rejected credentials (HTTP ${status})`, { cause: error })
    }
    if (status === undefined || status >= 500 || TRANSIENT_STATUS.has(status)) {
      return new LlmTransientError(
        `LLM provider error (HTTP ${status === undefined ? 'network' : status}): ${error.message}`,
        {
          cause: error
        }
      )
    }
    return new NonRetryableError('LLM_BAD_REQUEST', `LLM provider rejected the request (HTTP ${status})`, {
      cause: error
    })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new LlmTransientError(`LLM call failed: ${message}`, { cause: error })
}

export const assertFinish = (finishReason: string): void => {
  if (finishReason === 'length') throw new LlmTruncatedError()
  if (finishReason === 'content-filter') throw new LlmRefusalError()
}

export function createArticleGenerator(
  model: GenerateRequest['model'],
  config: LlmConfig,
  stylePrompt?: string,
  deps: ArticleGeneratorDeps = {}
): ArticleGenerator {
  const generate = deps.generateTextImpl === undefined ? defaultGenerateText : deps.generateTextImpl
  const providerOptions = buildProviderOptions(config)

  const call = async <T>(
    built: { system: string; prompt: string },
    schema: z.ZodType<T>,
    signal: AbortSignal,
    structured: boolean
  ): Promise<unknown> => {
    await deps.beforeRequest?.()
    const abortSignal = AbortSignal.any([signal, AbortSignal.timeout(config.timeoutMs)])
    const request: GenerateRequest = {
      model,
      system: built.system,
      prompt: built.prompt,
      maxRetries: 0,
      maxOutputTokens: config.maxTokens,
      temperature: config.temperature,
      abortSignal,
      ...(providerOptions === undefined ? {} : { providerOptions }),
      ...(structured ? { output: Output.object({ schema }) } : {})
    }
    try {
      const result = await generate(request)
      assertFinish(result.finishReason)
      return structured ? result.output : extractJson(result.text)
    } catch (error) {
      if (NoObjectGeneratedError.isInstance(error)) {
        if (error.finishReason !== undefined) assertFinish(error.finishReason)
        throw new LlmSchemaValidationError('LLM returned no valid structured object', { cause: error })
      }
      if (structured && isUnsupportedFormat(error)) throw new LlmUnsupportedStructuredOutputError()
      throw mapProviderError(error, signal)
    }
  }

  const run = async <T>(
    build: (jsonFence: boolean) => { system: string; prompt: string },
    schema: z.ZodType<T>,
    signal: AbortSignal
  ): Promise<T> => {
    const structured = config.supportsStructuredOutputs
    const raw = await call(build(!structured), schema, signal, structured).catch((error: unknown) => {
      // Provider rejected response_format: retry once as a plain-text fenced-JSON request.
      if (error instanceof LlmUnsupportedStructuredOutputError) return call(build(true), schema, signal, false)
      throw error
    })
    return parseStrict(schema, raw)
  }

  return {
    async generateInitialDraft(pr, signal, focusNote) {
      const raw = await run(
        (jsonFence) => buildInitialPrompt(pr, { customStylePrompt: stylePrompt, jsonFence, focusNote }),
        LooseInitialSchema,
        signal
      )
      return finalizeInitialDraft(raw)
    },
    async generateAppendedSection(pr, existing, signal, focusNote) {
      const raw = await run(
        (jsonFence) => buildSectionUpdatePrompt(pr, existing, { customStylePrompt: stylePrompt, jsonFence, focusNote }),
        LooseSectionSchema,
        signal
      )
      return finalizeSection(raw)
    }
  }
}
