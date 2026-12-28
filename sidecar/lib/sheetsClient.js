// Stateless Sheets client for the sidecar. Every call takes the caller's own
// OAuth access token — there are no service-account credentials anywhere in
// the sidecar. The sidecar is a thin proxy that adds per-(sheet, tab) mutex
// locking + zod-validated upsert-by-key semantics on top of the raw Sheets
// REST API. It's safe to run anywhere by anyone.

import { createHash } from 'node:crypto';
import { resilientFetch, SheetsError } from './resilientFetch.js';

export { SheetsError };

const SHEETS_API_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';
const CONFIG_TAB = '_Config';
const DAY_ABBREV = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Simple in-memory LRU + TTL cache for read operations to reduce Sheets API
// quota usage. 30s TTL, bounded capacity, busted on mutations.
//
// Google decides who may read a sheet, so a stored answer may only go back to
// the token Google gave it to. The caller's token (as a hash, so the map never
// holds a usable token) is therefore the last part of every key. Last, because
// a mutation busts by the leading parts and must clear every caller.
const readCache = new Map();
const inFlightReads = new Map();
const CACHE_TTL_MS = 30000;
const DEFAULT_CACHE_MAX_ENTRIES = 500;
let cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES;

export function clearReadCache() {
  readCache.clear();
  inFlightReads.clear();
}
function cacheKey(...parts) {
  return parts.map(p => String(p || '')).join('::');
}
function callerKey(token, ...parts) {
  return cacheKey(...parts, createHash('sha256').update(String(token ?? '')).digest('hex'));
}
function getCached(key) {
  const item = readCache.get(key);
  if (!item) return null;
  if (item.expiry <= Date.now()) {
    readCache.delete(key);
    return null;
  }
  // Promote to most-recently-used position.
  readCache.delete(key);
  readCache.set(key, item);
  return item.value;
}
function setCached(key, value) {
  if (readCache.has(key)) {
    readCache.delete(key);
  }
  while (readCache.size >= cacheMaxEntries && readCache.size > 0) {
    const oldestKey = readCache.keys().next().value;
    readCache.delete(oldestKey);
  }
  if (cacheMaxEntries > 0) {
    readCache.set(key, { value, expiry: Date.now() + CACHE_TTL_MS });
  }
}
function bustCache(key) {
  const covers = k => k === key || k.startsWith(`${key}::`);
  for (const k of readCache.keys()) {
    if (covers(k)) readCache.delete(k);
  }
  for (const [k, inflight] of inFlightReads) {
    if (covers(k)) {
      inflight.invalidated = true;
      inFlightReads.delete(k);
    }
  }
}
function bustTabCache(sheetId, tabName) {
  bustCache(cacheKey('slots', sheetId, tabName));
  bustCache(cacheKey('weeks', sheetId, tabName));
}
async function coalesceRead(key, fetcher) {
  const cached = getCached(key);
  if (cached !== null) return cached;
  const existing = inFlightReads.get(key);
  if (existing) return existing.promise;
  const entry = { promise: null, invalidated: false };
  const promise = (async () => {
    try {
      const value = await fetcher();
      if (!entry.invalidated) {
        setCached(key, value);
      }
      return value;
    } finally {
      if (inFlightReads.get(key) === entry) {
        inFlightReads.delete(key);
      }
    }
  })();
  entry.promise = promise;
  inFlightReads.set(key, entry);
  return promise;
}

// Internal testing hooks (not part of the public HTTP contract).
export const _internal = {
  readCache,
  inFlightReads,
  cacheKey,
  callerKey,
  bustCache,
  resetCache() {
    readCache.clear();
    inFlightReads.clear();
    cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES;
  },
  setCacheMaxEntries(limit) {
    cacheMaxEntries = limit;
    while (readCache.size > cacheMaxEntries && readCache.size > 0) {
      const oldestKey = readCache.keys().next().value;
      readCache.delete(oldestKey);
    }
  },
};

async function sheetsFetch(url, token, init) {
  return resilientFetch(url, token, init, { serviceName: 'Google Sheets' });
}

