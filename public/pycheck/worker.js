// Talo Python check worker: loads Python (Pyodide), then takes away every way to reach
// the network or start other code BEFORE it runs a candidate's answer. The admin page
// starts a fresh worker for each run and ends it after a few seconds.
import { loadPyodide } from '/vendor/pyodide/pyodide.mjs';

const post = self.postMessage.bind(self); // kept before any candidate code runs
let nonce = null;

function lockdown() {
  const chain = [];
  for (let o = self; o; o = Object.getPrototypeOf(o)) chain.push(o);
  const names = ['fetch', 'importScripts', 'XMLHttpRequest', 'WebSocket', 'WebTransport', 'EventSource', 'Worker', 'SharedWorker',
    'BroadcastChannel', 'indexedDB', 'caches', 'Request', 'navigator', 'close', 'postMessage', 'onmessage', 'addEventListener',
    'Notification', 'FileReaderSync', 'reportError', 'cookieStore'];
  for (const n of names) {
    for (const o of chain) {
      if (!Object.prototype.hasOwnProperty.call(o, n)) continue;
      try { delete o[n]; } catch { /* not deletable */ }
      if (Object.prototype.hasOwnProperty.call(o, n)) {
        try { Object.defineProperty(o, n, { value: undefined, writable: false, configurable: false }); } catch { /* leave */ }
      }
    }
  }
}

const ready = (async () => {
  const harness = await (await fetch('/pycheck/harness.py?v=1')).text();
  const py = await loadPyodide({ indexURL: '/vendor/pyodide/', stdout: () => {}, stderr: () => {} });
  py.runPython(harness);
  return py.globals.get('talo_run');
})();

self.onmessage = async (e) => {
  if (nonce) return; // one run per worker
  nonce = String(e.data && e.data.nonce);
  const job = JSON.stringify((e.data && e.data.job) || {});
  let run;
  try { run = await ready; } catch (err) { post({ nonce, type: 'error', message: 'Python did not load: ' + (err && err.message || err) }); return; }
  lockdown();
  post({ nonce, type: 'ready' });
  try {
    const out = run(job);
    post({ nonce, type: 'result', result: String(out) });
  } catch (err) {
    post({ nonce, type: 'error', message: String((err && err.message) || err).split('\n').slice(-3).join('\n') });
  }
};
