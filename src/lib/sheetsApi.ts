import {
  ALL_SLOTS_TAB_NAME,
  CONFIG_COLUMNS,
  CONFIG_RANGE,
  CONFIG_TAB_NAME,
  DASHBOARD_TAB_NAME,
  DEFAULT_DISPLAY_MODE,
  DEFAULT_TIMEZONE,
  EMPLOYEE_COLUMNS,
  EMPLOYEE_RANGE,
  SETTING_KEYS,
  SETTINGS_RANGE,
  SETTINGS_TAB_NAME,
  SHEETS_API_BASE,
  USERINFO_ENDPOINT,
} from './constants';
import type { AppSettings, DisplayMode, Employee, GoogleUserInfo, RawRow, Slot, SlotType } from '@/types';
import { dayAbbrev, parseISODate, toISODate } from './dateUtils';
import { calculateHours, isValidHHMM, normalizeStoredTime } from './timeUtils';
import {
  AccountSwitchedError,
  isAccountSwitchedError,
  resilientFetch,
  SheetsApiError,
  type RetryInfo,
} from './resilientFetch';

export { AccountSwitchedError, isAccountSwitchedError, SheetsApiError };
export type { RetryInfo };

export type ReadOptions = {
  bypassCache?: boolean;
  signal?: AbortSignal;
  onRetry?: (info: RetryInfo) => void;
};

// Simple in-memory read cache to reduce Sheets API read quota pressure.
// 30s TTL is aggressive enough for UI while protecting against rapid re-renders
// and concurrent component mounts. Writes/mutations explicitly bust relevant keys.
const READ_CACHE_TTL_MS = 30_000;
const readCache = new Map<string, { data: unknown; expiresAt: number }>();
// Maps spreadsheetId -> (tabTitle -> numeric sheetId) to avoid repeated
// spreadsheet metadata GETs on every deleteRow call. Invalidated whenever tabs
// are added, renamed, or deleted.
const sheetIdCache = new Map<string, Map<string, number>>();

export function clearReadCache(): void {
  readCache.clear();
}

function cacheKey(...parts: (string | number | undefined)[]): string {
  return parts.map((p) => String(p ?? '')).join('::');
}

function getFromCache<T>(key: string): T | undefined {
  const hit = readCache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.data as T;
  }
  if (hit) readCache.delete(key);
  return undefined;
}

function setInCache(key: string, data: unknown): void {
  readCache.set(key, { data, expiresAt: Date.now() + READ_CACHE_TTL_MS });
}

function populateSheetIdCache(
  spreadsheetId: string,
  props: SpreadsheetProperties,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const s of props.sheets ?? []) {
    const title = s.properties?.title;
    const id = s.properties?.sheetId;
    if (title !== undefined && id !== undefined) {
      map.set(title, id);
    }
  }
  sheetIdCache.set(spreadsheetId, map);
  return map;
}

export function invalidateSheetIdCache(spreadsheetId?: string): void {
  if (spreadsheetId === undefined) {
    sheetIdCache.clear();
    return;
  }
  sheetIdCache.delete(spreadsheetId);
}

function bustCacheForSheet(sheetId: string): void {
  for (const k of Array.from(readCache.keys())) {
    if (k.includes(sheetId)) readCache.delete(k);
  }
  invalidateSheetIdCache(sheetId);
}

function bustCacheForTab(sheetId: string, tabName: string): void {
  for (const k of Array.from(readCache.keys())) {
    if (k.includes(sheetId) && k.includes(tabName)) readCache.delete(k);
  }
}

/**
 * Resilient fetch wrapper used by every Sheets call.
 * Applies AbortController timeouts, bounded 429/5xx backoff on idempotent
 * reads, and plain-language error normalization while preserving numeric
 * `status` so `useSheetRunner` can refresh expired tokens on 401.
 */
async function sheetsFetch<T>(
  url: string,
  token: string,
  init?: RequestInit,
  onRetry?: (info: RetryInfo) => void,
): Promise<T> {
  return resilientFetch<T>(
    url,
    token,
    {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    },
    { serviceName: 'Google Sheets', onRetry },
  );
}

function encodeRange(tab: string, range: string): string {
  return encodeURIComponent(`${tab}!${range}`);
}

// ============================================================
// Public API — matches the spec's 8 functions + helpers.
// ============================================================

export async function fetchUserInfo(token: string): Promise<GoogleUserInfo> {
  return resilientFetch<GoogleUserInfo>(USERINFO_ENDPOINT, token, undefined, {
    serviceName: 'Google',
  });
}

const SHEETS_URL_ID_RE = /\/spreadsheets\/(?:u\/\d+\/)?d\/([a-zA-Z0-9-_]+)/;
const RAW_SHEET_ID_RE = /^[a-zA-Z0-9-_]+$/;

/**
 * Extract a Google Sheets spreadsheet ID from either a full Google Sheets URL
 * (e.g. `https://docs.google.com/spreadsheets/d/<ID>/edit#gid=0`) or a raw ID.
 * Returns `null` if the input is empty or not a valid URL/ID.
 */
export function parseSheetId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = SHEETS_URL_ID_RE.exec(trimmed);
  if (urlMatch?.[1]) return urlMatch[1];
  if (RAW_SHEET_ID_RE.test(trimmed)) return trimmed;
  return null;
}

/**
 * Lightweight access check for a spreadsheet ID before persisting it to
 * localStorage or Drive preferences. Throws a normalized `SheetsApiError`
 * if the sheet does not exist or the signed-in account lacks access.
 */
export async function verifySheetAccess(
  sheetId: string,
  token: string,
  options?: ReadOptions,
): Promise<void> {
  const url = `${SHEETS_API_BASE}/${encodeURIComponent(sheetId)}?fields=spreadsheetId`;
  await sheetsFetch<{ spreadsheetId?: string }>(
    url,
    token,
    options?.signal ? { signal: options.signal } : undefined,
    options?.onRetry,
  );
}

