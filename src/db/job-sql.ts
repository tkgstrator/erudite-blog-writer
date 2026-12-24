/** SQL for the atomic reclaim + strict per-repo FIFO claim (binds `:now`, plus `:jobId`, `:claimToken`, ...). */

/** Step 1a: expired leases with attempts remaining go back to `pending`. */
export const RECLAIM_WITH_ATTEMPTS = `
  UPDATE jobs
  SET status = 'pending', claim_token = NULL, lease_owner = NULL, lease_until = NULL, updated_at = :now
  WHERE status = 'running' AND lease_until <= :now AND attempts < max_attempts`

/** Step 1b: exhausted expired leases with a lifecycle get ONE bounded reconcile-only pass. */
export const RECLAIM_RECONCILE_ONLY = `
  UPDATE jobs
  SET status = 'pending', reconcile_only = 1, next_run_at = :now,
      claim_token = NULL, lease_owner = NULL, lease_until = NULL, updated_at = :now
  WHERE status = 'running' AND lease_until <= :now
    AND attempts >= max_attempts AND lifecycle_id IS NOT NULL AND reconcile_only = 0`

/** Step 1c: all remaining expired exhausted leases are dead-lettered. */
export const RECLAIM_FAIL_EXHAUSTED = `
  UPDATE jobs
  SET status = 'failed', claim_token = NULL, lease_owner = NULL, lease_until = NULL,
      last_error_code = 'LEASE_EXPIRED_EXHAUSTED',
      last_error_message = 'Job lease expired after reaching max_attempts',
      updated_at = :now
  WHERE status = 'running' AND lease_until <= :now
    AND ((attempts >= max_attempts AND lifecycle_id IS NULL) OR reconcile_only = 1)`

/**
 * Step 2: oldest eligible job. Per repository, only the oldest non-terminal job (merged_at ASC, id ASC) may run;
 * a running job or an older pending job (even one in retry backoff) blocks newer ones. Terminal jobs never block.
 */
/** `j` (a pending job) is the head of its repository's FIFO: no running job and no older pending job. */
const HEAD_OF_LINE = `
    NOT EXISTS (
      SELECT 1 FROM jobs active
      WHERE active.source_repo_id = j.source_repo_id AND active.status = 'running'
    )
    AND NOT EXISTS (
      SELECT 1 FROM jobs earlier
      WHERE earlier.source_repo_id = j.source_repo_id
        AND earlier.status = 'pending'
        AND (earlier.merged_at < j.merged_at OR (earlier.merged_at = j.merged_at AND earlier.id < j.id))
    )`

export const SELECT_NEXT_CLAIMABLE = `
  SELECT j.id AS id
  FROM jobs j
  WHERE j.status = 'pending'
    AND j.next_run_at <= :now
    AND ${HEAD_OF_LINE}
  ORDER BY j.merged_at ASC, j.id ASC
  LIMIT 1`

/**
 * Earliest instant at which the queue may need attention: the `next_run_at` of every repository's head-of-line
 * pending job (jobs blocked behind an older pending/running job never count) and every running job's lease expiry
 * (a crashed worker's lease must still trigger a reclaim). `NULL` when idle.
 */
export const SELECT_NEXT_WAKE_AT = `
  SELECT MIN(wake) AS wake FROM (
    SELECT j.next_run_at AS wake FROM jobs j WHERE j.status = 'pending' AND ${HEAD_OF_LINE}
    UNION ALL
    SELECT lease_until AS wake FROM jobs WHERE status = 'running' AND lease_until IS NOT NULL
  )`

/** Step 3: claim with a fresh claim token; reconcile-only passes do not consume an attempt. */
export const CLAIM_JOB = `
  UPDATE jobs
  SET status = 'running', claim_token = :claimToken, lease_owner = :workerId, lease_until = :leaseUntil,
      attempts = CASE WHEN reconcile_only = 0 THEN attempts + 1 ELSE attempts END,
      updated_at = :now
  WHERE id = :jobId AND status = 'pending'
  RETURNING 1 AS ok`

