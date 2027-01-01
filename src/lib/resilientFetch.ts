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

export type RetryReason = 'rate-limit' | 'server-error' | 'timeout' | 'network';

export type RetryInfo = {
  /** 1-based next attempt number (e.g. 2 means retrying for attempt 2 of maxAttempts). */
  attempt: number;
  /** Total attempts including the initial attempt (`maxRetries + 1`). */
  maxAttempts: number;
  /** Backoff delay in milliseconds before the next attempt starts. */
  delayMs: number;
  /** Category of failure that triggered the retry. */
  reason: RetryReason;
  /** HTTP status code when triggered by an HTTP response (e.g. 429, 503). */
  status?: number;
};

export class AccountSwitchedError extends Error {
  public constructor() {
    super('Signed-in account changed before the request completed.');
    this.name = 'AccountSwitchedError';
  }
}

export function isAccountSwitchedError(err: unknown): err is AccountSwitchedError {
  return err instanceof AccountSwitchedError;
}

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
  /** Optional callback invoked before each backoff sleep when a retry is scheduled. */
  onRetry?: (info: RetryInfo) => void;
  /** Optional custom sleep function (primarily for deterministic unit tests). */
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
  /** Optional random source in [0, 1) (primarily for deterministic unit tests). */
  random?: () => number;
};

// Measured limits:
// - 15s per attempt: cold Google Sheets/Drive reads on large spreadsheets routinely take 3-8s,
//   so 15s avoids cutting off healthy slow reads while bounding hung sockets.
export const DEFAULT_TIMEOUT_MS = 15_000;
// - 3 retries (4 total attempts): covers transient 429/5xx bursts without multiplying quota usage
//   (now the sole retry layer for reads).
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_DELAY_MS = 8_000;
// - 15s cumulative sleep budget: bounds total backoff wait (including Retry-After headers) across
//   retries so a failing read does not stall the UI indefinitely.
export const DEFAULT_MAX_TOTAL_RETRY_MS = 15_000;

function createAbortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export function formatRetryStatus(info: RetryInfo, serviceName = 'Google Sheets'): string {
  const waitSec = Math.max(1, Math.ceil(info.delayMs / 1000));
  const prefix =
    info.reason === 'rate-limit'
      ? `${serviceName} is busy`
      : info.reason === 'server-error'
        ? `${serviceName} is temporarily unavailable`
        : info.reason === 'timeout'
          ? `Request to ${serviceName} timed out`
          : `Connection to ${serviceName} was interrupted`;
  return `${prefix} — retrying (attempt ${info.attempt} of ${info.maxAttempts}) in ${waitSec}s…`;
}