/**
 * Create a fresh spreadsheet in the signed-in user's Drive, pre-populated with
 * a `_Config` tab + header row. Returns the new spreadsheet's ID.
 *
 * Uses `auth/spreadsheets` scope (already requested) — no new consent needed.
 * The created sheet is owned by the user whose token is passed in.
 */
export async function createTimesheetSpreadsheet(
  title: string,
  token: string,
): Promise<string> {
  const body = {
    properties: { title },
    sheets: [
      {
        properties: {
          title: CONFIG_TAB_NAME,
          gridProperties: { rowCount: 200, columnCount: CONFIG_COLUMNS.length },
        },
        data: [
          {
            startRow: 0,
            startColumn: 0,
            rowData: [
              {
                values: CONFIG_COLUMNS.map((col) => ({
                  userEnteredValue: { stringValue: col },
                  userEnteredFormat: { textFormat: { bold: true } },
                })),
              },
            ],
          },
        ],
      },
    ],
  };
  const res = await sheetsFetch<{ spreadsheetId: string }>(
    `${SHEETS_API_BASE}`,
    token,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
  return res.spreadsheetId;
}

export async function readTab(
  sheetId: string,
  tabName: string,
  token: string,
  range?: string,
  options?: ReadOptions,
): Promise<RawRow[]> {
  const url = `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(tabName, range ?? 'A:Z')}`;
  const data = await sheetsFetch<{ values?: RawRow[] }>(
    url,
    token,
    options?.signal ? { signal: options.signal } : undefined,
    options?.onRetry,
  );
  return data.values ?? [];
}

/**
 * Parse the 1-based starting row index from a Google Sheets A1 `updatedRange`
 * string such as `'john-doe'!A15:G15`, `Sheet1!A2:G2`, or `A15`.
 * Returns `null` when absent or unparseable.
 */
export function parseUpdatedRangeStartRow(updatedRange?: string): number | null {
  if (!updatedRange) return null;
  const bangIdx = updatedRange.lastIndexOf('!');
  const cellRange = (bangIdx >= 0 ? updatedRange.slice(bangIdx + 1) : updatedRange).trim();
  const match = /^\$?[A-Z]+\$?(\d+)(?::\$?[A-Z]+\$?\d+)?$/i.exec(cellRange);
  if (!match?.[1]) return null;
  const row = Number.parseInt(match[1], 10);
  return Number.isInteger(row) && row >= 1 ? row : null;
}

type AppendValuesResponse = {
  updates?: {
    updatedRange?: string;
  };
};

export async function appendRows(
  sheetId: string,
  tabName: string,
  rows: ReadonlyArray<ReadonlyArray<string | number>>,
  token: string,
  range?: string,
): Promise<number | null> {
  const url =
    `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(tabName, range ?? EMPLOYEE_RANGE)}:append` +
    `?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const res = await sheetsFetch<AppendValuesResponse | null>(url, token, {
    method: 'POST',
    body: JSON.stringify({ values: rows }),
  });
  bustCacheForTab(sheetId, tabName);
  return parseUpdatedRangeStartRow(res?.updates?.updatedRange);
}

export async function updateRow(
  sheetId: string,
  tabName: string,
  rowIndex: number,
  row: ReadonlyArray<string | number>,
  token: string,
  range?: string,
): Promise<void> {
  const cols = range ?? `A${rowIndex}:Z${rowIndex}`;
  const url =
    `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(tabName, cols)}` +
    `?valueInputOption=USER_ENTERED`;
  await sheetsFetch(url, token, {
    method: 'PUT',
    body: JSON.stringify({ values: [row] }),
  });
  bustCacheForTab(sheetId, tabName);
}

/**
 * Physically remove a row from an employee tab via `deleteDimension`.
 *
 * We previously used `values:clear` here, which only blanks the cells —
 * relying on `rowToSlot` to skip the now-empty row on read. Empirically
 * that path was leaving rows behind (likely the `:clear` was succeeding
 * but a stale read or a wrong-indexed clear was leaving the original row
 * intact). `deleteDimension` removes the row entirely, so even if the
 * caller's `rowIndex` were off by one we'd shift a different row instead
 * of leaving the bad row behind silently. Subsequent rows shift up by one;
 * callers can update local `rowIndex` values in place or reload.
 */
export async function deleteRow(
  sheetId: string,
  tabName: string,
  rowIndex: number,
  token: string,
): Promise<void> {
  const numericSheetId = await getNumericSheetId(sheetId, tabName, token);
  try {
    await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
      method: 'POST',
      body: JSON.stringify({
        requests: [
          {
            deleteDimension: {
              range: {
                sheetId: numericSheetId,
                dimension: 'ROWS',
                startIndex: rowIndex - 1,
                endIndex: rowIndex,
              },
            },
          },
        ],
      }),
    });
  } catch (err) {
    if (err instanceof SheetsApiError && (err.status === 400 || err.status === 404)) {
      invalidateSheetIdCache(sheetId);
    }
    throw err;
  }
  bustCacheForTab(sheetId, tabName);
}

export type BatchUpdateEntry = {
  range: string;
  values: ReadonlyArray<ReadonlyArray<string | number>>;
};

export async function batchUpdateValues(
  sheetId: string,
  entries: readonly BatchUpdateEntry[],
  token: string,
): Promise<void> {
  if (entries.length === 0) return;
  const url = `${SHEETS_API_BASE}/${sheetId}/values:batchUpdate`;
  await sheetsFetch(url, token, {
    method: 'POST',
    body: JSON.stringify({
      valueInputOption: 'USER_ENTERED',
      data: entries.map((e) => ({ range: e.range, values: e.values })),
    }),
  });
  // Best effort bust for any tabs mentioned
  for (const e of entries) {
    const parts = e.range.split('!');
    const tab = (parts[0] || '').replace(/'/g, '');
    if (tab === CONFIG_TAB_NAME) {
      readCache.delete(cacheKey('employees', sheetId));
    } else if (tab && tab !== SETTINGS_TAB_NAME) {
      bustCacheForTab(sheetId, tab);
    }
  }
}

/**
 * Batch read multiple ranges with a single API call using values:batchGet.
 * Dramatically reduces quota usage compared to N separate readTab calls.
 * Returns list of {range, values} in the order (or as) returned by the API.
 */
export async function batchGetValues(
  sheetId: string,
  ranges: readonly string[],
  token: string,
  options?: ReadOptions,
): Promise<Array<{ range: string; values: RawRow[] }>> {
  if (ranges.length === 0) return [];
  const params = ranges.map((r) => `ranges=${encodeURIComponent(r)}`).join('&');
  const url = `${SHEETS_API_BASE}/${sheetId}/values:batchGet?${params}`;
  const data = await sheetsFetch<{ valueRanges?: Array<{ range?: string; values?: RawRow[] }> }>(
    url,
    token,
    options?.signal ? { signal: options.signal } : undefined,
    options?.onRetry,
  );
  return (data.valueRanges ?? []).map((vr) => ({
    range: vr.range ?? '',
    values: vr.values ?? [],
  }));
}

/** Helper to extract a tab name from a returned range string like "'jocelyn-vandertuin'!A:G" or "Tab!A1". */
function extractTabFromRange(rangeStr: string): string {
  // Handles optional quotes around tab name
  const m = /^'?([^'!]*)'?!/.exec(rangeStr) || /^([^!]+)!/.exec(rangeStr);
  return m ? (m[1] ?? '') : '';
}

// ============================================================
// Config tab (employee registry)
// ============================================================

export async function getEmployees(
  sheetId: string,
  token: string,
  options?: ReadOptions,
): Promise<Employee[]> {
  const key = cacheKey('employees', sheetId);
  if (!options?.bypassCache) {
    const cached = getFromCache<Employee[]>(key);
    if (cached) return cached;
  }

  const values = await readTab(sheetId, CONFIG_TAB_NAME, token, CONFIG_RANGE, options);
  const list = parseEmployeesRows(values);
  setInCache(key, list);
  return list;
}

function parseEmployeesRows(values: RawRow[]): Employee[] {
  if (values.length <= 1) return [];
  return values
    .slice(1)
    .map((row) => rowToEmployee(row))
    .filter((e): e is Employee => e !== null)
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

function rowToEmployee(row: RawRow): Employee | null {
  const [tabName, displayName, activeStr, color, sortOrderStr] = row;
  if (!tabName || !displayName) return null;
  return {
    tabName,
    displayName,
    active: String(activeStr ?? '').toUpperCase() === 'TRUE',
    color: color ?? '',
    sortOrder: Number.parseInt(String(sortOrderStr ?? '0'), 10) || 0,
  };
}

/**
 * Creates a new employee tab with headers and appends a row in `_Config`.
 * Does NOT trigger the Dashboard rebuild — caller is responsible for that
 * (SettingsPage does it after any employee mutation).
 */
export async function createEmployeeTab(
  sheetId: string,
  tabName: string,
  displayName: string,
  token: string,
  nextSortOrder: number,
): Promise<void> {
  // 1. Add the tab via batchUpdate
  const addUrl = `${SHEETS_API_BASE}/${sheetId}:batchUpdate`;
  await sheetsFetch(addUrl, token, {
    method: 'POST',
    body: JSON.stringify({
      requests: [
        {
          addSheet: {
            properties: {
              title: tabName,
              gridProperties: { rowCount: 1000, columnCount: EMPLOYEE_COLUMNS.length },
            },
          },
        },
      ],
    }),
  });

  // 2. Write the header row on the new tab
  await updateRow(
    sheetId,
    tabName,
    1,
    [...EMPLOYEE_COLUMNS],
    token,
    `A1:G1`,
  );

  // 3. Append the employee to `_Config`
  await appendRows(
    sheetId,
    CONFIG_TAB_NAME,
    [[tabName, displayName, 'TRUE', '', String(nextSortOrder)]],
    token,
    CONFIG_RANGE,
  );
  bustCacheForSheet(sheetId);
}

export async function updateEmployee(
  sheetId: string,
  employee: Employee,
  token: string,
): Promise<void> {
  const rows = await readTab(sheetId, CONFIG_TAB_NAME, token, CONFIG_RANGE);
  let rowIndex: number | null = null;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row && row[0] === employee.tabName) {
      rowIndex = i + 1;
      break;
    }
  }
  if (rowIndex === null) {
    throw new SheetsApiError(404, `Employee not found in _Config: ${employee.tabName}`);
  }
  await updateRow(
    sheetId,
    CONFIG_TAB_NAME,
    rowIndex,
    [
      employee.tabName,
      employee.displayName,
      employee.active ? 'TRUE' : 'FALSE',
      employee.color,
      String(employee.sortOrder),
    ],
    token,
    `A${rowIndex}:E${rowIndex}`,
  );
  bustCacheForSheet(sheetId);
}

/**
 * Rename the title of an existing sheet tab.
 * Throws if the old tab cannot be found.
 */
async function renameSheetTab(
  sheetId: string,
  oldTitle: string,
  newTitle: string,
  token: string,
): Promise<void> {
  const props = await listSheetProperties(sheetId, token);
  const sheet = props.sheets?.find((s) => s.properties?.title === oldTitle);
  const numericSheetId = sheet?.properties?.sheetId;
  if (numericSheetId === undefined) {
    throw new SheetsApiError(404, `Tab not found for rename: ${oldTitle}`);
  }
  await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
    method: 'POST',
    body: JSON.stringify({
      requests: [
        {
          updateSheetProperties: {
            properties: { sheetId: numericSheetId, title: newTitle },
            fields: 'title',
          },
        },
      ],
    }),
  });
  invalidateSheetIdCache(sheetId);
}

const TAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Rename an employee (or just update their displayName).
 *
 * - If newTabName differs from oldTabName, renames the Google Sheet tab AND
 *   updates the tabName key in _Config.
 * - Always updates displayName in _Config.
 * - Gracefully handles the case where the tab was already renamed outside the
 *   app (repairs the _Config pointer).
 *
 * IMPORTANT: after calling this, the caller must refresh employees and call
 * initOrRebuildDashboardTab because _AllSlots stacking formulas reference
 * tab titles by name.
 */
export async function renameEmployee(
  sheetId: string,
  oldTabName: string,
  newTabName: string,
  newDisplayName: string,
  token: string,
): Promise<Employee> {
  const trimmedNewTab = String(newTabName ?? '').trim();
  const trimmedDisplay = String(newDisplayName ?? '').trim();

  if (!TAB_NAME_RE.test(trimmedNewTab)) {
    throw new SheetsApiError(
      400,
      `tabName must be lowercase a-z0-9 + hyphens, start with alnum, ≤ 63 chars (got: "${trimmedNewTab}")`,
    );
  }
  if (!trimmedDisplay) {
    throw new SheetsApiError(400, 'displayName is required');
  }

  // Read _Config once for both employee list and row index (saves a read request).
  const configRows = await readTab(sheetId, CONFIG_TAB_NAME, token, CONFIG_RANGE);
  const currentEmployees: Employee[] = (configRows.length > 1 ? configRows.slice(1) : [])
    .map((row) => rowToEmployee(row))
    .filter((e): e is Employee => e !== null)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  const found = currentEmployees.find((e) => e.tabName === oldTabName);
  if (!found) {
    throw new SheetsApiError(404, `Employee not found in _Config: ${oldTabName}`);
  }

  const otherTabNames = currentEmployees
    .filter((e) => e.tabName !== oldTabName)
    .map((e) => e.tabName);
  if (otherTabNames.includes(trimmedNewTab)) {
    throw new SheetsApiError(409, `Employee already exists: ${trimmedNewTab}`);
  }

  if (trimmedNewTab !== oldTabName) {
    const props = await listSheetProperties(sheetId, token);
    const hasOld = (props.sheets ?? []).some((s) => s.properties?.title === oldTabName);
    const hasNew = (props.sheets ?? []).some((s) => s.properties?.title === trimmedNewTab);

    if (hasNew && hasOld) {
      throw new SheetsApiError(
        409,
        `Both "${oldTabName}" and "${trimmedNewTab}" tabs exist. Resolve manually in the Google Sheet.`,
      );
    }
    if (!hasOld && !hasNew) {
      throw new SheetsApiError(404, `Neither tab "${oldTabName}" nor "${trimmedNewTab}" exists`);
    }
    if (hasNew && !hasOld) {
      // Tab was already renamed outside the app (or by prior partial edit). Repair _Config only.
    } else if (!hasNew && hasOld) {
      await renameSheetTab(sheetId, oldTabName, trimmedNewTab, token);
    }
  }

  // Use the configRows we already read to find the physical row index (1-based) for the update.
  // (No extra readTab.)
  let rowIndex: number | null = null;
  for (let i = 1; i < configRows.length; i++) {
    const row = configRows[i];
    if (row && row[0] === oldTabName) {
      rowIndex = i + 1;
      break;
    }
  }
  if (rowIndex === null) {
    throw new SheetsApiError(404, `Employee row not found in _Config during rename: ${oldTabName}`);
  }

  await updateRow(
    sheetId,
    CONFIG_TAB_NAME,
    rowIndex,
    [
      trimmedNewTab,
      trimmedDisplay,
      found.active ? 'TRUE' : 'FALSE',
      found.color,
      String(found.sortOrder),
    ],
    token,
    `A${rowIndex}:E${rowIndex}`,
  );

  bustCacheForSheet(sheetId);
  return {
    tabName: trimmedNewTab,
    displayName: trimmedDisplay,
    active: found.active,
    color: found.color,
    sortOrder: found.sortOrder,
  };
}

/** Rewrite the sortOrder column for all employees based on their index in the passed list. */
export async function updateConfigOrder(
  sheetId: string,
  orderedTabNames: readonly string[],
  token: string,
): Promise<void> {
  // Re-read to get rowIndexes, since createEmployeeTab/appends may have shifted them.
  const values = await readTab(sheetId, CONFIG_TAB_NAME, token, CONFIG_RANGE);
  const entries: BatchUpdateEntry[] = [];
  const nameToDesiredOrder = new Map<string, number>();
  orderedTabNames.forEach((name, i) => nameToDesiredOrder.set(name, i + 1));

  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!row) continue;
    const rowIndex = i + 1;
    const tabName = row[0];
    if (!tabName) continue;
    const desired = nameToDesiredOrder.get(tabName);
    if (desired === undefined) continue;
    entries.push({
      range: `${CONFIG_TAB_NAME}!E${rowIndex}:E${rowIndex}`,
      values: [[String(desired)]],
    });
  }
  await batchUpdateValues(sheetId, entries, token);
  bustCacheForSheet(sheetId);
}

// ============================================================
// Employee tab (slots for one employee)
// ============================================================

export async function readEmployeeSlots(
  sheetId: string,
  tabName: string,
  token: string,
  options?: ReadOptions,
): Promise<Slot[]> {
  const key = cacheKey('slots', sheetId, tabName);
  if (!options?.bypassCache) {
    const cached = getFromCache<Slot[]>(key);
    if (cached) return cached;
  }

  const values = await readTab(sheetId, tabName, token, EMPLOYEE_RANGE, options);
  if (values.length <= 1) {
    setInCache(key, []);
    return [];
  }
  const slots: Slot[] = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    if (!row) continue;
    const rowIndex = i + 1;
    const parsed = rowToSlot(row, rowIndex);
    if (parsed) slots.push(parsed);
  }
  setInCache(key, slots);
  return slots;
}

/** Read one row straight from the sheet, to check what it holds before writing to it. */
export async function readEmployeeRow(
  sheetId: string,
  tabName: string,
  rowIndex: number,
  token: string,
): Promise<Slot | null> {
  const values = await readTab(sheetId, tabName, token, `A${rowIndex}:G${rowIndex}`);
  return values[0] ? rowToSlot(values[0], rowIndex) : null;
}

/**
 * Load slots for multiple employees using a SINGLE batchGet request.
 * This is critical to stay under Sheets "Read requests per minute per user" quota
 * when there are several active employees (the old Promise.all of individual reads
 * would issue N separate read requests).
 *
 * Errors propagate directly so callers (e.g. `useSheetRunner` for 401 refresh
 * and `DashboardPage` error states) handle failures instead of rendering 0.00h.
 *
 * One exception: Google refuses the whole request when a single tab is gone. The
 * other tabs are then loaded without it, and the missing one is left out of the
 * result, so the caller can say which employee has no tab.
 */
export async function readEmployeeSlotsBatch(
  sheetId: string,
  tabNames: readonly string[],
  token: string,
  options?: ReadOptions,
): Promise<Map<string, Slot[]>> {
  if (tabNames.length === 0) return new Map();

  // Check per-tab cache first unless bypassing cache; if all hit, skip the API call.
  const result = new Map<string, Slot[]>();
  const missing: string[] = [];
  for (const tab of tabNames) {
    const ck = cacheKey('slots', sheetId, tab);
    const hit = options?.bypassCache ? undefined : getFromCache<Slot[]>(ck);
    if (hit) result.set(tab, hit);
    else missing.push(tab);
  }
  if (missing.length === 0) return result;

  const rangeSpecs = missing.map((tab) => `${tab}!${EMPLOYEE_RANGE}`);
  let batchResults: Awaited<ReturnType<typeof batchGetValues>>;
  try {
    batchResults = await batchGetValues(sheetId, rangeSpecs, token, options);
  } catch (err) {
    if (!(err instanceof SheetsApiError) || err.status !== 400) throw err;
    const props = await listSheetProperties(sheetId, token, options);
    const titles = new Set((props.sheets ?? []).map((s) => s.properties?.title));
    const present = tabNames.filter((tab) => titles.has(tab));
    if (present.length === tabNames.length) throw err;
    return readEmployeeSlotsBatch(sheetId, present, token, options);
  }

  for (const { range, values } of batchResults) {
    const tab = extractTabFromRange(range);
    if (!tab || !missing.includes(tab)) continue;
    if (values.length <= 1) {
      result.set(tab, []);
      setInCache(cacheKey('slots', sheetId, tab), []);
      continue;
    }
    const slots: Slot[] = [];
    for (let i = 1; i < values.length; i++) {
      const row = values[i];
      if (!row) continue;
      const parsed = rowToSlot(row, i + 1);
      if (parsed) slots.push(parsed);
    }
    result.set(tab, slots);
    setInCache(cacheKey('slots', sheetId, tab), slots);
  }
  // Ensure all requested tabs are present even if missing from response
  for (const tab of missing) {
    if (!result.has(tab)) {
      result.set(tab, []);
      setInCache(cacheKey('slots', sheetId, tab), []);
    }
  }
  return result;
}

function rowToSlot(row: RawRow, rowIndex: number): Slot | null {
  const [date, day, slotTypeRaw, start, end, hoursRaw, notes] = row;
  if (!date) return null;
  if (!parseISODate(date)) return null;
  const slotType: SlotType = slotTypeRaw === 'break' ? 'break' : 'work';
  // normalizeStoredTime repairs the round-trip damage from prior
  // USER_ENTERED writes (e.g. "0:00" → "00:00", "2:15 PM" → "14:15") so
  // legacy rows render and validate the same as freshly-written ones.
  const startStr = normalizeStoredTime(start ?? '');
  const endStr = normalizeStoredTime(end ?? '');
  const storedHours = Number.parseFloat(String(hoursRaw ?? '0'));
  const hours =
    Number.isFinite(storedHours) && storedHours !== 0
      ? storedHours
      : isValidHHMM(startStr) && isValidHHMM(endStr)
        ? calculateHours(startStr, endStr, slotType)
        : 0;
  return {
    slotId: `${date}|${slotType}|${startStr}|${rowIndex}`,
    rowIndex,
    date,
    day: day ?? dayAbbrev(parseISODate(date) ?? new Date()),
    slotType,
    start: startStr,
    end: endStr,
    hours,
    notes: notes ?? '',
  };
}

/**
 * Force Sheets to store the value as text via the apostrophe prefix instead
 * of parsing it as a time-of-day serial. We use `valueInputOption=USER_ENTERED`
 * so date (col A) and hours (col F) still get parsed as their natural types,
 * but a bare "07:00" in start/end gets coerced into a serial number that
 * round-trips back through the cell's number format as "0:00", "7:00 AM",
 * etc. — none of which match `isValidHHMM`. Apostrophe-prefix scopes the
 * "store as text" behavior to just the time columns without affecting the
 * date / hours parsing.
 */
function asSheetText(s: string): string {
  return s ? `'${s}` : '';
}