function encodeRange(tab, range) {
  return encodeURIComponent(`${tab}!${range}`);
}

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function dayAbbrevForISO(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return DAY_ABBREV[dt.getUTCDay()];
}

function isValidISODate(iso) {
  if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

async function getTabMap(sheetId, token, { fresh = false } = {}) {
  const key = callerKey(token, 'tabs', sheetId);
  const fetchTabs = async () => {
    const url = `${SHEETS_API_BASE}/${sheetId}?fields=sheets(properties(sheetId,title))`;
    const data = await sheetsFetch(url, token);
    const map = new Map();
    for (const s of data.sheets ?? []) {
      const title = s.properties?.title;
      const numericId = s.properties?.sheetId;
      if (title !== undefined && numericId !== undefined) {
        map.set(title, numericId);
      }
    }
    return map;
  };
  if (fresh) {
    const map = await fetchTabs();
    setCached(key, map);
    return map;
  }
  return coalesceRead(key, fetchTabs);
}

async function tabExists(sheetId, tabName, token, opts) {
  const tabs = await getTabMap(sheetId, token, opts);
  return tabs.has(tabName);
}

async function getNumericSheetId(sheetId, tabName, token) {
  // The stored list may be older than the tab, so a miss is checked once with Google.
  const numericId =
    (await getTabMap(sheetId, token)).get(tabName) ??
    (await getTabMap(sheetId, token, { fresh: true })).get(tabName);
  if (numericId === undefined) {
    throw new SheetsError(404, `Tab not found: ${tabName}`);
  }
  return numericId;
}

async function getTabValues(sheetId, tabName, range, token) {
  try {
    return await getValues(sheetId, tabName, range, token);
  } catch (err) {
    if (err instanceof SheetsError && err.status === 400) {
      if (!(await tabExists(sheetId, tabName, token, { fresh: true }))) {
        throw new SheetsError(404, `Employee tab not found: ${tabName}`);
      }
    }
    throw err;
  }
}

function computeWeekStarts(dates) {
  const uniqueDates = new Set();
  for (const d of dates) {
    if (d) uniqueDates.add(d);
  }
  const sundays = new Set();
  for (const dateStr of uniqueDates) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay(); // 0 = Sunday
    dt.setUTCDate(dt.getUTCDate() - dow);
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    sundays.add(`${yy}-${mm}-${dd}`);
  }
  return Array.from(sundays).sort((a, b) => b.localeCompare(a));
}

// Apostrophe-prefix forces Sheets to store the cell as text. We need this for
// start/end specifically — without it, USER_ENTERED parses "07:00" as a time
// serial and the cell's number format re-renders it on read as "0:00",
// "7:00 AM", etc. (none of which match the canonical HH:MM regex). Date and
// hours columns SHOULD parse, so we don't apostrophe those.
function asSheetText(s) {
  return s ? `'${s}` : '';
}

