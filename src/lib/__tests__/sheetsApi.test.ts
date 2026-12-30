import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendRows,
  createEmployeeTab,
  deleteRow,
  invalidateSheetIdCache,
  parseUpdatedRangeStartRow,
  readEmployeeSlots,
  renameEmployee,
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
    // renameEmployee calls listSheetProperties (1) + post-invalidation deleteRow (1)
    const batchCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes(':batchUpdate'),
    );
    const lastBatchBody = JSON.parse(String(batchCalls[batchCalls.length - 1]?.[1]?.body));
    expect(lastBatchBody.requests[0].deleteDimension.range.sheetId).toBe(11);
  });

  it('renameEmployee calls listSheetProperties once, renames tab with resolved sheetId, invalidates cache, and throws on missing/conflicting tabs', async () => {
    const sheetId = 'sheet-rename-1';
    let sheetsList = [{ properties: { sheetId: 77, title: 'alice', index: 1 } }];

    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({ sheets: sheetsList });
      }
      if (url.includes('_Config') && !url.includes('A2:E2')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      return jsonResponse({});
    });

    const updated = await renameEmployee(sheetId, 'alice', 'alice-renamed', 'Alice Renamed', 'tok');
    expect(updated.tabName).toBe('alice-renamed');
    expect(updated.displayName).toBe('Alice Renamed');

    const metaCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    expect(metaCalls).toHaveLength(1);

    const batchCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes(':batchUpdate'),
    );
    expect(batchCalls).toHaveLength(1);
    const batchBody = JSON.parse(String(batchCalls[0]?.[1]?.body));
    expect(batchBody.requests[0].updateSheetProperties).toEqual({
      properties: { sheetId: 77, title: 'alice-renamed' },
      fields: 'title',
    });

    // Missing both old and new tabs -> 404
    sheetsList = [{ properties: { sheetId: 99, title: 'other', index: 1 } }];
    await expect(
      renameEmployee(sheetId, 'alice', 'alice-missing', 'Alice', 'tok'),
    ).rejects.toMatchObject({ name: 'SheetsApiError', status: 404 });

    // Conflicting: both old and new tabs exist -> 409
    sheetsList = [
      { properties: { sheetId: 77, title: 'alice', index: 1 } },
      { properties: { sheetId: 88, title: 'alice-conflict', index: 2 } },
    ];
    await expect(
      renameEmployee(sheetId, 'alice', 'alice-conflict', 'Alice', 'tok'),
    ).rejects.toMatchObject({ name: 'SheetsApiError', status: 409 });
  });

  it('createEmployeeTab writes the header row strictly before appending to _Config and busts sheet cache', async () => {
    const sheetId = 'sheet-create-order-1';
    let resolveHeader!: (res: Response) => void;
    let headerStarted = false;
    let headerResolved = false;
    let configStarted = false;
    let configStartedAfterHeaderResolved = false;

    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url.includes(':batchUpdate')) {
        return Promise.resolve(jsonResponse({}));
      }
      if (url.includes('/values/') && url.includes('A1%3AG1')) {
        headerStarted = true;
        return new Promise<Response>((res) => {
          resolveHeader = (response) => {
            headerResolved = true;
            res(response);
          };
        });
      }
      if (url.includes('_Config') && url.includes(':append')) {
        configStarted = true;
        configStartedAfterHeaderResolved = headerResolved;
        return Promise.resolve(jsonResponse({ updates: { updatedRange: '_Config!A3:E3' } }));
      }
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return Promise.resolve(
          jsonResponse({ sheets: [{ properties: { sheetId: 5, title: 'alice', index: 1 } }] }),
        );
      }
      return Promise.resolve(jsonResponse({}));
    });

    // Warm sheetIdCache so we can verify bustCacheForSheet invalidates it
    await deleteRow(sheetId, 'alice', 2, 'tok');
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).includes('fields=sheets')).length,
    ).toBe(1);

    const createPromise = createEmployeeTab(sheetId, 'charlie', 'Charlie', 'tok', 2);

    // Wait for addSheet to settle and the header write to start
    for (let i = 0; i < 10 && !headerStarted; i++) {
      await Promise.resolve();
    }

    expect(headerStarted).toBe(true);
    // _Config append must NOT start while the header row write is still in-flight
    expect(configStarted).toBe(false);

    resolveHeader(jsonResponse({}));
    await createPromise;

    expect(configStarted).toBe(true);
    expect(configStartedAfterHeaderResolved).toBe(true);

    // bustCacheForSheet should have invalidated sheetIdCache
    await deleteRow(sheetId, 'alice', 2, 'tok');
    expect(
      fetchMock.mock.calls.filter((c) => String(c[0]).includes('fields=sheets')).length,
    ).toBe(2);
  });

  it('createEmployeeTab does not register the employee in _Config if writing the header row fails', async () => {
    const sheetId = 'sheet-create-header-fail-1';

    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(':batchUpdate')) {
        return jsonResponse({});
      }
      if (url.includes('/values/') && url.includes('A1%3AG1')) {
        return jsonResponse({ error: { message: 'Header write failed' } }, 400);
      }
      if (url.includes('_Config') && url.includes(':append')) {
        return jsonResponse({ updates: { updatedRange: '_Config!A3:E3' } });
      }
      return jsonResponse({});
    });

    await expect(
      createEmployeeTab(sheetId, 'charlie', 'Charlie', 'tok', 2),
    ).rejects.toMatchObject({ name: 'SheetsApiError', status: 400 });

    const configAppendCalls = fetchMock.mock.calls.filter((c) => {
      const url = String(c[0]);
      return url.includes('_Config') && url.includes(':append');
    });
    expect(configAppendCalls).toHaveLength(0);
  });
});
