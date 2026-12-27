#!/usr/bin/env node
// Keeps the staging site's settings identical to production's.
//
// Wrangler does not copy [vars] into an environment, so wrangler.toml holds a second
// copy under [env.staging.vars]. This script writes that copy from the top-level
// [vars] (between the "staging vars" marker lines), so the two never drift:
//
//   node scripts/staging-config.mjs          rewrite the staging copy from [vars]
//   node scripts/staging-config.mjs --check  fail if they differ (run by npm test)
//
// Only key = value lines are copied (comments stay in [vars]).
import fs from 'node:fs';

const FILE = new URL('../wrangler.toml', import.meta.url);
const BEGIN = '# ---- staging vars: generated from [vars] by scripts/staging-config.mjs; do not edit ----';
const END = '# ---- end of staging vars ----';

const text = fs.readFileSync(FILE, 'utf8');
const lines = text.split('\n');

// Top-level [vars]: from the "[vars]" line to the next table header.
const start = lines.findIndex((l) => l.trim() === '[vars]');
if (start < 0) fail('no [vars] table in wrangler.toml');
const vars = [];
for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
  if (/^\s*[A-Z][A-Z0-9_]*\s*=/.test(lines[i])) vars.push(lines[i].trim());
}

const b = lines.indexOf(BEGIN);
const e = lines.indexOf(END);
if (b < 0 || e < b) fail('the staging vars markers are missing from wrangler.toml');
const current = lines.slice(b + 1, e).filter((l) => l.trim()).map((l) => l.trim());

if (process.argv.includes('--check')) {
  if (current.join('\n') !== vars.join('\n')) {
    const missing = vars.filter((v) => !current.includes(v));
    const extra = current.filter((v) => !vars.includes(v));
    fail(`staging vars differ from [vars]${missing.length ? `; missing or changed: ${missing.join(' | ')}` : ''}${extra.length ? `; not in [vars]: ${extra.join(' | ')}` : ''}. Run: node scripts/staging-config.mjs`);
  }
  console.log(`staging-config: ${vars.length} settings match production`);
} else {
  const out = [...lines.slice(0, b + 1), ...vars, ...lines.slice(e)].join('\n');
  if (out !== text) fs.writeFileSync(FILE, out);
  console.log(`staging-config: wrote ${vars.length} settings into [env.staging.vars]`);
}

function fail(msg) {
  console.error('staging-config: ' + msg);
  process.exit(1);
}
