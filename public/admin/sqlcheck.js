/* SQL check (Support, admin only): runs a candidate's SQL answer against the question's
 * sample tables, in the staff member's own browser, and shows the result next to the
 * expected output. Nothing runs on the server and nothing is saved.
 *
 * The database is SQLite (sql.js, MIT, /vendor/sqljs/) in a Web Worker: it has no
 * network, and a query that runs longer than 3 seconds is stopped. The sample tables
 * come from the question's sample data (Markdown tables, each under its table name).
 * SQLite is close to, but not the same as, the dialect a candidate may write (MySQL,
 * PostgreSQL), so a difference is a hint for the reviewer, never a mark. */
(function () {
  const TIMEOUT_MS = 3000;
  const MAX_ROWS = 200;

  const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim().replace(/^`|`$/g, ''));
  const isRule = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
  const isRow = (line) => /^\s*\|.*\|\s*$/.test(line);

  /** Markdown → [{ name, cols, rows }]. A table's name is the nearest line above it naming one. */
  function parseTables(md) {
    const lines = String(md || '').split('\n');
    const out = [];
    let name = null;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const label = /^\s*(?:#+\s*)?(?:\*\*)?\s*(?:table\s*[:\-]?\s*)?`?([A-Za-z_][A-Za-z0-9_]*)`?\s*(?:\*\*)?\s*(?:\([^)]*\))?\s*:?\s*(?:\*\*)?\s*$/i.exec(l);
      if (label && !isRow(l)) { name = label[1]; continue; }
      // A header row, then a |---| rule; or, without a rule, the first row is the header.
      const ruled = isRow(l) && i + 1 < lines.length && isRule(lines[i + 1]);
      const bare = !ruled && isRow(l) && !isRule(l);
      if (ruled || bare) {
        const cols = cells(l);
        const rows = [];
        i += ruled ? 2 : 1;
        while (i < lines.length && isRow(lines[i])) { rows.push(cells(lines[i])); i++; }
        i--;
        out.push({ name: name || `t${out.length + 1}`, cols, rows });
        name = null;
      }
    }
    return out;
  }

  const num = (v) => v !== '' && /^-?\d+(\.\d+)?$/.test(v);
  const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const lit = (v) => (/^null$/i.test(v) || v === '' ? 'NULL' : num(v) ? v : `'${v.replace(/'/g, "''")}'`);

  function setupSql(tables) {
    return tables.map((t) => {
      const types = t.cols.map((_, c) => (t.rows.every((r) => r[c] === undefined || /^null$/i.test(r[c]) || r[c] === '' || num(r[c])) ? 'NUMERIC' : 'TEXT'));
      const create = `CREATE TABLE ${ident(t.name)} (${t.cols.map((c, k) => `${ident(c)} ${types[k]}`).join(', ')});`;
      const inserts = t.rows.map((r) => `INSERT INTO ${ident(t.name)} VALUES (${t.cols.map((_, k) => lit(r[k] ?? '')).join(', ')});`);
      return [create, ...inserts].join('\n');
    }).join('\n');
  }

  /** Runs the setup then the answer; resolves to the last result set (or an error). */
  function run(setup, sql) {
    return new Promise((resolve) => {
      let worker;
      try { worker = new Worker('/vendor/sqljs/worker.sql-wasm.js'); }
      catch (e) { resolve({ error: 'This browser could not start the SQL sandbox.' }); return; }
      const timer = setTimeout(() => { worker.terminate(); resolve({ error: `Stopped after ${TIMEOUT_MS / 1000} seconds (the query ran too long).` }); }, TIMEOUT_MS);
      const done = (v) => { clearTimeout(timer); worker.terminate(); resolve(v); };
      worker.onerror = () => done({ error: 'The SQL sandbox failed to load.' });
      worker.onmessage = (e) => {
        const d = e.data || {};
        if (d.error) { done({ error: String(d.error) }); return; }
        if (d.id === 'open') worker.postMessage({ id: 'setup', action: 'exec', sql: setup });
        else if (d.id === 'setup') worker.postMessage({ id: 'answer', action: 'exec', sql });
        else if (d.id === 'answer') {
          const sets = d.results || [];
          const last = sets[sets.length - 1];
          done(last ? { cols: last.columns, rows: last.values.slice(0, MAX_ROWS), more: Math.max(0, last.values.length - MAX_ROWS) } : { cols: [], rows: [], note: 'The query ran but returned no rows or columns.' });
        }
      };
      worker.postMessage({ id: 'open', action: 'open' });
    });
  }

  const norm = (v) => {
    if (v === null || v === undefined) return 'null';
    const s = String(v).trim();
    if (/^null$/i.test(s)) return 'null';
    if (num(s) || typeof v === 'number') { const n = Number(s); return String(Math.round(n * 100) / 100); }
    return s.toLowerCase();
  };

  /** Same rows (as sets, or in order when the answer sorts), ignoring column names and case. */
  function compare(actual, expected, ordered) {
    if (!expected) return null;
    if (actual.cols.length !== expected.cols.length) return { same: false, why: `${actual.cols.length} column(s); expected ${expected.cols.length}.` };
    const a = actual.rows.map((r) => r.map(norm).join('\u0001'));
    const e = expected.rows.map((r) => r.map(norm).join('\u0001'));
    if (a.length !== e.length) return { same: false, why: `${a.length} row(s); expected ${e.length}.` };
    if (ordered) {
      const i = a.findIndex((x, k) => x !== e[k]);
      return i < 0 ? { same: true } : { same: false, why: `Row ${i + 1} differs (the order counts: the answer sorts).` };
    }
    const sa = [...a].sort(), se = [...e].sort();
    const i = sa.findIndex((x, k) => x !== se[k]);
    return i < 0 ? { same: true } : { same: false, why: 'Some rows differ.' };
  }

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const grid = (t) => `<div class="table-wrap"><table class="mini sqlgrid"><thead><tr>${t.cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${t.rows.map((r) => `<tr>${r.map((v) => `<td>${v === null ? '<span class="muted">NULL</span>' : esc(v)}</td>`).join('')}</tr>`).join('') || `<tr><td colspan="${Math.max(1, t.cols.length)}" class="muted">no rows</td></tr>`}</tbody></table></div>`;

  /** Fills `box` with the result for one answer. */
  async function check(box, { sql, sampleData, expectedOutput }) {
    const tables = parseTables(sampleData);
    if (!tables.length) { box.innerHTML = '<p class="muted">This question has no sample tables to run against (Enrich with AI builds them).</p>'; return; }
    if (!String(sql || '').trim()) { box.innerHTML = '<p class="muted">No answer to run.</p>'; return; }
    box.innerHTML = '<p class="muted">Running…</p>';
    const r = await run(setupSql(tables), sql);
    const exp = parseTables(expectedOutput)[0] || null;
    const parts = [`<p class="muted" style="margin:0 0 6px;font-size:12.5px">Run in your browser on SQLite with the sample tables (${tables.map((t) => esc(t.name)).join(', ')}). A hint for the reviewer, not a mark: SQLite differs a little from MySQL and PostgreSQL.</p>`];
    if (r.error) parts.push(`<div class="notice warn">The query failed: ${esc(r.error)}</div>`);
    else {
      const verdict = compare(r, exp, /\border\s+by\b/i.test(sql));
      if (verdict) parts.push(verdict.same ? '<div class="notice ok">Matches the expected output.</div>' : `<div class="notice warn">Differs from the expected output: ${esc(verdict.why)}</div>`);
      parts.push(`<div class="sqlpair"><div><b>Candidate's result</b>${r.note ? `<p class="muted">${esc(r.note)}</p>` : grid(r)}${r.more ? `<p class="muted">… and ${r.more} more row(s)</p>` : ''}</div>${exp ? `<div><b>Expected</b>${grid(exp)}</div>` : ''}</div>`);
    }
    box.innerHTML = parts.join('');
  }

  window.TaloSqlCheck = { check, parseTables, setupSql, compare, run, grid };
})();
