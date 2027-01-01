import { MemoryRouter } from 'react-router';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee, Slot } from '@/types';

const mockReadEmployeeSlotsBatch = vi.fn();
const mockInitOrRebuildDashboardTab = vi.fn();

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    readEmployeeSlotsBatch: (...args: unknown[]) => mockReadEmployeeSlotsBatch(...args),
    initOrRebuildDashboardTab: (...args: unknown[]) => mockInitOrRebuildDashboardTab(...args),
  };
});

const ALICE: Employee = {
  tabName: 'alice',
  displayName: 'Alice',
  active: true,
  color: '#3b82f6',
  sortOrder: 1,
};
const BOB: Employee = {
  tabName: 'bob',
  displayName: 'Bob',
  active: true,
  color: '#10b981',
  sortOrder: 2,
};
const CHARLIE: Employee = {
  tabName: 'charlie',
  displayName: 'Charlie',
  active: true,
  color: '#f59e0b',
  sortOrder: 3,
};

let sheetContextState: {
  sheetId: string;
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  employees: Employee[];
  activeEmployees: Employee[];
  settings: { timezone: string; displayMode: '12h' | '24h' };
};

const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => sheetContextState,
}));

vi.mock('@/hooks/useSheetData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSheetData')>();
  return {
    ...actual,
    useSheetRunner: () => mockRun,
  };
});

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { DashboardPage } from '../DashboardPage';
import { nowInTimezone, toISODate } from '@/lib/dateUtils';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSlot(date: string, hours: number, start: string, end: string): Slot {
  return {
    slotId: `${date}|work|${start}|2`,
    rowIndex: 2,
    date,
    day: 'Mon',
    slotType: 'work',
    start,
    end,
    hours,
    notes: '',
  };
}

function renderDashboard(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <DashboardPage />
    </MemoryRouter>,
  );
}

