import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';

// Runs tests INSIDE the real Workers runtime (workerd) with a real in-memory D1,
// driving the actual Worker in src/index.ts, at wrangler.toml's compatibility date.
// Secrets that live outside wrangler.toml are injected here for the tests only.
// Outbound requests are mocked with test/fetch-mock.ts.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
          d1Databases: ['DB_CW_TEST'],
        bindings: {
            ADMIN_EMAIL: 'admin@test.local',
            ADMIN_PASSWORD: 'test-admin-pass',
            PANEL_EMAIL: 'panel@test.local',
            PANEL_PASSWORD: 'test-panel-pass',
            SESSION_SECRET: 'test-session-secret-0123456789abcdef',
            OPENAI_API_KEY: 'test-openai-key',
            OPENAI_MODEL: 'gpt-4o-mini',
            COLLEGES: 'College Name 1,College Name 2,College Name 3,College Name 4',
        },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/isolate.ts'],
    // A few tests that make many requests take 1–2 s alone but over 5 s when everything runs at once.
    testTimeout: 20_000,
  },
});
