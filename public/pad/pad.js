// Live coding pad (src/lib/pad.ts): one editor shared by the interviewer and the candidate.
// The candidate opens /pad/#<token>; staff open /pad/?pad=<id> while signed in to admin.
// Both poll for changes; an edit goes out half a second after typing stops. Whoever typed
// last holds the pen for 4 seconds, and the other editor is read-only meanwhile.
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const padId = params.get('pad');
  let token = '';
  try { token = location.hash.slice(1) || sessionStorage.getItem('talo-pad') || ''; if (location.hash) { sessionStorage.setItem('talo-pad', token); history.replaceState(null, '', location.pathname); } }
  catch (e) { token = location.hash.slice(1); }
  const STAFF = !!padId;
  const base = STAFF ? `/api/admin/live/pads/${encodeURIComponent(padId)}` : '/api/pad';
  const me = STAFF ? 'interviewer' : 'candidate';
  const other = STAFF ? 'The candidate' : 'The interviewer';
  const ta = $('pad-code');
  const E = window.TaloCodeEditor;
  const LANGS = E.DSA_LANGS;
  let version = -1, lang = 'python', dirty = false, sending = null, timer = 0, closed = false, runServer = false, lastProblem = null;

  async function call(path, opts = {}) {
    const res = await fetch(base + path, {
      ...opts, credentials: 'include', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...(STAFF ? {} : { 'X-Pad-Token': token }) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && !body.conflict) { const e = new Error(body.error || `Request failed (${res.status})`); e.status = res.status; e.body = body; throw e; }
    return body;
  }
  const status = (t, bad) => { $('pad-status').textContent = t; $('pad-status').classList.toggle('bad', !!bad); };
  // The editor's own picker changes the language for both sides.
  const setLang = (l) => { lang = l; E.setLang(ta, l, { choices: LANGS, onPick: (x) => { lang = x; changed(); } }); };

  // Apply the other side's code, keeping the caret where it was.
  function applyRemote(code) {
    if (ta.value === code) return;
    const s = ta.selectionStart, e = ta.selectionEnd, focused = document.activeElement === ta;
    ta.value = code;
    if (focused) ta.setSelectionRange(Math.min(s, code.length), Math.min(e, code.length));
    ta.dispatchEvent(new CustomEvent('input', { detail: 'remote' }));
  }
  function render(s) {
    if (s.lang && s.lang !== lang) setLang(s.lang);
    if (typeof s.code === 'string' && !dirty && !sending) applyRemote(s.code);
    if (typeof s.version === 'number' && (!dirty || s.conflict)) version = s.version;
    closed = !!s.closed;
    runServer = !!s.runServer;
    $('pad-stdin').closest('label').hidden = !runServer; // input only reaches programs run on the server
    const pen = s.pen && s.pen !== me;
    ta.readOnly = closed || !!pen;
    $('pad-pen').textContent = closed ? 'The interviewer ended this pad. It is read-only now.' : pen ? `${other} is typing…` : '';
    if (s.problem !== lastProblem) {
      lastProblem = s.problem;
      $('pad-problem-view').textContent = s.problem || (STAFF ? '' : 'The interviewer will add the problem here.');
      if (STAFF && document.activeElement !== $('pad-problem-edit')) $('pad-problem-edit').value = s.problem || '';
    }
    if (s.output != null) { $('pad-out').textContent = s.output; $('pad-out-by').textContent = s.outputBy ? `· run by the ${s.outputBy}` : ''; }
    $('pad-close').disabled = closed;
    status(closed ? 'Ended' : STAFF ? (s.candidateHere ? 'Connected · the candidate is here' : 'Connected · waiting for the candidate to open the link') : 'Connected');
  }

  async function poll() {
    // While this side is typing it holds the pen: nothing new can arrive, so skip a turn
    // (keeps a candidate inside the per-minute request ceiling).
    if (dirty || sending) { setTimeout(poll, 1000); return; }
    try { render(await call(`/state?v=${version}`)); }
    catch (e) { status(e.status === 401 || e.status === 410 ? e.message : 'Reconnecting…', true); if (e.status === 401 || e.status === 410) { ta.readOnly = true; return; } }
    setTimeout(poll, document.hidden ? 4000 : 1200);
  }

  async function send() {
    clearTimeout(timer); timer = 0;
    if (!dirty || closed) return;
    if (sending) { await sending; return send(); }
    const code = ta.value;
    const body = { baseVersion: version, code, lang };
    if (STAFF) body.problem = $('pad-problem-edit').value;
    sending = call('/edit', { method: 'POST', body: JSON.stringify(body) }).then((r) => {
      if (r.conflict) { dirty = false; render(r); status('Their change came first: your last edit was replaced by theirs.', true); return; }
      version = r.version;
      dirty = ta.value !== code || (STAFF && $('pad-problem-edit').value !== body.problem);
      if (dirty) timer = setTimeout(send, 700);
    }).catch((e) => { status(e.message, true); }).finally(() => { sending = null; });
    await sending;
  }
  function changed() { dirty = true; clearTimeout(timer); timer = setTimeout(send, 700); }
  ta.addEventListener('input', (e) => { if (e.detail !== 'remote') changed(); });

  // Run: on Hevo's code-running server when it's set up; otherwise Python and JavaScript in this browser.
  function runJs(code) {
    return new Promise((resolve) => {
      let w;
      try { w = new Worker('/jsrun/worker.js?v=2'); } catch (e) { resolve('This browser could not start the JavaScript runner.'); return; }
      const nonce = String(Math.random()).slice(2);
      const t = setTimeout(() => { w.terminate(); resolve('Stopped after 5 seconds: the code ran too long.'); }, 5000);
      w.onmessage = (ev) => { const m = ev.data || {}; if (m.nonce !== nonce) return; clearTimeout(t); w.terminate(); resolve(`${m.out || ''}${m.error ? `\n${m.error}` : ''}` || '(no output)'); };
      w.postMessage({ nonce, code });
    });
  }
  function loadPython() {
    if (window.TaloPyCheck) return Promise.resolve();
    return new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = '/pycheck/run.js?v=5'; s.onload = resolve; s.onerror = () => reject(new Error('Could not load Python.')); document.head.appendChild(s); });
  }
  $('pad-run').addEventListener('click', async () => {
    const btn = $('pad-run'); btn.disabled = true;
    try {
      await send();
      if (runServer) {
        $('pad-out').textContent = 'Running on the server…';
        const r = await call('/run', { method: 'POST', body: JSON.stringify({ stdin: $('pad-stdin').value }) });
        $('pad-out').textContent = r.output;
      } else if (lang === 'javascript' || lang === 'python') {
        $('pad-out').textContent = lang === 'python' ? 'Loading Python in this browser (about 13 MB, only the first time)…' : 'Running…';
        let out;
        if (lang === 'javascript') out = await runJs(ta.value);
        else {
          await loadPython();
          const r = await window.TaloPyCheck.run({ code: ta.value, reference: '', tests: [], asMain: true }, () => {});
          const x = r.result || {};
          out = r.error || `${x.loadOut || ''}${x.loadError ? `\n${x.loadError}` : ''}` || '(no output)';
        }
        $('pad-out').textContent = out;
        await call('/output', { method: 'POST', body: JSON.stringify({ output: out }) });
      } else {
        $('pad-out').textContent = `${E.label(lang)} can't be run here yet (Python and JavaScript can). Talk it through instead.`;
      }
    } catch (e) { $('pad-out').textContent = e.message; }
    finally { btn.disabled = false; }
  });

  if (STAFF) {
    $('pad-close').classList.remove('hidden');
    $('pad-problem-edit').classList.remove('hidden');
    $('pad-problem-view').classList.add('hidden');
    $('pad-problem-edit').addEventListener('input', changed);
    $('pad-close').addEventListener('click', async () => {
      if (!confirm('End the pad? The candidate can no longer type. The code is kept with the candidate.')) return;
      await send();
      await call('/close', { method: 'POST', body: '{}' }).catch((e) => status(e.message, true));
    });
  }
  $('pad-who').textContent = STAFF ? 'You are the interviewer' : 'You are the candidate · video stays on your call';
  if (!STAFF && !token) { status('This link is missing its code. Ask the interviewer to send it again.', true); return; }
  setLang('python');
  poll();
  window.addEventListener('beforeunload', () => { if (dirty) send(); });
})();
