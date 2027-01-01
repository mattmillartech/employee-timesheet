import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as sharedFetch from '../shared/resilientFetch.mjs';
import * as sharedSchema from '../shared/sheetsSchema.mjs';
import * as sharedTime from '../shared/timeUtils.mjs';
import * as webFetch from '@/lib/resilientFetch';
import * as webConstants from '@/lib/constants';
import * as webSlugify from '@/lib/slugify';
import * as webTime from '@/lib/timeUtils';
import { slotToRowDerived } from '@/lib/sheetsApi';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('shared ESM primitives (frontend integration)', () => {
  it('re-exports shared constants, helpers, and time primitives from src/lib/', () => {
    assert.equal(webConstants.SHEETS_API_BASE, sharedSchema.SHEETS_API_BASE);
    assert.equal(webConstants.CONFIG_TAB_NAME, sharedSchema.CONFIG_TAB_NAME);
    assert.equal(webConstants.EMPLOYEE_COLUMNS, sharedSchema.EMPLOYEE_COLUMNS);
    assert.equal(webConstants.CONFIG_COLUMNS, sharedSchema.CONFIG_COLUMNS);
    assert.equal(webConstants.DAY_ABBREVIATIONS, sharedSchema.DAY_ABBREVIATIONS);
    assert.equal(webConstants.TAB_NAME_RE, sharedSchema.TAB_NAME_RE);
    assert.equal(webSlugify.TAB_NAME_RE, sharedSchema.TAB_NAME_RE);

    assert.equal(webTime.HHMM_RE, sharedTime.HHMM_RE);
    assert.equal(webTime.normalizeStoredTime, sharedTime.normalizeStoredTime);

    assert.equal(webFetch.parseRetryAfterMs, sharedFetch.parseRetryAfterMs);
    assert.equal(webFetch.formatFriendlyErrorMessage, sharedFetch.formatFriendlyErrorMessage);
    assert.equal(webFetch.isAbortError, sharedFetch.isAbortError);
    assert.equal(webFetch.formatRetryStatus, sharedFetch.formatRetryStatus);
    assert.equal(webFetch.DEFAULT_TIMEOUT_MS, sharedFetch.DEFAULT_TIMEOUT_MS);
    assert.equal(webFetch.DEFAULT_MAX_RETRIES, sharedFetch.DEFAULT_MAX_RETRIES);
  });

  it('asSheetText prefixes non-empty strings and leaves empty strings empty', () => {
    assert.equal(sharedSchema.asSheetText('07:00'), "'07:00");
    assert.equal(sharedSchema.asSheetText(''), '');
    const row = slotToRowDerived({
      date: '2026-04-15',
      slotType: 'work',
      start: '07:00',
      end: '15:30',
      hours: 8.5,
      notes: '',
    });
    assert.equal(row[3], "'07:00");
    assert.equal(row[4], "'15:30");
  });

  it('encodeRange encodes tab and cell range', () => {
    assert.equal(sharedSchema.encodeRange('alice', 'A:G'), 'alice!A%3AG');
    assert.equal(sharedSchema.encodeRange('_Config', 'A1:E1'), '_Config!A1%3AE1');
  });

  it('normalizeStoredTime normalizes legacy sheet time formats and passes through unrecognized strings', () => {
    assert.equal(sharedTime.normalizeStoredTime(''), '');
    assert.equal(sharedTime.normalizeStoredTime('07:00'), '07:00');
    assert.equal(sharedTime.normalizeStoredTime('7:00'), '07:00');
    assert.equal(sharedTime.normalizeStoredTime('0:00'), '00:00');
    assert.equal(sharedTime.normalizeStoredTime('7:00 AM'), '07:00');
    assert.equal(sharedTime.normalizeStoredTime('2:15 PM'), '14:15');
    assert.equal(sharedTime.normalizeStoredTime('12:00 AM'), '00:00');
    assert.equal(sharedTime.normalizeStoredTime('12:00 PM'), '12:00');
    assert.equal(sharedTime.normalizeStoredTime('25:00'), '25:00');
    assert.equal(sharedTime.normalizeStoredTime('not-a-time'), 'not-a-time');
  });

  it('omits Content-Type on bodyless GET, sets it when body is present, and supports responseType=text', async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ saved: true }), { status: 200 });
      }
      return new Response('plain-text-body', { status: 200 });
    }) as typeof fetch;

    const text = await webFetch.resilientFetch<string>(
      'https://sheets.googleapis.com/v4/spreadsheets/s1',
      'tok',
      undefined,
      { responseType: 'text' },
    );
    assert.equal(text, 'plain-text-body');
    assert.equal(seenHeaders[0]?.['Authorization'], 'Bearer tok');
    assert.equal('Content-Type' in (seenHeaders[0] ?? {}), false);

    const posted = await webFetch.resilientFetch<{ saved: boolean }>(
      'https://sheets.googleapis.com/v4/spreadsheets/s1',
      'tok',
      { method: 'POST', body: '{}' },
    );
    assert.deepEqual(posted, { saved: true });
    assert.equal(seenHeaders[1]?.['Content-Type'], 'application/json');
  });

  it('appends upstream Google error reason on non-standard 4xx and throws SheetsApiError', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: 'Unable to parse range: BadTab!A:G' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => webFetch.resilientFetch('https://sheets.googleapis.com/v4/spreadsheets/s1', 'tok'),
      (err: unknown) => {
        assert.ok(err instanceof webFetch.SheetsApiError);
        assert.equal(err.name, 'SheetsApiError');
        assert.equal(err.status, 400);
        assert.match(err.message, /Unable to parse range: BadTab!A:G/);
        assert.deepEqual(err.upstream, { error: { message: 'Unable to parse range: BadTab!A:G' } });
        return true;
      },
    );
  });

  it('formatRetryStatus formats all retry reasons and isAbortError identifies AbortError instances', () => {
    assert.equal(
      webFetch.formatRetryStatus({ attempt: 2, maxAttempts: 4, delayMs: 2500, reason: 'rate-limit', status: 429 }),
      'Google Sheets is busy — retrying (attempt 2 of 4) in 3s…',
    );
    assert.equal(
      webFetch.formatRetryStatus({ attempt: 3, maxAttempts: 4, delayMs: 100, reason: 'server-error', status: 503 }, 'Google Drive'),
      'Google Drive is temporarily unavailable — retrying (attempt 3 of 4) in 1s…',
    );
    assert.equal(
      webFetch.formatRetryStatus({ attempt: 2, maxAttempts: 4, delayMs: 1000, reason: 'timeout' }),
      'Request to Google Sheets timed out — retrying (attempt 2 of 4) in 1s…',
    );
    assert.equal(
      webFetch.formatRetryStatus({ attempt: 4, maxAttempts: 4, delayMs: 4000, reason: 'network' }),
      'Connection to Google Sheets was interrupted — retrying (attempt 4 of 4) in 4s…',
    );

    const err = new Error('aborted');
    err.name = 'AbortError';
    assert.equal(webFetch.isAbortError(err), true);
    assert.equal(webFetch.isAbortError(new DOMException('aborted', 'AbortError')), true);
    assert.equal(webFetch.isAbortError(new Error('other')), false);
    assert.equal(webFetch.isAbortError(null), false);
  });

  it('does not fire onRetry when retry sleep budget is exhausted or signal is already aborted', async () => {
    const events: webFetch.RetryInfo[] = [];
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { message: 'Quota' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '10' },
      })) as typeof fetch;

    await assert.rejects(
      () =>
        webFetch.resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          undefined,
          {
            maxRetries: 3,
            maxDelayMs: 10_000,
            maxTotalRetryMs: 1_000,
            sleep: async () => undefined,
            onRetry: (info) => events.push(info),
          },
        ),
      (err: unknown) => err instanceof webFetch.SheetsApiError && err.status === 429,
    );
    assert.equal(events.length, 0);

    const controller = new AbortController();
    globalThis.fetch = (async () => {
      controller.abort();
      return new Response(JSON.stringify({ error: { message: 'Unavailable' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        webFetch.resilientFetch(
          'https://sheets.googleapis.com/v4/spreadsheets/s1',
          'tok',
          { signal: controller.signal },
          {
            maxRetries: 3,
            sleep: async () => undefined,
            onRetry: (info) => events.push(info),
          },
        ),
      (err: unknown) => webFetch.isAbortError(err),
    );
    assert.equal(events.length, 0);
  });
});
