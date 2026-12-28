// Talo: run a candidate's JavaScript (Run button, code editor) in a Web Worker. This
// file's own headers allow eval but no network at all (public/_headers, /jsrun/*); the
// worker also removes every way to reach the network or start other code before it
// runs the answer, and the page ends it after a few seconds. Output only: no marking.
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

self.onmessage = async (e) => {
  const { nonce, code } = e.data || {};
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
