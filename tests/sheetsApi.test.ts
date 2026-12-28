import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  batchUpdateValues,
  clearReadCache,
  deleteRow,
  ensureSettingsTab,
  getEmployees,
  readEmployeeSlots,
  readEmployeeSlotsBatch,
  SheetsApiError,
  updateConfigOrder,
  type RetryInfo,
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
});

describe('sheetsApi signal and onRetry forwarding', () => {
  it('forwards signal and onRetry through readEmployeeSlots, readEmployeeSlotsBatch, getEmployees, and ensureSettingsTab', async () => {
    const seenRetries: Array<{ fn: string; info: RetryInfo }> = [];
    let attempt = 0;

    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      attempt += 1;
      // Fail the first attempt of each call with 429 Retry-After: 0 so onRetry fires quickly.
      if (attempt % 2 === 1) {
        return jsonResponse({ error: { message: 'Quota' } }, 429, { 'Retry-After': '0' });
      }
      if (url.includes('values:batchGet')) {
        return jsonResponse({
          valueRanges: [
            {
              range: 'alice!A1:G10',
              values: [
                ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
                ['2026-01-05', 'Mon', 'work', '09:00', '17:00', '8', ''],
              ],
            },
          ],
        });
      }
      if (url.includes('_Config')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice', 'TRUE', '', '1'],
          ],
        });
      }
      if (url.includes('_Settings')) {
        return jsonResponse({
          values: [
            ['key', 'value'],
            ['timezone', 'America/Toronto'],
            ['displayMode', '24h'],
          ],
        });
      }
      return jsonResponse({
        values: [
          ['date', 'day', 'slotType', 'start', 'end', 'hours', 'notes'],
          ['2026-01-05', 'Mon', 'work', '09:00', '17:00', '8', ''],
        ],
      });
    }) as typeof fetch;

    const slots = await readEmployeeSlots('sheet-1', 'alice', 'tok', {
      bypassCache: true,
      onRetry: (info) => seenRetries.push({ fn: 'readEmployeeSlots', info }),
    });
    assert.equal(slots.length, 1);

    const batch = await readEmployeeSlotsBatch('sheet-1', ['alice'], 'tok', {
      bypassCache: true,
      onRetry: (info) => seenRetries.push({ fn: 'readEmployeeSlotsBatch', info }),
    });
    assert.equal(batch.get('alice')?.length, 1);

    const employees = await getEmployees('sheet-1', 'tok', {
      bypassCache: true,
      onRetry: (info) => seenRetries.push({ fn: 'getEmployees', info }),
    });
    assert.equal(employees.length, 1);

    const settings = await ensureSettingsTab('sheet-1', 'tok', {
      onRetry: (info) => seenRetries.push({ fn: 'ensureSettingsTab', info }),
    });
    assert.equal(settings.timezone, 'America/Toronto');

    assert.deepEqual(
      seenRetries.map((r) => [r.fn, r.info.attempt, r.info.reason]),
      [
        ['readEmployeeSlots', 2, 'rate-limit'],
        ['readEmployeeSlotsBatch', 2, 'rate-limit'],
        ['getEmployees', 2, 'rate-limit'],
        ['ensureSettingsTab', 2, 'rate-limit'],
      ],
    );

    // Verify AbortSignal is forwarded and aborts in-flight reads for all four functions.
    const abortableFetch = ((_input: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        if (init?.signal?.aborted) {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      })) as typeof fetch;
    globalThis.fetch = abortableFetch;

    const calls: Array<() => Promise<unknown>> = [
      () => {
        const ac = new AbortController();
        const p = readEmployeeSlots('sheet-1', 'alice', 'tok', { bypassCache: true, signal: ac.signal });
        ac.abort();
        return p;
      },
      () => {
        const ac = new AbortController();
        const p = readEmployeeSlotsBatch('sheet-1', ['alice'], 'tok', { bypassCache: true, signal: ac.signal });
        ac.abort();
        return p;
      },
      () => {
        const ac = new AbortController();
        const p = getEmployees('sheet-1', 'tok', { bypassCache: true, signal: ac.signal });
        ac.abort();
        return p;
      },
      () => {
        const ac = new AbortController();
        const p = ensureSettingsTab('sheet-1', 'tok', { signal: ac.signal });
        ac.abort();
        return p;
      },
    ];

    for (const runCall of calls) {
      await assert.rejects(runCall, (err: unknown) => {
        return err instanceof Error && err.name === 'AbortError';
      });
    }
  });
});
