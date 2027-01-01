import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, Employee } from '@/types';
import type { ReadOptions } from '@/lib/sheetsApi';
import { SheetsApiError } from '@/lib/resilientFetch';
import { LOCALSTORAGE_SHEET_ID_KEY, LOCALSTORAGE_SHEET_ID_PREFIX } from '@/lib/constants';

const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockListAppTimesheets = vi.fn();
const mockLoadSheetBootstrap = vi.fn();
const mockGetEmployees = vi.fn();
const mockVerifySheetAccess = vi.fn();
const mockCreateTimesheetSpreadsheet = vi.fn();
const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    status: 'signed-in' as const,
    email: 'user@example.com',
    accountGeneration: 1,
    getAccountGeneration: () => 1,
    getToken: vi.fn().mockResolvedValue('test-token'),
  }),
}));

vi.mock('@/hooks/useSheetData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSheetData')>();
  return {
    ...actual,
    useSheetRunner: () => mockRun,
  };
});

vi.mock('@/lib/driveApi', () => ({
  readAppPrefs: (...args: unknown[]) => mockReadAppPrefs(...args),
  writeAppPrefs: (...args: unknown[]) => mockWriteAppPrefs(...args),
  listAppTimesheets: (...args: unknown[]) => mockListAppTimesheets(...args),
}));

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    loadSheetBootstrap: (...args: unknown[]) => mockLoadSheetBootstrap(...args),
    getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
    verifySheetAccess: (...args: unknown[]) => mockVerifySheetAccess(...args),
    createTimesheetSpreadsheet: (...args: unknown[]) => mockCreateTimesheetSpreadsheet(...args),
  };
});

import { SheetProvider, useSheet } from '../SheetContext';

const SETTINGS: AppSettings = { timezone: 'America/Toronto', displayMode: '24h' };
const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
];

function Harness({
  onContext,
}: {
  onContext?: (ctx: ReturnType<typeof useSheet>) => void;
}): React.JSX.Element {
  const ctx = useSheet();
  onContext?.(ctx);
  const { sheetId, status, error, retryStatus, employees, setSheetId, cancelLoad, retryLoad } = ctx;
  return (
    <div>
      <div data-testid="sheetId">{sheetId}</div>
      <div data-testid="status">{status}</div>
      <div data-testid="error">{error ?? ''}</div>
      <div data-testid="employees">{employees.map((e) => e.displayName).join(',')}</div>
      <div data-testid="retry">
        {retryStatus ? `${retryStatus.attempt}/${retryStatus.maxAttempts}:${retryStatus.reason}` : ''}
      </div>
      <button type="button" onClick={cancelLoad}>
        Cancel
      </button>
      <button type="button" onClick={() => void retryLoad()}>
        Retry
      </button>
      <button type="button" onClick={() => setSheetId('sheet-2')}>
        Switch Sheet
      </button>
    </div>
  );
}

