import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { aggregate, type WeekView } from '@/lib/dashboardAggregator';
import { WeekViewTable } from '@/components/dashboard/WeekViewTable';
import type { Employee, Slot } from '@/types';

afterEach(() => {
  cleanup();
});

const alice: Employee = {
  tabName: 'alice',
  displayName: 'Alice',
  active: true,
  color: '#1f8e8e',
  sortOrder: 1,
};

function makeSlot(overrides: Partial<Slot> & { date: string; hours: number }): Slot {
  return {
    slotId: `slot-${Math.random().toString(36).slice(2)}`,
    rowIndex: undefined,
    day: 'Mon',
    slotType: 'work',
    start: '09:00',
    end: '17:00',
    notes: '',
    ...overrides,
  };
}

describe('WeekViewTable', () => {
  it('displays overnight shift latestEnd in both 24h and 12h modes', () => {
    const view = aggregate({
      employees: [alice],
      slotsByEmployee: new Map([
        [
          'alice',
          [
            makeSlot({ date: '2025-04-14', hours: 3, start: '09:00', end: '12:00' }),
            makeSlot({ date: '2025-04-14', hours: 8, start: '22:00', end: '06:00' }),
          ],
        ],
      ]),
      range: 'week',
      anchor: new Date(2025, 3, 15),
      scope: { kind: 'all' },
    }) as WeekView;

    const { rerender } = render(<WeekViewTable view={view} displayMode="24h" />);
    expect(screen.getByText('09:00 → 06:00')).toBeTruthy();

    rerender(<WeekViewTable view={view} displayMode="12h" />);
    expect(screen.getByText('9:00 AM → 6:00 AM')).toBeTruthy();
  });

  it('renders 0m instead of a dash for a day with equal work and break hours', () => {
    const view = aggregate({
      employees: [alice],
      slotsByEmployee: new Map([
        [
          'alice',
          [
            makeSlot({ date: '2025-04-14', slotType: 'work', hours: 1, start: '09:00', end: '10:00' }),
            makeSlot({ date: '2025-04-14', slotType: 'break', hours: -1, start: '09:00', end: '10:00' }),
          ],
        ],
      ]),
      range: 'week',
      anchor: new Date(2025, 3, 15),
      scope: { kind: 'all' },
    }) as WeekView;

    render(<WeekViewTable view={view} displayMode="24h" />);
    expect(screen.getByText('0m')).toBeTruthy();
    expect(screen.getByText('09:00 → 10:00')).toBeTruthy();
  });
});
