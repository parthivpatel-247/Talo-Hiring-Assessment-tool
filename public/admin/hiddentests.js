/* Hidden tests for JavaScript and SQL answers (staff, Auto-check; see
 * src/routes/admin-codecheck.ts). Like the Python check, everything runs in this browser:
 *  - JavaScript (DSA answers written in JavaScript): the Python model answer is run on
 *    the question's test inputs to get the expected values (public/pycheck), then the
 *    candidate's function is called on the same arguments in the locked-down JavaScript
 *    worker (public/jsrun/worker.js), each in a fresh worker ended after 5 seconds.
 *  - SQL: the candidate's query and the model answer run on the sample tables and on each
 *    hidden dataset (Markdown tables, datasets separated by a line "==="), in the SQLite
 *    sandbox (public/admin/sqlcheck.js); the results must match.
 * Results have the Python check's shape, so TaloPyCheck.render shows them. */
(function () {
  'use strict';
  const RUN_LIMIT_MS = 5000;

  function jsWorker(code, tests, refFn) {
    return new Promise((resolve) => {
      let w;
      try { w = new Worker('/jsrun/worker.js?v=2'); } catch { resolve({ error: 'This browser could not start the JavaScript runner.' }); return; }
      const nonce = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
      const timer = setTimeout(() => { w.terminate(); resolve({ error: `Stopped after ${RUN_LIMIT_MS / 1000} seconds: the answer ran too long (an endless loop?).`, timeout: true }); }, RUN_LIMIT_MS);
      w.onmessage = (e) => {
        const m = e.data || {};
        if (m.nonce !== nonce || m.type !== 'tests') return;
        clearTimeout(timer); w.terminate();
        try { resolve({ result: JSON.parse(m.result) }); } catch { resolve({ error: 'The check returned something unreadable.' }); }
      };
      w.onerror = (e) => { e.preventDefault(); clearTimeout(timer); w.terminate(); resolve({ error: 'The JavaScript check could not start.' }); };
      w.postMessage({ nonce, mode: 'tests', code, tests, refFn });
    });
  }

  /** JavaScript answer → { result: { fn, refFn, tests } } or { error }. */
  async function runJs({ code, reference, testInputs }) {
    const P = window.TaloPyCheck;
    const tests = P.parseTests(testInputs);
    if (!tests.length) return { error: 'This question has no test inputs.' };
    // Expected values from the Python model answer (or the "-> value" written on a line).
    const ref = String(reference || '').trim() || 'def _no_reference(*a):\n    return None\n';
    const r = await P.run({ code: ref, reference: String(reference || ''), tests, json: true });
    if (r.error) return { error: `The model answer could not run: ${r.error}` };
    const x = r.result || {};
    if (!x.fn) return { error: `The model answer could not run: ${x.loadError || 'no function in it'}` };
    const jobs = (x.tests || []).map((t, i) => ({
      label: tests[i] ? tests[i].args : t.args,
      argsJson: t.argsJson,
      expectedJson: t.status === 'error' || t.refError ? null : (t.expectedJson ?? null),
      error: t.status === 'badtest' ? t.error : t.jsonError ? `This test can't be checked in JavaScript: ${t.jsonError}` : (!t.argsJson ? 'This test input could not be read.' : null),
    }));
    return jsWorker(String(code || ''), jobs, x.refFn || null);
  }

  /** "Markdown tables … === … more tables" → the datasets' Markdown. */
  const datasets = (text) => String(text || '').split(/^\s*===+\s*$/m).map((s) => s.trim()).filter(Boolean);
  const rowsText = (t) => (t.error ? `error: ${t.error}` : `${t.rows.length} row${t.rows.length === 1 ? '' : 's'}${t.rows[0] ? `, first: ${t.rows[0].join(' | ')}` : ''}`).slice(0, 200);

  /** SQL answer → { result: { fn, refFn, tests } } or { error }. */
  async function runSql({ sql, reference, sampleData, testInputs, expectedOutput }) {
    const S = window.TaloSqlCheck;
    const sets = [{ label: 'sample tables', md: sampleData }, ...datasets(testInputs).map((md, i) => ({ label: `hidden dataset ${i + 1}`, md }))];
    const refSql = String(reference || '').trim();
    // A question that changes data: compare the tables after each statement, not a result set.
    const dml = S.isDml(refSql || sql);
    const ordered = !dml && /\border\s+by\b/i.test(refSql || sql);
    const res = { kind: 'sql', fn: 'query', refFn: refSql ? 'query' : null, tests: [] };
    for (const [i, d] of sets.entries()) {
      const tables = S.parseTables(d.md);
      if (!tables.length) { res.tests.push({ args: d.label, status: 'badtest', error: 'No tables found in this dataset.' }); continue; }
      const setup = S.setupSql(tables);
      const snap = dml ? { snapshot: tables.map((t) => t.name) } : {};
      const got = await S.run(setup, sql, snap);
      let exp = null;
      if (refSql) {
        exp = await S.run(setup, refSql, snap);
        if (exp.error) { res.tests.push({ args: d.label, status: 'noexpected', refError: exp.error, got: rowsText(got) }); continue; }
      } else if (i === 0 && !dml) exp = S.parseTables(expectedOutput)[0] || null;
      if (got.error) { res.tests.push({ args: d.label, status: 'error', error: got.error, expected: exp ? rowsText(exp) : null }); continue; }
      if (!exp) { res.tests.push({ args: d.label, status: 'noexpected', got: rowsText(got) }); continue; }
      const v = S.compare(got, exp, ordered);
      res.tests.push({ args: d.label, status: v && v.same ? 'pass' : 'fail', got: rowsText(got) + (v && !v.same ? ` (${v.why})` : ''), expected: rowsText(exp) });
    }
    return { result: res };
  }

  window.TaloHiddenTests = { runJs, runSql, datasets };
})();
