import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'evals/test/**/*.test.ts', 'scripts/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', 'apps/web/e2e/**'],
    // PGlite boots a real Postgres in-process; give the first test in each file room to start it. 60 s, not 20: a test
    // that takes 3-5 s alone took over 20 s with the whole suite on a busy machine or a one-CPU deploy gate (FLK-1, -5,
    // -6, -12, -13, -18). Nothing here asserts speed through this limit: the speed tests time themselves.
    testTimeout: 60_000,
    // and the API suites boot Postgres, Better Auth and Nest before the first test
    hookTimeout: 60_000,
  },
});
