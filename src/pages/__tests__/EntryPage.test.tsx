import React from 'react';
import { MemoryRouter } from 'react-router';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee, Slot } from '@/types';

const mockAppendRows = vi.fn();
const mockUpdateRow = vi.fn();
const mockDeleteRow = vi.fn();
const mockReadEmployeeSlots = vi.fn();
const mockReadEmployeeRow = vi.fn();

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    appendRows: (...args: unknown[]) => mockAppendRows(...args),
    updateRow: (...args: unknown[]) => mockUpdateRow(...args),
    deleteRow: (...args: unknown[]) => mockDeleteRow(...args),
    readEmployeeSlots: (...args: unknown[]) => mockReadEmployeeSlots(...args),
    readEmployeeRow: (...args: unknown[]) => mockReadEmployeeRow(...args),
  };
});

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 2 },
];

let mockAuthEmail: string | null = 'alice@example.com';
let mockAuthToken = 'test-token';
let mockSheetId = 'sheet-123';

const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn(mockAuthToken));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    status: mockAuthEmail ? ('signed-in' as const) : ('signed-out' as const),
    email: mockAuthEmail,
    expiresAt: Date.now() + 3_600_000,
    error: null,
    signIn: vi.fn(),
    signOut: vi.fn(),
    getToken: vi.fn(async () => mockAuthToken),
  }),
}));

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    sheetId: mockSheetId,
    activeEmployees: EMPLOYEES,
    settings: { timezone: 'America/Los_Angeles', displayMode: '24h' as const },
    status: 'ready' as const,
  }),
}));

