import { type JSX } from 'react';
import { MemoryRouter } from 'react-router';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Employee, Slot } from '@/types';

const mockFetchUserInfo = vi.fn();
const mockEnsureSettingsTab = vi.fn();
const mockGetEmployees = vi.fn();
const mockReadEmployeeSlots = vi.fn();
const mockReadEmployeeSlotsBatch = vi.fn();
const mockReadEmployeeRow = vi.fn();
const mockAppendRows = vi.fn();
const mockUpdateRow = vi.fn();
const mockDeleteRow = vi.fn();
const mockReadAppPrefs = vi.fn();
const mockWriteAppPrefs = vi.fn();
const mockListAppTimesheets = vi.fn();
const mockToastError = vi.fn();
const mockToastSuccess = vi.fn();

vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return {
    ...actual,
    ENV: {
      googleClientId: 'test-client-id',
      allowedGoogleEmails: [],
      sheetIdFromEnv: '',
    },
  };
});

vi.mock('@/lib/sheetsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sheetsApi')>();
  return {
    ...actual,
    fetchUserInfo: (...args: unknown[]) => mockFetchUserInfo(...args),
    ensureSettingsTab: (...args: unknown[]) => mockEnsureSettingsTab(...args),
    getEmployees: (...args: unknown[]) => mockGetEmployees(...args),
    loadSheetBootstrap: async (sheetId: string, token: string, options?: unknown) => {
      const settings = await mockEnsureSettingsTab(sheetId, token, options);
      const employees = await mockGetEmployees(sheetId, token, options);
      return { settings, employees };
    },
    readEmployeeSlots: (...args: unknown[]) => mockReadEmployeeSlots(...args),
    readEmployeeSlotsBatch: (...args: unknown[]) => mockReadEmployeeSlotsBatch(...args),
    readEmployeeRow: (...args: unknown[]) => mockReadEmployeeRow(...args),
    appendRows: (...args: unknown[]) => mockAppendRows(...args),
    updateRow: (...args: unknown[]) => mockUpdateRow(...args),
    deleteRow: (...args: unknown[]) => mockDeleteRow(...args),
  };
});

vi.mock('@/lib/driveApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/driveApi')>();
  return {
    ...actual,
    readAppPrefs: (...args: unknown[]) => mockReadAppPrefs(...args),
    writeAppPrefs: (...args: unknown[]) => mockWriteAppPrefs(...args),
    listAppTimesheets: (...args: unknown[]) => mockListAppTimesheets(...args),
  };
});

vi.mock('sonner', () => ({
  Toaster: () => null,
  toast: {
    error: (...args: unknown[]) => mockToastError(...args),
    success: (...args: unknown[]) => mockToastSuccess(...args),
    warning: vi.fn(),
  },
}));

import { AuthProvider, useAuth } from '../AuthContext';
import { SheetProvider, useSheet } from '../SheetContext';
import { App } from '@/App';
import { LOCALSTORAGE_AUTH_SESSION_KEY } from '@/lib/constants';
import { SheetsApiError } from '@/lib/sheetsApi';
import { calculateHours } from '@/lib/timeUtils';

type CapturedClient = {
  callback: (response: GisTokenResponse) => void;
  error_callback?: (err: GisTokenError) => void;
  requestAccessToken: ReturnType<typeof vi.fn>;
};

function setupMockGis(): {
  clients: CapturedClient[];
  requestAccessTokenCalls: Array<{
    clientIndex: number;
    config?: { prompt?: '' | 'consent' | 'select_account'; hint?: string };
  }>;
} {
  const clients: CapturedClient[] = [];
  const requestAccessTokenCalls: Array<{
    clientIndex: number;
    config?: { prompt?: '' | 'consent' | 'select_account'; hint?: string };
  }> = [];

  window.google = {
    accounts: {
      oauth2: {
        initTokenClient: vi.fn((config) => {
          const clientIndex = clients.length;
          const requestAccessToken = vi.fn((overrideConfig) => {
            requestAccessTokenCalls.push({ clientIndex, config: overrideConfig });
          });
          clients.push({
            callback: config.callback,
            error_callback: config.error_callback,
            requestAccessToken,
          });
          return { requestAccessToken };
        }),
        revoke: vi.fn(),
        hasGrantedAllScopes: vi.fn(() => true),
      },
    },
  };

  return { clients, requestAccessTokenCalls };
}

