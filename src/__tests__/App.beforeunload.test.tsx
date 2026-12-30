import { MemoryRouter } from 'react-router';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getEntryDraftSession,
  hasPendingEntryWrites,
  resetEntryDraftStore,
} from '@/lib/entryDraftStore';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ status: 'signed-in' }),
}));

vi.mock('@/components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/pages/DashboardPage', () => ({
  DashboardPage: () => <div>Dashboard</div>,
}));

import { App } from '@/App';

function dispatchBeforeUnload(): Event {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event;
}

describe('App beforeunload guard', () => {
  beforeEach(() => {
    resetEntryDraftStore();
  });

  afterEach(() => {
    resetEntryDraftStore();
    cleanup();
  });

  it('calls preventDefault on beforeunload when a write is queued or failed, and allows unload once clear', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );

    const session = getEntryDraftSession();

    // Clean state: no queued or failed writes -> unload is not blocked
    expect(hasPendingEntryWrites()).toBe(false);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    // Queued / in-flight write -> unload is blocked even from "/" route
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const queuedTask = session.queue.enqueue('sheet-123::alice', () => gate);
    expect(hasPendingEntryWrites()).toBe(true);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    // Finish queued write -> unload is allowed again
    release();
    await queuedTask;
    expect(hasPendingEntryWrites()).toBe(false);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    // Failed write -> unload is blocked
    session.failed.set('sheet-123::alice::slot-1', {
      op: 'save',
      message: 'network error',
    });
    expect(hasPendingEntryWrites()).toBe(true);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    // Failure cleared after Retry succeeds -> unload is allowed again
    session.failed.delete('sheet-123::alice::slot-1');
    expect(hasPendingEntryWrites()).toBe(false);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);
  });

  it('immediately clears beforeunload blocking when resetEntryDraftStore quarantines an unresolved write', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );

    const session = getEntryDraftSession();
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const queuedTask = session.queue.enqueue('sheet-123::alice', () => gate);
    expect(hasPendingEntryWrites()).toBe(true);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true);

    // Sign-out / session reset rotates to a fresh queue even while old promise is unresolved
    resetEntryDraftStore();
    expect(hasPendingEntryWrites()).toBe(false);
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false);

    release();
    await queuedTask;
    expect(hasPendingEntryWrites()).toBe(false);
  });
});
