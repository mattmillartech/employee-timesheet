import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SheetStatus } from '@/contexts/SheetContext';
import { SheetsApiError, type RetryInfo } from '@/lib/resilientFetch';
import type { Employee } from '@/types';

const mockReadEmployeeSlots = vi.fn();
const mockReadEmployeeSlotsBatch = vi.fn();
const mockCreateEmployeeTab = vi.fn();
const mockInitOrRebuildDashboardTab = vi.fn();

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    readEmployeeSlots: (...args: unknown[]) => mockReadEmployeeSlots(...args),
    readEmployeeSlotsBatch: (...args: unknown[]) => mockReadEmployeeSlotsBatch(...args),
    createEmployeeTab: (...args: unknown[]) => mockCreateEmployeeTab(...args),
    initOrRebuildDashboardTab: (...args: unknown[]) => mockInitOrRebuildDashboardTab(...args),
  };
});

const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));
const mockRetry = vi.fn();
const mockCancelLoad = vi.fn();
const mockValidateAndSetSheetId = vi.fn();
const mockRefreshEmployees = vi.fn();
const mockCreateNewSheetForUser = vi.fn();

let mockSheetValue: {
  sheetId: string;
  setSheetId: (id: string) => void;
  validateAndSetSheetId: (raw: string) => Promise<string>;
  status: SheetStatus;
  error: string | null;
  retryStatus: RetryInfo | null;
  cancelLoad: () => void;
  retry: () => Promise<void>;
  retryLoad: () => Promise<void>;
  employees: Employee[];
  activeEmployees: Employee[];
  refreshEmployees: () => Promise<void>;
  settings: { timezone: string; displayMode: '24h' | '12h' };
  setTimezone: (tz: string) => Promise<void>;
  setDisplayMode: (mode: '24h' | '12h') => Promise<void>;
  createNewSheetForUser: () => Promise<string>;
};

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => mockSheetValue,
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    status: 'signed-in',
    email: 'alex@company.com',
    signOut: vi.fn(),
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
    warning: vi.fn(),
  },
}));

import { DashboardPage } from '../DashboardPage';
import { EntryPage } from '../EntryPage';
import { SettingsPage } from '../SettingsPage';
import { resetEntryDraftStore } from '@/lib/entryDraftStore';