/**
 * Transport-level dedup on `delivery_id`. Only accepted/duplicate deliveries block a re-delivery; a previously
 * `ignored` delivery (e.g. rejected by a since-changed allowlist) is re-evaluated and its audit row overwritten.
 * An empty `RETURNING` result therefore means "true duplicate".
 */
export const INSERT_DELIVERY = `
  INSERT INTO webhook_deliveries (
    delivery_id, event, source_repo_id, source_repo_full_name, pr_number, merge_commit_sha, status, reason, received_at
  ) VALUES (:deliveryId, :event, :repoId, :repoName, :prNumber, :sha, :status, :reason, :receivedAt)
  ON CONFLICT (delivery_id) DO UPDATE SET
    event = excluded.event,
    source_repo_id = excluded.source_repo_id,
    source_repo_full_name = excluded.source_repo_full_name,
    pr_number = excluded.pr_number,
    merge_commit_sha = excluded.merge_commit_sha,
    status = excluded.status,
    reason = excluded.reason,
    received_at = excluded.received_at
  WHERE webhook_deliveries.status = 'ignored'
  RETURNING 1 AS ok`

export const INSERT_JOB = `
  INSERT INTO jobs (
    source_repo_id, source_repo_full_name, pr_number, merge_commit_sha, delivery_id, pr_title, pr_url,
    base_branch, merged_at, status, attempts, max_attempts, reconcile_only, next_run_at, created_at, updated_at,
    digest_note
  ) VALUES (
    :repoId, :repoName, :prNumber, :sha, :deliveryId, :prTitle, :prUrl,
    :baseBranch, :mergedAt, 'pending', 0, :maxAttempts, 0, :now, :now, :now,
    :digestNote
  )
  ON CONFLICT (source_repo_id, pr_number, merge_commit_sha) DO NOTHING
  RETURNING id`

/** `commit_digest` insert (binds the `INSERT_JOB` names plus `:commitShasJson`). */
export const INSERT_DIGEST_JOB = `
  INSERT INTO jobs (
    source_repo_id, source_repo_full_name, pr_number, merge_commit_sha, delivery_id, pr_title, pr_url,
    base_branch, merged_at, status, attempts, max_attempts, reconcile_only, next_run_at, created_at, updated_at,
    job_kind, commit_shas_json, digest_note
  ) VALUES (
    :repoId, :repoName, 0, :sha, :deliveryId, :prTitle, :prUrl,
    :baseBranch, :mergedAt, 'pending', 0, :maxAttempts, 0, :now, :now, :now,
    'commit_digest', :commitShasJson, :digestNote
  )
  ON CONFLICT (source_repo_id, pr_number, merge_commit_sha) DO NOTHING
  RETURNING id`

/** Operator retry / digest reactivation of a dead-lettered job (`external_write_started` stays sticky). */
export const RETRY_FAILED_JOB = `
  UPDATE jobs SET status = 'pending', attempts = 0, reconcile_only = 0, next_run_at = :now, updated_at = :now
  WHERE id = :jobId AND status = 'failed'
  RETURNING 1 AS ok`

/**
 * A cached commit already claimed (`'queued'`) or published (`'written'`) by a `commit_digest` job other than
 * `:jobId` (binds `:repoId`, `:sha`, `:jobId`; pass `0` when there is no job yet).
 */
export const SELECT_DIGESTED_COMMIT = `
  SELECT rc.status AS status, rc.job_id AS jobId
  FROM repo_commits rc JOIN jobs j ON j.id = rc.job_id
  WHERE rc.source_repo_id = :repoId AND rc.sha = :sha AND rc.status IN ('queued', 'written')
    AND j.job_kind = 'commit_digest' AND j.id <> :jobId
  LIMIT 1`

/** Releasable: a dead-lettered job that never started an external write (an uncertain write keeps the lock). */
const RELEASABLE_JOB = `SELECT id FROM jobs WHERE status = 'failed' AND external_write_started = 0`

