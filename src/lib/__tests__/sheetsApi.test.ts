import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendRows,
  clearReadCache,
  createEmployeeTab,
  deleteRow,
  getEmployees,
  invalidateSheetIdCache,
  loadSheetBootstrap,
  parseUpdatedRangeStartRow,
  readEmployeeSlots,
  renameEmployee,
  SheetsApiError,
  type RetryInfo,
} from '../sheetsApi';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('parseUpdatedRangeStartRow', () => {
  it('parses unquoted and quoted tab names with A1 ranges', () => {
    expect(parseUpdatedRangeStartRow('Sheet1!A15:G15')).toBe(15);
    expect(parseUpdatedRangeStartRow('alice!A2:G2')).toBe(2);
    expect(parseUpdatedRangeStartRow("'john-doe'!A15:G15")).toBe(15);
    expect(parseUpdatedRangeStartRow("'O''Brien'!AA42:AG42")).toBe(42);
    expect(parseUpdatedRangeStartRow("'My!Tab'!A7")).toBe(7);
    expect(parseUpdatedRangeStartRow("'tab'!$A$12:$G$12")).toBe(12);
    expect(parseUpdatedRangeStartRow('A5:G5')).toBe(5);
  });

  it('returns null for absent or unparseable ranges', () => {
    expect(parseUpdatedRangeStartRow(undefined)).toBeNull();
    expect(parseUpdatedRangeStartRow('')).toBeNull();
    expect(parseUpdatedRangeStartRow('Sheet1!A:G')).toBeNull();
    expect(parseUpdatedRangeStartRow('Sheet1!A0:G0')).toBeNull();
    expect(parseUpdatedRangeStartRow('not-a-range')).toBeNull();
  });
});

describe('sheetsApi appendRows & deleteRow caching', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    invalidateSheetIdCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('appendRows returns the 1-based starting row index from updates.updatedRange and busts tab cache', async () => {
    const sheetId = 'sheet-append-1';
    const tab = 'alice-smith';

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          values: [
            ['Date', 'Day', 'SlotType', 'Start', 'End', 'Hours', 'Notes'],
            ['2026-12-21', 'Mon', 'work', '07:00', '15:00', '8', ''],
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          updates: { updatedRange: "'alice-smith'!A3:G3" },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          values: [
            ['Date', 'Day', 'SlotType', 'Start', 'End', 'Hours', 'Notes'],
            ['2026-12-21', 'Mon', 'work', '07:00', '15:00', '8', ''],
            ['2026-12-22', 'Tue', 'work', '08:00', '16:00', '8', ''],
          ],
        }),
      );

    // Warm read cache
    const initial = await readEmployeeSlots(sheetId, tab, 'tok');
    expect(initial).toHaveLength(1);

    const rowIndex = await appendRows(
      sheetId,
      tab,
      [['2026-12-22', 'Tue', 'work', "'08:00", "'16:00", 8, '']],
      'tok',
    );
    expect(rowIndex).toBe(3);

    // Cache should have been busted so readEmployeeSlots hits fetch again
    const after = await readEmployeeSlots(sheetId, tab, 'tok');
    expect(after).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('appendRows returns null when updates.updatedRange is absent', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));
    const rowIndex = await appendRows('sheet-append-2', 'alice', [['2026-12-21']], 'tok');
    expect(rowIndex).toBeNull();
  });

  it('deleteRow reuses cached numeric sheetId across sequential deletes and busts tab read cache', async () => {
    const sheetId = 'sheet-del-1';
    const tab = 'bob-jones';

    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({
          sheets: [{ properties: { sheetId: 42, title: tab, index: 1 } }],
        });
      }
      if (url.includes(':batchUpdate')) {
        return jsonResponse({});
      }
      if (url.includes('/values/')) {
        return jsonResponse({
          values: [
            ['Date', 'Day', 'SlotType', 'Start', 'End', 'Hours', 'Notes'],
            ['2026-12-21', 'Mon', 'work', '07:00', '15:00', '8', ''],
          ],
        });
      }
      return jsonResponse({});
    });

    // Warm read cache
    await readEmployeeSlots(sheetId, tab, 'tok');
    // Second read hits cache (no extra fetch)
    await readEmployeeSlots(sheetId, tab, 'tok');
    const readsBeforeDelete = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/values/'),
    ).length;
    expect(readsBeforeDelete).toBe(1);

    // Two sequential deletes
    await deleteRow(sheetId, tab, 2, 'tok');
    await deleteRow(sheetId, tab, 3, 'tok');

    // listSheetProperties called only once for the spreadsheet
    const metaCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    expect(metaCalls).toHaveLength(1);

    // Two batchUpdate deleteDimension calls with numeric sheetId 42
    const batchCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes(':batchUpdate'),
    );
    expect(batchCalls).toHaveLength(2);
    const body1 = JSON.parse(String(batchCalls[0]?.[1]?.body));
    expect(body1.requests[0].deleteDimension.range).toEqual({
      sheetId: 42,
      dimension: 'ROWS',
      startIndex: 1,
      endIndex: 2,
    });

    // Read cache was busted by deleteRow so next read hits network
    await readEmployeeSlots(sheetId, tab, 'tok');
    const readsAfterDelete = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/values/'),
    ).length;
    expect(readsAfterDelete).toBe(2);
  });

  it('invalidates numeric sheetId cache when a tab is added or renamed', async () => {
    const sheetId = 'sheet-inv-1';
    let currentTabName = 'alice';
    let currentNumericId = 10;

    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({
          sheets: [{ properties: { sheetId: currentNumericId, title: currentTabName, index: 1 } }],
        });
      }
      if (url.includes('_Config') && !url.includes(':append')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            [currentTabName, 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      return jsonResponse({});
    });

    // Populate cache via deleteRow
    await deleteRow(sheetId, 'alice', 2, 'tok');
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).includes('fields=sheets')).length,
    ).toBe(1);

    // Creating an employee tab invalidates sheetIdCache
    await createEmployeeTab(sheetId, 'charlie', 'Charlie', 'tok', 2);
    await deleteRow(sheetId, 'alice', 2, 'tok');
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).includes('fields=sheets')).length,
    ).toBe(2);

    // Renaming a tab invalidates sheetIdCache
    await renameEmployee(sheetId, 'alice', 'alice-new', 'Alice New', 'tok');
    currentTabName = 'alice-new';
    currentNumericId = 11;
    await deleteRow(sheetId, 'alice-new', 2, 'tok');
    // renameEmployee calls listSheetProperties (1) + renameSheetTab calls listSheetProperties (1) + post-invalidation deleteRow (1)
    const batchCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes(':batchUpdate'),
    );
    const lastBatchBody = JSON.parse(String(batchCalls[batchCalls.length - 1]?.[1]?.body));
    expect(lastBatchBody.requests[0].deleteDimension.range.sheetId).toBe(11);
  });
});

