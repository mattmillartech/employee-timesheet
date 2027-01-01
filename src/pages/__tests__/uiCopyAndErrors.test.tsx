import { MemoryRouter } from 'react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee } from '@/types';
import { SheetsApiError } from '@/lib/resilientFetch';
import { UI_COPY } from '@/lib/uiCopy';

const mockAuthState = {
  status: 'signed-out' as
    | 'bootstrapping'
    | 'signed-out'
    | 'signing-in'
    | 'signed-in'
    | 'unauthorized'
    | 'error',
  email: 'admin@example.com' as string | null,
  expiresAt: null as number | null,
  error: null as string | null,
  signIn: vi.fn(),
  cancelSignIn: vi.fn(),
  signOut: vi.fn(),
  getToken: vi.fn(async () => 'test-token'),
};

const mockEnv = {
  googleClientId: 'test-client-id',
  allowedGoogleEmails: ['secret-owner@example.com', 'payroll@example.com'] as readonly string[],
  sheetIdFromEnv: '',
};

const EMPLOYEES: Employee[] = [
  { tabName: 'alice-jones', displayName: 'Alice Jones', active: true, color: '', sortOrder: 1 },
  { tabName: 'bob-lee', displayName: 'Bob Lee', active: true, color: '', sortOrder: 2 },
];

const mockSheetState = {
  sheetId: 'sheet-abc',
  setSheetId: vi.fn(),
  status: 'ready' as 'idle' | 'loading' | 'provisioning' | 'ready' | 'error',
  error: null as string | null,
  employees: EMPLOYEES,
  activeEmployees: EMPLOYEES,
  refreshEmployees: vi.fn(async () => undefined),
  settings: { timezone: 'America/Toronto', displayMode: '24h' as const },
  setTimezone: vi.fn(async () => undefined),
  setDisplayMode: vi.fn(async () => undefined),
  createNewSheetForUser: vi.fn(async () => 'new-sheet-id'),
};

const mockReadEmployeeSlotsBatch = vi.fn();
const mockInitOrRebuildDashboardTab = vi.fn();
const mockToastError = vi.fn();
const mockToastSuccess = vi.fn();
const mockToastWarning = vi.fn();

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => mockSheetState,
}));

const mockRun = <T,>(op: (token: string) => Promise<T>): Promise<T> => op('test-token');

vi.mock('@/hooks/useSheetData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSheetData')>();
  return {
    ...actual,
    useSheetRunner: () => mockRun,
  };
});

vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return {
    ...actual,
    get ENV() {
      return mockEnv;
    },
  };
});

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    readEmployeeSlotsBatch: (...args: unknown[]) => mockReadEmployeeSlotsBatch(...args),
    initOrRebuildDashboardTab: (...args: unknown[]) => mockInitOrRebuildDashboardTab(...args),
  };
});

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
    warning: (...args: unknown[]) => mockToastWarning(...args),
  },
}));

import { LoginPage } from '../LoginPage';
import { SettingsPage } from '../SettingsPage';
import { DashboardPage } from '../DashboardPage';
import { SettingsPanel } from '@/components/ui/SettingsPanel';
import { AddEmployeeModal } from '@/components/ui/AddEmployeeModal';
import { EditEmployeeModal } from '@/components/ui/EditEmployeeModal';