/** Convenience: re-derive `day` from the date and return a row ready to write. */
export function slotToRowDerived(slot: Omit<Slot, 'slotId' | 'rowIndex' | 'day'>): ReadonlyArray<string | number> {
  const d = parseISODate(slot.date);
  const day = d ? dayAbbrev(d) : '';
  return [
    slot.date,
    day,
    slot.slotType,
    asSheetText(slot.start),
    asSheetText(slot.end),
    slot.hours,
    slot.notes,
  ];
}

// ============================================================
// App settings (`_Settings` tab — key / value)
// ============================================================

const DEFAULT_SETTINGS: AppSettings = {
  timezone: DEFAULT_TIMEZONE,
  displayMode: DEFAULT_DISPLAY_MODE,
};

/**
 * Idempotent: creates the `_Settings` tab if absent, writes headers + default
 * rows for any missing keys. Returns the resulting settings.
 */
export async function ensureSettingsTab(
  sheetId: string,
  token: string,
  options?: ReadOptions,
): Promise<AppSettings> {
  // Fast path — does the tab exist?
  let existingRows: RawRow[] | null = null;
  try {
    existingRows = await readTab(sheetId, SETTINGS_TAB_NAME, token, SETTINGS_RANGE, options);
  } catch (err) {
    if (!(err instanceof SheetsApiError && err.status === 400)) throw err;
  }

  if (existingRows === null) {
    // Create the tab.
    const addUrl = `${SHEETS_API_BASE}/${sheetId}:batchUpdate`;
    await sheetsFetch(addUrl, token, {
      method: 'POST',
      body: JSON.stringify({
        requests: [
          {
            addSheet: {
              properties: {
                title: SETTINGS_TAB_NAME,
                hidden: false,
                gridProperties: { rowCount: 50, columnCount: 2 },
              },
            },
          },
        ],
      }),
    });
    invalidateSheetIdCache(sheetId);
    // Write header + default rows.
    await updateRow(sheetId, SETTINGS_TAB_NAME, 1, ['key', 'value'], token, 'A1:B1');
    await appendRows(
      sheetId,
      SETTINGS_TAB_NAME,
      [
        [SETTING_KEYS.TIMEZONE, DEFAULT_SETTINGS.timezone],
        [SETTING_KEYS.DISPLAY_MODE, DEFAULT_SETTINGS.displayMode],
      ],
      token,
      SETTINGS_RANGE,
    );
    return { ...DEFAULT_SETTINGS };
  }

  return parseAndSyncSettingsRows(sheetId, existingRows, token);
}

