import {
  resilientFetch as sharedResilientFetch,
  type ResilientFetchOptions,
} from '../../shared/resilientFetch.mjs';

export {
  DEFAULT_BASE_DELAY_MS,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_TOTAL_RETRY_MS,
  DEFAULT_TIMEOUT_MS,
  formatFriendlyErrorMessage,
  formatRetryStatus,
  isAbortError,
  parseRetryAfterMs,
  type ResilientFetchOptions,
  type RetryInfo,
  type RetryReason,
} from '../../shared/resilientFetch.mjs';

export class SheetsApiError extends Error {
  public readonly status: number;
  public readonly upstream: unknown;
  public constructor(status: number, message: string, upstream?: unknown) {
    super(message);
    this.name = 'SheetsApiError';
    this.status = status;
    this.upstream = upstream;
  }
}

export class AccountSwitchedError extends Error {
  public constructor() {
    super('Signed-in account changed before the request completed.');
    this.name = 'AccountSwitchedError';
  }
}

export function isAccountSwitchedError(err: unknown): err is AccountSwitchedError {
  return err instanceof AccountSwitchedError;
}

/**
 * Shared resilient fetch wrapper for Google Sheets & Drive REST calls.
 *
 * - Enforces an AbortController timeout on every attempt.
 * - Retries idempotent read requests (GET/HEAD) on 429, 5xx, timeout, and
 *   transient network errors with bounded exponential backoff, jitter, and
 *   Retry-After header support.
 * - Never retries non-idempotent writes (POST/PUT/PATCH/DELETE) by default.
 * - Normalizes errors into `SheetsApiError` with plain-language messages while
 *   preserving the numeric HTTP `status` and raw `upstream` payload.
 */
export async function resilientFetch<T>(
  url: string,
  token: string,
  init?: RequestInit,
  options?: ResilientFetchOptions,
): Promise<T> {
  return sharedResilientFetch<T>(url, token, init, {
    ...options,
    ErrorClass: options?.ErrorClass ?? SheetsApiError,
  });
}
