import type { SqliteDriver } from '@/db/driver'

/**
 * Portable schema migrations (no connection-level settings statements). Migration N (1-based) is a list of individual DDL statements applied
 * atomically together with the `schema_migrations` row for version N.
 */
const V1_INITIAL_SCHEMA: readonly string[] = [
  `CREATE TABLE webhook_deliveries (
    delivery_id           TEXT PRIMARY KEY,
    event                 TEXT NOT NULL,
    source_repo_id        INTEGER,
    source_repo_full_name TEXT,
    pr_number             INTEGER,
    merge_commit_sha      TEXT,
    status                TEXT NOT NULL CHECK (status IN ('accepted', 'ignored', 'duplicate')),
    reason                TEXT,
    received_at           INTEGER NOT NULL
  )`,
  `CREATE INDEX idx_webhook_deliveries_received_at
    ON webhook_deliveries (received_at)`,
  `CREATE TABLE draft_lifecycles (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    source_repo_id        INTEGER NOT NULL,
    source_repo_full_name TEXT NOT NULL,
    lifecycle_state       TEXT NOT NULL CHECK (
      lifecycle_state IN ('reserving', 'active', 'frozen', 'completed', 'abandoned')
    ),
    base_oid              TEXT NOT NULL,
    branch_name           TEXT NOT NULL UNIQUE,
    file_path             TEXT NOT NULL,
    pr_number             INTEGER,
    status_comment_id     INTEGER,
    last_commit_oid       TEXT,
    merged_prs_json       TEXT NOT NULL DEFAULT '[]',
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX idx_draft_lifecycles_one_open_per_repo
    ON draft_lifecycles (source_repo_id)
    WHERE lifecycle_state IN ('reserving', 'active')`,
  `CREATE UNIQUE INDEX idx_draft_lifecycles_unique_reserved_path
    ON draft_lifecycles (file_path)
    WHERE lifecycle_state IN ('reserving', 'active', 'frozen')`,
  `CREATE INDEX idx_draft_lifecycles_repo_state
    ON draft_lifecycles (source_repo_id, lifecycle_state)`,
  `CREATE TABLE jobs (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    source_repo_id        INTEGER NOT NULL,
    source_repo_full_name TEXT NOT NULL,
    pr_number             INTEGER NOT NULL,
    merge_commit_sha      TEXT NOT NULL,
    delivery_id           TEXT NOT NULL,
    pr_title              TEXT NOT NULL,
    pr_url                TEXT NOT NULL,
    base_branch           TEXT NOT NULL,
    merged_at             INTEGER NOT NULL,
    status                TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
    attempts              INTEGER NOT NULL DEFAULT 0,
    max_attempts          INTEGER NOT NULL DEFAULT 5,
    reconcile_only        INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_only IN (0, 1)),
    next_run_at           INTEGER NOT NULL,
    claim_token           TEXT,
    lease_owner           TEXT,
    lease_until           INTEGER,
    lifecycle_id          INTEGER REFERENCES draft_lifecycles(id),
    result_pr_number      INTEGER,
    result_commit_oid     TEXT,
    last_error_code       TEXT,
    last_error_message    TEXT,
    created_at            INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL,
    completed_at          INTEGER,
    UNIQUE (source_repo_id, pr_number, merge_commit_sha)
  )`,
  `CREATE INDEX idx_jobs_repo_fifo
    ON jobs (source_repo_id, status, merged_at, id)`,
  `CREATE INDEX idx_jobs_pending_schedule
    ON jobs (status, next_run_at, merged_at, id)`,
  `CREATE INDEX idx_jobs_running_lease
    ON jobs (status, lease_until)`
]

/** Version 2: runtime agent / LLM settings (opaque JSON documents keyed by setting name). */
const V2_APP_SETTINGS: readonly string[] = [
  `CREATE TABLE app_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`
]

/**
 * Version 3: commit cache, per-branch scan watermarks and `commit_digest` jobs. Purely additive (one statement per
 * `ALTER TABLE`): existing `'pr'` jobs default to `job_kind = 'pr'`.
 */
