import type { Slot } from '@/types';

/**
 * Per-(sheetId, tabName) async write queue.
 *
 * Ensures all client-side slot mutations (appends, updates, deletes) for a
 * given spreadsheet tab execute strictly in FIFO order, preventing concurrent
 * edits and row-shifting deletes from racing on Google Sheets row indexes.
 *
 * Mutations for different tabs or sheets still run independently in parallel.
 * A rejected task never blocks subsequent queued tasks.
 */
export class TabWriteQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  public enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const entry: { tail?: Promise<void> } = {};
    const next = previous
      .catch(() => undefined)
      .then(() => task())
      .finally(() => {
        if (this.tails.get(key) === entry.tail) {
          this.tails.delete(key);
        }
      });

    entry.tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, entry.tail);

    return next;
  }

  public size(): number {
    return this.tails.size;
  }
}

export function tabQueueKey(sheetId: string, tabName: string): string {
  return `${sheetId}::${tabName}`;
}

/**
 * Re-resolve a queued target slot against the latest reloaded slot list.
 *
 * After a preceding `deleteRow` or `appendRows` reloads fresh rows from Google
 * Sheets, `rowIndex` values shift and `slotId` (`date|slotType|start|rowIndex`)
 * changes for every shifted row. This helper finds the matching live slot so
 * the next queued edit or delete targets the accurate `rowIndex`.
 */
export function resolveLiveSlot(
  liveSlots: readonly Slot[],
  snapshot: Slot,
): Slot | undefined {
  // 1. Exact slotId match (no shift occurred, or unsaved local slot still present).
  const byId = liveSlots.find((s) => s.slotId === snapshot.slotId);
  if (byId) return byId;

  // 2. Match persisted row by full natural fields (date + slotType + start + end + notes).
  const exactNatural = liveSlots.filter(
    (s) =>
      s.rowIndex !== undefined &&
      s.date === snapshot.date &&
      s.slotType === snapshot.slotType &&
      s.start === snapshot.start &&
      s.end === snapshot.end &&
      s.notes === snapshot.notes,
  );
  if (exactNatural.length === 1) return exactNatural[0];
  if (exactNatural.length > 1) {
    return pickClosestRowIndex(exactNatural, snapshot.rowIndex);
  }

  // 3. Fallback: match by (date, slotType, start, end).
  const byTimes = liveSlots.filter(
    (s) =>
      s.rowIndex !== undefined &&
      s.date === snapshot.date &&
      s.slotType === snapshot.slotType &&
      s.start === snapshot.start &&
      s.end === snapshot.end,
  );
  if (byTimes.length === 1) return byTimes[0];
  if (byTimes.length > 1) {
    return pickClosestRowIndex(byTimes, snapshot.rowIndex);
  }

  // 4. Fallback: match by (date, slotType, start) — e.g., when a prior edit changed end/notes.
  const byStart = liveSlots.filter(
    (s) =>
      s.rowIndex !== undefined &&
      s.date === snapshot.date &&
      s.slotType === snapshot.slotType &&
      s.start === snapshot.start,
  );
  if (byStart.length === 1) return byStart[0];
  if (byStart.length > 1) {
    return pickClosestRowIndex(byStart, snapshot.rowIndex);
  }

  return undefined;
}

function pickClosestRowIndex(candidates: readonly Slot[], targetRowIndex: number | undefined): Slot | undefined {
  if (targetRowIndex === undefined) return candidates[0];
  let best = candidates[0];
  let bestDist = best?.rowIndex !== undefined ? Math.abs(best.rowIndex - targetRowIndex) : Infinity;
  for (let i = 1; i < candidates.length; i += 1) {
    const c = candidates[i];
    if (!c || c.rowIndex === undefined) continue;
    const dist = Math.abs(c.rowIndex - targetRowIndex);
    if (dist < bestDist) {
      best = c;
      bestDist = dist;
    }
  }
  return best;
}
