import type { DashboardView } from './dashboardAggregator';
import { formatHours } from './timeUtils';
import { format, parseISODate } from './dateUtils';

/**
 * Renders a DashboardView to a tab-separated string suitable for clipboard
 * paste into Google Sheets or Excel.
 */
export function dashboardToTSV(view: DashboardView): string {
  switch (view.kind) {
    case 'week':
      return weekToTSV(view);
    case 'month':
      return monthToTSV(view);
    case 'year':
      return yearToTSV(view);
    case 'all':
      return allTimeToTSV(view);
    default: {
      const _exhaustive: never = view;
      throw new Error(`Unknown view kind: ${String(_exhaustive)}`);
    }
  }
}

function dayHeader(iso: string): string {
  const d = parseISODate(iso);
  return d ? format(d, 'EEE d') : iso;
}

function weekToTSV(view: import('./dashboardAggregator').WeekView): string {
  const header = ['Employee', ...view.daysISO.map(dayHeader), 'Break Hours', 'TOTAL'];
  const lines: string[] = [header.join('\t')];
  let totalBreakHours = 0;

  for (const row of view.rows) {
    const cells = row.cells.map((c) => (c.hasEntries ? formatHours(c.totalHours) : ''));
    const rowBreakHours = row.cells.reduce((sum, c) => sum + c.breakHours, 0);
    totalBreakHours += rowBreakHours;
    lines.push(
      [
        row.employee.displayName,
        ...cells,
        formatHours(rowBreakHours),
        formatHours(row.rowTotal),
      ].join('\t'),
    );
  }

  const colTotals = view.columnTotals.map((t, i) => {
    const dayHasEntries = view.rows.some((r) => r.cells[i]?.hasEntries);
    return dayHasEntries ? formatHours(t) : '';
  });
  lines.push(
    ['TOTAL', ...colTotals, formatHours(totalBreakHours), formatHours(view.grandTotal)].join('\t'),
  );
  return lines.join('\n');
}

function monthToTSV(view: import('./dashboardAggregator').MonthView): string {
  const header = [
    'Employee',
    ...view.weekStartsISO.map((iso) => `Week of ${dayHeader(iso)}`),
    'TOTAL',
  ];
  const lines: string[] = [header.join('\t')];
  for (const row of view.rows) {
    lines.push(
      [
        row.employee.displayName,
        ...row.cells.map((v) => (v === 0 ? '' : formatHours(v))),
        formatHours(row.rowTotal),
      ].join('\t'),
    );
  }
  lines.push(
    [
      'TOTAL',
      ...view.columnTotals.map((t) => (t === 0 ? '' : formatHours(t))),
      formatHours(view.grandTotal),
    ].join('\t'),
  );
  return lines.join('\n');
}

function yearToTSV(view: import('./dashboardAggregator').YearView): string {
  const header = ['Employee', ...view.monthLabels, 'TOTAL'];
  const lines: string[] = [header.join('\t')];
  for (const row of view.rows) {
    lines.push(
      [
        row.employee.displayName,
        ...row.cells.map((v) => (v === 0 ? '' : formatHours(v))),
        formatHours(row.rowTotal),
      ].join('\t'),
    );
  }
  lines.push(
    [
      'TOTAL',
      ...view.columnTotals.map((t) => (t === 0 ? '' : formatHours(t))),
      formatHours(view.grandTotal),
    ].join('\t'),
  );
  return lines.join('\n');
}

function allTimeToTSV(view: import('./dashboardAggregator').AllTimeView): string {
  const header = ['Employee', 'First Entry', 'Last Entry', 'Days Worked', 'TOTAL Hours'];
  const lines: string[] = [header.join('\t')];
  for (const row of view.rows) {
    lines.push(
      [
        row.employee.displayName,
        row.firstEntry ?? '—',
        row.lastEntry ?? '—',
        String(row.daysWorked),
        formatHours(row.totalHours),
      ].join('\t'),
    );
  }
  lines.push(['GRAND TOTAL', '', '', '', formatHours(view.grandTotal)].join('\t'));
  return lines.join('\n');
}

export async function copyTSVToClipboard(tsv: string): Promise<void> {
  if (!('clipboard' in navigator)) throw new Error('Clipboard API unavailable');
  await navigator.clipboard.writeText(tsv);
}
