import { describe, expect, it } from 'vitest';
import { nowInTimezone, todayInTimezone } from '../dateUtils';
import { DEFAULT_TIMEZONE } from '../constants';

describe('dateUtils timezone safety', () => {
  it('returns YYYY-MM-DD for a valid IANA timezone', () => {
    const result = todayInTimezone('America/Los_Angeles');
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('falls back to DEFAULT_TIMEZONE instead of throwing RangeError on invalid timezone', () => {
    const expected = todayInTimezone(DEFAULT_TIMEZONE);
    expect(() => todayInTimezone('Invalid/Zone_Name')).not.toThrow();
    expect(todayInTimezone('Invalid/Zone_Name')).toBe(expected);
    expect(todayInTimezone('')).toBe(expected);
  });

  it('nowInTimezone returns a valid Date for an invalid timezone string', () => {
    const date = nowInTimezone('Not/A_Real_TZ');
    expect(date).toBeInstanceOf(Date);
    expect(Number.isNaN(date.getTime())).toBe(false);
  });
});
