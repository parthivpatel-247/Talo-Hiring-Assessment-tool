#!/usr/bin/env node
// npm run test:limits: the Free-plan limits suite, with one narrow retry.
//
// The suite runs long tests in one shared Workers runtime, and the test tool
// (vitest 3 with @cloudflare/vitest-pool-workers 0.8) sometimes loses its own link
// to that runtime: the run stops with 'Timeout calling "onTaskUpdate"' and no test
// failed. It happens when one file runs longer than about 30 seconds, so the files
// are kept well under that (docs-limits.test.ts: the unmeasured cohort is lighter).
// It is a tool problem with no known fix in this version, not a limits problem, so
// only that case is run again (up to 3 runs in all). Any real failure
// (a request over budget, an assertion) fails at once, never retried.
// Remove when the tests move to vitest 4 and @cloudflare/vitest-plugin.
import { spawnSync } from 'node:child_process';

const TOOL_FLAKE = 'Timeout calling "onTaskUpdate"';
const MAX_RUNS = 3;

for (let run = 1; run <= MAX_RUNS; run++) {
  const r = spawnSync('npx', ['vitest', 'run', '-c', 'vitest.limits.config.mts', ...process.argv.slice(2)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? '0' },
  });
  const out = (r.stdout || '') + (r.stderr || '');
  process.stdout.write(out);
  if (r.status === 0) process.exit(0);
  const realFailure = /AssertionError| FAIL |Tests\s+\d+ failed/.test(out);
  if (realFailure || !out.includes(TOOL_FLAKE)) process.exit(r.status ?? 1);
  if (run < MAX_RUNS) console.log(`\ntest-limits: the test tool lost its link to the runtime (${TOOL_FLAKE}); no test failed. Running again (${run + 1} of ${MAX_RUNS}).\n`);
}
console.error(`test-limits: the test tool failed ${MAX_RUNS} times in a row with ${TOOL_FLAKE}.`);
process.exit(1);
