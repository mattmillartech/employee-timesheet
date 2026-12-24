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
