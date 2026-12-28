import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  batchUpdateValues,
  clearReadCache,
  deleteRow,
  getEmployees,
  initOrRebuildDashboardTab,
  invalidateSheetIdCache,
  readEmployeeSlots,
  readEmployeeSlotsBatch,
  renameEmployee,
  SheetsApiError,
  updateConfigOrder,
  updateEmployee,
  writeAppSetting,
} from '@/lib/sheetsApi';

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearReadCache();
  invalidateSheetIdCache();
});

describe('sheetsApi cache invalidation and bypass', () => {
  it('deleteRow busts the tab read cache so immediate reload fetches live rows', async () => {
    const calls: string[] = [];
    let deleted = false;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push(`${method} ${url}`);

      if (url.includes('fields=sheets(properties(sheetId,title,index))')) {
        return jsonResponse({ sheets: [{ properties: { sheetId: 42, title: 'alice' } }] });
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        deleted = true;
        return jsonResponse({});
      }
      if (url.includes('/values/alice!A%3AG') || url.includes('/values/alice%21A%3AG')) {
        const rows = deleted
          ? [['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'], ['2026-01-05', 'Mon', 'work', '13:00', '17:00', '4', '']]
          : [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '09:00', '12:00', '3', ''],
              ['2026-01-05', 'Mon', 'work', '13:00', '17:00', '4', ''],
            ];
        return jsonResponse({ values: rows });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const initial = await readEmployeeSlots('sheet-1', 'alice', 'tok');
    assert.equal(initial.length, 2);
    assert.equal(initial[1]?.rowIndex, 3);

    // Cached read does not hit network
    const cached = await readEmployeeSlots('sheet-1', 'alice', 'tok');
    assert.equal(cached.length, 2);
    assert.equal(calls.length, 1);

    // Delete row 2 -> must bust cache for 'alice'
    await deleteRow('sheet-1', 'alice', 2, 'tok');

    // Immediate read within 30s must hit network and return shifted rowIndex 2
    const after = await readEmployeeSlots('sheet-1', 'alice', 'tok');
    assert.equal(after.length, 1);
    assert.equal(after[0]?.start, '13:00');
    assert.equal(after[0]?.rowIndex, 2);
  });

  it('updateConfigOrder and batchUpdateValues on _Config bust the employee cache', async () => {
    let reordered = false;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('_Config') && method === 'GET') {
        const values = reordered
          ? [
              ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
              ['alice', 'Alice', 'TRUE', '', '2'],
              ['bob', 'Bob', 'TRUE', '', '1'],
            ]
          : [
              ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
              ['alice', 'Alice', 'TRUE', '', '1'],
              ['bob', 'Bob', 'TRUE', '', '2'],
            ];
        return jsonResponse({ values });
      }
      if (url.includes('/values:batchUpdate') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          data?: Array<{ values?: string[][] }>;
        };
        const firstVal = body.data?.[0]?.values?.[0]?.[0];
        reordered = firstVal === '2';
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const before = await getEmployees('sheet-1', 'tok');
    assert.deepEqual(
      before.map((e) => e.tabName),
      ['alice', 'bob'],
    );

    await updateConfigOrder('sheet-1', ['bob', 'alice'], 'tok');

    const after = await getEmployees('sheet-1', 'tok');
    assert.deepEqual(
      after.map((e) => e.tabName),
      ['bob', 'alice'],
    );

    // Also verify direct batchUpdateValues on _Config busts employee cache
    reordered = false;
    await batchUpdateValues(
      'sheet-1',
      [{ range: '_Config!E2:E2', values: [['1']] }],
      'tok',
    );
    const reverted = await getEmployees('sheet-1', 'tok');
    assert.deepEqual(
      reverted.map((e) => e.tabName),
      ['alice', 'bob'],
    );
  });

  it('supports bypassCache on getEmployees and readEmployeeSlots', async () => {
    let fetchCount = 0;

    globalThis.fetch = (async (input: string | URL) => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes('_Config')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', `Alice ${fetchCount}`, 'TRUE', '', '1'],
          ],
        });
      }
      return jsonResponse({
        values: [
          ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
          ['2026-01-05', 'Mon', 'work', '09:00', '17:00', '8', `v${fetchCount}`],
        ],
      });
    }) as typeof fetch;

    const e1 = await getEmployees('sheet-1', 'tok');
    const e2 = await getEmployees('sheet-1', 'tok');
    assert.equal(e1[0]?.displayName, e2[0]?.displayName);
    assert.equal(fetchCount, 1);

    const e3 = await getEmployees('sheet-1', 'tok', { bypassCache: true });
    assert.equal(e3[0]?.displayName, 'Alice 2');
    assert.equal(fetchCount, 2);

    const s1 = await readEmployeeSlots('sheet-1', 'alice', 'tok');
    const s2 = await readEmployeeSlots('sheet-1', 'alice', 'tok');
    assert.equal(s1[0]?.notes, s2[0]?.notes);
    assert.equal(fetchCount, 3);

    const s3 = await readEmployeeSlots('sheet-1', 'alice', 'tok', { bypassCache: true });
    assert.equal(s3[0]?.notes, 'v4');
    assert.equal(fetchCount, 4);
  });
});

