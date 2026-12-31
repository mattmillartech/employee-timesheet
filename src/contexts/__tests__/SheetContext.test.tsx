import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JSX } from 'react';
import { LOCALSTORAGE_SHEET_ID_KEY, LOCALSTORAGE_SHEET_ID_PREFIX } from '@/lib/constants';

const mockEnsureSettingsTab = vi.fn();
const mockGetEmployees = vi.fn();
const mockVerifySheetAccess = vi.fn();
const mockCreateTimesheetSpreadsheet = vi.fn();
const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockListAppTimesheets = vi.fn();

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    ensureSettingsTab: (...args: unknown[]) => mockEnsureSettingsTab(...args),
    getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
    verifySheetAccess: (...args: unknown[]) => mockVerifySheetAccess(...args),
    createTimesheetSpreadsheet: (...args: unknown[]) => mockCreateTimesheetSpreadsheet(...args),
  };
});

vi.mock('@/lib/driveApi', () => ({
  readAppPrefs: (...args: unknown[]) => mockReadAppPrefs(...args),
  writeAppPrefs: (...args: unknown[]) => mockWriteAppPrefs(...args),
  listAppTimesheets: (...args: unknown[]) => mockListAppTimesheets(...args),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    status: 'signed-in',
    email: 'alex@company.com',
    accountGeneration: 1,
    getAccountGeneration: () => 1,
  }),
}));

vi.mock('@/hooks/useSheetData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSheetData')>();
  return {
    ...actual,
    useSheetRunner: () => <T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'),
  };
});

import { SheetProvider, useSheet } from '../SheetContext';

function Harness({
  onContext,
}: {
  onContext: (ctx: ReturnType<typeof useSheet>) => void;
}): JSX.Element {
  const ctx = useSheet();
  onContext(ctx);
  return (
    <div>
      <span data-testid="status">{ctx.status}</span>
      <span data-testid="sheetId">{ctx.sheetId}</span>
      <span data-testid="error">{ctx.error ?? ''}</span>
    </div>
  );
}

describe('SheetContext retry and validateAndSetSheetId', () => {
  beforeEach(() => {
    localStorage.clear();
    mockEnsureSettingsTab.mockReset();
    mockGetEmployees.mockReset();
    mockVerifySheetAccess.mockReset();
    mockCreateTimesheetSpreadsheet.mockReset();
    mockReadAppPrefs.mockReset();
    mockWriteAppPrefs.mockReset().mockResolvedValue('prefs-file-1');
    mockListAppTimesheets.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('does not overwrite saved sheetId when validateAndSetSheetId fails access check, and saves after access succeeds', async () => {
    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-1',
      prefs: { sheetId: 'original-sheet' },
    });
    mockEnsureSettingsTab.mockResolvedValue({
      timezone: 'America/Toronto',
      displayMode: '24h',
    });
    mockGetEmployees.mockResolvedValue([]);

    let latestCtx!: ReturnType<typeof useSheet>;
    render(
      <SheetProvider>
        <Harness onContext={(c) => { latestCtx = c; }} />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ready');
      expect(screen.getByTestId('sheetId').textContent).toBe('original-sheet');
    });

    mockVerifySheetAccess.mockRejectedValueOnce(new Error('403 Forbidden'));
    mockWriteAppPrefs.mockClear();

    await expect(
      latestCtx.validateAndSetSheetId(
        'https://docs.google.com/spreadsheets/d/forbidden-sheet-id/edit',
      ),
    ).rejects.toThrow('403 Forbidden');

    // Original sheetId must remain untouched in state, localStorage, and Drive prefs
    expect(screen.getByTestId('sheetId').textContent).toBe('original-sheet');
    expect(localStorage.getItem(LOCALSTORAGE_SHEET_ID_KEY)).toBe('original-sheet');
    expect(localStorage.getItem(`${LOCALSTORAGE_SHEET_ID_PREFIX}alex@company.com`)).toBe(
      'original-sheet',
    );
    expect(mockWriteAppPrefs).not.toHaveBeenCalled();

    // Now succeed validation and confirm extracted ID is persisted
    mockVerifySheetAccess.mockResolvedValueOnce(undefined);
    let savedId = '';
    await act(async () => {
      savedId = await latestCtx.validateAndSetSheetId(
        'https://docs.google.com/spreadsheets/d/valid-new-sheet/edit#gid=0',
      );
    });

    expect(savedId).toBe('valid-new-sheet');
    await waitFor(() => {
      expect(screen.getByTestId('sheetId').textContent).toBe('valid-new-sheet');
    });
    expect(localStorage.getItem(LOCALSTORAGE_SHEET_ID_KEY)).toBe('valid-new-sheet');
    expect(mockWriteAppPrefs).toHaveBeenCalledWith(
      'test-token',
      { sheetId: 'valid-new-sheet' },
      'prefs-1',
    );
  });

  it('retry() recovers from an error state without reloading the document', async () => {
    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-1',
      prefs: { sheetId: 'flaky-sheet' },
    });
    mockEnsureSettingsTab
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockRejectedValueOnce(new Error('Temporary outage'))
      .mockResolvedValueOnce({ timezone: 'America/Toronto', displayMode: '24h' });
    mockGetEmployees.mockResolvedValue([]);

    let latestCtx!: ReturnType<typeof useSheet>;
    render(
      <SheetProvider>
        <Harness onContext={(c) => { latestCtx = c; }} />
      </SheetProvider>,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId('status').textContent).toBe('error');
      },
      { timeout: 5000 },
    );
    expect(screen.getByTestId('error').textContent).toContain('Temporary outage');

    await act(async () => {
      await latestCtx.retry();
    });

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
  });
});