function seedStoredSession(
  email = 'alice@example.com',
  token = 'alice-token-1',
  expiresInMs = 3_600_000,
): void {
  localStorage.setItem(
    LOCALSTORAGE_AUTH_SESSION_KEY,
    JSON.stringify({
      email,
      token,
      expiresAt: Date.now() + expiresInMs,
    }),
  );
}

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

function sheetSlot(rowIndex: number, start: string, end: string, date = '2026-12-20'): Slot {
  return {
    slotId: `${date}|work|${start}|${rowIndex}`,
    rowIndex,
    date,
    day: 'Sun',
    slotType: 'work',
    start,
    end,
    hours: calculateHours(start, end, 'work'),
    notes: '',
  };
}

const ALICE_EMP: Employee[] = [
  { tabName: 'AliceEmp', displayName: 'Alice Emp', active: true, color: '#3b82f6', sortOrder: 1 },
];

const BOB_EMP: Employee[] = [
  { tabName: 'BobEmp', displayName: 'Bob Emp', active: true, color: '#10b981', sortOrder: 1 },
];

const SHARED_EMP: Employee[] = [
  { tabName: 'SharedEmp', displayName: 'Shared Emp', active: true, color: '#6366f1', sortOrder: 1 },
];

async function triggerReauthRequired(
  getAuth: () => ReturnType<typeof useAuth>,
  gis: ReturnType<typeof setupMockGis>,
): Promise<void> {
  const prevCount = gis.requestAccessTokenCalls.length;
  let p!: Promise<string>;
  act(() => {
    p = getAuth().getToken({ forceRefresh: true });
  });
  void p.catch(() => undefined);
  await waitFor(() => {
    expect(gis.requestAccessTokenCalls.length).toBeGreaterThan(prevCount);
  });
  act(() => {
    gis.clients[gis.clients.length - 1]?.error_callback?.({
      type: 'popup_failed_to_open',
      message: 'session expired',
    });
  });
  await waitFor(() => {
    expect(getAuth().status).toBe('reauth-required');
  });
}

async function completeReauthAs(
  email: string,
  token: string,
  gis: ReturnType<typeof setupMockGis>,
): Promise<void> {
  mockFetchUserInfo.mockResolvedValueOnce({ email });
  const prevCount = gis.requestAccessTokenCalls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
  await waitFor(() => {
    expect(gis.requestAccessTokenCalls.length).toBeGreaterThan(prevCount);
  });
  act(() => {
    gis.clients[gis.clients.length - 1]?.callback({
      access_token: token,
      token_type: 'Bearer',
      expires_in: 3600,
      scope: '',
    });
  });
}

