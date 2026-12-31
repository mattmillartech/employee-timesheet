import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { RefreshCw, FileSpreadsheet } from 'lucide-react';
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
  type RetryInfo,
} from '@/lib/sheetsApi';
import { formatRetryStatus } from '@/lib/resilientFetch';
import { nowInTimezone, shiftRange } from '@/lib/dateUtils';
import type { DashboardScope, RangeKind, Slot } from '@/types';

export function DashboardPage(): JSX.Element {
  const {
    sheetId,
    status,
    error,
    retryStatus: sheetRetryStatus,
    cancelLoad: cancelSheetLoad,
    retryLoad: retrySheetLoad,
    employees,
    activeEmployees,
    settings,
  } = useSheet();
  const run = useSheetRunner();
  const navigate = useNavigate();

  const [scope, setScope] = useState<DashboardScope>({ kind: 'all' });
  const [range, setRange] = useState<RangeKind>('week');
  const [anchor, setAnchor] = useState<Date>(() => nowInTimezone(settings.timezone));
  const [slotsByEmployee, setSlotsByEmployee] = useState<Map<string, Slot[]>>(new Map());
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryStatus, setRetryStatus] = useState<RetryInfo | null>(null);
  const [withoutTab, setWithoutTab] = useState<string[]>([]);
  const latestLoadRef = useRef(0);
  const loadControllerRef = useRef<AbortController | null>(null);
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
      // Abort any previous in-flight batch read before starting a new one.
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
      // Counted first, so a load that is still running for another sheet is dropped.
      latestLoadRef.current += 1;
      setRetryStatus(null);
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
      const controller = new AbortController();
      loadControllerRef.current = controller;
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
            {
              bypassCache: options?.bypassCache,
              signal: controller.signal,
              onRetry: (info) => {
                if (isLatest() && !controller.signal.aborted) {
                  setRetryStatus(info);
                }
              },
            },
          ),
        );
        if (!isLatest() || controller.signal.aborted) return;
        setSlotsByEmployee(map);
        setWithoutTab(employeesToLoad.filter((e) => !map.has(e.tabName)).map((e) => e.displayName));
        setHasLoaded(true);
      } catch (err) {
        if (controller.signal.aborted || isAccountSwitchedError(err)) return;
        if (isLatest()) setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        if (loadControllerRef.current === controller) {
          loadControllerRef.current = null;
        }
        if (isLatest()) {
          setLoading(false);
          setRetryStatus(null);
        }
      }
    },
    [employeesToLoad, run, sheetId, status],
  );

  const cancelSlotsLoad = useCallback((): void => {
    latestLoadRef.current += 1;
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    setLoading(false);
    setRetryStatus(null);
    setLoadError('Loading was cancelled.');
  }, []);

  // Another sheet: its hours have not been loaded yet, so show no totals.
  useEffect(() => {
    setHasLoaded(false);
    setSlotsByEmployee(new Map());
    setWithoutTab([]);
    setLoadError(null);
    setRetryStatus(null);
  }, [sheetId]);

  useEffect(() => {
    void loadSlots();
    return () => {
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
    };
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

  const handleShiftAnchor = (direction: -1 | 1): void => {
    setAnchor((prev) => shiftRange(range, prev, direction));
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
      <section className="p-6 space-y-2">
        <p className="text-muted">Loading sheet data…</p>
        {sheetRetryStatus ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
            <span role="status">{formatRetryStatus(sheetRetryStatus)}</span>
            <button
              type="button"
              onClick={cancelSheetLoad}
              className="rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-2"
            >
              Cancel
            </button>
          </div>
        ) : null}
      </section>
    );
  }

  if (status === 'error') {
    return (
      <section className="p-6">
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-4 text-sm space-y-3">
          <div>
            <p className="font-medium text-danger">Couldn't load sheet</p>
            <p className="mt-1 text-fg/80">{error}</p>
          </div>
          <button
            type="button"
            onClick={retrySheetLoad}
            className="inline-flex items-center gap-1.5 rounded-md border border-danger/40 bg-surface px-3 py-1.5 text-sm font-medium hover:bg-surface-2"
          >
            <RefreshCw className="w-4 h-4" aria-hidden />
            <span>Retry</span>
          </button>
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
        onScopeChange={setScope}
        range={range}
        onRangeChange={setRange}
        anchor={anchor}
        onAnchorChange={setAnchor}
        onShiftAnchor={handleShiftAnchor}
      />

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
        <div className="rounded-md border border-border bg-surface p-6 text-sm text-muted space-y-2">
          <p>Loading timesheet hours…</p>
          {retryStatus ? (
            <div className="flex flex-wrap items-center gap-3">
              <span role="status">{formatRetryStatus(retryStatus)}</span>
              <button
                type="button"
                onClick={cancelSlotsLoad}
                className="rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface"
              >
                Cancel
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <>
          {loading && retryStatus ? (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-surface px-4 py-2.5 text-sm text-muted"
            >
              <span>{formatRetryStatus(retryStatus)}</span>
              <button
                type="button"
                onClick={cancelSlotsLoad}
                className="rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface"
              >
                Cancel
              </button>
            </div>
          ) : null}
          {view.kind === 'week' ? (
            <WeekViewTable
              view={view}
              displayMode={settings.displayMode}
              onCellClick={handleWeekCellClick}
            />
          ) : (
            <RangeSummaryTable view={view} />
          )}
        </>
      )}
    </section>
  );
}
