import { useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, Employee } from '@/types';
import { SheetsApiError } from '@/lib/resilientFetch';

const mockLoadSheetBootstrap = vi.fn();
const mockGetEmployees = vi.fn();
const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockRun = vi.fn(<T,>(op: (token: string) => Promise<T>): Promise<T> => op('test-token'));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    status: 'signed-in' as const,
    email: 'user@example.com',
    accountGeneration: 1,
    getAccountGeneration: () => 1,
    getToken: vi.fn().mockResolvedValue('test-token'),
  }),
}));

vi.mock('@/hooks/useSheetData', () => ({
  isAccountSwitchedError: () => false,
  useSheetRunner: () => mockRun,
}));

vi.mock('@/lib/driveApi', () => ({
  readAppPrefs: (...args: unknown[]) => mockReadAppPrefs(...args),
  writeAppPrefs: (...args: unknown[]) => mockWriteAppPrefs(...args),
  listAppTimesheets: vi.fn().mockResolvedValue([]),
}));

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    loadSheetBootstrap: (...args: unknown[]) => mockLoadSheetBootstrap(...args),
    getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
  };
});

import { SheetProvider, useSheet } from '../SheetContext';

const SAMPLE_SETTINGS: AppSettings = {
  timezone: 'America/Los_Angeles',
  displayMode: '12h',
};

const SAMPLE_EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: false, color: '#10b981', sortOrder: 2 },
];

function SheetProbe({
  onSnapshot,
}: {
  onSnapshot?: (val: ReturnType<typeof useSheet>) => void;
}) {
  const sheet = useSheet();
  useEffect(() => {
    onSnapshot?.(sheet);
  }, [sheet, onSnapshot]);
  return (
    <div>
      <span data-testid="status">{sheet.status}</span>
      <span data-testid="error">{sheet.error ?? ''}</span>
      <span data-testid="employees">{sheet.employees.map((e) => e.displayName).join(',')}</span>
      <span data-testid="timezone">{sheet.settings.timezone}</span>
    </div>
  );
}