describe('Plain-language UI copy and centralized error states', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockEnv.googleClientId = 'test-client-id';
    mockAuthState.status = 'signed-out';
    mockAuthState.error = null;
    mockSheetState.status = 'ready';
    mockSheetState.error = null;
    mockReadEmployeeSlotsBatch.mockReset().mockResolvedValue(new Map());
    mockInitOrRebuildDashboardTab.mockReset().mockResolvedValue(undefined);
    mockToastError.mockReset();
    mockToastSuccess.mockReset();
    mockToastWarning.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('LoginPage hides VITE_GOOGLE_CLIENT_ID when missing and hides allowed emails when unauthorized', () => {
    mockEnv.googleClientId = '';
    mockAuthState.status = 'unauthorized';

    const { container } = render(<LoginPage />);
    const text = container.textContent ?? '';

    expect(text).toMatch(/contact your administrator/i);
    expect(text).toMatch(/does not have access/i);
    expect(text).not.toContain('VITE_GOOGLE_CLIENT_ID');
    expect(text).not.toContain('secret-owner@example.com');
    expect(text).not.toContain('payroll@example.com');
  });

  it('SettingsPage and DashboardPage use one consistent sync label and SettingsPage uses accurate Google Drive copy', async () => {
    const settingsRender = render(<SettingsPage />);
    const settingsText = settingsRender.container.textContent ?? '';

    expect(settingsRender.getByRole('button', { name: UI_COPY.syncSummary.label })).toBeTruthy();
    expect(settingsText).toMatch(/Google Drive/i);
    expect(settingsText).toMatch(/across devices/i);
    expect(settingsText).not.toContain('Google Sheet wiring');
    expect(settingsText).not.toContain('opaque ID');
    expect(settingsText).not.toContain('localStorage');
    expect(settingsText).not.toContain('_Settings');
    expect(settingsText).not.toContain('Initialize / rebuild Dashboard tab');

    cleanup();

    const dashboardRender = render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(dashboardRender.getByRole('button', { name: UI_COPY.syncSummary.label })).toBeTruthy();
    });
    expect(dashboardRender.container.textContent).not.toContain('Sync to sheet');
  });

  it('SettingsPanel hides raw tabName slugs and technical edit tooltip', () => {
    const { container } = render(
      <SettingsPanel
        employees={EMPLOYEES}
        onReorder={async () => undefined}
        onToggleActive={async () => undefined}
        onAddEmployee={() => undefined}
        onEditEmployee={() => undefined}
      />,
    );

    expect(screen.getByText('Alice Jones')).toBeTruthy();
    expect(screen.getByText('Bob Lee')).toBeTruthy();
    expect(container.textContent).not.toContain('alice-jones');
    expect(container.textContent).not.toContain('bob-lee');
    const editBtn = screen.getByRole('button', { name: 'Edit Alice Jones' });
    expect(editBtn.getAttribute('title')).toBe('Edit employee');
  });

  it('AddEmployeeModal hides tab slug preview, uses plain duplicate-name copy, and translates errors', async () => {
    const onCreate = vi.fn().mockRejectedValue(
      new SheetsApiError(403, 'RAW_GOOGLE_FORBIDDEN_PAYLOAD'),
    );

    const { container } = render(
      <AddEmployeeModal
        open
        onClose={() => undefined}
        onCreate={onCreate}
        existing={EMPLOYEES}
      />,
    );

    const input = screen.getByLabelText('Display name') as HTMLInputElement;
    expect(input.placeholder).toBe('e.g. Jane Smith');
    expect(container.textContent).not.toContain('Sheet tab name');

    // Duplicate name shows plain-language message without "slug"
    fireEvent.change(input, { target: { value: 'Alice Jones' } });
    expect(container.textContent).toMatch(/already exists/i);
    expect(container.textContent?.toLowerCase()).not.toContain('slug');

    // Unique name + simulated 403 renders plain-language guidance
    fireEvent.change(input, { target: { value: 'Charlie Day' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Employee' }));

    await waitFor(() => {
      expect(container.textContent).toMatch(/permission/i);
    });
    expect(container.textContent).not.toContain('RAW_GOOGLE_FORBIDDEN_PAYLOAD');
  });

  it('EditEmployeeModal hides tab name behind collapsed Advanced toggle, uses Jane Smith placeholder, and translates errors', async () => {
    const onSave = vi.fn().mockRejectedValue(
      new SheetsApiError(429, 'RAW_QUOTA_EXCEEDED_DETAILS'),
    );

    const { container } = render(
      <EditEmployeeModal
        open
        employee={EMPLOYEES[0] ?? null}
        onClose={() => undefined}
        onSave={onSave}
        existing={EMPLOYEES}
      />,
    );

    const displayInput = screen.getByLabelText('Display name') as HTMLInputElement;
    expect(displayInput.placeholder).toBe('e.g. Jane Smith');
    expect(container.textContent).not.toContain('Jocelyn Vander Tuin');
    expect(container.textContent).not.toContain('Google Sheet tab identifier');
    expect(container.textContent).not.toContain('alice-jones');
    expect(screen.queryByLabelText('Google Sheet tab name')).toBeNull();

    // Expanding Advanced reveals the manual tab name input
    const advancedToggle = screen.getByRole('button', { name: 'Advanced' });
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(advancedToggle);
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');
    expect((screen.getByLabelText('Google Sheet tab name') as HTMLInputElement).value).toBe(
      'alice-jones',
    );

    // Triggering save with simulated 429 renders plain-language guidance
    fireEvent.change(displayInput, { target: { value: 'Alice Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(container.textContent).toMatch(/wait a moment/i);
    });
    expect(container.textContent).not.toContain('RAW_QUOTA_EXCEEDED_DETAILS');
  });

  it('DashboardPage and SettingsPage translate simulated 500 and offline errors without leaking raw strings', async () => {
    mockReadEmployeeSlotsBatch.mockRejectedValueOnce(
      new SheetsApiError(500, 'RAW_500_INTERNAL_GOOGLE_ERROR'),
    );

    const { container } = render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container.textContent).toMatch(/temporarily unavailable/i);
    });
    expect(container.textContent).not.toContain('RAW_500_INTERNAL_GOOGLE_ERROR');

    cleanup();

    mockInitOrRebuildDashboardTab.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<SettingsPage />);
    fireEvent.click(screen.getByRole('button', { name: UI_COPY.syncSummary.label }));

    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledWith(expect.stringMatching(/internet connection/i));
    });
    expect(mockToastError).not.toHaveBeenCalledWith(expect.stringContaining('Failed to fetch'));
  });
});
