import { SheetsApiError } from './resilientFetch';

export type ErrorContext = 'auth' | 'sheet' | 'employee' | 'general';

/**
 * An error whose message is already written in plain language for end users
 * (for example, an in-app validation or conflict notice). `translateError`
 * logs it for diagnostics and returns its message unchanged.
 */
export class UserFacingError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

export const SESSION_EXPIRED_MESSAGE =
  'Your Google session has expired. Please sign in again.';

function logRawError(err: unknown, context: ErrorContext): void {
  if (err instanceof SheetsApiError && err.upstream !== undefined) {
    console.error(`[timesheet:${context}]`, err, err.upstream);
    return;
  }
  console.error(`[timesheet:${context}]`, err);
}

function isOfflineOrNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (err instanceof TypeError) {
    return true;
  }
  if (err instanceof Error) {
    return /failed to fetch|networkerror|network request failed|load failed|err_internet_disconnected|offline/i.test(
      err.message,
    );
  }
  return false;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error) {
    if (err.name === 'AbortError') return true;
    return /timed out|timeout|the operation was aborted/i.test(err.message);
  }
  return false;
}

function translateSheetsApiError(err: SheetsApiError, context: ErrorContext): string {
  const { status, message, upstream } = err;

  if (status === 401) {
    return SESSION_EXPIRED_MESSAGE;
  }
  if (status === 403) {
    return "You don't have permission to access this Google Sheet. Check the sheet's sharing settings or sign in with an authorized account, then try again.";
  }
  if (status === 404) {
    if (
      context === 'employee' ||
      /employee not found|employee row not found|tab not found|neither tab/i.test(message)
    ) {
      return 'That employee could not be found in the Google Sheet. Refresh the page and try again.';
    }
    return "The Google Sheet could not be found. Check that it still exists and hasn't been deleted or moved.";
  }
  if (status === 409) {
    return 'An employee with that name or sheet tab already exists. Choose a different name or resolve the duplicate in Google Sheets.';
  }
  if (status === 400) {
    if (/displayName is required/i.test(message)) {
      return 'Please enter a display name and try again.';
    }
    if (/tabName must be/i.test(message)) {
      return 'Custom tab names can only use lowercase letters, numbers, and hyphens.';
    }
    return "We couldn't complete that request. Check your details and verify the Google Sheet is set up correctly, then try again.";
  }
  if (status === 429) {
    return 'Google is temporarily limiting requests. Please wait a moment and try again.';
  }
  if (status === 504) {
    return 'The request timed out. Check your internet connection and try again.';
  }
  if (
    status === 503 &&
    (upstream instanceof TypeError || /unable to reach|internet connection/i.test(message))
  ) {
    return 'Unable to reach Google. Check your internet connection and try again.';
  }
  if (status >= 500 && status <= 599) {
    return 'Google is temporarily unavailable. Please wait a moment and try again.';
  }
  return "We couldn't complete that request with Google. Please try again, or sign in again if the problem continues.";
}

function translateAuthError(err: unknown): string | null {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!raw) return null;

  if (/VITE_GOOGLE_CLIENT_ID|client.?id.*not set/i.test(raw)) {
    return 'Google sign-in is not configured for this app yet. Please contact your administrator.';
  }
  if (/google identity services failed to load/i.test(raw)) {
    return "Google sign-in couldn't load. Check your internet connection or ad blocker, then refresh the page and try again.";
  }
  if (/popup_closed/i.test(raw)) {
    return 'Sign-in was canceled before completing. Click "Sign in with Google" to try again.';
  }
  if (/popup_failed_to_open|failed to open popup/i.test(raw)) {
    return 'Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.';
  }
  if (/access_denied/i.test(raw)) {
    return 'Google sign-in access was not granted. Click "Sign in with Google" and approve access to continue.';
  }
  return null;
}

/**
 * Translates any thrown error into a plain-language message with recovery
 * guidance for the UI, while logging the raw error and upstream payload to
 * the browser console for developer diagnostics.
 */
export function translateError(err: unknown, context: ErrorContext = 'general'): string {
  logRawError(err, context);

  if (err instanceof UserFacingError) {
    return err.message;
  }

  if (err instanceof SheetsApiError) {
    return translateSheetsApiError(err, context);
  }

  const authMessage = translateAuthError(err);
  if (authMessage) {
    return authMessage;
  }

  if (isOfflineOrNetworkError(err)) {
    return 'Unable to reach Google. Check your internet connection and try again.';
  }

  if (isTimeoutOrAbortError(err)) {
    return 'The request timed out. Check your internet connection and try again.';
  }

  if (context === 'auth') {
    return "We couldn't complete Google sign-in. Please try again.";
  }

  return 'Something went wrong. Please try again, or refresh the page if the problem continues.';
}
