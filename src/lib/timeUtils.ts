import type { DisplayMode, SlotType } from '@/types';

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const TIME_12H_RE = /^\s*(\d{1,2}):?(\d{2})\s*([AaPp])\.?[Mm]?\.?\s*$/;

function to24HourFrom12Hour(h: number, mm: number, period: 'A' | 'P'): string | null {
  if (h < 1 || h > 12 || mm < 0 || mm > 59) return null;
  let h24 = h;
  if (period === 'A') {
    if (h24 === 12) h24 = 0;
  } else if (h24 !== 12) {
    h24 += 12;
  }
  return `${String(h24).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function isValidHHMM(s: string): boolean {
  return HHMM_RE.test(s);
}

export function parseHHMMToMinutes(s: string): number | null {
  const m = HHMM_RE.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  return h * 60 + mm;
}

/**
 * Format a 24h "HH:MM" string for display.
 * `12h` returns "7:00 AM" / "3:30 PM"; `24h` returns the value as-is.
 */
export function formatForDisplay(hhmm: string, mode: DisplayMode): string {
  if (mode === '24h') return hhmm;
  const m = HHMM_RE.exec(hhmm);
  if (!m) return hhmm;
  const h24 = Number(m[1]);
  const mm = m[2];
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${mm} ${period}`;
}

/**
 * Calculate signed decimal hours between start and end.
 * - end < start (e.g. overnight) → treated as crossing midnight, returns positive.
 * - `isBreak` → result is negated.
 */
export function calculateHours(start: string, end: string, slotType: SlotType): number {
  const s = parseHHMMToMinutes(start);
  const e = parseHHMMToMinutes(end);
  if (s === null || e === null) return 0;
  let diff = e - s;
  if (diff < 0) diff += 24 * 60;
  const hours = diff / 60;
  return slotType === 'break' ? -hours : hours;
}

/** True when both times are valid HH:MM and end is earlier than start (crosses midnight). */
export function isOvernightSlot(start: string, end: string): boolean {
  const s = parseHHMMToMinutes(start);
  const e = parseHHMMToMinutes(end);
  return s !== null && e !== null && e < s;
}

/** True when both times are valid HH:MM and identical (0.00h duration). */
export function isZeroDurationSlot(start: string, end: string): boolean {
  const s = parseHHMMToMinutes(start);
  const e = parseHHMMToMinutes(end);
  return s !== null && e !== null && s === e;
}

/**
 * User typed up to 4 digits — format as HH:MM as they type.
 *   "0"     → "0"
 *   "07"    → "07"
 *   "070"   → "07:0"
 *   "0700"  → "07:00"
 *   "7"     → "7"     (don't pad until 4 digits present)
 */
export function autoFormat4Digit(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 4);
  if (digits.length === 0) return '';
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}:${digits.slice(2)}`;
}

/**
 * Parse a 12-hour time string with explicit AM/PM marker into canonical 24-hour "HH:MM".
 * Accepts colon-formatted ("7:00 AM", "3:30 p", "12:30 AM") and compact 3- or 4-digit
 * forms ("700am", "1145pm"). Returns null if the period is missing or the time is out of
 * 1:00–12:59 range.
 */
export function parse12HourTime(raw: string): string | null {
  const m = TIME_12H_RE.exec(raw);
  if (!m || !m[1] || !m[2] || !m[3]) return null;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  const period = m[3].toUpperCase() as 'A' | 'P';
  return to24HourFrom12Hour(h, mm, period);
}

/** Normalize user input to a valid 24h HH:MM string if possible; returns null if not. */
export function normalizeTimeInput(
  raw: string,
  displayMode: DisplayMode = '24h',
): string | null {
  if (displayMode === '12h') {
    // Four digits are always 24-hour time ("0700", "1500"), as the entry page says.
    // "7:00" stays refused: it could be morning or evening.
    const digits = raw.trim();
    const fourDigits = /^\d{4}$/.test(digits) ? autoFormat4Digit(digits) : '';
    return isValidHHMM(fourDigits) ? fourDigits : parse12HourTime(raw);
  }
  const trimmed = raw.trim();
  const autoFormatted = autoFormat4Digit(trimmed);
  if (isValidHHMM(autoFormatted)) return autoFormatted;
  // Also accept already-formatted HH:MM
  if (isValidHHMM(trimmed)) return trimmed;
  return null;
}

/**
 * Tolerant parser for time strings *read back* from the sheet.
 *
 * Sheets API `valueInputOption=USER_ENTERED` parses any string that looks
 * like a time (e.g. "07:00") into a serial-number time value, which then
 * round-trips back via the cell's number format as "0:00", "9:30",
 * "7:00 AM", "2:15 PM", etc. — none of which pass `isValidHHMM`. Writes now
 * force text storage (apostrophe-prefixed in `slotToRowDerived`), but legacy rows
 * already in the sheet still need to load cleanly.
 *
 * Returns canonical zero-padded "HH:MM" if recognizable, else the original
 * string so the user can still see + correct it.
 */
export function normalizeStoredTime(s: string): string {
  if (!s) return '';
  if (isValidHHMM(s)) return s;
  const m = /^\s*(\d{1,2}):(\d{2})(?:\s*([AaPp])\.?[Mm]?\.?)?\s*$/.exec(s);
  if (!m) return s;
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (mm > 59) return s;
  const period = m[3]?.toUpperCase();
  if (period === 'A' || period === 'P') {
    return to24HourFrom12Hour(h, mm, period) ?? s;
  }
  if (h > 23) return s;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function formatHours(h: number): string {
  const rounded = Math.round(h * 100) / 100;
  return rounded.toFixed(2);
}

/** One decimal, sign-preserving, for display in dashboard cells. */
export function formatHoursShort(h: number): string {
  const rounded = Math.round(h * 10) / 10;
  return rounded.toFixed(1);
}

/**
 * Decimal hours → "#h#m" with sign preserved. Examples:
 *   4.6   → "4h36m"
 *   8     → "8h"
 *   0.5   → "30m"
 *   1.083 → "1h5m"
 *   -1    → "-1h"
 *   0     → "0m"
 * Used for per-day Dashboard cells where hours-and-minutes is more
 * intuitive than a decimal — "4h36m" reads truer to a paper timesheet
 * than "4.6h" does.
 */
export function formatHoursAsHM(h: number): string {
  if (!Number.isFinite(h)) return '—';
  const sign = h < 0 ? '-' : '';
  const totalMin = Math.round(Math.abs(h) * 60);
  if (totalMin === 0) return '0m';
  const hh = Math.floor(totalMin / 60);
  const mm = totalMin % 60;
  if (hh === 0) return `${sign}${mm}m`;
  if (mm === 0) return `${sign}${hh}h`;
  return `${sign}${hh}h${mm}m`;
}
