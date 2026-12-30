#!/usr/bin/env node
// Puts pandas (and what it needs) next to the vendored Pyodide, for data questions
// (src/lib/notebook.ts). Run once, then commit public/vendor/pyodide/*.whl and deploy.
//
//   node scripts/fetch-pandas.mjs                      from Pyodide's official CDN
//   node scripts/fetch-pandas.mjs --from ~/Downloads/pyodide   from an unpacked Pyodide
//        release (github.com/pyodide/pyodide/releases, pyodide-<version>.tar.bz2)
//
// Every file is checked against the SHA-256 in public/vendor/pyodide/pyodide-lock.json,
// so only the exact files that lock names are kept.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PYODIDE_VERSION = '314.0.8'; // the version in public/vendor/pyodide/pyodide.mjs
const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'vendor', 'pyodide');
const lock = JSON.parse(readFileSync(join(dir, 'pyodide-lock.json'), 'utf8'));
const mjs = readFileSync(join(dir, 'pyodide.mjs'), 'utf8');
if (!mjs.includes(`"${PYODIDE_VERSION}"`)) { console.error(`public/vendor/pyodide is not Pyodide ${PYODIDE_VERSION}: update PYODIDE_VERSION in this script.`); process.exit(1); }

const want = [];
(function add(name) {
  const p = lock.packages[name];
  if (!p) throw new Error(`${name} is not in pyodide-lock.json`);
  if (want.some((w) => w.name === name)) return;
  want.push({ name, file: p.file_name, sha256: p.sha256 });
  p.depends.forEach(add);
})('pandas');

const fromIdx = process.argv.indexOf('--from');
const from = fromIdx > 0 ? process.argv[fromIdx + 1] : null;
const base = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
let failed = 0;
for (const w of want) {
  const target = join(dir, w.file);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  if (existsSync(target) && sha(readFileSync(target)) === w.sha256) { console.log(`ok   ${w.file} (already here)`); continue; }
  try {
    let bytes;
    if (from) bytes = readFileSync(join(from.replace(/^~/, process.env.HOME || '~'), w.file));
    else {
      const res = await fetch(base + w.file);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      bytes = Buffer.from(await res.arrayBuffer());
    }
    if (sha(bytes) !== w.sha256) throw new Error('its SHA-256 does not match the lock file');
    writeFileSync(target, bytes);
    console.log(`ok   ${w.file} (${(bytes.length / 1e6).toFixed(1)} MB)`);
  } catch (e) { failed++; console.error(`FAIL ${w.file}: ${e.message}`); }
}
if (failed) { console.error(`\n${failed} file(s) missing. Try --from with an unpacked Pyodide ${PYODIDE_VERSION} release.`); process.exit(1); }
console.log('\npandas is ready. Check it: node scripts/check-pycheck.mjs, then commit public/vendor/pyodide/*.whl and deploy.');
