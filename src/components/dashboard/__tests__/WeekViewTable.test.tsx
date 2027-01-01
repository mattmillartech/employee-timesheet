import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeekViewTable } from '../WeekViewTable';
import type { WeekView } from '@/lib/dashboardAggregator';
import type { Employee } from '@/types';

const ALICE: Employee = {
  tabName: 'alice',
  displayName: 'Alice Smith',
  active: true,
  color: '#3b82f6',
  sortOrder: 1,
};

function makeWeekView(): WeekView {
  const daysISO = [
    '2026-04-05',
    '2026-04-06',
    '2026-04-07',
    '2026-04-08',
    '2026-04-09',
    '2026-04-10',
    '2026-04-11',
  ];
  return {
    kind: 'week',
    daysISO,
    rows: [
      {
        employee: ALICE,
        cells: daysISO.map((date, idx) => ({
          date,
          earliestStart: idx === 1 ? '09:00' : null,
          latestEnd: idx === 1 ? '17:00' : null,
          totalHours: idx === 1 ? 8 : 0,
          breakHours: 0,
          hasBreak: false,
        })),
        rowTotal: 8,
      },
    ],
    columnTotals: [0, 8, 0, 0, 0, 0, 0],
    grandTotal: 8,
  };
}

describe('WeekViewTable', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders a focusable native button with employee and date aria-label in every day cell', () => {
    const onCellClick = vi.fn();
    render(<WeekViewTable view={makeWeekView()} displayMode="24h" onCellClick={onCellClick} />);

    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(7);

    const mondayBtn = screen.getByRole('button', {
      name: /Alice Smith.*Apr 6, 2026/i,
    });
    expect(mondayBtn.tagName).toBe('BUTTON');
    expect(mondayBtn.getAttribute('type')).toBe('button');

    mondayBtn.focus();
    expect(document.activeElement).toBe(mondayBtn);

    fireEvent.click(mondayBtn);
    expect(onCellClick).toHaveBeenCalledTimes(1);
    expect(onCellClick).toHaveBeenCalledWith('alice', '2026-04-06');

    const emptyDayBtn = screen.getByRole('button', {
      name: /Alice Smith.*Apr 5, 2026/i,
    });
    emptyDayBtn.focus();
    expect(document.activeElement).toBe(emptyDayBtn);

    fireEvent.click(emptyDayBtn);
    expect(onCellClick).toHaveBeenCalledWith('alice', '2026-04-05');
  });
});
