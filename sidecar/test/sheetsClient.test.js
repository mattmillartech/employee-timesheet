import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearReadCache,
  deleteSlots,
  listEmployees,
  readSlots,
  reorderEmployees,
  SheetsError,
  updateEmployee,
  upsertSlots,
} from '../lib/sheetsClient.js';
import { resilientFetch } from '../lib/resilientFetch.js';

const originalFetch = globalThis.fetch;

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearReadCache();
});

describe('sidecar sheetsClient cache invalidation and pre-write cache bypass', () => {
  it('reorderEmployees busts the employees cache immediately', async () => {
    let reordered = false;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET').toUpperCase();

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
        reordered = true;
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const initial = await listEmployees('sheet-1', 'tok');
    assert.deepEqual(initial.map((e) => e.tabName), ['alice', 'bob']);

    await reorderEmployees('sheet-1', ['bob', 'alice'], 'tok');

    const after = await listEmployees('sheet-1', 'tok');
    assert.deepEqual(after.map((e) => e.tabName), ['bob', 'alice']);
  });

  it('upsertSlots bypasses 30s readCache and targets live shifted rowIndex after external delete', async () => {
    let externallyDeleted = false;
    let writtenRange = null;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET').toUpperCase();

      if (url.includes('fields=sheets(properties(title))')) {
        return jsonResponse({ sheets: [{ properties: { title: 'alice' } }] });
      }
      if (url.includes('/values/alice') && method === 'GET') {
        const values = externallyDeleted
          ? [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '13:00', '17:00', '4', ''],
            ]
          : [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '09:00', '12:00', '3', ''],
              ['2026-01-05', 'Mon', 'work', '13:00', '17:00', '4', ''],
            ];
        return jsonResponse({ values });
      }
      if (url.includes('/values:batchUpdate') && method === 'POST') {
        const payload = JSON.parse(String(init?.body ?? '{}'));
        writtenRange = payload.data?.[0]?.range ?? null;
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    // Populate the 30s readCache (13:00 shift is at rowIndex 3 in cache)
    const cached = await readSlots('sheet-1', 'alice', 'tok');
    assert.equal(cached[1]?.rowIndex, 3);

    // Simulate an external browser delete of row 2 -> 13:00 shift is now at rowIndex 2
    externallyDeleted = true;

    const res = await upsertSlots(
      'sheet-1',
      'alice',
      [{ date: '2026-01-05', slotType: 'work', start: '13:00', end: '18:00', hours: 5, notes: 'updated' }],
      'tok',
    );
    assert.equal(res.updated, 1);
    assert.equal(writtenRange, 'alice!A2:G2');
  });

  it('deleteSlots bypasses 30s readCache and deletes live shifted rowIndex after external delete', async () => {
    let externallyDeleted = false;
    let deletedRange = null;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET').toUpperCase();

      if (url.includes('fields=sheets(properties(title))')) {
        return jsonResponse({ sheets: [{ properties: { title: 'alice' } }] });
      }
      if (url.includes('fields=sheets(properties(sheetId,title))')) {
        return jsonResponse({ sheets: [{ properties: { sheetId: 99, title: 'alice' } }] });
      }
      if (url.includes('/values/alice') && method === 'GET') {
        const values = externallyDeleted
          ? [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '13:00', '17:00', '4', ''],
            ]
          : [
              ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
              ['2026-01-05', 'Mon', 'work', '09:00', '12:00', '3', ''],
              ['2026-01-05', 'Mon', 'work', '13:00', '17:00', '4', ''],
            ];
        return jsonResponse({ values });
      }
      if (url.includes(':batchUpdate') && method === 'POST') {
        const payload = JSON.parse(String(init?.body ?? '{}'));
        deletedRange = payload.requests?.[0]?.deleteDimension?.range ?? null;
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    // Populate the 30s readCache (13:00 shift is at rowIndex 3)
    const cached = await readSlots('sheet-1', 'alice', 'tok');
    assert.equal(cached[1]?.rowIndex, 3);

    // External delete removes row 2 -> 13:00 shift is now at rowIndex 2 (0-based index 1..2)
    externallyDeleted = true;

    const res = await deleteSlots(
      'sheet-1',
      'alice',
      [{ date: '2026-01-05', slotType: 'work', start: '13:00' }],
      'tok',
    );
    assert.equal(res.deleted, 1);
    assert.deepEqual(deletedRange, {
      sheetId: 99,
      dimension: 'ROWS',
      startIndex: 1,
      endIndex: 2,
    });
  });
});

