import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayMode, Employee } from '@/types';

const mockUpdateEmployee = vi.fn();
const mockSetTimezone = vi.fn();
const mockSetDisplayMode = vi.fn();
const mockCreateNewSheetForUser = vi.fn();
const mockRefreshEmployees = vi.fn();
const mockToastError = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastWarning = vi.fn();

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: false, color: '', sortOrder: 2 },
];

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    updateEmployee: (...args: unknown[]) => mockUpdateEmployee(...args),
    initOrRebuildDashboardTab: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ email: 'admin@example.com' }),
}));

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    sheetId: 'sheet-abc-123',
    setSheetId: vi.fn(),
    settings: { timezone: 'America/Toronto', displayMode: '24h' as DisplayMode },
    setTimezone: (...args: unknown[]) => mockSetTimezone(...args),
    setDisplayMode: (...args: unknown[]) => mockSetDisplayMode(...args),
    employees: EMPLOYEES,
    refreshEmployees: (...args: unknown[]) => mockRefreshEmployees(...args),
    createNewSheetForUser: (...args: unknown[]) => mockCreateNewSheetForUser(...args),
  }),
}));

vi.mock('@/hooks/useSheetData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSheetData')>();
  return {
    ...actual,
    useSheetRunner: () => <T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'),
  };
});

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
    warning: (...args: unknown[]) => mockToastWarning(...args),
  },
}));

import { SettingsPage } from '../SettingsPage';

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    if (this.open) {
      throw new DOMException('Dialog is already open', 'InvalidStateError');
    }
    this.setAttribute('open', '');
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  });

  mockUpdateEmployee.mockReset();
  mockSetTimezone.mockReset();
  mockSetDisplayMode.mockReset();
  mockCreateNewSheetForUser.mockReset();
  mockRefreshEmployees.mockReset();
  mockToastError.mockReset();
  mockToastSuccess.mockReset();
  mockToastWarning.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SettingsPage', () => {
  it('links Time display label to role="group" via aria-labelledby', () => {
    render(<SettingsPage />);
    const group = screen.getByRole('group', { name: 'Time display' });
    expect(group).toBeTruthy();
  });

  it('replaces window.confirm with ConfirmDialog showing current sheetId and copy action', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    mockCreateNewSheetForUser.mockResolvedValue('sheet-new-999');

    render(<SettingsPage />);

    const trigger = screen.getByRole('button', { name: 'Create a new sheet in my Drive' });
    trigger.focus();
    fireEvent.click(trigger);

    expect(confirmSpy).not.toHaveBeenCalled();

    const dialog = screen.getByRole('dialog', { name: 'Create a new Google Sheet?' });
    expect(dialog.textContent).toContain('sheet-abc-123');

    fireEvent.click(screen.getByRole('button', { name: 'Copy ID' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('sheet-abc-123');
    });
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Create new sheet' }));
    await waitFor(() => {
      expect(mockCreateNewSheetForUser).toHaveBeenCalledTimes(1);
    });
    expect(mockToastSuccess).toHaveBeenCalledWith('New sheet created and now active.');
  });

  it('surfaces error toasts and clears pending state when toggle active, timezone, and display mode writes reject', async () => {
    mockUpdateEmployee.mockRejectedValue(new Error('Toggle write failed'));
    mockSetTimezone.mockRejectedValue(new Error('Timezone write failed'));
    mockSetDisplayMode.mockRejectedValue(new Error('Display mode write failed'));

    render(<SettingsPage />);

    // 1. Toggle active failure
    const aliceToggle = screen.getByRole('button', { name: 'Alice active' }) as HTMLButtonElement;
    fireEvent.click(aliceToggle);
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(1);
    });
    expect(mockToastError).toHaveBeenLastCalledWith(
      'Something went wrong. Please try again, or refresh the page if the problem continues.',
    );
    expect(aliceToggle.disabled).toBe(false);

    // 2. Timezone change failure
    const tzSelect = screen.getByLabelText('Timezone') as HTMLSelectElement;
    fireEvent.change(tzSelect, { target: { value: 'UTC' } });
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(2);
    });
    expect(mockToastError).toHaveBeenLastCalledWith(
      'Something went wrong. Please try again, or refresh the page if the problem continues.',
    );
    expect(tzSelect.disabled).toBe(false);

    // 3. Display mode change failure
    const mode12h = screen.getByRole('button', { name: '12h' }) as HTMLButtonElement;
    fireEvent.click(mode12h);
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(3);
    });
    expect(mockToastError).toHaveBeenLastCalledWith(
      'Something went wrong. Please try again, or refresh the page if the problem continues.',
    );
    expect(mode12h.disabled).toBe(false);
  });
});
