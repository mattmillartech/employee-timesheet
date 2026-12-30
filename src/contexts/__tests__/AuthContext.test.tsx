import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuthProvider, useAuth } from '@/contexts/AuthContext';
import { LOCALSTORAGE_AUTH_SESSION_KEY } from '@/lib/constants';
import {
  getEntryDraftSession,
  hasPendingEntryWrites,
  isEntryDraftSessionActive,
  resetEntryDraftStore,
} from '@/lib/entryDraftStore';
import type { Slot } from '@/types';

function AuthConsumer() {
  const { status, email, signOut } = useAuth();
  return (
    <div>
      <span data-testid="auth-status">{status}</span>
      <span data-testid="auth-email">{email ?? ''}</span>
      <button type="button" onClick={signOut}>
        Sign out
      </button>
    </div>
  );
}

describe('AuthContext entryDraftStore cleanup', () => {
  beforeEach(() => {
    localStorage.clear();
    resetEntryDraftStore();
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    resetEntryDraftStore();
  });

  it('rotates session generation, quarantines unresolved queue work, and clears active store on signOut', async () => {
    localStorage.setItem(
      LOCALSTORAGE_AUTH_SESSION_KEY,
      JSON.stringify({
        email: 'alice@example.com',
        token: 'synthetic-token',
        expiresAt: Date.now() + 3_600_000,
      }),
    );

    render(
      <AuthProvider>
        <AuthConsumer />
      </AuthProvider>,
    );

    expect(screen.getByTestId('auth-status').textContent).toBe('signed-in');
    expect(screen.getByTestId('auth-email').textContent).toBe('alice@example.com');

    const oldSession = getEntryDraftSession();
    expect(oldSession.userEmail).toBe('alice@example.com');

    const syntheticSlot: Slot = {
      slotId: '2026-01-05|work|09:00|2',
      date: '2026-01-05',
      day: 'Mon',
      slotType: 'work',
      start: '09:00',
      end: '17:00',
      hours: 8,
      notes: 'Synthetic shift',
      rowIndex: 2,
    };
    const listKey = 'sheet-synthetic-1::alice';
    const key = `${listKey}::${syntheticSlot.slotId}`;

    let releaseInFlight!: () => void;
    const inFlight = new Promise<void>((res) => {
      releaseInFlight = res;
    });
    const oldTask = oldSession.queue.enqueue(listKey, () => inFlight);

    oldSession.lists.set(listKey, [syntheticSlot]);
    oldSession.queued.add(key);
    oldSession.base.set(key, syntheticSlot);
    oldSession.tried.set(key, syntheticSlot);
    oldSession.sent.set(key, syntheticSlot);
    oldSession.failed.set(key, { op: 'save', message: 'Network error' });
    oldSession.deleted.add(`${listKey}::deleted-slot`);

    expect(hasPendingEntryWrites()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(screen.getByTestId('auth-status').textContent).toBe('signed-out');
    expect(screen.getByTestId('auth-email').textContent).toBe('');

    const nextSession = getEntryDraftSession();
    expect(nextSession).not.toBe(oldSession);
    expect(nextSession.generation).toBeGreaterThan(oldSession.generation);
    expect(nextSession.userEmail).toBeNull();
    expect(isEntryDraftSessionActive(oldSession)).toBe(false);
    expect(isEntryDraftSessionActive(nextSession)).toBe(true);
    expect(nextSession.lists.size).toBe(0);
    expect(nextSession.queued.size).toBe(0);
    expect(nextSession.base.size).toBe(0);
    expect(nextSession.tried.size).toBe(0);
    expect(nextSession.sent.size).toBe(0);
    expect(nextSession.failed.size).toBe(0);
    expect(nextSession.deleted.size).toBe(0);
    expect(nextSession.queue.size()).toBe(0);
    expect(hasPendingEntryWrites()).toBe(false);

    releaseInFlight();
    await oldTask;
    expect(hasPendingEntryWrites()).toBe(false);
  });
});
