import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('theme tokens production CSS build', () => {
  it('emits light defaults in :root, dark overrides inside prefers-color-scheme: dark, and print rules', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'employee-timesheet-css-'));
    try {
      const viteBin = path.resolve('node_modules/vite/bin/vite.js');
      const res = spawnSync(
        process.execPath,
        [viteBin, 'build', '--outDir', outDir, '--logLevel', 'error'],
        { encoding: 'utf8' },
      );
      assert.equal(res.status, 0, `vite build failed: ${res.stderr || res.stdout}`);

      const assetsDir = path.join(outDir, 'assets');
      const cssFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.css'));
      assert.ok(cssFiles.length > 0, 'expected at least one built CSS asset');

      const css = cssFiles
        .map((f) => fs.readFileSync(path.join(assetsDir, f), 'utf8'))
        .join('\n');

      assert.match(
        css,
        /:root\{[^}]*--color-bg:\s*#f7f3ec/i,
        'expected light --color-bg (#f7f3ec) in :root',
      );
      assert.match(
        css,
        /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{[^}]*:root\{[^}]*--color-bg:\s*#16140f/i,
        'expected dark --color-bg (#16140f) inside @media (prefers-color-scheme: dark)',
      );
      assert.ok(css.includes('@media print'), 'expected @media print rules to be preserved');
      assert.ok(css.includes('.no-print'), 'expected .no-print rule to be preserved');
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
