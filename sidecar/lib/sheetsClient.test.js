import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SheetsError,
  _internal,
  createEmployee,
  deleteSlots,
  listEmployees,
  listWeekStarts,
  readSlots,
  readSlotsInWeek,
  renameEmployee,
  upsertSlots,
} from './sheetsClient.js';

const SHEET_ID = 'sheet-test-123';
const TOKEN = 'test-oauth-token';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let originalFetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  _internal.resetCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  _internal.resetCache();
});

describe('Solution 1: listWeekStarts column-A fetch, deduplication, and caching', () => {
  it('fetches only A2:A on a cold cache, deduplicates dates, skips blanks, and caches result', async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return jsonResponse({
        values: [
          ['2026-04-14'], // Tue -> Sun 2026-04-12
          ['2026-04-14'], // duplicate date
          ['2026-04-14'], // duplicate date
          [''],           // blank row
          [],             // empty row
          ['2026-04-06'], // Mon -> Sun 2026-04-05
          ['2026-04-19'], // Sun -> Sun 2026-04-19
        ],
      });
    };

    const weeks1 = await listWeekStarts(SHEET_ID, 'alice', TOKEN);
    assert.deepEqual(weeks1, ['2026-04-19', '2026-04-12', '2026-04-05']);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('/values/alice!A2%3AA'), `expected A2:A range, got ${calls[0]}`);
    assert.ok(!calls[0].includes('A%3AG'), 'must not fetch A:G on cold listWeekStarts');

    // Warm cache hit — zero additional upstream calls.
    const weeks2 = await listWeekStarts(SHEET_ID, 'alice', TOKEN);
    assert.deepEqual(weeks2, ['2026-04-19', '2026-04-12', '2026-04-05']);
    assert.equal(calls.length, 1);
  });

  it('reuses warm slots cache without issuing any Sheets API call', async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return jsonResponse({
        values: [
          ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
          ['2026-04-15', 'Wed', 'work', '09:00', '12:00', '3', 'morning'],
          ['2026-04-15', 'Wed', 'break', '12:00', '13:00', '1', 'lunch'],
          ['2026-04-08', 'Wed', 'work', '09:00', '17:00', '8', ''],
        ],
      });
    };

    await readSlots(SHEET_ID, 'alice', TOKEN);
    assert.equal(calls.length, 1);

    const weeks = await listWeekStarts(SHEET_ID, 'alice', TOKEN);
    assert.deepEqual(weeks, ['2026-04-12', '2026-04-05']);
    assert.equal(calls.length, 1, 'listWeekStarts should reuse warm slots cache');
  });

  it('returns and caches empty array [] cleanly for empty tabs', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return jsonResponse({});
    };

    const weeks1 = await listWeekStarts(SHEET_ID, 'empty-tab', TOKEN);
    assert.deepEqual(weeks1, []);
    assert.equal(calls, 1);

    const weeks2 = await listWeekStarts(SHEET_ID, 'empty-tab', TOKEN);
    assert.deepEqual(weeks2, []);
    assert.equal(calls, 1, 'empty array [] should be cached');
  });

  it('throws SheetsError(404) when tab does not exist', async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.includes('/values/')) {
        return jsonResponse({ error: { message: 'Unable to parse range: ghost!A2:A' } }, 400);
      }
      return jsonResponse({
        sheets: [{ properties: { sheetId: 1, title: '_Config' } }],
      });
    };

    await assert.rejects(
      () => listWeekStarts(SHEET_ID, 'ghost', TOKEN),
      (err) => err instanceof SheetsError && err.status === 404 && err.message.includes('ghost'),
    );
    assert.equal(calls.length, 2);
  });

  it('invalidates weeks cache on upsertSlots, deleteSlots, and renameEmployee', async () => {
    let weekFetchCount = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('A2%3AA')) {
        weekFetchCount += 1;
        return jsonResponse({ values: [['2026-04-14']] });
      }
      if (u.includes('alice!A%3AG') && method === 'GET') {
        return jsonResponse({
          values: [
            ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
            ['2026-04-14', 'Tue', 'work', '09:00', '17:00', '8', ''],
          ],
        });
      }
      if (u.includes('_Config!A%3AE') && method === 'GET') {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '#fff', '1'],
          ],
        });
      }
      if (u.includes('fields=sheets')) {
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 0, title: '_Config' } },
            { properties: { sheetId: 42, title: 'alice' } },
          ],
        });
      }
      return jsonResponse({ replies: [{}] });
    };

    // Prime weeks cache.
    await listWeekStarts(SHEET_ID, 'alice', TOKEN);
    assert.equal(weekFetchCount, 1);

    // 1. upsertSlots busts weeks cache.
    await upsertSlots(
      SHEET_ID,
      'alice',
      [{ date: '2026-04-21', slotType: 'work', start: '09:00', end: '17:00', hours: 8 }],
      TOKEN,
    );
    await listWeekStarts(SHEET_ID, 'alice', TOKEN);
    assert.equal(weekFetchCount, 2, 'upsertSlots must invalidate weeks cache');

    // 2. deleteSlots busts weeks cache.
    await deleteSlots(
      SHEET_ID,
      'alice',
      [{ date: '2026-04-14', slotType: 'work', start: '09:00' }],
      TOKEN,
    );
    await listWeekStarts(SHEET_ID, 'alice', TOKEN);
    assert.equal(weekFetchCount, 3, 'deleteSlots must invalidate weeks cache');

    // 3. renameEmployee busts weeks cache for old tab.
    await renameEmployee(SHEET_ID, 'alice', 'alice-smith', 'Alice Smith', TOKEN);
    assert.equal(
      _internal.readCache.has(_internal.callerKey(TOKEN, 'weeks', SHEET_ID, 'alice')),
      false,
      'renameEmployee must invalidate old tab weeks cache',
    );
  });

  it('benchmark: A2:A payload is dramatically smaller than A:G on multi-year synthetic tab', async () => {
    const fullRows = [['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes']];
    const colARows = [];
    // 3 years (~750 workdays, 3 slots/day = 2250 rows)
    const startMs = Date.UTC(2023, 0, 2);
    for (let dayOffset = 0; dayOffset < 750; dayOffset++) {
      const dt = new Date(startMs + dayOffset * 86400_000);
      const iso = dt.toISOString().slice(0, 10);
      for (const [slotType, start, end, hrs, note] of [
        ['work', '08:00', '12:00', '4', 'Implemented backend services and reviewed PRs'],
        ['break', '12:00', '13:00', '1', 'Lunch break away from desk'],
        ['work', '13:00', '17:00', '4', 'Completed integration tests and documentation'],
      ]) {
        fullRows.push([iso, 'Mon', slotType, start, end, hrs, note]);
        colARows.push([iso]);
      }
    }
    const fullPayloadBytes = Buffer.byteLength(JSON.stringify({ values: fullRows }));
    const colAPayloadBytes = Buffer.byteLength(JSON.stringify({ values: colARows }));
    assert.ok(
      colAPayloadBytes < fullPayloadBytes * 0.25,
      `expected A2:A payload (${colAPayloadBytes}B) to be <25% of A:G (${fullPayloadBytes}B)`,
    );

    globalThis.fetch = async () => jsonResponse({ values: colARows });
    const t0 = performance.now();
    const weeks = await listWeekStarts(SHEET_ID, 'bench', TOKEN);
    const elapsedMs = performance.now() - t0;
    assert.ok(weeks.length > 100);
    assert.ok(elapsedMs < 200, `expected fast week calculation, took ${elapsedMs.toFixed(2)}ms`);
  });
});

