// Checks the Python check (public/admin/pycheck.js + public/pycheck/harness.py) with the
// same Pyodide the browser uses, run here in Node. Part of `npm test`.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const ctx = { window: {}, console };
vm.runInNewContext(readFileSync(root + 'public/admin/pycheck.js', 'utf8'), ctx);
const { parseTests } = ctx.window.TaloPyCheck;
assert.equal(JSON.stringify(parseTests('[1, 2]\n\n# note\n"a -> b", 2 -> 3\n')), JSON.stringify([{ args: '[1, 2]', expect: null }, { args: '"a -> b", 2', expect: '3' }]));

const { loadPyodide } = await import(root + 'public/vendor/pyodide/pyodide.mjs');
const py = await loadPyodide({ indexURL: root + 'public/vendor/pyodide/', stdout: () => {}, stderr: () => {} });
py.runPython(readFileSync(root + 'public/pycheck/harness.py', 'utf8'));
const talo = py.globals.get('talo_run');
const run = (job) => JSON.parse(talo(JSON.stringify(job)));
const stat = (r) => r.tests.map((t) => t.status).join(',');

const ref = 'def dedupe(x):\n    return list(dict.fromkeys(x))\n';
const tests = parseTests('[1, 2, 2, 3]\n[]\n[3, 3, 1]');

// Right answer, other name, helper function, a stray print and input() at top level.
let r = run({ code: 'def helper(s):\n    return s\n\ndef solve(nums):\n    seen = []\n    for n in nums:\n        if n not in seen: seen.append(n)\n    return helper(seen)\nprint(solve([1,1]))\nx = input()\n', reference: ref, tests });
assert.equal(r.fn, 'solve'); assert.equal(r.refFn, 'dedupe'); assert.equal(stat(r), 'pass,pass,pass');
assert.match(r.loadError, /EOFError/); assert.match(r.loadOut, /\[1\]/);
// Same name as the reference wins over the last function.
r = run({ code: 'def dedupe(x):\n    return sorted(set(x))\n\ndef other(y):\n    return y\n', reference: ref, tests });
assert.equal(r.fn, 'dedupe'); assert.equal(stat(r), 'pass,pass,order');
// Printing instead of returning; order; errors with the line.
r = run({ code: 'def f(x):\n    print(list(dict.fromkeys(x)))\n', reference: ref, tests: parseTests('[1, 2, 2]') });
assert.equal(stat(r), 'printed');
r = run({ code: 'def f(x):\n    return list(set(x))[::-1]\n', reference: ref, tests: parseTests('[1, 2, 3]') });
assert.equal(stat(r), 'order');
r = run({ code: 'def f(x):\n    return x[5]\n', reference: ref, tests: parseTests('[1]') });
assert.equal(stat(r), 'error'); assert.match(r.tests[0].error, /IndexError.*line 2/);
// Mutating the input doesn't change the next call's input.
r = run({ code: 'def f(x):\n    x.append(9)\n    return list(dict.fromkeys(x))[:-1]\n', reference: ref, tests: parseTests('[1, 1]\n[2]') });
assert.equal(stat(r), 'pass,pass');
// Given expected values, floats, bad test lines, no reference.
r = run({ code: 'def avg(a):\n    return sum(a)/len(a)\n', reference: '', tests: parseTests('[0.1, 0.2] -> 0.15000000000000002\n[1] -> 1\n[1, 2\n[2]') });
assert.equal(stat(r), 'pass,pass,badtest,noexpected');
// Class-style answer (LeetCode).
r = run({ code: 'class Solution:\n    def dedupe(self, x):\n        return list(dict.fromkeys(x))\n', reference: ref, tests: parseTests('[2, 2]') });
assert.equal(r.fn, 'Solution.dedupe'); assert.equal(stat(r), 'pass');
// A script with no function: compare printed output.
r = run({ code: 'print(sum([1, 2, 3]))\n', reference: '', tests: [], expectedOutput: '6' });
assert.equal(r.script, true); assert.equal(r.scriptMatch, true);
// Syntax error.
r = run({ code: 'def f(x)\n    return x\n', reference: ref, tests });
assert.equal(r.fn, null); assert.match(r.loadError, /SyntaxError.*line 1/);
// Booleans aren't numbers; big output is cut.
r = run({ code: 'def f(x):\n    print("y" * 100000)\n    return 1\n', reference: 'def g(x):\n    return True\n', tests: parseTests('0') });
assert.equal(stat(r), 'fail'); assert.ok(r.tests[0].out.length <= 4000);

console.log('Python check: OK');
process.exit(0);
