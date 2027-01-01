import {
  addDays,
  eachDayOfInterval,
  endOfMonth,
  endOfYear,
  saturdayOf,
  startOfMonth,
  startOfWeek,
  startOfYear,
  toISODate,
} from './dateUtils';
import { format } from 'date-fns';
import { parseHHMMToMinutes } from './timeUtils';
import type {
  DashboardScope,
  Employee,
  RangeKind,
  Slot,
} from '@/types';

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function maxDaysInMonth(month: number, leapYear: boolean): number {
  if (month === 2) return leapYear ? 29 : 28;
  return DAYS_IN_MONTH[month] ?? 0;
}

function parseTwoDigits(str: string, offset: number): number {
  const d0 = str.charCodeAt(offset) - 48;
  const d1 = str.charCodeAt(offset + 1) - 48;
  if (d0 < 0 || d0 > 9 || d1 < 0 || d1 > 9) return -1;
  return d0 * 10 + d1;
}

export type EmployeeDailyDetail = {
  date: string;
  earliestStart: string | null;
  latestEnd: string | null;
  /** Net hours for the day (work minus break). Break slots are stored as negative hours. */
  totalHours: number;
  /** Positive decimal: sum of |hours| on break slots for this day. 0 if none. */
  breakHours: number;
  /** True when at least one break slot exists for this day. */
  hasBreak: boolean;
  /** True when at least one slot exists for this day. */
  hasEntries: boolean;
};

/** Week view model: one row per employee, 7 day cells with start/end/total. */
export type WeekView = {
  kind: 'week';
  daysISO: string[];
  rows: Array<{
    employee: Employee;
    cells: EmployeeDailyDetail[];
    rowTotal: number;
  }>;
  columnTotals: number[]; // 7 values
  grandTotal: number;
};

/** Month view model: one row per employee, weeks-in-month columns with totals only. */
export type MonthView = {
  kind: 'month';
  weekStartsISO: string[]; // Sundays anchoring each displayed week
  rows: Array<{
    employee: Employee;
    cells: number[];
    rowTotal: number;
  }>;
  columnTotals: number[];
  grandTotal: number;
};

/** Year view model: one row per employee, 12 month columns with totals. */
export type YearView = {
  kind: 'year';
  monthLabels: string[]; // length 12 — "Jan", "Feb", ...
  rows: Array<{
    employee: Employee;
    cells: number[];
    rowTotal: number;
  }>;
  columnTotals: number[];
  grandTotal: number;
};

/** All-time view model: one row per employee with grand totals and bounds. */
export type AllTimeView = {
  kind: 'all';
  rows: Array<{
    employee: Employee;
    firstEntry: string | null;
    lastEntry: string | null;
    totalHours: number;
    daysWorked: number;
  }>;
  grandTotal: number;
};

export type DashboardView = WeekView | MonthView | YearView | AllTimeView;

export type AggregatorInput = {
  employees: readonly Employee[];
  slotsByEmployee: ReadonlyMap<string, readonly Slot[]>;
  range: RangeKind;
  anchor: Date;
  scope: DashboardScope;
};

function employeesInScope(
  employees: readonly Employee[],
  scope: DashboardScope,
): readonly Employee[] {
  return scope.kind === 'all'
    ? employees.filter((e) => e.active).slice().sort((a, b) => a.sortOrder - b.sortOrder)
    : employees.filter((e) => e.tabName === scope.tabName);
}

