import { useCallback, useEffect, useMemo, useState } from 'react';
import { addDays, nowInTimezone, parseISODate, sundayOf, toISODate } from '@/lib/dateUtils';

export type WeekNav = {
  sunday: Date;
  weekDaysISO: string[];
  selectedDate: string;
  setSelectedDate: (iso: string) => void;
  gotoDate: (iso: string) => void;
  stepDay: (delta: number) => void;
  gotoPrevWeek: () => void;
  gotoNextWeek: () => void;
  gotoThisWeek: () => void;
};

export function useWeekNav(timezone: string, initialISO?: string): WeekNav {
  const todayDate = useMemo(() => nowInTimezone(timezone), [timezone]);
  const initialDate = useMemo(() => {
    if (!initialISO) return undefined;
    return parseISODate(initialISO) ?? undefined;
  }, [initialISO]);

  const [anchor, setAnchor] = useState<Date>(
    initialDate ?? todayDate,
  );

  const sunday = useMemo(() => sundayOf(anchor), [anchor]);

  const weekDaysISO = useMemo(
    () => Array.from({ length: 7 }, (_, i) => toISODate(addDays(sunday, i))),
    [sunday],
  );

  const [selectedDate, setSelectedDate] = useState<string>(
    initialDate && weekDaysISO.includes(toISODate(initialDate))
      ? toISODate(initialDate)
      : toISODate(sunday),
  );

  useEffect(() => {
    if (!initialDate) return;
    setAnchor(initialDate);
    setSelectedDate(toISODate(initialDate));
  }, [initialDate]);

  const gotoDate = useCallback((iso: string): void => {
    const d = parseISODate(iso);
    if (!d) return;
    setAnchor(d);
    setSelectedDate(toISODate(d));
  }, []);

  const stepDay = useCallback(
    (delta: number): void => {
      const parsed = parseISODate(selectedDate);
      if (!parsed) return;
      const d = addDays(parsed, delta);
      setAnchor(d);
      setSelectedDate(toISODate(d));
    },
    [selectedDate],
  );

  const shiftWeek = useCallback((deltaDays: number): void => {
    setAnchor((prev) => addDays(prev, deltaDays));
    setSelectedDate((prev) => {
      const parsed = parseISODate(prev);
      return parsed ? toISODate(addDays(parsed, deltaDays)) : prev;
    });
  }, []);

  const gotoPrevWeek = useCallback((): void => {
    shiftWeek(-7);
  }, [shiftWeek]);

  const gotoNextWeek = useCallback((): void => {
    shiftWeek(7);
  }, [shiftWeek]);

  const gotoThisWeek = useCallback((): void => {
    setAnchor(todayDate);
    setSelectedDate(toISODate(todayDate));
  }, [todayDate]);

  return useMemo(
    () => ({
      sunday,
      weekDaysISO,
      selectedDate,
      setSelectedDate,
      gotoDate,
      stepDay,
      gotoPrevWeek,
      gotoNextWeek,
      gotoThisWeek,
    }),
    [sunday, weekDaysISO, selectedDate, gotoDate, stepDay, gotoPrevWeek, gotoNextWeek, gotoThisWeek],
  );
}
