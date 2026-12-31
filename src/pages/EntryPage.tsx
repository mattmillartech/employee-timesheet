import React, { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { toast } from 'sonner';
import { ChevronLeft, ChevronRight, Calendar, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'react-router';
import { useSheet } from '@/contexts/SheetContext';
import { useSheetRunner } from '@/hooks/useSheetData';
import { useWeekNav } from '@/hooks/useWeekNav';
import { EmployeeDropdown } from '@/components/ui/EmployeeDropdown';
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
import { dayAbbrev, formatWeekRange, parseISODate, toISODate } from '@/lib/dateUtils';
import { calculateHours, formatHours, isValidHHMM } from '@/lib/timeUtils';
import { EMPLOYEE_RANGE } from '@/lib/constants';
import { tabQueueKey, TabWriteQueue } from '@/lib/tabWriteQueue';
import { joinEdit, mergeSlots, sameEntry, slotKey } from '@/lib/slotMerge';
import type { Slot, SlotType } from '@/types';

type PendingState = { saving?: boolean; error?: string | null };
type PendingMap = Record<string, PendingState>;
type FocusTarget = { slotId: string; field: 'start' | 'end' };

/** slotIds are only unique within one employee's list. */
function entryKey(list: string, slotId: string): string {
  return `${list}::${slotId}`;
}

// Shared by every visit to the page, so a reload after coming back waits for
// writes that are still on their way.
const tabWriteQueue = new TabWriteQueue();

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
  const {
    sheetId,
    activeEmployees,
    settings,
    status,
    error: sheetError,
    retryStatus: sheetRetryStatus,
    cancelLoad: cancelSheetLoad,
    retryLoad: retrySheetLoad,
    accountGeneration = 0,
    getAccountGeneration,
  } = useSheet();
  const run = useSheetRunner();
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
  // The local rows of every employee opened here. This is the source of truth:
  // queued writes read it when their turn comes, also after a switch to another
  // employee. `slots` in state is the copy that is on screen.
  const listsRef = useRef<Map<string, Slot[]>>(new Map());
  // The maps below are all by entryKey.
  // Entries with a write in the queue that has not started yet. A later edit
  // needs no second write: the first one sends the newest values.
  const queuedRef = useRef<Set<string>>(new Set());
  // What the sheet held for an entry when this page last looked.
  const baseRef = useRef<Map<string, Slot>>(new Map());
  // An update without a clear answer: the row may hold this or what it held before.
  const triedRef = useRef<Map<string, Slot>>(new Map());
  // New entries that were sent without a clear answer. They are looked up in the
  // sheet before they are sent again, so an entry is never added twice.
  const sentRef = useRef<Map<string, Slot>>(new Map());
  // Entries whose last save failed, with the reason. Their edit must not be lost.
  const failedRef = useRef<Map<string, string>>(new Map());
  const deletedRef = useRef<Set<string>>(new Set());

  const updateSlots = useCallback((list: string, change: (prev: Slot[]) => Slot[]): void => {
    const next = change(listsRef.current.get(list) ?? []);
    listsRef.current.set(list, next);
    if (list === listOnScreenRef.current) setSlots(next);
  }, []);

  const findSlot = useCallback(
    (list: string, slotId: string): Slot | undefined =>
      listsRef.current.get(list)?.find((s) => s.slotId === slotId),
    [],
  );

  /** Take over a fresh read. Edits that are not in the sheet yet are kept. */
  const takeFresh = useCallback(
    (list: string, fresh: Slot[], editing?: string): void => {
      updateSlots(list, (prev) => {
        const { slots: next, rows } = mergeSlots(prev, fresh, {
          base: (id) => baseRef.current.get(entryKey(list, id)),
          tried: (id) => triedRef.current.get(entryKey(list, id)),
          keepLocal: (id) =>
            id === editing ||
            queuedRef.current.has(entryKey(list, id)) ||
            failedRef.current.has(entryKey(list, id)),
          sent: prev.flatMap((s) => sentRef.current.get(entryKey(list, s.slotId)) ?? []),
        });
        for (const [id, row] of rows) {
          baseRef.current.set(entryKey(list, id), row);
          deletedRef.current.delete(entryKey(list, id)); // put back by someone else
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
    const forTab = selectedTab;
    const list = tabQueueKey(sheetId, forTab);
    const forGeneration = accountGenerationRef.current;
    const queueKey = `${forGeneration}::${list}`;
    const forEpoch = tabEpochRef.current;
    const isCurrent = (): boolean =>
      readAccountGeneration() === forGeneration &&
      list === listOnScreenRef.current &&
      tabEpochRef.current === forEpoch;
    const controller = new AbortController();
    loadControllerRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      // In the queue, so the read comes after writes that are still waiting.
      await tabWriteQueue.enqueue(queueKey, async () => {
        if (!isCurrent() || controller.signal.aborted) return;
        const fresh = await run((t) =>
          readEmployeeSlots(sheetId, forTab, t, {
            bypassCache: true,
            signal: controller.signal,
            onRetry: (info) => {
              if (isCurrent() && !controller.signal.aborted) {
                setRetryStatus(info);
              }
            },
          }),
        );
        // The user may have switched employees or accounts mid-fetch — drop stale results.
        if (!isCurrent() || controller.signal.aborted) return;
        if (loadedTabRef.current !== forTab) {
          // Back at this employee: empty rows from the last visit are not worth keeping.
          updateSlots(list, (prev) =>
            prev.filter((s) => s.rowIndex !== undefined || s.start || s.end || s.notes),
          );
        }
        loadedTabRef.current = forTab;
        takeFresh(list, fresh);
        // Entries that could not be saved on the last visit say so again.
        for (const s of listsRef.current.get(list) ?? []) {
          const error = failedRef.current.get(entryKey(list, s.slotId));
          if (error) markPending(s.slotId, { saving: false, error });
        }
      });
    } catch (err) {
      if (controller.signal.aborted || isAccountSwitchedError(err)) return;
      if (isCurrent()) setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (loadControllerRef.current === controller) {
        loadControllerRef.current = null;
      }
      if (isCurrent()) {
        setLoading(false);
        setRetryStatus(null);
      }
    }
  }, [activeEmployees, run, sheetId, selectedTab, readAccountGeneration, takeFresh, updateSlots, markPending]);

  // Reset all cross-account refs and state if the account changes while mounted
  // (e.g., if EntryPage is rendered outside an account-keyed AppShell).
  useEffect(() => {
    if (prevAccountGenerationRef.current === accountGeneration) return;
    prevAccountGenerationRef.current = accountGeneration;
    loadControllerRef.current?.abort();
    loadControllerRef.current = null;
    tabEpochRef.current += 1;
    listsRef.current.clear();
    queuedRef.current.clear();
    baseRef.current.clear();
    triedRef.current.clear();
    sentRef.current.clear();
    failedRef.current.clear();
    deletedRef.current.clear();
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

  // When the employee changes, abort any in-flight read, wipe any slot state left
  // over from the previous employee, bump the tab epoch (so a read for the previous
  // employee is dropped; its queued writes still go out), invalidate loadedTabRef
  // (so the merged effect skips until reload completes), and reset smart-default.
  // Runs BEFORE the reload effect so reload() captures the new epoch.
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
  }, [selectedTab, sheetId]);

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
      const fresh = newSlot(week.selectedDate, 'work');
      updateSlots(listOnScreenRef.current, (prev) => [...prev, fresh]);
      pendingFocusRef.current = { slotId: fresh.slotId, field: 'start' };
    }
  }, [loading, requestedDateISO, selectedTab, slotsByDate, updateSlots, week]);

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
      const dayList = slotsByDate.get(iso) ?? [];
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
    [slotsByDate],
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
        if (nextIdx < 0) {
          // Wrap into the previous week's Saturday.
          week.gotoPrevWeek();
          return;
        }
        if (nextIdx > 6) {
          week.gotoNextWeek();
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
    async (forTab: string, list: string, slotId: string): Promise<Slot | undefined> => {
      const key = entryKey(list, slotId);
      const rowIndex = findSlot(list, slotId)?.rowIndex;
      if (rowIndex !== undefined) {
        const row = await run((t) => readEmployeeRow(sheetId, forTab, rowIndex, t));
        const base = baseRef.current.get(key);
        const tried = triedRef.current.get(key);
        if (row && [base, tried].some((s) => s && slotKey(s) === slotKey(row))) {
          const now = findSlot(list, slotId);
          const joined = now && joinEdit(now, tried && sameEntry(tried, row) ? tried : base, row);
          if (joined && joined !== now) {
            updateSlots(list, (prev) => prev.map((s) => (s === now ? joined : s)));
          }
          baseRef.current.set(key, row);
          return findSlot(list, slotId);
        }
      }
      const fresh = await run((t) => readEmployeeSlots(sheetId, forTab, t, { bypassCache: true }));
      takeFresh(list, fresh, slotId);
      return findSlot(list, slotId);
    },
    [run, sheetId, findSlot, takeFresh, updateSlots],
  );

  /** Write one entry to the sheet. Runs in the write queue. */
  const writeSlot = useCallback(
    async (forTab: string, list: string, slotId: string): Promise<void> => {
      const key = entryKey(list, slotId);
      const slot = await lookUp(forTab, list, slotId);
      if (!slot) {
        throw new Error('this entry is no longer in the sheet. The list now shows what is there.');
      }
      const base = slot.rowIndex === undefined ? undefined : baseRef.current.get(key);
      const twin = (listsRef.current.get(list) ?? []).some(
        (s) => s.slotId !== slotId && s.rowIndex !== undefined && slotKey(s) === slotKey(slot),
      );
      if (twin && (!base || slotKey(base) !== slotKey(slot))) {
        throw new Error(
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
        sentRef.current.delete(key);
        if (base && sameEntry(base, slot)) {
          triedRef.current.delete(key);
          return;
        }
        triedRef.current.set(key, slot);
        await run((t) => updateRow(sheetId, forTab, rowIndex, row, t, `A${rowIndex}:G${rowIndex}`));
        triedRef.current.delete(key);
        baseRef.current.set(key, slot);
        return;
      }

      sentRef.current.set(key, slot);
      let added: number | null;
      try {
        added = await run((t) => appendRows(sheetId, forTab, [row], t, EMPLOYEE_RANGE));
      } catch (err) {
        if (!mayHaveLanded(err)) sentRef.current.delete(key);
        throw err;
      }
      if (added === null) {
        // Google didn't say where the row went, so read the list again.
        await lookUp(forTab, list, slotId);
      } else {
        const at = added;
        baseRef.current.set(key, { ...slot, rowIndex: at });
        updateSlots(list, (prev) =>
          prev.map((s) => (s.slotId === slotId ? { ...s, rowIndex: at } : s)),
        );
      }
      sentRef.current.delete(key);
    },
    [run, sheetId, lookUp, updateSlots],
  );

  // Every write for one employee goes through one queue, one at a time. Row
  // numbers move when a row is deleted, so each write looks its row up when its
  // turn comes, never when it was asked for.
  const persistSlot = useCallback(
    async (slotId: string): Promise<void> => {
      const forTab = selectedTabRef.current;
      if (!forTab || !sheetId) return;
      const list = tabQueueKey(sheetId, forTab);
      const forGeneration = accountGenerationRef.current;
      const queueKey = `${forGeneration}::${list}`;
      const key = entryKey(list, slotId);
      const isSameAccount = (): boolean => readAccountGeneration() === forGeneration;
      const onScreen = (): boolean => isSameAccount() && listOnScreenRef.current === list;
      // New rows (no rowIndex yet) wait for a complete start + end pair before
      // appending. Existing rows always write through, even if one field is
      // still malformed — otherwise a row that landed in the sheet with a
      // non-padded time (e.g. "0:00", "2:15", "9:30") becomes un-fixable from
      // the UI: you can't repair End while Start is invalid, and vice versa.
      const canWrite = (s: Slot): boolean =>
        s.rowIndex !== undefined || (isValidHHMM(s.start) && isValidHHMM(s.end));

      const asked = findSlot(list, slotId);
      if (!asked || !canWrite(asked)) return;
      markPending(slotId, { saving: true, error: null });
      if (queuedRef.current.has(key)) return;
      queuedRef.current.add(key);

      await tabWriteQueue.enqueue(queueKey, async () => {
        if (!isSameAccount()) return;
        queuedRef.current.delete(key);
        const slot = findSlot(list, slotId);
        if (deletedRef.current.has(key) || (slot && !canWrite(slot))) {
          if (onScreen()) clearPending(slotId);
          return;
        }
        try {
          await writeSlot(forTab, list, slotId);
          if (!isSameAccount()) return;
          // An edit made meanwhile has its own write in the queue by now.
          if (queuedRef.current.has(key)) return;
          failedRef.current.delete(key);
          if (onScreen()) clearPending(slotId);
        } catch (err) {
          if (isAccountSwitchedError(err) || !isSameAccount()) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (findSlot(list, slotId)) {
            failedRef.current.set(key, msg);
            if (onScreen()) markPending(slotId, { saving: false, error: msg });
          } else {
            failedRef.current.delete(key);
            if (onScreen()) clearPending(slotId);
          }
          toast.error(`Save failed: ${msg}`);
        }
      });
    },
    [sheetId, readAccountGeneration, findSlot, writeSlot, markPending, clearPending],
  );

  const handleSlotChange = useCallback(
    (slotId: string, partial: Partial<Slot>): void => {
      updateSlots(listOnScreenRef.current, (prev) =>
        prev.map((s) => (s.slotId === slotId ? { ...s, ...partial } : s)),
      );
      void persistSlot(slotId);
    },
    [persistSlot, updateSlots],
  );

  const handleSlotDelete = useCallback(
    async (slotId: string): Promise<void> => {
      const forTab = selectedTabRef.current;
      if (!forTab || !sheetId) return;
      const list = tabQueueKey(sheetId, forTab);
      const forGeneration = accountGenerationRef.current;
      const queueKey = `${forGeneration}::${list}`;
      const key = entryKey(list, slotId);
      const isSameAccount = (): boolean => readAccountGeneration() === forGeneration;
      const onScreen = (): boolean => isSameAccount() && listOnScreenRef.current === list;
      markPending(slotId, { saving: true, error: null });
      await tabWriteQueue.enqueue(queueKey, async () => {
        if (!isSameAccount()) return;
        try {
          // The entry leaves the screen only after the sheet confirmed: a user who
          // deletes and then navigates would otherwise see it come back.
          const slot = findSlot(list, slotId);
          const inSheet = slot && (slot.rowIndex !== undefined || sentRef.current.has(key));
          // Undefined: it is gone from the sheet already, so there is nothing to delete.
          const row = inSheet ? (await lookUp(forTab, list, slotId))?.rowIndex : undefined;
          if (!isSameAccount()) return;
          if (row !== undefined) await run((t) => deleteRow(sheetId, forTab, row, t));
          if (!isSameAccount()) return;
          // Rows below move up by one in the sheet, so they do here too.
          updateSlots(list, (prev) =>
            prev
              .filter((s) => s.slotId !== slotId)
              .map((s) =>
                row !== undefined && s.rowIndex !== undefined && s.rowIndex > row
                  ? { ...s, rowIndex: s.rowIndex - 1 }
                  : s,
              ),
          );
          deletedRef.current.add(key);
          for (const ref of [baseRef, triedRef, sentRef, failedRef]) ref.current.delete(key);
          if (onScreen()) clearPending(slotId);
        } catch (err) {
          if (isAccountSwitchedError(err) || !isSameAccount()) return;
          const msg = err instanceof Error ? err.message : String(err);
          if (onScreen()) markPending(slotId, { saving: false, error: msg });
          toast.error(`Delete failed: ${msg}`);
        }
      });
    },
    [run, sheetId, readAccountGeneration, updateSlots, findSlot, lookUp, markPending, clearPending],
  );

  const handleAddSlot = useCallback(
    (slotType: SlotType): Slot => {
      const fresh = newSlot(week.selectedDate, slotType);
      updateSlots(listOnScreenRef.current, (prev) => [...prev, fresh]);
      pendingFocusRef.current = { slotId: fresh.slotId, field: 'start' };
      return fresh;
    },
    [updateSlots, week.selectedDate],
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
      void persistSlot(slotId);
    },
    [persistSlot],
  );

  const weekTotal = useMemo(
    () =>
      week.weekDaysISO.reduce(
        (sum, iso) => sum + (slotsByDate.get(iso)?.reduce((a, s) => a + s.hours, 0) ?? 0),
        0,
      ),
    [week.weekDaysISO, slotsByDate],
  );

  const currentDaySlots = slotsByDate.get(week.selectedDate) ?? [];

  if (status === 'error') {
    return (
      <section className="p-6">
        <div role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-4 text-sm space-y-3">
          <div>
            <p className="font-medium text-danger">Couldn't load sheet</p>
            <p className="mt-1 text-fg/80">{sheetError}</p>
          </div>
          {retrySheetLoad ? (
            <button
              type="button"
              onClick={retrySheetLoad}
              className="inline-flex items-center gap-1.5 rounded-md border border-danger/40 bg-surface px-3 py-1.5 text-sm font-medium hover:bg-surface-2"
            >
              <RefreshCw className="w-4 h-4" aria-hidden />
              <span>Retry</span>
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  if (status !== 'ready') {
    return (
      <section className="p-6 space-y-2">
        <p className="text-muted">Waiting on sheet data…</p>
        {sheetRetryStatus ? (
          <div className="flex flex-wrap items-center gap-3 text-sm text-muted">
            <span role="status">{formatRetryStatus(sheetRetryStatus)}</span>
            {cancelSheetLoad ? (
              <button
                type="button"
                onClick={cancelSheetLoad}
                className="rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-fg hover:bg-surface-2"
              >
                Cancel
              </button>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  }

  if (activeEmployees.length === 0) {
    return (
      <section className="p-6">
        <div className="rounded-md border border-border bg-surface p-4 text-sm">
          <p>
            No active employees. Add one in{' '}
            <a href="/settings" className="text-primary underline-offset-2 hover:underline">
              Settings
            </a>
            .
          </p>
        </div>
      </section>
    );
  }

  return (
    <section className="p-6 max-w-6xl mx-auto space-y-5">
      <header className="flex flex-wrap items-center gap-3">
        <EmployeeDropdown
          employees={activeEmployees}
          value={selectedTab}
          onChange={setSelectedTab}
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
          <li>
            <Kbd>0700</Kbd>
            <span className="ml-2">
              Type 4 digits — auto-formats to <span className="font-mono">07:00</span> and
              hops to the End field
            </span>
          </li>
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
    </section>
  );
}
