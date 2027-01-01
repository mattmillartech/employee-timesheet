import React, { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { toast } from 'sonner';
import { ChevronLeft, ChevronRight, Calendar, Plus, RefreshCw } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useAuth } from '@/contexts/AuthContext';
import { useSheet } from '@/contexts/SheetContext';
import { useSheetRunner } from '@/hooks/useSheetData';
import { useCreateEmployee } from '@/hooks/useCreateEmployee';
import { useWeekNav } from '@/hooks/useWeekNav';
import { AddEmployeeModal } from '@/components/ui/AddEmployeeModal';
import { EmployeeDropdown } from '@/components/ui/EmployeeDropdown';
import { SheetStateGate } from '@/components/ui/SheetStateGate';
import { WeekStrip } from '@/components/entry/WeekStrip';
import { DayPanel } from '@/components/entry/DayPanel';
import {
  appendRows,
  deleteRow,
  isAccountSwitchedError,
  readEmployeeRow,
  readEmployeeSlots,
  SheetsApiError,
  slotToRowDerived,
  updateRow,
  type RetryInfo,
} from '@/lib/sheetsApi';
import { formatRetryStatus } from '@/lib/resilientFetch';
import {
  addDays,
  dayAbbrev,
  formatWeekRange,
  parseISODate,
  sundayOf,
  toISODate,
} from '@/lib/dateUtils';
import { calculateHours, formatHours, isValidHHMM, isZeroDurationSlot } from '@/lib/timeUtils';
import { EMPLOYEE_RANGE } from '@/lib/constants';
import { tabQueueKey } from '@/lib/tabWriteQueue';
import {
  getEntryDraftSession,
  isEntryDraftSessionActive,
  StaleEntrySessionError,
  type EntryDraftIdentity,
  type EntryDraftSession,
} from '@/lib/entryDraftStore';
import { joinEdit, mergeSlots, sameEntry, slotKey } from '@/lib/slotMerge';
import { translateError, UserFacingError } from '@/lib/errorMessages';
import type { Slot, SlotType } from '@/types';

type PendingState = { saving?: boolean; error?: string | null };
type PendingMap = Record<string, PendingState>;
type FocusTarget = { slotId: string; field: 'start' | 'end' };

/** slotIds are only unique within one employee's list. */
function entryKey(list: string, slotId: string): string {
  return `${list}::${slotId}`;
}

/** A write that may have reached the sheet although it was reported as failed. */
function mayHaveLanded(err: unknown): boolean {
  return !(err instanceof SheetsApiError) || err.status >= 500;
}

function Kbd({ children }: { children: React.ReactNode }): JSX.Element {
  return (
    <kbd className="inline-block px-1.5 py-0.5 rounded border border-border bg-surface text-fg font-mono text-[11px] leading-none align-middle mr-1 last:mr-0">
      {children}
    </kbd>
  );
}

function newSlot(date: string, slotType: SlotType): Slot {
  const day = (() => {
    const d = parseISODate(date);
    return d ? dayAbbrev(d) : '';
  })();
  return {
    slotId:
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    rowIndex: undefined,
    date,
    day,
    slotType,
    start: '',
    end: '',
    hours: 0,
    notes: '',
  };
}