describe('readEmployeeSlotsBatch fail-fast behavior', () => {
  it('propagates 401 SheetsApiError without per-tab fallback calls or caching empty arrays', async () => {
    let calls = 0;
    let shouldFail = true;

    globalThis.fetch = (async (input: string | URL) => {
      calls += 1;
      const url = String(input);
      assert.ok(url.includes('values:batchGet'), `Expected only batchGet, got ${url}`);
      if (shouldFail) {
        return jsonResponse({ error: { code: 401, message: 'Invalid Credentials' } }, 401);
      }
      return jsonResponse({
        valueRanges: [
          {
            range: 'alice!A1:G10',
            values: [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '09:00', '17:00', '8', ''],
            ],
          },
          {
            range: 'bob!A1:G10',
            values: [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '10:00', '16:00', '6', ''],
            ],
          },
        ],
      });
    }) as typeof fetch;

    await assert.rejects(
      () => readEmployeeSlotsBatch('sheet-1', ['alice', 'bob'], 'expired-tok'),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 401);
        assert.match(err.message, /session has expired/i);
        return true;
      },
    );

    // Zero per-tab fallback calls — exactly 1 batchGet call was made.
    assert.equal(calls, 1);

    // Next call after token refresh must NOT hit a poisoned empty cache.
    shouldFail = false;
    const map = await readEmployeeSlotsBatch('sheet-1', ['alice', 'bob'], 'fresh-tok');
    assert.equal(calls, 2);
    assert.equal(map.get('alice')?.[0]?.hours, 8);
    assert.equal(map.get('bob')?.[0]?.hours, 6);
  });

  it('propagates 403 errors with zero per-tab fallback calls', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ error: { code: 403, message: 'The caller does not have permission' } }, 403);
    }) as typeof fetch;

    await assert.rejects(
      () => readEmployeeSlotsBatch('sheet-1', ['alice', 'bob', 'carol'], 'tok'),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 403);
        assert.match(err.message, /permission/i);
        return true;
      },
    );
    assert.equal(calls, 1);
  });

  it('parses valid rows with 1-based rowIndex, skips invalid rows, and returns [] for empty/header-only tabs', async () => {
    globalThis.fetch = (async () =>
      jsonResponse({
        valueRanges: [
          {
            range: 'alice!A1:G10',
            values: [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '09:00', '12:00', '3', 'morning'],
              ['', '', '', '', '', '', ''],
              ['not-a-date', 'Tue', 'work', '09:00', '10:00', '1', 'invalid'],
              ['2026-01-06', 'Tue', 'break', '12:00', '12:30', '-0.5', 'lunch'],
            ],
          },
          {
            range: 'bob!A1:G10',
            values: [['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes']],
          },
          {
            range: 'carol!A1:G10',
            values: [],
          },
        ],
      })) as typeof fetch;

    const map = await readEmployeeSlotsBatch('sheet-1', ['alice', 'bob', 'carol'], 'tok');

    const aliceSlots = map.get('alice') ?? [];
    assert.equal(aliceSlots.length, 2);
    assert.equal(aliceSlots[0]?.rowIndex, 2);
    assert.equal(aliceSlots[0]?.hours, 3);
    assert.equal(aliceSlots[0]?.notes, 'morning');
    assert.equal(aliceSlots[1]?.rowIndex, 5);
    assert.equal(aliceSlots[1]?.slotType, 'break');
    assert.equal(aliceSlots[1]?.hours, -0.5);

    assert.deepEqual(map.get('bob'), []);
    assert.deepEqual(map.get('carol'), []);
  });
});

