import type { JSX } from 'react';
import { formatHours } from '@/lib/timeUtils';
import type { AllTimeView, MonthView, YearView } from '@/lib/dashboardAggregator';
import { format, parseISODate } from '@/lib/dateUtils';

export type RangeSummaryTableProps = {
  view: MonthView | YearView | AllTimeView;
  onDrillToWeek?: (weekStartISO: string, tabName?: string) => void;
  onDrillToMonth?: (monthIndex: number, tabName?: string) => void;
  onDrillToEmployeeYear?: (tabName: string, lastEntryISO: string | null) => void;
};

export function RangeSummaryTable({
  view,
  onDrillToWeek,
  onDrillToMonth,
  onDrillToEmployeeYear,
}: RangeSummaryTableProps): JSX.Element {
  if (view.kind === 'month') {
    return <MonthTable view={view} onDrillToWeek={onDrillToWeek} />;
  }
  if (view.kind === 'year') {
    return <YearTable view={view} onDrillToMonth={onDrillToMonth} />;
  }
  return <AllTimeTable view={view} onDrillToEmployeeYear={onDrillToEmployeeYear} />;
}

const HEADER_BTN_CLASS =
  'w-full rounded px-1.5 py-0.5 text-center transition-colors cursor-pointer hover:text-primary hover:underline decoration-primary underline-offset-4 focus:outline-none focus:ring-2 focus:ring-primary';

const CELL_BTN_CLASS =
  'w-full h-full px-3 py-2 text-center font-mono transition-colors cursor-pointer hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary';