async function parseAndSyncSettingsRows(
  sheetId: string,
  existingRows: RawRow[],
  token: string,
): Promise<AppSettings> {
  // Tab exists — merge missing keys.
  const existing = new Map<string, string>();
  for (let i = 1; i < existingRows.length; i++) {
    const row = existingRows[i];
    if (!row) continue;
    const k = row[0];
    if (k) existing.set(k, row[1] ?? '');
  }
  const toAppend: Array<readonly [string, string]> = [];
  if (!existing.has(SETTING_KEYS.TIMEZONE)) {
    toAppend.push([SETTING_KEYS.TIMEZONE, DEFAULT_SETTINGS.timezone]);
  }
  if (!existing.has(SETTING_KEYS.DISPLAY_MODE)) {
    toAppend.push([SETTING_KEYS.DISPLAY_MODE, DEFAULT_SETTINGS.displayMode]);
  }
  if (toAppend.length > 0) {
    await appendRows(sheetId, SETTINGS_TAB_NAME, toAppend, token, SETTINGS_RANGE);
  }
  return {
    timezone: existing.get(SETTING_KEYS.TIMEZONE) || DEFAULT_SETTINGS.timezone,
    displayMode: ((): DisplayMode => {
      const v = existing.get(SETTING_KEYS.DISPLAY_MODE);
      return v === '12h' || v === '24h' ? v : DEFAULT_DISPLAY_MODE;
    })(),
  };
}