describe('updateEmployee and writeAppSetting key lookup', () => {
  it('updateEmployee updates the matching 1-based row index and throws 404 when absent', async () => {
    let putUrl = '';
    let putBody: { values?: unknown[][] } | null = null;
    let configRows: string[][] = [
      ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
      ['alice', 'Alice', 'TRUE', '#111', '1'],
      ['bob', 'Bob', 'TRUE', '#222', '2'],
    ];

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('_Config') && method === 'GET') {
        return jsonResponse({ values: configRows });
      }
      if (url.includes('_Config') && method === 'PUT') {
        putUrl = url;
        putBody = JSON.parse(String(init?.body ?? '{}')) as { values?: unknown[][] };
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await updateEmployee(
      'sheet-1',
      { tabName: 'bob', displayName: 'Robert', active: false, color: '#333', sortOrder: 2 },
      'tok',
    );

    assert.ok(putUrl.includes(encodeURIComponent('_Config!A3:E3')), `Expected A3:E3 update, got ${putUrl}`);
    assert.deepEqual(putBody?.values, [['bob', 'Robert', 'FALSE', '#333', '2']]);

    // Header-only _Config should return 404
    configRows = [['tabName', 'displayName', 'active', 'color', 'sortOrder']];
    await assert.rejects(
      () =>
        updateEmployee(
          'sheet-1',
          { tabName: 'bob', displayName: 'Robert', active: false, color: '#333', sortOrder: 2 },
          'tok',
        ),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 404);
        return true;
      },
    );
  });

  it('writeAppSetting updates an existing key in place and appends when missing or header-only', async () => {
    const writes: Array<{ method: string; url: string; body: unknown }> = [];
    let settingsRows: string[][] = [
      ['key', 'value'],
      ['timezone', 'America/Los_Angeles'],
      ['displayMode', '12h'],
    ];

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('_Settings') && method === 'GET') {
        return jsonResponse({ values: settingsRows });
      }
      if (url.includes('_Settings') && (method === 'PUT' || method === 'POST')) {
        writes.push({ method, url, body: JSON.parse(String(init?.body ?? '{}')) });
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    // Update existing key at row 3
    await writeAppSetting('sheet-1', 'displayMode', '24h', 'tok');
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.method, 'PUT');
    assert.ok(writes[0]?.url.includes(encodeURIComponent('_Settings!A3:B3')));
    assert.deepEqual(writes[0]?.body, { values: [['displayMode', '24h']] });

    // Append missing key
    await writeAppSetting('sheet-1', 'weekStart', 'monday', 'tok');
    assert.equal(writes.length, 2);
    assert.equal(writes[1]?.method, 'POST');
    assert.ok(writes[1]?.url.includes(':append'));
    assert.deepEqual(writes[1]?.body, { values: [['weekStart', 'monday']] });

    // Header-only _Settings appends instead of matching header row
    settingsRows = [['key', 'value']];
    await writeAppSetting('sheet-1', 'key', 'override', 'tok');
    assert.equal(writes.length, 3);
    assert.equal(writes[2]?.method, 'POST');
    assert.ok(writes[2]?.url.includes(':append'));
  });
});

describe('renameEmployee', () => {
  it('reads _Config once, reuses cached numeric sheet ID without duplicate metadata GET, and updates _Config', async () => {
    let configGets = 0;
    let metadataGets = 0;
    let renameBatchBody: unknown = null;
    let configPutUrl = '';
    let configPutBody: unknown = null;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('_Config') && method === 'GET') {
        configGets += 1;
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['bob', 'Bob', 'TRUE', '#222', '2'],
            ['alice', 'Alice', 'TRUE', '#111', '1'],
          ],
        });
      }
      if (url.includes('fields=sheets(properties(sheetId,title,index))') && method === 'GET') {
        metadataGets += 1;
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 101, title: 'alice' } },
            { properties: { sheetId: 202, title: 'bob' } },
          ],
        });
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        renameBatchBody = JSON.parse(String(init?.body ?? '{}'));
        return jsonResponse({});
      }
      if (url.includes('_Config') && method === 'PUT') {
        configPutUrl = url;
        configPutBody = JSON.parse(String(init?.body ?? '{}'));
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    const updated = await renameEmployee('sheet-1', 'alice', 'alice-smith', 'Alice Smith', 'tok');

    assert.equal(configGets, 1, 'renameEmployee must read _Config only once');
    assert.equal(metadataGets, 1, 'renameSheetTab must reuse cached sheetId from listSheetProperties');
    assert.deepEqual(renameBatchBody, {
      requests: [
        {
          updateSheetProperties: {
            properties: { sheetId: 101, title: 'alice-smith' },
            fields: 'title',
          },
        },
      ],
    });
    assert.ok(configPutUrl.includes(encodeURIComponent('_Config!A3:E3')));
    assert.deepEqual(configPutBody, {
      values: [['alice-smith', 'Alice Smith', 'TRUE', '#111', '1']],
    });
    assert.deepEqual(updated, {
      tabName: 'alice-smith',
      displayName: 'Alice Smith',
      active: true,
      color: '#111',
      sortOrder: 1,
    });
  });

  it('invalidates sheetIdCache when renameSheetTab batchUpdate fails with 400 or 404', async () => {
    let metadataGets = 0;

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('_Config') && method === 'GET') {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      if (url.includes('fields=sheets(properties(sheetId,title,index))') && method === 'GET') {
        metadataGets += 1;
        return jsonResponse({
          sheets: [{ properties: { sheetId: 101, title: 'alice' } }],
        });
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        if (metadataGets === 1) {
          return jsonResponse({ error: { code: 400, message: 'No sheet with id 101' } }, 400);
        }
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await assert.rejects(
      () => renameEmployee('sheet-1', 'alice', 'alice-2', 'Alice 2', 'tok'),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 400);
        return true;
      },
    );
    assert.equal(metadataGets, 1);

    // Subsequent deleteRow must re-fetch metadata because sheetIdCache was invalidated
    await deleteRow('sheet-1', 'alice', 2, 'tok');
    assert.equal(metadataGets, 2);
  });
});

