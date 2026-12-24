import { type NormalizedSqlValue, normalizeSqlValue, type SqlParams } from '@/db/driver'

/**
 * Strict `:name` -> `?` compiler for drivers that only accept positional bindings (Cloudflare DO `SqlStorage`).
 * Quoted strings/identifiers and comments are copied verbatim; any other parameter syntax is rejected.
 */
export interface CompiledNamedSql {
  readonly sql: string
  /** Parameter name for each `?`, in order (a name may repeat). */
  readonly paramNames: readonly string[]
}

const MAX_CACHE_ENTRIES = 256
const cache = new Map<string, CompiledNamedSql>()

const PARAM_START = /[A-Za-z_]/
const PARAM_PART = /[A-Za-z0-9_]/
/** Bare words (keywords/identifiers) may contain `$` and non-ASCII characters after their first character. */
const WORD_START = /[A-Za-z_\u0080-\uffff]/
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/

type Scan = { readonly text: string; readonly end: number }

const fail = (message: string, offset: number): never => {
  throw new SyntaxError(`${message} at offset ${offset}`)
}

/** End offset (exclusive) of a quoted run opened at `start`, where a doubled quote is an escape. */
const scanQuoted = (sql: string, start: number, quote: string): number => {
  for (let pos = sql.indexOf(quote, start + 1); pos >= 0; pos = sql.indexOf(quote, pos + 2)) {
    if (sql[pos + 1] !== quote) return pos + 1
  }
  return fail(`Unterminated ${quote} quote`, start)
}

const scanWhile = (sql: string, start: number, pattern: RegExp): number => {
  for (let pos = start; pos < sql.length; pos += 1) {
    if (!pattern.test(sql.charAt(pos))) return pos
  }
  return Math.max(start, sql.length)
}

/** Scans one verbatim token (quote, comment, or word) at `pos`, or returns `null` for a single character. */
const scanVerbatim = (sql: string, pos: number): Scan | null => {
  const ch = sql.charAt(pos)
  const next = sql.charAt(pos + 1)
  if (ch === "'" || ch === '"' || ch === '`') {
    const end = scanQuoted(sql, pos, ch)
    return { text: sql.slice(pos, end), end }
  }
  if (ch === '[') {
    const close = sql.indexOf(']', pos + 1)
    if (close < 0) fail('Unterminated [ identifier', pos)
    return { text: sql.slice(pos, close + 1), end: close + 1 }
  }
  if (ch === '-' && next === '-') {
    const newline = sql.indexOf('\n', pos + 2)
    const end = newline < 0 ? sql.length : newline + 1
    return { text: sql.slice(pos, end), end }
  }
  if (ch === '/' && next === '*') {
    const close = sql.indexOf('*/', pos + 2)
    if (close < 0) fail('Unterminated /* comment', pos)
    return { text: sql.slice(pos, close + 2), end: close + 2 }
  }
  if (WORD_START.test(ch)) {
    const end = scanWhile(sql, pos + 1, WORD_PART)
    return { text: sql.slice(pos, end), end }
  }
  return null
}

/** Scans one output token at `pos`: verbatim text, a `:name` parameter (recorded in `paramNames`), or one char. */
const scanToken = (sql: string, pos: number, paramNames: string[]): Scan => {
  const verbatim = scanVerbatim(sql, pos)
  if (verbatim !== null) return verbatim
  const ch = sql.charAt(pos)
  if (ch === ':') {
    const next = sql.charAt(pos + 1)
    if (next === ':') fail('Unsupported "::" cast syntax', pos)
    if (!PARAM_START.test(next)) fail('Bare ":" is not a valid named parameter', pos)
    const end = scanWhile(sql, pos + 2, PARAM_PART)
    // SQLite would read e.g. `:aé` as ONE parameter; reject rather than silently splitting it.
    if (end < sql.length && WORD_PART.test(sql.charAt(end))) fail('Unsupported parameter name character', end)
    paramNames.push(sql.slice(pos + 1, end))
    return { text: '?', end }
  }
  if (ch === '?' || ch === '@' || ch === '$') fail(`Unsupported "${ch}" parameter syntax (use :name)`, pos)
  return { text: ch, end: pos + 1 }
}

function compileUncached(sql: string): CompiledNamedSql {
  const out: string[] = []
  const paramNames: string[] = []
  for (let pos = 0; pos < sql.length; ) {
    const token = scanToken(sql, pos, paramNames)
    out.push(token.text)
    pos = token.end
  }
  return { sql: out.join(''), paramNames }
}

/** Compiles (with a bounded LRU cache) named-parameter SQL to positional `?` SQL. Throws `SyntaxError`. */
export function compileNamedSql(sql: string): CompiledNamedSql {
  const hit = cache.get(sql)
  if (hit !== undefined) {
    cache.delete(sql)
    cache.set(sql, hit)
    return hit
  }
  const compiled = compileUncached(sql)
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next()
    if (oldest.done !== true) cache.delete(oldest.value)
  }
  cache.set(sql, compiled)
  return compiled
}

/**
 * Positional bindings for a compiled statement. Every referenced name must be an own key of `params`
 * (`RangeError` otherwise); unused extra keys are ignored (matching Bun strict-mode bindings).
 */
export function bindNamedSql(compiled: CompiledNamedSql, params: SqlParams = {}): NormalizedSqlValue[] {
  return compiled.paramNames.map((name) => {
    if (!Object.hasOwn(params, name)) throw new RangeError(`Missing SQL parameter :${name}`)
    return normalizeSqlValue(name, params[name])
  })
}
