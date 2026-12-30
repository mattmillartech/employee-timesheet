import { TabWriteQueue } from '@/lib/tabWriteQueue';
import type { Slot } from '@/types';

export type FailedOp = 'save' | 'delete';
export type FailedEntry = { op: FailedOp; message: string };

// Shared by every visit to EntryPage, so navigating to another route and back
// preserves in-flight writes, local drafts, and failed edits/deletes.
export const tabWriteQueue = new TabWriteQueue();

export const entryDraftStore = {
  // The local rows of every employee opened here. This is the source of truth:
  // queued writes read it when their turn comes, also after a switch to another
  // employee or route. `slots` in EntryPage state is the copy that is on screen.
  lists: new Map<string, Slot[]>(),
  // The collections below are all keyed by entryKey (`${list}::${slotId}`).
  // Entries with a write in the queue that has not started yet. A later edit
  // needs no second write: the first one sends the newest values.
  queued: new Set<string>(),
  // What the sheet held for an entry when this page last looked.
  base: new Map<string, Slot>(),
  // An update without a clear answer: the row may hold this or what it held before.
  tried: new Map<string, Slot>(),
  // New entries that were sent without a clear answer. They are looked up in the
  // sheet before they are sent again, so an entry is never added twice.
  sent: new Map<string, Slot>(),
  // Entries whose last save or delete failed, with operation type and reason.
  failed: new Map<string, FailedEntry>(),
  deleted: new Set<string>(),
};

/** True when any queued/in-flight write or failed save/delete is still unresolved. */
export function hasPendingEntryWrites(): boolean {
  return tabWriteQueue.size() > 0 || entryDraftStore.failed.size > 0;
}

/** Clear all module-scoped entry draft state (on sign-out / account change and in unit tests). */
export function resetEntryDraftStore(): void {
  entryDraftStore.lists.clear();
  entryDraftStore.queued.clear();
  entryDraftStore.base.clear();
  entryDraftStore.tried.clear();
  entryDraftStore.sent.clear();
  entryDraftStore.failed.clear();
  entryDraftStore.deleted.clear();
}