describe('DashboardPage scope filtering and batch loading', () => {
  const todayISO = toISODate(nowInTimezone('America/Los_Angeles'));

  beforeEach(() => {
    mockReadEmployeeSlotsBatch.mockReset();
    mockInitOrRebuildDashboardTab.mockReset();
    mockRun.mockClear();
    sheetContextState = {
      sheetId: 'sheet-123',
      status: 'ready',
      error: null,
      employees: [ALICE, BOB],
      activeEmployees: [ALICE, BOB],
      settings: { timezone: 'America/Los_Angeles', displayMode: '24h' },
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('loads all active employees once and filters scope in memory across all range views without refetching or disabling controls', async () => {
    const initialMap = new Map<string, Slot[]>([
      ['alice', [makeSlot(todayISO, 8, '09:00', '17:00')]],
      ['bob', [makeSlot(todayISO, 5, '10:00', '15:00')]],
    ]);
    mockReadEmployeeSlotsBatch.mockResolvedValueOnce(initialMap);

    renderDashboard();

    await waitFor(() => {
      expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledWith(
      'sheet-123',
      ['alice', 'bob'],
      'test-token',
      { bypassCache: undefined },
    );
    expect(mockRun).toHaveBeenCalledTimes(1);

    const refreshBtn = screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement;
    const copyBtn = screen.getByRole('button', { name: 'Copy as TSV' }) as HTMLButtonElement;
    const printBtn = screen.getByRole('button', { name: 'Print' }) as HTMLButtonElement;

    await waitFor(() => {
      expect(refreshBtn.disabled).toBe(false);
      expect(copyBtn.disabled).toBe(false);
      expect(printBtn.disabled).toBe(false);
    });

    const scopeSelect = screen.getByLabelText('Scope') as HTMLSelectElement;

    // Week view: All (13.00h) -> Alice (8.00h) -> Bob (5.00h) -> All (13.00h)
    expect(screen.getAllByText('13.00h').length).toBeGreaterThan(0);

    fireEvent.change(scopeSelect, { target: { value: 'alice' } });
    expect(refreshBtn.disabled).toBe(false);
    expect(copyBtn.disabled).toBe(false);
    expect(printBtn.disabled).toBe(false);
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('13.00h')).toBeNull();
    expect(screen.getAllByText('8.00h').length).toBeGreaterThan(0);

    fireEvent.change(scopeSelect, { target: { value: 'bob' } });
    expect(refreshBtn.disabled).toBe(false);
    expect(copyBtn.disabled).toBe(false);
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('8.00h')).toBeNull();
    expect(screen.getAllByText('5.00h').length).toBeGreaterThan(0);

    fireEvent.change(scopeSelect, { target: { value: '__all__' } });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('13.00h').length).toBeGreaterThan(0);

    // Check Month, Year, and All Time range views under scope switches
    for (const rangeLabel of ['Month', 'Year', 'All Time']) {
      fireEvent.click(screen.getByRole('button', { name: rangeLabel }));
      expect(screen.getAllByText('13.00h').length).toBeGreaterThan(0);

      fireEvent.change(scopeSelect, { target: { value: 'alice' } });
      expect(screen.queryByText('13.00h')).toBeNull();
      expect(screen.getAllByText('8.00h').length).toBeGreaterThan(0);

      fireEvent.change(scopeSelect, { target: { value: '__all__' } });
      expect(screen.getAllByText('13.00h').length).toBeGreaterThan(0);
    }

    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledTimes(1);
  });

  it('filters missing-tab alert by scope in memory and hides it before initial load completes', async () => {
    sheetContextState.employees = [ALICE, BOB, CHARLIE];
    sheetContextState.activeEmployees = [ALICE, BOB, CHARLIE];

    const initialLoad = deferred<Map<string, Slot[]>>();
    mockReadEmployeeSlotsBatch.mockReturnValueOnce(initialLoad.promise);

    renderDashboard();

    // Before initial load finishes, no missing-tab alert is shown
    expect(screen.queryByRole('alert')).toBeNull();

    initialLoad.resolve(
      new Map<string, Slot[]>([
        ['alice', [makeSlot(todayISO, 8, '09:00', '17:00')]],
        ['bob', [makeSlot(todayISO, 5, '10:00', '15:00')]],
      ]),
    );

    // All employees scope shows Charlie's missing tab warning
    await waitFor(() => {
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain('Charlie');
    });

    const scopeSelect = screen.getByLabelText('Scope') as HTMLSelectElement;

    // Selecting Alice (valid tab) hides the warning without refetching
    fireEvent.change(scopeSelect, { target: { value: 'alice' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);

    // Selecting Charlie (missing tab) shows the warning without refetching
    fireEvent.change(scopeSelect, { target: { value: 'charlie' } });
    expect(screen.getByRole('alert').textContent).toContain('Charlie');
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);

    // Returning to All employees shows the warning without refetching
    fireEvent.change(scopeSelect, { target: { value: '__all__' } });
    expect(screen.getByRole('alert').textContent).toContain('Charlie');
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    expect(mockRun).toHaveBeenCalledTimes(1);
  });

  it('explicit Refresh and Retry reload all active employees with bypassCache: true', async () => {
    const initialMap = new Map<string, Slot[]>([
      ['alice', [makeSlot(todayISO, 8, '09:00', '17:00')]],
      ['bob', [makeSlot(todayISO, 5, '10:00', '15:00')]],
    ]);
    const refreshedMap = new Map<string, Slot[]>([
      ['alice', [makeSlot(todayISO, 7, '09:00', '16:00')]],
      ['bob', [makeSlot(todayISO, 6, '10:00', '16:00')]],
    ]);

    mockReadEmployeeSlotsBatch
      .mockResolvedValueOnce(initialMap)
      .mockResolvedValueOnce(refreshedMap)
      .mockRejectedValueOnce(new Error('Sheets quota exceeded'))
      .mockResolvedValueOnce(refreshedMap);

    renderDashboard();

    await waitFor(() => {
      expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);
    });

    // Switch to single employee scope before clicking Refresh
    const scopeSelect = screen.getByLabelText('Scope') as HTMLSelectElement;
    fireEvent.change(scopeSelect, { target: { value: 'alice' } });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(1);

    // Explicit Refresh reloads ALL active employees with bypassCache: true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(2);
    });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenNthCalledWith(
      2,
      'sheet-123',
      ['alice', 'bob'],
      'test-token',
      { bypassCache: true },
    );

    // Wait for refreshed value (7.00h for Alice)
    await waitFor(() => {
      expect(screen.getAllByText('7.00h').length).toBeGreaterThan(0);
    });

    // Trigger a failing refresh to verify loud error banner and Retry behavior
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByText(/Sheets quota exceeded/)).toBeTruthy();
    });
    const copyBtn = screen.getByRole('button', { name: 'Copy as TSV' }) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(true);

    // Retry reloads all active employees with bypassCache: true
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(4);
    });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenNthCalledWith(
      4,
      'sheet-123',
      ['alice', 'bob'],
      'test-token',
      { bypassCache: true },
    );
    await waitFor(() => {
      expect(screen.queryByText(/Sheets quota exceeded/)).toBeNull();
      expect(copyBtn.disabled).toBe(false);
    });
  });

  it('resets prior hours and missing-tab state when sheetId changes and loads the new sheet once', async () => {
    sheetContextState.employees = [ALICE, CHARLIE];
    sheetContextState.activeEmployees = [ALICE, CHARLIE];

    mockReadEmployeeSlotsBatch.mockResolvedValueOnce(
      new Map<string, Slot[]>([['alice', [makeSlot(todayISO, 8, '09:00', '17:00')]]]),
    );

    const { rerender } = renderDashboard();

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Charlie');
    });

    // Switch to a different spreadsheet while its load is pending
    const nextSheetLoad = deferred<Map<string, Slot[]>>();
    mockReadEmployeeSlotsBatch.mockReturnValueOnce(nextSheetLoad.promise);

    sheetContextState = {
      ...sheetContextState,
      sheetId: 'sheet-456',
    };

    rerender(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );

    // Missing-tab alert from previous sheet is cleared immediately, Export is disabled
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect((screen.getByRole('button', { name: 'Copy as TSV' }) as HTMLButtonElement).disabled).toBe(true);
    });
    expect(mockReadEmployeeSlotsBatch).toHaveBeenCalledTimes(2);
    expect(mockReadEmployeeSlotsBatch).toHaveBeenNthCalledWith(
      2,
      'sheet-456',
      ['alice', 'charlie'],
      'test-token',
      { bypassCache: undefined },
    );

    // Resolve new sheet with both tabs present
    nextSheetLoad.resolve(
      new Map<string, Slot[]>([
        ['alice', [makeSlot(todayISO, 4, '09:00', '13:00')]],
        ['charlie', [makeSlot(todayISO, 6, '10:00', '16:00')]],
      ]),
    );

    await waitFor(() => {
      expect(screen.getAllByText('10.00h').length).toBeGreaterThan(0);
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
