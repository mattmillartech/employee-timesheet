import { build } from 'esbuild';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webTestDir = path.join(rootDir, 'tests');
const sidecarDir = path.join(rootDir, 'sidecar');

const webTestFiles = readdirSync(webTestDir)
  .filter((f) => f.endsWith('.test.ts'))
  .map((f) => path.join(webTestDir, f));

const sidecarTestFiles = ['.', 'lib', 'test'].flatMap((dir) =>
  readdirSync(path.join(sidecarDir, dir))
    .filter((f) => f.endsWith('.test.js'))
    .map((f) => path.join(sidecarDir, dir, f)),
);

const outDir = mkdtempSync(path.join(tmpdir(), 'employee-timesheet-tests-'));

try {
  await build({
    entryPoints: webTestFiles,
    outdir: outDir,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outExtension: { '.js': '.mjs' },
    alias: {
      '@': path.join(rootDir, 'src'),
    },
    define: {
      'import.meta.env': '{}',
    },
    external: ['node:*'],
  });

  const builtWebTests = readdirSync(outDir)
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => path.join(outDir, f));

  const res = spawnSync(
    process.execPath,
    ['--test', ...builtWebTests, ...sidecarTestFiles],
    { stdio: 'inherit', cwd: rootDir },
  );

  process.exitCode = res.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