function aggregateWeek(input: AggregatorInput): WeekView {
  const sunday = startOfWeek(input.anchor, { weekStartsOn: 0 });
  const saturday = saturdayOf(sunday);
  const daysISO = eachDayOfInterval({ start: sunday, end: saturday }).map(toISODate);
  const startISO = daysISO[0] ?? toISODate(sunday);
  const endISO = daysISO[daysISO.length - 1] ?? toISODate(saturday);
  const scoped = employeesInScope(input.employees, input.scope);

  const dayIndexByISO = new Map<string, number>();
  for (let i = 0; i < daysISO.length; i++) {
    const iso = daysISO[i];
    if (iso !== undefined) {
      dayIndexByISO.set(iso, i);
    }
  }

  const columnTotals: number[] = Array.from({ length: daysISO.length }, () => 0);

  const rows = scoped.map((employee) => {
    const slots = input.slotsByEmployee.get(employee.tabName) ?? [];
    const cells: EmployeeDailyDetail[] = daysISO.map((date) => ({
      date,
      earliestStart: null,
      latestEnd: null,
      totalHours: 0,
      breakHours: 0,
      hasBreak: false,
      hasEntries: false,
    }));
    const latestEndMinutes: number[] = Array.from({ length: daysISO.length }, () => -1);

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s) continue;
      if (s.date < startISO || s.date > endISO) continue;
      const dayIdx = dayIndexByISO.get(s.date);
      if (dayIdx === undefined) continue;
      const cell = cells[dayIdx];
      if (!cell) continue;

      cell.hasEntries = true;
      cell.totalHours += s.hours;
      if (s.slotType === 'work') {
        if (s.start && (cell.earliestStart === null || s.start < cell.earliestStart)) {
          cell.earliestStart = s.start;
        }
        if (s.end) {
          const endMin = parseHHMMToMinutes(s.end);
          if (endMin !== null) {
            const startMin = s.start ? parseHHMMToMinutes(s.start) : null;
            const adjustedEndMin =
              startMin !== null && endMin < startMin ? endMin + 1440 : endMin;
            const curLatest = latestEndMinutes[dayIdx] ?? -1;
            if (cell.latestEnd === null || adjustedEndMin > curLatest) {
              latestEndMinutes[dayIdx] = adjustedEndMin;
              cell.latestEnd = s.end;
            }
          } else if (
            cell.latestEnd === null ||
            (latestEndMinutes[dayIdx] === -1 && s.end > cell.latestEnd)
          ) {
            cell.latestEnd = s.end;
          }
        }
      } else if (s.slotType === 'break') {
        cell.breakHours += Math.abs(s.hours);
      }
    }

    let rowTotal = 0;
    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      if (!cell) continue;
      cell.hasBreak = cell.breakHours > 0;
      rowTotal += cell.totalHours;
      columnTotals[i] = (columnTotals[i] ?? 0) + cell.totalHours;
    }

    return { employee, cells, rowTotal };
  });

  const grandTotal = columnTotals.reduce((s, v) => s + v, 0);

  return {
    kind: 'week',
    daysISO,
    rows,
    columnTotals,
    grandTotal,
  };
}

function aggregateMonth(input: AggregatorInput): MonthView {
  const monthStart = startOfMonth(input.anchor);
  const monthEnd = endOfMonth(input.anchor);
  const monthStartISO = toISODate(monthStart);
  const monthEndISO = toISODate(monthEnd);
  // Weeks whose Sunday is <= monthEnd and whose Saturday >= monthStart.
  const weekStartsISO: string[] = [];
  for (
    let cursor = startOfWeek(monthStart, { weekStartsOn: 0 });
    cursor <= monthEnd;
    cursor = addDays(cursor, 7)
  ) {
    weekStartsISO.push(toISODate(cursor));
  }

  const lastDay = monthEnd.getDate();
  const firstDayOfWeek = monthStart.getDay();
  const dayToWeekIndex = new Int8Array(lastDay + 1);
  for (let d = 1; d <= lastDay; d++) {
    dayToWeekIndex[d] = ((firstDayOfWeek + d - 1) / 7) | 0;
  }

  const weekCount = weekStartsISO.length;
  const columnTotals: number[] = Array.from({ length: weekCount }, () => 0);
  const scoped = employeesInScope(input.employees, input.scope);

  const rows = scoped.map((employee) => {
    const slots = input.slotsByEmployee.get(employee.tabName) ?? [];
    const cells: number[] = Array.from({ length: weekCount }, () => 0);

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s) continue;
      const date = s.date;
      // Range check against [monthStartISO, monthEndISO] clips spillover days and
      // guarantees the YYYY-MM- prefix matches the target month.
      if (date < monthStartISO || date > monthEndISO || date.length !== 10) continue;
      const day = parseTwoDigits(date, 8);
      if (day < 1 || day > lastDay) continue;
      const colIdx = dayToWeekIndex[day];
      if (colIdx === undefined) continue;
      cells[colIdx] = (cells[colIdx] ?? 0) + s.hours;
    }

    let rowTotal = 0;
    for (let i = 0; i < weekCount; i++) {
      const v = cells[i] ?? 0;
      rowTotal += v;
      columnTotals[i] = (columnTotals[i] ?? 0) + v;
    }

    return { employee, cells, rowTotal };
  });

  const grandTotal = columnTotals.reduce((s, v) => s + v, 0);

  return {
    kind: 'month',
    weekStartsISO,
    rows,
    columnTotals,
    grandTotal,
  };
}

