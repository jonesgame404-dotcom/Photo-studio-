import { defineConfig } from 'vitest/config';

// `npm test` runs fast top-level unit/regression suites; scripts/run-suite.mjs selects soak/perf.
const suite = process.env.CBP_SUITE;
const include = suite === 'soak'
  ? ['tests/soak/**/*.test.ts']
  : suite === 'perf'
    ? ['tests/perf/**/*.test.ts']
    : ['tests/*.test.ts'];

export default defineConfig({
  test: {
    include,
    exclude: ['tests/e2e/**', 'node_modules/**', 'dist/**', 'dist-apk/**', '.cache/**', 'android/**'],
    environment: 'node',
    testTimeout: suite ? 180_000 : 45_000,
    hookTimeout: 30_000,
    reporters: ['default'],
    coverage: { enabled: false },
  },
});
