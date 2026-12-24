/** Shared error hierarchy. Every error carries a stable `code` and whether a worker retry may help. */
export interface BlogwriterErrorOptions {
  readonly cause?: unknown
}

export class BlogwriterError extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, retryable: boolean, options?: BlogwriterErrorOptions) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = new.target.name
    this.code = code
    this.retryable = retryable
  }
}

export class RetryableError extends BlogwriterError {
  constructor(code: string, message: string, options?: BlogwriterErrorOptions) {
    super(code, message, true, options)
  }
}

export class NonRetryableError extends BlogwriterError {
  constructor(code: string, message: string, options?: BlogwriterErrorOptions) {
    super(code, message, false, options)
  }
}

/** Primary/secondary rate limit; the job must be rescheduled no earlier than `retryAfterMs` from now. */
export class RateLimitError extends RetryableError {
  readonly retryAfterMs: number

  constructor(retryAfterMs: number, message = 'GitHub rate limit exceeded', options?: BlogwriterErrorOptions) {
    super('RATE_LIMITED', message, options)
    this.retryAfterMs = retryAfterMs
  }
}

/** GraphQL `createCommitOnBranch` rejected `expectedHeadOid` (concurrent commit on the branch). */
export class HeadMismatchError extends RetryableError {
  constructor(message = 'Branch head moved since it was pinned', options?: BlogwriterErrorOptions) {
    super('HEAD_MISMATCH', message, options)
  }
}

/** The fenced claim (claim_token + unexpired lease) no longer holds; the job must abort immediately. */
export class LeaseLostError extends NonRetryableError {
  constructor(message = 'Job lease lost (claim token fenced out or lease expired)', options?: BlogwriterErrorOptions) {
    super('LEASE_LOST', message, options)
  }
}

/** The stored repository policy could not be read or written (storage failure, not a malformed document). */
export class PolicyUnavailableError extends RetryableError {
  constructor(options?: BlogwriterErrorOptions) {
    super('POLICY_UNAVAILABLE', 'The repository policy store is unavailable; try again', options)
  }
}

export class InvariantViolationError extends NonRetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('INVARIANT_VIOLATION', message, options)
  }
}

export class MalformedDraftError extends NonRetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('MALFORMED_DRAFT', message, options)
  }
}

export class UnsafeMarkdownError extends NonRetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('UNSAFE_MARKDOWN', message, options)
  }
}

export class DraftFileTooLargeError extends NonRetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('DRAFT_FILE_TOO_LARGE', message, options)
  }
}

/** GitHub HTTP 422. Never assumed to be a SHA conflict; callers reconcile explicitly. */
export class GitHubUnprocessableError extends NonRetryableError {
  readonly status = 422
  readonly responseBody: string

  constructor(message: string, responseBody = '', options?: BlogwriterErrorOptions) {
    super('GITHUB_UNPROCESSABLE', message, options)
    this.responseBody = responseBody
  }
}

export class LlmTruncatedError extends RetryableError {
  constructor(message = 'LLM output was truncated (finishReason=length)', options?: BlogwriterErrorOptions) {
    super('LLM_TRUNCATED', message, options)
  }
}

export class LlmRefusalError extends NonRetryableError {
  constructor(message = 'LLM refused or content-filtered the request', options?: BlogwriterErrorOptions) {
    super('LLM_REFUSAL', message, options)
  }
}

export class LlmSchemaValidationError extends RetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('LLM_SCHEMA_INVALID', message, options)
  }
}

export class LlmUnsupportedStructuredOutputError extends NonRetryableError {
  constructor(
    message = 'LLM provider rejected structured output (response_format); set LLM_SUPPORTS_STRUCTURED_OUTPUTS=false',
    options?: BlogwriterErrorOptions
  ) {
    super('LLM_UNSUPPORTED_STRUCTURED_OUTPUT', message, options)
  }
}

export class LlmTransientError extends RetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('LLM_TRANSIENT', message, options)
  }
}

export function isBlogwriterError(error: unknown): error is BlogwriterError {
  return error instanceof BlogwriterError
}

export interface ErrorClassification {
  readonly code: string
  readonly message: string
  readonly retryable: boolean
}

/** Normalizes any thrown value. Unknown errors (network, runtime) are treated as retryable `UNEXPECTED_ERROR`. */
export function classifyError(error: unknown): ErrorClassification {
  if (error instanceof BlogwriterError) {
    return { code: error.code, message: error.message, retryable: error.retryable }
  }
  if (error instanceof Error) return { code: 'UNEXPECTED_ERROR', message: error.message, retryable: true }
  return { code: 'UNEXPECTED_ERROR', message: String(error), retryable: true }
}