// Tolerant reverse of asSheetText for legacy rows already mangled by the
// USER_ENTERED round-trip — accepts H:MM, HH:MM, H:MM AM/PM, etc., maps to
// canonical 24-hour HH:MM. Pass-through if unrecognized.
function normalizeStoredTime(s) {
  if (!s) return '';
  if (/^([01]\d|2[0-3]):([0-5]\d)$/.test(s)) return s;
  const m = /^\s*(\d{1,2}):(\d{2})(?:\s*([AaPp])\.?[Mm]?\.?)?\s*$/.exec(s);
  if (!m) return s;
  let h = Number(m[1]);
  const mm = Number(m[2]);
  if (mm > 59) return s;
  const period = m[3]?.toUpperCase();
  if (period === 'A') {
    if (h < 1 || h > 12) return s;
    if (h === 12) h = 0;
  } else if (period === 'P') {
    if (h < 1 || h > 12) return s;
    if (h !== 12) h += 12;
  } else if (h > 23) {
    return s;
  }
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

async function getValues(sheetId, tabName, range, token) {
  const url = `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(tabName, range)}`;
  const data = await sheetsFetch(url, token);
  return data.values ?? [];
}

export async function listEmployees(sheetId, token) {
  const key = callerKey(token, 'employees', sheetId);
  return coalesceRead(key, async () => {
    const rows = await getValues(sheetId, CONFIG_TAB, 'A:E', token);
    if (rows.length <= 1) return [];
    return rows
      .slice(1)
      .map((row) => ({
        tabName: row[0] ?? '',
        displayName: row[1] ?? '',
        active: String(row[2] ?? '').toUpperCase() === 'TRUE',
        color: row[3] ?? '',
        sortOrder: Number.parseInt(row[4] ?? '0', 10) || 0,
      }))
      .filter((e) => e.tabName && e.displayName)
      .sort((a, b) => a.sortOrder - b.sortOrder);
  });
}

export async function readSlots(sheetId, tabName, token, options = {}) {
  const key = callerKey(token, 'slots', sheetId, tabName);
  // A write has to find rows by where they are now, not by an answer up to 30 s old.
  if (options?.bypassCache) bustTabCache(sheetId, tabName);
  return coalesceRead(key, async () => {
    const rows = await getTabValues(sheetId, tabName, 'A:G', token);
    const slots = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || !row[0]) continue;
      slots.push({
        rowIndex: i + 1,
        date: row[0],
        day: row[1] ?? dayAbbrevForISO(row[0]),
        slotType: row[2] === 'break' ? 'break' : 'work',
        start: normalizeStoredTime(row[3] ?? ''),
        end: normalizeStoredTime(row[4] ?? ''),
        hours: Number.parseFloat(row[5] ?? '0') || 0,
        notes: row[6] ?? '',
      });
    }
    return slots;
  });
}

export async function readSlotsInWeek(sheetId, tabName, weekStartISO, token) {
  if (!isValidISODate(weekStartISO)) {
    throw new SheetsError(400, `weekStart must be YYYY-MM-DD (got: ${weekStartISO})`);
  }
  const slots = await readSlots(sheetId, tabName, token);
  const endISO = addDaysISO(weekStartISO, 6);
  return slots.filter((s) => s.date >= weekStartISO && s.date <= endISO);
}

export async function listWeekStarts(sheetId, tabName, token) {
  const weeksKey = callerKey(token, 'weeks', sheetId, tabName);
  const cachedWeeks = getCached(weeksKey);
  if (cachedWeeks !== null) return cachedWeeks;

  const slotsKey = callerKey(token, 'slots', sheetId, tabName);
  const cachedSlots = getCached(slotsKey);
  if (cachedSlots !== null) {
    const weeks = computeWeekStarts(cachedSlots.map((s) => s.date));
    setCached(weeksKey, weeks);
    return weeks;
  }

  return coalesceRead(weeksKey, async () => {
    const inFlightSlots = inFlightReads.get(slotsKey);
    if (inFlightSlots) {
      const slots = await inFlightSlots.promise;
      return computeWeekStarts(slots.map((s) => s.date));
    }
    const rows = await getTabValues(sheetId, tabName, 'A2:A', token);
    const dates = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || !row[0]) continue;
      dates.push(row[0]);
    }
    return computeWeekStarts(dates);
  });
}

