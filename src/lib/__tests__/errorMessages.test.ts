import { afterEach, describe, expect, it, vi } from 'vitest';
import { SheetsApiError } from '@/lib/resilientFetch';
import {
  SESSION_EXPIRED_MESSAGE,
  translateError,
  UserFacingError,
} from '@/lib/errorMessages';

describe('translateError', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps SheetsApiError HTTP status codes to plain-language guidance without leaking raw payloads', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const upstream = { error: { code: 500, message: 'INTERNAL_BACKEND_TRACE_XYZ' } };

    const msg401 = translateError(new SheetsApiError(401, 'Invalid Credentials', upstream), 'sheet');
    expect(msg401).toBe(SESSION_EXPIRED_MESSAGE);

    const msg403 = translateError(
      new SheetsApiError(403, 'The caller does not have permission', upstream),
      'sheet',
    );
    expect(msg403).toMatch(/permission/i);
    expect(msg403).toMatch(/sharing settings/i);
    expect(msg403).not.toContain('caller');

    const msg404 = translateError(
      new SheetsApiError(404, 'Requested entity was not found', upstream),
      'sheet',
    );
    expect(msg404).toMatch(/could not be found/i);
    expect(msg404).not.toContain('entity');

    const msg404Emp = translateError(
      new SheetsApiError(404, 'Employee not found in _Config: jane-smith', upstream),
      'employee',
    );
    expect(msg404Emp).toMatch(/employee could not be found/i);
    expect(msg404Emp).not.toContain('_Config');
    expect(msg404Emp).not.toContain('jane-smith');

    const msg409 = translateError(
      new SheetsApiError(409, 'Employee already exists: jane-smith', upstream),
      'employee',
    );
    expect(msg409).toMatch(/already exists/i);
    expect(msg409).not.toContain('jane-smith');

    const msg429 = translateError(
      new SheetsApiError(429, 'Quota exceeded for quota metric Read requests', upstream),
      'sheet',
    );
    expect(msg429).toMatch(/wait a moment/i);
    expect(msg429).not.toContain('quota metric');

    const msg500 = translateError(
      new SheetsApiError(500, 'Failed to resolve Dashboard / _AllSlots sheet IDs', upstream),
      'sheet',
    );
    expect(msg500).toMatch(/temporarily unavailable/i);
    expect(msg500).not.toContain('_AllSlots');
    expect(msg500).not.toContain('INTERNAL_BACKEND_TRACE_XYZ');

    // Verifies raw error + upstream payload were logged to console for developers.
    expect(consoleSpy).toHaveBeenCalledWith(
      '[timesheet:sheet]',
      expect.any(SheetsApiError),
      upstream,
    );
  });

  it('maps network, offline, and timeout errors to plain-language guidance', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const netMsg = translateError(new TypeError('Failed to fetch'), 'sheet');
    expect(netMsg).toMatch(/internet connection/i);
    expect(netMsg).not.toContain('Failed to fetch');

    const sheetsNetMsg = translateError(
      new SheetsApiError(503, 'Unable to reach Google Sheets', new TypeError('Failed to fetch')),
      'sheet',
    );
    expect(sheetsNetMsg).toMatch(/internet connection/i);

    const timeoutMsg = translateError(new SheetsApiError(504, 'Gateway timeout'), 'sheet');
    expect(timeoutMsg).toMatch(/timed out/i);

    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    expect(translateError(abortErr, 'sheet')).toMatch(/timed out/i);
  });

  it('maps Google Identity Services and auth errors without exposing env vars or raw codes', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const missingId = translateError(new Error('VITE_GOOGLE_CLIENT_ID is not set'), 'auth');
    expect(missingId).toMatch(/contact your administrator/i);
    expect(missingId).not.toContain('VITE_GOOGLE_CLIENT_ID');

    const gisTimeout = translateError(
      new Error('Google Identity Services failed to load within 10s'),
      'auth',
    );
    expect(gisTimeout).toMatch(/refresh the page/i);
    expect(gisTimeout).not.toContain('10s');

    const popupClosed = translateError(new Error('popup_closed'), 'auth');
    expect(popupClosed).toMatch(/canceled/i);
    expect(popupClosed).not.toContain('popup_closed');

    const popupBlocked = translateError(new Error('popup_failed_to_open'), 'auth');
    expect(popupBlocked).toMatch(/blocked/i);
    expect(popupBlocked).not.toContain('popup_failed_to_open');

    const accessDenied = translateError(new Error('access_denied'), 'auth');
    expect(accessDenied).toMatch(/approve access/i);
    expect(accessDenied).not.toContain('access_denied');

    const unknownAuth = translateError(new Error('raw_gis_internal_code_99'), 'auth');
    expect(unknownAuth).toMatch(/try again/i);
    expect(unknownAuth).not.toContain('raw_gis_internal_code_99');
  });

  it('preserves UserFacingError messages while logging them', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const err = new UserFacingError('Custom plain-language conflict message.');
    expect(translateError(err, 'sheet')).toBe('Custom plain-language conflict message.');
    expect(consoleSpy).toHaveBeenCalledWith('[timesheet:sheet]', err);
  });
});
