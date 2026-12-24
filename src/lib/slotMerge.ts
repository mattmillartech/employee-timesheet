import { calculateHours, isValidHHMM } from '@/lib/timeUtils';
import type { Slot } from '@/types';

/** What identifies an entry in the sheet: the same key the API uses. */
export function slotKey(slot: Pick<Slot, 'date' | 'slotType' | 'start'>): string {
  return `${slot.date}|${slot.slotType}|${slot.start}`;
}

/**
 * Join a local edit with what the sheet holds now. `base` is what the sheet held
 * when this page last looked: a field the user didn't change since then takes the
 * sheet's value, so someone else's change to the same entry is kept.
 */
export function joinEdit(local: Slot, base: Slot | undefined, row: Slot): Slot {
  const pick = <K extends 'date' | 'slotType' | 'start' | 'end' | 'notes'>(field: K): Slot[K] =>
    base && local[field] === base[field] ? row[field] : local[field];
  const joined = {
    ...local,
    rowIndex: row.rowIndex,
    date: pick('date'),
    slotType: pick('slotType'),
    start: pick('start'),
    end: pick('end'),
    notes: pick('notes'),
  };
  const fields = ['rowIndex', 'date', 'slotType', 'start', 'end', 'notes'] as const;
  if (fields.every((f) => joined[f] === local[f])) return local;
  const complete = isValidHHMM(joined.start) && isValidHHMM(joined.end);
  return complete
    ? { ...joined, hours: calculateHours(joined.start, joined.end, joined.slotType) }
    : joined;
}

export type MergeOptions = {
  /** The entry as the sheet held it when this page last looked, by slotId. */
  base: (slotId: string) => Slot | undefined;
  /** Another key the sheet may hold for an entry: that of a write without a clear answer. */
  tried?: (slotId: string) => string | undefined;
  /** True when the local entry has an edit that is not in the sheet yet. */
  keepLocal: (slotId: string) => boolean;
  /** An entry that was sent to the sheet as a new row, without word of the row it got. */
  sent?: Slot;
};

export type MergeResult = {
  slots: Slot[];
  /** slotId to what its row holds in the sheet now. */
  rows: Map<string, Slot>;
};

/**
 * Lay a fresh read of the sheet over the local list.
 *
 * A local entry is found again by its key, not by its row number, because rows
 * move when someone else adds or deletes one. Entries keep their local slotId so
 * inputs stay mounted, entries with an unsaved edit keep that edit, and drafts
 * that were never sent stay. Entries that are gone from the sheet go; another
 * entry on their old row gets a slotId of its own.
 */
export function mergeSlots(
  prev: readonly Slot[],
  fresh: readonly Slot[],
  { base, tried, keepLocal, sent }: MergeOptions,
): MergeResult {
  const localOf = new Map<Slot, Slot>();
  const open = new Set(fresh);
  const claim = (local: Slot, row: Slot): void => {
    open.delete(row);
    localOf.set(row, local);
  };
  const isRowOf = (local: Slot, row: Slot): boolean =>
    slotKey(row) === slotKey(base(local.slotId) ?? local) || slotKey(row) === tried?.(local.slotId);

  const saved = prev.filter((s) => s.rowIndex !== undefined);
  const moved: Slot[] = [];
  const freshByRow = new Map(fresh.map((s) => [s.rowIndex, s]));
  for (const local of saved) {
    const row = freshByRow.get(local.rowIndex);
    if (row && isRowOf(local, row)) claim(local, row);
    else moved.push(local);
  }
  for (const local of moved) {
    const distance = (row: Slot): number => Math.abs(row.rowIndex! - local.rowIndex!);
    const row = [...open]
      .filter((r) => isRowOf(local, r))
      .sort((a, b) => distance(a) - distance(b))[0];
    if (row) claim(local, row);
  }
  if (sent) {
    const local = prev.find((s) => s.slotId === sent.slotId && s.rowIndex === undefined);
    const row = [...open].reverse().find((r) => slotKey(r) === slotKey(sent) && r.end === sent.end);
    if (row && local) claim(local, row);
  }

  const claimed = new Set([...localOf.values()].map((s) => s.slotId));
  const drafts = prev.filter((s) => s.rowIndex === undefined && !claimed.has(s.slotId));
  const usedIds = new Set(prev.map((s) => s.slotId));
  const rows = new Map<string, Slot>();
  const slots = fresh.map((row): Slot => {
    const local = localOf.get(row);
    let slotId = local?.slotId ?? row.slotId;
    if (!local) {
      while (usedIds.has(slotId)) slotId += '+';
      usedIds.add(slotId);
    }
    rows.set(slotId, row);
    if (!local || !keepLocal(slotId)) return { ...row, slotId };
    return joinEdit(local, base(slotId) ?? (sent?.slotId === slotId ? sent : undefined), row);
  });
  return { slots: [...slots, ...drafts], rows };
}
