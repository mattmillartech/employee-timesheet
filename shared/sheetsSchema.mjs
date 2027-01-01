export const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
export const CONFIG_TAB_NAME = '_Config';

/** Columns on every employee tab, in order. Row 1 is the header row. */
export const EMPLOYEE_COLUMNS = Object.freeze([
  'date',
  'day',
  'slotType',
  'start',
  'end',
  'hours',
  'notes',
]);

/** Columns on the `_Config` tab, in order. Row 1 is the header row. */
export const CONFIG_COLUMNS = Object.freeze([
  'tabName',
  'displayName',
  'active',
  'color',
  'sortOrder',
]);

export const DAY_ABBREVIATIONS = Object.freeze([
  'Sun',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
]);

export const TAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function encodeRange(tab, range) {
  return encodeURIComponent(`${tab}!${range}`);
}

/**
 * Force Sheets to store the value as text via the apostrophe prefix instead
 * of parsing it as a time-of-day serial. We use `valueInputOption=USER_ENTERED`
 * so date (col A) and hours (col F) still get parsed as their natural types,
 * but a bare "07:00" in start/end gets coerced into a serial number that
 * round-trips back through the cell's number format as "0:00", "7:00 AM",
 * etc. — none of which match canonical HH:MM. Apostrophe-prefix scopes the
 * "store as text" behavior to just the time columns without affecting the
 * date / hours parsing.
 */
export function asSheetText(s) {
  return s ? `'${s}` : '';
}