describe('Cross-account isolation during in-place re-authentication', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mockEnsureSettingsTab.mockResolvedValue({
      timezone: 'America/Los_Angeles',
      displayMode: '24h',
    });
    mockReadEmployeeSlots.mockResolvedValue([]);
    mockReadEmployeeSlotsBatch.mockResolvedValue(new Map());
    mockWriteAppPrefs.mockResolvedValue('prefs-file-id');
    mockListAppTimesheets.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    delete window.google;
    localStorage.clear();
  });

  it('clears EntryPage unsaved drafts and refs on account switch even when both accounts share the same sheetId, while preserving them on same-account reauth', async () => {
    const gis = setupMockGis();
    seedStoredSession('alice@example.com', 'alice-token-1');

    mockReadAppPrefs.mockResolvedValue({
      fileId: 'prefs-shared',
      prefs: { sheetId: 'sheet-shared' },
    });
    mockGetEmployees.mockResolvedValue(SHARED_EMP);
    mockReadEmployeeSlots.mockResolvedValue([]);

    let authRef!: ReturnType<typeof useAuth>;
    function Probe(): JSX.Element {
      authRef = useAuth();
      return <span data-testid="auth-email">{authRef.email ?? ''}</span>;
    }

    render(
      <MemoryRouter initialEntries={['/entry?date=2026-12-20']}>
        <AuthProvider>
          <SheetProvider>
            <Probe />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    const startInput = (await screen.findByLabelText('Work start time')) as HTMLInputElement;
    fireEvent.focus(startInput);
    fireEvent.change(startInput, { target: { value: '0900' } });
    fireEvent.blur(startInput);
    await waitFor(() => {
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('09:00');
    });

    const prefsCallsBeforeReauth = mockReadAppPrefs.mock.calls.length;
    const employeesCallsBeforeReauth = mockGetEmployees.mock.calls.length;
    const slotsCallsBeforeReauth = mockReadEmployeeSlots.mock.calls.length;

    // 1. Same-account in-place reauth preserves Alice's unsaved 09:00 draft with zero extra reads.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('alice@example.com', 'alice-token-2', gis);
    await waitFor(() => {
      expect(authRef.status).toBe('signed-in');
    });
    expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('09:00');
    expect(mockReadAppPrefs.mock.calls.length).toBe(prefsCallsBeforeReauth);
    expect(mockGetEmployees.mock.calls.length).toBe(employeesCallsBeforeReauth);
    expect(mockReadEmployeeSlots.mock.calls.length).toBe(slotsCallsBeforeReauth);

    // 2. Different-account reauth with the SAME shared sheetId clears EntryPage UI & refs.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('bob@example.com', 'bob-token', gis);

    await waitFor(() => {
      expect(screen.getByTestId('auth-email').textContent).toBe('bob@example.com');
    });
    await waitFor(() => {
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('');
    });
  });

  it('clears EntryPage state on different-sheet account switch and never reads Alice tab with Bob sheet or token', async () => {
    const gis = setupMockGis();
    seedStoredSession('alice@example.com', 'alice-token-1');

    mockReadAppPrefs.mockImplementation(async (token: string) =>
      token === 'bob-token'
        ? { fileId: 'prefs-bob', prefs: { sheetId: 'sheet-bob' } }
        : { fileId: 'prefs-alice', prefs: { sheetId: 'sheet-alice' } },
    );
    mockGetEmployees.mockImplementation(async (sheetId: string) =>
      sheetId === 'sheet-bob' ? BOB_EMP : ALICE_EMP,
    );
    mockReadEmployeeSlots.mockResolvedValue([]);

    let authRef!: ReturnType<typeof useAuth>;
    function Probe(): JSX.Element {
      authRef = useAuth();
      return <span data-testid="auth-email">{authRef.email ?? ''}</span>;
    }

    render(
      <MemoryRouter initialEntries={['/entry?date=2026-12-20']}>
        <AuthProvider>
          <SheetProvider>
            <Probe />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    const startInput = (await screen.findByLabelText('Work start time')) as HTMLInputElement;
    fireEvent.focus(startInput);
    fireEvent.change(startInput, { target: { value: '0900' } });
    fireEvent.blur(startInput);
    await waitFor(() => {
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('09:00');
    });

    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('bob@example.com', 'bob-token', gis);

    await waitFor(() => {
      expect(screen.getByTestId('auth-email').textContent).toBe('bob@example.com');
    });
    await waitFor(() => {
      expect(
        mockReadEmployeeSlots.mock.calls.some(
          ([sid, tab, tok]) => sid === 'sheet-bob' && tab === 'BobEmp' && tok === 'bob-token',
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('');
    });

    // Must never issue cross-account reads for AliceEmp or sheet-alice under Bob.
    for (const [sid, tab, tok] of mockReadEmployeeSlots.mock.calls) {
      expect(!(sid === 'sheet-bob' && tab === 'AliceEmp')).toBe(true);
      expect(!(sid === 'sheet-alice' && tok === 'bob-token')).toBe(true);
    }
    for (const [sid, tok] of mockGetEmployees.mock.calls) {
      expect(!(sid === 'sheet-alice' && tok === 'bob-token')).toBe(true);
    }
  });

  it('ignores late EntryPage read and SheetContext responses from Alice arriving after Bob signs in', async () => {
    const gis = setupMockGis();
    seedStoredSession('alice@example.com', 'alice-token-1');

    const aliceLateSlots = deferred<Slot[]>();
    const aliceLateRefreshEmployees = deferred<Employee[]>();

    mockReadAppPrefs.mockImplementation(async (token: string) =>
      token === 'bob-token'
        ? { fileId: 'prefs-bob', prefs: { sheetId: 'sheet-bob' } }
        : { fileId: 'prefs-alice', prefs: { sheetId: 'sheet-alice' } },
    );
    let aliceEmployeesCalls = 0;
    mockGetEmployees.mockImplementation(async (sheetId: string) => {
      if (sheetId === 'sheet-bob') return BOB_EMP;
      aliceEmployeesCalls += 1;
      if (aliceEmployeesCalls === 1) return ALICE_EMP;
      return aliceLateRefreshEmployees.promise;
    });
    mockReadEmployeeSlots.mockImplementation(async (sheetId: string) => {
      if (sheetId === 'sheet-alice') return aliceLateSlots.promise;
      return [sheetSlot(2, '10:00', '18:00', '2026-12-20')];
    });

    let authRef!: ReturnType<typeof useAuth>;
    let sheetRef!: ReturnType<typeof useSheet>;
    function Probe(): JSX.Element {
      authRef = useAuth();
      sheetRef = useSheet();
      return (
        <div>
          <span data-testid="sheet-employees">
            {sheetRef.employees.map((e) => e.displayName).join(',')}
          </span>
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={['/entry?date=2026-12-20']}>
        <AuthProvider>
          <SheetProvider>
            <Probe />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    // Wait for Alice's initial SheetContext ready and EntryPage readEmployeeSlots to be in-flight.
    await waitFor(() => {
      expect(mockReadEmployeeSlots).toHaveBeenCalledWith(
        'sheet-alice',
        'AliceEmp',
        'alice-token-1',
        expect.objectContaining({ bypassCache: true }),
      );
    });

    // Also start an in-flight SheetContext refreshEmployees under Alice.
    let aliceRefreshPromise!: Promise<void>;
    act(() => {
      aliceRefreshPromise = sheetRef.refreshEmployees();
    });
    void aliceRefreshPromise.catch(() => undefined);

    // Switch to Bob while Alice's readEmployeeSlots and refreshEmployees are still pending.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('bob@example.com', 'bob-token', gis);

    await waitFor(() => {
      expect(screen.getByTestId('sheet-employees').textContent).toBe('Bob Emp');
    });
    await waitFor(() => {
      expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('10:00');
    });

    // Now resolve Alice's late responses — they must be ignored and must not pollute Bob's state.
    await act(async () => {
      aliceLateSlots.resolve([sheetSlot(2, '07:30', '15:30', '2026-12-20')]);
      aliceLateRefreshEmployees.resolve([
        { tabName: 'AliceStale', displayName: 'Alice Stale', active: true, color: '#000', sortOrder: 1 },
      ]);
      await Promise.resolve();
    });

    expect(screen.getByTestId('sheet-employees').textContent).toBe('Bob Emp');
    expect((screen.getByLabelText('Work start time') as HTMLInputElement).value).toBe('10:00');
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('prevents queued and 401-retrying writes initiated under Alice from acquiring Bob token or writing after Bob signs in', async () => {
    const gis = setupMockGis();
    seedStoredSession('alice@example.com', 'alice-token-1');

    const aliceWrite401Gate = deferred<number | null>();

    mockReadAppPrefs.mockImplementation(async (token: string) =>
      token === 'bob-token'
        ? { fileId: 'prefs-bob', prefs: { sheetId: 'sheet-bob' } }
        : { fileId: 'prefs-alice', prefs: { sheetId: 'sheet-alice' } },
    );
    mockGetEmployees.mockImplementation(async (sheetId: string) =>
      sheetId === 'sheet-bob' ? BOB_EMP : ALICE_EMP,
    );
    mockReadEmployeeSlots.mockResolvedValue([]);
    mockAppendRows.mockImplementation(async () => aliceWrite401Gate.promise);

    let authRef!: ReturnType<typeof useAuth>;
    function Probe(): JSX.Element {
      authRef = useAuth();
      return <span data-testid="auth-email">{authRef.email ?? ''}</span>;
    }

    render(
      <MemoryRouter initialEntries={['/entry?date=2026-12-20']}>
        <AuthProvider>
          <SheetProvider>
            <Probe />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    const startInput = (await screen.findByLabelText('Work start time')) as HTMLInputElement;
    const endInput = screen.getByLabelText('Work end time') as HTMLInputElement;

    // Trigger first write under Alice (blocks on aliceWrite401Gate).
    fireEvent.focus(startInput);
    fireEvent.change(startInput, { target: { value: '0900' } });
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: '1700' } });
    fireEvent.blur(endInput);

    await waitFor(() => {
      expect(mockAppendRows).toHaveBeenCalledTimes(1);
    });
    expect(mockAppendRows).toHaveBeenCalledWith(
      'sheet-alice',
      'AliceEmp',
      expect.anything(),
      'alice-token-1',
      expect.anything(),
    );

    // Queue a second edit behind the blocked first write on Alice's tabWriteQueue.
    fireEvent.focus(endInput);
    fireEvent.change(endInput, { target: { value: '1800' } });
    fireEvent.blur(endInput);

    // Expire Alice's session and start interactive sign-in.
    await triggerReauthRequired(() => authRef, gis);
    mockFetchUserInfo.mockResolvedValueOnce({ email: 'bob@example.com' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }));
    await waitFor(() => {
      expect(authRef.status).toBe('signing-in');
    });

    // While Bob's consent popup is open, a silent getToken() must NOT coalesce onto Bob's consent.
    let silentDuringConsent!: Promise<string>;
    act(() => {
      silentDuringConsent = authRef.getToken();
    });
    await expect(silentDuringConsent).rejects.toThrow(/Interactive sign-in is in progress/i);

    // Complete sign-in as Bob.
    act(() => {
      gis.clients[gis.clients.length - 1]?.callback({
        access_token: 'bob-token',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: '',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('auth-email').textContent).toBe('bob@example.com');
    });
    await waitFor(() => {
      expect(
        mockReadEmployeeSlots.mock.calls.some(
          ([sid, tab, tok]) => sid === 'sheet-bob' && tab === 'BobEmp' && tok === 'bob-token',
        ),
      ).toBe(true);
    });

    const tokenRequestsBefore401 = gis.requestAccessTokenCalls.length;

    // Now Alice's first write rejects with 401 — neither its 401 retry nor the queued second write
    // may call getToken({ forceRefresh: true }), acquire Bob's token, or call appendRows/updateRow.
    await act(async () => {
      aliceWrite401Gate.reject(new SheetsApiError(401, 'Unauthorized'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockAppendRows).toHaveBeenCalledTimes(1);
    expect(mockUpdateRow).not.toHaveBeenCalled();
    expect(gis.requestAccessTokenCalls.length).toBe(tokenRequestsBefore401);
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('resets SettingsPage sheetIdDraft and modal state on account switch while preserving them on same-account reauth', async () => {
    const gis = setupMockGis();
    seedStoredSession('alice@example.com', 'alice-token-1');

    mockReadAppPrefs.mockImplementation(async (token: string) =>
      token === 'bob-token'
        ? { fileId: 'prefs-bob', prefs: { sheetId: 'sheet-bob' } }
        : { fileId: 'prefs-alice', prefs: { sheetId: 'sheet-alice' } },
    );
    mockGetEmployees.mockImplementation(async (sheetId: string) =>
      sheetId === 'sheet-bob' ? BOB_EMP : ALICE_EMP,
    );

    let authRef!: ReturnType<typeof useAuth>;
    function Probe(): JSX.Element {
      authRef = useAuth();
      return <span data-testid="auth-email">{authRef.email ?? ''}</span>;
    }

    render(
      <MemoryRouter initialEntries={['/settings']}>
        <AuthProvider>
          <SheetProvider>
            <Probe />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    const sheetInput = (await screen.findByLabelText(/Switch to a different sheet/i)) as HTMLInputElement;
    await waitFor(() => {
      expect(sheetInput.value).toBe('sheet-alice');
    });

    // Edit sheetIdDraft and open the Add Employee modal under Alice.
    fireEvent.change(sheetInput, { target: { value: 'alice-unsaved-sheet-draft' } });
    fireEvent.click(screen.getByRole('button', { name: /\+ Add Employee/i }));
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Same-account reauth preserves sheetIdDraft and the open modal.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('alice@example.com', 'alice-token-2', gis);
    await waitFor(() => {
      expect(authRef.status).toBe('signed-in');
    });
    expect(
      (screen.getByLabelText(/Switch to a different sheet/i) as HTMLInputElement).value,
    ).toBe('alice-unsaved-sheet-draft');
    expect(screen.getByRole('dialog')).toBeTruthy();

    // Account switch to Bob closes the modal and resets sheetIdDraft to Bob's sheetId.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('bob@example.com', 'bob-token', gis);

    await waitFor(() => {
      expect(screen.getByTestId('auth-email').textContent).toBe('bob@example.com');
    });
    await waitFor(() => {
      expect(
        (screen.getByLabelText(/Switch to a different sheet/i) as HTMLInputElement).value,
      ).toBe('sheet-bob');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('resets DashboardPage scope, range, and anchor on account switch while preserving them on same-account reauth', async () => {
    const gis = setupMockGis();
    seedStoredSession('alice@example.com', 'alice-token-1');

    mockReadAppPrefs.mockImplementation(async (token: string) =>
      token === 'bob-token'
        ? { fileId: 'prefs-bob', prefs: { sheetId: 'sheet-bob' } }
        : { fileId: 'prefs-alice', prefs: { sheetId: 'sheet-alice' } },
    );
    mockGetEmployees.mockImplementation(async (sheetId: string) =>
      sheetId === 'sheet-bob' ? BOB_EMP : ALICE_EMP,
    );
    mockReadEmployeeSlotsBatch.mockResolvedValue(new Map());

    let authRef!: ReturnType<typeof useAuth>;
    function Probe(): JSX.Element {
      authRef = useAuth();
      return <span data-testid="auth-email">{authRef.email ?? ''}</span>;
    }

    render(
      <MemoryRouter initialEntries={['/']}>
        <AuthProvider>
          <SheetProvider>
            <Probe />
            <App />
          </SheetProvider>
        </AuthProvider>
      </MemoryRouter>,
    );

    const scopeSelect = (await screen.findByLabelText('Scope')) as HTMLSelectElement;
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Alice Emp' })).toBeTruthy();
    });

    // Customize DashboardPage scope, range, and anchor under Alice.
    fireEvent.change(scopeSelect, { target: { value: 'AliceEmp' } });
    fireEvent.click(screen.getByRole('button', { name: 'Month' }));
    const initialMonthButton = screen.getByRole('button', { name: 'Previous month' });
    fireEvent.click(initialMonthButton);

    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('AliceEmp');
    expect(screen.getByRole('button', { name: 'Month' }).getAttribute('aria-pressed')).toBe('true');

    // Same-account reauth preserves DashboardPage scope and range.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('alice@example.com', 'alice-token-2', gis);
    await waitFor(() => {
      expect(authRef.status).toBe('signed-in');
    });
    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('AliceEmp');
    expect(screen.getByRole('button', { name: 'Month' }).getAttribute('aria-pressed')).toBe('true');

    // Switching to Bob resets DashboardPage to default scope='__all__' and range='week'.
    await triggerReauthRequired(() => authRef, gis);
    await completeReauthAs('bob@example.com', 'bob-token', gis);

    await waitFor(() => {
      expect(screen.getByTestId('auth-email').textContent).toBe('bob@example.com');
    });
    await waitFor(() => {
      expect(screen.getByRole('option', { name: 'Bob Emp' })).toBeTruthy();
    });
    expect((screen.getByLabelText('Scope') as HTMLSelectElement).value).toBe('__all__');
    expect(screen.getByRole('button', { name: 'Week' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Month' }).getAttribute('aria-pressed')).toBe('false');
  });
});
