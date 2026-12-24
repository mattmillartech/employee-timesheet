import React, { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { toast } from 'sonner';
import { ChevronLeft, ChevronRight, Calendar } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useSheet } from '@/contexts/SheetContext';
import { useSheetRunner } from '@/hooks/useSheetData';
import { useWeekNav } from '@/hooks/useWeekNav';
import { EmployeeDropdown } from '@/components/ui/EmployeeDropdown';
import { WeekStrip } from '@/components/entry/WeekStrip';
import { DayPanel } from '@/components/entry/DayPanel';
import {
  appendRows,
  deleteRow as clearRow,
  readEmployeeSlots,
  slotToRowDerived,
  updateRow,
} from '@/lib/sheetsApi';
import { dayAbbrev, formatWeekRange, parseISODate, toISODate } from '@/lib/dateUtils';
import { calculateHours, formatHours, isValidHHMM } from '@/lib/timeUtils';
import { EMPLOYEE_RANGE } from '@/lib/constants';
import type { Slot, SlotType } from '@/types';

type PendingState = { saving?: boolean; error?: string | null };
type PendingMap = Record<string, PendingState>;
type FocusTarget = { slotId: string; field: 'start' | 'end' };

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
  const { sheetId, activeEmployees, settings, status } = useSheet();
  const run = useSheetRunner();
  const [searchParams] = useSearchParams();

  const [selectedTab, setSelectedTab] = useState<string>('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingMap>({});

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
  // Latest local slots snapshot for async persistence/delete coordinators.
  const slotsRef = useRef<Slot[]>(slots);
  useEffect(() => {
    slotsRef.current = slots;
  }, [slots]);
  // Per-slot write serialization: prevents duplicate appendRows calls when a
  // slot is edited again while its initial append is still in flight.
  const inFlightSlotIdsRef = useRef<Set<string>>(new Set());
  const inFlightPromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const dirtySlotIdsRef = useRef<Set<string>>(new Set());
  // Serialize deletes on the active tab so sequential deletions always read
  // the shifted rowIndex from the prior delete.
  const deleteQueueRef = useRef<Promise<void>>(Promise.resolve());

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

  const reload = useCallback(
    async (excludeUnsavedSlotIds?: ReadonlySet<string>): Promise<void> => {
      if (!selectedTab || !sheetId) return;
      const forTab = selectedTab;
      const forEpoch = tabEpochRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const fresh = await run((t) => readEmployeeSlots(sheetId, forTab, t));
        // The user may have switched employees mid-fetch — drop stale results.
        if (forTab !== selectedTabRef.current || tabEpochRef.current !== forEpoch) return;
        const preserveDrafts = loadedTabRef.current === forTab;
        loadedTabRef.current = forTab;
        const merge = (prev: Slot[]): Slot[] => {
          if (!preserveDrafts) return fresh;
          const unsavedDrafts = prev.filter(
            (s) =>
              s.rowIndex === undefined &&
              (!excludeUnsavedSlotIds || !excludeUnsavedSlotIds.has(s.slotId)),
          );
          return unsavedDrafts.length > 0 ? [...fresh, ...unsavedDrafts] : fresh;
        };
        slotsRef.current = merge(slotsRef.current);
        setSlots(merge);
      } catch (err) {
        if (forTab === selectedTabRef.current && tabEpochRef.current === forEpoch) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (forTab === selectedTabRef.current && tabEpochRef.current === forEpoch) {
          setLoading(false);
        }
      }
    },
    [run, sheetId, selectedTab],
  );

  // When the employee changes, wipe any slot state left over from the previous
  // employee, bump the tab epoch (so in-flight writes/reads for the previous
  // employee are dropped), invalidate loadedTabRef (so the merged effect skips
  // until reload completes), and reset smart-default. Runs BEFORE the reload
  // effect so reload() captures the new epoch.
  useEffect(() => {
    tabEpochRef.current += 1;
    inFlightSlotIdsRef.current.clear();
    inFlightPromisesRef.current.clear();
    dirtySlotIdsRef.current.clear();
    deleteQueueRef.current = Promise.resolve();
    slotsRef.current = [];
    setSlots([]);
    setPending({});
    smartDefaultAppliedRef.current = '';
    loadedTabRef.current = '';
  }, [selectedTab]);

  useEffect(() => {
    void reload();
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
      slotsRef.current = [...slotsRef.current, fresh];
      setSlots((prev) => [...prev, fresh]);
      pendingFocusRef.current = { slotId: fresh.slotId, field: 'start' };
    }
  }, [loading, requestedDateISO, selectedTab, slotsByDate, week]);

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
      let direction: 'prev-day' | 'next-day' | 'prev-week' | 'next-week' | null = null;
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

  const persistSlot = useCallback(
    async (initialSlot: Slot): Promise<void> => {
      const slotId = initialSlot.slotId;
      // If a write is already in flight for this slotId, mark it dirty so the
      // active coordinator issues one follow-up update with the latest state
      // (and resolved rowIndex) once the current request completes.
      if (inFlightSlotIdsRef.current.has(slotId)) {
        dirtySlotIdsRef.current.add(slotId);
        return inFlightPromisesRef.current.get(slotId);
      }

      const startOkInit = isValidHHMM(initialSlot.start);
      const endOkInit = isValidHHMM(initialSlot.end);
      // New rows (no rowIndex yet) wait for a complete start + end pair before
      // appending. Existing rows always write through, even if one field is
      // still malformed — otherwise a row that landed in the sheet with a
      // non-padded time (e.g. "0:00", "2:15", "9:30") becomes un-fixable from
      // the UI: you can't repair End while Start is invalid, and vice versa.
      if (initialSlot.rowIndex === undefined && (!startOkInit || !endOkInit)) return;

      const forTab = selectedTabRef.current;
      const forEpoch = tabEpochRef.current;
      if (!forTab || !sheetId) return;

      inFlightSlotIdsRef.current.add(slotId);

      const work = (async (): Promise<void> => {
        try {
          let fallbackSlot: Slot | undefined = initialSlot;
          // Loop at most until no follow-up edits arrived while the write was in flight.
          for (;;) {
            if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
            const slot = slotsRef.current.find((s) => s.slotId === slotId) ?? fallbackSlot;
            fallbackSlot = undefined;
            if (!slot) break;

            const startOk = isValidHHMM(slot.start);
            const endOk = isValidHHMM(slot.end);
            if (slot.rowIndex === undefined && (!startOk || !endOk)) {
              clearPending(slotId);
              break;
            }

            markPending(slotId, { saving: true, error: null });
            const row = slotToRowDerived({
              date: slot.date,
              slotType: slot.slotType,
              start: slot.start,
              end: slot.end,
              hours: startOk && endOk ? calculateHours(slot.start, slot.end, slot.slotType) : 0,
              notes: slot.notes,
            });

            if (slot.rowIndex === undefined) {
              const assignedRowIndex = await run((t) =>
                appendRows(sheetId, forTab, [row], t, EMPLOYEE_RANGE),
              );
              if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
              if (assignedRowIndex !== null) {
                const assignRow = (prev: Slot[]): Slot[] =>
                  prev.map((s) =>
                    s.slotId === slotId ? { ...s, rowIndex: assignedRowIndex } : s,
                  );
                slotsRef.current = assignRow(slotsRef.current);
                setSlots(assignRow);
              } else {
                // Fallback when Google Sheets omits or returns an unparseable
                // updates.updatedRange: reload while preserving other unsaved drafts.
                dirtySlotIdsRef.current.delete(slotId);
                await reload(new Set([slotId]));
                if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
                clearPending(slotId);
                break;
              }
            } else {
              const targetRowIndex = slot.rowIndex;
              await run((t) =>
                updateRow(
                  sheetId,
                  forTab,
                  targetRowIndex,
                  row,
                  t,
                  `A${targetRowIndex}:G${targetRowIndex}`,
                ),
              );
              if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
            }

            if (dirtySlotIdsRef.current.has(slotId)) {
              dirtySlotIdsRef.current.delete(slotId);
              continue;
            }
            clearPending(slotId);
            break;
          }
        } catch (err) {
          if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
          dirtySlotIdsRef.current.delete(slotId);
          const msg = err instanceof Error ? err.message : String(err);
          markPending(slotId, { saving: false, error: msg });
          toast.error(`Save failed: ${msg}`);
        } finally {
          if (tabEpochRef.current === forEpoch) {
            inFlightSlotIdsRef.current.delete(slotId);
            inFlightPromisesRef.current.delete(slotId);
          }
        }
      })();

      inFlightPromisesRef.current.set(slotId, work);
      return work;
    },
    [run, sheetId, reload, markPending, clearPending],
  );

  const handleSlotChange = useCallback(
    (slotId: string, partial: Partial<Slot>): void => {
      const current = slotsRef.current.find((s) => s.slotId === slotId);
      if (!current) return;
      const updated: Slot = { ...current, ...partial };
      slotsRef.current = slotsRef.current.map((s) =>
        s.slotId === slotId ? { ...s, ...partial } : s,
      );
      setSlots((prev) => prev.map((s) => (s.slotId === slotId ? { ...s, ...partial } : s)));
      void persistSlot(updated);
    },
    [persistSlot],
  );

  const handleSlotDelete = useCallback(
    (slotId: string): Promise<void> => {
      const forEpoch = tabEpochRef.current;
      const runDelete = async (): Promise<void> => {
        if (tabEpochRef.current !== forEpoch) return;
        // Wait for any in-flight append/update on this slot so we have its
        // final rowIndex before deciding whether to delete in Google Sheets.
        const inFlight = inFlightPromisesRef.current.get(slotId);
        if (inFlight) {
          await inFlight;
          if (tabEpochRef.current !== forEpoch) return;
        }
        // Don't optimistically remove persisted rows from local state. If we
        // filter the slot out before the API confirms, a user who
        // deletes-then-navigates can race the in-flight clear: Entry remounts,
        // reload() re-pulls from the sheet before clearRow has hit, and the
        // row reappears.
        const target = slotsRef.current.find((s) => s.slotId === slotId);
        if (!target) return;
        if (target.rowIndex === undefined) {
          slotsRef.current = slotsRef.current.filter((s) => s.slotId !== slotId);
          setSlots((prev) => prev.filter((s) => s.slotId !== slotId));
          clearPending(slotId);
          return;
        }
        const forTab = selectedTabRef.current;
        const rowIndex = target.rowIndex;
        markPending(slotId, { saving: true, error: null });
        try {
          await run((t) => clearRow(sheetId, forTab, rowIndex, t));
          if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
          // Remove the deleted slot locally and shift higher rowIndex values
          // down by 1 to match Google Sheets' deleteDimension shift.
          const applyDelete = (prev: Slot[]): Slot[] =>
            prev
              .filter((s) => s.slotId !== slotId)
              .map((s) =>
                s.rowIndex !== undefined && s.rowIndex > rowIndex
                  ? { ...s, rowIndex: s.rowIndex - 1 }
                  : s,
              );
          slotsRef.current = applyDelete(slotsRef.current);
          setSlots(applyDelete);
          clearPending(slotId);
        } catch (err) {
          if (tabEpochRef.current !== forEpoch || selectedTabRef.current !== forTab) return;
          const msg = err instanceof Error ? err.message : String(err);
          markPending(slotId, { saving: false, error: msg });
          toast.error(`Delete failed: ${msg}`);
        }
      };

      const next = deleteQueueRef.current.then(runDelete, runDelete);
      deleteQueueRef.current = next;
      return next;
    },
    [run, sheetId, markPending, clearPending],
  );

  const handleAddSlot = useCallback(
    (slotType: SlotType): Slot => {
      const fresh = newSlot(week.selectedDate, slotType);
      slotsRef.current = [...slotsRef.current, fresh];
      setSlots((prev) => [...prev, fresh]);
      pendingFocusRef.current = { slotId: fresh.slotId, field: 'start' };
      return fresh;
    },
    [week.selectedDate],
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
      const slot = slotsRef.current.find((s) => s.slotId === slotId);
      if (slot) void persistSlot(slot);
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

  if (status !== 'ready') {
    return (
      <section className="p-6">
        <p className="text-muted">Waiting on sheet data…</p>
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
        <div className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm">
          <p className="font-medium text-danger">Couldn't load slots</p>
          <p className="mt-1 text-fg/80">{loadError}</p>
        </div>
      ) : null}

      <WeekStrip
        sunday={week.sunday}
        selectedDate={week.selectedDate}
        slotsByDate={slotsByDate}
        onSelect={week.setSelectedDate}
      />

      {loading && slots.length === 0 ? (
        <div className="rounded-xl border border-border bg-surface p-6 text-sm text-muted">
          Loading…
        </div>
      ) : (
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
