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
  parseRetryAfterMs,
  type ResilientFetchOptions,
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
