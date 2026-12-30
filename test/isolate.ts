import { beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { resetEnsureCache } from '../src/lib/db';
import { resetAuthSchemaCache } from '../src/lib/auth';

/**
 * Every test starts from empty databases (vitest.config.mts, setupFiles). The Cloudflare
 * plugin for vitest 4 keeps storage between the tests of a file, so this drops every
 * table of every bound D1 database first, as the old per-test storage did.
 */
beforeEach(async () => {
  resetEnsureCache();
  resetAuthSchemaCache();
  // D1 bindings by name (DB, DB_WRITERS, DB_CW_TEST…): other bindings are RPC proxies that
  // answer any property, so they can't be told apart by shape.
  const all = env as unknown as Record<string, unknown>;
  const dbs = Object.keys(all).filter((k) => /^DB(_|$)/.test(k) && all[k]).map((k) => all[k] as D1Database);
  for (const db of new Set(dbs)) {
    for (let round = 0; round < 5; round++) { // tables other tables point at go once those are gone
      const t = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'").all<{ name: string }>()).results ?? [];
      if (!t.length) break;
      for (const { name } of t) await db.prepare(`DROP TABLE IF EXISTS "${name}"`).run().catch(() => {});
    }
  }
});
