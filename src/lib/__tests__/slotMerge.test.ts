import { describe, expect, it } from 'vitest';
import { mergeSlots } from '@/lib/slotMerge';
import type { Slot } from '@/types';

function makeSlot(overrides: Partial<Slot> & { slotId: string }): Slot {
  return {
    rowIndex: 2,
    date: '2026-04-01',
    day: 'Wed',
    slotType: 'work',
    start: '09:00',
    end: '17:00',
    hours: 8,
    notes: '',
    ...overrides,
  };
}

describe('mergeSlots', () => {
  it('matches shifted rows after a top row is deleted and preserves local slotIds and edits', () => {
    const prev: Slot[] = [
      makeSlot({ slotId: 'local-1', rowIndex: 2, date: '2026-04-01', start: '09:00' }),
      makeSlot({ slotId: 'local-2', rowIndex: 3, date: '2026-04-02', start: '09:00', notes: 'draft note' }),
      makeSlot({ slotId: 'local-3', rowIndex: 4, date: '2026-04-03', start: '09:00' }),
    ];
    const baseById = new Map<string, Slot>([
      ['local-2', makeSlot({ slotId: 'local-2', rowIndex: 3, date: '2026-04-02', start: '09:00', notes: '' })],
    ]);
    const fresh: Slot[] = [
      makeSlot({ slotId: 'fresh-2', rowIndex: 2, date: '2026-04-02', start: '09:00', notes: '' }),
      makeSlot({ slotId: 'fresh-3', rowIndex: 3, date: '2026-04-03', start: '09:00', notes: '' }),
    ];

    const result = mergeSlots(prev, fresh, {
      base: (id) => baseById.get(id),
      keepLocal: (id) => id === 'local-2',
    });

    expect(result.slots.map((s) => ({ slotId: s.slotId, rowIndex: s.rowIndex, notes: s.notes }))).toEqual([
      { slotId: 'local-2', rowIndex: 2, notes: 'draft note' },
      { slotId: 'local-3', rowIndex: 3, notes: '' },
    ]);
    expect(result.rows.get('local-2')?.rowIndex).toBe(2);
    expect(result.rows.get('local-3')?.rowIndex).toBe(3);
  });

  it('breaks equal-distance ties by fresh order within the same key bucket', () => {
    const prev: Slot[] = [
      makeSlot({ slotId: 'local-a', rowIndex: 5, date: '2026-04-01', start: '09:00' }),
      makeSlot({ slotId: 'local-b', rowIndex: 5, date: '2026-04-01', start: '09:00' }),
    ];
    // Both fresh rows are distance 2 from rowIndex 5; fresh-later appears first in fresh order.
    const fresh: Slot[] = [
      makeSlot({ slotId: 'fresh-7', rowIndex: 7, date: '2026-04-01', start: '09:00', notes: 'first-in-fresh' }),
      makeSlot({ slotId: 'fresh-3', rowIndex: 3, date: '2026-04-01', start: '09:00', notes: 'second-in-fresh' }),
    ];

    const result = mergeSlots(prev, fresh, {
      base: () => undefined,
      keepLocal: () => false,
    });

    expect(result.slots.map((s) => ({ slotId: s.slotId, rowIndex: s.rowIndex, notes: s.notes }))).toEqual([
      { slotId: 'local-a', rowIndex: 7, notes: 'first-in-fresh' },
      { slotId: 'local-b', rowIndex: 3, notes: 'second-in-fresh' },
    ]);
  });

  it('breaks equal-distance ties by fresh order across distinct base and tried buckets', () => {
    const baseSlot = makeSlot({ slotId: 'local-1', rowIndex: 5, date: '2026-04-01', start: '09:00' });
    const triedSlot = makeSlot({ slotId: 'local-1', rowIndex: 5, date: '2026-04-01', start: '10:00' });
    const prev: Slot[] = [triedSlot];

    // Tried key appears earlier in fresh than base key at the exact same distance (2) from rowIndex 5.
    const freshTriedFirst: Slot[] = [
      makeSlot({ slotId: 'f-tried', rowIndex: 7, date: '2026-04-01', start: '10:00' }),
      makeSlot({ slotId: 'f-base', rowIndex: 3, date: '2026-04-01', start: '09:00' }),
    ];
    const res1 = mergeSlots(prev, freshTriedFirst, {
      base: () => baseSlot,
      tried: () => triedSlot,
      keepLocal: () => false,
    });
    expect(res1.rows.get('local-1')?.rowIndex).toBe(7);
    expect(res1.rows.get('local-1')?.start).toBe('10:00');

    // Reversing fresh order makes base key win at the same distance (2).
    const freshBaseFirst: Slot[] = [
      makeSlot({ slotId: 'f-base', rowIndex: 3, date: '2026-04-01', start: '09:00' }),
      makeSlot({ slotId: 'f-tried', rowIndex: 7, date: '2026-04-01', start: '10:00' }),
    ];
    const res2 = mergeSlots(prev, freshBaseFirst, {
      base: () => baseSlot,
      tried: () => triedSlot,
      keepLocal: () => false,
    });
    expect(res2.rows.get('local-1')?.rowIndex).toBe(3);
    expect(res2.rows.get('local-1')?.start).toBe('09:00');
  });

  it('matches moved rows by base or tried key and picks the closer candidate', () => {
    const baseA = makeSlot({ slotId: 'local-a', rowIndex: 10, date: '2026-04-01', start: '08:00' });
    const triedA = makeSlot({ slotId: 'local-a', rowIndex: 10, date: '2026-04-01', start: '08:30' });
    const baseB = makeSlot({ slotId: 'local-b', rowIndex: 15, date: '2026-04-02', start: '09:00' });
    const prev: Slot[] = [
      makeSlot({ slotId: 'local-a', rowIndex: 10, date: '2026-04-01', start: '08:45' }),
      makeSlot({ slotId: 'local-b', rowIndex: 15, date: '2026-04-02', start: '09:30' }),
    ];
    const fresh: Slot[] = [
      makeSlot({ slotId: 'f-1', rowIndex: 2, date: '2026-04-01', start: '08:00' }), // distance 8 (baseA)
      makeSlot({ slotId: 'f-2', rowIndex: 11, date: '2026-04-01', start: '08:30' }), // distance 1 (triedA)
      makeSlot({ slotId: 'f-3', rowIndex: 14, date: '2026-04-02', start: '09:00' }), // distance 1 (baseB)
    ];

    const result = mergeSlots(prev, fresh, {
      base: (id) => (id === 'local-a' ? baseA : id === 'local-b' ? baseB : undefined),
      tried: (id) => (id === 'local-a' ? triedA : undefined),
      keepLocal: () => false,
    });

    expect(result.rows.get('local-a')?.rowIndex).toBe(11);
    expect(result.rows.get('local-b')?.rowIndex).toBe(14);
  });

  it('matches sent drafts in reverse fresh order so the last unclaimed matching row wins', () => {
    const draft1 = makeSlot({ slotId: 'draft-1', rowIndex: undefined, date: '2026-04-05', start: '09:00', end: '12:00' });
    const draft2 = makeSlot({ slotId: 'draft-2', rowIndex: undefined, date: '2026-04-05', start: '09:00', end: '12:00' });
    const prev: Slot[] = [draft1, draft2];
    const fresh: Slot[] = [
      makeSlot({ slotId: 'f-1', rowIndex: 2, date: '2026-04-05', start: '09:00', end: '12:00', notes: 'first' }),
      makeSlot({ slotId: 'f-2', rowIndex: 3, date: '2026-04-05', start: '09:00', end: '13:00', notes: 'different-end' }),
      makeSlot({ slotId: 'f-3', rowIndex: 4, date: '2026-04-05', start: '09:00', end: '12:00', notes: 'last' }),
    ];

    const result = mergeSlots(prev, fresh, {
      base: () => undefined,
      keepLocal: () => false,
      sent: [draft1, draft2],
    });

    expect(result.rows.get('draft-1')?.rowIndex).toBe(4);
    expect(result.rows.get('draft-2')?.rowIndex).toBe(2);
    expect(result.slots.find((s) => s.rowIndex === 3)?.slotId).toBe('f-2');
  });

  it('merges 5,000 shifted rows in linear time', () => {
    const count = 5000;
    const prev: Slot[] = [];
    const fresh: Slot[] = [];

    for (let i = 0; i < count; i++) {
      const dayOffset = Math.floor(i / 24);
      const hour = i % 24;
      const date = new Date(Date.UTC(2025, 0, 1 + dayOffset)).toISOString().slice(0, 10);
      const start = `${String(hour).padStart(2, '0')}:00`;
      const end = `${String(hour).padStart(2, '0')}:30`;
      prev.push(
        makeSlot({
          slotId: `slot-${i}`,
          rowIndex: i + 2,
          date,
          start,
          end,
          hours: 0.5,
        }),
      );
      if (i > 0) {
        fresh.push(
          makeSlot({
            slotId: `fresh-${i}`,
            rowIndex: i + 1,
            date,
            start,
            end,
            hours: 0.5,
          }),
        );
      }
    }

    const startMs = performance.now();
    const result = mergeSlots(prev, fresh, {
      base: () => undefined,
      keepLocal: () => false,
    });
    const elapsedMs = performance.now() - startMs;

    expect(result.slots).toHaveLength(count - 1);
    expect(result.slots[0]?.slotId).toBe('slot-1');
    expect(result.slots[0]?.rowIndex).toBe(2);
    expect(result.slots[count - 2]?.slotId).toBe(`slot-${count - 1}`);
    expect(result.slots[count - 2]?.rowIndex).toBe(count);
    // Unindexed O(N^2) scanning took >3,000ms for 5,000 shifted rows; indexed O(N) takes <50ms.
    // 500ms leaves >10x headroom for CI variance while catching quadratic regressions.
    expect(elapsedMs).toBeLessThan(500);
  });
});