/**
 * Load `_Settings!A:B` and `_Config!A:E` in a single `values:batchGet` request
 * for cold bootstrap and sheet switches. Populates the employees read cache.
 *
 * On HTTP 400 (e.g. a legacy or newly provisioned sheet missing `_Settings`),
 * falls back to `ensureSettingsTab` + `getEmployees` so `_Settings` is created
 * while real 400 errors (such as a missing `_Config` tab) still propagate.
 */
export async function loadSheetBootstrap(
  sheetId: string,
  token: string,
  options?: ReadOptions,
): Promise<{ settings: AppSettings; employees: Employee[] }> {
  let batchResults: Awaited<ReturnType<typeof batchGetValues>>;
  try {
    batchResults = await batchGetValues(
      sheetId,
      [`${SETTINGS_TAB_NAME}!${SETTINGS_RANGE}`, `${CONFIG_TAB_NAME}!${CONFIG_RANGE}`],
      token,
      options,
    );
  } catch (err) {
    if (!(err instanceof SheetsApiError && err.status === 400)) throw err;
    const settings = await ensureSettingsTab(sheetId, token, options);
    const employees = await getEmployees(sheetId, token, options);
    return { settings, employees };
  }

  let settingsRows: RawRow[] | undefined;
  let configRows: RawRow[] | undefined;
  for (const { range, values } of batchResults) {
    const tab = extractTabFromRange(range);
    if (tab === SETTINGS_TAB_NAME) settingsRows = values;
    else if (tab === CONFIG_TAB_NAME) configRows = values;
  }
  settingsRows ??= batchResults[0]?.values ?? [];
  configRows ??= batchResults[1]?.values ?? [];

  const settings = await parseAndSyncSettingsRows(sheetId, settingsRows, token);
  const employees = parseEmployeesRows(configRows);
  setInCache(cacheKey('employees', sheetId), employees);
  return { settings, employees };
}

