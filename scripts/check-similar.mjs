// Checks the similar-answers comparison (public/admin/similar.js). Part of `npm test`.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const ctx = { window: {}, btoa, atob };
vm.runInNewContext(readFileSync(new URL('../public/admin/similar.js', import.meta.url), 'utf8'), ctx);
const { run, shingles } = ctx.window.TaloSimilar;

const textbook = (name, extra = '') => `def ${name}(nums, target):\n    seen = {}\n    for i, x in enumerate(nums):\n        if target - x in seen:\n            return [seen[target - x], i]\n        seen[x] = i\n    return []${extra}`;
const own = [
  'def two_sum(arr, t):\n    for i in range(len(arr)):\n        for j in range(i + 1, len(arr)):\n            if arr[i] + arr[j] == t:\n                return [i, j]\n    return None',
  'def f(a, k):\n    a2 = sorted(enumerate(a), key=lambda p: p[1])\n    lo, hi = 0, len(a2) - 1\n    while lo < hi:\n        s = a2[lo][1] + a2[hi][1]\n        if s == k: return [a2[lo][0], a2[hi][0]]\n        if s < k: lo += 1\n        else: hi -= 1',
  'def pairs(values, goal):\n    index = {}\n    for pos in range(len(values)):\n        need = goal - values[pos]\n        if need in index:\n            print(index[need], pos)\n        index[values[pos]] = pos',
];
// c1 and c2: the same code with renamed variables and a comment; c3: copied exactly by c4 and c5.
const copyA = textbook('solve');
const copyB = '# my answer\n' + copyA.replace(/seen/g, 'memo').replace(/nums/g, 'arr').replace(/solve/g, 'twoSum');
const dup = own[1];
const data = {
  questions: [{ id: 'q1', category: 'dsa', part: 1, prompt: 'Two sum' }, { id: 'q2', category: 'scenario', part: 1, prompt: 'Explain' }],
  answers: [
    { c: 'c1', q: 'q1', t: copyA }, { c: 'c2', q: 'q1', t: copyB },
    { c: 'c3', q: 'q1', t: dup }, { c: 'c4', q: 'q1', t: dup }, { c: 'c5', q: 'q1', t: dup.replace(/\n/g, '\n\n') },
    { c: 'c6', q: 'q1', t: own[0] }, { c: 'c7', q: 'q1', t: own[2] },
    { c: 'c8', q: 'q1', t: 'return x' }, // too short to judge
    { c: 'c1', q: 'q2', t: 'I would first look at the slow query log to find which statements take the longest, then check whether the right indexes exist on the columns used in the where clause and joins, and test again with explain.' },
    { c: 'c2', q: 'q2', t: 'Customers complain about slow reports, so I would talk to them first, reproduce the issue on a copy of the data, measure each step of the pipeline and fix the slowest one before anything else is changed.' },
  ],
};
const { rows } = run(data, { min: 0.6 });
const key = (r) => r.members.slice().sort().join('+');
const found = rows.map(key);
assert.ok(found.includes('c3+c4+c5'), 'identical copies grouped: ' + found);
assert.ok(found.includes('c1+c2'), 'renamed copy found: ' + found);
const renamed = rows.find((r) => key(r) === 'c1+c2');
assert.ok(renamed.score > 0.85, 'renamed copy scores high: ' + renamed.score);
assert.ok(!found.some((k) => /c6|c7|c8/.test(k)), 'independent answers not flagged: ' + found);
assert.ok(!rows.some((r) => r.q === 'q2'), 'different prose not flagged');
assert.equal(shingles('return x', 'dsa'), null);

// Many students writing the standard brute force with their own names: not copying.
const brute = (v, t) => `def f(${v}, ${t}):\n    for i in range(len(${v})):\n        for j in range(i + 1, len(${v})):\n            if ${v}[i] + ${v}[j] == ${t}:\n                return [i, j]\n    return []`;
const names = ['nums', 'arr', 'a', 'values', 'lst', 'data', 'xs', 'items', 'numbers', 'l', 'p', 'q'];
const crowd = names.map((v, i) => ({ c: `b${i}`, q: 'q1', t: brute(v, ['t', 'target', 'k', 'goal'][i % 4]) }));
// ...and one unusual answer copied with names changed.
const rare = own[1], rareCopy = own[1].replace(/a2/g, 'pairs_sorted').replace(/\blo\b/g, 'left').replace(/\bhi\b/g, 'right');
const r2 = run({ questions: data.questions, answers: [...crowd, { c: 'x1', q: 'q1', t: rare }, { c: 'x2', q: 'q1', t: rareCopy }, { c: 'x3', q: 'q1', t: own[2] }] }, { min: 0.6 }).rows.map(key);
assert.equal(JSON.stringify(r2), JSON.stringify(['x1+x2']), 'only the copied unusual answer: ' + r2);
// Past drives: this drive's fingerprints are made; a later drive's renamed copy of an unusual answer matches one, a different answer doesn't.
const { signature, sigSimilarity } = ctx.window.TaloSimilar;
const drive1 = run({ questions: data.questions, answers: [...crowd, { c: 'x1', q: 'q1', t: rare }, { c: 'x3', q: 'q1', t: own[2] }] }, { min: 0.6 });
const p1 = drive1.prints.find((p) => p.c === 'x1');
assert.ok(p1 && /^[A-Za-z0-9+/]{342}==$/.test(p1.sig), 'fingerprint made: ' + (p1 && p1.sig));
assert.ok(!drive1.prints.some((p) => /^b/.test(p.c)), 'the standard brute force is too common to fingerprint');
const past = drive1.prints.map((p) => ({ q: p.q, sig: p.sig, label: 'IIT · 2026-12', at: '2026-12-01' }));
const drive2 = run({ questions: data.questions, answers: [...crowd, { c: 'y1', q: 'q1', t: rareCopy }, { c: 'y2', q: 'q1', t: own[0] }], past }, { min: 0.6 });
const pastRows = drive2.rows.filter((r) => r.past);
assert.equal(JSON.stringify(pastRows.map((r) => r.members[0])), JSON.stringify(['y1']), 'renamed copy of a past answer found: ' + JSON.stringify(pastRows));
assert.equal(pastRows[0].past.label, 'IIT · 2026-12');
assert.equal(sigSimilarity(signature(['a', 'b', 'c']), signature(['a', 'b', 'c'])), 1);
assert.ok(sigSimilarity(signature(['a', 'b', 'c', 'd']), signature(['w', 'x', 'y', 'z'])) < 0.2);

console.log('Similar answers OK.');