describe('DashboardPage, EntryPage, and SettingsPage recovery flows', () => {
  beforeEach(() => {
    resetEntryDraftStore({ userEmail: 'alex@company.com' });
    mockReadEmployeeSlots.mockReset().mockResolvedValue([]);
    mockReadEmployeeSlotsBatch.mockReset().mockResolvedValue(new Map());
    mockCreateEmployeeTab.mockReset().mockResolvedValue(undefined);
    mockInitOrRebuildDashboardTab.mockReset().mockResolvedValue(undefined);
    mockRetry.mockReset().mockResolvedValue(undefined);
    mockCancelLoad.mockReset();
    mockValidateAndSetSheetId.mockReset();
    mockRefreshEmployees.mockReset().mockResolvedValue(undefined);
    mockCreateNewSheetForUser.mockReset().mockResolvedValue('new-sheet');

    mockSheetValue = {
      sheetId: 'sheet-abc',
      setSheetId: vi.fn(),
      validateAndSetSheetId: mockValidateAndSetSheetId,
      status: 'ready',
      error: null,
      retryStatus: null,
      cancelLoad: mockCancelLoad,
      retry: mockRetry,
      retryLoad: mockRetry,
      employees: [],
      activeEmployees: [],
      refreshEmployees: mockRefreshEmployees,
      settings: { timezone: 'America/Toronto', displayMode: '24h' },
      setTimezone: vi.fn().mockResolvedValue(undefined),
      setDisplayMode: vi.fn().mockResolvedValue(undefined),
      createNewSheetForUser: mockCreateNewSheetForUser,
    };
  });

  afterEach(() => {
    resetEntryDraftStore();
    cleanup();
  });

  it('DashboardPage shows provisioning status and never flashes empty-roster banner before ready', () => {
    mockSheetValue.status = 'provisioning';
    render(
      <MemoryRouter initialEntries={['/']}>
        <DashboardPage />
      </MemoryRouter>,
    );

    expect(screen.getByText(/Setting up your Google Sheet/i)).toBeTruthy();
    expect(screen.queryByText(/No active employees/i)).toBeNull();
  });

  it('DashboardPage error state renders Retry and client-side Settings link', async () => {
    mockSheetValue.status = 'error';
    mockSheetValue.error = 'Network error reaching Google Sheets';
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/settings" element={<div>Settings view</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText('Network error reaching Google Sheets')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    await waitFor(() => expect(mockRetry).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('link', { name: /Open Settings/i }));
    expect(screen.getByText('Settings view')).toBeTruthy();
  });

  it('DashboardPage empty roster uses React Router Settings link and opens Add Employee modal inline', () => {
    mockSheetValue.status = 'ready';
    render(
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<DashboardPage />} />
          <Route path="/settings" element={<div>Settings view</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: /Add Employee/i }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(screen.getByText('Settings view')).toBeTruthy();
  });

  it('EntryPage renders SheetStateGate for provisioning and error instead of trapping on Waiting on sheet data', async () => {
    mockSheetValue.status = 'error';
    mockSheetValue.error = 'Spreadsheet not found';

    render(
      <MemoryRouter initialEntries={['/entry']}>
        <Routes>
          <Route path="/entry" element={<EntryPage />} />
          <Route path="/settings" element={<div>Settings view</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.queryByText(/Waiting on sheet data/i)).toBeNull();
    expect(screen.getByText('Spreadsheet not found')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    await waitFor(() => expect(mockRetry).toHaveBeenCalledTimes(1));
  });

  it('EntryPage empty roster allows opening Add Employee from inline button or EmployeeDropdown and navigates via Link', () => {
    mockSheetValue.status = 'ready';

    render(
      <MemoryRouter initialEntries={['/entry']}>
        <Routes>
          <Route path="/entry" element={<EntryPage />} />
          <Route path="/settings" element={<div>Settings view</div>} />
        </Routes>
      </MemoryRouter>,
    );

    // Open Add Employee via EmployeeDropdown even when roster is empty
    const dropdown = screen.getByLabelText('Employee');
    fireEvent.change(dropdown, { target: { value: '__add__' } });
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    // Open Add Employee via inline button
    fireEvent.click(screen.getByRole('button', { name: /Add Employee/i }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));

    // Client-side React Router navigation to /settings
    fireEvent.click(screen.getByRole('link', { name: 'Settings' }));
    expect(screen.getByText('Settings view')).toBeTruthy();
  });

  it('EntryPage loadError banner includes a working Retry button', async () => {
    mockSheetValue.employees = [
      { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
    ];
    mockSheetValue.activeEmployees = mockSheetValue.employees;
    mockReadEmployeeSlots
      .mockRejectedValueOnce(new SheetsApiError(503, 'Temporary read failure'))
      .mockResolvedValueOnce([]);

    render(
      <MemoryRouter initialEntries={['/entry?date=2026-12-20']}>
        <EntryPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Google is temporarily unavailable/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));

    await waitFor(() => {
      expect(screen.queryByText(/Google is temporarily unavailable/i)).toBeNull();
    });
    expect(mockReadEmployeeSlots).toHaveBeenCalledTimes(2);
  });

  it('SettingsPage syncs sheetIdDraft with sheetId updates, accepts pasted URLs, and shows inline validation errors', async () => {
    mockSheetValue.sheetId = 'initial-sheet';
    mockValidateAndSetSheetId
      .mockRejectedValueOnce(new SheetsApiError(403, 'Forbidden'))
      .mockResolvedValueOnce('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');

    const { rerender } = render(
      <MemoryRouter initialEntries={['/settings']}>
        <SettingsPage />
      </MemoryRouter>,
    );

    const input = screen.getByLabelText(/Switch to a different sheet/i) as HTMLInputElement;
    expect(input.value).toBe('initial-sheet');

    // Sync when sheetId updates asynchronously
    mockSheetValue = { ...mockSheetValue, sheetId: 'synced-sheet-id' };
    rerender(
      <MemoryRouter initialEntries={['/settings']}>
        <SettingsPage />
      </MemoryRouter>,
    );
    expect(input.value).toBe('synced-sheet-id');

    // Paste full Google Sheets URL and receive inline validation error
    const pastedUrl =
      'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0';
    fireEvent.change(input, { target: { value: pastedUrl } });
    fireEvent.click(screen.getByRole('button', { name: /Use this sheet/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain(
        "You don't have permission to access this Google Sheet",
      );
    });
    expect(mockValidateAndSetSheetId).toHaveBeenCalledWith(pastedUrl);

    // Retry with valid access
    fireEvent.click(screen.getByRole('button', { name: /Use this sheet/i }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(input.value).toBe('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');
    });
  });
});