/** Upsert slots by (date, slotType, start). Caller must hold a per-(sheet,tab) mutex. */
export async function upsertSlots(sheetId, tabName, slots, token) {
  const existing = await readSlots(sheetId, tabName, token, { bypassCache: true });
  const byKey = new Map();
  for (const s of existing) byKey.set(`${s.date}|${s.slotType}|${s.start}`, s);

  // The same key twice in one request: the last one counts, as it would in two requests.
  const wanted = new Map();
  for (const s of slots) wanted.set(`${s.date}|${s.slotType}|${s.start}`, s);

  const updates = [];
  const appends = [];
  for (const s of wanted.values()) {
    const day = s.day || dayAbbrevForISO(s.date);
    const row = [
      s.date,
      day,
      s.slotType,
      asSheetText(s.start),
      asSheetText(s.end),
      s.hours,
      s.notes ?? '',
    ];
    const match = byKey.get(`${s.date}|${s.slotType}|${s.start}`);
    if (match) {
      updates.push({
        range: `${tabName}!A${match.rowIndex}:G${match.rowIndex}`,
        values: [row],
      });
    } else {
      appends.push(row);
    }
  }

  const writePromises = [];
  if (updates.length > 0) {
    writePromises.push(
      sheetsFetch(
        `${SHEETS_API_BASE}/${sheetId}/values:batchUpdate`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: updates }),
        },
      ),
    );
  }
  if (appends.length > 0) {
    writePromises.push(
      sheetsFetch(
        `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(tabName, 'A:G')}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
        token,
        {
          method: 'POST',
          body: JSON.stringify({ values: appends }),
        },
      ),
    );
  }
  // Wait for both, also when one fails: the caller's lock may only open once
  // nothing is still on its way to the sheet.
  const results = await Promise.allSettled(writePromises);
  bustTabCache(sheetId, tabName);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;

  return {
    updated: updates.length,
    appended: appends.length,
    total: updates.length + appends.length,
  };
}

/**
 * Delete slots by natural key `(date, slotType, start)`. Caller must hold a
 * per-(sheet,tab) mutex so concurrent POSTs don't race the rowIndex lookup.
 *
 * Uses `deleteDimension` to physically remove rows (rather than `values:clear`
 * which only blanks cells and leaves an empty row that can confuse reads /
 * the dashboard pivot). Multiple deletions are submitted as a single
 * `batchUpdate` in **descending** rowIndex order — earlier deletions would
 * shift later rowIndexes and target the wrong row.
 *
 * Match semantics use the same normalization the read path applies, so
 * legacy rows with mangled times (e.g. "0:00", "2:15 PM") match an agent
 * request keyed on the canonical "00:00" / "14:15".
 *
 * Returns `{ deleted, missed }` where `missed` lists keys that didn't match
 * any current row (already gone, never existed, or typo).
 */
export async function deleteSlots(sheetId, tabName, keys, token) {
  const existing = await readSlots(sheetId, tabName, token, { bypassCache: true });
  const byKey = new Map();
  for (const s of existing) {
    byKey.set(`${s.date}|${s.slotType}|${s.start}`, s);
  }

  const matched = [];
  const missed = [];
  for (const k of keys) {
    const m = byKey.get(`${k.date}|${k.slotType}|${k.start}`);
    if (!m) missed.push(k);
    else if (!matched.includes(m)) matched.push(m);
  }

  if (matched.length === 0) {
    return { deleted: 0, missed };
  }

  const numericSheetId = await getNumericSheetId(sheetId, tabName, token);
  matched.sort((a, b) => b.rowIndex - a.rowIndex);
  const requests = matched.map((m) => ({
    deleteDimension: {
      range: {
        sheetId: numericSheetId,
        dimension: 'ROWS',
        startIndex: m.rowIndex - 1,
        endIndex: m.rowIndex,
      },
    },
  }));

  await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });

  bustTabCache(sheetId, tabName);
  return { deleted: matched.length, missed };
}

// ============================================================
// Employee CRUD on the `_Config` tab + per-employee tab management.
// Mirrors src/lib/sheetsApi.ts's frontend helpers so agents have parity
// with the React UI for everything related to employees.
// ============================================================

const EMPLOYEE_HEADER = ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'];
const TAB_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

function readEmployees(rows) {
  if (rows.length <= 1) return [];
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || !row[0]) continue;
    out.push({
      rowIndex: i + 1,
      tabName: row[0],
      displayName: row[1] ?? '',
      active: String(row[2] ?? '').toUpperCase() === 'TRUE',
      color: row[3] ?? '',
      sortOrder: Number.parseInt(row[4] ?? '0', 10) || 0,
    });
  }
  return out;
}

function configRowCells({ tabName, displayName, active, color, sortOrder }) {
  return [
    { userEnteredValue: { stringValue: tabName } },
    { userEnteredValue: { stringValue: displayName } },
    { userEnteredValue: { boolValue: active } },
    { userEnteredValue: { stringValue: color } },
    { userEnteredValue: { numberValue: sortOrder } },
  ];
}

/**
 * Create a new employee. Adds a per-employee tab with the canonical header
 * row and appends a `_Config` row in one `batchUpdate` (falling back to a
 * separate `:append` if `_Config` is missing from `tabMap`). Validates
 * `tabName` against the same slug rules the frontend uses (lowercase a-z0-9 +
 * hyphens, ≤ 63 chars, starts with alnum) and rejects duplicates.
 *
 * Returns the created employee record (incl. resolved sortOrder).
 */
export async function createEmployee(sheetId, input, token) {
  const tabName = String(input.tabName ?? '').trim();
  const displayName = String(input.displayName ?? '').trim();
  if (!TAB_NAME_RE.test(tabName)) {
    throw new SheetsError(
      400,
      `tabName must be lowercase a-z0-9 + hyphens, start with alnum, ≤ 63 chars (got: "${tabName}")`,
    );
  }
  if (!displayName) {
    throw new SheetsError(400, 'displayName is required');
  }

  const [existingRows, tabMap] = await Promise.all([
    getValues(sheetId, CONFIG_TAB, 'A:E', token),
    getTabMap(sheetId, token, { fresh: true }),
  ]);
  const existing = readEmployees(existingRows);
  if (existing.some((e) => e.tabName === tabName)) {
    throw new SheetsError(409, `Employee already exists: ${tabName}`);
  }
  if (tabMap.has(tabName)) {
    throw new SheetsError(
      409,
      `Sheet tab "${tabName}" already exists — pick a different tabName`,
    );
  }

  const active = input.active === undefined ? true : Boolean(input.active);
  const color = String(input.color ?? '');
  const sortOrder =
    typeof input.sortOrder === 'number' && Number.isFinite(input.sortOrder)
      ? input.sortOrder
      : existing.length > 0
        ? Math.max(...existing.map((e) => e.sortOrder)) + 1
        : 1;

  // Create the employee's tab with its header row and register in `_Config` in
  // one atomic batchUpdate whenever `_Config`'s numeric sheetId is known.
  const usedIds = new Set(tabMap.values());
  let newSheetId;
  do {
    newSheetId = 1 + Math.floor(Math.random() * 2_000_000_000);
  } while (usedIds.has(newSheetId));
  const configSheetId = tabMap.get(CONFIG_TAB);
  const requests = [
    {
      addSheet: {
        properties: {
          sheetId: newSheetId,
          title: tabName,
          gridProperties: { rowCount: 1000, columnCount: EMPLOYEE_HEADER.length },
        },
      },
    },
    {
      updateCells: {
        start: { sheetId: newSheetId, rowIndex: 0, columnIndex: 0 },
        rows: [
          { values: EMPLOYEE_HEADER.map((h) => ({ userEnteredValue: { stringValue: h } })) },
        ],
        fields: 'userEnteredValue',
      },
    },
  ];
  if (configSheetId !== undefined) {
    requests.push({
      appendCells: {
        sheetId: configSheetId,
        rows: [{ values: configRowCells({ tabName, displayName, active, color, sortOrder }) }],
        fields: 'userEnteredValue',
      },
    });
  }
  const addRes = await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });

  const tabsKey = cacheKey('tabs', sheetId);
  bustCache(tabsKey);
  const createdSheetId = addRes?.replies?.[0]?.addSheet?.properties?.sheetId;
  if (createdSheetId !== undefined) {
    const updatedMap = new Map(tabMap);
    updatedMap.set(tabName, createdSheetId);
    setCached(callerKey(token, 'tabs', sheetId), updatedMap);
  }

  // Fallback when `_Config` was absent from tabMap so registration is never skipped.
  if (configSheetId === undefined) {
    await sheetsFetch(
      `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(CONFIG_TAB, 'A:E')}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          values: [[tabName, displayName, active ? 'TRUE' : 'FALSE', color, String(sortOrder)]],
        }),
      },
    );
  }

  bustCache(cacheKey('employees', sheetId));
  return { tabName, displayName, active, color, sortOrder };
}

