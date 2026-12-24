import { type Clock, formatIsoUtc } from '@/clock'
import { isBlogwriterError, type LogLevel } from '@/types'

export type LogMeta = Record<string, unknown>

export interface Logger {
  debug(msg: string, meta?: LogMeta): void
  info(msg: string, meta?: LogMeta): void
  warn(msg: string, meta?: LogMeta): void
  error(msg: string, meta?: LogMeta): void
  child(bindings: LogMeta): Logger
}

/** Receives one fully redacted JSON line per log record. */
export type LogSink = (level: LogLevel, line: string) => void

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 }

const SENSITIVE_KEY = /(token|secret|password|authorization|cookie|private[_-]?key|api[_-]?key|signature)/i

const REDACTED = '[REDACTED]'
const MAX_DEPTH = 8
const MAX_STRING_CHARS = 8_192

/** High-confidence credential patterns scrubbed from every log string. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /(https?:\/\/)[^:\s/@]+:[^@\s/]+@/g
]

export function scrubSecrets(input: string): string {
  const clipped =
    input.length > MAX_STRING_CHARS ? `${input.slice(0, MAX_STRING_CHARS)}…[truncated ${input.length} chars]` : input
  return SECRET_PATTERNS.reduce(
    (text, pattern) =>
      text.replace(pattern, (match, scheme) => (match.startsWith('http') ? `${scheme}${REDACTED}@` : REDACTED)),
    clipped
  )
}

const serializeError = (error: Error, depth: number, seen: WeakSet<object>): LogMeta => {
  const base: LogMeta = {
    name: error.name,
    message: scrubSecrets(error.message),
    stack: error.stack === undefined ? undefined : scrubSecrets(error.stack)
  }
  const classified = isBlogwriterError(error) ? { code: error.code, retryable: error.retryable } : {}
  const cause = error.cause === undefined ? {} : { cause: redactValue(error.cause, depth + 1, seen) }
  return { ...base, ...classified, ...cause }
}

const isPlainSensitiveValue = (value: unknown): boolean =>
  typeof value !== 'number' && typeof value !== 'boolean' && value !== null && value !== undefined

/** Recursively redacts sensitive keys and scrubs credential patterns from strings. Exported for tests. */
export function redactValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return scrubSecrets(value)
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return '[MaxDepth]'
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (value instanceof Error) return serializeError(value, depth, seen)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1, seen))
  if (value instanceof Uint8Array) return `[Uint8Array ${value.byteLength} bytes]`
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      SENSITIVE_KEY.test(key) && isPlainSensitiveValue(inner) ? REDACTED : redactValue(inner, depth + 1, seen)
    ])
  )
}

const defaultSink: LogSink = (level, line) => {
  if (level === 'error' || level === 'warn') process.stderr.write(`${line}\n`)
  else process.stdout.write(`${line}\n`)
}

const safeStringify = (record: LogMeta): string => {
  try {
    return JSON.stringify(record)
  } catch {
    return JSON.stringify({ ts: record.ts, level: record.level, msg: record.msg, logError: 'unserializable_meta' })
  }
}

export function createLogger(
  level: LogLevel,
  clock: Clock,
  sink: LogSink = defaultSink,
  bindings: LogMeta = {}
): Logger {
  const threshold = LEVEL_RANK[level]
  const emit = (recordLevel: LogLevel, msg: string, meta?: LogMeta): void => {
    if (LEVEL_RANK[recordLevel] < threshold) return
    const merged = redactValue({ ...bindings, ...meta })
    const fields = typeof merged === 'object' && merged !== null ? merged : {}
    const record: LogMeta = { ...fields, ts: formatIsoUtc(clock.nowMs()), level: recordLevel, msg: scrubSecrets(msg) }
    sink(recordLevel, safeStringify(record))
  }
  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
    child: (childBindings) => createLogger(level, clock, sink, { ...bindings, ...childBindings })
  }
}

/** Logger that discards everything (tests / CLI quiet mode). */
export function createNoopLogger(): Logger {
  const noop = (): void => undefined
  const logger: Logger = { debug: noop, info: noop, warn: noop, error: noop, child: () => logger }
  return logger
}
