// Talo: run a candidate's JavaScript (Run button, code editor) in a Web Worker. This
// file's own headers allow eval but no network at all (public/_headers, /jsrun/*); the
// worker also removes every way to reach the network or start other code before it
// runs the answer, and the page ends it after a few seconds. The Run button gets the
// output only; the hidden-test check (mode 'tests') compares return values.
const post = self.postMessage.bind(self);
const MAX_OUT = 4000;
let out = '';
const fmt = (v) => {
  if (typeof v === 'string') return v;
  try { return v instanceof Error ? `${v.name}: ${v.message}` : JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? `${x}n` : x === undefined ? null : x)) ?? String(v); }
  catch { return String(v); }
};
const write = (...a) => { if (out.length < MAX_OUT) out = (out + a.map(fmt).join(' ') + '\n').slice(0, MAX_OUT); };
const runner = Function; // kept before the lockdown

function lockdown() {
  const chain = [];
  for (let o = self; o; o = Object.getPrototypeOf(o)) chain.push(o);
  for (const n of ['fetch', 'importScripts', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'Worker', 'SharedWorker',
    'BroadcastChannel', 'indexedDB', 'caches', 'Request', 'navigator', 'postMessage', 'onmessage', 'addEventListener', 'Notification', 'FileReaderSync', 'cookieStore']) {
    for (const o of chain) {
      if (!Object.prototype.hasOwnProperty.call(o, n)) continue;
      try { delete o[n]; } catch { /* not deletable */ }
      if (Object.prototype.hasOwnProperty.call(o, n)) { try { Object.defineProperty(o, n, { value: undefined, writable: false, configurable: false }); } catch { /* leave */ } }
    }
  }
}

// Hidden tests (staff, Auto-check): call the answer's function on each test's arguments
// and compare with the expected value. Arguments and expected values arrive as JSON
// (worked out by running the Python model answer), so only plain data crosses over.
const fnNames = (src) => {
  const names = [];
  const re = /(?:^|[\s;}])(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(|(?:^|[\s;}])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/g;
  let m;
  while ((m = re.exec(src))) { const n = m[1] || m[2]; if (!names.includes(n)) names.push(n); }
  return names;
};
const key = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const same = (a, b) => {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (typeof a === 'number' && typeof b === 'number') return a === b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
    return same(ka, kb) && ka.every((k) => same(a[k], b[k]));
  }
  return a === b;
};
const sameItems = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
  && same([...a].map((x) => JSON.stringify(x)).sort(), [...b].map((x) => JSON.stringify(x)).sort());
const short = (v) => { const s = fmt(v === undefined ? null : v); return s.length > 200 ? s.slice(0, 200) + '…' : s; };
async function runTests(code, tests, refFn) {
  const res = { tests: [], fn: null, refFn: refFn || null };
  const names = fnNames(code);
  const pick = names.find((n) => refFn && key(n) === key(refFn.split('.').pop())) || names[names.length - 1];
  let fns;
  try {
    fns = runner('"use strict";\n' + code + '\n;return {' + names.map((n) => `${JSON.stringify(n)}: typeof ${n} === "function" ? ${n} : undefined`).join(', ') + '};')();
  } catch (err) {
    res.loadError = `${(err && err.name) || 'Error'}: ${(err && err.message) || String(err)}`;
    return res;
  }
  res.loadOut = out;
  const f = pick && fns[pick];
  if (typeof f !== 'function') { res.loadError = res.loadError || 'No function found to call'; return res; }
  res.fn = pick;
  for (const t of tests) {
    const row = { args: t.label };
    if (t.error) { res.tests.push({ ...row, status: 'badtest', error: t.error }); continue; }
    out = '';
    let got, err = null;
    try {
      got = f(...JSON.parse(t.argsJson));
      if (got && typeof got.then === 'function') got = await got;
    } catch (e) { err = `${(e && e.name) || 'Error'}: ${(e && e.message) || String(e)}`; }
    row.out = out;
    const known = t.expectedJson != null;
    const exp = known ? JSON.parse(t.expectedJson) : undefined;
    if (known) row.expected = short(exp);
    if (err) { res.tests.push({ ...row, status: 'error', error: err }); continue; }
    row.got = short(got);
    if (!known) row.status = 'noexpected';
    else if (same(got, exp)) row.status = 'pass';
    else if ((got === undefined || got === null) && out.trim() === fmt(exp).trim()) row.status = 'printed';
    else if (sameItems(got, exp)) row.status = 'order';
    else row.status = 'fail';
    res.tests.push(row);
  }
  return res;
}

self.onmessage = async (e) => {
  const { nonce, code, mode, tests, refFn } = e.data || {};
  if (mode === 'tests') {
    self.console = { log: write, info: write, warn: write, error: write, debug: write, table: write, dir: write };
    lockdown();
    let result;
    try { result = await runTests(String(code || ''), Array.isArray(tests) ? tests : [], refFn); }
    catch (err) { result = { tests: [], fn: null, loadError: String((err && err.message) || err) }; }
    post({ nonce, type: 'tests', result: JSON.stringify(result) });
    return;
  }
  const where = (err) => {
    const m = /<anonymous>:(\d+):(\d+)/.exec(String(err && err.stack || ''));
    return m && Number(m[1]) > 3 ? ` (line ${Number(m[1]) - 3})` : '';
  };
  self.console = { log: write, info: write, warn: write, error: write, debug: write, table: write, dir: write };
  lockdown();
  let error = null;
  try {
    const fn = runner('"use strict";\n' + String(code || ''));
    const r = fn();
    if (r && typeof r.then === 'function') await r;
    await new Promise((res) => setTimeout(res, 50)); // let short timers and promises finish
  } catch (err) {
    error = `${(err && err.name) || 'Error'}: ${(err && err.message) || String(err)}${where(err)}`;
  }
  post({ nonce, type: 'result', out, error });
};