describe('Solution 2: Tab metadata cache and parallelized Sheets requests', () => {
  it('cold readSlots issues 1 request for an existing tab and 404 for a missing tab', async () => {
    const calls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      calls.push(u);
      if (u.includes('alice!A%3AG')) {
        return jsonResponse({
          values: [
            ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
            ['2026-04-14', 'Tue', 'work', '09:00', '17:00', '8', 'hi'],
          ],
        });
      }
      if (u.includes('missing!A%3AG')) {
        return jsonResponse({ error: { message: 'Unable to parse range: missing!A:G' } }, 400);
      }
      if (u.includes('fields=sheets')) {
        return jsonResponse({
          sheets: [{ properties: { sheetId: 10, title: 'alice' } }],
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const slots = await readSlots(SHEET_ID, 'alice', TOKEN);
    assert.equal(slots.length, 1);
    assert.equal(calls.length, 1, 'cold readSlots on existing tab must issue exactly 1 request');

    await assert.rejects(
      () => readSlots(SHEET_ID, 'missing', TOKEN),
      (err) => err instanceof SheetsError && err.status === 404,
    );
  });

  it('cold upsertSlots runs in 2 sequential waves (<=3 requests) with parallel batchUpdate + append', async () => {
    let activeRequests = 0;
    let maxConcurrentWrites = 0;
    const requests = [];
    const batchDeferred = createDeferred();
    const appendDeferred = createDeferred();

    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      requests.push({ method, url: u });
      if (u.includes('alice!A%3AG') && method === 'GET') {
        return jsonResponse({
          values: [
            ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
            ['2026-04-14', 'Tue', 'work', '09:00', '12:00', '3', 'old'],
          ],
        });
      }
      if (u.includes('values:batchUpdate')) {
        activeRequests += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeRequests);
        if (activeRequests === 2) {
          batchDeferred.resolve();
          appendDeferred.resolve();
        }
        await batchDeferred.promise;
        activeRequests -= 1;
        return jsonResponse({});
      }
      if (u.includes(':append')) {
        activeRequests += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeRequests);
        if (activeRequests === 2) {
          batchDeferred.resolve();
          appendDeferred.resolve();
        }
        await appendDeferred.promise;
        activeRequests -= 1;
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const res = await upsertSlots(
      SHEET_ID,
      'alice',
      [
        { date: '2026-04-14', slotType: 'work', start: '09:00', end: '12:00', hours: 3, notes: 'updated' },
        { date: '2026-04-14', slotType: 'work', start: '13:00', end: '17:00', hours: 4, notes: 'new' },
      ],
      TOKEN,
    );

    assert.deepEqual(res, { updated: 1, appended: 1, total: 2 });
    assert.equal(requests.length, 3, 'cold upsertSlots must issue at most 3 requests (no tabExists)');
    assert.equal(maxConcurrentWrites, 2, 'batchUpdate and append must execute in parallel');
  });

  it('cold deleteSlots issues 3 requests on cold metadata cache and 2 requests on warm metadata cache', async () => {
    let metaCalls = 0;
    let totalCalls = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      totalCalls += 1;
      if (u.includes('alice!A%3AG') && method === 'GET') {
        return jsonResponse({
          values: [
            ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
            ['2026-04-14', 'Tue', 'work', '09:00', '12:00', '3', ''],
            ['2026-04-14', 'Tue', 'work', '13:00', '17:00', '4', ''],
          ],
        });
      }
      if (u.includes('fields=sheets')) {
        metaCalls += 1;
        return jsonResponse({
          sheets: [{ properties: { sheetId: 77, title: 'alice' } }],
        });
      }
      if (u.includes(':batchUpdate')) {
        const body = JSON.parse(init.body);
        assert.equal(body.requests[0].deleteDimension.range.sheetId, 77);
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    // Cold metadata cache: readSlots (1) + getTabMap (1) + deleteDimension (1) = 3
    const res1 = await deleteSlots(
      SHEET_ID,
      'alice',
      [{ date: '2026-04-14', slotType: 'work', start: '09:00' }],
      TOKEN,
    );
    assert.equal(res1.deleted, 1);
    assert.equal(totalCalls, 3);
    assert.equal(metaCalls, 1);

    // Warm metadata cache (slots cache was busted by delete1): readSlots (1) + deleteDimension (1) = 2
    totalCalls = 0;
    const res2 = await deleteSlots(
      SHEET_ID,
      'alice',
      [{ date: '2026-04-14', slotType: 'work', start: '13:00' }],
      TOKEN,
    );
    assert.equal(res2.deleted, 1);
    assert.equal(totalCalls, 2);
    assert.equal(metaCalls, 1, 'metadata cache must be reused');
  });

  it('createEmployee runs preflight checks in parallel and folds _Config appendCells into one batchUpdate', async () => {
    const preflightGate = createDeferred();
    const writes = [];
    let preflightActive = 0;
    let maxPreflight = 0;

    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && (u.includes('_Config!A%3AE') || u.includes('fields=sheets'))) {
        preflightActive += 1;
        maxPreflight = Math.max(maxPreflight, preflightActive);
        if (preflightActive === 2) preflightGate.resolve();
        await preflightGate.promise;
        preflightActive -= 1;
        if (u.includes('_Config!A%3AE')) {
          return jsonResponse({
            values: [['tabName', 'displayName', 'active', 'color', 'sortOrder']],
          });
        }
        return jsonResponse({
          sheets: [{ properties: { sheetId: 0, title: '_Config' } }],
        });
      }
      if (method === 'POST' && u.includes(':batchUpdate')) {
        const { requests } = JSON.parse(init.body);
        assert.equal(requests.length, 3, 'batchUpdate must include addSheet, header updateCells, and _Config appendCells');
        const id = requests[0].addSheet.properties.sheetId;
        assert.equal(requests[1].updateCells.start.sheetId, id);
        assert.equal(
          requests[1].updateCells.rows[0].values[0].userEnteredValue.stringValue,
          'date',
        );
        assert.deepEqual(requests[2], {
          appendCells: {
            sheetId: 0,
            rows: [
              {
                values: [
                  { userEnteredValue: { stringValue: 'bob' } },
                  { userEnteredValue: { stringValue: 'Bob' } },
                  { userEnteredValue: { boolValue: true } },
                  { userEnteredValue: { stringValue: '#00f' } },
                  { userEnteredValue: { numberValue: 1 } },
                ],
              },
            ],
            fields: 'userEnteredValue',
          },
        });
        writes.push('batchUpdate');
        return jsonResponse({
          replies: [{ addSheet: { properties: { sheetId: 99, title: 'bob' } } }, {}, {}],
        });
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const created = await createEmployee(
      SHEET_ID,
      { tabName: 'bob', displayName: 'Bob', color: '#00f' },
      TOKEN,
    );
    assert.deepEqual(created, {
      tabName: 'bob',
      displayName: 'Bob',
      active: true,
      color: '#00f',
      sortOrder: 1,
    });
    assert.equal(maxPreflight, 2, 'preflight _Config and metadata reads must run in parallel');
    assert.deepEqual(writes, ['batchUpdate']);
    assert.equal(
      _internal.readCache.get(_internal.callerKey(TOKEN, 'tabs', SHEET_ID)).value.get('bob'),
      99,
      'tabs metadata cache should include newly created tab for caller',
    );
    assert.equal(
      _internal.readCache.has(_internal.callerKey('other-token', 'tabs', SHEET_ID)),
      false,
      'tabs metadata cache must stay isolated per caller',
    );
  });

  it('createEmployee falls back to values:append when _Config is missing from tabMap', async () => {
    const writes = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && u.includes('_Config!A%3AE')) {
        return jsonResponse({
          values: [['tabName', 'displayName', 'active', 'color', 'sortOrder']],
        });
      }
      if (method === 'GET' && u.includes('fields=sheets')) {
        return jsonResponse({ sheets: [] });
      }
      if (method === 'POST' && u.includes(':batchUpdate')) {
        const { requests } = JSON.parse(init.body);
        assert.equal(requests.length, 2, 'without _Config sheetId, batchUpdate only creates tab + header');
        writes.push('batchUpdate');
        return jsonResponse({
          replies: [{ addSheet: { properties: { sheetId: 101, title: 'carol' } } }, {}],
        });
      }
      if (method === 'POST' && u.includes('_Config!A%3AE:append')) {
        const body = JSON.parse(init.body);
        assert.deepEqual(body.values, [['carol', 'Carol', 'FALSE', '#0f0', '5']]);
        writes.push('_Config:append');
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const created = await createEmployee(
      SHEET_ID,
      { tabName: 'carol', displayName: 'Carol', active: false, color: '#0f0', sortOrder: 5 },
      TOKEN,
    );
    assert.deepEqual(created, {
      tabName: 'carol',
      displayName: 'Carol',
      active: false,
      color: '#0f0',
      sortOrder: 5,
    });
    assert.deepEqual(writes, ['batchUpdate', '_Config:append']);
  });

  it('upsertSlots waits for every write before it reports a failure', async () => {
    const appendGate = createDeferred();
    let appendDone = false;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return jsonResponse({ values: [['date'], ['2026-01-01', 'Thu', 'work', '07:00', '15:00', '8', '']] });
      }
      if (u.includes('values:batchUpdate')) return jsonResponse({ error: { message: 'busy' } }, 429);
      await appendGate.promise;
      appendDone = true;
      return jsonResponse({});
    };
    const slot = (start, end) => ({ date: '2026-01-01', slotType: 'work', start, end, hours: 1 });
    const result = upsertSlots(SHEET_ID, 'alice', [slot('07:00', '16:00'), slot('17:00', '18:00')], TOKEN);
    setTimeout(() => appendGate.resolve(), 20);
    await assert.rejects(result, (err) => err.status === 429);
    assert.equal(appendDone, true, 'the tab lock may only open once the append has settled');
  });

  it('deleteSlots deletes one row when the same key is sent twice', async () => {
    let sent;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if ((init?.method ?? 'GET') === 'POST') {
        sent = JSON.parse(init.body).requests;
        return jsonResponse({});
      }
      if (u.includes('fields=sheets')) {
        return jsonResponse({ sheets: [{ properties: { sheetId: 7, title: 'alice' } }] });
      }
      return jsonResponse({ values: [['date'], ['2026-01-01', 'Thu', 'work', '07:00', '15:00', '8', '']] });
    };
    const key = { date: '2026-01-01', slotType: 'work', start: '07:00' };
    const res = await deleteSlots(SHEET_ID, 'alice', [key, key], TOKEN);
    assert.equal(res.deleted, 1);
    assert.equal(sent.length, 1);
  });

  it('renameEmployee folds _Config updateCells into one batchUpdate (2 waves), updates tabs cache, and supports repair mode, fallback, & error paths', async () => {
    const wave1Gate = createDeferred();
    let wave1Active = 0;
    let maxWave1 = 0;
    const callOrder = [];

    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      callOrder.push(`${method} ${u}`);
      if (method === 'GET' && (u.includes('_Config!A%3AE') || u.includes('fields=sheets'))) {
        wave1Active += 1;
        maxWave1 = Math.max(maxWave1, wave1Active);
        if (wave1Active === 2) wave1Gate.resolve();
        await wave1Gate.promise;
        wave1Active -= 1;
        if (u.includes('_Config!A%3AE')) {
          return jsonResponse({
            values: [
              ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
              ['alice', 'Alice Original', 'TRUE', '#123', '2'],
            ],
          });
        }
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 0, title: '_Config' } },
            { properties: { sheetId: 55, title: 'alice' } },
          ],
        });
      }
      if (method === 'POST' && u.includes(':batchUpdate')) {
        const body = JSON.parse(init.body);
        assert.equal(body.requests.length, 2, 'batchUpdate must fold updateSheetProperties and _Config updateCells');
        assert.deepEqual(body.requests[0], {
          updateSheetProperties: {
            properties: { sheetId: 55, title: 'alice-new' },
            fields: 'title',
          },
        });
        assert.deepEqual(body.requests[1], {
          updateCells: {
            start: { sheetId: 0, rowIndex: 1, columnIndex: 0 },
            rows: [
              {
                values: [
                  { userEnteredValue: { stringValue: 'alice-new' } },
                  { userEnteredValue: { stringValue: 'Alice Original' } },
                  { userEnteredValue: { boolValue: true } },
                  { userEnteredValue: { stringValue: '#123' } },
                  { userEnteredValue: { numberValue: 2 } },
                ],
              },
            ],
            fields: 'userEnteredValue',
          },
        });
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const renamed = await renameEmployee(SHEET_ID, 'alice', 'alice-new', undefined, TOKEN);
    assert.deepEqual(renamed, {
      tabName: 'alice-new',
      displayName: 'Alice Original',
      active: true,
      color: '#123',
      sortOrder: 2,
    });
    assert.equal(maxWave1, 2, '_Config and fresh metadata reads must run in parallel');
    assert.equal(callOrder.length, 3, 'renameEmployee must issue 3 total requests across 2 waves');
    assert.ok(callOrder[2].includes(':batchUpdate'), 'folded batchUpdate must happen in wave 2');
    const cachedTabs = _internal.readCache.get(_internal.callerKey(TOKEN, 'tabs', SHEET_ID)).value;
    assert.equal(cachedTabs.has('alice'), false, 'old tabName must be removed from caller tabs cache');
    assert.equal(cachedTabs.get('alice-new'), 55, 'new tabName must be mapped in caller tabs cache');
    assert.equal(
      _internal.readCache.has(_internal.callerKey('other-token', 'tabs', SHEET_ID)),
      false,
      'tabs metadata cache must stay isolated per caller',
    );

    // Fallback when _Config is missing from tabMap: sends 1-request batchUpdate then PUT _Config
    _internal.resetCache();
    const fallbackOrder = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      fallbackOrder.push(`${method} ${u}`);
      if (u.includes('_Config!A%3AE') && method === 'GET') {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'FALSE', '#abc', '3'],
          ],
        });
      }
      if (u.includes('fields=sheets')) {
        return jsonResponse({
          sheets: [{ properties: { sheetId: 55, title: 'alice' } }],
        });
      }
      if (method === 'POST' && u.includes(':batchUpdate')) {
        const body = JSON.parse(init.body);
        assert.equal(body.requests.length, 1);
        assert.equal(body.requests[0].updateSheetProperties.properties.title, 'alice-fallback');
        return jsonResponse({});
      }
      if (method === 'PUT' && u.includes('_Config!A2%3AE2')) {
        const body = JSON.parse(init.body);
        assert.deepEqual(body.values, [['alice-fallback', 'Alice', 'FALSE', '#abc', '3']]);
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };
    const fallbackRes = await renameEmployee(SHEET_ID, 'alice', 'alice-fallback', 'Alice', TOKEN);
    assert.equal(fallbackRes.tabName, 'alice-fallback');
    assert.equal(fallbackOrder.length, 4);
    assert.ok(fallbackOrder[2].includes(':batchUpdate'));
    assert.ok(fallbackOrder[3].startsWith('PUT'));

    // Repair mode: tab already renamed externally to alice-repaired
    _internal.resetCache();
    let repairBatchUpdateCalled = false;
    let repairPutCalled = false;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('_Config!A%3AE') && method === 'GET') {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      if (u.includes('fields=sheets')) {
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 0, title: '_Config' } },
            { properties: { sheetId: 55, title: 'alice-repaired' } },
          ],
        });
      }
      if (u.includes(':batchUpdate')) {
        repairBatchUpdateCalled = true;
        return jsonResponse({});
      }
      if (method === 'PUT' && u.includes('_Config!A2%3AE2')) {
        repairPutCalled = true;
        const body = JSON.parse(init.body);
        assert.deepEqual(body.values, [['alice-repaired', 'Alice', 'TRUE', '', '1']]);
        return jsonResponse({});
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const repaired = await renameEmployee(SHEET_ID, 'alice', 'alice-repaired', 'Alice', TOKEN);
    assert.equal(repaired.tabName, 'alice-repaired');
    assert.equal(repairBatchUpdateCalled, false, 'repair mode must skip updateSheetProperties');
    assert.equal(repairPutCalled, true, 'repair mode must update _Config via PUT');

    // 409 when both tabs exist
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('_Config!A%3AE')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      return jsonResponse({
        sheets: [
          { properties: { sheetId: 55, title: 'alice' } },
          { properties: { sheetId: 56, title: 'alice-dup' } },
        ],
      });
    };
    await assert.rejects(
      () => renameEmployee(SHEET_ID, 'alice', 'alice-dup', 'Alice', TOKEN),
      (err) => err instanceof SheetsError && err.status === 409,
    );

    // 404 when neither tab exists
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('_Config!A%3AE')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      return jsonResponse({
        sheets: [{ properties: { sheetId: 0, title: '_Config' } }],
      });
    };
    await assert.rejects(
      () => renameEmployee(SHEET_ID, 'alice', 'alice-missing', 'Alice', TOKEN),
      (err) => err instanceof SheetsError && err.status === 404,
    );
  });
});