describe('sidecar resilientFetch', () => {
  it('retries 429 on GET using Retry-After and does not retry POST', async () => {
    const delays = [];
    let getAttempts = 0;
    let postAttempts = 0;

    globalThis.fetch = async (_input, init) => {
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        postAttempts += 1;
        return jsonResponse({ error: { message: 'Rate limit' } }, 429);
      }
      getAttempts += 1;
      if (getAttempts === 1) {
        return jsonResponse({ error: { message: 'Rate limit' } }, 429, { 'Retry-After': '1' });
      }
      return jsonResponse({ ok: true });
    };

    const data = await resilientFetch('https://sheets.googleapis.com/v4/spreadsheets/s1', 'tok', undefined, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    assert.deepEqual(data, { ok: true });
    assert.equal(getAttempts, 2);
    assert.deepEqual(delays, [1000]);

    await assert.rejects(
      () =>
        resilientFetch('https://sheets.googleapis.com/v4/spreadsheets/s1', 'tok', { method: 'POST', body: '{}' }, {
          sleep: async () => undefined,
        }),
      (err) => {
        assert.ok(err instanceof SheetsError);
        assert.equal(err.status, 429);
        assert.match(err.message, /rate-limiting/i);
        return true;
      },
    );
    assert.equal(postAttempts, 1);
  });

  it('aborts stalled sidecar requests via AbortController timeout', async () => {
    let aborted = false;
    globalThis.fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    await assert.rejects(
      () =>
        resilientFetch('https://sheets.googleapis.com/v4/spreadsheets/s1', 'tok', undefined, {
          timeoutMs: 20,
          maxRetries: 0,
        }),
      (err) => {
        assert.ok(err instanceof SheetsError);
        assert.equal(err.status, 504);
        assert.match(err.message, /timed out/i);
        return true;
      },
    );
    assert.equal(aborted, true);
  });
});

describe('sidecar sheetsClient _Config helpers', () => {
  it('listEmployees omits rowIndex, filters incomplete rows, and sorts by sortOrder', async () => {
    globalThis.fetch = async () =>
      jsonResponse({
        values: [
          ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
          ['bob', 'Bob', 'FALSE', '#111', '2'],
          ['missing-name', '', 'TRUE', '', '0'],
          ['', 'No Tab', 'TRUE', '', '0'],
          ['alice', 'Alice', 'TRUE', '#222', '1'],
        ],
      });

    const list = await listEmployees('sheet-1', 'tok');
    assert.deepEqual(list, [
      { tabName: 'alice', displayName: 'Alice', active: true, color: '#222', sortOrder: 1 },
      { tabName: 'bob', displayName: 'Bob', active: false, color: '#111', sortOrder: 2 },
    ]);
    for (const emp of list) {
      assert.equal('rowIndex' in emp, false);
    }
  });

  it('updateEmployee merges partial patches and PUTs the updated _Config row', async () => {
    let putUrl = null;
    let putBody = null;

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      const method = String(init?.method ?? 'GET').toUpperCase();
      if (url.includes('_Config') && method === 'GET') {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '#222', '1'],
          ],
        });
      }
      if (url.includes('_Config') && method === 'PUT') {
        putUrl = url;
        putBody = JSON.parse(String(init?.body ?? '{}'));
        return jsonResponse({});
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const updated = await updateEmployee('sheet-1', 'alice', { active: false, sortOrder: 3 }, 'tok');
    assert.deepEqual(updated, {
      tabName: 'alice',
      displayName: 'Alice',
      active: false,
      color: '#222',
      sortOrder: 3,
    });
    assert.match(putUrl, /_Config!A2%3AE2\?valueInputOption=USER_ENTERED$/);
    assert.deepEqual(putBody, { values: [['alice', 'Alice', 'FALSE', '#222', '3']] });
  });
});