const V3_COMMIT_CACHE: readonly string[] = [
  `CREATE TABLE repo_commits (
    source_repo_id        INTEGER NOT NULL,
    source_repo_full_name TEXT NOT NULL,
    branch_name           TEXT NOT NULL,
    sha                   TEXT NOT NULL,
    parent_sha            TEXT,
    parent_count          INTEGER NOT NULL DEFAULT 1,
    message_headline      TEXT NOT NULL,
    message_body          TEXT,
    author_login          TEXT,
    author_name           TEXT NOT NULL,
    committed_at_ms       INTEGER NOT NULL,
    html_url              TEXT NOT NULL,
    status                TEXT NOT NULL CHECK (status IN ('unwritten', 'queued', 'written', 'ignored')),
    job_id                INTEGER REFERENCES jobs(id) ON DELETE RESTRICT,
    lifecycle_id          INTEGER REFERENCES draft_lifecycles(id) ON DELETE SET NULL,
    fetched_at_ms         INTEGER NOT NULL,
    updated_at_ms         INTEGER NOT NULL,
    PRIMARY KEY (source_repo_id, sha),
    CHECK (status != 'queued' OR job_id IS NOT NULL),
    CHECK (status IN ('queued', 'written') OR job_id IS NULL)
  )`,
  `CREATE INDEX idx_repo_commits_repo_time
    ON repo_commits (source_repo_id, committed_at_ms DESC)`,
  `CREATE INDEX idx_repo_commits_repo_status
    ON repo_commits (source_repo_id, status)`,
  `CREATE INDEX idx_repo_commits_repo_branch_time
    ON repo_commits (source_repo_id, branch_name, committed_at_ms DESC)`,
  `CREATE INDEX idx_repo_commits_job_id
    ON repo_commits (job_id)
    WHERE job_id IS NOT NULL`,
  `CREATE TABLE repo_commit_syncs (
    source_repo_id        INTEGER NOT NULL,
    source_repo_full_name TEXT NOT NULL,
    branch_name           TEXT NOT NULL,
    latest_sha            TEXT,
    oldest_scanned_at_ms  INTEGER,
    last_synced_at_ms     INTEGER NOT NULL,
    PRIMARY KEY (source_repo_id, branch_name)
  )`,
  `ALTER TABLE jobs ADD COLUMN job_kind TEXT NOT NULL DEFAULT 'pr' CHECK (job_kind IN ('pr', 'commit_digest'))`,
  'ALTER TABLE jobs ADD COLUMN commit_shas_json TEXT',
  'ALTER TABLE jobs ADD COLUMN digest_note TEXT',
  `ALTER TABLE jobs ADD COLUMN external_write_started INTEGER NOT NULL DEFAULT 0
    CHECK (external_write_started IN (0, 1))`,
  `CREATE INDEX idx_jobs_repo_merge_sha
    ON jobs (source_repo_id, merge_commit_sha)`
]

export const MIGRATIONS: readonly (readonly string[])[] = [V1_INITIAL_SCHEMA, V2_APP_SETTINGS, V3_COMMIT_CACHE]

export const SCHEMA_VERSION = MIGRATIONS.length

/** Optional runtime hooks (Bun bridges its legacy header `user_version`; Durable Objects pass none). */
export interface MigrationHooks {
  /** Pre-`schema_migrations` schema version (legacy databases), read inside the bootstrap transaction. */
  readonly readLegacyVersion?: () => number
  /** Invoked inside each upgrade transaction after version `v` is recorded. */
  readonly writeLegacyVersion?: (version: number) => void
}

const CREATE_SCHEMA_MIGRATIONS = 'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)'

const readVersion = (driver: SqliteDriver): number => {
  const row = driver.get<{ version: number }>('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')
  return row === null ? 0 : row.version
}

const assertSupported = (version: number, source: string): void => {
  if (!Number.isInteger(version) || version < 0) throw new Error(`Invalid ${source} schema version ${version}`)
  if (version > SCHEMA_VERSION) {
    throw new Error(`Database schema version ${version} is newer than supported version ${SCHEMA_VERSION}`)
  }
}

/** Bootstrap transaction: ensures `schema_migrations` exists and seeds it from a legacy version if needed. */
const bootstrap = (driver: SqliteDriver, hooks: MigrationHooks): number =>
  driver.transaction(() => {
    driver.exec(CREATE_SCHEMA_MIGRATIONS)
    const current = readVersion(driver)
    assertSupported(current, 'recorded')
    if (current !== 0 || hooks.readLegacyVersion === undefined) return current
    const legacy = hooks.readLegacyVersion()
    assertSupported(legacy, 'legacy')
    for (const version of Array.from({ length: legacy }, (_, index) => index + 1)) {
      driver.run('INSERT OR IGNORE INTO schema_migrations (version) VALUES (:version)', { version })
    }
    return readVersion(driver)
  })

/** Applies one migration atomically; a concurrent opener that already applied it turns this into a no-op. */
const applyVersion = (driver: SqliteDriver, version: number, hooks: MigrationHooks): void => {
  driver.transaction(() => {
    if (readVersion(driver) >= version) return
    const statements = MIGRATIONS[version - 1]
    if (statements === undefined) throw new Error(`Missing migration ${version}`)
    for (const statement of statements) driver.exec(statement)
    driver.run('INSERT INTO schema_migrations (version) VALUES (:version)', { version })
    hooks.writeLegacyVersion?.(version)
  })
}

/** Brings the database to `SCHEMA_VERSION` (one transaction per step) and returns the resulting version. */
export function migrateDriver(driver: SqliteDriver, hooks: MigrationHooks = {}): number {
  const current = bootstrap(driver, hooks)
  for (const version of Array.from({ length: SCHEMA_VERSION - current }, (_, index) => current + index + 1)) {
    applyVersion(driver, version, hooks)
  }
  return readVersion(driver)
}
