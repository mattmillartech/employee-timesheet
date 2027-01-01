import { resilientFetch as sharedResilientFetch } from '../../shared/resilientFetch.mjs';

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
} from '../../shared/resilientFetch.mjs';

export class SheetsError extends Error {
  constructor(status, message, upstream) {
    super(message);
    this.name = 'SheetsError';
    this.status = status;
    this.upstream = upstream;
  }
}

export async function resilientFetch(url, token, init = undefined, options = {}) {
  return sharedResilientFetch(url, token, init, {
    ...options,
    ErrorClass: options?.ErrorClass ?? SheetsError,
  });
}
