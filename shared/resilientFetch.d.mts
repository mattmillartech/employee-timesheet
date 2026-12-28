export declare class ResilientFetchError extends Error {
  public readonly status: number;
  public readonly upstream: unknown;
  public constructor(status: number, message: string, upstream?: unknown);
}

export type ResilientFetchErrorConstructor = new (
  status: number,
  message: string,
  upstream?: unknown,
) => Error;

export type ResilientFetchOptions = {
  /** Human-readable API name for plain-language error messages. */
  serviceName?: string;
  /** Per-attempt request timeout in milliseconds. Defaults to 15_000. */
  timeoutMs?: number;
  /** Maximum retry attempts after the initial attempt. Defaults to 3. */
  maxRetries?: number;
  /** Initial exponential backoff base delay in ms. Defaults to 500. */
  baseDelayMs?: number;
  /** Maximum single backoff delay in ms. Defaults to 8_000. */
  maxDelayMs?: number;
  /** Maximum cumulative retry sleep budget in ms. Defaults to 15_000. */
  maxTotalRetryMs?: number;
  /**
   * Explicitly override whether the request is safe to retry.
   * Defaults to true only for idempotent read methods (GET, HEAD).
   */
  retryable?: boolean;
  /**
   * Response parsing mode. Defaults to 'json' (parses JSON when present,
   * falls back to raw text). Use 'text' to return the raw response body.
   */
  responseType?: 'json' | 'text';
  /** Optional custom sleep function (primarily for deterministic unit tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Optional random source in [0, 1) (primarily for deterministic unit tests). */
  random?: () => number;
  /** Error class instantiated for HTTP, timeout, and network failures. */
  ErrorClass?: ResilientFetchErrorConstructor;
};

export declare const DEFAULT_TIMEOUT_MS: number;
export declare const DEFAULT_MAX_RETRIES: number;
export declare const DEFAULT_BASE_DELAY_MS: number;
export declare const DEFAULT_MAX_DELAY_MS: number;
export declare const DEFAULT_MAX_TOTAL_RETRY_MS: number;

export declare function parseRetryAfterMs(headerValue: string | null, nowMs?: number): number | null;

export declare function formatFriendlyErrorMessage(
  status: number,
  serviceName?: string,
  kind?: 'http' | 'timeout' | 'network',
): string;

export declare function resilientFetch<T>(
  url: string,
  token: string,
  init?: RequestInit,
  options?: ResilientFetchOptions,
): Promise<T>;
