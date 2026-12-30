// Checks the Python check (public/pycheck/run.js + public/pycheck/harness.py) with the
// same Pyodide the browser uses, run here in Node. Part of `npm test`.
import { readFileSync, existsSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('..', import.meta.url));
const ctx = { window: {}, console };
vm.runInNewContext(readFileSync(root + 'public/pycheck/run.js', 'utf8'), ctx);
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

// Code quality: clean code scores 5; bug risks, complexity, clarity and style cost marks.
r = run({ code: 'def dedupe(nums):\n    seen = []\n    for n in nums:\n        if n not in seen:\n            seen.append(n)\n    return seen\n', reference: ref, tests: parseTests('[1, 1]'), quality: true });
assert.equal(r.quality.score, 5); assert.equal(r.quality.notes.length, 0);
r = run({ code: 'import os\ndef f(list, acc=[]):\n    unused = 1\n    try:\n        if list == None:\n            return acc\n    except:\n        pass\n    return list\n', reference: '', tests: [], quality: true });
const cats = r.quality.notes.map((n) => n.cat).sort().join(',');
assert.equal(cats, 'bug risk,bug risk,bug risk,clarity,clarity,style');
assert.equal(r.quality.score, 1); // 5 - 3 - 1 - 0.25 = 0.75, to the nearest half
r = run({ code: 'def f(x):\n    return x\n', reference: ref, tests: parseTests('[1]') });
assert.equal(r.quality, undefined); // only when asked

// JSON values for the JavaScript hidden tests: tuples and sets become lists; unsupported values say why.
r = run({ code: 'def f(a, b):\n    return (a, set(b))\n', reference: 'def f(a, b):\n    return (a, set(b))\n', tests: parseTests('[1, 2], [3, 1]\n{"k": 1}, []'), json: true });
assert.equal(r.tests[0].argsJson, '[[1, 2], [3, 1]]'); assert.equal(r.tests[0].expectedJson, '[[1, 2], [1, 3]]');
assert.equal(r.tests[1].argsJson, '[{"k": 1}, []]');
r = run({ code: 'def f(x):\n    return object()\n', reference: 'def f(x):\n    return object()\n', tests: parseTests('1'), json: true });
assert.match(r.tests[0].jsonError, /object/);

// The JavaScript worker's hidden-test mode (public/jsrun/worker.js), with a stand-in worker scope.
async function jsTests(code, tests, refFn) {
  let msg = null;
  const scope = { postMessage: (m) => { msg = m; }, setTimeout, console };
  scope.self = scope;
  vm.runInNewContext(readFileSync(root + 'public/jsrun/worker.js', 'utf8'), scope);
  await scope.onmessage({ data: { nonce: 'n', mode: 'tests', code, tests, refFn } });
  return JSON.parse(msg.result);
}
const jt = (args, exp) => ({ label: args, argsJson: args, expectedJson: exp });
let j = await jsTests('function helper(a) { return a; }\nfunction twoSum(nums, t) { const m = {}; for (let i = 0; i < nums.length; i++) { if (m[t - nums[i]] !== undefined) return [m[t - nums[i]], i]; m[nums[i]] = i; } return null; }',
  [jt('[[2, 7, 11], 9]', '[0, 1]'), jt('[[1, 2], 10]', 'null'), jt('[[3, 3], 6]', '[1, 0]')], 'two_sum');
assert.equal(j.fn, 'twoSum'); assert.equal(j.tests.map((t) => t.status).join(','), 'pass,pass,order');
j = await jsTests('const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;', [jt('[[0.1, 0.2]]', '0.15000000000000002'), jt('[[]]', '0')]);
assert.equal(j.fn, 'avg'); assert.equal(j.tests.map((t) => t.status).join(','), 'pass,fail');
j = await jsTests('function f(x) { console.log(x * 2); }\nfunction g(x) { return x.y.z; }', [jt('[3]', '6')], 'f');
assert.equal(j.tests[0].status, 'printed');
j = await jsTests('function g(x) { return x.y.z; }', [jt('[3]', '6')]);
assert.equal(j.tests[0].status, 'error'); assert.match(j.tests[0].error, /TypeError/);
j = await jsTests('function f( {', [jt('[1]', '1')]);
assert.equal(j.fn, null); assert.match(j.loadError, /SyntaxError/);
j = await jsTests('function f() { return typeof fetch; }', [jt('[]', '"undefined"')]);
assert.equal(j.tests[0].status, 'pass'); // no network inside the worker

// Data questions (notebook style): cells split by "# %%", files in the current folder,
// each cell's printed output and last value, errors with the line, the last output compared.
const nb = (job) => JSON.parse(py.globals.get('talo_notebook')(JSON.stringify(job)));
const files = [{ name: 'sales.csv', text: 'region,revenue\nNorth,120\nSouth,95\nNorth,30\n' }];
let n = nb({ code: 'import csv\n# %%\nrows = list(csv.DictReader(open("sales.csv")))\nlen(rows)\n# %%\nprint(sum(int(r["revenue"]) for r in rows))\n', files,
  reference: 'import csv\nprint(sum(int(r["revenue"]) for r in csv.DictReader(open("sales.csv"))))\n' });
assert.equal(n.cells.length, 3); assert.equal(n.cells[1].show, '3'); assert.equal(n.cells[2].out, '245\n'); assert.equal(n.finalMatch, true);
n = nb({ code: 'x = 1\n# %%\n1/0\n# %%\nprint(2)\n', files });
assert.equal(n.cells.length, 2); assert.match(n.cells[1].error, /ZeroDivisionError.*line 3/);
n = nb({ code: 'open("../../etc/x.csv")\n', files: [{ name: '../evil.csv', text: 'a' }] });
assert.match(n.cells[0].error, /FileNotFoundError/); // a file name never leaves the work folder
// pandas, when scripts/fetch-pandas.mjs has put it in public/vendor/pyodide/.
const lock = JSON.parse(readFileSync(root + 'public/vendor/pyodide/pyodide-lock.json', 'utf8'));
if (existsSync(root + 'public/vendor/pyodide/' + lock.packages.pandas.file_name)) {
  await py.loadPackage(['pandas'], { messageCallback: () => {} });
  n = nb({ code: 'import pandas as pd\ndf = pd.read_csv("sales.csv")\n# %%\ndf.groupby("region")["revenue"].sum()\n', files,
    reference: 'import pandas as pd\npd.read_csv("sales.csv").groupby("region").revenue.sum()\n' });
  assert.match(n.cells[1].show, /North\s+150/); assert.equal(n.finalMatch, true);
  console.log('Notebook with pandas: OK');
} else console.log('Notebook: OK (pandas not fetched: node scripts/fetch-pandas.mjs)');

console.log('Python check: OK');
process.exit(0);
