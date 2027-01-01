import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { DashboardPage } from '@/pages/DashboardPage';
import type { Employee } from '@/types';

const mockEmployees: Employee[] = [
  { tabName: 'alice', displayName: 'Alice Smith', active: true, color: '#1f8e8e', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob Jones', active: true, color: '#c37a1d', sortOrder: 2 },
];

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    sheetId: 'sheet-1',
    status: 'ready',
    error: null,
    employees: mockEmployees,
    activeEmployees: mockEmployees,
    settings: {
      timezone: 'UTC',
      displayMode: '24h',
    },
  }),
}));

vi.mock('@/hooks/useSheetData', () => ({
  useSheetRunner: () => <T,>(fn: (token: string) => Promise<T>) => fn('test-token'),
}));

vi.mock('@/lib/sheetsApi', () => ({
  readEmployeeSlotsBatch: vi.fn().mockResolvedValue(
    new Map([
      ['alice', []],
      ['bob', []],
    ]),
  ),
  initOrRebuildDashboardTab: vi.fn().mockResolvedValue(undefined),
}));

describe('DashboardPage print header', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-04-15T14:30:00Z'));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('renders a print-only header with scope, formatted period, and print timestamp across all views', async () => {
    const { container } = render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );

    const printHeader = container.querySelector('.hidden.print\\:block');
    expect(printHeader).not.toBeNull();
    expect(printHeader?.textContent).toContain('Scope: All employees');
    expect(printHeader?.textContent).toContain('Period: Week of Apr 13 – 19, 2025');
    expect(printHeader?.textContent).toContain('Printed ');

    // Filter controls remain hidden in print mode
    const scopeSelect = screen.getByLabelText('Scope');
    expect(scopeSelect.closest('.no-print')).not.toBeNull();

    // Change employee scope
    fireEvent.change(scopeSelect, { target: { value: 'alice' } });
    expect(printHeader?.textContent).toContain('Scope: Alice Smith');

    // Switch through Month, Year, and All Time views
    fireEvent.click(screen.getByRole('button', { name: 'Month' }));
    expect(printHeader?.textContent).toContain('Period: April 2025');

    fireEvent.click(screen.getByRole('button', { name: 'Year' }));
    expect(printHeader?.textContent).toContain('Period: 2025');

    fireEvent.click(screen.getByRole('button', { name: 'All Time' }));
    expect(printHeader?.textContent).toContain('Period: All Time');
  });
});