describe('loadSheetBootstrap', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    clearReadCache();
    invalidateSheetIdCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('makes 1 values:batchGet request for _Settings!A:B and _Config!A:E and populates employees cache', async () => {
    const sheetId = 'sheet-boot-1';
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        valueRanges: [
          {
            range: '_Settings!A1:B10',
            values: [
              ['key', 'value'],
              ['timezone', 'America/Los_Angeles'],
              ['displayMode', '12h'],
            ],
          },
          {
            range: '_Config!A1:E10',
            values: [
              ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
              ['bob', 'Bob', 'FALSE', '#10b981', '2'],
              ['alice', 'Alice', 'TRUE', '#3b82f6', '1'],
            ],
          },
        ],
      }),
    );

    const result = await loadSheetBootstrap(sheetId, 'tok');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestUrl).toContain(`/spreadsheets/${sheetId}/values:batchGet?`);
    expect(requestUrl).toContain(`ranges=${encodeURIComponent('_Settings!A:B')}`);
    expect(requestUrl).toContain(`ranges=${encodeURIComponent('_Config!A:E')}`);

    expect(result.settings).toEqual({
      timezone: 'America/Los_Angeles',
      displayMode: '12h',
    });
    expect(result.employees).toEqual([
      { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
      { tabName: 'bob', displayName: 'Bob', active: false, color: '#10b981', sortOrder: 2 },
    ]);

    // Subsequent getEmployees call should hit readCache without issuing another fetch
    const cached = await getEmployees(sheetId, 'tok');
    expect(cached).toEqual(result.employees);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('appends missing default setting keys when _Settings omits them', async () => {
    const sheetId = 'sheet-boot-defaults';
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          valueRanges: [
            {
              range: '_Settings!A1:B10',
              values: [
                ['key', 'value'],
                ['timezone', 'Europe/London'],
              ],
            },
            {
              range: '_Config!A1:E10',
              values: [['tabName', 'displayName', 'active', 'color', 'sortOrder']],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ updates: { updatedRange: '_Settings!A3:B3' } }));

    const result = await loadSheetBootstrap(sheetId, 'tok');

    expect(result.settings).toEqual({
      timezone: 'Europe/London',
      displayMode: '24h',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const appendUrl = String(fetchMock.mock.calls[1]?.[0]);
    expect(appendUrl).toContain(`${encodeURIComponent('_Settings!A:B')}:append`);
    const appendBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(appendBody.values).toEqual([['displayMode', '24h']]);
  });

  it('handles HTTP 400 on a missing _Settings tab via tab-creation fallback and returns defaults + employees', async () => {
    const sheetId = 'sheet-boot-legacy';
    let settingsCreated = false;

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('/values:batchGet')) {
        return jsonResponse({ error: { message: 'Unable to parse range: _Settings!A:B' } }, 400);
      }
      if (url.includes(encodeURIComponent('_Settings!A:B')) && method === 'GET') {
        if (!settingsCreated) {
          return jsonResponse({ error: { message: 'Unable to parse range: _Settings!A:B' } }, 400);
        }
        return jsonResponse({ values: [['key', 'value']] });
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        settingsCreated = true;
        return jsonResponse({});
      }
      if (url.includes(encodeURIComponent('_Settings!A1:B1')) && method === 'PUT') {
        return jsonResponse({});
      }
      if (url.includes(encodeURIComponent('_Settings!A:B')) && url.includes(':append')) {
        return jsonResponse({ updates: { updatedRange: '_Settings!A2:B3' } });
      }
      if (url.includes(encodeURIComponent('_Config!A:E')) && method === 'GET') {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '#3b82f6', '1'],
          ],
        });
      }
      return jsonResponse({});
    });

    const result = await loadSheetBootstrap(sheetId, 'tok');

    expect(settingsCreated).toBe(true);
    expect(result.settings).toEqual({
      timezone: 'America/Toronto',
      displayMode: '24h',
    });
    expect(result.employees).toEqual([
      { tabName: 'alice', displayName: 'Alice', active: true, color: '#3b82f6', sortOrder: 1 },
    ]);
  });

  it('propagates HTTP 400 when _Config is missing after fallback', async () => {
    const sheetId = 'sheet-boot-missing-config';
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/values:batchGet')) {
        return jsonResponse({ error: { message: 'Unable to parse range: _Config!A:E' } }, 400);
      }
      if (url.includes(encodeURIComponent('_Settings!A:B')) && method === 'GET') {
        return jsonResponse({
          values: [
            ['key', 'value'],
            ['timezone', 'America/Toronto'],
            ['displayMode', '24h'],
          ],
        });
      }
      if (url.includes(encodeURIComponent('_Config!A:E')) && method === 'GET') {
        return jsonResponse({ error: { message: 'Unable to parse range: _Config!A:E' } }, 400);
      }
      return jsonResponse({});
    });

    await expect(loadSheetBootstrap(sheetId, 'tok')).rejects.toMatchObject({
      name: 'SheetsApiError',
      status: 400,
    });
  });

  it('propagates non-400 errors (e.g. 403) immediately without fallback', async () => {
    const sheetId = 'sheet-boot-403';
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'Forbidden' } }, 403));

    await expect(loadSheetBootstrap(sheetId, 'tok')).rejects.toBeInstanceOf(SheetsApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('forwards AbortSignal and onRetry on batchGetValues and aborts immediately when cancelled', async () => {
    const controller = new AbortController();
    const retries: RetryInfo[] = [];

    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '10' },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ valueRanges: [] }));

    const promise = loadSheetBootstrap('sheet-boot-abort', 'tok', {
      signal: controller.signal,
      onRetry: (info) => {
        retries.push(info);
        controller.abort();
      },
    });

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      attempt: 2,
      reason: 'rate-limit',
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('forwards AbortSignal and onRetry through the HTTP 400 fallback reads', async () => {
    const controller = new AbortController();
    const retries: RetryInfo[] = [];

    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/values:batchGet')) {
        return jsonResponse({ error: { message: 'Unable to parse range: _Settings!A:B' } }, 400);
      }
      if (url.includes(encodeURIComponent('_Settings!A:B')) && method === 'GET') {
        return jsonResponse({
          values: [
            ['key', 'value'],
            ['timezone', 'America/Toronto'],
            ['displayMode', '24h'],
          ],
        });
      }
      if (url.includes(encodeURIComponent('_Config!A:E')) && method === 'GET') {
        return new Response(JSON.stringify({ error: { message: 'Service unavailable' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '10' },
        });
      }
      return jsonResponse({});
    });

    const promise = loadSheetBootstrap('sheet-boot-400-abort', 'tok', {
      signal: controller.signal,
      onRetry: (info) => {
        retries.push(info);
        controller.abort();
      },
    });

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(retries).toHaveLength(1);
    expect(retries[0]).toMatchObject({
      attempt: 2,
      reason: 'server-error',
      status: 503,
    });
  });
});
