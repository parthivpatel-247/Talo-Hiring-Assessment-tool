// Builds runner/setup.sh: ONE script that sets up Hevo's code-running server on a fresh
// Ubuntu VM, with the files of runner/ inside it (so nothing else has to be copied).
//   node scripts/runner-setup.mjs          rewrite runner/setup.sh
//   node scripts/runner-setup.mjs --check  fail if it is out of date (run by npm test)
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'runner');
const files = ['docker-compose.yml', 'Caddyfile', 'install-languages.sh', 'smoke-test.sh', '.env.example'];
const embed = files.map((f) => {
  const body = readFileSync(join(dir, f), 'utf8');
  if (body.includes('TALO_EOF')) throw new Error(`${f} contains the heredoc marker`);
  return `cat > ${f} <<'TALO_EOF'\n${body.endsWith('\n') ? body : body + '\n'}TALO_EOF`;
}).join('\n');
const head = readFileSync(join(dir, 'setup.head.sh'), 'utf8');
const out = head.replace('# @@FILES@@', embed);
if (process.argv.includes('--check')) {
  if (readFileSync(join(dir, 'setup.sh'), 'utf8') !== out) { console.error('runner/setup.sh is out of date: run node scripts/runner-setup.mjs'); process.exit(1); }
  console.log('runner/setup.sh is up to date.');
} else { writeFileSync(join(dir, 'setup.sh'), out, { mode: 0o755 }); console.log('Wrote runner/setup.sh'); }