/**
 * Update a single setting key. If the key doesn't exist yet, appends it.
 * Caller is responsible for calling `ensureSettingsTab` once before first use
 * so the sheet exists.
 */
export async function writeAppSetting(
  sheetId: string,
  key: string,
  value: string,
  token: string,
): Promise<void> {
  const rows = await readTab(sheetId, SETTINGS_TAB_NAME, token, SETTINGS_RANGE);
  let rowIndex: number | null = null;
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (row && row[0] === key) {
      rowIndex = i + 1;
      break;
    }
  }
  if (rowIndex !== null) {
    await updateRow(
      sheetId,
      SETTINGS_TAB_NAME,
      rowIndex,
      [key, value],
      token,
      `A${rowIndex}:B${rowIndex}`,
    );
  } else {
    await appendRows(sheetId, SETTINGS_TAB_NAME, [[key, value]], token, SETTINGS_RANGE);
  }
}

// ============================================================
// Dashboard sheet tab — live-formula current-week view
// ============================================================

type SpreadsheetProperties = {
  sheets?: Array<{
    properties?: {
      sheetId?: number;
      title?: string;
      index?: number;
    };
  }>;
};

async function listSheetProperties(
  sheetId: string,
  token: string,
  options?: ReadOptions,
): Promise<SpreadsheetProperties> {
  const url = `${SHEETS_API_BASE}/${sheetId}?fields=sheets(properties(sheetId,title,index))`;
  const props = await sheetsFetch<SpreadsheetProperties>(
    url,
    token,
    options?.signal ? { signal: options.signal } : undefined,
    options?.onRetry,
  );
  populateSheetIdCache(sheetId, props);
  return props;
}