/**
 * Patch an employee's `_Config` row. Only the fields present in `patch` are
 * changed; everything else stays as it was. Throws 404 if the tabName isn't
 * in `_Config`.
 *
 * Note this is a soft-delete path too: `{ active: false }` hides the
 * employee from the UI dropdown without touching their tab data, which is
 * the spec-defined "remove" semantic.
 */
export async function updateEmployee(sheetId, tabName, patch, token) {
  const rows = await getValues(sheetId, CONFIG_TAB, 'A:E', token);
  const existing = readEmployees(rows);
  const found = existing.find((e) => e.tabName === tabName);
  if (!found) {
    throw new SheetsError(404, `Employee not found in _Config: ${tabName}`);
  }
  const next = {
    tabName: found.tabName,
    displayName:
      patch.displayName !== undefined ? String(patch.displayName) : found.displayName,
    active: patch.active !== undefined ? Boolean(patch.active) : found.active,
    color: patch.color !== undefined ? String(patch.color) : found.color,
    sortOrder:
      patch.sortOrder !== undefined && Number.isFinite(Number(patch.sortOrder))
        ? Number(patch.sortOrder)
        : found.sortOrder,
  };
  await sheetsFetch(
    `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(CONFIG_TAB, `A${found.rowIndex}:E${found.rowIndex}`)}?valueInputOption=USER_ENTERED`,
    token,
    {
      method: 'PUT',
      body: JSON.stringify({
        values: [
          [
            next.tabName,
            next.displayName,
            next.active ? 'TRUE' : 'FALSE',
            next.color,
            String(next.sortOrder),
          ],
        ],
      }),
    },
  );
  bustCache(cacheKey('employees', sheetId));
  return next;
}

