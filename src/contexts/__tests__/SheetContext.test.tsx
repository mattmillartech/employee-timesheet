import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, Employee } from '@/types';
import type { ReadOptions } from '@/lib/sheetsApi';

const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockListAppTimesheets = vi.fn();
const mockEnsureSettingsTab = vi.fn();
const mockGetEmployees = vi.fn();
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
    ensureSettingsTab: (...args: unknown[]) => mockEnsureSettingsTab(...args),
    getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
  };
});

import { SheetProvider, useSheet } from '../SheetContext';

const SETTINGS: AppSettings = { timezone: 'America/Toronto', displayMode: '24h' };
const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
];

function Harness(): React.JSX.Element {
  const { sheetId, status, error, retryStatus, setSheetId, cancelLoad, retryLoad } = useSheet();
  return (
    <div>
      <div data-testid="sheetId">{sheetId}</div>
      <div data-testid="status">{status}</div>
      <div data-testid="error">{error ?? ''}</div>
      <div data-testid="retry">
        {retryStatus ? `${retryStatus.attempt}/${retryStatus.maxAttempts}:${retryStatus.reason}` : ''}
      </div>
      <button type="button" onClick={cancelLoad}>
        Cancel
      </button>
      <button type="button" onClick={retryLoad}>
        Retry
      </button>
      <button type="button" onClick={() => setSheetId('sheet-2')}>
        Switch Sheet
      </button>
    </div>
  );
}

describe('SheetContext single-layer retries and cancellation', () => {
  beforeEach(() => {
    localStorage.clear();
    mockReadAppPrefs.mockReset();
    mockWriteAppPrefs.mockReset();
    mockListAppTimesheets.mockReset();
    mockEnsureSettingsTab.mockReset();
    mockGetEmployees.mockReset();
    mockRun.mockClear();
    mockWriteAppPrefs.mockResolvedValue('pref-file-1');
  });

  afterEach(() => {
    cleanup();
  });

  it('issues at most one ensureSettingsTab/getEmployees chain per load with no outer 3x retry loop', async () => {
    mockReadAppPrefs.mockResolvedValue({ prefs: { sheetId: 'sheet-1' }, fileId: 'pref-1' });
    mockEnsureSettingsTab.mockRejectedValue(new Error('Google Sheets is temporarily unavailable.'));

    render(
      <SheetProvider>
        <Harness />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status').textContent).toBe('error');
    });
    expect(screen.getByTestId('error').textContent).toContain('temporarily unavailable');
    expect(mockEnsureSettingsTab).toHaveBeenCalledTimes(1);
    expect(mockGetEmployees).toHaveBeenCalledTimes(0);
  });

  it('surfaces retryStatus, aborts in-flight reads on cancelLoad, and recovers on retryLoad', async () => {
    mockReadAppPrefs.mockResolvedValue({ prefs: { sheetId: 'sheet-1' }, fileId: 'pref-1' });

    let capturedSignal: AbortSignal | undefined;
    let capturedOnRetry: ReadOptions['onRetry'];
    let callCount = 0;

    mockEnsureSettingsTab.mockImplementation(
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
        return Promise.resolve(SETTINGS);
      },
    );
    mockGetEmployees.mockResolvedValue(EMPLOYEES);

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
    expect(mockEnsureSettingsTab).toHaveBeenCalledTimes(2);
    expect(mockGetEmployees).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight reads immediately when switching sheetId', async () => {
    mockReadAppPrefs.mockResolvedValue({ prefs: { sheetId: 'sheet-1' }, fileId: 'pref-1' });

    const signalsBySheet = new Map<string, AbortSignal | undefined>();

    mockEnsureSettingsTab.mockImplementation(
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
        return Promise.resolve(SETTINGS);
      },
    );
    mockGetEmployees.mockResolvedValue(EMPLOYEES);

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
});