describe('SheetContext bootstrap and fail-fast error handling', () => {
  beforeEach(() => {
    localStorage.clear();
    mockLoadSheetBootstrap.mockReset();
    mockGetEmployees.mockReset();
    mockReadAppPrefs.mockReset();
    mockWriteAppPrefs.mockReset();
    mockRun.mockClear();
    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-1',
      prefs: { sheetId: 'sheet-1' },
    });
    mockWriteAppPrefs.mockResolvedValue('prefs-1');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('loads settings and employees via one loadSheetBootstrap call and reaches ready', async () => {
    mockLoadSheetBootstrap.mockResolvedValueOnce({
      settings: SAMPLE_SETTINGS,
      employees: SAMPLE_EMPLOYEES,
    });

    const { getByTestId } = render(
      <SheetProvider>
        <SheetProbe />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(getByTestId('status').textContent).toBe('ready');
    });

    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(1);
    expect(mockLoadSheetBootstrap).toHaveBeenCalledWith('sheet-1', 'test-token');
    expect(getByTestId('employees').textContent).toBe('Alice,Bob');
    expect(getByTestId('timezone').textContent).toBe('America/Los_Angeles');
  });

  it.each([
    [403, "You don't have permission to access Google Sheets."],
    [404, 'The requested Google Sheets resource could not be found.'],
  ])(
    'surfaces SheetsApiError %i after 1 attempt with zero retry sleep',
    async (statusCode, message) => {
      vi.useFakeTimers();
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      mockLoadSheetBootstrap.mockRejectedValue(new SheetsApiError(statusCode, message));

      const { getByTestId } = render(
        <SheetProvider>
          <SheetProbe />
        </SheetProvider>,
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(getByTestId('status').textContent).toBe('error');
      expect(getByTestId('error').textContent).toBe(message);
      expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      const retryDelays = setTimeoutSpy.mock.calls
        .map((c) => c[1])
        .filter((ms): ms is number => typeof ms === 'number' && ms >= 500);
      expect(retryDelays).toEqual([]);
    },
  );

  it('does not compound retries on resilientFetch 503 SheetsApiError', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    mockLoadSheetBootstrap.mockRejectedValue(
      new SheetsApiError(503, 'Google Sheets is temporarily unavailable.'),
    );

    const { getByTestId } = render(
      <SheetProvider>
        <SheetProbe />
      </SheetProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(getByTestId('status').textContent).toBe('error');
    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    const retryDelays = setTimeoutSpy.mock.calls
      .map((c) => c[1])
      .filter((ms): ms is number => typeof ms === 'number' && ms >= 500);
    expect(retryDelays).toEqual([]);
  });

  it('retries non-SheetsApiError transient failures without sleeping after the final attempt', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    mockLoadSheetBootstrap.mockRejectedValue(new Error('Token client not ready'));

    const { getByTestId } = render(
      <SheetProvider>
        <SheetProbe />
      </SheetProvider>,
    );

    // Attempt 0 fails -> schedules 500ms sleep
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(1);
    expect(getByTestId('status').textContent).toBe('loading');

    // Attempt 1 fails -> schedules 1000ms sleep
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(2);
    expect(getByTestId('status').textContent).toBe('loading');

    // Attempt 2 (final) fails -> immediately surfaces error with NO trailing sleep
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mockLoadSheetBootstrap).toHaveBeenCalledTimes(3);
    expect(getByTestId('status').textContent).toBe('error');
    expect(getByTestId('error').textContent).toBe('Token client not ready');
    expect(vi.getTimerCount()).toBe(0);

    const retryDelays = setTimeoutSpy.mock.calls
      .map((c) => c[1])
      .filter((ms): ms is number => typeof ms === 'number' && ms >= 500);
    expect(retryDelays).toEqual([500, 1000]);
  });

  it('ignores stale bootstrap responses when switching sheets rapidly', async () => {
    let resolveFirst!: (val: { settings: AppSettings; employees: Employee[] }) => void;
    let resolveSecond!: (val: { settings: AppSettings; employees: Employee[] }) => void;
    mockLoadSheetBootstrap
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveFirst = res;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolveSecond = res;
          }),
      );

    let latestCtx!: ReturnType<typeof useSheet>;
    const { getByTestId } = render(
      <SheetProvider>
        <SheetProbe
          onSnapshot={(s) => {
            latestCtx = s;
          }}
        />
      </SheetProvider>,
    );

    await waitFor(() => {
      expect(mockLoadSheetBootstrap).toHaveBeenCalledWith('sheet-1', 'test-token');
    });

    // Switch to sheet-2 while sheet-1 is still in flight
    act(() => {
      latestCtx.setSheetId('sheet-2');
    });

    await waitFor(() => {
      expect(mockLoadSheetBootstrap).toHaveBeenCalledWith('sheet-2', 'test-token');
    });

    // Resolve sheet-2 first, then resolve stale sheet-1
    await act(async () => {
      resolveSecond({
        settings: { timezone: 'UTC', displayMode: '24h' },
        employees: [
          { tabName: 'carol', displayName: 'Carol', active: true, color: '#f59e0b', sortOrder: 1 },
        ],
      });
    });

    await waitFor(() => {
      expect(getByTestId('status').textContent).toBe('ready');
      expect(getByTestId('employees').textContent).toBe('Carol');
    });

    // Now stale sheet-1 resolves — must NOT overwrite sheet-2 state
    await act(async () => {
      resolveFirst({
        settings: SAMPLE_SETTINGS,
        employees: SAMPLE_EMPLOYEES,
      });
    });

    expect(getByTestId('employees').textContent).toBe('Carol');
    expect(getByTestId('timezone').textContent).toBe('UTC');
  });
});
