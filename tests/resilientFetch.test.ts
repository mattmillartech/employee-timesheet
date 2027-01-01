import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAbortError,
  parseRetryAfterMs,
  resilientFetch,
  SheetsApiError,
  type RetryInfo,
} from '@/lib/resilientFetch';
import { listAppTimesheets, readAppPrefs, writeAppPrefs } from '@/lib/driveApi';

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('resilientFetch', () => {
  it('parses Retry-After seconds and HTTP-date headers', () => {
    assert.equal(parseRetryAfterMs('3'), 3000);
    assert.equal(parseRetryAfterMs('0'), 0);
    assert.equal(parseRetryAfterMs(null), null);
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);
    assert.equal(parseRetryAfterMs('Thu, 01 Jan 2026 12:00:05 GMT', now), 5000);
  });

  it('retries 429 and 503 on GET with Retry-After and succeeds', async () => {
    const delays: number[] = [];
    let attempt = 0;

    globalThis.fetch = (async () => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ error: { message: 'Quota exceeded' } }, 429, { 'Retry-After': '2' });
      }
      if (attempt === 2) {
        return jsonResponse({ error: { message: 'Backend error' } }, 503);
      }
      return jsonResponse({ ok: true });
    }) as typeof fetch;

    const res = await resilientFetch<{ ok: boolean }>(
      'https://sheets.googleapis.com/v4/spreadsheets/s1',
      'tok',
      undefined,
      {
        baseDelayMs: 100,
        maxDelayMs: 5000,
        maxTotalRetryMs: 10_000,
        sleep: async (ms) => {
          delays.push(ms);
        },
        random: () => 0.5,
      },
    );

    assert.deepEqual(res, { ok: true });
    assert.equal(attempt, 3);
    assert.equal(delays[0], 2000); // Honored Retry-After: 2
    assert.equal(delays[1], 150); // Attempt 1 backoff: 100 * 2^1 * (0.5 + 0.5*0.5) = 150
  });

  it('never retries non-idempotent POST requests on 429 or 503', async () => {
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts += 1;
      return jsonResponse({ error: { message: 'Service unavailable' } }, 503);
    }) as typeof fetch;

    await assert.rejects(
      () =>
        resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1/values/alice!A:G:append',
          'tok',
          { method: 'POST', body: '{}' },
          { sleep: async () => undefined },
        ),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 503);
        assert.match(err.message, /temporarily unavailable/i);
        return true;
      },
    );
    assert.equal(attempts, 1);
  });

  it('aborts stalled requests via AbortController timeout and normalizes error message', async () => {
    let aborted = false;
    globalThis.fetch = ((_input: string | URL, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          undefined,
          {
            timeoutMs: 25,
            maxRetries: 1,
            baseDelayMs: 5,
            sleep: async () => undefined,
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 504);
        assert.match(err.message, /timed out/i);
        return true;
      },
    );
    assert.equal(aborted, true);
  });

  it('normalizes offline/network failures to plain-language messages without leaking raw JSON', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    await assert.rejects(
      () =>
        resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          undefined,
          { maxRetries: 0 },
        ),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 503);
        assert.match(err.message, /internet connection/i);
        return true;
      },
    );
  });

  it('driveApi uses resilientFetch with Google Drive error normalization and no POST retries', async () => {
    let calls = 0;
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      calls += 1;
      if ((init?.method ?? 'GET') === 'POST') {
        return jsonResponse({ error: { message: 'raw google json error' } }, 503);
      }
      return jsonResponse({ files: [{ id: 'f1', name: 'Sheet', createdTime: '2026-01-01', mimeType: 'x' }] });
    }) as typeof fetch;

    const files = await listAppTimesheets('tok');
    assert.equal(files.length, 1);
    assert.equal(calls, 1);

    await assert.rejects(
      () => writeAppPrefs('tok', { sheetId: 's1' }),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 503);
        assert.match(err.message, /Google Drive is temporarily unavailable/i);
        return true;
      },
    );
    assert.equal(calls, 2); // POST was attempted once, no retry
  });

  it('aborts immediately during backoff sleep without waiting for timer or issuing another fetch', async () => {
    let attempts = 0;
    const controller = new AbortController();

    globalThis.fetch = (async () => {
      attempts += 1;
      return jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'Retry-After': '10' });
    }) as typeof fetch;

    const startedAt = Date.now();
    const promise = resilientFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/s1',
      'tok',
      { signal: controller.signal },
      {
        maxRetries: 3,
        maxDelayMs: 10_000,
        maxTotalRetryMs: 15_000,
        onRetry: () => {
          // Abort as soon as the retry backoff sleep is scheduled.
          setTimeout(() => controller.abort(), 10);
        },
      },
    );

    await assert.rejects(
      () => promise,
      (err: unknown) => {
        assert.equal(isAbortError(err), true);
        return true;
      },
    );

    const elapsedMs = Date.now() - startedAt;
    assert.equal(attempts, 1);
    assert.ok(elapsedMs < 1000, `Expected immediate abort during sleep, took ${elapsedMs}ms`);
  });

  it('fires onRetry with attempt, maxAttempts, delayMs, and reason on 429, 503, and timeout, and stops when maxRetries is exhausted', async () => {
    const events: RetryInfo[] = [];
    let attempt = 0;

    globalThis.fetch = ((_input: string | URL, init?: RequestInit) => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve(jsonResponse({ error: { message: 'Quota' } }, 429, { 'Retry-After': '2' }));
      }
      if (attempt === 2) {
        return Promise.resolve(jsonResponse({ error: { message: 'Unavailable' } }, 503));
      }
      if (attempt === 3) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      // Attempt 4 (final attempt): also fails with 503 — must NOT fire onRetry.
      return Promise.resolve(jsonResponse({ error: { message: 'Still unavailable' } }, 503));
    }) as typeof fetch;

    await assert.rejects(
      () =>
        resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          undefined,
          {
            timeoutMs: 25,
            maxRetries: 3,
            baseDelayMs: 100,
            maxDelayMs: 5000,
            maxTotalRetryMs: 15_000,
            random: () => 0.5,
            sleep: async () => undefined,
            onRetry: (info) => {
              events.push(info);
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 503);
        return true;
      },
    );

    assert.equal(attempt, 4);
    assert.equal(events.length, 3);
    assert.deepEqual(events[0], {
      attempt: 2,
      maxAttempts: 4,
      delayMs: 2000,
      reason: 'rate-limit',
      status: 429,
    });
    assert.deepEqual(events[1], {
      attempt: 3,
      maxAttempts: 4,
      delayMs: 150,
      reason: 'server-error',
      status: 503,
    });
    assert.deepEqual(events[2], {
      attempt: 4,
      maxAttempts: 4,
      delayMs: 300,
      reason: 'timeout',
    });
  });

  it('driveApi forwards signal and onRetry through readAppPrefs and listAppTimesheets', async () => {
    const controller = new AbortController();
    const retries: RetryInfo[] = [];
    let calls = 0;

    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: { message: 'Rate limited' } }, 429, { 'Retry-After': '0' });
      }
      if (calls === 2) {
        return jsonResponse({ files: [{ id: 'pref-1', name: 'employee-timesheet-prefs.json' }] });
      }
      if (calls === 3) {
        return new Response(JSON.stringify({ sheetId: 'sheet-abc' }), { status: 200 });
      }
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as typeof fetch;

    const prefs = await readAppPrefs('tok', {
      signal: controller.signal,
      onRetry: (info) => retries.push(info),
    });
    assert.deepEqual(prefs, { prefs: { sheetId: 'sheet-abc' }, fileId: 'pref-1' });
    assert.equal(retries.length, 1);
    assert.equal(retries[0]?.reason, 'rate-limit');

    const listPromise = listAppTimesheets('tok', { signal: controller.signal });
    controller.abort();
    await assert.rejects(
      () => listPromise,
      (err: unknown) => isAbortError(err),
    );
  });
});
