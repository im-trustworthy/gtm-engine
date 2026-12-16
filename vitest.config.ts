import { defineConfig } from 'vitest/config';

// Unit-test config. Tests sit next to the code as src/**/*.test.ts and exercise pure logic and mocked
// integrations only (no live Apollo, Supabase, Gmail or Agent SDK calls), so `npm test` is safe to run
// anywhere. The esbuild `build` bundles named entrypoints only, so *.test.ts never ships.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
