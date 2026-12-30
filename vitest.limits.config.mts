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
        // A whole drive runs here in seconds from one address, far faster than any real
        // one: the per-request ceilings (wrangler.toml [[ratelimits]]) are raised for it.
        ratelimits: {
          RL_IP: { namespace_id: '9001', simple: { limit: 1_000_000, period: 60 } },
          RL_CANDIDATE: { namespace_id: '9002', simple: { limit: 1_000_000, period: 60 } },
          RL_ADMIN: { namespace_id: '9003', simple: { limit: 1_000_000, period: 60 } },
        },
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
    }),
  ],
  test: {
    include: ['test-limits/**/*.test.ts'],
    // One shared database for the whole drive: each step builds on the previous one.
    fileParallelism: false,
  },
});
