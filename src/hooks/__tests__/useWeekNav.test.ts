import { renderHook, act } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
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
});
