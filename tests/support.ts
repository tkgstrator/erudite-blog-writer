/**
 * Small typed helpers shared by the test-suite. They replace `??` fallbacks and `as` assertions
 * with explicit narrowing so a missing value fails loudly (or defaults explicitly) in the test.
 */

/** Explicit default: `value === undefined || null ? fallback : value`. */
export const orElse = <T>(value: T | null | undefined, fallback: T): T =>
  value === undefined || value === null ? fallback : value

/** Unwrap a value that the test asserts is present; throws a descriptive error otherwise. */
export const must = <T>(value: T | null | undefined, what = 'value'): T => {
  if (value === undefined || value === null) throw new Error(`expected ${what} to be present`)
  return value
}

/** Narrow `value` to an instance of `ctor` or throw. Replaces `(error as Foo)` casts. */
export const instance = <T>(ctor: abstract new (...args: never[]) => T, value: unknown): T => {
  if (value instanceof ctor) return value
  throw new Error(`expected an instance of ${ctor.name}`)
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Narrow to a plain object or throw. */
export const record = (value: unknown, what = 'value'): Record<string, unknown> => {
  if (isRecord(value)) return value
  throw new Error(`expected ${what} to be an object`)
}

/** Narrow to an array or throw. */
export const list = (value: unknown, what = 'value'): unknown[] => {
  if (Array.isArray(value)) return value
  throw new Error(`expected ${what} to be an array`)
}

/** Narrow to a string or throw. */
export const str = (value: unknown, what = 'value'): string => {
  if (typeof value === 'string') return value
  throw new Error(`expected ${what} to be a string`)
}

/** Narrow to a number or throw. */
export const num = (value: unknown, what = 'value'): number => {
  if (typeof value === 'number') return value
  throw new Error(`expected ${what} to be a number`)
}

/** `value === undefined ? null : value` for APIs that model absence as `null`. */
export const orNull = <T>(value: T | undefined): T | null => (value === undefined ? null : value)
