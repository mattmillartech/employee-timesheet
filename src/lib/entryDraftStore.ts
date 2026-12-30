import { TabWriteQueue } from '@/lib/tabWriteQueue';
import type { Slot } from '@/types';

export type FailedOp = 'save' | 'delete';
export type FailedEntry = { op: FailedOp; message: string };

export type EntryDraftIdentity = {
  userEmail?: string | null;
  sheetId?: string | null;
};

export type EntryDraftSession = {
  /** Monotonic generation incremented on every reset or user/sheet identity change. */
  readonly generation: number;
  /** Normalized signed-in email bound to this session, or null when unbound. */
  readonly userEmail: string | null;
  /** Active spreadsheet ID bound to this session, or null when unbound. */
  readonly sheetId: string | null;
  /** Per-(sheetId, tabName) write queue owned exclusively by this session. */
  readonly queue: TabWriteQueue;
  // The local rows of every employee opened here. This is the source of truth:
  // queued writes read it when their turn comes, also after a switch to another
  // employee or route. `slots` in EntryPage state is the copy that is on screen.
  readonly lists: Map<string, Slot[]>;
  // The collections below are all keyed by entryKey (`${list}::${slotId}`).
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
 * session generation or user/sheet identity is no longer active.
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

function normalizeSheetId(sheetId: string | null | undefined): string | null {
  if (!sheetId) return null;
  const trimmed = sheetId.trim();
  return trimmed || null;
}

let currentGeneration = 1;

function createEntryDraftSession(
  generation: number,
  userEmail: string | null,
  sheetId: string | null,
): EntryDraftSession {
  return {
    generation,
    userEmail,
    sheetId,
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

let activeSession: EntryDraftSession = createEntryDraftSession(currentGeneration, null, null);

/** Returns the currently active session-bound entry draft store and queue. */
export function getEntryDraftSession(): EntryDraftSession {
  return activeSession;
}

/**
 * Ensures the active session matches the provided user/sheet identity.
 * If the identity differs, rotates to a fresh generation and TabWriteQueue,
 * quarantining any unresolved work from the previous session.
 */
export function bindEntryDraftSession(identity: EntryDraftIdentity): EntryDraftSession {
  const nextEmail =
    identity.userEmail !== undefined
      ? normalizeEmail(identity.userEmail)
      : activeSession.userEmail;
  const nextSheetId =
    identity.sheetId !== undefined
      ? normalizeSheetId(identity.sheetId)
      : activeSession.sheetId;

  if (activeSession.userEmail === nextEmail && activeSession.sheetId === nextSheetId) {
    return activeSession;
  }

  currentGeneration += 1;
  activeSession = createEntryDraftSession(currentGeneration, nextEmail, nextSheetId);
  return activeSession;
}

/**
 * True only while `session` is still the active generation and (when provided)
 * still matches the expected user email and sheet ID.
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
  if (expected?.sheetId !== undefined) {
    if (session.sheetId !== normalizeSheetId(expected.sheetId)) return false;
  }
  return true;
}

/** True when the active session has any queued/in-flight write or failed save/delete. */
export function hasPendingEntryWrites(): boolean {
  return activeSession.queue.size() > 0 || activeSession.failed.size > 0;
}

/**
 * Rotate to a fresh session generation with an empty draft store and a fresh
 * TabWriteQueue (used on sign-out, session clear, account change, and tests).
 * Any unresolved async work from the previous session is quarantined.
 */
export function resetEntryDraftStore(identity?: EntryDraftIdentity): EntryDraftSession {
  currentGeneration += 1;
  activeSession = createEntryDraftSession(
    currentGeneration,
    normalizeEmail(identity?.userEmail),
    normalizeSheetId(identity?.sheetId),
  );
  return activeSession;
}
