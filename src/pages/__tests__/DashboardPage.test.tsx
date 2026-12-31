import { MemoryRouter } from 'react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee } from '@/types';
import { clearReadCache } from '@/lib/sheetsApi';

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 2 },
];

const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));
const mockNavigate = vi.fn();

vi.mock('react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router')>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    sheetId: 'sheet-dashboard-test',
    status: 'ready' as const,
    error: null,
    employees: EMPLOYEES,
    activeEmployees: EMPLOYEES,
    settings: { timezone: 'America/Los_Angeles', displayMode: '24h' as const },
  }),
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

function makeBatchResponse() {
  return new Response(
    JSON.stringify({
      valueRanges: [
        {
          range: 'alice!A1:G100',
          values: [
            ['Date', 'Day', 'Type', 'Start', 'End', 'Hours', 'Notes'],
            ['2026-04-06', 'Mon', 'work', '09:00', '17:00', '8', ''],
            ['2025-11-10', 'Mon', 'work', '09:00', '17:00', '8', ''],
          ],
        },
        {
          range: 'bob!A1:G100',
          values: [['Date', 'Day', 'Type', 'Start', 'End', 'Hours', 'Notes']],
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('DashboardPage drill-down and caching integration', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearReadCache();
    mockRun.mockClear();
    mockNavigate.mockClear();
    fetchMock = vi.fn(async () => makeBatchResponse());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it('drills down from Month to Week, restores Month via back bar, clears back bar on manual filter change, and makes zero extra network calls', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-04-08T18:00:00Z')); // Wed Apr 8, 2026 in America/Los_Angeles

    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );

    // Wait for initial load and verify Sunday-normalized week label
    await waitFor(() => {
      expect(screen.getByText('Week of Apr 5, 2026')).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Switch to Month view
    fireEvent.click(screen.getByRole('button', { name: 'Month' }));
    expect(screen.getByText('April 2026')).toBeTruthy();

    // Drill down by clicking Alice's cell for Week of Apr 5, 2026
    const aliceWeekCell = screen.getByRole('button', {
      name: /View Alice for week of Apr 5, 2026/i,
    });
    fireEvent.click(aliceWeekCell);

    // Now in Week view scoped to Alice with a no-print back bar
    await waitFor(() => {
      expect(screen.getByText('Week of Apr 5, 2026')).toBeTruthy();
    });
    const scopeSelect = screen.getByLabelText('Scope') as HTMLSelectElement;
    expect(scopeSelect.value).toBe('alice');

    const backBtn = screen.getByRole('button', { name: /Back to April 2026/i });
    expect(backBtn.closest('.no-print')).not.toBeNull();

    // Keyboard-accessible day cell in WeekViewTable navigates to EntryPage
    const monBtn = screen.getByRole('button', { name: /Open Alice entries for Mon, Apr 6, 2026/i });
    fireEvent.click(monBtn);
    expect(mockNavigate).toHaveBeenCalledWith('/entry?employee=alice&date=2026-04-06');

    // Click Back bar to restore Month view and All employees scope
    fireEvent.click(backBtn);
    await waitFor(() => {
      expect(screen.getByText('April 2026')).toBeTruthy();
    });
    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('__all__');
    expect(screen.queryByRole('button', { name: /Back to/i })).toBeNull();

    // Drill down from a Month week header (keeps All employees scope), then clear back bar via manual Today click
    fireEvent.click(screen.getByRole('button', { name: /View week of Apr 5, 2026/i }));
    expect(screen.getByRole('button', { name: /Back to April 2026/i })).toBeTruthy();
    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('__all__');

    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    expect(screen.queryByRole('button', { name: /Back to/i })).toBeNull();

    // All-Time -> Year drill-down uses lastEntry year for Alice (2026) and workspace current year for Bob (null lastEntry)
    fireEvent.click(screen.getByRole('button', { name: 'All Time' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bob' }));
    expect(screen.getByText('2026')).toBeTruthy();
    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('bob');
    expect(screen.getByRole('button', { name: /Back to All Time/i })).toBeTruthy();

    // Zero extra network requests beyond the initial batch read (all served by 30s cache)
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
