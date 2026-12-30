/* Talo Python runner. Staff: the Python check in candidate detail (render, check). Candidates:
   "Run on the examples" on the test page (run, parseTests; public/app.js). Runs Python answers
   in the user's own browser: a fresh Web Worker each time
   (public/pycheck/worker.js) loads Python (Pyodide, about 13 MB, cached after the first
   time), removes network access, runs public/pycheck/harness.py and is ended after
   RUN_LIMIT_MS. Nothing runs on the server. The result is a hint, not a mark. */
(function () {
  'use strict';
  const RUN_LIMIT_MS = 5000;
  const NOTEBOOK_LIMIT_MS = 15000; // a data question runs the candidate's notebook and the reference
  const LOAD_LIMIT_MS = 90000;

  /** Test inputs text → [{ args, expect }]. One test per line; "args -> expected" gives the
   *  expected value; empty lines and lines starting with # are skipped. */
  function parseTests(text) {
    return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
      const i = l.lastIndexOf(' -> ');
      return i > 0 ? { args: l.slice(0, i).trim(), expect: l.slice(i + 4).trim() } : { args: l, expect: null };
    });
  }

  function run(job, onStage) {
    return new Promise((resolve) => {
      const w = new Worker('/pycheck/worker.js?v=6', { type: 'module' });
      const limit = job.mode === 'notebook' ? NOTEBOOK_LIMIT_MS : RUN_LIMIT_MS;
      const nonce = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
      const t0 = performance.now();
      let timer = setTimeout(() => done({ error: 'Python did not load in time. Try again.' }), LOAD_LIMIT_MS);
      function done(r) { clearTimeout(timer); w.terminate(); resolve(r); }
      w.onmessage = (e) => {
        const m = e.data || {};
        if (m.nonce !== nonce) return; // only this run's own messages count
        if (m.type === 'ready') {
          clearTimeout(timer);
          if (onStage) onStage('running', Math.round(performance.now() - t0));
          timer = setTimeout(() => done({ error: `Stopped after ${limit / 1000} seconds: the answer ran too long (an endless loop?).`, timeout: true }), limit);
        } else if (m.type === 'result') {
          try { done({ result: JSON.parse(m.result) }); } catch { done({ error: 'The check returned something unreadable.' }); }
        } else if (m.type === 'error') done({ error: m.message });
      };
      w.onerror = (e) => { e.preventDefault(); done({ error: 'The Python check could not start' + (e.message ? `: ${e.message}` : '.') }); };
      w.postMessage({ nonce, job });
    });
  }

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const LABEL = {
    pass: ['ok', 'Matches'], printed: ['ok', 'Printed the right answer (didn’t return it)'], order: ['warn', 'Same items, different order'],
    fail: ['bad', 'Different'], error: ['bad', 'Error'], noexpected: ['', 'Ran (nothing to compare with)'], badtest: ['warn', 'Test input problem'],
  };

  /** Staff only: the rough code quality score and its notes (harness.py _quality). */
  function qualityHtml(q) {
    const notes = q.notes || [];
    return `<details class="pyquality"><summary>Code quality <b>${esc(q.score)}/5</b>${notes.length ? ` · ${notes.length} note${notes.length === 1 ? '' : 's'}` : ' · no notes'}</summary>${notes.length
      ? `<ul>${notes.map((n) => `<li><span class="pystat ${n.cat === 'bug risk' ? 'bad' : n.cat === 'complexity' ? 'warn' : ''}">${esc(n.cat)}</span> ${esc(n.msg)}${n.line ? ` <span class="muted">(line ${esc(n.line)})</span>` : ''}</li>`).join('')}</ul>`
      : ''}<p class="muted" style="font-size:11.5px;margin:4px 0 0">Read from the code, not run: bug risks cost 1, complexity 0.75, clarity 0.5, style 0.25. A guide for the reviewer, not a mark.</p></details>`;
  }

  function render(r) {
    if (r.error) return `<div class="notice warn">${esc(r.error)}</div>`;
    const x = r.result || {};
    const parts = [];
    if (x.loadError && !x.fn) parts.push(`<div class="notice warn">The answer doesn’t run: ${esc(x.loadError)}</div>`);
    else if (x.loadError) parts.push(`<p class="muted" style="font-size:12.5px;margin:0 0 6px">Running the answer once stopped with ${esc(x.loadError)}; its function was still tested.</p>`);
    if (x.script) {
      if (x.scriptMatch === true) parts.push('<div class="notice ok">No function; what it printed matches the expected output.</div>');
      else if (x.scriptMatch === false) parts.push('<div class="notice warn">No function; what it printed differs from the expected output.</div>');
      else if (!x.loadError) parts.push('<p class="muted" style="font-size:12.5px;margin:0">No function to test; this is what it printed.</p>');
      if (x.loadOut) parts.push(`<pre class="softpre pyout">${esc(x.loadOut)}</pre>`);
      return parts.join('');
    }
    if (x.quality) parts.push(qualityHtml(x.quality));
    if (!x.fn) return parts.join('') || '<p class="muted">Nothing to run.</p>';
    const tests = x.tests || [];
    if (!tests.length) {
      parts.push(`<p class="muted" style="font-size:12.5px;margin:0">Found <code>${esc(x.fn)}</code>. This question has no test inputs yet: add them in the Question bank, or run Enrich all.</p>`);
      return parts.join('');
    }
    const passed = tests.filter((t) => t.status === 'pass' || t.status === 'printed').length;
    const cmp = x.kind === 'sql' ? (x.refFn ? 'the model answer’s query' : 'the expected output') : x.refFn ? `the model answer (<code>${esc(x.refFn)}</code>)` : 'the expected values';
    parts.push(`<div class="notice ${passed === tests.length ? 'ok' : 'warn'}">${passed} of ${tests.length} tests match ${cmp}.${x.kind === 'sql' ? '' : ` Tested <code>${esc(x.fn)}</code>.`}</div>`);
    if (x.refError) parts.push(`<p class="muted" style="font-size:12.5px;margin:4px 0">The model answer itself stops with ${esc(x.refError)}; check the question.</p>`);
    parts.push('<table class="pytests"><thead><tr><th>Input</th><th>Expected</th><th>Got</th><th></th></tr></thead><tbody>' + tests.map((t) => {
      const [cls, label] = LABEL[t.status] || ['', t.status];
      const got = t.status === 'error' || t.status === 'badtest' ? `<span class="pyerr">${esc(t.error)}</span>` : `<code>${esc(t.got)}</code>`;
      const out = t.out ? `<div class="pyprinted">printed: ${esc(t.out.trim().slice(0, 300))}</div>` : '';
      const exp = t.expected != null ? `<code>${esc(t.expected)}</code>` : `<span class="muted">${t.refError ? 'model answer: ' + esc(t.refError) : '—'}</span>`;
      return `<tr><td><code>${esc(t.args)}</code></td><td>${exp}</td><td>${got}${out}</td><td><span class="pystat ${cls}">${esc(label)}</span></td></tr>`;
    }).join('') + '</tbody></table>');
    return parts.join('');
  }

  /** Run and show the result in `box`. */
  async function check(box, { code, reference, testInputs, expectedOutput, quality }) {
    box.innerHTML = '<p class="muted" style="font-size:12.5px;margin:6px 0">Loading Python in this browser (about 13 MB the first time)…</p>';
    const r = await run({ code, reference, tests: parseTests(testInputs), expectedOutput, quality: !!quality }, (stage) => {
      if (stage === 'running') box.innerHTML = '<p class="muted" style="font-size:12.5px;margin:6px 0">Running the tests…</p>';
    });
    box.innerHTML = render(r) + '<p class="muted" style="font-size:11.5px;margin:6px 0 0">Ran in this browser, with no network. A hint for marking, not a mark.</p>';
    return r;
  }

  /* ---------- data questions (notebook style; src/lib/notebook.ts) ---------- */
  /** One notebook's cells, as the candidate sees them: each cell's printed output and value. */
  function cellsHtml(cells) {
    return (cells || []).map((c, i) => `<div class="nbcell"><div class="nbcell-n">[${i + 1}]</div><div class="nbcell-body">${
      c.out ? `<pre class="nbout">${esc(c.out)}</pre>` : ''}${c.show != null ? `<pre class="nbshow">${esc(c.show)}</pre>` : ''}${
      c.error ? `<pre class="nberr">${esc(c.error)}</pre>` : ''}${!c.out && c.show == null && !c.error ? '<span class="muted">(no output)</span>' : ''}</div></div>`).join('');
  }
  /** Runs a notebook (and the reference, for staff) on the question's data files. */
  function notebook({ code, reference, files }, onStage) {
    return run({ mode: 'notebook', code, reference: reference || '', files: files || [] }, onStage);
  }
  function renderNotebook(r, staff) {
    if (r.error) return `<div class="notice warn">${esc(r.error)}</div>`;
    const x = r.result || {};
    if (!staff) return cellsHtml(x.cells);
    const verdict = x.finalMatch === true ? '<span class="pystat ok">Last output matches the reference</span>'
      : x.finalMatch === false ? '<span class="pystat bad">Last output differs from the reference</span>' : '';
    return `${verdict ? `<p style="margin:4px 0 8px">${verdict}</p>` : ''}<div class="nbpair"><div><h4>Candidate</h4>${cellsHtml(x.cells)}</div>${
      x.refCells ? `<div><h4>Reference</h4>${cellsHtml(x.refCells)}</div>` : ''}</div>`;
  }
  /** Staff: the answer page's "Run the notebook". */
  async function checkNotebook(box, { code, reference, files }) {
    box.innerHTML = '<p class="muted" style="font-size:12.5px;margin:6px 0">Loading Python and pandas in this browser (about 22 MB the first time)…</p>';
    const r = await notebook({ code, reference, files }, (stage) => {
      if (stage === 'running') box.innerHTML = '<p class="muted" style="font-size:12.5px;margin:6px 0">Running both notebooks…</p>';
    });
    box.innerHTML = renderNotebook(r, true) + '<p class="muted" style="font-size:11.5px;margin:6px 0 0">Ran in this browser, with no network. A hint for marking, not a mark.</p>';
    return r;
  }

  window.TaloPyCheck = { parseTests, run, render, check, qualityHtml, notebook, renderNotebook, checkNotebook };
})();
