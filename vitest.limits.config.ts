import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

// Free-plan budget check (npm run test:limits). Runs a whole 100-candidate drive
// through the writers site in one shared database, so storage is NOT isolated
// per test here: each step builds on the previous one.
export default defineWorkersConfig({
  test: {
    include: ['test-limits/**/*.test.ts'],
    // Keeps the runtime's connections open during long steps (see the file).
    globalSetup: ['./test/global-setup.ts'],
    poolOptions: {
      workers: {
        isolatedStorage: false,
        singleWorker: true,
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          // The test runtime bundled with @cloudflare/vitest-pool-workers 0.8 supports dates up to
          // 2025-05-08 and fell back to it anyway (with a warning on every run). Production keeps
          // wrangler.toml's compatibility_date. Moving the tests to the newer runtime means moving
          // to vitest 4 and @cloudflare/vitest-plugin (which drops fetchMock): a separate change.
          compatibilityDate: '2025-05-08',
          bindings: {
            ADMIN_EMAIL: 'admin@test.local',
            ADMIN_PASSWORD: 'test-admin-pass',
            PANEL_EMAIL: 'panel@test.local',
            PANEL_PASSWORD: 'test-panel-pass',
            SESSION_SECRET: 'test-session-secret-0123456789abcdef',
            OPENAI_API_KEY: 'test-openai-key',
            OPENAI_MODEL: 'gpt-4o-mini',
            COLLEGES: 'College A',
          },
        },
      },
    },
  },
});
