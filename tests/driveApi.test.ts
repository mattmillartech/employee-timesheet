import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readAppPrefs, writeAppPrefs } from '@/lib/driveApi';
import { SheetsApiError } from '@/lib/resilientFetch';

const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function parseMultipartPayload(init: RequestInit | undefined): {
  boundary: string;
  metadata: Record<string, unknown>;
  body: Record<string, unknown>;
} {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const contentType = headers['Content-Type'] ?? headers['content-type'] ?? '';
  const match = /multipart\/related;\s*boundary=([^\s;]+)/i.exec(contentType);
  assert.ok(match, `expected multipart/related Content-Type, got "${contentType}"`);
  const boundary = match[1];
  const raw = String(init?.body ?? '');
  const parts = raw
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const idx = part.indexOf('\r\n\r\n');
      assert.notEqual(idx, -1, 'multipart part missing header/body separator');
      return part.slice(idx + 4).replace(/\r\n$/, '');
    });
  assert.equal(parts.length, 2, `expected 2 multipart parts, got ${parts.length}`);
  return {
    boundary,
    metadata: JSON.parse(parts[0]) as Record<string, unknown>,
    body: JSON.parse(parts[1]) as Record<string, unknown>,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('driveApi prefs', () => {
  it('readAppPrefs returns sheetId in a single files.list request when appProperties.sheetId is present', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      return jsonResponse({
        files: [
          {
            id: 'prefs-file-1',
            name: 'employee-timesheet-prefs.json',
            modifiedTime: '2026-01-01T00:00:00.000Z',
            appProperties: { sheetId: 'sheet-abc' },
          },
        ],
      });
    }) as typeof fetch;

    const result = await readAppPrefs('tok');

    assert.deepEqual(result, {
      prefs: { sheetId: 'sheet-abc' },
      fileId: 'prefs-file-1',
    });
    assert.equal(urls.length, 1);
    const parsedUrl = new URL(urls[0]);
    const fields = parsedUrl.searchParams.get('fields') ?? '';
    assert.match(fields, /\bappProperties\b/);
  });

  it('readAppPrefs falls back to ?alt=media for legacy files without appProperties', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (urls.length === 1) {
        return jsonResponse({
          files: [
            {
              id: 'legacy-file-1',
              name: 'employee-timesheet-prefs.json',
              modifiedTime: '2026-01-01T00:00:00.000Z',
            },
          ],
        });
      }
      return new Response(JSON.stringify({ sheetId: 'legacy-sheet-99' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await readAppPrefs('tok');

    assert.deepEqual(result, {
      prefs: { sheetId: 'legacy-sheet-99' },
      fileId: 'legacy-file-1',
    });
    assert.equal(urls.length, 2);
    assert.match(urls[1], /\/files\/legacy-file-1\?alt=media$/);
  });

  it('readAppPrefs propagates errors from ?alt=media fallback instead of returning empty prefs', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          files: [
            {
              id: 'legacy-file-err',
              name: 'employee-timesheet-prefs.json',
            },
          ],
        });
      }
      return jsonResponse({ error: { message: 'Forbidden' } }, 403);
    }) as typeof fetch;

    await assert.rejects(
      () => readAppPrefs('tok'),
      (err: unknown) => {
        assert.ok(err instanceof SheetsApiError);
        assert.equal(err.status, 403);
        return true;
      },
    );
    assert.equal(calls, 2);
  });

  it('readAppPrefs returns null when no prefs file exists', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return jsonResponse({ files: [] });
    }) as typeof fetch;

    const result = await readAppPrefs('tok');
    assert.equal(result, null);
    assert.equal(calls, 1);
  });

  it('writeAppPrefs mirrors sheetId into appProperties and JSON body on POST create', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({ id: 'created-file-1' });
    }) as typeof fetch;

    const fileId = await writeAppPrefs('tok', { sheetId: 'sheet-create-1' });

    assert.equal(fileId, 'created-file-1');
    assert.equal(capturedInit?.method, 'POST');
    assert.match(capturedUrl, /\/upload\/drive\/v3\/files\?uploadType=multipart&fields=id$/);
    const { metadata, body } = parseMultipartPayload(capturedInit);
    assert.equal(metadata.name, 'employee-timesheet-prefs.json');
    assert.equal(metadata.mimeType, 'application/json');
    assert.deepEqual(metadata.appProperties, { sheetId: 'sheet-create-1' });
    assert.deepEqual(body, { sheetId: 'sheet-create-1' });
  });

  it('writeAppPrefs sends multipart PATCH with appProperties.sheetId and JSON body on update', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return jsonResponse({ id: 'existing-file-1' });
    }) as typeof fetch;

    const fileId = await writeAppPrefs('tok', { sheetId: 'sheet-update-2' }, 'existing-file-1');

    assert.equal(fileId, 'existing-file-1');
    assert.equal(capturedInit?.method, 'PATCH');
    assert.match(capturedUrl, /\/upload\/drive\/v3\/files\/existing-file-1\?uploadType=multipart$/);
    const { metadata, body } = parseMultipartPayload(capturedInit);
    assert.deepEqual(metadata.appProperties, { sheetId: 'sheet-update-2' });
    assert.deepEqual(body, { sheetId: 'sheet-update-2' });
  });

  it('writeAppPrefs clears appProperties.sheetId with null on PATCH when sheetId is omitted', async () => {
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (_input: string | URL, init?: RequestInit) => {
      capturedInit = init;
      return jsonResponse({ id: 'existing-file-1' });
    }) as typeof fetch;

    const fileId = await writeAppPrefs('tok', {}, 'existing-file-1');

    assert.equal(fileId, 'existing-file-1');
    assert.equal(capturedInit?.method, 'PATCH');
    const { metadata, body } = parseMultipartPayload(capturedInit);
    assert.deepEqual(metadata.appProperties, { sheetId: null });
    assert.deepEqual(body, {});
  });
});
