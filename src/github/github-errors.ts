import { type BlogwriterErrorOptions, GitHubUnprocessableError, NonRetryableError, RetryableError } from '@/errors'

/** HTTP 401 (after one token refresh) or non-rate-limit 403. Never retried automatically. */
export class GitHubAuthError extends NonRetryableError {
  readonly status: number

  constructor(status: number, message: string, options?: BlogwriterErrorOptions) {
    super('GITHUB_AUTH_FAILED', message, options)
    this.status = status
  }
}

/** HTTP 404 on an endpoint where absence is not an expected, typed outcome. */
export class GitHubNotFoundError extends NonRetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('GITHUB_NOT_FOUND', message, options)
  }
}

/** Network failure, timeout, HTTP 5xx or an unparseable response body. */
export class GitHubTransientError extends RetryableError {
  constructor(message: string, options?: BlogwriterErrorOptions) {
    super('GITHUB_TRANSIENT', message, options)
  }
}

/** `POST /git/refs` -> 422 "Reference already exists". */
export class BranchAlreadyExistsError extends GitHubUnprocessableError {
  override readonly code = 'BRANCH_ALREADY_EXISTS'
}

/** `POST /pulls` -> 422 "A pull request already exists for ...". */
export class PullRequestAlreadyExistsError extends GitHubUnprocessableError {
  override readonly code = 'PULL_REQUEST_ALREADY_EXISTS'
}