/**
 * Rewrite the sortOrder column for the supplied tabNames, in the order given
 * (1-indexed). tabNames not in the array are left untouched. Returns the
 * applied (tabName → sortOrder) map.
 */
export async function reorderEmployees(sheetId, orderedTabNames, token) {
  const rows = await getValues(sheetId, CONFIG_TAB, 'A:E', token);
  const existing = readEmployees(rows);
  const desired = new Map();
  orderedTabNames.forEach((n, i) => desired.set(String(n), i + 1));
  const data = [];
  const applied = {};
  for (const e of existing) {
    const want = desired.get(e.tabName);
    if (want === undefined || want === e.sortOrder) continue;
    data.push({
      range: `${CONFIG_TAB}!E${e.rowIndex}:E${e.rowIndex}`,
      values: [[String(want)]],
    });
    applied[e.tabName] = want;
  }
  if (data.length === 0) return { applied: {}, untouched: existing.map((e) => e.tabName) };
  await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}/values:batchUpdate`, token, {
    method: 'POST',
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
  });
  bustCache(cacheKey('employees', sheetId));
  return { applied };
}

/**
 * Rename employee (change tabName slug and/or displayName).
 * Mirrors the frontend sheetsApi.ts renameEmployee.
 * Supports "repair" when tab was manually renamed outside the app.
 */
export async function renameEmployee(sheetId, oldTabName, newTabName, newDisplayName, token, patch = {}) {
  const trimmedNewTab = String(newTabName ?? '').trim();

  if (!TAB_NAME_RE.test(trimmedNewTab)) {
    throw new SheetsError(
      400,
      `tabName must be lowercase a-z0-9 + hyphens, start with alnum, ≤ 63 chars (got: "${trimmedNewTab}")`,
    );
  }
  if (newDisplayName !== undefined && !String(newDisplayName).trim()) {
    throw new SheetsError(400, 'displayName is required');
  }

  const isTabRename = trimmedNewTab !== oldTabName;
  const [configRows, tabMap] = isTabRename
    ? await Promise.all([
        getValues(sheetId, CONFIG_TAB, 'A:E', token),
        getTabMap(sheetId, token, { fresh: true }),
      ])
    : [await getValues(sheetId, CONFIG_TAB, 'A:E', token), null];

  const existing = readEmployees(configRows);
  const found = existing.find((e) => e.tabName === oldTabName);
  if (!found) {
    throw new SheetsError(404, `Employee not found in _Config: ${oldTabName}`);
  }

  const trimmedDisplay =
    newDisplayName !== undefined
      ? String(newDisplayName).trim()
      : String(found.displayName ?? '').trim();
  if (!trimmedDisplay) {
    throw new SheetsError(400, 'displayName is required');
  }

  const otherTabs = existing.filter((e) => e.tabName !== oldTabName).map((e) => e.tabName);
  if (otherTabs.includes(trimmedNewTab)) {
    throw new SheetsError(409, `Employee already exists: ${trimmedNewTab}`);
  }

  const active = patch.active !== undefined ? Boolean(patch.active) : found.active;
  const color = patch.color !== undefined ? String(patch.color) : found.color;
  const sortOrder =
    patch.sortOrder !== undefined && Number.isFinite(Number(patch.sortOrder))
      ? Number(patch.sortOrder)
      : found.sortOrder;

  let configUpdated = false;
  if (isTabRename) {
    const hasOld = tabMap.has(oldTabName);
    const hasNew = tabMap.has(trimmedNewTab);

    if (hasNew && hasOld) {
      throw new SheetsError(
        409,
        `Both "${oldTabName}" and "${trimmedNewTab}" tabs exist. Resolve manually.`,
      );
    }
    if (!hasOld && !hasNew) {
      throw new SheetsError(404, `Neither tab exists`);
    }
    if (hasNew && !hasOld) {
      // repair mode: tab title already updated outside, just fix _Config
    } else if (hasOld && !hasNew) {
      const numericSheetId = tabMap.get(oldTabName);
      const configSheetId = tabMap.get(CONFIG_TAB);
      const requests = [
        {
          updateSheetProperties: {
            properties: { sheetId: numericSheetId, title: trimmedNewTab },
            fields: 'title',
          },
        },
      ];
      if (configSheetId !== undefined) {
        requests.push({
          updateCells: {
            start: { sheetId: configSheetId, rowIndex: found.rowIndex - 1, columnIndex: 0 },
            rows: [
              {
                values: configRowCells({
                  tabName: trimmedNewTab,
                  displayName: trimmedDisplay,
                  active,
                  color,
                  sortOrder,
                }),
              },
            ],
            fields: 'userEnteredValue',
          },
        });
      }
      await sheetsFetch(`${SHEETS_API_BASE}/${sheetId}:batchUpdate`, token, {
        method: 'POST',
        body: JSON.stringify({ requests }),
      });
      const tabsKey = cacheKey('tabs', sheetId);
      bustCache(tabsKey);
      const updatedMap = new Map(tabMap);
      updatedMap.delete(oldTabName);
      updatedMap.set(trimmedNewTab, numericSheetId);
      setCached(callerKey(token, 'tabs', sheetId), updatedMap);
      if (configSheetId !== undefined) {
        configUpdated = true;
      }
    }
  }

  // Repair mode, non-rename edits, or fallback when `_Config` is absent from tabMap.
  if (!configUpdated) {
    await sheetsFetch(
      `${SHEETS_API_BASE}/${sheetId}/values/${encodeRange(CONFIG_TAB, `A${found.rowIndex}:E${found.rowIndex}`)}?valueInputOption=USER_ENTERED`,
      token,
      {
        method: 'PUT',
        body: JSON.stringify({
          values: [[
            trimmedNewTab,
            trimmedDisplay,
            active ? 'TRUE' : 'FALSE',
            color,
            String(sortOrder),
          ]],
        }),
      },
    );
  }

  bustCache(cacheKey('employees', sheetId));
  bustTabCache(sheetId, oldTabName);
  if (isTabRename) {
    bustTabCache(sheetId, trimmedNewTab);
  }
  return {
    tabName: trimmedNewTab,
    displayName: trimmedDisplay,
    active,
    color,
    sortOrder,
  };
}