async function getNumericSheetId(
  sheetId: string,
  tabName: string,
  token: string,
): Promise<number> {
  const cached = sheetIdCache.get(sheetId)?.get(tabName);
  if (cached !== undefined) return cached;
  const props = await listSheetProperties(sheetId, token);
  const refreshed = sheetIdCache.get(sheetId)?.get(tabName) ??
    props.sheets?.find((s) => s.properties?.title === tabName)?.properties?.sheetId;
  if (refreshed === undefined) {
    throw new SheetsApiError(404, `Tab not found: ${tabName}`);
  }
  return refreshed;
}

/**
 * Idempotent: ensures the `Dashboard` tab sits at index 0 with a native
 * Google Sheets Pivot Table that users can reconfigure live to switch between
 * views (all-employees vs one-employee, daily vs weekly vs monthly vs yearly
 * vs all-time). The pivot sources from a hidden `_AllSlots` tab that
 * consolidates every employee's rows with an Employee column tacked on via
 * a single stacking formula.
 *
 * Call this on first Dashboard-page load or whenever the employee list
 * changes — the stacking formula references each active employee's tab by
 * name, so it has to be rewritten when the roster changes.
 */
export async function initOrRebuildDashboardTab(
  sheetId: string,
  employees: readonly Employee[],
  token: string,
): Promise<void> {
  const active = employees
    .filter((e) => e.active)
    .sort((a, b) => a.sortOrder - b.sortOrder);

  // --- Phase 1: ensure Dashboard (index 0, visible) and _AllSlots (hidden)
  //              exist and are cleared of any prior content / pivots.
  let props = await listSheetProperties(sheetId, token);
  let dashboardSheetId = props.sheets?.find((s) => s.properties?.title === DASHBOARD_TAB_NAME)?.properties?.sheetId;
  let allSlotsSheetId = props.sheets?.find((s) => s.properties?.title === ALL_SLOTS_TAB_NAME)?.properties?.sheetId;

  const phase1: unknown[] = [];
  if (dashboardSheetId === undefined) {
    phase1.push({
      addSheet: {
        properties: {
          title: DASHBOARD_TAB_NAME,
          index: 0,
          gridProperties: { rowCount: 200, columnCount: 20, frozenRowCount: 6 },
        },
      },
    });
  } else {
    phase1.push({
      updateSheetProperties: {
        properties: { sheetId: dashboardSheetId, index: 0, hidden: false },
        fields: 'index,hidden',
      },
    });
    phase1.push({
      updateCells: {
        range: { sheetId: dashboardSheetId },
        fields: 'userEnteredValue,userEnteredFormat,pivotTable',
      },
    });
  }
  if (allSlotsSheetId === undefined) {
    phase1.push({
      addSheet: {
        properties: {
          title: ALL_SLOTS_TAB_NAME,
          hidden: true,
          gridProperties: { rowCount: 5000, columnCount: 10 },
        },
      },
    });
  } else {
    phase1.push({
      updateSheetProperties: {
        properties: { sheetId: allSlotsSheetId, hidden: true },
        fields: 'hidden',
      },
    });
    phase1.push({
      updateCells: {
        range: { sheetId: allSlotsSheetId },
        fields: 'userEnteredValue,userEnteredFormat',
      },
    });
  }

  if (phase1.length > 0) {
    const res = await sheetsFetch<{
      replies?: Array<{ addSheet?: { properties?: { title?: string; sheetId?: number } } }>;
    }>(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
      method: 'POST',
      body: JSON.stringify({ requests: phase1 }),
    });
    for (const r of res.replies ?? []) {
      const p = r.addSheet?.properties;
      if (p?.title === DASHBOARD_TAB_NAME && p.sheetId !== undefined) dashboardSheetId = p.sheetId;
      if (p?.title === ALL_SLOTS_TAB_NAME && p.sheetId !== undefined) allSlotsSheetId = p.sheetId;
    }
    invalidateSheetIdCache(sheetId);
  }

  // We need both IDs from here on out.
  if (dashboardSheetId === undefined || allSlotsSheetId === undefined) {
    props = await listSheetProperties(sheetId, token);
    dashboardSheetId = props.sheets?.find((s) => s.properties?.title === DASHBOARD_TAB_NAME)?.properties?.sheetId;
    allSlotsSheetId = props.sheets?.find((s) => s.properties?.title === ALL_SLOTS_TAB_NAME)?.properties?.sheetId;
  }
  if (dashboardSheetId === undefined || allSlotsSheetId === undefined) {
    throw new SheetsApiError(500, 'Failed to resolve Dashboard / _AllSlots sheet IDs');
  }

  // --- Phase 2: write cell values via values.batchUpdate (header rows,
  //              intro copy, stacking formula). Pivot creation happens in
  //              phase 3 via spreadsheets.batchUpdate because it needs the
  //              richer UpdateCellsRequest shape.
  const dashboardHeader: string[][] = [
    ['Employee Timesheet — Dashboard'],
    [],
    ['↓ The pivot table below starts at row 8. To reconfigure it:'],
    [
      '   1. Hover the cursor over the pivot table.',
    ],
    [
      '   2. Click the "Edit" button that appears (top-right of the pivot).',
    ],
    [
      '   3. Use the editor panel to filter by employee, change the Date grouping (Day / Week / Month / Year / Day-of-Week), or add SlotType as a filter.',
    ],
  ];

  const allSlotsRows = buildAllSlotsSheetValues(active);

  await batchUpdateValues(
    sheetId,
    [
      { range: `${DASHBOARD_TAB_NAME}!A1:A6`, values: dashboardHeader },
      { range: `${ALL_SLOTS_TAB_NAME}!A1:H1`, values: [[...ALL_SLOTS_HEADERS]] },
      ...(allSlotsRows
        ? [{ range: `${ALL_SLOTS_TAB_NAME}!A2:A2`, values: [[allSlotsRows]] as string[][] }]
        : []),
    ],
    token,
  );

  // --- Phase 3: drop a pivot table onto Dashboard!A8 sourcing from _AllSlots.
  //              Default view: rows = Employee + Date(grouped by week),
  //              values = SUM(Hours), columns = (none), filters = (none).
  //              User can reconfigure in-place via the pivot editor.
  const pivotRequest = {
    updateCells: {
      rows: [
        {
          values: [
            {
              pivotTable: {
                source: {
                  sheetId: allSlotsSheetId,
                  startRowIndex: 0,
                  startColumnIndex: 0,
                  endColumnIndex: 8,
                },
                rows: [
                  {
                    sourceColumnOffset: 0,
                    showTotals: true,
                    sortOrder: 'ASCENDING',
                    label: 'Employee',
                  },
                  {
                    sourceColumnOffset: 1,
                    showTotals: false,
                    sortOrder: 'ASCENDING',
                    label: 'Date',
                    // Sheets API's PivotTable.DateTimeRuleType enum does NOT
                    // include a week-bucket option — week grouping is a UI-
                    // only feature applied via manual bucket editing. We
                    // default to YEAR_MONTH_DAY (one row per distinct date)
                    // and the user can switch to YEAR_MONTH / YEAR_QUARTER /
                    // YEAR / DAY_OF_WEEK directly from the pivot editor panel
                    // if they want a rolled-up view.
                    groupRule: {
                      dateTimeRule: { type: 'YEAR_MONTH_DAY' },
                    },
                  },
                ],
                values: [
                  {
                    sourceColumnOffset: 6,
                    summarizeFunction: 'SUM',
                    name: 'Hours',
                  },
                ],
                valueLayout: 'HORIZONTAL',
              },
            },
          ],
        },
      ],
      start: { sheetId: dashboardSheetId, rowIndex: 7, columnIndex: 0 },
      fields: 'pivotTable',
    },
  };

  await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
    method: 'POST',
    body: JSON.stringify({ requests: [pivotRequest] }),
  });
}

