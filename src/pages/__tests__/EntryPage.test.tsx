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

const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));

let mockDisplayMode: '12h' | '24h' = '24h';

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    sheetId: 'sheet-123',
    activeEmployees: EMPLOYEES,
    settings: { timezone: 'America/Los_Angeles', displayMode: mockDisplayMode },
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

import { EntryPage } from '../EntryPage';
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
    mockDisplayMode = '24h';
    mockAppendRows.mockReset();
    mockUpdateRow.mockReset();
    mockDeleteRow.mockReset();
    mockReadEmployeeSlots.mockReset();
    mockReadEmployeeRow.mockReset();
    mockRun.mockClear();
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

  it('shows mode-aware keyboard shortcuts legend in 24h vs 12h display mode', async () => {
    mockReadEmployeeSlots.mockResolvedValue([]);

    mockDisplayMode = '24h';
    const { unmount } = renderEntryPage('/entry?date=2026-12-20');
    await screen.findByLabelText('Work start time');
    const legend24 = screen.getByLabelText('Keyboard shortcuts');
    expect(legend24.textContent).toMatch(/auto-formats to 07:00 and hops to the End field/i);
    unmount();

    mockDisplayMode = '12h';
    renderEntryPage('/entry?date=2026-12-20');
    await screen.findByLabelText('Work start time');
    const legend12 = screen.getByLabelText('Keyboard shortcuts');
    expect(legend12.textContent).not.toMatch(/hops to the End field/i);
    expect(legend12.textContent).toContain('7:00 AM');
    expect(legend12.textContent).toContain('330pm');
    expect(legend12.textContent).toContain('0700');
  });

  it('warns and blocks appendRows on a new 0.00h slot, and renders +1d and appends exact hours on an overnight slot', async () => {
    mockReadEmployeeSlots.mockResolvedValue([]);
    mockAppendRows.mockResolvedValue(2);

    renderEntryPage('/entry?date=2026-12-20');
    const start = await screen.findByLabelText('Work start time');
    const end = screen.getByLabelText('Work end time');

    // Equal start and end times -> inline warning, zero sheet appends
    fireEvent.focus(start);
    fireEvent.change(start, { target: { value: '0900' } });
    fireEvent.focus(end);
    fireEvent.change(end, { target: { value: '0900' } });
    fireEvent.blur(end);

    const status = await screen.findByRole('status');
    expect(status.textContent).toMatch(/0\.00h/i);
    expect(status.textContent).toMatch(/do not save/i);
    expect(mockAppendRows).not.toHaveBeenCalled();

    // Move to Monday and enter a fresh overnight shift (22:00 -> 06:00) -> +1d badge and 1 appendRows with 8 hours
    fireEvent.keyDown(window, { key: 'ArrowRight', altKey: true });
    await waitFor(() => {
      expect(screen.getByText(/Monday, December 21, 2026/)).toBeTruthy();
    });
    const monStart = screen.getByLabelText('Work start time');
    const monEnd = screen.getByLabelText('Work end time');
    fireEvent.focus(monStart);
    fireEvent.change(monStart, { target: { value: '2200' } });
    fireEvent.blur(monStart);
    fireEvent.focus(monEnd);
    fireEvent.change(monEnd, { target: { value: '0600' } });
    fireEvent.blur(monEnd);

    await waitFor(() => expect(mockAppendRows).toHaveBeenCalledTimes(1));
    expect(screen.getByText('+1d')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(mockAppendRows).toHaveBeenCalledWith(
      'sheet-123',
      'alice',
      [expect.arrayContaining(['2026-12-21', "'22:00", "'06:00", 8])],
      'test-token',
      expect.any(String),
    );
  });

  it('shows 0.00h in WeekStrip for a day with a persisted zero-hour slot', async () => {
    mockReadEmployeeSlots.mockResolvedValue([sheetRow(2, '09:00', '09:00', '2026-12-20')]);

    renderEntryPage('/entry?date=2026-12-20');
    await screen.findByLabelText('Work start time');

    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]?.textContent).toContain('0.00h');
  });

  it('steps across week boundaries on Alt+Left from Sunday and Alt+Right from Saturday without smart-default override and focuses input', async () => {
    // Previous week has a persisted slot on Saturday 2026-12-19 (while Sun..Fri are empty,
    // which smart-default would jump to if it were not bypassed).
    // Next week has a persisted slot on Sunday 2026-12-27.
    mockReadEmployeeSlots.mockResolvedValue([
      { ...sheetRow(2, '08:00', '12:00', '2026-12-19'), day: 'Sat' },
      sheetRow(3, '09:00', '17:00', '2026-12-27'),
    ]);

    renderEntryPage('/entry?date=2026-12-20');
    await screen.findByLabelText('Work start time');
    expect(screen.getByText(/Sunday, December 20, 2026/)).toBeTruthy();

    // Alt+Left on Sunday Dec 20 -> Saturday Dec 19 (previous week), focused on its Start input
    fireEvent.keyDown(window, { key: 'ArrowLeft', altKey: true });

    await waitFor(() => {
      expect(screen.getByText(/Saturday, December 19, 2026/)).toBeTruthy();
    });
    const prevSatStart = screen.getByLabelText('Work start time') as HTMLInputElement;
    expect(prevSatStart.value).toBe('08:00');
    await waitFor(() => {
      expect(document.activeElement).toBe(prevSatStart);
    });

    // Alt+Right on Saturday Dec 19 -> Sunday Dec 20
    fireEvent.keyDown(window, { key: 'ArrowRight', altKey: true });
    await waitFor(() => {
      expect(screen.getByText(/Sunday, December 20, 2026/)).toBeTruthy();
    });

    // Click Saturday Dec 26, then press Alt+Right -> Sunday Dec 27 (next week), focused
    const satTab = screen.getAllByRole('tab')[6]!;
    fireEvent.click(satTab);
    await waitFor(() => {
      expect(screen.getByText(/Saturday, December 26, 2026/)).toBeTruthy();
    });

    fireEvent.keyDown(window, { key: 'ArrowRight', altKey: true });
    await waitFor(() => {
      expect(screen.getByText(/Sunday, December 27, 2026/)).toBeTruthy();
    });
    const nextSunStart = screen.getByLabelText('Work start time') as HTMLInputElement;
    expect(nextSunStart.value).toBe('09:00');
    await waitFor(() => {
      expect(document.activeElement).toBe(nextSunStart);
    });
  });
});
