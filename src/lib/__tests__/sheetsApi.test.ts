import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendRows,
  createEmployeeTab,
  deleteRow,
  initOrRebuildDashboardTab,
  invalidateSheetIdCache,
  parseUpdatedRangeStartRow,
  readEmployeeSlots,
  renameEmployee,
} from '../sheetsApi';
import type { Employee } from '@/types';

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

describe('initOrRebuildDashboardTab', () => {
  const fetchMock = vi.fn<typeof fetch>();

  const activeEmployees: Employee[] = [
    { tabName: 'bob-jones', displayName: 'Bob', active: true, color: '#222', sortOrder: 2 },
    { tabName: 'alice-smith', displayName: 'Alice', active: true, color: '#111', sortOrder: 1 },
    { tabName: 'inactive-emp', displayName: 'Inactive', active: false, color: '#333', sortOrder: 0 },
  ];

  const expectedDashboardRows = [
    { values: [{ userEnteredValue: { stringValue: 'Employee Timesheet — Dashboard' } }] },
    {},
    {
      values: [
        {
          userEnteredValue: {
            stringValue: '↓ The pivot table below starts at row 8. To reconfigure it:',
          },
        },
      ],
    },
    {
      values: [
        {
          userEnteredValue: {
            stringValue: '   1. Hover the cursor over the pivot table.',
          },
        },
      ],
    },
    {
      values: [
        {
          userEnteredValue: {
            stringValue: '   2. Click the "Edit" button that appears (top-right of the pivot).',
          },
        },
      ],
    },
    {
      values: [
        {
          userEnteredValue: {
            stringValue:
              '   3. Use the editor panel to filter by employee, change the Date grouping (Day / Week / Month / Year / Day-of-Week), or add SlotType as a filter.',
          },
        },
      ],
    },
  ];

  const expectedAllSlotsHeaders = [
    'Employee',
    'Date',
    'Day',
    'SlotType',
    'Start',
    'End',
    'Hours',
    'Notes',
  ];

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    invalidateSheetIdCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rebuilds existing Dashboard and _AllSlots tabs in one GET and one atomic POST :batchUpdate while keeping sheetIdCache warm', async () => {
    const sheetId = 'sheet-dash-existing';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 0, title: 'Dashboard', index: 0 } },
            { properties: { sheetId: 101, title: '_AllSlots', index: 1 } },
            { properties: { sheetId: 202, title: 'alice-smith', index: 2 } },
          ],
        });
      }
      return jsonResponse({});
    });

    await initOrRebuildDashboardTab(sheetId, activeEmployees, 'tok');

    // Exactly 1 metadata GET and 1 POST :batchUpdate, and zero /values:batchUpdate calls
    const metaCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    const valuesBatchCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/values:batchUpdate'),
    );
    const batchCalls = fetchMock.mock.calls.filter(
      (c) => String(c[0]).includes(':batchUpdate') && !String(c[0]).includes('/values:batchUpdate'),
    );
    expect(metaCalls).toHaveLength(1);
    expect(valuesBatchCalls).toHaveLength(0);
    expect(batchCalls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const body = JSON.parse(String(batchCalls[0]?.[1]?.body));
    const reqs = body.requests as Array<Record<string, unknown>>;
    expect(reqs).toHaveLength(8);

    // 1-4: reset & clear Dashboard (sheetId 0) and _AllSlots (sheetId 101)
    expect(reqs[0]).toEqual({
      updateSheetProperties: {
        properties: { sheetId: 0, index: 0, hidden: false },
        fields: 'index,hidden',
      },
    });
    expect(reqs[1]).toEqual({
      updateCells: {
        range: { sheetId: 0 },
        fields: 'userEnteredValue,userEnteredFormat,pivotTable',
      },
    });
    expect(reqs[2]).toEqual({
      updateSheetProperties: {
        properties: { sheetId: 101, hidden: true },
        fields: 'hidden',
      },
    });
    expect(reqs[3]).toEqual({
      updateCells: {
        range: { sheetId: 101 },
        fields: 'userEnteredValue,userEnteredFormat',
      },
    });

    // 5: Dashboard!A1:A6 instructions
    expect(reqs[4]).toEqual({
      updateCells: {
        start: { sheetId: 0, rowIndex: 0, columnIndex: 0 },
        rows: expectedDashboardRows,
        fields: 'userEnteredValue',
      },
    });

    // 6: _AllSlots!A1:H1 headers
    expect(reqs[5]).toEqual({
      updateCells: {
        start: { sheetId: 101, rowIndex: 0, columnIndex: 0 },
        rows: [
          {
            values: expectedAllSlotsHeaders.map((h) => ({
              userEnteredValue: { stringValue: h },
            })),
          },
        ],
        fields: 'userEnteredValue',
      },
    });

    // 7: _AllSlots!A2 stacking formula (sorted by sortOrder: alice-smith then bob-jones, excluding inactive)
    const expectedFormula =
      `=IFERROR(QUERY({` +
      `IFERROR(ARRAYFORMULA({IF('alice-smith'!A2:A<>"", "alice-smith", ""), 'alice-smith'!A2:G}), {"","","","","","","",""});` +
      `IFERROR(ARRAYFORMULA({IF('bob-jones'!A2:A<>"", "bob-jones", ""), 'bob-jones'!A2:G}), {"","","","","","","",""})` +
      `}, "SELECT * WHERE Col1 <> '' AND Col1 IS NOT NULL", 0), {"","","","","","","",""})`;
    expect(reqs[6]).toEqual({
      updateCells: {
        start: { sheetId: 101, rowIndex: 1, columnIndex: 0 },
        rows: [{ values: [{ userEnteredValue: { formulaValue: expectedFormula } }] }],
        fields: 'userEnteredValue',
      },
    });

    // 8: pivotTable at Dashboard!A8 sourcing from _AllSlots (sheetId 101)
    expect(reqs[7]).toMatchObject({
      updateCells: {
        start: { sheetId: 0, rowIndex: 7, columnIndex: 0 },
        fields: 'pivotTable',
        rows: [
          {
            values: [
              {
                pivotTable: {
                  source: {
                    sheetId: 101,
                    startRowIndex: 0,
                    startColumnIndex: 0,
                    endColumnIndex: 8,
                  },
                },
              },
            ],
          },
        ],
      },
    });

    // sheetIdCache stays warm when no tabs were added: deleting a row on alice-smith needs no extra metadata GET
    await deleteRow(sheetId, 'alice-smith', 2, 'tok');
    const metaCallsAfter = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    expect(metaCallsAfter).toHaveLength(1);
  });

  it('creates missing Dashboard and _AllSlots tabs with unused distinct sheetIds in one atomic POST :batchUpdate and updates sheetIdCache', async () => {
    const sheetId = 'sheet-dash-create';
    const existingIds = new Set([0, 10, 20]);
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 0, title: '_Config', index: 0 } },
            { properties: { sheetId: 10, title: 'alice-smith', index: 1 } },
            { properties: { sheetId: 20, title: 'bob-jones', index: 2 } },
          ],
        });
      }
      return jsonResponse({});
    });

    await initOrRebuildDashboardTab(sheetId, activeEmployees, 'tok');

    const metaCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    const valuesBatchCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('/values:batchUpdate'),
    );
    const batchCalls = fetchMock.mock.calls.filter(
      (c) => String(c[0]).includes(':batchUpdate') && !String(c[0]).includes('/values:batchUpdate'),
    );
    expect(metaCalls).toHaveLength(1);
    expect(valuesBatchCalls).toHaveLength(0);
    expect(batchCalls).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const body = JSON.parse(String(batchCalls[0]?.[1]?.body));
    const reqs = body.requests as Array<Record<string, unknown>>;
    expect(reqs).toHaveLength(6);

    const req0 = reqs[0] as { addSheet: { properties: Record<string, unknown> } };
    const req1 = reqs[1] as { addSheet: { properties: Record<string, unknown> } };
    const dashboardId = req0.addSheet.properties.sheetId as number;
    const allSlotsId = req1.addSheet.properties.sheetId as number;

    expect(Number.isInteger(dashboardId)).toBe(true);
    expect(dashboardId).toBeGreaterThan(0);
    expect(Number.isInteger(allSlotsId)).toBe(true);
    expect(allSlotsId).toBeGreaterThan(0);
    expect(dashboardId).not.toBe(allSlotsId);
    expect(existingIds.has(dashboardId)).toBe(false);
    expect(existingIds.has(allSlotsId)).toBe(false);

    expect(req0.addSheet.properties).toEqual({
      sheetId: dashboardId,
      title: 'Dashboard',
      index: 0,
      gridProperties: { rowCount: 200, columnCount: 20, frozenRowCount: 6 },
    });
    expect(req1.addSheet.properties).toEqual({
      sheetId: allSlotsId,
      title: '_AllSlots',
      hidden: true,
      gridProperties: { rowCount: 5000, columnCount: 10 },
    });

    // Subsequent updateCells and pivotTable target the chosen sheet IDs
    expect(reqs[2]).toMatchObject({
      updateCells: { start: { sheetId: dashboardId, rowIndex: 0, columnIndex: 0 } },
    });
    expect(reqs[3]).toMatchObject({
      updateCells: { start: { sheetId: allSlotsId, rowIndex: 0, columnIndex: 0 } },
    });
    const req4 = reqs[4] as {
      updateCells: {
        start: Record<string, number>;
        rows: Array<{ values: Array<{ userEnteredValue: { formulaValue: string } }> }>;
      };
    };
    expect(req4.updateCells.start).toEqual({ sheetId: allSlotsId, rowIndex: 1, columnIndex: 0 });
    expect(req4.updateCells.rows[0]?.values[0]?.userEnteredValue.formulaValue).toContain(
      "'alice-smith'!A2:G",
    );
    expect(reqs[5]).toMatchObject({
      updateCells: {
        start: { sheetId: dashboardId, rowIndex: 7, columnIndex: 0 },
        rows: [{ values: [{ pivotTable: { source: { sheetId: allSlotsId } } }] }],
      },
    });

    // Newly added Dashboard tab is cached so deleteRow uses the assigned sheetId without another GET
    await deleteRow(sheetId, 'Dashboard', 2, 'tok');
    const allBatchCalls = fetchMock.mock.calls.filter(
      (c) => String(c[0]).includes(':batchUpdate') && !String(c[0]).includes('/values:batchUpdate'),
    );
    const deleteBody = JSON.parse(String(allBatchCalls[1]?.[1]?.body));
    expect(deleteBody.requests[0].deleteDimension.range.sheetId).toBe(dashboardId);
    const metaCallsAfter = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    expect(metaCallsAfter).toHaveLength(1);
  });

  it('omits the _AllSlots!A2 formula updateCells request when there are zero active employees', async () => {
    const sheetId = 'sheet-dash-empty';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 5, title: 'Dashboard', index: 0 } },
            { properties: { sheetId: 6, title: '_AllSlots', index: 1 } },
          ],
        });
      }
      return jsonResponse({});
    });

    await initOrRebuildDashboardTab(
      sheetId,
      [{ tabName: 'alice', displayName: 'Alice', active: false, color: '', sortOrder: 1 }],
      'tok',
    );

    const batchCalls = fetchMock.mock.calls.filter(
      (c) => String(c[0]).includes(':batchUpdate') && !String(c[0]).includes('/values:batchUpdate'),
    );
    expect(batchCalls).toHaveLength(1);
    const body = JSON.parse(String(batchCalls[0]?.[1]?.body));
    const reqs = body.requests as Array<Record<string, unknown>>;
    // 4 reset/clear + Dashboard!A1:A6 + _AllSlots!A1:H1 + pivotTable (no _AllSlots!A2 formula)
    expect(reqs).toHaveLength(7);
    expect(reqs[4]).toMatchObject({
      updateCells: { start: { sheetId: 5, rowIndex: 0, columnIndex: 0 } },
    });
    expect(reqs[5]).toMatchObject({
      updateCells: { start: { sheetId: 6, rowIndex: 0, columnIndex: 0 } },
    });
    expect(reqs[6]).toMatchObject({
      updateCells: { fields: 'pivotTable' },
    });
  });

  it('propagates batchUpdate errors without mutating sheetIdCache with uncreated tabs', async () => {
    const sheetId = 'sheet-dash-fail';
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({
          sheets: [{ properties: { sheetId: 10, title: 'alice-smith', index: 0 } }],
        });
      }
      return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 400 });
    });

    await expect(initOrRebuildDashboardTab(sheetId, activeEmployees, 'tok')).rejects.toThrow();

    // Dashboard was NOT cached since batchUpdate failed: deleteRow('Dashboard') triggers a fresh metadata GET and throws 404
    await expect(deleteRow(sheetId, 'Dashboard', 2, 'tok')).rejects.toThrow('Tab not found: Dashboard');
    const metaCalls = fetchMock.mock.calls.filter((c) =>
      String(c[0]).includes('fields=sheets(properties(sheetId,title,index))'),
    );
    expect(metaCalls).toHaveLength(2);
  });
});
