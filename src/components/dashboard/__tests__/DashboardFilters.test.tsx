import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DashboardFilters } from '../DashboardFilters';
import type { Employee } from '@/types';

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 2 },
];

describe('DashboardFilters', () => {
  afterEach(() => {
    cleanup();
  });

  it('normalizes a mid-week anchor to Sunday in the Week label', () => {
    // 2026-04-08 is a Wednesday; its Sunday is 2026-04-05.
    const wednesday = new Date(2026, 3, 8);
    render(
      <DashboardFilters
        employees={EMPLOYEES}
        scope={{ kind: 'all' }}
        onScopeChange={vi.fn()}
        range="week"
        onRangeChange={vi.fn()}
        anchor={wednesday}
        onResetToday={vi.fn()}
        onShiftAnchor={vi.fn()}
      />,
    );

    expect(screen.getByText('Week of Apr 5, 2026')).toBeTruthy();
    expect(screen.queryByText('Week of Apr 8, 2026')).toBeNull();
  });

  it('invokes onResetToday with no arguments when clicking the Today button', () => {
    const onResetToday = vi.fn();
    render(
      <DashboardFilters
        employees={EMPLOYEES}
        scope={{ kind: 'all' }}
        onScopeChange={vi.fn()}
        range="month"
        onRangeChange={vi.fn()}
        anchor={new Date(2026, 3, 1)}
        onResetToday={onResetToday}
        onShiftAnchor={vi.fn()}
      />,
    );

    const todayBtn = screen.getByRole('button', { name: 'Today' });
    fireEvent.click(todayBtn);

    expect(onResetToday).toHaveBeenCalledTimes(1);
    expect(onResetToday).toHaveBeenCalledWith();
  });
});
