import type { Slot } from '@/types';

/** What identifies an entry in the sheet: the same key the API uses. */
export function slotKey(slot: Pick<Slot, 'date' | 'slotType' | 'start'>): string {
  return `${slot.date}|${slot.slotType}|${slot.start}`;
}

export type MergeOptions = {
  /** Keys the sheet may hold for a local entry, by slotId. Falls back to the entry's own key. */
  sheetKeys: (slotId: string) => ReadonlySet<string> | undefined;
  /** True when the local entry has an edit that still has to be written. */
  keepLocal: (slotId: string) => boolean;
  /** An entry that was sent to the sheet as a new row, without word of the row it got. */
  sent?: Slot;
};

export type MergeResult = {
  slots: Slot[];
  /** slotId to the key its row holds in the sheet now. */
  keys: Map<string, string>;
};

function nearest(rows: readonly Slot[], rowIndex: number): Slot | undefined {
  let best: Slot | undefined;
  for (const r of rows) {
    if (!best || Math.abs(r.rowIndex! - rowIndex) < Math.abs(best.rowIndex! - rowIndex)) best = r;
  }
  return best;
}

/**
 * Lay a fresh read of the sheet over the local list.
 *
 * A local entry is found again by its key, not only by its row number, because
 * rows move when someone else adds or deletes one. Entries keep their local
 * slotId so inputs stay mounted, entries with a waiting edit keep that edit,
 * and drafts that were never sent stay. Entries that are gone from the sheet go.
 */
export function mergeSlots(
  prev: readonly Slot[],
  fresh: readonly Slot[],
  { sheetKeys, keepLocal, sent }: MergeOptions,
): MergeResult {
  const localByRow = new Map<number, Slot>();
  const open = new Set(fresh);
  const claim = (local: Slot, row: Slot): void => {
    open.delete(row);
    localByRow.set(row.rowIndex!, local);
  };

  const saved = prev.filter((s) => s.rowIndex !== undefined);
  const keysOf = (s: Slot): ReadonlySet<string> => sheetKeys(s.slotId) ?? new Set([slotKey(s)]);

  // 1. Same row, same key. 2. Same key on another row. 3. Same row, changed key.
  const moved: Slot[] = [];
  const freshByRow = new Map(fresh.map((s) => [s.rowIndex, s]));
  for (const local of saved) {
    const row = freshByRow.get(local.rowIndex);
    if (row && keysOf(local).has(slotKey(row))) claim(local, row);
    else moved.push(local);
  }
  const changed: Slot[] = [];
  for (const local of moved) {
    const keys = keysOf(local);
    const row = nearest([...open].filter((r) => keys.has(slotKey(r))), local.rowIndex!);
    if (row) claim(local, row);
    else changed.push(local);
  }
  if (sent) {
    const row = [...open]
      .reverse()
      .find((r) => slotKey(r) === slotKey(sent) && r.end === sent.end);
    const local = prev.find((s) => s.slotId === sent.slotId && s.rowIndex === undefined);
    if (row && local) claim(local, row);
  }
  for (const local of changed) {
    const row = freshByRow.get(local.rowIndex);
    // With a waiting edit, the entry must not write over a row that is now another entry.
    if (row && open.has(row) && !keepLocal(local.slotId)) claim(local, row);
  }

  const claimed = new Set([...localByRow.values()].map((s) => s.slotId));
  const drafts = prev.filter((s) => s.rowIndex === undefined && !claimed.has(s.slotId));
  const usedIds = new Set([...claimed, ...drafts.map((s) => s.slotId)]);
  const keys = new Map<string, string>();
  const slots = fresh.map((row): Slot => {
    const local = localByRow.get(row.rowIndex!);
    let slotId = local?.slotId ?? row.slotId;
    if (!local) {
      while (usedIds.has(slotId)) slotId += '+';
      usedIds.add(slotId);
    }
    keys.set(slotId, slotKey(row));
    if (local && keepLocal(slotId)) return { ...local, rowIndex: row.rowIndex };
    return { ...row, slotId };
  });
  return { slots: [...slots, ...drafts], keys };
}
