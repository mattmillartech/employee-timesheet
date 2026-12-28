import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { aggregate } from '@/lib/dashboardAggregator';
import type { Employee, RangeKind, Slot } from '@/types';

function makeEmployee(overrides: Partial<Employee> & { tabName: string }): Employee {
  return {
    displayName: overrides.tabName,
    active: true,
    color: '#3b82f6',
    sortOrder: 0,
    ...overrides,
  };
}

let nextSlotId = 1;
function makeSlot(overrides: Partial<Slot> & { date: string; hours: number }): Slot {
  return {
    slotId: `slot-${nextSlotId++}`,
    rowIndex: undefined,
    day: 'Mon',
    slotType: 'work',
    start: '09:00',
    end: '17:00',
    notes: '',
    ...overrides,
  };
}

describe('dashboardAggregator.aggregate', () => {
  describe('week view', () => {
    it('aggregates multiple work slots, negative break hours, and empty times per day', () => {
      const emp1 = makeEmployee({ tabName: 'alice', displayName: 'Alice', sortOrder: 1 });
      const emp2 = makeEmployee({ tabName: 'bob', displayName: 'Bob', sortOrder: 2 });
      const inactive = makeEmployee({ tabName: 'charlie', active: false, sortOrder: 0 });

      const slotsByEmployee = new Map<string, Slot[]>([
        [
          'alice',
          [
            // Before the target week (Sun 2025-04-13 .. Sat 2025-04-19)
            makeSlot({ date: '2025-04-12', hours: 8, start: '08:00', end: '16:00' }),
            // Monday 2025-04-14: two work slots + one break slot
            makeSlot({ date: '2025-04-14', hours: 4, start: '08:30', end: '12:30' }),
            makeSlot({ date: '2025-04-14', hours: 4.5, start: '13:00', end: '17:30' }),
            makeSlot({
              date: '2025-04-14',
              slotType: 'break',
              hours: -0.5,
              start: '12:30',
              end: '13:00',
            }),
            // Tuesday 2025-04-15: work slot with empty start/end + zero-hour break
            makeSlot({ date: '2025-04-15', hours: 3, start: '', end: '' }),
            makeSlot({
              date: '2025-04-15',
              slotType: 'break',
              hours: 0,
              start: '06:00',
              end: '23:00',
            }),
            // Wednesday 2025-04-16: break slot times must not affect earliestStart/latestEnd
            makeSlot({ date: '2025-04-16', hours: 6, start: '10:00', end: '16:00' }),
            makeSlot({
              date: '2025-04-16',
              slotType: 'break',
              hours: -0.25,
              start: '07:00',
              end: '19:00',
            }),
            // Malformed date within lexicographical range must be ignored
            makeSlot({ date: '2025-04-14extra', hours: 99, start: '01:00', end: '23:00' }),
            // After the target week
            makeSlot({ date: '2025-04-20', hours: 8, start: '09:00', end: '17:00' }),
          ],
        ],
        ['bob', []],
      ]);

      const view = aggregate({
        employees: [emp2, inactive, emp1],
        slotsByEmployee,
        range: 'week',
        anchor: new Date(2025, 3, 15), // Tue Apr 15, 2025
        scope: { kind: 'all' },
      });

      assert.equal(view.kind, 'week');
      assert.equal(view.daysISO.length, 7);
      // Active employees sorted by sortOrder
      assert.deepEqual(
        view.rows.map((r) => r.employee.tabName),
        ['alice', 'bob'],
      );

      const aliceRow = view.rows[0]!;
      // Monday (index 1)
      assert.deepEqual(aliceRow.cells[1], {
        date: '2025-04-14',
        earliestStart: '08:30',
        latestEnd: '17:30',
        totalHours: 8,
        breakHours: 0.5,
        hasBreak: true,
      });
      // Tuesday (index 2): empty work times -> null, zero break -> hasBreak false
      assert.deepEqual(aliceRow.cells[2], {
        date: '2025-04-15',
        earliestStart: null,
        latestEnd: null,
        totalHours: 3,
        breakHours: 0,
        hasBreak: false,
      });
      // Wednesday (index 3): break times ignored for earliestStart/latestEnd
      assert.deepEqual(aliceRow.cells[3], {
        date: '2025-04-16',
        earliestStart: '10:00',
        latestEnd: '16:00',
        totalHours: 5.75,
        breakHours: 0.25,
        hasBreak: true,
      });
      assert.equal(aliceRow.rowTotal, 16.75);

      const bobRow = view.rows[1]!;
      assert.equal(bobRow.rowTotal, 0);
      assert.equal(bobRow.cells.every((c) => c.totalHours === 0 && !c.hasBreak), true);

      assert.deepEqual(view.columnTotals, [0, 8, 3, 5.75, 0, 0, 0]);
      assert.equal(view.grandTotal, 16.75);
    });

    it('supports single-employee scope and missing slotsByEmployee entry', () => {
      const emp = makeEmployee({ tabName: 'solo', active: false });
      const view = aggregate({
        employees: [emp],
        slotsByEmployee: new Map(),
        range: 'week',
        anchor: new Date(2025, 3, 15),
        scope: { kind: 'employee', tabName: 'solo' },
      });

      assert.equal(view.kind, 'week');
      assert.equal(view.rows.length, 1);
      assert.equal(view.rows[0]!.rowTotal, 0);
      assert.equal(view.grandTotal, 0);
    });
  });

  describe('month view', () => {
    it('clips spillover days from adjacent months and buckets into exact week columns', () => {
      const emp = makeEmployee({ tabName: 'alice' });
      // April 2025 starts on Tuesday Apr 1 (week 0 starts Sun Mar 30) and ends Wed Apr 30 (week 4 ends Sat May 3)
      const slotsByEmployee = new Map<string, Slot[]>([
        [
          'alice',
          [
            // Spillover days in first and last week — must be excluded
            makeSlot({ date: '2025-03-30', hours: 8 }),
            makeSlot({ date: '2025-03-31', hours: 8 }),
            makeSlot({ date: '2025-05-01', hours: 8 }),
            makeSlot({ date: '2025-05-03', hours: 8 }),
            // Valid April days across all 5 weeks
            makeSlot({ date: '2025-04-01', hours: 4 }), // week 0
            makeSlot({ date: '2025-04-05', hours: 3 }), // week 0 (Saturday)
            makeSlot({ date: '2025-04-06', hours: 5 }), // week 1 (Sunday)
            makeSlot({ date: '2025-04-15', hours: 8.5 }), // week 2
            makeSlot({ date: '2025-04-15', slotType: 'break', hours: -0.5 }), // week 2
            makeSlot({ date: '2025-04-20', hours: 2 }), // week 3
            makeSlot({ date: '2025-04-30', hours: 6 }), // week 4
            // Malformed dates — must be ignored
            makeSlot({ date: '', hours: 10 }),
            makeSlot({ date: '2025-04-15extra', hours: 10 }),
            makeSlot({ date: '2025-04-1a', hours: 10 }),
            makeSlot({ date: '2025-04-31', hours: 10 }),
            makeSlot({ date: 'not-a-date', hours: 10 }),
          ],
        ],
      ]);

      const view = aggregate({
        employees: [emp],
        slotsByEmployee,
        range: 'month',
        anchor: new Date(2025, 3, 15),
        scope: { kind: 'all' },
      });

      assert.equal(view.kind, 'month');
      assert.deepEqual(view.weekStartsISO, [
        '2025-03-30',
        '2025-04-06',
        '2025-04-13',
        '2025-04-20',
        '2025-04-27',
      ]);
      assert.deepEqual(view.rows[0]!.cells, [7, 5, 8, 2, 6]);
      assert.equal(view.rows[0]!.rowTotal, 28);
      assert.deepEqual(view.columnTotals, [7, 5, 8, 2, 6]);
      assert.equal(view.grandTotal, 28);
    });

    it('handles leap-year February (29 days) and 6-week months', () => {
      const emp = makeEmployee({ tabName: 'alice' });
      const slotsByEmployee = new Map<string, Slot[]>([
        [
          'alice',
          [
            makeSlot({ date: '2024-02-01', hours: 4 }),
            makeSlot({ date: '2024-02-29', hours: 8 }),
            makeSlot({ date: '2024-03-01', hours: 9 }), // spillover
            // March 2025 starts on Saturday -> 6 week columns
            makeSlot({ date: '2025-03-01', hours: 3 }),
            makeSlot({ date: '2025-03-31', hours: 7 }),
          ],
        ],
      ]);

      const feb2024 = aggregate({
        employees: [emp],
        slotsByEmployee,
        range: 'month',
        anchor: new Date(2024, 1, 10),
        scope: { kind: 'all' },
      });
      assert.equal(feb2024.kind, 'month');
      assert.equal(feb2024.weekStartsISO.length, 5);
      assert.deepEqual(feb2024.rows[0]!.cells, [4, 0, 0, 0, 8]);
      assert.equal(feb2024.grandTotal, 12);

      const mar2025 = aggregate({
        employees: [emp],
        slotsByEmployee,
        range: 'month',
        anchor: new Date(2025, 2, 10),
        scope: { kind: 'all' },
      });
      assert.equal(mar2025.kind, 'month');
      assert.equal(mar2025.weekStartsISO.length, 6);
      assert.deepEqual(mar2025.rows[0]!.cells, [3, 0, 0, 0, 0, 7]);
      assert.equal(mar2025.grandTotal, 10);
    });
  });

  describe('year view', () => {
    it('buckets 12 months accurately, handles leap years, and ignores malformed dates', () => {
      const emp = makeEmployee({ tabName: 'alice' });
      const slotsByEmployee = new Map<string, Slot[]>([
        [
          'alice',
          [
            makeSlot({ date: '2024-12-31', hours: 8 }),
            makeSlot({ date: '2025-01-01', hours: 5 }),
            makeSlot({ date: '2025-02-28', hours: 6 }),
            // Invalid in non-leap year 2025
            makeSlot({ date: '2025-02-29', hours: 100 }),
            makeSlot({ date: '2025-04-31', hours: 100 }),
            makeSlot({ date: '2025-04-00', hours: 100 }),
            makeSlot({ date: '2025-00-15', hours: 100 }),
            makeSlot({ date: '2025-13-01', hours: 100 }),
            makeSlot({ date: '2025-04-ab', hours: 100 }),
            makeSlot({ date: '2025-04/15', hours: 100 }),
            makeSlot({ date: '2025-04-15extra', hours: 100 }),
            makeSlot({ date: '2025-4-15', hours: 100 }),
            makeSlot({ date: '', hours: 100 }),
            // Valid slots
            makeSlot({ date: '2025-07-04', hours: 8.5 }),
            makeSlot({ date: '2025-07-04', slotType: 'break', hours: -0.5 }),
            makeSlot({ date: '2025-12-31', hours: 4 }),
            makeSlot({ date: '2026-01-01', hours: 8 }),
            // Leap year 2024 Feb 29
            makeSlot({ date: '2024-02-29', hours: 7.5 }),
          ],
        ],
      ]);

      const y2025 = aggregate({
        employees: [emp],
        slotsByEmployee,
        range: 'year',
        anchor: new Date(2025, 3, 15),
        scope: { kind: 'all' },
      });

      assert.equal(y2025.kind, 'year');
      assert.equal(y2025.monthLabels.length, 12);
      assert.deepEqual(y2025.rows[0]!.cells, [5, 6, 0, 0, 0, 0, 8, 0, 0, 0, 0, 4]);
      assert.equal(y2025.rows[0]!.rowTotal, 23);
      assert.deepEqual(y2025.columnTotals, [5, 6, 0, 0, 0, 0, 8, 0, 0, 0, 0, 4]);
      assert.equal(y2025.grandTotal, 23);

      const y2024 = aggregate({
        employees: [emp],
        slotsByEmployee,
        range: 'year',
        anchor: new Date(2024, 5, 1),
        scope: { kind: 'all' },
      });
      assert.equal(y2024.kind, 'year');
      assert.deepEqual(y2024.rows[0]!.cells, [0, 7.5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8]);
      assert.equal(y2024.grandTotal, 15.5);
    });

    it('sums multi-employee columnTotals and supports single-employee scope in month and year views', () => {
      const alice = makeEmployee({ tabName: 'alice', displayName: 'Alice', sortOrder: 1 });
      const bob = makeEmployee({ tabName: 'bob', displayName: 'Bob', sortOrder: 2 });
      const inactive = makeEmployee({ tabName: 'charlie', displayName: 'Charlie', active: false, sortOrder: 0 });

      const slotsByEmployee = new Map<string, Slot[]>([
        [
          'alice',
          [
            makeSlot({ date: '2025-04-02', hours: 4 }), // Apr week 0, month 3
            makeSlot({ date: '2025-04-14', hours: 8 }), // Apr week 2, month 3
            makeSlot({ date: '2025-07-10', hours: 6 }), // month 6
          ],
        ],
        [
          'bob',
          [
            makeSlot({ date: '2025-04-03', hours: 3.5 }), // Apr week 0, month 3
            makeSlot({ date: '2025-04-28', hours: 5 }), // Apr week 4, month 3
            makeSlot({ date: '2025-01-15', hours: 7 }), // month 0
            makeSlot({ date: '2025-07-11', hours: 2.5 }), // month 6
          ],
        ],
        [
          'charlie',
          [
            makeSlot({ date: '2025-04-15', hours: 9 }), // Apr week 2, month 3
            makeSlot({ date: '2025-11-20', hours: 5 }), // month 10
          ],
        ],
      ]);

      const employees = [bob, inactive, alice];
      const anchor = new Date(2025, 3, 15);

      const monthAll = aggregate({
        employees,
        slotsByEmployee,
        range: 'month',
        anchor,
        scope: { kind: 'all' },
      });
      assert.equal(monthAll.kind, 'month');
      assert.deepEqual(
        monthAll.rows.map((r) => r.employee.tabName),
        ['alice', 'bob'],
      );
      assert.deepEqual(monthAll.rows[0]!.cells, [4, 0, 8, 0, 0]);
      assert.equal(monthAll.rows[0]!.rowTotal, 12);
      assert.deepEqual(monthAll.rows[1]!.cells, [3.5, 0, 0, 0, 5]);
      assert.equal(monthAll.rows[1]!.rowTotal, 8.5);
      assert.deepEqual(monthAll.columnTotals, [7.5, 0, 8, 0, 5]);
      assert.equal(monthAll.grandTotal, 20.5);

      const monthSingle = aggregate({
        employees,
        slotsByEmployee,
        range: 'month',
        anchor,
        scope: { kind: 'employee', tabName: 'charlie' },
      });
      assert.equal(monthSingle.kind, 'month');
      assert.deepEqual(
        monthSingle.rows.map((r) => r.employee.tabName),
        ['charlie'],
      );
      assert.deepEqual(monthSingle.rows[0]!.cells, [0, 0, 9, 0, 0]);
      assert.deepEqual(monthSingle.columnTotals, [0, 0, 9, 0, 0]);
      assert.equal(monthSingle.grandTotal, 9);

      const yearAll = aggregate({
        employees,
        slotsByEmployee,
        range: 'year',
        anchor,
        scope: { kind: 'all' },
      });
      assert.equal(yearAll.kind, 'year');
      assert.deepEqual(
        yearAll.rows.map((r) => r.employee.tabName),
        ['alice', 'bob'],
      );
      assert.deepEqual(yearAll.rows[0]!.cells, [0, 0, 0, 12, 0, 0, 6, 0, 0, 0, 0, 0]);
      assert.equal(yearAll.rows[0]!.rowTotal, 18);
      assert.deepEqual(yearAll.rows[1]!.cells, [7, 0, 0, 8.5, 0, 0, 2.5, 0, 0, 0, 0, 0]);
      assert.equal(yearAll.rows[1]!.rowTotal, 18);
      assert.deepEqual(yearAll.columnTotals, [7, 0, 0, 20.5, 0, 0, 8.5, 0, 0, 0, 0, 0]);
      assert.equal(yearAll.grandTotal, 36);

      const yearSingle = aggregate({
        employees,
        slotsByEmployee,
        range: 'year',
        anchor,
        scope: { kind: 'employee', tabName: 'charlie' },
      });
      assert.equal(yearSingle.kind, 'year');
      assert.deepEqual(
        yearSingle.rows.map((r) => r.employee.tabName),
        ['charlie'],
      );
      assert.deepEqual(yearSingle.rows[0]!.cells, [0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 5, 0]);
      assert.deepEqual(yearSingle.columnTotals, [0, 0, 0, 9, 0, 0, 0, 0, 0, 0, 5, 0]);
      assert.equal(yearSingle.grandTotal, 14);
    });
  });

  describe('all-time view', () => {
    it('computes firstEntry, lastEntry, totalHours, daysWorked, and handles empty slots', () => {
      const emp1 = makeEmployee({ tabName: 'alice', sortOrder: 1 });
      const emp2 = makeEmployee({ tabName: 'bob', sortOrder: 2 });
      const slotsByEmployee = new Map<string, Slot[]>([
        [
          'alice',
          [
            makeSlot({ date: '2025-04-15', hours: 8.5 }),
            makeSlot({ date: '2025-04-15', slotType: 'break', hours: -0.5 }),
            makeSlot({ date: '2024-01-02', hours: 6 }),
          ],
        ],
        ['bob', []],
      ]);

      const view = aggregate({
        employees: [emp1, emp2],
        slotsByEmployee,
        range: 'all',
        anchor: new Date(2025, 3, 15),
        scope: { kind: 'all' },
      });

      assert.equal(view.kind, 'all');
      assert.deepEqual(view.rows[0], {
        employee: emp1,
        firstEntry: '2024-01-02',
        lastEntry: '2025-04-15',
        totalHours: 14,
        daysWorked: 2,
      });
      assert.deepEqual(view.rows[1], {
        employee: emp2,
        firstEntry: null,
        lastEntry: null,
        totalHours: 0,
        daysWorked: 0,
      });
      assert.equal(view.grandTotal, 14);
    });
  });

  describe('performance & regression guards', () => {
    it('does not import or call parseISODate and avoids nested per-week scans in dashboardAggregator.ts', () => {
      const sourcePath = path.resolve(process.cwd(), 'src/lib/dashboardAggregator.ts');
      const source = fs.readFileSync(sourcePath, 'utf8');

      assert.equal(
        /\bparseISODate\b/.test(source),
        false,
        'dashboardAggregator.ts must not import or call parseISODate',
      );
      assert.equal(
        /weekStartsISO\.map\s*\(/.test(source),
        false,
        'aggregateMonth must not rescan slots per week column via weekStartsISO.map',
      );
    });

    it('aggregates 30,000 slots across year and month views rapidly with exact totals', () => {
      const employees: Employee[] = [];
      const slotsByEmployee = new Map<string, Slot[]>();

      const weekdays: string[] = [];
      const cur = new Date(2024, 0, 1);
      const end = new Date(2026, 10, 13);
      while (cur <= end) {
        const dow = cur.getDay();
        if (dow !== 0 && dow !== 6) {
          const y = cur.getFullYear();
          const m = String(cur.getMonth() + 1).padStart(2, '0');
          const d = String(cur.getDate()).padStart(2, '0');
          weekdays.push(`${y}-${m}-${d}`);
        }
        cur.setDate(cur.getDate() + 1);
      }
      assert.equal(weekdays.length, 750);

      for (let e = 0; e < 20; e++) {
        const tabName = `emp_${e + 1}`;
        employees.push(makeEmployee({ tabName, displayName: `Employee ${e + 1}`, sortOrder: e }));
        const slots: Slot[] = [];
        for (let i = 0; i < weekdays.length; i++) {
          const date = weekdays[i]!;
          slots.push({
            slotId: `w-${e}-${i}`,
            rowIndex: i * 2 + 2,
            date,
            day: 'Mon',
            slotType: 'work',
            start: '09:00',
            end: '17:30',
            hours: 8.5,
            notes: '',
          });
          slots.push({
            slotId: `b-${e}-${i}`,
            rowIndex: i * 2 + 3,
            date,
            day: 'Mon',
            slotType: 'break',
            start: '12:00',
            end: '12:30',
            hours: -0.5,
            notes: '',
          });
        }
        slotsByEmployee.set(tabName, slots);
      }

      const anchor = new Date(2025, 3, 15);
      const expectedTotals: Record<RangeKind, number> = {
        week: 800,
        month: 3520,
        year: 41760,
        all: 120000,
      };

      for (const range of ['week', 'month', 'year', 'all'] as const) {
        const view = aggregate({
          employees,
          slotsByEmployee,
          range,
          anchor,
          scope: { kind: 'all' },
        });
        assert.equal(view.grandTotal, expectedTotals[range]);
      }

      // Guard against regression to slow per-slot date parsing on 30,000 slots
      for (const range of ['month', 'year'] as const) {
        // Warmup
        for (let i = 0; i < 3; i++) {
          aggregate({ employees, slotsByEmployee, range, anchor, scope: { kind: 'all' } });
        }
        const times: number[] = [];
        for (let i = 0; i < 15; i++) {
          const t0 = performance.now();
          aggregate({ employees, slotsByEmployee, range, anchor, scope: { kind: 'all' } });
          times.push(performance.now() - t0);
        }
        times.sort((a, b) => a - b);
        const p50 = times[Math.floor(times.length / 2)]!;
        assert.ok(
          p50 < 15,
          `Expected ${range} view p50 on 30,000 slots to stay well below 15 ms (got ${p50.toFixed(2)} ms)`,
        );
      }
    });
  });
});
