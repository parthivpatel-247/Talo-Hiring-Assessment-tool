import { env } from 'cloudflare:test';

/** The limits files share one database (isolatedStorage is off so each step builds on
 *  the last): start each file from an empty one. */
export async function wipeDb(): Promise<void> {
  const t = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
  for (const { name } of t.results ?? []) await env.DB.prepare(`DROP TABLE IF EXISTS "${name}"`).run();
}