/** Releases the queued commits of ONE job (binds `:jobId`, `:now`); a no-op unless the job is releasable. */
export const RELEASE_FAILED_JOB_COMMITS = `
  UPDATE repo_commits SET status = 'unwritten', job_id = NULL, updated_at_ms = :now
  WHERE job_id = :jobId AND status = 'queued' AND job_id IN (${RELEASABLE_JOB})`

/** Self-healing sweep: queued commits still owned by any releasable dead-lettered job (binds `:now`). */
export const SWEEP_RELEASABLE_COMMITS = `
  UPDATE repo_commits SET status = 'unwritten', job_id = NULL, updated_at_ms = :now
  WHERE status = 'queued' AND job_id IN (${RELEASABLE_JOB})`

/** Completion of a `commit_digest` job: its queued commits become written (binds `:jobId`, `:now`). */
export const MARK_DIGEST_COMMITS_WRITTEN = `
  UPDATE repo_commits
  SET status = 'written', lifecycle_id = (SELECT lifecycle_id FROM jobs WHERE id = :jobId), updated_at_ms = :now
  WHERE job_id = :jobId`

/** Completion of a `'pr'` job: an unclaimed cached merge commit becomes written (binds `:jobId`, `:now`). */
export const MARK_PR_COMMIT_WRITTEN = `
  UPDATE repo_commits
  SET status = 'written', job_id = j.id, lifecycle_id = j.lifecycle_id, updated_at_ms = :now
  FROM (SELECT id, lifecycle_id, source_repo_id, merge_commit_sha FROM jobs WHERE id = :jobId AND job_kind = 'pr') j
  WHERE repo_commits.source_repo_id = j.source_repo_id AND repo_commits.sha = j.merge_commit_sha
    AND repo_commits.status IN ('unwritten', 'ignored')`

/** Commit-cache upsert (metadata refresh only: `status` / `job_id` / `lifecycle_id` / first-seen `branch_name` are never touched). */
export const UPSERT_REPO_COMMIT = `
  INSERT INTO repo_commits (
    source_repo_id, source_repo_full_name, branch_name, sha, parent_sha, parent_count, message_headline,
    message_body, author_login, author_name, committed_at_ms, html_url, status, job_id, lifecycle_id,
    fetched_at_ms, updated_at_ms
  ) VALUES (
    :repoId, :repoName, :branch, :sha, :parentSha, :parentCount, :headline,
    :body, :authorLogin, :authorName, :committedAt, :htmlUrl, 'unwritten', NULL, NULL, :now, :now
  )
  ON CONFLICT (source_repo_id, sha) DO UPDATE SET
    source_repo_full_name = excluded.source_repo_full_name, parent_sha = excluded.parent_sha,
    parent_count = excluded.parent_count, message_headline = excluded.message_headline,
    message_body = excluded.message_body, author_login = excluded.author_login,
    author_name = excluded.author_name, committed_at_ms = excluded.committed_at_ms,
    html_url = excluded.html_url, fetched_at_ms = excluded.fetched_at_ms, updated_at_ms = excluded.updated_at_ms`

/** A cached commit matching a completed `'pr'` job's merge commit becomes written (never downgrades). */
export const PROMOTE_REPO_COMMIT_WRITTEN = `
  UPDATE repo_commits SET status = 'written', job_id = :jobId, lifecycle_id = :lifecycleId, updated_at_ms = :now
  WHERE source_repo_id = :repoId AND sha = :sha AND status IN ('unwritten', 'ignored')
  RETURNING 1 AS ok`

/** In-place reactivation of the SAME failed digest (binds `:jobId` + refreshed facts; write marker stays sticky). */
export const REACTIVATE_DIGEST_JOB = `
  UPDATE jobs
  SET status = 'pending', attempts = 0, reconcile_only = 0, next_run_at = :now, max_attempts = :maxAttempts,
      source_repo_full_name = :repoName, pr_title = :prTitle, pr_url = :prUrl, base_branch = :baseBranch,
      merged_at = :mergedAt, commit_shas_json = :commitShasJson, digest_note = :digestNote,
      last_error_code = NULL, last_error_message = NULL, updated_at = :now
  WHERE id = :jobId AND status = 'failed' AND job_kind = 'commit_digest'
  RETURNING 1 AS ok`
