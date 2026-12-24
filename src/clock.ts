/** Calendar parts of an instant rendered in a specific IANA time zone. */
export interface FormattedDate {
  readonly year: string
  readonly month: string
  readonly day: string
  /** `YYYY-MM-DD` */
  readonly isoDate: string
  /** `YYYYMMDD` */
  readonly compactDate: string
}

/** Injected time source. All application code reads time through this interface (never `new Date()`). */
export interface Clock {
  readonly nowMs: () => number
  readonly formatDate: (epochMs: number, timeZone: string) => FormattedDate
}

const MS_PER_DAY = 86_400_000

const formatterCache = new Map<string, Intl.DateTimeFormat>()

const getFormatter = (timeZone: string): Intl.DateTimeFormat => {
  const cached = formatterCache.get(timeZone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
  formatterCache.set(timeZone, formatter)
  return formatter
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0')

/** Formats an epoch timestamp as calendar parts in `timeZone` (throws `RangeError` on invalid zones). */
export function formatDateInZone(epochMs: number, timeZone: string): FormattedDate {
  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid epoch milliseconds: ${epochMs}`)
  const parts = getFormatter(timeZone).formatToParts(epochMs)
  const pick = (type: Intl.DateTimeFormatPartTypes): string => {
    const part = parts.find((p) => p.type === type)
    if (!part) throw new RangeError(`Missing ${type} while formatting date`)
    return part.value
  }
  const year = pick('year')
  const month = pick('month')
  const day = pick('day')
  return { year, month, day, isoDate: `${year}-${month}-${day}`, compactDate: `${year}${month}${day}` }
}

/** Converts days since 1970-01-01 to a proleptic Gregorian UTC date (Howard Hinnant's civil_from_days). */
const civilFromDays = (days: number): { year: number; month: number; day: number } => {
  const z = days + 719_468
  const era = Math.floor(z / 146_097)
  const doe = z - era * 146_097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100))
  const mp = Math.floor((5 * doy + 2) / 153)
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1
  const month = mp < 10 ? mp + 3 : mp - 9
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0)
  return { year, month, day }
}

/** Formats an epoch timestamp as an ISO-8601 UTC string (`YYYY-MM-DDTHH:mm:ss.sssZ`) using pure calendar math. */
export function formatIsoUtc(epochMs: number): string {
  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid epoch milliseconds: ${epochMs}`)
  const ms = Math.trunc(epochMs)
  const days = Math.floor(ms / MS_PER_DAY)
  const msOfDay = ms - days * MS_PER_DAY
  const { year, month, day } = civilFromDays(days)
  const hours = Math.floor(msOfDay / 3_600_000)
  const minutes = Math.floor((msOfDay % 3_600_000) / 60_000)
  const seconds = Math.floor((msOfDay % 60_000) / 1000)
  const millis = msOfDay % 1000
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(millis, 3)}Z`
}

/** Parses an ISO-8601 timestamp (e.g. GitHub's `merged_at`) to epoch milliseconds; throws on invalid input. */
export function parseIsoToEpochMs(iso: string): number {
  const epochMs = Date.parse(iso)
  if (!Number.isFinite(epochMs)) throw new RangeError(`Invalid ISO-8601 timestamp: ${iso}`)
  return epochMs
}

export function createSystemClock(): Clock {
  return { nowMs: () => Date.now(), formatDate: formatDateInZone }
}

/** Deterministic, manually advanced clock for tests. */
export interface ManualClock extends Clock {
  readonly set: (epochMs: number) => void
  readonly advance: (deltaMs: number) => void
}

export function createManualClock(initialMs: number): ManualClock {
  const state = { now: initialMs }
  return {
    nowMs: () => state.now,
    formatDate: formatDateInZone,
    set: (epochMs) => {
      state.now = epochMs
    },
    advance: (deltaMs) => {
      state.now += deltaMs
    }
  }
}
