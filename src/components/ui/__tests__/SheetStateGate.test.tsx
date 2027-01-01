import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SheetStatus } from '@/contexts/SheetContext';
import type { RetryInfo } from '@/lib/resilientFetch';

const mockRetry = vi.fn();
const mockCancelLoad = vi.fn();
const mockCreateNewSheet = vi.fn();

let mockSheetState: {
  sheetId: string;
  status: SheetStatus;
  error: string | null;
  retryStatus: RetryInfo | null;
  cancelLoad: () => void;
  retry: () => Promise<void>;
  retryLoad: () => Promise<void>;
  createNewSheetForUser: () => Promise<string>;
};

vi.mock('@/contexts/SheetContext', () => ({
  useSheet: () => mockSheetState,
}));

vi.mock('sonner', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

import { SheetStateGate } from '../SheetStateGate';

function renderGate(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route
          path="/"
          element={
            <SheetStateGate>
              <div>Protected page content</div>
            </SheetStateGate>
          }
        />
        <Route path="/settings" element={<div>Settings destination</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SheetStateGate', () => {
  beforeEach(() => {
    mockRetry.mockReset().mockResolvedValue(undefined);
    mockCancelLoad.mockReset();
    mockCreateNewSheet.mockReset().mockResolvedValue('new-sheet-id');
    mockSheetState = {
      sheetId: '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
      status: 'ready',
      error: null,
      retryStatus: null,
      cancelLoad: mockCancelLoad,
      retry: mockRetry,
      retryLoad: mockRetry,
      createNewSheetForUser: mockCreateNewSheet,
    };
  });

  afterEach(() => {
    cleanup();
  });

  it('renders distinct status views for idle, provisioning, and loading without rendering children', () => {
    mockSheetState.status = 'idle';
    const { rerender } = renderGate();
    expect(screen.getByText(/Connecting to your Google Sheet/i)).toBeTruthy();
    expect(screen.queryByText('Protected page content')).toBeNull();

    mockSheetState.status = 'provisioning';
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <SheetStateGate>
          <div>Protected page content</div>
        </SheetStateGate>
      </MemoryRouter>,
    );
    expect(screen.getByText(/Setting up your Google Sheet/i)).toBeTruthy();
    expect(screen.queryByText('Protected page content')).toBeNull();

    mockSheetState.status = 'loading';
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <SheetStateGate>
          <div>Protected page content</div>
        </SheetStateGate>
      </MemoryRouter>,
    );
    expect(screen.getByText(/Loading sheet data/i)).toBeTruthy();
    expect(screen.queryByText('Protected page content')).toBeNull();
  });

  it('renders inline retry status and Cancel button during loading and provisioning retries', () => {
    mockSheetState.status = 'loading';
    mockSheetState.retryStatus = {
      attempt: 2,
      maxAttempts: 4,
      delayMs: 2000,
      reason: 'rate-limit',
      status: 429,
    };

    const { rerender } = renderGate();
    expect(screen.getByRole('status').textContent).toContain('attempt 2 of 4');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockCancelLoad).toHaveBeenCalledTimes(1);

    mockSheetState.status = 'provisioning';
    mockSheetState.retryStatus = {
      attempt: 3,
      maxAttempts: 4,
      delayMs: 4000,
      reason: 'server-error',
      status: 503,
    };
    rerender(
      <MemoryRouter initialEntries={['/']}>
        <SheetStateGate>
          <div>Protected page content</div>
        </SheetStateGate>
      </MemoryRouter>,
    );
    expect(screen.getByRole('status').textContent).toContain('attempt 3 of 4');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockCancelLoad).toHaveBeenCalledTimes(2);
  });

  it('renders error recovery card with error reason, sheet ID, Retry, and React Router Settings link', async () => {
    mockSheetState.status = 'error';
    mockSheetState.error = 'Permission denied for this spreadsheet.';
    renderGate();

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText("Couldn't load sheet")).toBeTruthy();
    expect(screen.getByText('Permission denied for this spreadsheet.')).toBeTruthy();
    expect(screen.getByText('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    await waitFor(() => {
      expect(mockRetry).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('link', { name: /Open Settings/i }));
    expect(screen.getByText('Settings destination')).toBeTruthy();
  });

  it('renders children when status is ready', () => {
    mockSheetState.status = 'ready';
    renderGate();
    expect(screen.getByText('Protected page content')).toBeTruthy();
  });
});
