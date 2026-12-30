import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

// Runs tests INSIDE the real Workers runtime (workerd) with a real in-memory
// D1 and R2, driving the actual Worker in src/index.ts. Secrets that live
// outside wrangler.toml are injected here for the test environment only.
export default defineWorkersConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Keeps the runtime's storage connection open during long tests (see the file).
    globalSetup: ['./test/global-setup.ts'],
    // The whole suite runs in parallel in the Workers runtime; a few tests that make many
    // requests take 1–2 s alone but over 5 s when everything runs at once.
    testTimeout: 20_000,
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          // The test runtime bundled with @cloudflare/vitest-pool-workers 0.8 supports dates up to
          // 2025-05-08 and fell back to it anyway (with a warning on every run). Production keeps
          // wrangler.toml's compatibility_date. Moving the tests to the newer runtime means moving
          // to vitest 4 and @cloudflare/vitest-plugin (which drops fetchMock): a separate change.
          compatibilityDate: '2025-05-08',
          // A third database for tests that need one more (a company's Writers team in workspace tests).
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
      },
    },
  },
});
