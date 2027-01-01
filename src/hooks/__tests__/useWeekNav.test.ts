import { renderHook, act } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { nowInTimezone, sundayOf, todayInTimezone, toISODate } from '@/lib/dateUtils';
import { useWeekNav } from '../useWeekNav';

describe('useWeekNav', () => {
  it('returns a memoized object reference across unrelated re-renders', () => {
    const { result, rerender } = renderHook(
      ({ tz, iso }: { tz: string; iso?: string }) => useWeekNav(tz, iso),
      { initialProps: { tz: 'America/Los_Angeles', iso: '2026-12-21' } },
    );

    const firstRef = result.current;
    rerender({ tz: 'America/Los_Angeles', iso: '2026-12-21' });
    expect(result.current).toBe(firstRef);

    // Changing selectedDate produces a new object reference with updated date
    act(() => {
      result.current.setSelectedDate('2026-12-22');
    });
    expect(result.current).not.toBe(firstRef);
    expect(result.current.selectedDate).toBe('2026-12-22');

    // Re-rendering again preserves the new reference
    const secondRef = result.current;
    rerender({ tz: 'America/Los_Angeles', iso: '2026-12-21' });
    expect(result.current).toBe(secondRef);
  });

  it('shifts by 7 days on gotoPrevWeek and gotoNextWeek', () => {
    const { result } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-12-23'));
    expect(result.current.selectedDate).toBe('2026-12-23');
    expect(result.current.weekDaysISO[0]).toBe('2026-12-20');

    act(() => {
      result.current.gotoPrevWeek();
    });
    expect(result.current.selectedDate).toBe('2026-12-16');
    expect(result.current.weekDaysISO[0]).toBe('2026-12-13');

    act(() => {
      result.current.gotoNextWeek();
    });
    expect(result.current.selectedDate).toBe('2026-12-23');
    expect(result.current.weekDaysISO[0]).toBe('2026-12-20');
  });

  it('steps single days across week boundaries from Sunday to previous Saturday and Saturday to next Sunday', () => {
    // 2026-12-20 is Sunday
    const { result } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-12-20'));
    expect(result.current.weekDaysISO[0]).toBe('2026-12-20');
    expect(result.current.weekDaysISO[6]).toBe('2026-12-26');

    // Sunday -> previous Saturday (2026-12-19)
    act(() => {
      result.current.stepDay(-1);
    });
    expect(result.current.selectedDate).toBe('2026-12-19');
    expect(result.current.weekDaysISO[0]).toBe('2026-12-13');
    expect(result.current.weekDaysISO[6]).toBe('2026-12-19');

    // Saturday -> next Sunday (2026-12-20)
    act(() => {
      result.current.stepDay(1);
    });
    expect(result.current.selectedDate).toBe('2026-12-20');
    expect(result.current.weekDaysISO[0]).toBe('2026-12-20');
    expect(result.current.weekDaysISO[6]).toBe('2026-12-26');

    // Jump to Saturday (2026-12-26) via gotoDate, then step +1 to next Sunday (2026-12-27)
    act(() => {
      result.current.gotoDate('2026-12-26');
    });
    expect(result.current.selectedDate).toBe('2026-12-26');

    act(() => {
      result.current.stepDay(1);
    });
    expect(result.current.selectedDate).toBe('2026-12-27');
    expect(result.current.weekDaysISO[0]).toBe('2026-12-27');
    expect(result.current.weekDaysISO[6]).toBe('2027-01-02');
  });

  it('shifts weeks across month boundaries with gotoPrevWeek and gotoNextWeek', () => {
    const { result } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-03-04'));

    expect(result.current.selectedDate).toBe('2026-03-04');
    expect(toISODate(result.current.sunday)).toBe('2026-03-01');

    act(() => {
      result.current.gotoPrevWeek();
    });
    expect(result.current.selectedDate).toBe('2026-02-25');
    expect(toISODate(result.current.sunday)).toBe('2026-02-22');
    expect(result.current.weekDaysISO).toEqual([
      '2026-02-22',
      '2026-02-23',
      '2026-02-24',
      '2026-02-25',
      '2026-02-26',
      '2026-02-27',
      '2026-02-28',
    ]);

    act(() => {
      result.current.gotoNextWeek();
    });
    expect(result.current.selectedDate).toBe('2026-03-04');
    expect(toISODate(result.current.sunday)).toBe('2026-03-01');
  });

  it('shifts weeks across year boundaries with gotoNextWeek and gotoPrevWeek', () => {
    const { result } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-12-30'));

    act(() => {
      result.current.gotoNextWeek();
    });
    expect(result.current.selectedDate).toBe('2027-01-06');
    expect(toISODate(result.current.sunday)).toBe('2027-01-03');
    expect(result.current.weekDaysISO[0]).toBe('2027-01-03');
    expect(result.current.weekDaysISO[6]).toBe('2027-01-09');

    act(() => {
      result.current.gotoPrevWeek();
    });
    expect(result.current.selectedDate).toBe('2026-12-30');
    expect(toISODate(result.current.sunday)).toBe('2026-12-27');
  });

  it('shifts weeks accurately across spring-forward and fall-back DST boundaries', () => {
    // 2026 US DST starts Sun 2026-03-08 and ends Sun 2026-11-01
    const { result: spring } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-03-07'));
    act(() => {
      spring.current.gotoNextWeek();
    });
    expect(spring.current.selectedDate).toBe('2026-03-14');
    expect(toISODate(spring.current.sunday)).toBe('2026-03-08');
    expect(spring.current.sunday.getHours()).toBe(0);

    const { result: fall } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-11-04'));
    act(() => {
      fall.current.gotoPrevWeek();
    });
    expect(fall.current.selectedDate).toBe('2026-10-28');
    expect(toISODate(fall.current.sunday)).toBe('2026-10-25');
    expect(fall.current.sunday.getHours()).toBe(0);
  });

  it('keeps gotoPrevWeek and gotoNextWeek callback references stable across shifts and re-renders', () => {
    const { result, rerender } = renderHook(
      ({ tz, iso }: { tz: string; iso?: string }) => useWeekNav(tz, iso),
      { initialProps: { tz: 'America/Los_Angeles', iso: '2026-06-10' } },
    );

    const initialPrev = result.current.gotoPrevWeek;
    const initialNext = result.current.gotoNextWeek;

    act(() => {
      result.current.gotoNextWeek();
    });
    expect(result.current.gotoPrevWeek).toBe(initialPrev);
    expect(result.current.gotoNextWeek).toBe(initialNext);

    rerender({ tz: 'America/New_York', iso: '2026-06-10' });
    expect(result.current.gotoPrevWeek).toBe(initialPrev);
    expect(result.current.gotoNextWeek).toBe(initialNext);
  });

  it('falls back to today in timezone when initialISO is malformed', () => {
    const tz = 'America/Los_Angeles';
    const expectedToday = nowInTimezone(tz);
    const expectedSunday = sundayOf(expectedToday);

    const { result: nonDate } = renderHook(() => useWeekNav(tz, 'not-a-date'));
    expect(toISODate(nonDate.current.sunday)).toBe(toISODate(expectedSunday));
    expect(nonDate.current.selectedDate).toBe(toISODate(expectedSunday));

    const { result: invalidCalendarDate } = renderHook(() => useWeekNav(tz, '2026-02-30'));
    expect(toISODate(invalidCalendarDate.current.sunday)).toBe(toISODate(expectedSunday));
    expect(invalidCalendarDate.current.selectedDate).toBe(toISODate(expectedSunday));
  });

  it('preserves selectedDate if it becomes unparseable before shifting weeks', () => {
    const { result } = renderHook(() => useWeekNav('America/Los_Angeles', '2026-06-10'));
    act(() => {
      result.current.setSelectedDate('not-a-date');
    });
    act(() => {
      result.current.gotoNextWeek();
    });
    expect(result.current.selectedDate).toBe('not-a-date');
    expect(toISODate(result.current.sunday)).toBe('2026-06-14');
  });
});

describe('nowInTimezone', () => {
  it('returns a local-midnight Date matching todayInTimezone for a valid IANA timezone', () => {
    for (const tz of ['America/Los_Angeles', 'UTC', 'Pacific/Auckland']) {
      const todayISO = todayInTimezone(tz);
      const d = nowInTimezone(tz);
      expect(toISODate(d)).toBe(todayISO);
      expect(d.getHours()).toBe(0);
      expect(d.getMinutes()).toBe(0);
      expect(d.getSeconds()).toBe(0);
      expect(d.getMilliseconds()).toBe(0);
    }
  });
});
