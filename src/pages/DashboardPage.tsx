import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { ArrowLeft, RefreshCw, FileSpreadsheet } from 'lucide-react';
import { useSheet } from '@/contexts/SheetContext';
import { isAccountSwitchedError, useSheetRunner } from '@/hooks/useSheetData';
import { DashboardFilters } from '@/components/dashboard/DashboardFilters';
import { WeekViewTable } from '@/components/dashboard/WeekViewTable';
import { RangeSummaryTable } from '@/components/dashboard/RangeSummaryTable';
import { DashboardExport } from '@/components/dashboard/DashboardExport';
import { aggregate } from '@/lib/dashboardAggregator';
import {
  initOrRebuildDashboardTab,
  readEmployeeSlotsBatch,
} from '@/lib/sheetsApi';
import {
  format,
  nowInTimezone,
  parseISODate,
  shiftRange,
  startOfMonth,
  startOfYear,
  sundayOf,
} from '@/lib/dateUtils';
import type { DashboardScope, RangeKind, Slot } from '@/types';

type DrilldownParent = {
  range: RangeKind;
  anchor: Date;
  scope: DashboardScope;
  label: string;
};

export function DashboardPage(): JSX.Element {
  const { sheetId, status, error, employees, activeEmployees, settings } = useSheet();
  const run = useSheetRunner();
  const navigate = useNavigate();

  const [scope, setScope] = useState<DashboardScope>({ kind: 'all' });
  const [range, setRange] = useState<RangeKind>('week');
  const [anchor, setAnchor] = useState<Date>(() => nowInTimezone(settings.timezone));
  const [drilldownParent, setDrilldownParent] = useState<DrilldownParent | null>(null);
  const [slotsByEmployee, setSlotsByEmployee] = useState<Map<string, Slot[]>>(new Map());
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [withoutTab, setWithoutTab] = useState<string[]>([]);
  const latestLoadRef = useRef(0);
  const [syncing, setSyncing] = useState(false);

  const employeesToLoad = useMemo(
    () =>
      scope.kind === 'all'
        ? activeEmployees
        : activeEmployees.filter((e) => e.tabName === scope.tabName),
    [activeEmployees, scope],
  );

  const loadSlots = useCallback(
    async (options?: { bypassCache?: boolean }): Promise<void> => {
      // Counted first, so a load that is still running for another sheet is dropped.
      latestLoadRef.current += 1;
      if (!sheetId || status !== 'ready') return;
      const thisLoad = latestLoadRef.current;
      const isLatest = (): boolean => latestLoadRef.current === thisLoad;
      if (employeesToLoad.length === 0) {
        setSlotsByEmployee(new Map());
        setWithoutTab([]);
        setLoading(false);
        setLoadError(null);
        setHasLoaded(true);
        return;
      }
      setLoading(true);
      setLoadError(null);
      try {
        // Use batch read for all requested employees in ONE Sheets read request.
        // This is the key change to avoid "Read requests per minute per user" quota exhaustion
        // when there are multiple active employees (the previous per-employee map would issue N requests).
        const map = await run((t) =>
          readEmployeeSlotsBatch(
            sheetId,
            employeesToLoad.map((e) => e.tabName),
            t,
            { bypassCache: options?.bypassCache },
          ),
        );
        if (!isLatest()) return;
        setSlotsByEmployee(map);
        setWithoutTab(employeesToLoad.filter((e) => !map.has(e.tabName)).map((e) => e.displayName));
        setHasLoaded(true);
      } catch (err) {
        if (isAccountSwitchedError(err)) return;
        if (isLatest()) setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (isLatest()) setLoading(false);
      }
    },
    [employeesToLoad, run, sheetId, status],
  );

  // Another sheet: its hours have not been loaded yet, so show no totals.
  useEffect(() => {
    setHasLoaded(false);
    setSlotsByEmployee(new Map());
    setWithoutTab([]);
    setDrilldownParent(null);
  }, [sheetId]);

  useEffect(() => {
    void loadSlots();
  }, [loadSlots]);

  const view = useMemo(
    () =>
      aggregate({
        employees,
        slotsByEmployee,
        range,
        anchor,
        scope,
      }),
    [employees, slotsByEmployee, range, anchor, scope],
  );

  const formatViewLabel = (r: RangeKind, a: Date, s: DashboardScope): string => {
    const periodLabel = (() => {
      switch (r) {
        case 'week':
          return `Week of ${format(sundayOf(a), 'MMM d, yyyy')}`;
        case 'month':
          return format(startOfMonth(a), 'MMMM yyyy');
        case 'year':
          return String(startOfYear(a).getFullYear());
        case 'all':
          return 'All Time';
        default:
          return '';
      }
    })();
    if (s.kind === 'employee') {
      const emp = employees.find((e) => e.tabName === s.tabName);
      return `${periodLabel} (${emp?.displayName ?? s.tabName})`;
    }
    return periodLabel;
  };

  const handleScopeChange = (next: DashboardScope): void => {
    setDrilldownParent(null);
    setScope(next);
  };

  const handleRangeChange = (next: RangeKind): void => {
    setDrilldownParent(null);
    setRange(next);
  };

  const handleShiftAnchor = (direction: -1 | 1): void => {
    setDrilldownParent(null);
    setAnchor((prev) => shiftRange(range, prev, direction));
  };

  const handleResetToday = (): void => {
    setDrilldownParent(null);
    setAnchor(nowInTimezone(settings.timezone));
  };

  const handleDrillToWeek = (weekStartISO: string, tabName?: string): void => {
    const parsed = parseISODate(weekStartISO);
    if (!parsed) return;
    setDrilldownParent({
      range,
      anchor,
      scope,
      label: formatViewLabel(range, anchor, scope),
    });
    setRange('week');
    setAnchor(parsed);
    if (tabName !== undefined) {
      setScope({ kind: 'employee', tabName });
    }
  };

  const handleDrillToMonth = (monthIndex: number, tabName?: string): void => {
    const nextAnchor = new Date(anchor.getFullYear(), monthIndex, 1);
    setDrilldownParent({
      range,
      anchor,
      scope,
      label: formatViewLabel(range, anchor, scope),
    });
    setRange('month');
    setAnchor(nextAnchor);
    if (tabName !== undefined) {
      setScope({ kind: 'employee', tabName });
    }
  };

  const handleDrillToEmployeeYear = (tabName: string, lastEntryISO: string | null): void => {
    const parsedLast = lastEntryISO ? parseISODate(lastEntryISO) : null;
    const targetYear = parsedLast
      ? parsedLast.getFullYear()
      : nowInTimezone(settings.timezone).getFullYear();
    setDrilldownParent({
      range,
      anchor,
      scope,
      label: formatViewLabel(range, anchor, scope),
    });
    setRange('year');
    setAnchor(new Date(targetYear, 0, 1));
    setScope({ kind: 'employee', tabName });
  };

  const handleBackFromDrilldown = (): void => {
    if (!drilldownParent) return;
    setRange(drilldownParent.range);
    setAnchor(drilldownParent.anchor);
    setScope(drilldownParent.scope);
    setDrilldownParent(null);
  };

  const handleSyncToSheet = async (): Promise<void> => {
    setSyncing(true);
    try {
      await run((t) => initOrRebuildDashboardTab(sheetId, activeEmployees, t));
      toast.success('Dashboard tab rebuilt in the Google Sheet.');
    } catch (err) {
      if (isAccountSwitchedError(err)) return;
      toast.error(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSyncing(false);
    }
  };

  const handleWeekCellClick = (tabName: string, dateISO: string): void => {
    navigate(`/entry?employee=${encodeURIComponent(tabName)}&date=${encodeURIComponent(dateISO)}`);
  };

  if (status === 'loading') {
    return (
      <section className="p-6">
        <p className="text-muted">Loading sheet data…</p>
      </section>
    );
  }

  if (status === 'error') {
    return (
      <section className="p-6">
        <div className="rounded-md border border-danger/40 bg-danger/10 p-4 text-sm">
          <p className="font-medium text-danger">Couldn't load sheet</p>
          <p className="mt-1 text-fg/80">{error}</p>
        </div>
      </section>
    );
  }

  return (
    <section className="p-6 space-y-4">
      <header className="flex flex-wrap items-start gap-3 justify-between">
        <div>
          <h2 className="text-xl font-semibold">Dashboard</h2>
          <p className="text-muted text-sm">
            Aggregated hours across employees and periods. Week view shows the day's{' '}
            earliest start and latest end time.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <DashboardExport
            view={view}
            disabled={loading || Boolean(loadError) || !hasLoaded}
          />
          <button
            type="button"
            onClick={() => void handleSyncToSheet()}
            disabled={syncing}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-sm hover:bg-surface-2 disabled:opacity-60 no-print"
            title="Rebuild the Dashboard tab in the Google Sheet"
          >
            <FileSpreadsheet className="w-4 h-4" aria-hidden />
            <span>{syncing ? 'Syncing…' : 'Sync to sheet'}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadSlots({ bypassCache: true })}
            disabled={loading}
            aria-label="Refresh"
            className="p-1.5 rounded-md border border-border bg-surface hover:bg-surface-2 disabled:opacity-60 no-print"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
          </button>
        </div>
      </header>

      {withoutTab.length > 0 && (
        <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm">
          The Google Sheet has no tab for {withoutTab.join(', ')}, so those hours are missing here.
        </p>
      )}

      <DashboardFilters
        employees={activeEmployees}
        scope={scope}
        onScopeChange={handleScopeChange}
        range={range}
        onRangeChange={handleRangeChange}
        anchor={anchor}
        onResetToday={handleResetToday}
        onShiftAnchor={handleShiftAnchor}
      />

      {drilldownParent ? (
        <div className="flex items-center gap-2 text-sm no-print">
          <button
            type="button"
            onClick={handleBackFromDrilldown}
            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1 text-sm text-fg hover:bg-surface-2 hover:text-primary transition-colors focus:outline-none focus:ring-2 focus:ring-primary"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden />
            <span>Back to {drilldownParent.label}</span>
          </button>
        </div>
      ) : null}

      {activeEmployees.length === 0 ? (
        <div className="rounded-md border border-border bg-surface p-4 text-sm">
          <p>
            No active employees. Add one in{' '}
            <a href="/settings" className="text-primary underline-offset-2 hover:underline">
              Settings
            </a>
            .
          </p>
        </div>
      ) : loadError ? (
        <div
          role="alert"
          className="rounded-md border border-danger/40 bg-danger/10 p-4 text-sm space-y-3"
        >
          <div>
            <p className="font-medium text-danger">Couldn't load timesheet hours</p>
            <p className="mt-1 text-fg/80">{loadError}</p>
            <p className="mt-1 text-xs text-muted">
              Totals are hidden and export is disabled until fresh data loads from Google Sheets.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadSlots({ bypassCache: true })}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-danger/40 bg-surface px-3 py-1.5 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
            <span>{loading ? 'Retrying…' : 'Retry'}</span>
          </button>
        </div>
      ) : !hasLoaded && loading ? (
        <div className="rounded-md border border-border bg-surface p-6 text-sm text-muted">
          Loading timesheet hours…
        </div>
      ) : view.kind === 'week' ? (
        <WeekViewTable
          view={view}
          displayMode={settings.displayMode}
          onCellClick={handleWeekCellClick}
        />
      ) : (
        <RangeSummaryTable
          view={view}
          onDrillToWeek={handleDrillToWeek}
          onDrillToMonth={handleDrillToMonth}
          onDrillToEmployeeYear={handleDrillToEmployeeYear}
        />
      )}
    </section>
  );
}