export function EntryPage(): JSX.Element {
  const { email: authEmail } = useAuth();
  const {
    sheetId,
    employees = [],
    activeEmployees,
    settings,
    accountGeneration = 0,
    getAccountGeneration,
  } = useSheet();
  const run = useSheetRunner();
  const navigate = useNavigate();
  const createEmployee = useCreateEmployee();
  const [searchParams] = useSearchParams();

  const accountGenerationRef = useRef(accountGeneration);
  accountGenerationRef.current = accountGeneration;
  const prevAccountGenerationRef = useRef(accountGeneration);
  const readAccountGeneration = useCallback(
    (): number => (getAccountGeneration ? getAccountGeneration() : accountGenerationRef.current),
    [getAccountGeneration],
  );

  const [selectedTab, setSelectedTab] = useState<string>('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryStatus, setRetryStatus] = useState<RetryInfo | null>(null);
  const [pending, setPending] = useState<PendingMap>({});
  const [addOpen, setAddOpen] = useState(false);
  const loadControllerRef = useRef<AbortController | null>(null);

  const requestedTab = (searchParams.get('employee') ?? '').trim();
  const requestedDate = (searchParams.get('date') ?? '').trim();
  const parsedRequestedDate = parseISODate(requestedDate);
  const requestedDateISO = parsedRequestedDate ? toISODate(parsedRequestedDate) : undefined;

  const week = useWeekNav(settings.timezone, requestedDateISO);

  // Ref registry — SlotRow calls registerInput(slotId, field, el) on mount/unmount,
  // EntryPage uses it to programmatically focus the "next logical field".
  const inputRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const pendingFocusRef = useRef<FocusTarget | null>(null);
  // Tracks whether we've applied the smart-default-day pick for the current
  // (employee, week) combo — prevents us from fighting the user on every render.
  const smartDefaultAppliedRef = useRef<string>('');
  // Which employee's slots are currently in state. `reload` writes this just
  // before setSlots(fresh); the merged effect gates on it to avoid running
  // with stale data from the previous employee during the switch.
  const loadedTabRef = useRef<string>('');
  const routeEmployeeAppliedRef = useRef('');
  const selectedTabRef = useRef<string>(selectedTab);
  selectedTabRef.current = selectedTab;
  // Monotonic counter bumped on every employee switch so stale async responses
  // (including A -> B -> A switches) are safely ignored.
  const tabEpochRef = useRef<number>(0);
  // One list per employee and sheet, named by its key in the write queue.
  const listOnScreenRef = useRef('');
  listOnScreenRef.current = tabQueueKey(sheetId, selectedTab);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const captureSession = useCallback((): {
    session: EntryDraftSession;
    expected: EntryDraftIdentity;
  } | null => {
    if (!authEmail) return null;
    const expected: EntryDraftIdentity = { userEmail: authEmail };
    const session = getEntryDraftSession();
    if (!isEntryDraftSessionActive(session, expected)) return null;
    return { session, expected };
  }, [authEmail]);

  const runForSession = useCallback(
    async <T,>(
      session: EntryDraftSession,
      expected: EntryDraftIdentity,
      op: (token: string) => Promise<T>,
    ): Promise<T> => {
      if (!isEntryDraftSessionActive(session, expected)) {
        throw new StaleEntrySessionError();
      }
      const result = await run(async (token) => {
        if (!isEntryDraftSessionActive(session, expected)) {
          throw new StaleEntrySessionError();
        }
        return op(token);
      });
      if (!isEntryDraftSessionActive(session, expected)) {
        throw new StaleEntrySessionError();
      }
      return result;
    },
    [run],
  );

  const updateSlots = useCallback(
    (
      session: EntryDraftSession,
      expected: EntryDraftIdentity,
      list: string,
      change: (prev: Slot[]) => Slot[],
    ): void => {
      if (!isEntryDraftSessionActive(session, expected)) return;
      const next = change(session.lists.get(list) ?? []);
      session.lists.set(list, next);
      if (mountedRef.current && list === listOnScreenRef.current) setSlots(next);
    },
    [],
  );

  const findSlot = useCallback(
    (session: EntryDraftSession, list: string, slotId: string): Slot | undefined =>
      session.lists.get(list)?.find((s) => s.slotId === slotId),
    [],
  );

  /** Take over a fresh read. Edits that are not in the sheet yet are kept. */
  const takeFresh = useCallback(
    (
      session: EntryDraftSession,
      expected: EntryDraftIdentity,
      list: string,
      fresh: Slot[],
      editing?: string,
    ): void => {
      if (!isEntryDraftSessionActive(session, expected)) return;
      updateSlots(session, expected, list, (prev) => {
        const { slots: next, rows } = mergeSlots(prev, fresh, {
          base: (id) => session.base.get(entryKey(list, id)),
          tried: (id) => session.tried.get(entryKey(list, id)),
          keepLocal: (id) =>
            id === editing ||
            session.queued.has(entryKey(list, id)) ||
            session.failed.has(entryKey(list, id)),
          sent: prev.flatMap((s) => session.sent.get(entryKey(list, s.slotId)) ?? []),
        });
        const nextById = new Map(next.map((s) => [s.slotId, s]));
        for (const [id, row] of rows) {
          const key = entryKey(list, id);
          session.base.set(key, row);
          session.deleted.delete(key); // put back by someone else
          const merged = nextById.get(id);
          if (merged && sameEntry(merged, row)) {
            session.sent.delete(key);
            session.tried.delete(key);
            if (session.failed.get(key)?.op === 'save') {
              session.failed.delete(key);
            }
          } else if (session.sent.has(key)) {
            // The uncertain append landed with a rowIndex; any newer local diff is now an update.
            session.sent.delete(key);
          }
        }
        const surviving = new Set(next.map((s) => entryKey(list, s.slotId)));
        const prefix = `${list}::`;
        for (const key of session.failed.keys()) {
          if (key.startsWith(prefix) && !surviving.has(key)) {
            session.failed.delete(key);
          }
        }
        return next;
      });
    },
    [updateSlots],
  );

  const registerInputFor = useCallback(
    (slotId: string) => (field: 'start' | 'end', el: HTMLInputElement | null): void => {
      const key = `${slotId}:${field}`;
      if (el) inputRefs.current.set(key, el);
      else inputRefs.current.delete(key);
    },
    [],
  );

  const focusSlot = useCallback((target: FocusTarget): boolean => {
    const el = inputRefs.current.get(`${target.slotId}:${target.field}`);
    if (el) {
      el.focus();
      el.select();
      return true;
    }
    return false;
  }, []);

  // Pick a sensible default employee when active list changes.
  useEffect(() => {
    if (routeEmployeeAppliedRef.current !== requestedTab && requestedTab) {
      if (activeEmployees.length === 0) return;
      const matched = activeEmployees.find((e) => e.tabName === requestedTab);
      if (matched) {
        routeEmployeeAppliedRef.current = requestedTab;
        if (matched.tabName !== selectedTab) {
          setSelectedTab(matched.tabName);
          return;
        }
      }
    }
    if (selectedTab && activeEmployees.some((e) => e.tabName === selectedTab)) return;
    const first = activeEmployees[0];
    if (first) setSelectedTab(first.tabName);
  }, [activeEmployees, requestedTab, selectedTab]);

  const markPending = useCallback((slotId: string, next: PendingState): void => {
    setPending((prev) => ({ ...prev, [slotId]: { ...prev[slotId], ...next } }));
  }, []);

  const clearPending = useCallback((slotId: string): void => {
    setPending((prev) => {
      if (!(slotId in prev)) return prev;
      const copy = { ...prev };
      delete copy[slotId];
      return copy;
    });
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    setRetryStatus(null);
    if (!selectedTab || !sheetId) return;
    if (!activeEmployees.some((e) => e.tabName === selectedTab)) return;
    const forSheetId = sheetId;
    const forTab = selectedTab;
    const list = tabQueueKey(forSheetId, forTab);
    const forGeneration = accountGenerationRef.current;
    const forEpoch = tabEpochRef.current;
    const captured = captureSession();
    if (!captured) return;
    const { session, expected } = captured;
    const isCurrent = (): boolean =>
      mountedRef.current &&
      isEntryDraftSessionActive(session, expected) &&
      readAccountGeneration() === forGeneration &&
      list === listOnScreenRef.current &&
      tabEpochRef.current === forEpoch;
    const controller = new AbortController();
    loadControllerRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      // In the queue, so the read comes after writes that are still waiting.
      await session.queue.enqueue(list, async () => {
        if (!isCurrent() || controller.signal.aborted) return;
        const fresh = await runForSession(session, expected, (t) =>
          readEmployeeSlots(forSheetId, forTab, t, {
            bypassCache: true,
            signal: controller.signal,
            onRetry: (info) => {
              if (isCurrent() && !controller.signal.aborted) {
                setRetryStatus(info);
              }
            },
          }),
        );
        // The user may have switched employees, accounts, or signed out mid-fetch — drop stale results.
        if (!isCurrent() || controller.signal.aborted) return;
        if (loadedTabRef.current !== forTab) {
          // Back at this employee: empty rows from the last visit are not worth keeping.
          updateSlots(session, expected, list, (prev) =>
            prev.filter((s) => s.rowIndex !== undefined || s.start || s.end || s.notes),
          );
        }
        loadedTabRef.current = forTab;
        takeFresh(session, expected, list, fresh);
        // Entries that could not be saved or deleted on the last visit say so again.
        for (const s of session.lists.get(list) ?? []) {
          const failure = session.failed.get(entryKey(list, s.slotId));
          if (failure) markPending(s.slotId, { saving: false, error: failure.message });
        }
      });
    } catch (err) {
      if (
        controller.signal.aborted ||
        err instanceof StaleEntrySessionError ||
        isAccountSwitchedError(err)
      ) {
        return;
      }
      if (isCurrent()) setLoadError(translateError(err, 'sheet'));
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
      if (isCurrent()) {
        setLoading(false);
        setRetryStatus(null);
      }
    }
  }, [
    activeEmployees,
    captureSession,
    readAccountGeneration,
    runForSession,
    sheetId,
    selectedTab,
    takeFresh,
    updateSlots,
    markPending,
  ]);

  // Reset local EntryPage refs and UI state if the account changes while mounted
  // (e.g., if EntryPage is rendered outside an account-keyed AppShell).
  useEffect(() => {
    if (prevAccountGenerationRef.current === accountGeneration) return;
    prevAccountGenerationRef.current = accountGeneration;
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    tabEpochRef.current += 1;
    loadedTabRef.current = '';
    smartDefaultAppliedRef.current = '';
    routeEmployeeAppliedRef.current = '';
    setSelectedTab('');
    setSlots([]);
    setPending({});
    setLoadError(null);
    setRetryStatus(null);
    setLoading(false);
  }, [accountGeneration]);

  const cancelReload = useCallback((): void => {
    tabEpochRef.current += 1;
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    setLoading(false);
    setRetryStatus(null);
    setLoadError('Loading was cancelled.');
  }, []);

  // When the employee, sheet, or account changes, abort any in-flight read, wipe
  // any slot state left over from the previous view, bump the tab epoch (so a read
  // for the previous employee is dropped; in-session queued writes still go out),
  // invalidate loadedTabRef (so the merged effect skips until reload completes),
  // and reset smart-default. Runs BEFORE the reload effect so reload() captures
  // the new epoch.
  useEffect(() => {
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    tabEpochRef.current += 1;
    setSlots([]);
    setPending({});
    setLoadError(null);
    setRetryStatus(null);
    smartDefaultAppliedRef.current = '';
    loadedTabRef.current = '';
  }, [selectedTab, sheetId, authEmail]);

  useEffect(() => {
    void reload();
    return () => {
      loadControllerRef.current?.abort();
      loadControllerRef.current = null;
    };
  }, [reload]);

  const slotsByDate = useMemo(() => {
    const activeDates = new Set(week.weekDaysISO);
    activeDates.add(week.selectedDate);
    const map = new Map<string, Slot[]>();
    for (const s of slots) {
      if (!activeDates.has(s.date)) continue;
      const arr = map.get(s.date) ?? [];
      arr.push(s);
      map.set(s.date, arr);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => (a.start || '').localeCompare(b.start || ''));
    }
    return map;
  }, [slots, week.weekDaysISO, week.selectedDate]);

  // Merged smart-default + auto-add-placeholder effect.
  //
  // Previous implementation split these into two effects which raced: the
  // auto-add effect dropped an empty placeholder onto Sunday BEFORE
  // smart-default had time to pick the first empty day, so smart-default saw
  // "Sunday has 1 slot" and advanced to Monday. Merging them + counting only
  // PERSISTED slots (rowIndex set) for the smart-default scan fixes it.
  useEffect(() => {
    if (loading || !selectedTab) return;
    // Critical gate: `slots` in state might still be the previous employee's
    // data for one render after a dropdown change (setSlots([]) from the
    // employee-switch effect doesn't commit until the next render). Bail out
    // until reload() confirms the data matches the selected employee.
    if (loadedTabRef.current !== selectedTab) return;
    const weekKey = `${selectedTab}:${week.weekDaysISO[0] ?? ''}`;
    // First visit to this (employee, week): pick the first day with no
    // persisted entries and jump to it.
    if (smartDefaultAppliedRef.current !== weekKey) {
      smartDefaultAppliedRef.current = weekKey;
      // If a route date is provided and falls in this week, honour it instead
      // of picking the first empty day.
      if (requestedDateISO && week.weekDaysISO.includes(requestedDateISO)) {
        if (week.selectedDate !== requestedDateISO) {
          week.setSelectedDate(requestedDateISO);
          return; // next render will fall through to the placeholder branch
        }
        // fall through to placeholder branch
      } else {
        for (const iso of week.weekDaysISO) {
          const hasPersisted = (slotsByDate.get(iso) ?? []).some(
            (s) => s.rowIndex !== undefined,
          );
          if (!hasPersisted) {
            if (week.selectedDate !== iso) {
              week.setSelectedDate(iso);
              return; // next render will fall through to the placeholder branch
            }
            break;
          }
        }
      }
    }
    // Placeholder branch: ensure the currently selected day has at least one
    // row ready for input — the admin should never have to click "Add work
    // slot" before typing on a blank day.
    const currentCount = (slotsByDate.get(week.selectedDate) ?? []).length;
    if (currentCount === 0) {
      const captured = captureSession();
      if (!captured) return;
      const fresh = newSlot(week.selectedDate, 'work');
      updateSlots(captured.session, captured.expected, listOnScreenRef.current, (prev) => [
        ...prev,
        fresh,
      ]);
      pendingFocusRef.current = { slotId: fresh.slotId, field: 'start' };
    }
  }, [captureSession, loading, requestedDateISO, selectedTab, slotsByDate, updateSlots, week]);

  // Consume pendingFocusRef after each render — the new input has had a chance
  // to mount and register itself, so we can now focus it.
  useEffect(() => {
    if (!pendingFocusRef.current) return;
    const target = pendingFocusRef.current;
    const id = window.setTimeout(() => {
      if (focusSlot(target)) {
        pendingFocusRef.current = null;
      }
    }, 0);
    return () => window.clearTimeout(id);
  });

  // Queue focus on whatever the "first reasonable input" is for a given day.
  // The pending-focus effect consumes this after the DOM settles.
  const queueFocusOnDay = useCallback(
    (iso: string): void => {
      const dayList =
        slotsByDate.get(iso) ??
        (captureSession()?.session.lists.get(listOnScreenRef.current) ?? [])
          .filter((s) => s.date === iso)
          .sort((a, b) => (a.start || '').localeCompare(b.start || ''));
      const incomplete = dayList.find((s) => !isValidHHMM(s.start) || !isValidHHMM(s.end));
      if (incomplete) {
        pendingFocusRef.current = {
          slotId: incomplete.slotId,
          field: isValidHHMM(incomplete.start) ? 'end' : 'start',
        };
        return;
      }
      const first = dayList[0];
      if (first) {
        pendingFocusRef.current = { slotId: first.slotId, field: 'start' };
        return;
      }
      // Empty day — the day-change effect will add a placeholder and itself
      // queue focus on the new slot's Start field.
    },
    [captureSession, slotsByDate],
  );

  // Global keyboard shortcuts for day + week navigation. Work regardless of
  // which input currently has focus so the admin can move between days
  // without tabbing back up to the week strip first. Uses Alt+arrows /
  // Alt+PageUp/Down — these don't conflict with text-field caret movement
  // and the preventDefault silences the browser's Alt+← back-navigation.
  useEffect(() => {
    const handler = (e: KeyboardEvent): void => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      let direction: 'prev-day' | 'next-day' | 'prev-week' | 'next-week';
      switch (e.key) {
        case 'ArrowLeft':
        case 'ArrowUp':
          direction = 'prev-day';
          break;
        case 'ArrowRight':
        case 'ArrowDown':
          direction = 'next-day';
          break;
        case 'PageUp':
          direction = 'prev-week';
          break;
        case 'PageDown':
          direction = 'next-week';
          break;
        default:
          return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (direction === 'prev-day' || direction === 'next-day') {
        const days = week.weekDaysISO;
        const idx = days.indexOf(week.selectedDate);
        if (idx < 0) return;
        const nextIdx = direction === 'next-day' ? idx + 1 : idx - 1;
        if (nextIdx < 0 || nextIdx > 6) {
          // Wrap into the previous week's Saturday or next week's Sunday.
          const current = parseISODate(week.selectedDate);
          if (!current) return;
          const targetDate = addDays(current, nextIdx < 0 ? -1 : 1);
          const targetISO = toISODate(targetDate);
          // Skip smart-default override for this explicit cross-week wrap.
          smartDefaultAppliedRef.current = `${selectedTabRef.current}:${toISODate(sundayOf(targetDate))}`;
          week.gotoDate(targetISO);
          queueFocusOnDay(targetISO);
          return;
        }
        const target = days[nextIdx];
        if (target && target !== week.selectedDate) {
          week.setSelectedDate(target);
          queueFocusOnDay(target);
        }
        return;
      }
      if (direction === 'prev-week') week.gotoPrevWeek();
      if (direction === 'next-week') week.gotoNextWeek();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [week, queueFocusOnDay]);


  /**
   * Find an entry in the sheet right now and take over what changed there. Someone
   * else may have added, deleted or edited rows since the page read them, so the row
   * is read again before it is written to; when it holds something else, the whole
   * tab is read. Returns the entry, or undefined when it is no longer in the sheet.
   */
  const lookUp = useCallback(
    async (
      session: EntryDraftSession,
      expected: EntryDraftIdentity,
      forSheetId: string,
      forTab: string,
      list: string,
      slotId: string,
    ): Promise<Slot | undefined> => {
      if (!isEntryDraftSessionActive(session, expected)) {
        throw new StaleEntrySessionError();
      }
      const key = entryKey(list, slotId);
      const rowIndex = findSlot(session, list, slotId)?.rowIndex;
      if (rowIndex !== undefined) {
        const row = await runForSession(session, expected, (t) =>
          readEmployeeRow(forSheetId, forTab, rowIndex, t),
        );
        const base = session.base.get(key);
        const tried = session.tried.get(key);
        if (row && [base, tried].some((s) => s && slotKey(s) === slotKey(row))) {
          const now = findSlot(session, list, slotId);
          const joined = now && joinEdit(now, tried && sameEntry(tried, row) ? tried : base, row);
          if (joined && joined !== now) {
            updateSlots(session, expected, list, (prev) =>
              prev.map((s) => (s === now ? joined : s)),
            );
          }
          session.base.set(key, row);
          return findSlot(session, list, slotId);
        }
      }
      const fresh = await runForSession(session, expected, (t) =>
        readEmployeeSlots(forSheetId, forTab, t, { bypassCache: true }),
      );
      takeFresh(session, expected, list, fresh, slotId);
      return findSlot(session, list, slotId);
    },
    [runForSession, findSlot, takeFresh, updateSlots],
  );

  /** Write one entry to the sheet. Runs in the write queue. */
  const writeSlot = useCallback(
    async (
      session: EntryDraftSession,
      expected: EntryDraftIdentity,
      forSheetId: string,
      forTab: string,
      list: string,
      slotId: string,
    ): Promise<void> => {
      if (!isEntryDraftSessionActive(session, expected)) {
        throw new StaleEntrySessionError();
      }
      const key = entryKey(list, slotId);
      const slot = await lookUp(session, expected, forSheetId, forTab, list, slotId);
      if (!isEntryDraftSessionActive(session, expected)) {
        throw new StaleEntrySessionError();
      }
      if (!slot) {
        throw new UserFacingError(
          'this entry is no longer in the sheet. The list now shows what is there.',
        );
      }
      const base = slot.rowIndex === undefined ? undefined : session.base.get(key);
      const twin = (session.lists.get(list) ?? []).some(
        (s) => s.slotId !== slotId && s.rowIndex !== undefined && slotKey(s) === slotKey(slot),
      );
      if (twin && (!base || slotKey(base) !== slotKey(slot))) {
        throw new UserFacingError(
          `there is already a ${slot.slotType} entry at ${slot.start} on this day. Change that one instead.`,
        );
      }
      const complete = isValidHHMM(slot.start) && isValidHHMM(slot.end);
      const row = slotToRowDerived({
        date: slot.date,
        slotType: slot.slotType,
        start: slot.start,
        end: slot.end,
        hours: complete ? calculateHours(slot.start, slot.end, slot.slotType) : 0,
        notes: slot.notes,
      });

      const rowIndex = slot.rowIndex;
      if (rowIndex !== undefined) {
        session.sent.delete(key);
        if (base && sameEntry(base, slot)) {
          session.tried.delete(key);
          return;
        }
        session.tried.set(key, slot);
        await runForSession(session, expected, (t) =>
          updateRow(forSheetId, forTab, rowIndex, row, t, `A${rowIndex}:G${rowIndex}`),
        );
        session.tried.delete(key);
        session.base.set(key, slot);
        return;
      }

      session.sent.set(key, slot);
      let added: number | null;
      try {
        added = await runForSession(session, expected, (t) =>
          appendRows(forSheetId, forTab, [row], t, EMPLOYEE_RANGE),
        );
      } catch (err) {
        if (err instanceof StaleEntrySessionError || !isEntryDraftSessionActive(session, expected)) {
          throw new StaleEntrySessionError();
        }
        if (!mayHaveLanded(err)) session.sent.delete(key);
        throw err;
      }
      if (added === null) {
        // Google didn't say where the row went, so read the list again.
        await lookUp(session, expected, forSheetId, forTab, list, slotId);
      } else {
        const at = added;
        session.base.set(key, { ...slot, rowIndex: at });
        updateSlots(session, expected, list, (prev) =>
          prev.map((s) => (s.slotId === slotId ? { ...s, rowIndex: at } : s)),
        );
      }
      session.sent.delete(key);
    },
    [runForSession, lookUp, updateSlots],
  );

  // Every write for one employee goes through one queue, one at a time. Row
  // numbers move when a row is deleted, so each write looks its row up when its
  // turn comes, never when it was asked for.
  const persistSlot = useCallback(
    async (slotId: string): Promise<void> => {
      const forSheetId = sheetId;
      const forTab = selectedTabRef.current;
      if (!forTab || !forSheetId) return;
      const list = tabQueueKey(forSheetId, forTab);
      const forGeneration = accountGenerationRef.current;
      const key = entryKey(list, slotId);
      const captured = captureSession();
      if (!captured) return;
      const { session, expected } = captured;
      const isSameAccount = (): boolean =>
        isEntryDraftSessionActive(session, expected) && readAccountGeneration() === forGeneration;
      const onScreen = (): boolean =>
        mountedRef.current && isSameAccount() && listOnScreenRef.current === list;
      // New rows (no rowIndex yet) wait for a complete start + end pair before
      // appending. Existing rows always write through, even if one field is
      // still malformed — otherwise a row that landed in the sheet with a
      // non-padded time (e.g. "0:00", "2:15", "9:30") becomes un-fixable from
      // the UI: you can't repair End while Start is invalid, and vice versa.
      const canWrite = (s: Slot): boolean =>
        s.rowIndex !== undefined ||
        (isValidHHMM(s.start) && isValidHHMM(s.end) && !isZeroDurationSlot(s.start, s.end));

      const asked = findSlot(session, list, slotId);
      if (!asked || !canWrite(asked)) return;
      markPending(slotId, { saving: true, error: null });
      if (session.queued.has(key)) return;
      session.queued.add(key);

      await session.queue.enqueue(list, async () => {
        if (!isSameAccount()) return;
        session.queued.delete(key);
        const slot = findSlot(session, list, slotId);
        if (session.deleted.has(key) || (slot && !canWrite(slot))) {
          if (onScreen()) clearPending(slotId);
          return;
        }
        try {
          await writeSlot(session, expected, forSheetId, forTab, list, slotId);
          if (!isSameAccount()) return;
          // An edit made meanwhile has its own write in the queue by now.
          if (session.queued.has(key)) return;
          session.failed.delete(key);
          if (onScreen()) clearPending(slotId);
        } catch (err) {
          if (
            err instanceof StaleEntrySessionError ||
            isAccountSwitchedError(err) ||
            !isSameAccount()
          ) {
            return;
          }
          const msg = translateError(err, 'sheet');
          if (findSlot(session, list, slotId)) {
            session.failed.set(key, { op: 'save', message: msg });
            if (onScreen()) markPending(slotId, { saving: false, error: msg });
          } else {
            session.failed.delete(key);
            if (onScreen()) clearPending(slotId);
          }
          toast.error(`Save failed: ${msg}`);
        }
      });
    },
    [captureSession, sheetId, readAccountGeneration, findSlot, writeSlot, markPending, clearPending],
  );

  const handleSlotChange = useCallback(
    (slotId: string, partial: Partial<Slot>): void => {
      const captured = captureSession();
      if (!captured) return;
      updateSlots(captured.session, captured.expected, listOnScreenRef.current, (prev) =>
        prev.map((s) => (s.slotId === slotId ? { ...s, ...partial } : s)),
      );
      void persistSlot(slotId);
    },
    [captureSession, persistSlot, updateSlots],
  );

  const handleSlotDelete = useCallback(
    async (slotId: string): Promise<void> => {
      const forSheetId = sheetId;
      const forTab = selectedTabRef.current;
      if (!forTab || !forSheetId) return;
      const list = tabQueueKey(forSheetId, forTab);
      const forGeneration = accountGenerationRef.current;
      const key = entryKey(list, slotId);
      const captured = captureSession();
      if (!captured) return;
      const { session, expected } = captured;
      const isSameAccount = (): boolean =>
        isEntryDraftSessionActive(session, expected) && readAccountGeneration() === forGeneration;
      const onScreen = (): boolean =>
        mountedRef.current && isSameAccount() && listOnScreenRef.current === list;
      markPending(slotId, { saving: true, error: null });
      await session.queue.enqueue(list, async () => {
        if (!isSameAccount()) return;
        try {
          // The entry leaves the screen only after the sheet confirmed: a user who
          // deletes and then navigates would otherwise see it come back.
          const slot = findSlot(session, list, slotId);
          const inSheet = slot && (slot.rowIndex !== undefined || session.sent.has(key));
          // Undefined: it is gone from the sheet already, so there is nothing to delete.
          const row = inSheet
            ? (await lookUp(session, expected, forSheetId, forTab, list, slotId))?.rowIndex
            : undefined;
          if (!isSameAccount()) return;
          if (row !== undefined) {
            await runForSession(session, expected, (t) => deleteRow(forSheetId, forTab, row, t));
          }
          if (!isSameAccount()) return;
          // Rows below move up by one in the sheet, so they do here too.
          updateSlots(session, expected, list, (prev) =>
            prev
              .filter((s) => s.slotId !== slotId)
              .map((s) =>
                row !== undefined && s.rowIndex !== undefined && s.rowIndex > row
                  ? { ...s, rowIndex: s.rowIndex - 1 }
                  : s,
              ),
          );
          session.deleted.add(key);
          session.base.delete(key);
          session.tried.delete(key);
          session.sent.delete(key);
          session.failed.delete(key);
          if (onScreen()) clearPending(slotId);
        } catch (err) {
          if (
            err instanceof StaleEntrySessionError ||
            isAccountSwitchedError(err) ||
            !isSameAccount()
          ) {
            return;
          }
          const msg = translateError(err, 'sheet');
          if (findSlot(session, list, slotId)) {
            session.failed.set(key, { op: 'delete', message: msg });
            if (onScreen()) markPending(slotId, { saving: false, error: msg });
          } else {
            session.failed.delete(key);
            if (onScreen()) clearPending(slotId);
          }
          toast.error(`Delete failed: ${msg}`);
        }
      });
    },
    [
      captureSession,
      runForSession,
      sheetId,
      readAccountGeneration,
      updateSlots,
      findSlot,
      lookUp,
      markPending,
      clearPending,
    ],
  );

  const handleAddSlot = useCallback(
    (slotType: SlotType): Slot | undefined => {
      const captured = captureSession();
      if (!captured) return undefined;
      const fresh = newSlot(week.selectedDate, slotType);
      updateSlots(captured.session, captured.expected, listOnScreenRef.current, (prev) => [
        ...prev,
        fresh,
      ]);
      pendingFocusRef.current = { slotId: fresh.slotId, field: 'start' };
      return fresh;
    },
    [captureSession, updateSlots, week.selectedDate],
  );

  // Ctrl+Enter inside any slot row — add another work slot to the same day and
  // immediately focus its Start field.
  const handleAddAnother = useCallback((): void => {
    handleAddSlot('work');
  }, [handleAddSlot]);

  // Enter on the End field — save (already committed via TimeInput), then
  // advance focus to the next logical field:
  //   1. A later slot on this day with an empty Start or End
  //   2. Otherwise, the next day in the week that has no entries (auto-adds an
  //      empty work slot via the day-change effect)
  //   3. If every day has entries, add a fresh slot to the current day
  const handleEndEnter = useCallback(
    (fromSlotId: string): void => {
      const currentDaySlots = slotsByDate.get(week.selectedDate) ?? [];
      const idx = currentDaySlots.findIndex((s) => s.slotId === fromSlotId);
      for (let i = idx + 1; i < currentDaySlots.length; i++) {
        const s = currentDaySlots[i];
        if (!s) continue;
        if (!isValidHHMM(s.start)) {
          pendingFocusRef.current = { slotId: s.slotId, field: 'start' };
          return;
        }
        if (!isValidHHMM(s.end)) {
          pendingFocusRef.current = { slotId: s.slotId, field: 'end' };
          return;
        }
      }
      // No more incomplete slots on this day — advance to the next day that
      // either has no entries OR has an incomplete slot.
      const days = week.weekDaysISO;
      const currentIdx = days.indexOf(week.selectedDate);
      for (let step = 1; step <= days.length; step++) {
        const nextIdx = (currentIdx + step) % days.length;
        const nextDate = days[nextIdx];
        if (!nextDate) continue;
        const list = slotsByDate.get(nextDate) ?? [];
        if (list.length === 0) {
          week.setSelectedDate(nextDate);
          // Day-change effect will auto-add the empty slot + set pendingFocus.
          return;
        }
        const incomplete = list.find((s) => !isValidHHMM(s.start) || !isValidHHMM(s.end));
        if (incomplete) {
          week.setSelectedDate(nextDate);
          pendingFocusRef.current = {
            slotId: incomplete.slotId,
            field: isValidHHMM(incomplete.start) ? 'end' : 'start',
          };
          return;
        }
      }
      // Every day in this week has complete entries. Add a new slot here so
      // the user can keep typing without hunting for the "Add slot" button.
      handleAddSlot('work');
    },
    [slotsByDate, week, handleAddSlot],
  );

  const handleSlotRetry = useCallback(
    (slotId: string): void => {
      const captured = captureSession();
      if (!captured) return;
      const failure = captured.session.failed.get(entryKey(listOnScreenRef.current, slotId));
      if (failure?.op === 'delete') {
        void handleSlotDelete(slotId);
        return;
      }
      void persistSlot(slotId);
    },
    [captureSession, handleSlotDelete, persistSlot],
  );

  const errorsByDate = useMemo(() => {
    const counts = new Map<string, number>();
    for (const [iso, daySlots] of slotsByDate) {
      let count = 0;
      for (const s of daySlots) {
        if (pending[s.slotId]?.error) count += 1;
      }
      if (count > 0) counts.set(iso, count);
    }
    return counts;
  }, [slotsByDate, pending]);

  const weekTotal = useMemo(
    () =>
      week.weekDaysISO.reduce(
        (sum, iso) => sum + (slotsByDate.get(iso)?.reduce((a, s) => a + s.hours, 0) ?? 0),
        0,
      ),
    [week.weekDaysISO, slotsByDate],
  );

  const handleCreateEmployee = useCallback(
    async (input: { displayName: string; tabName: string }): Promise<void> => {
      await createEmployee(input);
      setSelectedTab(input.tabName);
    },
    [createEmployee],
  );

  const currentDaySlots = slotsByDate.get(week.selectedDate) ?? [];

  if (activeEmployees.length === 0) {
    return (
      <SheetStateGate>
        <section className="space-y-5">
          <header className="flex flex-wrap items-center gap-3">
            <EmployeeDropdown
              employees={activeEmployees}
              value={selectedTab}
              onChange={setSelectedTab}
              onAddEmployee={() => setAddOpen(true)}
              onManage={() => void navigate('/settings')}
            />
          </header>
          <div className="rounded-md border border-border bg-surface p-4 text-sm flex flex-wrap items-center justify-between gap-3">
            <p>
              No active employees yet. Add your first employee or manage the roster in{' '}
              <Link to="/settings" className="text-primary underline-offset-2 hover:underline">
                Settings
              </Link>
              .
            </p>
            <button
              type="button"
              onClick={() => setAddOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md bg-primary text-primary-fg px-3 py-1.5 text-sm font-medium hover:opacity-90"
            >
              <Plus className="w-4 h-4" aria-hidden />
              <span>Add Employee</span>
            </button>
          </div>
          <AddEmployeeModal
            open={addOpen}
            onClose={() => setAddOpen(false)}
            onCreate={handleCreateEmployee}
            existing={employees}
          />
        </section>
      </SheetStateGate>
    );
  }

  return (
    <SheetStateGate>
      <section className="space-y-5">
        <header className="flex flex-wrap items-center gap-3">
          <EmployeeDropdown
            employees={activeEmployees}
            value={selectedTab}
            onChange={setSelectedTab}
            onAddEmployee={() => setAddOpen(true)}
            onManage={() => void navigate('/settings')}
          />
        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            onClick={week.gotoPrevWeek}
            aria-label="Previous week"
            className="p-2 rounded-md hover:bg-surface-2"
          >
            <ChevronLeft className="w-4 h-4" aria-hidden />
          </button>
          <button
            type="button"
            onClick={week.gotoThisWeek}
            className="inline-flex items-center gap-1.5 text-sm px-3 py-1.5 rounded-md border border-border bg-surface hover:bg-surface-2"
          >
            <Calendar className="w-4 h-4" aria-hidden />
            <span>{formatWeekRange(week.sunday)}</span>
          </button>
          <button
            type="button"
            onClick={week.gotoNextWeek}
            aria-label="Next week"
            className="p-2 rounded-md hover:bg-surface-2"
          >
            <ChevronRight className="w-4 h-4" aria-hidden />
          </button>
        </div>
        <div className="ml-auto font-mono tabular-nums text-sm text-muted">
          Week total:{' '}
          <span className="text-fg font-medium">{formatHours(weekTotal)}h</span>
        </div>
      </header>

      {loadError ? (
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm space-y-2">
          <div>
            <p className="font-medium text-danger">Couldn't load slots</p>
            <p className="mt-1 text-fg/80">{loadError}</p>
          </div>
          <button
            type="button"
            onClick={() => void reload()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md border border-danger/40 bg-surface px-3 py-1.5 text-sm font-medium hover:bg-surface-2 disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
            <span>{loading ? 'Retrying…' : 'Retry'}</span>
          </button>
        </div>
      ) : null}

      <WeekStrip
        sunday={week.sunday}
        selectedDate={week.selectedDate}
        slotsByDate={slotsByDate}
        errorsByDate={errorsByDate}
        onSelect={week.setSelectedDate}
      />

      {loading && slots.length === 0 ? (
        <div className="rounded-xl border border-border bg-surface p-6 text-sm text-muted space-y-2">
          <p>Loading…</p>
          {retryStatus ? (
            <div className="flex flex-wrap items-center gap-3">
              <span role="status">{formatRetryStatus(retryStatus)}</span>
              <button
                type="button"
                onClick={cancelReload}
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
                onClick={cancelReload}
                className="rounded-md border border-border bg-surface-2 px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface"
              >
                Cancel
              </button>
            </div>
          ) : null}
          <DayPanel
            date={week.selectedDate}
            slots={currentDaySlots}
            displayMode={settings.displayMode}
            pendingBySlotId={pending}
            onSlotChange={handleSlotChange}
            onSlotDelete={handleSlotDelete}
            onSlotRetry={handleSlotRetry}
            onAddSlot={(type) => void handleAddSlot(type)}
            registerInputFor={registerInputFor}
            onEndEnter={handleEndEnter}
            onAddAnother={handleAddAnother}
          />
        </>
      )}

      <aside
        aria-label="Keyboard shortcuts"
        className="rounded-lg border border-border/70 bg-surface-2/60 p-3 text-xs no-print"
      >
        <div className="font-medium text-fg mb-2">Keyboard shortcuts</div>
        <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-muted">
          {settings.displayMode === '12h' ? (
            <li>
              <Kbd>7:00 AM</Kbd>
              <span className="ml-2">
                Type 12-hour times (e.g. <span className="font-mono">330pm</span>) or 4 digits (
                <span className="font-mono">0700</span>), then <Kbd>Enter</Kbd> or <Kbd>Tab</Kbd> to
                commit and advance
              </span>
            </li>
          ) : (
            <li>
              <Kbd>0700</Kbd>
              <span className="ml-2">
                Type 4 digits — auto-formats to <span className="font-mono">07:00</span> and
                hops to the End field
              </span>
            </li>
          )}
          <li>
            <Kbd>Tab</Kbd>
            <span className="ml-2">Start → End within the same slot</span>
          </li>
          <li>
            <Kbd>Enter</Kbd>
            <span className="ml-2">
              Save + advance to next empty field (next day once this day is done)
            </span>
          </li>
          <li>
            <Kbd>Ctrl</Kbd>
            <Kbd>Enter</Kbd>
            <span className="ml-2">Add another slot to the current day</span>
          </li>
          <li>
            <Kbd>Esc</Kbd>
            <span className="ml-2">Cancel current edit, revert to saved value</span>
          </li>
          <li>
            <Kbd>Alt</Kbd>
            <Kbd>←</Kbd>
            <span className="mx-1 text-muted">/</span>
            <Kbd>Alt</Kbd>
            <Kbd>→</Kbd>
            <span className="ml-2">
              Previous / next day — works from any input (also <Kbd>Alt</Kbd>
              <Kbd>↑</Kbd> / <Kbd>↓</Kbd>)
            </span>
          </li>
          <li>
            <Kbd>Alt</Kbd>
            <Kbd>PgUp</Kbd>
            <span className="mx-1 text-muted">/</span>
            <Kbd>Alt</Kbd>
            <Kbd>PgDn</Kbd>
            <span className="ml-2">Previous / next week</span>
          </li>
          <li>
            <Kbd>←</Kbd>
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd>
            <Kbd>→</Kbd>
            <span className="ml-2">Change day when the week strip is focused</span>
          </li>
        </ul>
      </aside>
      <AddEmployeeModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onCreate={handleCreateEmployee}
        existing={employees}
      />
      </section>
    </SheetStateGate>
  );
}
