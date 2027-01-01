export declare const SHEETS_API_BASE: 'https://sheets.googleapis.com/v4/spreadsheets';
export declare const CONFIG_TAB_NAME: '_Config';
export declare const EMPLOYEE_COLUMNS: readonly [
  'date',
  'day',
  'slotType',
  'start',
  'end',
  'hours',
  'notes',
];
export declare const CONFIG_COLUMNS: readonly [
  'tabName',
  'displayName',
  'active',
  'color',
  'sortOrder',
];
export declare const DAY_ABBREVIATIONS: readonly [
  'Sun',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
];
export declare const TAB_NAME_RE: RegExp;

export declare function encodeRange(tab: string, range: string): string;
export declare function asSheetText(s: string): string;