function MonthTable({
  view,
  onDrillToWeek,
}: {
  view: MonthView;
  onDrillToWeek?: (weekStartISO: string, tabName?: string) => void;
}): JSX.Element {
  const weekLabels = view.weekStartsISO.map((iso) => {
    const d = parseISODate(iso);
    return {
      iso,
      short: d ? format(d, 'MMM d') : iso,
      full: d ? format(d, 'MMM d, yyyy') : iso,
    };
  });

  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      <table className="w-full text-sm tabular-nums">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="text-left font-medium text-muted px-4 py-2.5">
              Employee
            </th>
            {weekLabels.map(({ iso, short, full }) => (
              <th scope="col" key={iso} className="text-center font-medium text-muted px-2 py-2">
                <button
                  type="button"
                  onClick={() => onDrillToWeek?.(iso)}
                  aria-label={`View week of ${full}`}
                  title={`View week of ${full}`}
                  className={HEADER_BTN_CLASS}
                >
                  <div className="text-xs">Week of</div>
                  <div className="text-fg text-sm">{short}</div>
                </button>
              </th>
            ))}
            <th scope="col" className="text-right font-medium text-fg px-4 py-2.5">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {view.rows.map((row) => (
            <tr key={row.employee.tabName} className="border-b border-border/60 last:border-0">
              <th scope="row" className="text-left font-medium px-4 py-2.5">
                {row.employee.displayName}
              </th>
              {row.cells.map((v, i) => {
                const week = weekLabels[i];
                const iso = week?.iso ?? '';
                const label = week?.full ?? iso;
                return (
                  <td key={iso || i} className="p-0 border-l border-border/40">
                    <button
                      type="button"
                      onClick={() => {
                        if (iso) onDrillToWeek?.(iso, row.employee.tabName);
                      }}
                      aria-label={`View ${row.employee.displayName} for week of ${label}: ${v === 0 ? 'no hours' : `${formatHours(v)}h`}`}
                      className={CELL_BTN_CLASS}
                    >
                      {v === 0 ? '—' : `${formatHours(v)}h`}
                    </button>
                  </td>
                );
              })}
              <td className="px-4 py-2.5 text-right font-mono font-medium border-l border-border/40">
                {formatHours(row.rowTotal)}h
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="bg-surface-2 font-medium">
            <th scope="row" className="text-left px-4 py-2.5">
              TOTAL
            </th>
            {view.columnTotals.map((t, i) => (
              <td key={i} className="px-3 py-2.5 text-center font-mono border-l border-border/40">
                {t === 0 ? '—' : `${formatHours(t)}h`}
              </td>
            ))}
            <td className="px-4 py-2.5 text-right font-mono border-l border-border/40">
              {formatHours(view.grandTotal)}h
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function YearTable({
  view,
  onDrillToMonth,
}: {
  view: YearView;
  onDrillToMonth?: (monthIndex: number, tabName?: string) => void;
}): JSX.Element {
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      <table className="w-full text-sm tabular-nums">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="text-left font-medium text-muted px-4 py-2.5">
              Employee
            </th>
            {view.monthLabels.map((m, monthIndex) => (
              <th
                scope="col"
                key={m}
                className="text-center font-medium text-muted px-1.5 py-2 min-w-16"
              >
                <button
                  type="button"
                  onClick={() => onDrillToMonth?.(monthIndex)}
                  aria-label={`View ${m} breakdown`}
                  title={`View ${m} breakdown`}
                  className={HEADER_BTN_CLASS}
                >
                  {m}
                </button>
              </th>
            ))}
            <th scope="col" className="text-right font-medium text-fg px-4 py-2.5">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {view.rows.map((row) => (
            <tr key={row.employee.tabName} className="border-b border-border/60 last:border-0">
              <th scope="row" className="text-left font-medium px-4 py-2.5">
                {row.employee.displayName}
              </th>
              {row.cells.map((v, i) => {
                const monthLabel = view.monthLabels[i] ?? String(i + 1);
                return (
                  <td key={i} className="p-0 border-l border-border/40">
                    <button
                      type="button"
                      onClick={() => onDrillToMonth?.(i, row.employee.tabName)}
                      aria-label={`View ${row.employee.displayName} for ${monthLabel}: ${v === 0 ? 'no hours' : `${formatHours(v)}h`}`}
                      className={CELL_BTN_CLASS}
                    >
                      {v === 0 ? '—' : formatHours(v)}
                    </button>
                  </td>
                );
              })}
              <td className="px-4 py-2.5 text-right font-mono font-medium border-l border-border/40">
                {formatHours(row.rowTotal)}h
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="bg-surface-2 font-medium">
            <th scope="row" className="text-left px-4 py-2.5">
              TOTAL
            </th>
            {view.columnTotals.map((t, i) => (
              <td key={i} className="px-3 py-2.5 text-center font-mono border-l border-border/40">
                {t === 0 ? '—' : formatHours(t)}
              </td>
            ))}
            <td className="px-4 py-2.5 text-right font-mono border-l border-border/40">
              {formatHours(view.grandTotal)}h
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function AllTimeTable({
  view,
  onDrillToEmployeeYear,
}: {
  view: AllTimeView;
  onDrillToEmployeeYear?: (tabName: string, lastEntryISO: string | null) => void;
}): JSX.Element {
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-surface">
      <table className="w-full text-sm tabular-nums">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="text-left font-medium text-muted px-4 py-2.5">
              Employee
            </th>
            <th scope="col" className="text-left font-medium text-muted px-4 py-2.5">
              First Entry
            </th>
            <th scope="col" className="text-left font-medium text-muted px-4 py-2.5">
              Last Entry
            </th>
            <th scope="col" className="text-right font-medium text-muted px-4 py-2.5">
              Days Worked
            </th>
            <th scope="col" className="text-right font-medium text-fg px-4 py-2.5">
              Total Hours
            </th>
          </tr>
        </thead>
        <tbody>
          {view.rows.map((row) => (
            <tr key={row.employee.tabName} className="border-b border-border/60 last:border-0">
              <th scope="row" className="text-left font-medium px-4 py-2.5">
                <button
                  type="button"
                  onClick={() => onDrillToEmployeeYear?.(row.employee.tabName, row.lastEntry)}
                  title={`View yearly breakdown for ${row.employee.displayName}`}
                  className="text-left font-medium rounded px-1 -mx-1 transition-colors cursor-pointer hover:text-primary hover:underline decoration-primary underline-offset-4 focus:outline-none focus:ring-2 focus:ring-primary"
                >
                  {row.employee.displayName}
                </button>
              </th>
              <td className="px-4 py-2.5 font-mono text-muted">{row.firstEntry ?? '—'}</td>
              <td className="px-4 py-2.5 font-mono text-muted">{row.lastEntry ?? '—'}</td>
              <td className="px-4 py-2.5 text-right font-mono">{row.daysWorked}</td>
              <td className="px-4 py-2.5 text-right font-mono font-medium">
                {formatHours(row.totalHours)}h
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="bg-surface-2 font-medium">
            <th scope="row" className="text-left px-4 py-2.5" colSpan={4}>
              GRAND TOTAL
            </th>
            <td className="px-4 py-2.5 text-right font-mono">
              {formatHours(view.grandTotal)}h
            </td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
