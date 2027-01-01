import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as sharedFetch from '../../shared/resilientFetch.mjs';
import * as sharedSchema from '../../shared/sheetsSchema.mjs';
import * as sharedTime from '../../shared/timeUtils.mjs';
import * as sidecarFetch from '../lib/resilientFetch.js';
import { clearReadCache, readSlots, upsertSlots } from '../lib/sheetsClient.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearReadCache();
});

describe('shared ESM primitives (sidecar integration)', () => {
  it('re-exports shared resilientFetch helpers from sidecar/lib/resilientFetch.js', () => {
    assert.equal(sidecarFetch.parseRetryAfterMs, sharedFetch.parseRetryAfterMs);
    assert.equal(sidecarFetch.formatFriendlyErrorMessage, sharedFetch.formatFriendlyErrorMessage);
    assert.equal(sidecarFetch.isAbortError, sharedFetch.isAbortError);
    assert.equal(sidecarFetch.formatRetryStatus, sharedFetch.formatRetryStatus);
    assert.equal(sidecarFetch.DEFAULT_TIMEOUT_MS, sharedFetch.DEFAULT_TIMEOUT_MS);
    assert.equal(sidecarFetch.DEFAULT_MAX_RETRIES, sharedFetch.DEFAULT_MAX_RETRIES);
    assert.equal(sidecarFetch.DEFAULT_BASE_DELAY_MS, sharedFetch.DEFAULT_BASE_DELAY_MS);
    assert.equal(sidecarFetch.DEFAULT_MAX_DELAY_MS, sharedFetch.DEFAULT_MAX_DELAY_MS);
    assert.equal(sidecarFetch.DEFAULT_MAX_TOTAL_RETRY_MS, sharedFetch.DEFAULT_MAX_TOTAL_RETRY_MS);
  });

  it('omits Content-Type on bodyless GET, sets it on body requests, and supports responseType=text', async () => {
    const seenHeaders = [];
    globalThis.fetch = async (_input, init) => {
      seenHeaders.push(init?.headers ?? {});
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('raw-sidecar-text', { status: 200 });
    };

    const raw = await sidecarFetch.resilientFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/s1',
      'tok',
      undefined,
      { responseType: 'text' },
    );
    assert.equal(raw, 'raw-sidecar-text');
    assert.equal(seenHeaders[0].Authorization, 'Bearer tok');
    assert.equal('Content-Type' in seenHeaders[0], false);

    const posted = await sidecarFetch.resilientFetch(
      'https://sheets.googleapis.com/v4/spreadsheets/s1',
      'tok',
      { method: 'POST', body: '{}' },
    );
    assert.deepEqual(posted, { ok: true });
    assert.equal(seenHeaders[1]['Content-Type'], 'application/json');
  });

  it('appends upstream Google error reason on non-standard 4xx and throws SheetsError', async () => {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Invalid values[0]: bad input' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });

    await assert.rejects(
      () => sidecarFetch.resilientFetch('https://sheets.googleapis.com/v4/spreadsheets/s1', 'tok'),
      (err) => {
        assert.ok(err instanceof sidecarFetch.SheetsError);
        assert.equal(err.name, 'SheetsError');
        assert.equal(err.status, 400);
        assert.match(err.message, /Invalid values\[0\]: bad input/);
        assert.deepEqual(err.upstream, { error: { message: 'Invalid values[0]: bad input' } });
        return true;
      },
    );
  });

  it('sidecar readSlots and upsertSlots use shared normalizeStoredTime and asSheetText', async () => {
    let appendedValues = null;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (init?.method === 'POST' && u.includes(':append')) {
        appendedValues = JSON.parse(String(init.body)).values;
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          values: [
            [...sharedSchema.EMPLOYEE_COLUMNS],
            ['2026-04-15', 'Wed', 'work', '7:00 AM', '3:30 PM', '8.5', 'legacy'],
          ],
        }),
        { status: 200 },
      );
    };

    const slots = await readSlots('sheet-1', 'alice', 'tok');
    assert.equal(slots.length, 1);
    assert.equal(slots[0].start, sharedTime.normalizeStoredTime('7:00 AM'));
    assert.equal(slots[0].end, sharedTime.normalizeStoredTime('3:30 PM'));
    assert.equal(slots[0].start, '07:00');
    assert.equal(slots[0].end, '15:30');

    await upsertSlots(
      'sheet-1',
      'alice',
      [{ date: '2026-04-16', slotType: 'work', start: '08:00', end: '16:00', hours: 8, notes: '' }],
      'tok',
    );
    assert.equal(appendedValues[0][3], sharedSchema.asSheetText('08:00'));
    assert.equal(appendedValues[0][4], sharedSchema.asSheetText('16:00'));
  });

  it('sidecar resilientFetch supports abortable backoff sleep, onRetry, and SheetsError on exhaustion', async () => {
    const controller = new AbortController();
    let attempts = 0;

    globalThis.fetch = async () => {
      attempts += 1;
      return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '10' },
      });
    };

    const startedAt = Date.now();
    await assert.rejects(
      () =>
        sidecarFetch.resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          { signal: controller.signal },
          {
            maxRetries: 3,
            maxDelayMs: 10_000,
            maxTotalRetryMs: 15_000,
            onRetry: (info) => {
              assert.equal(info.reason, 'rate-limit');
              assert.equal(info.status, 429);
              setTimeout(() => controller.abort(), 10);
            },
          },
        ),
      (err) => sidecarFetch.isAbortError(err),
    );
    assert.equal(attempts, 1);
    assert.ok(Date.now() - startedAt < 1000);

    const retryEvents = [];
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });

    await assert.rejects(
      () =>
        sidecarFetch.resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          undefined,
          {
            maxRetries: 1,
            baseDelayMs: 100,
            random: () => 0.5,
            sleep: async () => undefined,
            onRetry: (info) => retryEvents.push(info),
          },
        ),
      (err) => err instanceof sidecarFetch.SheetsError && err.status === 503,
    );
    assert.deepEqual(retryEvents, [
      { attempt: 2, maxAttempts: 2, delayMs: 75, reason: 'server-error', status: 503 },
    ]);
  });
});
