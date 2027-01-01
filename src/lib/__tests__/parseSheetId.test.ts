import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSheetId, verifySheetAccess } from '../sheetsApi';

describe('parseSheetId', () => {
  it('extracts sheet ID from standard and multi-account Google Sheets URLs', () => {
    expect(
      parseSheetId(
        'https://docs.google.com/spreadsheets/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit#gid=0',
      ),
    ).toBe('1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms');

    expect(
      parseSheetId(
        'https://docs.google.com/spreadsheets/u/1/d/abc_123-XYZ/view?usp=sharing',
      ),
    ).toBe('abc_123-XYZ');
  });

  it('accepts raw sheet IDs with surrounding whitespace', () => {
    expect(parseSheetId('  1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms  ')).toBe(
      '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms',
    );
  });

  it('returns null for empty or invalid values', () => {
    expect(parseSheetId('')).toBeNull();
    expect(parseSheetId('   ')).toBeNull();
    expect(parseSheetId('https://example.com/not-a-sheet')).toBeNull();
    expect(parseSheetId('has spaces in id')).toBeNull();
  });
});

describe('verifySheetAccess', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('succeeds when Google Sheets metadata endpoint returns 200', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ spreadsheetId: 'sheet-ok' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(verifySheetAccess('sheet-ok', 'tok')).resolves.toBeUndefined();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain(
      '/spreadsheets/sheet-ok?fields=spreadsheetId',
    );
  });

  it('throws when the sheet is inaccessible (403)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: 403, message: 'The caller does not have permission' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await expect(verifySheetAccess('private-sheet', 'tok')).rejects.toThrow();
  });
});