export function parseRetryAfterMs(headerValue: string | null, nowMs = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

export function formatFriendlyErrorMessage(
  status: number,
  serviceName = 'Google Sheets',
  kind: 'http' | 'timeout' | 'network' = 'http',
): string {
  if (kind === 'timeout') {
    return `The request to ${serviceName} timed out. Check your connection and try again.`;
  }
  if (kind === 'network') {
    return `Unable to reach ${serviceName}. Check your internet connection and try again.`;
  }
  if (status === 401) {
    return 'Your Google session has expired. Please sign in again.';
  }
  if (status === 403) {
    return `You don't have permission to access ${serviceName}. Check your sharing settings and try again.`;
  }
  if (status === 404) {
    return `The requested ${serviceName} resource could not be found.`;
  }
  if (status === 429) {
    return `${serviceName} is temporarily rate-limiting requests. Please wait a moment and try again.`;
  }
  if (status >= 500 && status <= 599) {
    return `${serviceName} is temporarily unavailable. Please try again in a moment.`;
  }
  return `The request to ${serviceName} could not be completed (HTTP ${status}).`;
}

/** Google's own reason, for errors that the friendly texts above don't explain. */
function upstreamReason(status: number, parsed: unknown): string {
  if (status >= 500 || [401, 403, 404, 429].includes(status)) return '';
  const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message;
  return typeof message === 'string' && message ? ` ${message}` : '';
}

function computeBackoffDelayMs(
  attempt: number,
  retryAfterMs: number | null,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  if (retryAfterMs !== null) {
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  // Equal jitter: [0.5 * exp, exp] so retries spread out without collapsing to 0.
  const jittered = exp * (0.5 + random() * 0.5);
  return Math.min(maxDelayMs, Math.round(jittered));
}

function createAttemptSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal | null,
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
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
  const serviceName = options?.serviceName ?? 'Google Sheets';
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const maxTotalRetryMs = options?.maxTotalRetryMs ?? DEFAULT_MAX_TOTAL_RETRY_MS;
  const responseType = options?.responseType ?? 'json';
  const onRetry = options?.onRetry;
  const sleep = options?.sleep ?? defaultSleep;
  const random = options?.random ?? Math.random;
  const maxAttempts = maxRetries + 1;

  const method = (init?.method ?? 'GET').toUpperCase();
  const canRetry = options?.retryable ?? (method === 'GET' || method === 'HEAD');

  let elapsedRetryMs = 0;

  for (let attempt = 0; ; attempt += 1) {
    const attemptSignal = createAttemptSignal(timeoutMs, init?.signal);
    try {
      const response = await fetch(url, {
        cache: 'no-store',
        ...init,
        signal: attemptSignal.signal,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.headers ?? {}),
        },
      });

      const bodyText = await response.text();
      let parsed: unknown = null;
      if (responseType === 'text') {
        parsed = bodyText;
      } else if (bodyText) {
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          parsed = bodyText;
        }
      }

      if (response.ok) {
        return parsed as T;
      }

      const status = response.status;
      if (canRetry && isRetryableStatus(status) && attempt < maxRetries) {
        if (init?.signal?.aborted) {
          throw createAbortError(init.signal);
        }
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
        const delayMs = computeBackoffDelayMs(attempt, retryAfterMs, baseDelayMs, maxDelayMs, random);
        const remainingBudget = maxTotalRetryMs - elapsedRetryMs;
        if (remainingBudget > 0 && delayMs <= remainingBudget) {
          elapsedRetryMs += delayMs;
          attemptSignal.cleanup();
          onRetry?.({
            attempt: attempt + 2,
            maxAttempts,
            delayMs,
            reason: status === 429 ? 'rate-limit' : 'server-error',
            status,
          });
          await sleep(delayMs, init?.signal);
          continue;
        }
      }

      throw new SheetsApiError(
        status,
        formatFriendlyErrorMessage(status, serviceName, 'http') + upstreamReason(status, parsed),
        parsed,
      );
    } catch (err) {
      if (err instanceof SheetsApiError) {
        throw err;
      }

      const timedOut = attemptSignal.didTimeout();
      // If the caller explicitly aborted the request (not our timeout), rethrow immediately.
      if (!timedOut && init?.signal?.aborted) {
        throw err;
      }

      const isTimeout = timedOut || isAbortError(err);
      const kind: 'timeout' | 'network' = isTimeout ? 'timeout' : 'network';
      const status = isTimeout ? 504 : 503;

      if (canRetry && attempt < maxRetries) {
        if (init?.signal?.aborted) {
          throw createAbortError(init.signal);
        }
        const delayMs = computeBackoffDelayMs(attempt, null, baseDelayMs, maxDelayMs, random);
        const remainingBudget = maxTotalRetryMs - elapsedRetryMs;
        if (remainingBudget > 0 && delayMs <= remainingBudget) {
          elapsedRetryMs += delayMs;
          attemptSignal.cleanup();
          onRetry?.({
            attempt: attempt + 2,
            maxAttempts,
            delayMs,
            reason: kind,
          });
          await sleep(delayMs, init?.signal);
          continue;
        }
      }

      throw new SheetsApiError(
        status,
        formatFriendlyErrorMessage(status, serviceName, kind),
        err,
      );
    } finally {
      attemptSignal.cleanup();
    }
  }
}