describe('Solution 3: In-flight read coalescing, error recovery, invalidation, and bounded LRU', () => {
  it('coalesces 4 parallel readSlotsInWeek + 1 listWeekStarts into 1 upstream fetch', async () => {
    const gate = createDeferred();
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      await gate.promise;
      return jsonResponse({
        values: [
          ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
          ['2026-04-06', 'Mon', 'work', '09:00', '17:00', '8', 'w1'],
          ['2026-04-13', 'Mon', 'work', '09:00', '17:00', '8', 'w2'],
        ],
      });
    };

    const p1 = readSlotsInWeek(SHEET_ID, 'alice', '2026-04-05', TOKEN);
    const p2 = readSlotsInWeek(SHEET_ID, 'alice', '2026-04-12', TOKEN);
    const p3 = readSlotsInWeek(SHEET_ID, 'alice', '2026-04-05', TOKEN);
    const p4 = readSlotsInWeek(SHEET_ID, 'alice', '2026-04-12', TOKEN);
    const p5 = listWeekStarts(SHEET_ID, 'alice', TOKEN);

    gate.resolve();
    const [r1, r2, r3, r4, weeks] = await Promise.all([p1, p2, p3, p4, p5]);

    assert.equal(fetchCount, 1, '5 concurrent tab reads must share 1 upstream fetch');
    assert.equal(r1.length, 1);
    assert.equal(r2.length, 1);
    assert.equal(r3.length, 1);
    assert.equal(r4.length, 1);
    assert.deepEqual(weeks, ['2026-04-12', '2026-04-05']);
    assert.equal(_internal.inFlightReads.size, 0);
  });

  it('coalesces 4 parallel listEmployees calls into 1 upstream fetch', async () => {
    const gate = createDeferred();
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      await gate.promise;
      return jsonResponse({
        values: [
          ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
          ['alice', 'Alice', 'TRUE', '#fff', '1'],
        ],
      });
    };

    const promises = [
      listEmployees(SHEET_ID, TOKEN),
      listEmployees(SHEET_ID, TOKEN),
      listEmployees(SHEET_ID, TOKEN),
      listEmployees(SHEET_ID, TOKEN),
    ];
    gate.resolve();
    const results = await Promise.all(promises);

    assert.equal(fetchCount, 1);
    for (const r of results) {
      assert.equal(r.length, 1);
      assert.equal(r[0].tabName, 'alice');
    }
    assert.equal(_internal.inFlightReads.size, 0);
  });

  it('propagates upstream errors to all joined callers and retries cleanly afterwards', async () => {
    const gate = createDeferred();
    let attempt = 0;
    globalThis.fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        await gate.promise;
        return jsonResponse({ error: { message: 'No access' } }, 403);
      }
      return jsonResponse({
        values: [
          ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
          ['alice', 'Alice', 'TRUE', '', '1'],
        ],
      });
    };

    const p1 = listEmployees(SHEET_ID, TOKEN);
    const p2 = listEmployees(SHEET_ID, TOKEN);
    gate.resolve();

    const [s1, s2] = await Promise.allSettled([p1, p2]);
    assert.equal(s1.status, 'rejected');
    assert.equal(s2.status, 'rejected');
    assert.equal(s1.reason, s2.reason);
    assert.equal(s1.reason.status, 403);
    assert.equal(_internal.inFlightReads.size, 0);
    assert.equal(_internal.readCache.size, 0);

    // Subsequent call retries cleanly.
    const employees = await listEmployees(SHEET_ID, TOKEN);
    assert.equal(employees.length, 1);
    assert.equal(attempt, 2);
  });

  it('prevents an older in-flight read from writing stale data after bustCache', async () => {
    const readGate = createDeferred();
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        await readGate.promise;
        return jsonResponse({
          values: [
            ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
            ['2026-04-14', 'Tue', 'work', '09:00', '12:00', '3', 'stale'],
          ],
        });
      }
      return jsonResponse({
        values: [
          ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
          ['2026-04-14', 'Tue', 'work', '09:00', '12:00', '3', 'fresh'],
        ],
      });
    };

    // Start read 1 (pre-mutation).
    const stalePromise = readSlots(SHEET_ID, 'alice', TOKEN);

    // Mutation busts cache while read 1 is still in flight.
    _internal.bustCache(_internal.cacheKey('slots', SHEET_ID, 'alice'));

    // Finish read 1 — it returns its own result, but must NOT populate readCache.
    const staleResult = await (() => {
      readGate.resolve();
      return stalePromise;
    })();
    assert.equal(staleResult[0].notes, 'stale');
    assert.equal(
      _internal.readCache.has(_internal.callerKey(TOKEN, 'slots', SHEET_ID, 'alice')),
      false,
      'stale in-flight read must not write into readCache after bustCache',
    );

    // Next read fetches fresh post-mutation data.
    const freshResult = await readSlots(SHEET_ID, 'alice', TOKEN);
    assert.equal(freshResult[0].notes, 'fresh');
    assert.equal(fetchCount, 2);
  });

  it('enforces bounded LRU capacity and evicts least-recently-used entries', async () => {
    _internal.setCacheMaxEntries(3);
    globalThis.fetch = async () =>
      jsonResponse({
        values: [
          ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
          ['alice', 'Alice', 'TRUE', '', '1'],
        ],
      });

    await listEmployees('s1', TOKEN);
    await listEmployees('s2', TOKEN);
    await listEmployees('s3', TOKEN);
    assert.equal(_internal.readCache.size, 3);

    // Touch s1 so s2 becomes the LRU entry.
    await listEmployees('s1', TOKEN);

    // Insert s4 -> s2 must be evicted, s1/s3/s4 retained.
    await listEmployees('s4', TOKEN);
    assert.equal(_internal.readCache.size, 3);
    assert.equal(_internal.readCache.has(_internal.callerKey(TOKEN, 'employees', 's2')), false);
    assert.equal(_internal.readCache.has(_internal.callerKey(TOKEN, 'employees', 's1')), true);
    assert.equal(_internal.readCache.has(_internal.callerKey(TOKEN, 'employees', 's3')), true);
    assert.equal(_internal.readCache.has(_internal.callerKey(TOKEN, 'employees', 's4')), true);
  });
});