const ALL_SLOTS_HEADERS = [
  'Employee',
  'Date',
  'Day',
  'SlotType',
  'Start',
  'End',
  'Hours',
  'Notes',
] as const;

/**
 * Build a single monster formula for `_AllSlots!A2` that vertically stacks
 * each active employee's rows with an Employee column prepended, and filters
 * out placeholder rows that come from empty tabs.
 *
 * The QUERY wrapper at the outermost level strips rows where Col1 is blank,
 * which is what the IFERROR fallback per employee produces for an empty tab.
 */
function buildAllSlotsSheetValues(activeEmployees: readonly Employee[]): string | null {
  if (activeEmployees.length === 0) return null;
  const blocks = activeEmployees
    .map((e) => {
      const ref = sheetRef(e.tabName);
      const name = e.tabName.replace(/"/g, '""');
      // Per-employee block: { [EmployeeColumn], [tab A2:G] }.
      // IFERROR to a single-row 8-col placeholder if the tab is empty.
      return (
        `IFERROR(ARRAYFORMULA({IF(${ref}!A2:A<>"", "${name}", ""), ${ref}!A2:G}), ` +
        `{"","","","","","","",""})`
      );
    })
    .join(';');
  return (
    `=IFERROR(QUERY({${blocks}}, "SELECT * WHERE Col1 <> '' AND Col1 IS NOT NULL", 0), ` +
    `{"","","","","","","",""})`
  );
}

function sheetRef(tabName: string): string {
  // Quote the tab name so Sheets accepts hyphens / spaces.
  return `'${tabName.replace(/'/g, "''")}'`;
}

export { toISODate };
