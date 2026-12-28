import React from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DragEndEvent } from '@dnd-kit/core';
import type { Employee } from '@/types';

const mockCreateEmployeeTab = vi.fn();
const mockInitOrRebuildDashboardTab = vi.fn();
const mockRenameEmployee = vi.fn();
const mockUpdateConfigOrder = vi.fn();
const mockUpdateEmployee = vi.fn();
const mockRefreshEmployees = vi.fn();

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    createEmployeeTab: (...args: unknown[]) => mockCreateEmployeeTab(...args),
    initOrRebuildDashboardTab: (...args: unknown[]) => mockInitOrRebuildDashboardTab(...args),
    renameEmployee: (...args: unknown[]) => mockRenameEmployee(...args),
    updateConfigOrder: (...args: unknown[]) => mockUpdateConfigOrder(...args),
    updateEmployee: (...args: unknown[]) => mockUpdateEmployee(...args),
  };
});

let capturedOnDragEnd: ((event: DragEndEvent) => void) | undefined;

vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: React.ComponentProps<typeof actual.DndContext>) => {
      capturedOnDragEnd = props.onDragEnd;
      return <actual.DndContext {...props} />;
    },
  };
});

const EMPLOYEES: Employee[] = [
  { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
  { tabName: 'bob', displayName: 'Bob', active: true, color: '#10b981', sortOrder: 2 },
];

const mockRun = vi.fn(<T,>(fn: (token: string) => Promise<T>): Promise<T> => fn('test-token'));

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => ({
    sheetId: 'sheet-123',
    setSheetId: vi.fn(),
    settings: { timezone: 'America/Los_Angeles', displayMode: '24h' as const },
    setTimezone: vi.fn(),
    setDisplayMode: vi.fn(),
    employees: EMPLOYEES,
    refreshEmployees: () => mockRefreshEmployees(),
    createNewSheetForUser: vi.fn(),
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    email: 'admin@example.com',
  }),
}));

vi.mock('@/hooks/useSheetData', () => ({
  useSheetRunner: () => mockRun,
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

import { SettingsPage } from '../SettingsPage';

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SettingsPage employee mutations', () => {
  beforeEach(() => {
    capturedOnDragEnd = undefined;
    mockCreateEmployeeTab.mockReset();
    mockInitOrRebuildDashboardTab.mockReset();
    mockRenameEmployee.mockReset();
    mockUpdateConfigOrder.mockReset();
    mockUpdateEmployee.mockReset();
    mockRefreshEmployees.mockReset();
    mockRun.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('skips initOrRebuildDashboardTab on display-name-only edit', async () => {
    mockRenameEmployee.mockResolvedValue({
      tabName: 'alice',
      displayName: 'Alice Smith',
      active: true,
      color: '#3b82f6',
      sortOrder: 1,
    });
    mockRefreshEmployees.mockResolvedValue(undefined);

    render(<SettingsPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Alice' }));
    fireEvent.change(screen.getByLabelText('Display name'), {
      target: { value: 'Alice Smith' },
    });
    fireEvent.change(screen.getByLabelText('Sheet tab name (slug)'), {
      target: { value: 'alice' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(mockRefreshEmployees).toHaveBeenCalledTimes(1);
    });
    expect(mockRenameEmployee).toHaveBeenCalledWith(
      'sheet-123',
      'alice',
      'alice',
      'Alice Smith',
      'test-token',
    );
    expect(mockInitOrRebuildDashboardTab).not.toHaveBeenCalled();
  });

  it('runs refreshEmployees and syncDashboardTab concurrently when tab name changes', async () => {
    const refreshDeferred = deferred<void>();
    const dashboardDeferred = deferred<void>();

    mockRenameEmployee.mockResolvedValue({
      tabName: 'alice-smith',
      displayName: 'Alice Smith',
      active: true,
      color: '#3b82f6',
      sortOrder: 1,
    });
    mockRefreshEmployees.mockReturnValue(refreshDeferred.promise);
    mockInitOrRebuildDashboardTab.mockReturnValue(dashboardDeferred.promise);

    render(<SettingsPage />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Alice' }));
    fireEvent.change(screen.getByLabelText('Display name'), {
      target: { value: 'Alice Smith' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => {
      expect(mockRefreshEmployees).toHaveBeenCalledTimes(1);
      expect(mockInitOrRebuildDashboardTab).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      refreshDeferred.resolve(undefined);
      dashboardDeferred.resolve(undefined);
      await Promise.all([refreshDeferred.promise, dashboardDeferred.promise]);
    });
  });

  it('calls updateConfigOrder and refreshEmployees on reorder without rebuilding Dashboard', async () => {
    mockUpdateConfigOrder.mockResolvedValue(undefined);
    mockRefreshEmployees.mockResolvedValue(undefined);

    render(<SettingsPage />);
    expect(capturedOnDragEnd).toBeDefined();

    await act(async () => {
      capturedOnDragEnd?.({
        active: { id: 'bob' },
        over: { id: 'alice' },
      } as unknown as DragEndEvent);
    });

    await waitFor(() => {
      expect(mockUpdateConfigOrder).toHaveBeenCalledWith('sheet-123', ['bob', 'alice'], 'test-token');
      expect(mockRefreshEmployees).toHaveBeenCalledTimes(1);
    });
    expect(mockInitOrRebuildDashboardTab).not.toHaveBeenCalled();
  });

  it('runs refreshEmployees and syncDashboardTab concurrently when creating an employee', async () => {
    const refreshDeferred = deferred<void>();
    const dashboardDeferred = deferred<void>();

    mockCreateEmployeeTab.mockResolvedValue(undefined);
    mockRefreshEmployees.mockReturnValue(refreshDeferred.promise);
    mockInitOrRebuildDashboardTab.mockReturnValue(dashboardDeferred.promise);

    render(<SettingsPage />);

    fireEvent.click(screen.getByRole('button', { name: '+ Add Employee' }));
    fireEvent.change(screen.getByLabelText('Display name'), {
      target: { value: 'Charlie' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create Employee' }));

    await waitFor(() => {
      expect(mockRefreshEmployees).toHaveBeenCalledTimes(1);
      expect(mockInitOrRebuildDashboardTab).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      refreshDeferred.resolve(undefined);
      dashboardDeferred.resolve(undefined);
      await Promise.all([refreshDeferred.promise, dashboardDeferred.promise]);
    });
  });

  it('runs refreshEmployees and syncDashboardTab concurrently when toggling active status', async () => {
    const refreshDeferred = deferred<void>();
    const dashboardDeferred = deferred<void>();

    mockUpdateEmployee.mockResolvedValue(undefined);
    mockRefreshEmployees.mockReturnValue(refreshDeferred.promise);
    mockInitOrRebuildDashboardTab.mockReturnValue(dashboardDeferred.promise);

    render(<SettingsPage />);

    const activeButtons = screen.getAllByRole('button', { name: 'Active' });
    fireEvent.click(activeButtons[0]!);

    await waitFor(() => {
      expect(mockRefreshEmployees).toHaveBeenCalledTimes(1);
      expect(mockInitOrRebuildDashboardTab).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      refreshDeferred.resolve(undefined);
      dashboardDeferred.resolve(undefined);
      await Promise.all([refreshDeferred.promise, dashboardDeferred.promise]);
    });
  });
});
