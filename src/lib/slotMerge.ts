import { calculateHours, isValidHHMM } from '@/lib/timeUtils';
import type { Slot } from '@/types';

/** What identifies an entry in the sheet: the same key the API uses. */
export function slotKey(slot: Pick<Slot, 'date' | 'slotType' | 'start'>): string {
  return `${slot.date}|${slot.slotType}|${slot.start}`;
}

const FIELDS = ['date', 'slotType', 'start', 'end', 'notes'] as const;

export function sameEntry(a: Slot, b: Slot): boolean {
  return FIELDS.every((f) => a[f] === b[f]);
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
  if (joined.rowIndex === local.rowIndex && sameEntry(joined, local)) return local;
  const complete = isValidHHMM(joined.start) && isValidHHMM(joined.end);
  return complete
    ? { ...joined, hours: calculateHours(joined.start, joined.end, joined.slotType) }
    : joined;
}

export type MergeOptions = {
  /** The entry as the sheet held it when this page last looked, by slotId. */
  base: (slotId: string) => Slot | undefined;
  /** An update without a clear answer: the sheet may hold this in place of `base`. */
  tried?: (slotId: string) => Slot | undefined;
  /** True when the local entry has an edit that is not in the sheet yet. */
  keepLocal: (slotId: string) => boolean;
  /** Entries that were sent to the sheet as new rows, without word of the row they got. */
  sent?: readonly Slot[];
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
  { base, tried, keepLocal, sent = [] }: MergeOptions,
): MergeResult {
  const localOf = new Map<Slot, Slot>();
  const open = new Set(fresh);
  const claim = (local: Slot, row: Slot): void => {
    open.delete(row);
    localOf.set(row, local);
  };
  const isRowOf = (local: Slot, row: Slot): boolean => {
    const attempt = tried?.(local.slotId);
    return (
      slotKey(row) === slotKey(base(local.slotId) ?? local) ||
      (attempt !== undefined && slotKey(row) === slotKey(attempt))
    );
  };

  const saved = prev.filter((s) => s.rowIndex !== undefined);
  const moved: Slot[] = [];
  const freshByRow = new Map(fresh.map((s) => [s.rowIndex, s]));
  for (const local of saved) {
    const row = freshByRow.get(local.rowIndex);
    if (row && isRowOf(local, row)) claim(local, row);
    else moved.push(local);
  }
  const openByKey = new Map<string, Slot[]>();
  const freshOrder = new Map<Slot, number>();
  let order = 0;
  for (const row of open) {
    freshOrder.set(row, order++);
    const key = slotKey(row);
    const bucket = openByKey.get(key);
    if (bucket) bucket.push(row);
    else openByKey.set(key, [row]);
  }
  for (const local of moved) {
    const primaryKey = slotKey(base(local.slotId) ?? local);
    const attempt = tried?.(local.slotId);
    const attemptKey = attempt !== undefined ? slotKey(attempt) : undefined;
    const buckets = [openByKey.get(primaryKey)];
    if (attemptKey !== undefined && attemptKey !== primaryKey) {
      buckets.push(openByKey.get(attemptKey));
    }
    let best: Slot | undefined;
    let bestDist = Infinity;
    let bestOrder = Infinity;
    for (const bucket of buckets) {
      if (!bucket) continue;
      for (const row of bucket) {
        if (!open.has(row)) continue;
        const dist = Math.abs(row.rowIndex! - local.rowIndex!);
        const rowOrder = freshOrder.get(row)!;
        if (
          best === undefined ||
          dist < bestDist ||
          (dist === bestDist && rowOrder < bestOrder)
        ) {
          best = row;
          bestDist = dist;
          bestOrder = rowOrder;
        }
      }
    }
    if (best) claim(local, best);
  }
  for (const one of sent) {
    const local = prev.find((s) => s.slotId === one.slotId && s.rowIndex === undefined);
    if (!local) continue;
    const bucket = openByKey.get(slotKey(one));
    if (!bucket) continue;
    for (let i = bucket.length - 1; i >= 0; i--) {
      const row = bucket[i];
      if (row && open.has(row) && row.end === one.end) {
        claim(local, row);
        break;
      }
    }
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
    const known = [tried?.(slotId), sent.find((s) => s.slotId === slotId)];
    return joinEdit(local, known.find((s) => s && sameEntry(s, row)) ?? base(slotId), row);
  });
  return { slots: [...slots, ...drafts], rows };
}