describe('initOrRebuildDashboardTab', () => {
  it('creates missing Dashboard and _AllSlots tabs without throwing 404 and falls back to metadata refresh when addSheet replies omit IDs', async () => {
    let metadataGets = 0;
    const batchUpdates: Array<{ requests?: Array<Record<string, unknown>> }> = [];

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('fields=sheets(properties(sheetId,title,index))') && method === 'GET') {
        metadataGets += 1;
        if (metadataGets === 1) {
          // Neither Dashboard nor _AllSlots exists yet
          return jsonResponse({
            sheets: [{ properties: { sheetId: 10, title: '_Config' } }],
          });
        }
        // Fallback metadata fetch after Phase 1 returns newly created IDs
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 500, title: 'Dashboard' } },
            { properties: { sheetId: 600, title: '_AllSlots' } },
          ],
        });
      }
      if (url.includes('/values:batchUpdate') && method === 'POST') {
        return jsonResponse({});
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          requests?: Array<Record<string, unknown>>;
        };
        batchUpdates.push(body);
        // Phase 1 reply omits addSheet.properties so fallback lookup is exercised
        return jsonResponse({ replies: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await initOrRebuildDashboardTab(
      'sheet-1',
      [{ tabName: 'alice', displayName: 'Alice', active: true, color: '', sortOrder: 1 }],
      'tok',
    );

    assert.equal(metadataGets, 2);
    assert.equal(batchUpdates.length, 2);

    // Phase 1 added both missing tabs
    const phase1Requests = batchUpdates[0]?.requests ?? [];
    assert.equal(phase1Requests.length, 2);
    assert.ok('addSheet' in (phase1Requests[0] ?? {}));
    assert.ok('addSheet' in (phase1Requests[1] ?? {}));

    // Phase 3 pivot table references the resolved sheet IDs
    const pivotReq = batchUpdates[1]?.requests?.[0] as {
      updateCells?: {
        start?: { sheetId?: number };
        rows?: Array<{ values?: Array<{ pivotTable?: { source?: { sheetId?: number } } }> }>;
      };
    };
    assert.equal(pivotReq.updateCells?.start?.sheetId, 500);
    assert.equal(pivotReq.updateCells?.rows?.[0]?.values?.[0]?.pivotTable?.source?.sheetId, 600);
  });

  it('reuses existing Dashboard and _AllSlots sheet IDs with a single metadata fetch', async () => {
    let metadataGets = 0;
    const batchUpdates: Array<{ requests?: Array<Record<string, unknown>> }> = [];

    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.includes('fields=sheets(properties(sheetId,title,index))') && method === 'GET') {
        metadataGets += 1;
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 77, title: 'Dashboard' } },
            { properties: { sheetId: 88, title: '_AllSlots' } },
          ],
        });
      }
      if (url.includes('/values:batchUpdate') && method === 'POST') {
        return jsonResponse({});
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        batchUpdates.push(
          JSON.parse(String(init?.body ?? '{}')) as { requests?: Array<Record<string, unknown>> },
        );
        return jsonResponse({ replies: [] });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;

    await initOrRebuildDashboardTab('sheet-1', [], 'tok');

    assert.equal(metadataGets, 1);
    assert.equal(batchUpdates.length, 2);
    const phase1Requests = batchUpdates[0]?.requests ?? [];
    assert.equal(phase1Requests.length, 4);
    assert.ok('updateSheetProperties' in (phase1Requests[0] ?? {}));
    assert.ok('updateCells' in (phase1Requests[1] ?? {}));
  });
});
