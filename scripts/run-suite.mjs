#!/usr/bin/env node
/** Cross-platform runner for the longer Vitest suites (`soak` | `perf`) without extra env deps. */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './toolchain.mjs';

const suite = process.argv[2];
if (suite !== 'soak' && suite !== 'perf') {
  process.stderr.write('Usage: node scripts/run-suite.mjs <soak|perf> [extra vitest args...]\n');
  process.exit(2);
}
const vitestBin = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const r = spawnSync(process.execPath, [vitestBin, 'run', ...process.argv.slice(3)], {
  cwd: REPO_ROOT,
  env: { ...process.env, CBP_SUITE: suite },
  stdio: 'inherit',
});
process.exit(r.status ?? (r.error ? 1 : 0));