describe('SheetContext batched bootstrap, single-layer retries, cancellation, and recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    mockReadAppPrefs.mockReset();
    mockWriteAppPrefs.mockReset();
    mockListAppTimesheets.mockReset();
    mockLoadSheetBootstrap.mockReset();
    mockGetEmployees.mockReset();
    mockVerifySheetAccess.mockReset();
    mockCreateTimesheetSpreadsheet.mockReset();
    mockRun.mockClear();
    mockWriteAppPrefs.mockResolvedValue('pref-file-1');
    mockListAppTimesheets.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
  });

  it('issues at most one loadSheetBootstrap call per load with no outer 3x retry loop', async () => {
    mockReadAppPrefs.mockResolvedValue({ prefs: { sheetId: 'sheet-1' }, fileId: 'pref-1' });
    mockLoadSheetBootstrap.mockRejectedValue(
      new SheetsApiError(503, 'Google Sheets is temporarily unavailable.'),
    );

    render(
      <SheetProvider>
        <Harness />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('error');
    });
    expect(screen.getByTestId('error').textContent).toContain('temporarily unavailable');
    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(1);
    expect(mockGetEmployees).toHaveBeenCalledTimes(0);
  });

  it('surfaces retryStatus, aborts in-flight reads on cancelLoad, and recovers on retryLoad', async () => {
    mockReadAppPrefs.mockResolvedValue({ prefs: { sheetId: 'sheet-1' }, fileId: 'pref-1' });

    let capturedSignal: AbortSignal | undefined;
    let capturedOnRetry: ReadOptions['onRetry'];
    let callCount = 0;

    mockLoadSheetBootstrap.mockImplementation(
      (_id: string, _tok: string, opts?: ReadOptions) => {
        callCount += 1;
        if (callCount === 1) {
          capturedSignal = opts?.signal;
          capturedOnRetry = opts?.onRetry;
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return Promise.resolve({ settings: SETTINGS, employees: EMPLOYEES });
      },
    );

    render(
      <SheetProvider>
        <Harness />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });

    act(() => {
      capturedOnRetry?.({
        attempt: 2,
        maxAttempts: 4,
        delayMs: 2000,
        reason: 'rate-limit',
        status: 429,
      });
    });

    expect(screen.getByTestId('retry').textContent).toBe('2/4:rate-limit');
    expect(capturedSignal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.getByTestId('status').textContent).toBe('error');
    expect(screen.getByTestId('error').textContent).toContain('cancelled');
    expect(screen.getByTestId('retry').textContent).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ready');
    });
    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('employees').textContent).toBe('Alice');
  });

  it('aborts in-flight reads immediately when switching sheetId', async () => {
    mockReadAppPrefs.mockResolvedValue({ prefs: { sheetId: 'sheet-1' }, fileId: 'pref-1' });

    const signalsBySheet = new Map<string, AbortSignal | undefined>();

    mockLoadSheetBootstrap.mockImplementation(
      (id: string, _tok: string, opts?: ReadOptions) => {
        signalsBySheet.set(id, opts?.signal);
        if (id === 'sheet-1') {
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return Promise.resolve({ settings: SETTINGS, employees: EMPLOYEES });
      },
    );

    render(
      <SheetProvider>
        <Harness />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(signalsBySheet.get('sheet-1')).toBeDefined();
    });
    expect(signalsBySheet.get('sheet-1')?.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Switch Sheet' }));

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ready');
    });
    expect(signalsBySheet.get('sheet-1')?.aborted).toBe(true);
    expect(screen.getByTestId('sheetId').textContent).toBe('sheet-2');
  });

  it('does not overwrite saved sheetId when validateAndSetSheetId fails access check, and saves after access succeeds', async () => {
    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-1',
      prefs: { sheetId: 'original-sheet' },
    });
    mockLoadSheetBootstrap.mockResolvedValue({
      settings: SETTINGS,
      employees: [],
    });

    let latestCtx!: ReturnType<typeof useSheet>;
    render(
      <SheetProvider>
        <Harness
          onContext={(c) => {
            latestCtx = c;
          }}
        />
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
    expect(localStorage.getItem(`${LOCALSTORAGE_SHEET_ID_PREFIX}user@example.com`)).toBe(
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

  it('retry() alias recovers from an error state without reloading the document', async () => {
    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-1',
      prefs: { sheetId: 'flaky-sheet' },
    });
    mockLoadSheetBootstrap
      .mockRejectedValueOnce(new SheetsApiError(503, 'Temporary outage'))
      .mockResolvedValueOnce({ settings: SETTINGS, employees: EMPLOYEES });

    let latestCtx!: ReturnType<typeof useSheet>;
    render(
      <SheetProvider>
        <Harness
          onContext={(c) => {
            latestCtx = c;
          }}
        />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('error');
    });
    expect(screen.getByTestId('error').textContent).toContain('temporarily unavailable');

    await act(async () => {
      await latestCtx.retry();
    });

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ready');
    });
    expect(screen.getByTestId('error').textContent).toBe('');
  });

  it('transitions to error instead of hanging on provisioning when createNewSheetForUser fails', async () => {
    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-1',
      prefs: { sheetId: 'sheet-1' },
    });
    mockLoadSheetBootstrap.mockResolvedValue({ settings: SETTINGS, employees: [] });
    mockCreateTimesheetSpreadsheet.mockRejectedValueOnce(
      new SheetsApiError(429, 'Drive quota exceeded'),
    );

    let latestCtx!: ReturnType<typeof useSheet>;
    render(
      <SheetProvider>
        <Harness
          onContext={(c) => {
            latestCtx = c;
          }}
        />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('ready');
    });

    await act(async () => {
      await expect(latestCtx.createNewSheetForUser()).rejects.toThrow('Drive quota exceeded');
    });

    expect(screen.getByTestId('status').textContent).toBe('error');
    expect(screen.getByTestId('error').textContent).toContain(
      'Google is temporarily limiting requests',
    );
  });
});
