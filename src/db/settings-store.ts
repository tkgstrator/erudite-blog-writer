import type { SqliteDriver } from '@/db/driver'
import { InvariantViolationError } from '@/types'

/** A raw `app_settings` document (the JSON is opaque here; domain validation lives with the caller). */
export interface StoredSettingJson {
  readonly key: string
  readonly valueJson: string
  readonly updatedAtMs: number
}

interface SettingRow {
  key: string
  value_json: string
  updated_at: number
}

const MAX_KEY_CHARS = 128
const MAX_VALUE_JSON_CHARS = 256 * 1024

const assertKey = (key: string): void => {
  if (key.length === 0 || key.length > MAX_KEY_CHARS) {
    throw new InvariantViolationError(`Setting key must be 1..${MAX_KEY_CHARS} characters`)
  }
}

const assertJsonDocument = (key: string, valueJson: string): void => {
  if (valueJson.length > MAX_VALUE_JSON_CHARS) {
    throw new InvariantViolationError(`Setting ${key} exceeds ${MAX_VALUE_JSON_CHARS} characters`)
  }
  try {
    JSON.parse(valueJson)
  } catch {
    throw new InvariantViolationError(`Setting ${key} is not valid JSON`)
  }
}

const mapSettingRow = (row: SettingRow): StoredSettingJson => ({
  key: row.key,
  valueJson: row.value_json,
  updatedAtMs: row.updated_at
})

export function getSettingJson(driver: SqliteDriver, key: string): StoredSettingJson | null {
  assertKey(key)
  const row = driver.get<SettingRow>('SELECT key, value_json, updated_at FROM app_settings WHERE key = :key', { key })
  return row === null ? null : mapSettingRow(row)
}

/** Upserts one setting document (validated as well-formed JSON) and returns the stored row. */
export function setSettingJson(
  driver: SqliteDriver,
  key: string,
  valueJson: string,
  updatedAtMs: number
): StoredSettingJson {
  assertKey(key)
  assertJsonDocument(key, valueJson)
  if (!Number.isSafeInteger(updatedAtMs)) throw new InvariantViolationError(`Invalid updatedAtMs: ${updatedAtMs}`)
  const row = driver.get<SettingRow>(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES (:key, :valueJson, :updatedAt)
     ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
     RETURNING key, value_json, updated_at`,
    { key, valueJson, updatedAt: updatedAtMs }
  )
  if (row === null) throw new InvariantViolationError(`Failed to store setting ${key}`)
  return mapSettingRow(row)
}

/** Returns `true` when a stored setting was removed. */
export function deleteSetting(driver: SqliteDriver, key: string): boolean {
  assertKey(key)
  return driver.all<{ ok: number }>('DELETE FROM app_settings WHERE key = :key RETURNING 1 AS ok', { key }).length > 0
}