function aggregateYear(input: AggregatorInput): YearView {
  const yearStart = startOfYear(input.anchor);
  const yearEnd = endOfYear(input.anchor);
  const year = yearStart.getFullYear();
  const leap = isLeapYear(year);
  const yearStartISO = toISODate(yearStart);
  const yearEndISO = toISODate(yearEnd);
  const scoped = employeesInScope(input.employees, input.scope);
  const monthLabels = Array.from({ length: 12 }, (_, i) =>
    format(new Date(year, i, 1), 'MMM'),
  );
  const columnTotals: number[] = Array.from({ length: 12 }, () => 0);

  const rows = scoped.map((employee) => {
    const slots = input.slotsByEmployee.get(employee.tabName) ?? [];
    const cells: number[] = Array.from({ length: 12 }, () => 0);

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s) continue;
      const date = s.date;
      // Range check against [yearStartISO, yearEndISO] guarantees the YYYY- prefix.
      if (date < yearStartISO || date > yearEndISO || date.length !== 10) continue;
      if (date.charCodeAt(7) !== 45) continue;
      const month = parseTwoDigits(date, 5);
      if (month < 1 || month > 12) continue;
      const day = parseTwoDigits(date, 8);
      if (day < 1 || day > maxDaysInMonth(month, leap)) continue;
      const idx = month - 1;
      cells[idx] = (cells[idx] ?? 0) + s.hours;
    }

    let rowTotal = 0;
    for (let i = 0; i < 12; i++) {
      const v = cells[i] ?? 0;
      rowTotal += v;
      columnTotals[i] = (columnTotals[i] ?? 0) + v;
    }

    return { employee, cells, rowTotal };
  });

  const grandTotal = columnTotals.reduce((s, v) => s + v, 0);

  return {
    kind: 'year',
    monthLabels,
    rows,
    columnTotals,
    grandTotal,
  };
}

function aggregateAll(input: AggregatorInput): AllTimeView {
  const scoped = employeesInScope(input.employees, input.scope);

  const rows = scoped.map((employee) => {
    const slots = input.slotsByEmployee.get(employee.tabName) ?? [];
    const dates = new Set<string>();
    let first: string | null = null;
    let last: string | null = null;
    let total = 0;
    for (const s of slots) {
      dates.add(s.date);
      if (first === null || s.date < first) first = s.date;
      if (last === null || s.date > last) last = s.date;
      total += s.hours;
    }
    return {
      employee,
      firstEntry: first,
      lastEntry: last,
      totalHours: total,
      daysWorked: dates.size,
    };
  });

  const grandTotal = rows.reduce((s, r) => s + r.totalHours, 0);
  return { kind: 'all', rows, grandTotal };
}

export function aggregate(input: AggregatorInput): DashboardView {
  switch (input.range) {
    case 'week':
      return aggregateWeek(input);
    case 'month':
      return aggregateMonth(input);
    case 'year':
      return aggregateYear(input);
    case 'all':
      return aggregateAll(input);
    default: {
      const _exhaustive: never = input.range;
      throw new Error(`Unknown range: ${String(_exhaustive)}`);
    }
  }
}
