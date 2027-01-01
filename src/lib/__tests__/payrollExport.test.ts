import { describe, expect, it } from 'vitest';
import { aggregate } from '@/lib/dashboardAggregator';
import { dashboardToTSV } from '@/lib/payrollExport';
import type { Employee, Slot } from '@/types';

function makeEmployee(overrides: Partial<Employee> & { tabName: string }): Employee {
  return {
    displayName: overrides.tabName,
    active: true,
    color: '#1f8e8e',
    sortOrder: 0,
    ...overrides,
  };
}

let seq = 1;
function makeSlot(overrides: Partial<Slot> & { date: string; hours: number }): Slot {
  return {
    slotId: `s-${seq++}`,
    rowIndex: undefined,
    day: 'Mon',
    slotType: 'work',
    start: '09:00',
    end: '17:00',
    notes: '',
    ...overrides,
  };
}

/** Simulates spreadsheet SUM() over a slice of TSV cells, failing on non-numeric text. */
function spreadsheetSum(cells: string[]): number {
  let sum = 0;
  for (const raw of cells) {
    if (raw === '') continue;
    expect(raw).toMatch(/^-?\d+\.\d{2}$/);
    sum += Number(raw);
  }
  return Math.round(sum * 100) / 100;
}

describe('payrollExport.dashboardToTSV', () => {
  it('exports week view with 2-decimal numeric day cells, blank empty days, 0.00 zero-net days, and Break Hours', () => {
    const alice = makeEmployee({ tabName: 'alice', displayName: 'Alice', sortOrder: 1 });
    const bob = makeEmployee({ tabName: 'bob', displayName: 'Bob', sortOrder: 2 });

    const slotsByEmployee = new Map<string, Slot[]>([
      [
        'alice',
        [
          // Mon: 8.25h work - 0.50h break = 7.75h net
          makeSlot({ date: '2025-04-14', hours: 8.25, start: '08:00', end: '16:15' }),
          makeSlot({ date: '2025-04-14', slotType: 'break', hours: -0.5, start: '12:00', end: '12:30' }),
          // Tue: 1.00h work - 1.00h break = 0.00h net (must emit 0.00, not blank or dash)
          makeSlot({ date: '2025-04-15', hours: 1, start: '09:00', end: '10:00' }),
          makeSlot({ date: '2025-04-15', slotType: 'break', hours: -1, start: '09:00', end: '10:00' }),
          // Wed-Fri: 10.25 + 10.00 + 10.25 = 30.50 -> rowTotal = 38.25
          makeSlot({ date: '2025-04-16', hours: 10.25, start: '07:00', end: '17:15' }),
          makeSlot({ date: '2025-04-17', hours: 10, start: '07:00', end: '17:00' }),
          makeSlot({ date: '2025-04-18', hours: 10.25, start: '07:00', end: '17:15' }),
        ],
      ],
      [
        'bob',
        [
          // Mon: 4.50h work - 0.25h break = 4.25h net
          makeSlot({ date: '2025-04-14', hours: 4.5, start: '09:00', end: '13:30' }),
          makeSlot({ date: '2025-04-14', slotType: 'break', hours: -0.25, start: '11:00', end: '11:15' }),
        ],
      ],
    ]);

    const view = aggregate({
      employees: [alice, bob],
      slotsByEmployee,
      range: 'week',
      anchor: new Date(2025, 3, 15),
      scope: { kind: 'all' },
    });

    const tsv = dashboardToTSV(view);
    const rows = tsv.split('\n').map((line) => line.split('\t'));

    expect(rows[0]).toEqual([
      'Employee',
      'Sun 13',
      'Mon 14',
      'Tue 15',
      'Wed 16',
      'Thu 17',
      'Fri 18',
      'Sat 19',
      'Break Hours',
      'TOTAL',
    ]);

    expect(rows[1]).toEqual([
      'Alice',
      '',
      '7.75',
      '0.00',
      '10.25',
      '10.00',
      '10.25',
      '',
      '1.50',
      '38.25',
    ]);

    expect(rows[2]).toEqual([
      'Bob',
      '',
      '4.25',
      '',
      '',
      '',
      '',
      '',
      '0.25',
      '4.25',
    ]);

    expect(rows[3]).toEqual([
      'TOTAL',
      '',
      '12.00',
      '0.00',
      '10.25',
      '10.00',
      '10.25',
      '',
      '1.75',
      '42.50',
    ]);

    // Verify spreadsheet SUM() parity on rows, columns, Break Hours, and grand total
    const dataRows = rows.slice(1, -1);
    const totalRow = rows[rows.length - 1]!;
    for (const r of dataRows) {
      expect(spreadsheetSum(r.slice(1, 8))).toBe(Number(r[9]));
    }
    for (let col = 1; col <= 7; col++) {
      const colSum = spreadsheetSum(dataRows.map((r) => r[col]!));
      expect(colSum).toBe(totalRow[col] === '' ? 0 : Number(totalRow[col]));
    }
    expect(spreadsheetSum(dataRows.map((r) => r[8]!))).toBe(Number(totalRow[8]));
    expect(spreadsheetSum(dataRows.map((r) => r[9]!))).toBe(Number(totalRow[9]));
  });

  it('exports month, year, and all-time views with 2-decimal precision for 15-minute increments', () => {
    const alice = makeEmployee({ tabName: 'alice', displayName: 'Alice', sortOrder: 1 });
    const slotsByEmployee = new Map<string, Slot[]>([
      [
        'alice',
        [
          makeSlot({ date: '2025-04-01', hours: 7.75 }),
          makeSlot({ date: '2025-04-15', hours: 30.5 }),
        ],
      ],
    ]);

    const monthView = aggregate({
      employees: [alice],
      slotsByEmployee,
      range: 'month',
      anchor: new Date(2025, 3, 15),
      scope: { kind: 'all' },
    });
    const monthRows = dashboardToTSV(monthView)
      .split('\n')
      .map((l) => l.split('\t'));
    expect(monthRows[1]).toEqual(['Alice', '7.75', '', '30.50', '', '', '38.25']);
    expect(monthRows[2]).toEqual(['TOTAL', '7.75', '', '30.50', '', '', '38.25']);
    expect(spreadsheetSum(monthRows[1]!.slice(1, 6))).toBe(38.25);

    const yearView = aggregate({
      employees: [alice],
      slotsByEmployee,
      range: 'year',
      anchor: new Date(2025, 3, 15),
      scope: { kind: 'all' },
    });
    const yearRows = dashboardToTSV(yearView)
      .split('\n')
      .map((l) => l.split('\t'));
    expect(yearRows[1]![4]).toBe('38.25'); // Apr (index 4: Employee, Jan, Feb, Mar, Apr)
    expect(yearRows[1]![13]).toBe('38.25'); // TOTAL
    expect(yearRows[2]![13]).toBe('38.25'); // TOTAL row grand total
    expect(spreadsheetSum(yearRows[1]!.slice(1, 13))).toBe(38.25);

    const allView = aggregate({
      employees: [alice],
      slotsByEmployee,
      range: 'all',
      anchor: new Date(2025, 3, 15),
      scope: { kind: 'all' },
    });
    const allRows = dashboardToTSV(allView)
      .split('\n')
      .map((l) => l.split('\t'));
    expect(allRows[1]).toEqual(['Alice', '2025-04-01', '2025-04-15', '2', '38.25']);
    expect(allRows[2]).toEqual(['GRAND TOTAL', '', '', '', '38.25']);
  });
});
