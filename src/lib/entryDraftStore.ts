import { TabWriteQueue } from '@/lib/tabWriteQueue';
import type { Slot } from '@/types';

export type FailedOp = 'save' | 'delete';
export type FailedEntry = { op: FailedOp; message: string };

export type EntryDraftIdentity = {
  userEmail?: string | null;
};

export type EntryDraftSession = {
  /** Monotonic generation incremented on every auth reset or account change. */
  readonly generation: number;
  /** Normalized signed-in email bound to this session, or null when unbound. */
  readonly userEmail: string | null;
  /** Per-(sheetId, tabName) write queue owned exclusively by this account session. */
  readonly queue: TabWriteQueue;
  // The local rows of every employee/sheet opened in this account session,
  // keyed by tabQueueKey(sheetId, tabName). This is the source of truth:
  // queued writes read it when their turn comes, also after switching
  // employees, routes, or sheets within the same signed-in account.
  // `slots` in EntryPage state is the copy that is on screen.
  readonly lists: Map<string, Slot[]>;
  // The collections below are all keyed by entryKey (`${sheetId}::${tabName}::${slotId}`).
  // Entries with a write in the queue that has not started yet. A later edit
  // needs no second write: the first one sends the newest values.
  readonly queued: Set<string>;
  // What the sheet held for an entry when this page last looked.
  readonly base: Map<string, Slot>;
  // An update without a clear answer: the row may hold this or what it held before.
  readonly tried: Map<string, Slot>;
  // New entries that were sent without a clear answer. They are looked up in the
  // sheet before they are sent again, so an entry is never added twice.
  readonly sent: Map<string, Slot>;
  // Entries whose last save or delete failed, with operation type and reason.
  readonly failed: Map<string, FailedEntry>;
  readonly deleted: Set<string>;
};

/**
 * Thrown internally when an async EntryPage operation discovers its captured
 * session generation or account identity is no longer active.
 */
export class StaleEntrySessionError extends Error {
  constructor() {
    super('Entry draft session is no longer active');
    this.name = 'StaleEntrySessionError';
  }
}

function normalizeEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim().toLowerCase();
  return trimmed || null;
}

let currentGeneration = 1;

function createEntryDraftSession(
  generation: number,
  userEmail: string | null,
): EntryDraftSession {
  return {
    generation,
    userEmail,
    queue: new TabWriteQueue(),
    lists: new Map<string, Slot[]>(),
    queued: new Set<string>(),
    base: new Map<string, Slot>(),
    tried: new Map<string, Slot>(),
    sent: new Map<string, Slot>(),
    failed: new Map<string, FailedEntry>(),
    deleted: new Set<string>(),
  };
}

let activeSession: EntryDraftSession = createEntryDraftSession(currentGeneration, null);

/** Returns the currently active account-bound entry draft store and queue. */
export function getEntryDraftSession(): EntryDraftSession {
  return activeSession;
}

/**
 * Ensures the active session matches the authoritative signed-in account.
 * Called only by AuthContext; if the account differs, rotates to a fresh
 * generation and TabWriteQueue, isolating any unresolved work from the prior
 * account. Same-account sheet switches keep the same session and per-sheet maps.
 */
export function bindEntryDraftSession(identity: EntryDraftIdentity): EntryDraftSession {
  const nextEmail =
    identity.userEmail !== undefined
      ? normalizeEmail(identity.userEmail)
      : activeSession.userEmail;

  if (activeSession.userEmail === nextEmail) {
    return activeSession;
  }

  currentGeneration += 1;
  activeSession = createEntryDraftSession(currentGeneration, nextEmail);
  return activeSession;
}

/**
 * True only while `session` is still the active generation and (when provided)
 * still matches the expected signed-in user email.
 */
export function isEntryDraftSessionActive(
  session: EntryDraftSession,
  expected?: EntryDraftIdentity,
): boolean {
  if (session !== activeSession || session.generation !== activeSession.generation) {
    return false;
  }
  if (expected?.userEmail !== undefined) {
    if (session.userEmail !== normalizeEmail(expected.userEmail)) return false;
  }
  return true;
}

/** True when the active account session has any queued/in-flight write or failed save/delete on any sheet. */
export function hasPendingEntryWrites(): boolean {
  return activeSession.queue.size() > 0 || activeSession.failed.size > 0;
}

/**
 * Rotate to a fresh session generation with an empty draft store and a fresh
 * TabWriteQueue (used on sign-out, session clear, account change, and tests).
 * Any unresolved async work from the previous account is isolated from the new session.
 */
export function resetEntryDraftStore(identity?: EntryDraftIdentity): EntryDraftSession {
  currentGeneration += 1;
  activeSession = createEntryDraftSession(
    currentGeneration,
    normalizeEmail(identity?.userEmail),
  );
  return activeSession;
}
