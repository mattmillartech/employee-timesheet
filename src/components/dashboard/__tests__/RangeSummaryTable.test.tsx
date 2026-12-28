import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RangeSummaryTable } from '../RangeSummaryTable';
import type { AllTimeView, MonthView, YearView } from '@/lib/dashboardAggregator';
import type { Employee } from '@/types';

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

describe('RangeSummaryTable drill-down controls', () => {
  afterEach(() => {
    cleanup();
  });

  it('invokes onDrillToWeek from MonthTable week headers and employee cells', () => {
    const onDrillToWeek = vi.fn();
    const view: MonthView = {
      kind: 'month',
      weekStartsISO: ['2026-03-29', '2026-04-05', '2026-04-12'],
      rows: [
        { employee: ALICE, cells: [38.5, 40, 39], rowTotal: 117.5 },
      ],
      columnTotals: [38.5, 40, 39],
      grandTotal: 117.5,
    };

    render(<RangeSummaryTable view={view} onDrillToWeek={onDrillToWeek} />);

    const headerBtn = screen.getByRole('button', { name: /View week of Apr 5, 2026/i });
    fireEvent.click(headerBtn);
    expect(onDrillToWeek).toHaveBeenCalledWith('2026-04-05');

    const cellBtn = screen.getByRole('button', { name: /View Alice for week of Apr 12, 2026/i });
    fireEvent.click(cellBtn);
    expect(onDrillToWeek).toHaveBeenCalledWith('2026-04-12', 'alice');
  });

  it('invokes onDrillToMonth from YearTable month headers and employee cells', () => {
    const onDrillToMonth = vi.fn();
    const view: YearView = {
      kind: 'year',
      monthLabels: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
      rows: [
        { employee: ALICE, cells: [160, 152, 168, 160, 0, 0, 0, 0, 0, 0, 0, 0], rowTotal: 640 },
      ],
      columnTotals: [160, 152, 168, 160, 0, 0, 0, 0, 0, 0, 0, 0],
      grandTotal: 640,
    };

    render(<RangeSummaryTable view={view} onDrillToMonth={onDrillToMonth} />);

    const marHeader = screen.getByRole('button', { name: /View Mar breakdown/i });
    fireEvent.click(marHeader);
    expect(onDrillToMonth).toHaveBeenCalledWith(2);

    const aprCell = screen.getByRole('button', { name: /View Alice for Apr/i });
    fireEvent.click(aprCell);
    expect(onDrillToMonth).toHaveBeenCalledWith(3, 'alice');
  });

  it('invokes onDrillToEmployeeYear from AllTimeTable employee buttons with lastEntry or null', () => {
    const onDrillToEmployeeYear = vi.fn();
    const view: AllTimeView = {
      kind: 'all',
      rows: [
        {
          employee: ALICE,
          firstEntry: '2024-01-10',
          lastEntry: '2025-11-20',
          totalHours: 1200,
          daysWorked: 150,
        },
        {
          employee: BOB,
          firstEntry: null,
          lastEntry: null,
          totalHours: 0,
          daysWorked: 0,
        },
      ],
      grandTotal: 1200,
    };

    render(<RangeSummaryTable view={view} onDrillToEmployeeYear={onDrillToEmployeeYear} />);

    fireEvent.click(screen.getByRole('button', { name: 'Alice' }));
    expect(onDrillToEmployeeYear).toHaveBeenCalledWith('alice', '2025-11-20');

    fireEvent.click(screen.getByRole('button', { name: 'Bob' }));
    expect(onDrillToEmployeeYear).toHaveBeenCalledWith('bob', null);
  });
});