vi.mock('@/hooks/useSheetData', () => ({
  useSheetRunner: () => mockRun,
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { toast } from 'sonner';
import { EntryPage } from '../EntryPage';
import {
  getEntryDraftSession,
  hasPendingEntryWrites,
  resetEntryDraftStore,
} from '@/lib/entryDraftStore';
import { SheetsApiError } from '@/lib/sheetsApi';
import { calculateHours } from '@/lib/timeUtils';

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

function renderEntryPage(initialEntry = '/entry?date=2026-12-20'): ReturnType<typeof render> {
  return render(
    <React.StrictMode>
      <MemoryRouter initialEntries={[initialEntry]}>
        <EntryPage />
      </MemoryRouter>
    </React.StrictMode>,
  );
}

/** The sheet's row, as a fresh read of that row would give it. */
function sheetRow(rowIndex: number, start: string, end: string, date = '2026-12-20'): Slot {
  return {
    slotId: `${date}|work|${start}|${rowIndex}`,
    rowIndex,
    date,
    day: 'Sun',
    slotType: 'work',
    start,
    end,
    hours: calculateHours(start, end, 'work'),
    notes: '',
  };
}

describe('EntryPage slot sync and performance', () => {
  beforeEach(() => {
    mockAuthEmail = 'alice@example.com';
    mockAuthToken = 'test-token';
    mockSheetId = 'sheet-123';
    resetEntryDraftStore();
    mockAppendRows.mockReset();
    mockUpdateRow.mockReset();
    mockDeleteRow.mockReset();
    mockReadEmployeeSlots.mockReset();
    mockReadEmployeeRow.mockReset();
    mockRun.mockClear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('rapid multi-day entry preserves all slots, keeps focus, sends 1 appendRows per slot under StrictMode, and reads the sheet once before each append and never after', async () => {
    const sheet: Slot[] = [];
    mockReadEmployeeSlots.mockImplementation(async () => [...sheet]);
    const d1 = deferred<number | null>();
    const d2 = deferred<number | null>();
    const d3 = deferred<number | null>();
    mockAppendRows
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise)
      .mockReturnValueOnce(d3.promise);

    renderEntryPage('/entry?date=2026-12-20');

    // Wait for initial load & auto-placeholder on Sunday Dec 20
    const start0 = await screen.findByLabelText('Work start time');
    const end0 = screen.getByLabelText('Work end time');
    const readsAfterInit = mockReadEmployeeSlots.mock.calls.length;

    // Day 1 (Sun Dec 20): type 0700 -> 1500 + Enter
    fireEvent.focus(start0);
    fireEvent.change(start0, { target: { value: '0700' } });
    fireEvent.focus(end0);
    fireEvent.change(end0, { target: { value: '1500' } });
    fireEvent.keyDown(end0, { key: 'Enter' });

    // Day 2 (Mon Dec 21) should now be selected with a fresh empty Start input
    await waitFor(() => {
      expect(screen.getByText(/Monday, December 21, 2026/)).toBeTruthy();
    });
    const start1 = screen.getByLabelText('Work start time') as HTMLInputElement;
    const end1 = screen.getByLabelText('Work end time') as HTMLInputElement;
    expect(start1.value).toBe('');

    // Type Day 2 while Day 1's append is still in flight
    fireEvent.focus(start1);
    fireEvent.change(start1, { target: { value: '0800' } });
    fireEvent.focus(end1);
    fireEvent.change(end1, { target: { value: '1600' } });
    fireEvent.keyDown(end1, { key: 'Enter' });

    // Day 3 (Tue Dec 22) should now be selected
    await waitFor(() => {
      expect(screen.getByText(/Tuesday, December 22, 2026/)).toBeTruthy();
    });
    const start2 = screen.getByLabelText('Work start time') as HTMLInputElement;
    await waitFor(() => {
      expect(document.activeElement).toBe(start2);
    });

    // Resolve Day 1 & Day 2 appends while user is focused on Day 3's Start input
    await act(async () => {
      sheet.push(sheetRow(2, '07:00', '15:00', '2026-12-20'));
      d1.resolve(2);
      await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(2));
      sheet.push(sheetRow(3, '08:00', '16:00', '2026-12-21'));
      d2.resolve(3);
      await Promise.resolve();
    });

    // Focus must still be on the exact same Day 3 Start input element (never unmounted or stolen)
    expect(document.activeElement).toBe(start2);

    // Complete Day 3
    fireEvent.change(start2, { target: { value: '0900' } });
    const end2 = screen.getByLabelText('Work end time');
    fireEvent.focus(end2);
    fireEvent.change(end2, { target: { value: '1700' } });
    fireEvent.keyDown(end2, { key: 'Enter' });

    await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(3));
    await act(async () => {
      d3.resolve(4);
      await Promise.resolve();
    });

    // Exactly 1 appendRows per slot (3 total, no StrictMode duplicates) and one read before each
    expect(mockAppendRows).toHaveBeenCalledTimes(3);
    expect(mockReadEmployeeSlots).toHaveBeenCalledTimes(readsAfterInit + 3);
    // Week total reflects all three 8h shifts = 24.00h
    expect(screen.getByText('24.00h')).toBeTruthy();
  });

  it('serializes edits during an in-flight append: 1 appendRows followed by 1 updateRow with returned rowIndex', async () => {
    mockReadEmployeeSlots.mockResolvedValue([]);
    const appendDef = deferred<number | null>();
    mockAppendRows.mockReturnValueOnce(appendDef.promise);
    mockReadEmployeeRow.mockResolvedValue(sheetRow(14, '07:00', '15:00'));
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');

    const startInput = await screen.findByLabelText('Work start time');
    const endInput = screen.getByLabelText('Work end time');

    // First complete entry triggers appendRows
    fireEvent.focus(startInput);
    fireEvent.change(startInput, { target: { value: '0700' } });
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: '1500' } });
    await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(1));

    // Immediately edit end time while appendRows is still in flight
    fireEvent.change(endInput, { target: { value: '1600' } });
    fireEvent.blur(endInput);

    // Must NOT issue a second appendRows while first is in flight
    expect(mockAppendRows).toHaveBeenCalledTimes(1);
    expect(mockUpdateRow).toHaveBeenCalledTimes(0);

    // Resolve initial append with rowIndex 14
    await act(async () => {
      appendDef.resolve(14);
      await Promise.resolve();
    });

    // Queued edit runs as a single updateRow against row 14
    await waitFor(() => {
      expect(mockUpdateRow).toHaveBeenCalledTimes(1);
    });
    expect(mockAppendRows).toHaveBeenCalledTimes(1);
    expect(mockUpdateRow).toHaveBeenCalledWith(
      'sheet-123',
      'alice',
      14,
      expect.arrayContaining(['2026-12-20', "'07:00", "'16:00", 9]),
      'test-token',
      'A14:G14',
    );
    // The input element itself stayed mounted (same DOM node)
    expect(screen.getByLabelText('Work end time')).toBe(endInput);
  });

  it('deletes a persisted slot in place, shifts higher rowIndex values down by 1 without reloading, and preserves unsaved drafts', async () => {
    const existingSlots: Slot[] = [
      {
        slotId: '2026-12-20|work|07:00|2',
        rowIndex: 2,
        date: '2026-12-20',
        day: 'Sun',
        slotType: 'work',
        start: '07:00',
        end: '11:00',
        hours: 4,
        notes: '',
      },
      {
        slotId: '2026-12-20|work|12:00|3',
        rowIndex: 3,
        date: '2026-12-20',
        day: 'Sun',
        slotType: 'work',
        start: '12:00',
        end: '16:00',
        hours: 4,
        notes: '',
      },
    ];
    mockReadEmployeeSlots.mockResolvedValue(existingSlots);
    const delDef = deferred<void>();
    mockDeleteRow.mockReturnValueOnce(delDef.promise);
    mockReadEmployeeRow
      .mockResolvedValueOnce(sheetRow(2, '07:00', '11:00'))
      .mockResolvedValueOnce(sheetRow(2, '12:00', '16:00'));
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');

    await waitFor(() => {
      expect(screen.getAllByLabelText('Work start time')).toHaveLength(2);
    });
    const readsAfterInit = mockReadEmployeeSlots.mock.calls.length;

    // Add an unsaved local draft slot on the same day
    fireEvent.click(screen.getByText('Add work slot'));
    expect(screen.getAllByLabelText('Work start time')).toHaveLength(3);

    // Delete the first persisted slot (rowIndex 2).
    // Note: the unsaved draft has start='' which sorts first (index 0), so
    // rowIndex 2 ('07:00') is at index 1 and rowIndex 3 ('12:00') is at index 2.
    const deleteButtons = screen.getAllByLabelText('Delete work slot');
    fireEvent.click(deleteButtons[1]!);

    // Must NOT optimistically remove before deleteRow resolves
    await waitFor(() => {
      expect(mockDeleteRow).toHaveBeenCalledWith('sheet-123', 'alice', 2, 'test-token');
    });
    expect(screen.getAllByLabelText('Work start time')).toHaveLength(3);

    await act(async () => {
      delDef.resolve(undefined);
      await Promise.resolve();
    });

    // Deleted row removed; remaining persisted slot AND unsaved draft both remain
    await waitFor(() => {
      expect(screen.getAllByLabelText('Work start time')).toHaveLength(2);
    });
    // Zero extra readEmployeeSlots calls!
    expect(mockReadEmployeeSlots).toHaveBeenCalledTimes(readsAfterInit);

    // Edit the remaining persisted slot (was rowIndex 3, now shifted to rowIndex 2).
    // Note: unsaved draft has start='' which sorts before '12:00', so the persisted slot is index 1.
    const endInputs = screen.getAllByLabelText('Work end time') as HTMLInputElement[];
    const persistedEnd = endInputs.find((el) => el.value === '16:00');
    expect(persistedEnd).toBeTruthy();
    fireEvent.focus(persistedEnd!);
    fireEvent.change(persistedEnd!, { target: { value: '17:00' } });
    fireEvent.blur(persistedEnd!);

    await waitFor(() => {
      expect(mockUpdateRow).toHaveBeenCalledTimes(1);
    });
    expect(mockUpdateRow).toHaveBeenCalledWith(
      'sheet-123',
      'alice',
      2,
      expect.arrayContaining(['2026-12-20', "'12:00", "'17:00", 5]),
      'test-token',
      'A2:G2',
    );
  });

  it('preserves unsaved local drafts on fallback reload when appendRows returns null', async () => {
    mockReadEmployeeSlots.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        slotId: '2026-12-20|work|07:00|2',
        rowIndex: 2,
        date: '2026-12-20',
        day: 'Sun',
        slotType: 'work',
        start: '07:00',
        end: '15:00',
        hours: 8,
        notes: '',
      },
    ]);
    const appendDef = deferred<number | null>();
    mockAppendRows.mockReturnValueOnce(appendDef.promise);

    renderEntryPage('/entry?date=2026-12-20');

    const start0 = await screen.findByLabelText('Work start time');
    const end0 = screen.getByLabelText('Work end time');

    fireEvent.focus(start0);
    fireEvent.change(start0, { target: { value: '0700' } });
    fireEvent.focus(end0);
    fireEvent.change(end0, { target: { value: '1500' } });
    fireEvent.keyDown(end0, { key: 'Enter' });

    // Advance to Monday and start typing an unsaved draft
    await waitFor(() => {
      expect(screen.getByText(/Monday, December 21, 2026/)).toBeTruthy();
    });
    const monStart = screen.getByLabelText('Work start time') as HTMLInputElement;
    fireEvent.focus(monStart);
    fireEvent.change(monStart, { target: { value: '0800' } });

    // Sunday's append returns null -> triggers fallback reload
    await act(async () => {
      appendDef.resolve(null);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mockReadEmployeeSlots).toHaveBeenCalledTimes(2);
    });

    // Monday's unsaved draft must still be intact!
    expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('08:00');
  });

  it('drops stale append reconciliation when switching employees mid-flight', async () => {
    mockReadEmployeeSlots.mockImplementation(async (_sheetId: string, tab: string) => {
      if (tab === 'bob') {
        return [
          {
            slotId: '2026-12-20|work|10:00|2',
            rowIndex: 2,
            date: '2026-12-20',
            day: 'Sun',
            slotType: 'work',
            start: '10:00',
            end: '14:00',
            hours: 4,
            notes: '',
          },
        ];
      }
      return [];
    });

    const appendDef = deferred<number | null>();
    mockAppendRows.mockReturnValueOnce(appendDef.promise);

    renderEntryPage('/entry?date=2026-12-20');

    const start0 = await screen.findByLabelText('Work start time');
    const end0 = screen.getByLabelText('Work end time');

    fireEvent.focus(start0);
    fireEvent.change(start0, { target: { value: '0700' } });
    fireEvent.focus(end0);
    fireEvent.change(end0, { target: { value: '1500' } });
    await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(1));

    // Switch employee from Alice to Bob while Alice's append is still in flight
    const employeeSelect = screen.getByRole('combobox');
    fireEvent.change(employeeSelect, { target: { value: 'bob' } });

    await waitFor(() => {
      expect(screen.getAllByText('4.00h').length).toBeGreaterThan(0);
    });

    // Now Alice's stale append resolves — must be dropped cleanly
    await act(async () => {
      appendDef.resolve(99);
      await Promise.resolve();
    });

    // Bob's state remains clean (only Bob's 4.00h slot)
    expect(screen.getAllByText('4.00h').length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText('Work start time')).toHaveLength(1);
    expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('10:00');
  });

  it('sends an edit made during a delete to the row number the row has afterwards', async () => {
    mockReadEmployeeSlots.mockResolvedValue([
      sheetRow(2, '07:00', '09:00'),
      sheetRow(3, '10:00', '12:00'),
    ]);
    const deletion = deferred<void>();
    mockDeleteRow.mockReturnValueOnce(deletion.promise);
    mockReadEmployeeRow
      .mockResolvedValueOnce(sheetRow(2, '07:00', '09:00'))
      .mockResolvedValue(sheetRow(2, '10:00', '12:00'));
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    await waitFor(() => expect(screen.getAllByLabelText('Work end time')).toHaveLength(2));

    fireEvent.click(screen.getAllByRole('button', { name: /delete|remove/i })[0]!);
    await waitFor(() => expect(mockDeleteRow).toHaveBeenCalledTimes(1));
    const secondEnd = screen.getAllByLabelText('Work end time')[1]!;
    fireEvent.focus(secondEnd);
    fireEvent.change(secondEnd, { target: { value: '1300' } });
    fireEvent.blur(secondEnd);
    expect(mockUpdateRow).not.toHaveBeenCalled();

    await act(async () => {
      deletion.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalled());
    const last = mockUpdateRow.mock.calls.at(-1)!;
    expect(last[2]).toBe(2);
    expect(last[5]).toBe('A2:G2');
    expect(last[3]).toContain("'13:00");
  });

  it('writes an edit to the right row after someone else deleted a row above it', async () => {
    let sheet: Slot[] = [sheetRow(2, '07:00', '09:00'), sheetRow(3, '10:00', '12:00')];
    const sheetAfter = [sheetRow(2, '10:00', '12:00')];
    mockReadEmployeeSlots.mockImplementation(async () => sheet);
    mockReadEmployeeRow.mockResolvedValue(null); // row 3 is empty now
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    await waitFor(() => expect(screen.getAllByLabelText('Work end time')).toHaveLength(2));
    sheet = sheetAfter;
    const end = screen.getAllByLabelText('Work end time')[1]!;
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '1300' } });
    fireEvent.blur(end);

    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(1));
    expect(mockUpdateRow.mock.calls[0]![2]).toBe(2);
    expect(mockUpdateRow.mock.calls[0]![3]).toContain("'13:00");
    // The entry that was deleted elsewhere is gone here too; the edited one stays in place.
    expect(screen.getAllByLabelText('Work end time')).toEqual([end]);
  });

  it('does not write over another entry when the edited one is gone from the sheet', async () => {
    let sheet: Slot[] = [sheetRow(2, '07:00', '09:00')];
    const sheetAfter = [sheetRow(2, '18:00', '20:00')];
    mockReadEmployeeSlots.mockImplementation(async () => sheet);
    mockReadEmployeeRow.mockResolvedValue(sheetRow(2, '18:00', '20:00'));

    renderEntryPage('/entry?date=2026-12-20');
    const end = await screen.findByLabelText('Work end time');
    sheet = sheetAfter;
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '1000' } });
    fireEvent.blur(end);

    await waitFor(() =>
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('18:00'),
    );
    expect(mockUpdateRow).not.toHaveBeenCalled();
  });

  it('does not add an entry twice when its first save timed out after reaching the sheet', async () => {
    let sheet: Slot[] = [];
    const sheetAfter = [sheetRow(2, '07:00', '15:00')];
    mockReadEmployeeSlots.mockImplementation(async () => sheet);
    mockAppendRows.mockImplementationOnce(async () => {
      sheet = sheetAfter;
      throw new SheetsApiError(504, 'timed out');
    });
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    const start = await screen.findByLabelText('Work start time');
    const end = screen.getByLabelText('Work end time');
    fireEvent.focus(start);
    fireEvent.change(start, { target: { value: '0700' } });
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '1500' } });
    fireEvent.blur(end);
    const retry = await screen.findByRole('button', { name: /retry/i });
    fireEvent.click(retry);

    await waitFor(() => expect(screen.queryByRole('button', { name: /retry/i })).toBeNull());
    // Found in the sheet as it was typed, so there is nothing left to write.
    expect(mockAppendRows).toHaveBeenCalledTimes(1);
    expect(mockUpdateRow).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText('Work start time')).toHaveLength(1);
  });

  it('does not delete the next entry when a delete that timed out is tried again', async () => {
    let sheet: Slot[] = [sheetRow(2, '07:00', '09:00'), sheetRow(3, '10:00', '12:00')];
    const sheetAfter = [sheetRow(2, '10:00', '12:00')];
    mockReadEmployeeSlots.mockImplementation(async () => sheet);
    mockReadEmployeeRow
      .mockResolvedValueOnce(sheetRow(2, '07:00', '09:00'))
      .mockResolvedValue(sheetRow(2, '10:00', '12:00'));
    mockDeleteRow.mockRejectedValueOnce(new SheetsApiError(504, 'timed out'));

    renderEntryPage('/entry?date=2026-12-20');
    await waitFor(() => expect(screen.getAllByLabelText('Work end time')).toHaveLength(2));
    sheet = sheetAfter;
    fireEvent.click(screen.getAllByLabelText('Delete work slot')[0]!);
    await waitFor(() => expect(mockDeleteRow).toHaveBeenCalledTimes(1));
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getAllByLabelText('Delete work slot')[0]!);

    await waitFor(() => expect(screen.getAllByLabelText('Work end time')).toHaveLength(1));
    expect(mockDeleteRow).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('10:00');
  });

  it('keeps an edit that could not be saved when another save finds that rows moved', async () => {
    let sheet = [sheetRow(2, '01:00', '02:00'), sheetRow(3, '07:00', '09:00'), sheetRow(4, '10:00', '12:00')];
    mockReadEmployeeSlots.mockImplementation(async () => sheet);
    mockReadEmployeeRow.mockImplementation(async (...a: unknown[]) => sheet.find((r) => r.rowIndex === a[2]) ?? null);
    mockUpdateRow
      .mockRejectedValueOnce(new SheetsApiError(429, 'busy'))
      .mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    await waitFor(() => expect(screen.getAllByLabelText('Work end time')).toHaveLength(3));
    const commit = (value: string, input: HTMLElement): void => {
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    };
    commit('0930', screen.getAllByLabelText('Work end time')[1]!);
    await screen.findByRole('button', { name: /retry/i });
    sheet = [sheetRow(2, '07:00', '09:00'), sheetRow(3, '10:00', '12:00')];
    commit('1230', screen.getAllByLabelText('Work end time')[2]!);

    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(2));
    expect(mockUpdateRow.mock.calls[1]![2]).toBe(3);
    const ends = screen.getAllByLabelText('Work end time') as HTMLInputElement[];
    expect(ends.map((e) => e.value)).toEqual(['09:30', '12:30']);

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(3));
    expect(mockUpdateRow.mock.calls[2]![2]).toBe(2);
    expect(mockUpdateRow.mock.calls[2]![3]).toContain("'09:30");
  });

  it('keeps what someone else changed in the same entry', async () => {
    mockReadEmployeeSlots.mockResolvedValue([sheetRow(2, '07:00', '15:00')]);
    mockReadEmployeeRow.mockResolvedValue({ ...sheetRow(2, '07:00', '16:00'), notes: 'late' });
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    const start = await screen.findByLabelText('Work start time');
    fireEvent.focus(start);
    fireEvent.change(start, { target: { value: '0730' } });
    fireEvent.blur(start);

    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(1));
    expect(mockUpdateRow.mock.calls[0]![3]).toEqual(
      expect.arrayContaining(["'07:30", "'16:00", 'late']),
    );
  });

  it('does not add a second entry with the same start', async () => {
    let sheet: Slot[] = [];
    mockReadEmployeeSlots.mockImplementation(async () => sheet);
    renderEntryPage('/entry?date=2026-12-20');
    const start = await screen.findByLabelText('Work start time');
    const end = screen.getByLabelText('Work end time');
    sheet = [sheetRow(2, '07:00', '15:00')]; // added elsewhere
    fireEvent.focus(start);
    fireEvent.change(start, { target: { value: '0700' } });
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '1400' } });
    fireEvent.blur(end);

    await screen.findByRole('button', { name: /retry/i });
    expect(mockAppendRows).not.toHaveBeenCalled();
  });

  it('puts a value back after a save that timed out but reached the sheet', async () => {
    let row = sheetRow(2, '07:00', '15:00');
    mockReadEmployeeSlots.mockImplementation(async () => [row]);
    mockReadEmployeeRow.mockImplementation(async () => row);
    mockUpdateRow
      .mockImplementationOnce(async () => {
        row = sheetRow(2, '07:00', '16:00');
        throw new SheetsApiError(504, 'timed out');
      })
      .mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    const end = await screen.findByLabelText('Work end time');
    for (const value of ['1600', '1500']) {
      fireEvent.focus(end);
      fireEvent.change(end, { target: { value } });
      fireEvent.blur(end);
      if (value === '1600') await screen.findByRole('button', { name: /retry/i });
    }
    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(2));
    expect(mockUpdateRow.mock.calls[1]![3]).toContain("'15:00");
    expect((end as HTMLInputElement).value).toBe('15:00');
  });

  it('shows a timed-out entry once after another entry is saved', async () => {
    const sheet: Slot[] = [];
    mockReadEmployeeSlots.mockImplementation(async () => [...sheet]);
    mockAppendRows
      .mockImplementationOnce(async () => {
        sheet.push(sheetRow(2, '07:00', '15:00'));
        throw new SheetsApiError(504, 'timed out');
      })
      .mockResolvedValue(3);

    renderEntryPage('/entry?date=2026-12-20');
    await screen.findByLabelText('Work start time');
    const type = (index: number, from: string, to: string): void => {
      const start = screen.getAllByLabelText('Work start time')[index]!;
      fireEvent.focus(start);
      fireEvent.change(start, { target: { value: from } });
      fireEvent.blur(start);
      const at = screen
        .getAllByLabelText('Work start time')
        .findIndex((el) => (el as HTMLInputElement).value.replace(':', '') === from);
      const end = screen.getAllByLabelText('Work end time')[at]!;
      fireEvent.focus(end);
      fireEvent.change(end, { target: { value: to } });
      fireEvent.blur(end);
    };
    type(0, '0700', '1500');
    await screen.findByRole('button', { name: /retry/i });
    fireEvent.click(screen.getByText('Add work slot'));
    type(0, '1700', '1800');

    await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(2));
    const starts = screen.getAllByLabelText('Work start time') as HTMLInputElement[];
    expect(starts.map((e) => e.value)).toEqual(['07:00', '17:00']);
  });

  it('still saves an entry that waits in the queue when the user switches employee', async () => {
    mockReadEmployeeSlots.mockResolvedValue([]);
    const first = deferred<number | null>();
    mockAppendRows.mockReturnValueOnce(first.promise).mockResolvedValue(3);

    renderEntryPage('/entry?date=2026-12-20');
    const type = async (): Promise<void> => {
      const start = await screen.findByLabelText('Work start time');
      const end = screen.getByLabelText('Work end time');
      fireEvent.focus(start);
      fireEvent.change(start, { target: { value: '0700' } });
      fireEvent.focus(end);
      fireEvent.change(end, { target: { value: '1500' } });
      fireEvent.keyDown(end, { key: 'Enter' });
    };
    await type();
    await waitFor(() => expect(screen.getByText(/Monday, December 21, 2026/)).toBeTruthy());
    await type();
    expect(mockAppendRows).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'bob' } });

    await act(async () => {
      first.resolve(2);
      await Promise.resolve();
    });
    await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(2));
    expect(mockAppendRows.mock.calls.map((c) => c[1])).toEqual(['alice', 'alice']);
    expect(mockAppendRows.mock.calls[1]![2][0]).toContain('2026-12-21');
  });

  it('does not re-register window keydown listener on pending save updates', async () => {
    const historicalSlots: Slot[] = Array.from({ length: 200 }, (_, i) => ({
      slotId: `hist-${i}`,
      rowIndex: i + 2,
      date: `2025-01-${String((i % 28) + 1).padStart(2, '0')}`,
      day: 'Wed',
      slotType: 'work',
      start: '09:00',
      end: '17:00',
      hours: 8,
      notes: '',
    }));
    const activeSlot: Slot = {
      slotId: '2026-12-20|work|07:00|202',
      rowIndex: 202,
      date: '2026-12-20',
      day: 'Sun',
      slotType: 'work',
      start: '07:00',
      end: '15:00',
      hours: 8,
      notes: '',
    };
    mockReadEmployeeSlots.mockResolvedValue([...historicalSlots, activeSlot]);
    mockReadEmployeeRow.mockResolvedValue(activeSlot);
    const updateDef = deferred<void>();
    mockUpdateRow.mockReturnValueOnce(updateDef.promise);

    renderEntryPage('/entry?date=2026-12-20');

    await waitFor(() => {
      expect(screen.getAllByText('8.00h').length).toBeGreaterThan(0);
    });

    const addSpy = vi.spyOn(window, 'addEventListener');
    const removeSpy = vi.spyOn(window, 'removeEventListener');

    // Trigger an update on the existing slot -> changes pending state twice (saving: true -> cleared)
    const endInput = screen.getByLabelText('Work end time');
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: '16:00' } });
    fireEvent.blur(endInput);

    await waitFor(() => {
      expect(screen.getByText('Saving…')).toBeTruthy();
    });

    await act(async () => {
      updateDef.resolve(undefined);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText('Saving…')).toBeNull();
    });

    // Clearing pending state (a routine pending-only render) must NOT re-bind keydown.
    // Note: the initial slot change mutates `slots` -> `slotsByDate` -> `queueFocusOnDay`,
    // which legitimately updates keydown once; resolving `updateDef` only mutates `pending`
    // and must register 0 additional keydown listeners.
    const keydownAdds = addSpy.mock.calls.filter((c) => c[0] === 'keydown');
    const keydownRemoves = removeSpy.mock.calls.filter((c) => c[0] === 'keydown');
    expect(keydownAdds.length).toBeLessThanOrEqual(1);
    expect(keydownRemoves.length).toBeLessThanOrEqual(1);

    addSpy.mockRestore();
    removeSpy.mockRestore();
  });

  it('retries a failed delete via the Retry button by calling deleteRow again without calling updateRow', async () => {
    const row = sheetRow(2, '07:00', '15:00');
    mockReadEmployeeSlots.mockResolvedValue([row]);
    mockReadEmployeeRow.mockResolvedValue(row);
    mockDeleteRow
      .mockRejectedValueOnce(new SheetsApiError(500, 'server error'))
      .mockResolvedValueOnce(undefined);
    mockUpdateRow.mockResolvedValue(undefined);

    renderEntryPage('/entry?date=2026-12-20');
    await screen.findByLabelText('Work start time');

    fireEvent.click(screen.getByLabelText('Delete work slot'));
    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    expect(mockDeleteRow).toHaveBeenCalledTimes(1);

    fireEvent.click(retryBtn);
    await waitFor(() => expect(mockDeleteRow).toHaveBeenCalledTimes(2));
    expect(mockUpdateRow).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
      // Auto-placeholder replaces the deleted slot with a fresh blank row
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('');
    });
  });

  it('preserves a failed save edit across unmounting and remounting EntryPage', async () => {
    const row = sheetRow(2, '07:00', '15:00');
    mockReadEmployeeSlots.mockResolvedValue([row]);
    mockReadEmployeeRow.mockResolvedValue(row);
    mockUpdateRow
      .mockRejectedValueOnce(new SheetsApiError(503, 'service unavailable'))
      .mockResolvedValueOnce(undefined);

    const view = renderEntryPage('/entry?date=2026-12-20');
    const end = await screen.findByLabelText('Work end time');
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '1630' } });
    fireEvent.blur(end);

    await screen.findByRole('button', { name: /retry/i });
    expect((end as HTMLInputElement).value).toBe('16:30');

    // Simulate navigating away to Dashboard or Settings (unmounting EntryPage)
    view.unmount();

    // Return to /entry (remounting EntryPage)
    renderEntryPage('/entry?date=2026-12-20');
    const retryAfterReturn = await screen.findByRole('button', { name: /retry/i });
    expect((screen.getByLabelText('Work end time') as HTMLInputElement).value).toBe('16:30');
    expect(screen.getByRole('alert').textContent).toContain('service unavailable');

    // Retry succeeds on the restored edit
    fireEvent.click(retryAfterReturn);
    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(2));
    expect(mockUpdateRow.mock.calls[1]![3]).toContain("'16:30");
    await waitFor(() => expect(screen.queryByRole('button', { name: /retry/i })).toBeNull());
  });

  it('marks an unselected day tab with an error indicator in WeekStrip until Retry succeeds', async () => {
    const sheet: Slot[] = [];
    mockReadEmployeeSlots.mockImplementation(async () => [...sheet]);
    const appendDef = deferred<number | null>();
    mockAppendRows.mockReturnValueOnce(appendDef.promise).mockResolvedValueOnce(2);

    renderEntryPage('/entry?date=2026-12-20');
    const start0 = await screen.findByLabelText('Work start time');
    const end0 = screen.getByLabelText('Work end time');

    // Enter Sunday hours and press Enter to advance immediately to Monday while append is in flight
    fireEvent.focus(start0);
    fireEvent.change(start0, { target: { value: '0700' } });
    fireEvent.focus(end0);
    fireEvent.change(end0, { target: { value: '1500' } });
    fireEvent.keyDown(end0, { key: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText(/Monday, December 21, 2026/)).toBeTruthy();
    });

    // Reject Sunday's save while Monday is selected
    await act(async () => {
      appendDef.reject(new SheetsApiError(429, 'rate limited'));
      await Promise.resolve();
    });

    // Sunday tab (unselected) must show error indicator, accessible error label, and danger styling (not text-success)
    const sunErrorTab = await screen.findByRole('tab', { name: /Sun 20.*1 unsaved error/i });
    expect(sunErrorTab.getAttribute('aria-selected')).toBe('false');
    expect(sunErrorTab.textContent).toContain('!');
    expect(sunErrorTab.innerHTML).not.toContain('text-success');
    expect(sunErrorTab.innerHTML).toContain('text-danger');

    // Click back to Sunday and click Retry
    fireEvent.click(sunErrorTab);
    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    fireEvent.click(retryBtn);

    await waitFor(() => expect(screen.queryByRole('button', { name: /retry/i })).toBeNull());

    // Switch back to Monday and verify Sunday tab no longer shows error and uses text-success
    const monTab = screen.getByRole('tab', { name: /Mon/i });
    fireEvent.click(monTab);
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: /unsaved error/i })).toBeNull();
    });
    const sunOkTab = screen.getByRole('tab', { name: /Sun.*20/i });
    expect(sunOkTab.innerHTML).toContain('text-success');
    expect(sunOkTab.textContent).not.toContain('!');
  });

  it('renders visible inline error text with role="alert" linked to Retry via aria-describedby', async () => {
    const row = sheetRow(2, '07:00', '15:00');
    mockReadEmployeeSlots.mockResolvedValue([row]);
    mockReadEmployeeRow.mockResolvedValue(row);
    mockUpdateRow.mockRejectedValueOnce(new SheetsApiError(500, 'sheet write timed out'));

    renderEntryPage('/entry?date=2026-12-20');
    const end = await screen.findByLabelText('Work end time');
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '1600' } });
    fireEvent.blur(end);

    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('sheet write timed out');
    const describedBy = retryBtn.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(alert.id).toBe(describedBy);
  });

  it('quarantines an unresolved write and queued follow-up on sign-out/account switch (same list/slot key) on late success without sending new auth or contaminating UI/cache', async () => {
    const aliceRow = sheetRow(2, '07:00', '15:00');
    const bobRow = sheetRow(2, '07:00', '14:00');
    expect(aliceRow.slotId).toBe(bobRow.slotId);

    const aliceUpdateDef = deferred<void>();
    mockAuthEmail = 'alice@example.com';
    mockAuthToken = 'token-alice';
    mockReadEmployeeSlots.mockResolvedValueOnce([aliceRow]);
    mockReadEmployeeRow.mockResolvedValueOnce(aliceRow);
    mockUpdateRow.mockReturnValueOnce(aliceUpdateDef.promise);

    const aliceView = renderEntryPage('/entry?date=2026-12-20');
    const aliceEnd = await screen.findByLabelText('Work end time');
    expect((aliceEnd as HTMLInputElement).value).toBe('15:00');

    // Start Alice's write (unresolved) and queue a follow-up delete behind it on the same list/slot
    fireEvent.focus(aliceEnd);
    fireEvent.change(aliceEnd, { target: { value: '1600' } });
    fireEvent.blur(aliceEnd);
    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(1));
    expect(mockUpdateRow.mock.calls[0]![4]).toBe('token-alice');

    fireEvent.click(screen.getByLabelText('Delete work slot'));
    expect(hasPendingEntryWrites()).toBe(true);

    // Sign out Alice and sign in Bob on the EXACT SAME sheetId, tabName ('alice'), and slotId
    aliceView.unmount();
    resetEntryDraftStore({ userEmail: 'bob@example.com', sheetId: 'sheet-123' });
    mockAuthEmail = 'bob@example.com';
    mockAuthToken = 'token-bob';
    mockReadEmployeeSlots.mockResolvedValueOnce([bobRow]);

    // Bob's session has no pending writes and loads immediately without waiting on Alice's unresolved write
    expect(hasPendingEntryWrites()).toBe(false);
    renderEntryPage('/entry?date=2026-12-20');
    const bobEnd = await screen.findByLabelText('Work end time');
    expect((bobEnd as HTMLInputElement).value).toBe('14:00');

    // Late success of Alice's unresolved updateRow must NOT trigger Alice's queued delete with Bob's auth
    // and must NOT contaminate Bob's UI or entryDraftSession maps
    await act(async () => {
      aliceUpdateDef.resolve(undefined);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockDeleteRow).not.toHaveBeenCalled();
    expect(mockUpdateRow).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Work end time') as HTMLInputElement).value).toBe('14:00');

    const bobSession = getEntryDraftSession();
    expect(bobSession.userEmail).toBe('bob@example.com');
    const listKey = 'sheet-123::alice';
    const entryKeyStr = `${listKey}::${bobRow.slotId}`;
    expect(bobSession.lists.get(listKey)?.[0]?.end).toBe('14:00');
    expect(bobSession.base.get(entryKeyStr)?.end).toBe('14:00');
    expect(bobSession.tried.size).toBe(0);
    expect(bobSession.sent.size).toBe(0);
    expect(bobSession.failed.size).toBe(0);
    expect(bobSession.deleted.size).toBe(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('quarantines an unresolved write on sign-out/account switch (same list/slot key) on late failure and preserves Bob in-session retries', async () => {
    const aliceRow = sheetRow(2, '07:00', '15:00');
    const bobRow = sheetRow(2, '07:00', '14:00');

    const aliceUpdateDef = deferred<void>();
    mockAuthEmail = 'alice@example.com';
    mockAuthToken = 'token-alice';
    mockReadEmployeeSlots.mockResolvedValueOnce([aliceRow]);
    mockReadEmployeeRow.mockResolvedValueOnce(aliceRow);
    mockUpdateRow.mockReturnValueOnce(aliceUpdateDef.promise);

    const aliceView = renderEntryPage('/entry?date=2026-12-20');
    const aliceEnd = await screen.findByLabelText('Work end time');

    fireEvent.focus(aliceEnd);
    fireEvent.change(aliceEnd, { target: { value: '1630' } });
    fireEvent.blur(aliceEnd);
    await waitFor(() => expect(mockUpdateRow).toHaveBeenCalledTimes(1));

    // Sign out Alice and sign in Bob on the same sheet/tab/slot
    aliceView.unmount();
    resetEntryDraftStore({ userEmail: 'bob@example.com', sheetId: 'sheet-123' });
    mockAuthEmail = 'bob@example.com';
    mockAuthToken = 'token-bob';
    mockReadEmployeeSlots.mockResolvedValueOnce([bobRow]);

    renderEntryPage('/entry?date=2026-12-20');
    const bobEnd = await screen.findByLabelText('Work end time');
    expect((bobEnd as HTMLInputElement).value).toBe('14:00');

    // Late rejection of Alice's unresolved write must not create a failure/alert/toast in Bob's session
    await act(async () => {
      aliceUpdateDef.reject(new SheetsApiError(500, 'alice late failure'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(getEntryDraftSession().failed.size).toBe(0);
    expect(hasPendingEntryWrites()).toBe(false);

    // Bob's own in-session edit -> failure -> retry still works cleanly
    mockReadEmployeeRow.mockResolvedValue(bobRow);
    mockUpdateRow
      .mockRejectedValueOnce(new SheetsApiError(503, 'bob transient error'))
      .mockResolvedValueOnce(undefined);

    fireEvent.focus(bobEnd);
    fireEvent.change(bobEnd, { target: { value: '1530' } });
    fireEvent.blur(bobEnd);

    const retryBtn = await screen.findByRole('button', { name: /retry/i });
    expect(screen.getByRole('alert').textContent).toContain('bob transient error');
    expect(hasPendingEntryWrites()).toBe(true);

    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.queryByRole('button', { name: /retry/i })).toBeNull());
    expect(mockUpdateRow).toHaveBeenCalledTimes(3);
    expect(mockUpdateRow.mock.calls[2]![4]).toBe('token-bob');
    expect(mockUpdateRow.mock.calls[2]![3]).toContain("'15:30");
    expect(hasPendingEntryWrites()).toBe(false);
  });

  it('does not send a stale write with new auth when lookUp resolves after sign-out/account switch', async () => {
    const aliceRow = sheetRow(2, '07:00', '15:00');
    const bobRow = sheetRow(2, '07:00', '14:00');

    const aliceLookupDef = deferred<Slot | null>();
    mockAuthEmail = 'alice@example.com';
    mockAuthToken = 'token-alice';
    mockReadEmployeeSlots.mockResolvedValueOnce([aliceRow]);
    mockReadEmployeeRow.mockReturnValueOnce(aliceLookupDef.promise);

    const aliceView = renderEntryPage('/entry?date=2026-12-20');
    const aliceEnd = await screen.findByLabelText('Work end time');

    fireEvent.focus(aliceEnd);
    fireEvent.change(aliceEnd, { target: { value: '1700' } });
    fireEvent.blur(aliceEnd);
    await waitFor(() => expect(mockReadEmployeeRow).toHaveBeenCalledTimes(1));

    // Switch to Bob before Alice's lookUp resolves
    aliceView.unmount();
    resetEntryDraftStore({ userEmail: 'bob@example.com', sheetId: 'sheet-123' });
    mockAuthEmail = 'bob@example.com';
    mockAuthToken = 'token-bob';
    mockReadEmployeeSlots.mockResolvedValueOnce([bobRow]);

    renderEntryPage('/entry?date=2026-12-20');
    const bobEnd = await screen.findByLabelText('Work end time');
    expect((bobEnd as HTMLInputElement).value).toBe('14:00');

    // Now Alice's lookUp resolves: writeSlot must abort before calling updateRow with Bob's token
    await act(async () => {
      aliceLookupDef.resolve(aliceRow);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockUpdateRow).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Work end time') as HTMLInputElement).value).toBe('14:00');
    const bobSession = getEntryDraftSession();
    expect(bobSession.base.get(`sheet-123::alice::${bobRow.slotId}`)?.end).toBe('14:00');
    expect(toast.error).not.toHaveBeenCalled();
  });
});
