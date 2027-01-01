export class ResilientFetchError extends Error {
  constructor(status, message, upstream) {
    super(message);
    this.name = 'ResilientFetchError';
    this.status = status;
    this.upstream = upstream;
  }
}

// Measured limits:
// - 15s per attempt: cold Google Sheets/Drive reads on large spreadsheets routinely take 3-8s,
//   so 15s avoids cutting off healthy slow reads while bounding hung sockets.
export const DEFAULT_TIMEOUT_MS = 15_000;
// - 3 retries (4 total attempts): covers transient 429/5xx bursts without multiplying quota usage.
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_BASE_DELAY_MS = 500;
export const DEFAULT_MAX_DELAY_MS = 8_000;
// - 15s cumulative sleep budget: bounds total backoff wait (including Retry-After headers) across
//   retries so a failing read does not stall the UI indefinitely.
export const DEFAULT_MAX_TOTAL_RETRY_MS = 15_000;

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function defaultSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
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

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

export function isAbortError(err) {
  return (
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export function formatRetryStatus(info, serviceName = 'Google Sheets') {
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

export function parseRetryAfterMs(headerValue, nowMs = Date.now()) {
  if (!headerValue) return null;
  const trimmed = String(headerValue).trim();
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

export function formatFriendlyErrorMessage(status, serviceName = 'Google Sheets', kind = 'http') {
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
function upstreamReason(status, parsed) {
  if (status >= 500 || [401, 403, 404, 429].includes(status)) return '';
  const message = parsed?.error?.message;
  return typeof message === 'string' && message ? ` ${message}` : '';
}

function computeBackoffDelayMs(attempt, retryAfterMs, baseDelayMs, maxDelayMs, random) {
  if (retryAfterMs !== null) {
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  // Equal jitter: [0.5 * exp, exp] so retries spread out without collapsing to 0.
  const jittered = exp * (0.5 + random() * 0.5);
  return Math.min(maxDelayMs, Math.round(jittered));
}

function createAttemptSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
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
 * - Omits `Content-Type` on bodyless requests.
 * - Normalizes errors into `options.ErrorClass` (default `ResilientFetchError`)
 *   with plain-language messages (appending upstream Google reasons for
 *   non-standard 4xx statuses) while preserving numeric `status` and raw
 *   `upstream` payload.
 */
export async function resilientFetch(url, token, init = undefined, options = undefined) {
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
  const ErrorClass = options?.ErrorClass ?? ResilientFetchError;
  const maxAttempts = maxRetries + 1;

  const method = String(init?.method ?? 'GET').toUpperCase();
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
      let parsed = null;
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
        return parsed;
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

      throw new ErrorClass(
        status,
        formatFriendlyErrorMessage(status, serviceName, 'http') + upstreamReason(status, parsed),
        parsed,
      );
    } catch (err) {
      if (err instanceof ErrorClass) {
        throw err;
      }

      const timedOut = attemptSignal.didTimeout();
      // If the caller explicitly aborted the request (not our timeout), rethrow immediately.
      if (!timedOut && init?.signal?.aborted) {
        throw err;
      }

      const isTimeout = timedOut || isAbortError(err);
      const kind = isTimeout ? 'timeout' : 'network';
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

      throw new ErrorClass(
        status,
        formatFriendlyErrorMessage(status, serviceName, kind),
        err,
      );
    } finally {
      attemptSignal.cleanup();
    }
  }
}
