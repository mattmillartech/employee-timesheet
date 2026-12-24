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
});
