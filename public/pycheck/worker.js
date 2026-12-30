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
  const harness = await (await fetch('/pycheck/harness.py?v=5')).text();
  const py = await loadPyodide({ indexURL: '/vendor/pyodide/', stdout: () => {}, stderr: () => {} });
  py.runPython(harness);
  return py;
})();

self.onmessage = async (e) => {
  if (nonce) return; // one run per worker
  nonce = String(e.data && e.data.nonce);
  const jobObj = (e.data && e.data.job) || {};
  const job = JSON.stringify(jobObj);
  let run;
  try {
    const py = await ready;
    // Data questions (notebook style) need pandas: loaded from this site, before the lockdown.
    if (jobObj.mode === 'notebook' && /\b(pandas|numpy)\b/.test(`${jobObj.code || ''}\n${jobObj.reference || ''}`)) {
      try { await py.loadPackage(['pandas'], { messageCallback: () => {}, errorCallback: () => {} }); py.runPython('import pandas'); } // imported now: it takes seconds
      catch { post({ nonce, type: 'error', message: 'pandas is not set up on this site yet, so this can\u2019t run. Please tell the coordinator. (Staff: node scripts/fetch-pandas.mjs, then deploy.)' }); return; }
    }
    run = py.globals.get(jobObj.mode === 'notebook' ? 'talo_notebook' : 'talo_run');
  } catch (err) { post({ nonce, type: 'error', message: 'Python did not load: ' + (err && err.message || err) }); return; }
  lockdown();
  post({ nonce, type: 'ready' });
  try {
    const out = run(job);
    post({ nonce, type: 'result', result: String(out) });
  } catch (err) {
    post({ nonce, type: 'error', message: String((err && err.message) || err).split('\n').slice(-3).join('\n') });
  }
};
