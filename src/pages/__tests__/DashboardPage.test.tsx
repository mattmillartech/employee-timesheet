import { MemoryRouter } from 'react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee, Slot } from '@/types';
import type { ReadOptions, RetryInfo } from '@/lib/sheetsApi';

const mockReadEmployeeSlotsBatch = vi.fn();
const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));
const mockCancelSheetLoad = vi.fn();
const mockRetrySheetLoad = vi.fn();

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 2 },
];

let sheetMockState: {
  sheetId: string;
  status: 'idle' | 'loading' | 'provisioning' | 'ready' | 'error';
  error: string | null;
  retryStatus: RetryInfo | null;
  employees: Employee[];
  activeEmployees: Employee[];
  settings: { timezone: string; displayMode: '24h' | '12h' };
};

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    ...sheetMockState,
    cancelLoad: mockCancelSheetLoad,
    retryLoad: mockRetrySheetLoad,
  }),
}));

vi.mock('@/hooks/useSheetData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSheetData')>();
  return {
    ...actual,
    useSheetRunner: () => mockRun,
  };
});

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    readEmployeeSlotsBatch: (...args: unknown[]) => mockReadEmployeeSlotsBatch(...args),
  };
});

import { DashboardPage } from '../DashboardPage';

function renderDashboard(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <DashboardPage />
    </MemoryRouter>,
  );
}

describe('DashboardPage inline retry status and abortable loads', () => {
  beforeEach(() => {
    mockReadEmployeeSlotsBatch.mockReset();
    mockRun.mockClear();
    mockCancelSheetLoad.mockReset();
    mockRetrySheetLoad.mockReset();
    sheetMockState = {
      sheetId: 'sheet-1',
      status: 'ready',
      error: null,
      retryStatus: null,
      employees: EMPLOYEES,
      activeEmployees: EMPLOYEES,
      settings: { timezone: 'America/Los_Angeles', displayMode: '24h' },
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('shows inline retry status and Cancel during sheet bootstrap retries, and Retry on sheet error', () => {
    sheetMockState.status = 'loading';
    sheetMockState.retryStatus = {
      attempt: 2,
      maxAttempts: 4,
      delayMs: 2000,
      reason: 'rate-limit',
      status: 429,
    };

    const { rerender } = renderDashboard();
    expect(screen.getByText(/Loading sheet data/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('attempt 2 of 4');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockCancelSheetLoad).toHaveBeenCalledTimes(1);

    sheetMockState.status = 'error';
    sheetMockState.error = 'Loading was cancelled.';
    sheetMockState.retryStatus = null;

    rerender(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );
    expect(screen.getByText("Couldn't load sheet")).toBeTruthy();
    expect(screen.getByText('Loading was cancelled.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(mockRetrySheetLoad).toHaveBeenCalledTimes(1);
  });

  it('renders inline retry status during batch slot load, aborts on Cancel, and recovers on Retry', async () => {
    let capturedSignal: AbortSignal | undefined;
    let capturedOnRetry: ReadOptions['onRetry'];
    let calls = 0;

    mockReadEmployeeSlotsBatch.mockImplementation(
      (_sheetId: string, _tabs: readonly string[], _tok: string, opts?: ReadOptions) => {
        calls += 1;
        if (calls === 1) {
          capturedSignal = opts?.signal;
          capturedOnRetry = opts?.onRetry;
          return new Promise<Map<string, Slot[]>>((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return Promise.resolve(new Map<string, Slot[]>([['alice', []], ['bob', []]]));
      },
    );

    renderDashboard();

    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(screen.getByText('Loading timesheet hours…')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();

    act(() => {
      capturedOnRetry?.({
        attempt: 2,
        maxAttempts: 4,
        delayMs: 3000,
        reason: 'server-error',
        status: 503,
      });
    });

    expect(screen.getByRole('status').textContent).toContain('attempt 2 of 4');
    expect(screen.getByRole('status').textContent).toContain('3s');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(capturedSignal?.aborted).toBe(true);
    expect(screen.getByText('Loading was cancelled.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByText('Loading was cancelled.')).toBeNull();
    });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(2);
  });

  it('aborts in-flight batch slot read on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    mockReadEmployeeSlotsBatch.mockImplementation(
      (_sheetId: string, _tabs: readonly string[], _tok: string, opts?: ReadOptions) => {
        capturedSignal = opts?.signal;
        return new Promise<Map<string, Slot[]>>(() => undefined);
      },
    );

    const { unmount } = renderDashboard();
    await waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });
});
