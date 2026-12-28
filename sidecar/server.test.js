import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app, mutexes, withMutex } from './server.js';
import { _internal } from './lib/sheetsClient.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let originalFetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  _internal.resetCache();
  mutexes.clear();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  _internal.resetCache();
  mutexes.clear();
});

describe('withMutex reference-counted mutexes', () => {
  it('serializes concurrent work on the same key and cleans up mutexes map to 0', async () => {
    let active = 0;
    let maxActive = 0;
    const order = [];

    const run = (id, delayMs) =>
      withMutex('sheet1:alice', async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start-${id}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end-${id}`);
        active -= 1;
        return id;
      });

    const results = await Promise.all([run(1, 20), run(2, 10), run(3, 5)]);
    assert.deepEqual(results, [1, 2, 3]);
    assert.equal(maxActive, 1, 'same key must be strictly serialized');
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    assert.equal(mutexes.size, 0, 'mutexes map must drop to 0 after completion');
  });

  it('cleans up mutexes map even when queued callbacks throw', async () => {
    const p1 = withMutex('sheet1:bob', async () => {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error('boom-1');
    });
    const p2 = withMutex('sheet1:bob', async () => {
      throw new Error('boom-2');
    });

    const settled = await Promise.allSettled([p1, p2]);
    assert.equal(settled[0].status, 'rejected');
    assert.equal(settled[1].status, 'rejected');
    assert.equal(mutexes.size, 0, 'mutexes map must drop to 0 even after errors');
  });
});

describe('PATCH /api/employees/:tabName rename delegation', () => {
  it('delegates directly to renameEmployee without a preflight listEmployees call', async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const upstreamCalls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      // Allow local test request to Express server through.
      if (u.startsWith(`http://127.0.0.1:${port}`)) {
        return originalFetch(url, init);
      }
      upstreamCalls.push(`${method} ${u}`);
      if (method === 'GET' && u.includes('_Config!A%3AE')) {
        return jsonResponse({
          values: [
            ['tabName', 'displayName', 'active', 'color', 'sortOrder'],
            ['alice', 'Alice Existing', 'TRUE', '#abc', '1'],
          ],
        });
      }
      if (method === 'GET' && u.includes('fields=sheets')) {
        return jsonResponse({
          sheets: [
            { properties: { sheetId: 0, title: '_Config' } },
            { properties: { sheetId: 12, title: 'alice' } },
          ],
        });
      }
      return jsonResponse({});
    };

    try {
      const res = await originalFetch(
        `http://127.0.0.1:${port}/api/employees/alice?sheetId=s1`,
        {
          method: 'PATCH',
          headers: {
            Authorization: 'Bearer test-token',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tabName: 'alice-renamed' }),
        },
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(body, {
        tabName: 'alice-renamed',
        displayName: 'Alice Existing',
        active: true,
        color: '#abc',
        sortOrder: 1,
      });
      const configReads = upstreamCalls.filter((c) => c.startsWith('GET') && c.includes('_Config!A%3AE'));
      assert.equal(configReads.length, 1, 'should read _Config!A:E only once (no preflight listEmployees)');
      assert.equal(upstreamCalls.length, 4, 'total upstream calls should be 4 across 3 waves');
      assert.equal(mutexes.size, 0, 'mutexes map must be empty after request completes');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

async function withTestServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('derived schemas and write-route error paths', () => {
  it('validates DeleteKey via derived SlotInput rules on DELETE /api/hours/:tabName', async () => {
    await withTestServer(async (baseUrl) => {
      const headers = {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      };

      const badDate = await originalFetch(`${baseUrl}/api/hours/alice?sheetId=s1`, {
        method: 'DELETE',
        headers,
        body: JSON.stringify([{ date: '2026/01/05', slotType: 'work', start: '09:00' }]),
      });
      assert.equal(badDate.status, 400);
      const badDateBody = await badDate.json();
      assert.equal(badDateBody.error, 'invalid_body');
      assert.ok(badDateBody.issues.some((i) => i.message.includes('YYYY-MM-DD')));

      const badStart = await originalFetch(`${baseUrl}/api/hours/alice?sheetId=s1`, {
        method: 'DELETE',
        headers,
        body: JSON.stringify([{ date: '2026-01-05', slotType: 'work', start: '25:00' }]),
      });
      assert.equal(badStart.status, 400);
      const badStartBody = await badStart.json();
      assert.equal(badStartBody.error, 'invalid_body');
      assert.ok(badStartBody.issues.some((i) => i.message.includes('HH:MM')));

      const badType = await originalFetch(`${baseUrl}/api/hours/alice?sheetId=s1`, {
        method: 'DELETE',
        headers,
        body: JSON.stringify([{ date: '2026-01-05', slotType: 'lunch', start: '09:00' }]),
      });
      assert.equal(badType.status, 400);
      assert.equal((await badType.json()).error, 'invalid_body');
    });
  });

  it('validates EmployeePatchInput via derived EmployeeCreateInput rules on PATCH /api/employees/:tabName', async () => {
    await withTestServer(async (baseUrl) => {
      const headers = {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      };

      // Empty body and unknown-only body must fail the at-least-one-field refine check.
      for (const payload of [{}, { unknownField: 'x' }]) {
        const res = await originalFetch(`${baseUrl}/api/employees/alice?sheetId=s1`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 400);
        const body = await res.json();
        assert.equal(body.error, 'invalid_body');
        assert.ok(body.issues.some((i) => i.message.includes('patch must include at least one')));
      }

      // Invalid tabName regex and empty displayName inherited from EmployeeCreateInput.
      const badTab = await originalFetch(`${baseUrl}/api/employees/alice?sheetId=s1`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ tabName: 'Bad_Tab!' }),
      });
      assert.equal(badTab.status, 400);
      const badTabBody = await badTab.json();
      assert.equal(badTabBody.error, 'invalid_body');
      assert.ok(badTabBody.issues.some((i) => i.message.includes('tabName must be lowercase')));

      const badDisplay = await originalFetch(`${baseUrl}/api/employees/alice?sheetId=s1`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ displayName: '' }),
      });
      assert.equal(badDisplay.status, 400);
      assert.equal((await badDisplay.json()).error, 'invalid_body');
    });
  });

  it('enforces missing_sheet_id, 201 on POST /api/employees, and sendError on upstream failure', async () => {
    await withTestServer(async (baseUrl) => {
      const headers = {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
      };

      // Missing sheetId on write route returns 400 missing_sheet_id before body parsing.
      const noSheet = await originalFetch(`${baseUrl}/api/employees`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(noSheet.status, 400);
      assert.equal((await noSheet.json()).error, 'missing_sheet_id');

      // Invalid body on PUT /api/employees/order returns 400 invalid_body.
      const badOrder = await originalFetch(`${baseUrl}/api/employees/order?sheetId=s1`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ orderedTabNames: [] }),
      });
      assert.equal(badOrder.status, 400);
      assert.equal((await badOrder.json()).error, 'invalid_body');

      // Valid POST /api/employees returns 201.
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.startsWith(baseUrl)) return originalFetch(url, init);
        if (u.includes('_Config!A%3AE') && (init?.method ?? 'GET') === 'GET') {
          return jsonResponse({ values: [['tabName', 'displayName', 'active', 'color', 'sortOrder']] });
        }
        if (u.includes('fields=sheets')) {
          return jsonResponse({ sheets: [{ properties: { sheetId: 0, title: '_Config' } }] });
        }
        if (u.includes(':batchUpdate')) {
          return jsonResponse({ replies: [{ addSheet: { properties: { sheetId: 55 } } }] });
        }
        return jsonResponse({});
      };

      const created = await originalFetch(`${baseUrl}/api/employees?sheetId=s1`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tabName: 'charlie', displayName: 'Charlie' }),
      });
      assert.equal(created.status, 201);
      assert.deepEqual(await created.json(), {
        tabName: 'charlie',
        displayName: 'Charlie',
        active: true,
        color: '',
        sortOrder: 1,
      });

      // Upstream error on POST /api/hours/:tabName is routed through sendError.
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.startsWith(baseUrl)) return originalFetch(url, init);
        return jsonResponse({ error: { message: 'Forbidden' } }, 403);
      };

      const errRes = await originalFetch(`${baseUrl}/api/hours/alice?sheetId=s1`, {
        method: 'POST',
        headers,
        body: JSON.stringify([
          { date: '2026-01-05', slotType: 'work', start: '09:00', end: '17:00', hours: 8 },
        ]),
      });
      assert.equal(errRes.status, 403);
      assert.equal((await errRes.json()).error, 'SheetsError');
      assert.equal(mutexes.size, 0);
    });
  });
});
