/* Live interviews (Support): candidates, hiring roles, the case bank and the AI prompts.
 * Uses admin.js's helpers: $, api, svg, escapeHtml, setNotice, IS_MANAGER, TEAM_ROLE.
 * Everything from the server is text: it is escaped before it goes into the page. */
(function () {
  'use strict';
  const S = { meta: null, cases: [], openId: null, editId: null, c: null, cOpen: null, cEdit: null };
  const CAT_LABEL = { incident: 'Incident', database: 'Database', connectivity: 'Connectivity', 'api-cloud': 'API and cloud', 'code-reading': 'Code reading', escalation: 'Escalation', sql: 'SQL', python: 'Python' };
  const LEVEL_LABEL = { associate: 'Associate', senior: 'Senior' };
  const DIFF_LABEL = { easy: 'Easy', moderate: 'Moderate', tough: 'Tough' };
  const KIND_LABEL = { log: 'Log', code: 'Code', json: 'JSON', text: 'Text' };
  const esc = (s) => escapeHtml(s == null ? '' : String(s));
  const canEdit = () => !!(S.meta && S.meta.canEdit);

  /* Case text: paragraphs, **bold**, _italic_, `code` and "- " lists. Never raw HTML. */
  function inline(s) {
    return esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/(^|[\s(])_([^_]+)_(?=$|[\s).,;:!?])/g, '$1<i>$2</i>');
  }
  function md(text) {
    const blocks = String(text || '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/).filter(Boolean);
    return blocks.map((b) => {
      const lines = b.split('\n');
      if (lines.every((l) => /^[-*] /.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`;
      return `<p>${lines.map(inline).join('<br>')}</p>`;
    }).join('');
  }
  const opts = (map, list, sel, all) => (all ? `<option value="">${all}</option>` : '') + list.map((v) => `<option value="${esc(v)}"${v === sel ? ' selected' : ''}>${esc(map[v] || v)}</option>`).join('');

  async function load() {
    try {
      const [meta, list] = await Promise.all([api('/api/admin/live'), api('/api/admin/live/cases')]);
      S.meta = meta; S.cases = list.cases || [];
      fillFilters();
      renderStats(); renderRoles(); renderTable(); loadPrompts();
    } catch (e) { setNotice('live-status', e.message, 'warn'); }
    loadCands();
  }

  function fillFilters() {
    const m = S.meta;
    const keep = (id) => ($(id) ? $(id).value : '');
    const lv = keep('live-f-level'), ct = keep('live-f-cat'), df = keep('live-f-diff');
    $('live-f-level').innerHTML = opts(LEVEL_LABEL, m.levels, lv, 'All');
    $('live-f-cat').innerHTML = opts(CAT_LABEL, m.categories, ct, 'All');
    $('live-f-diff').innerHTML = opts(DIFF_LABEL, m.difficulties, df, 'All');
    $('le-level').innerHTML = opts(LEVEL_LABEL, m.levels, 'associate');
    $('le-cat').innerHTML = opts(CAT_LABEL, m.categories, 'sql');
    $('le-diff').innerHTML = opts(DIFF_LABEL, m.difficulties, 'moderate');
  }

  function renderStats() {
    const c = S.meta.counts;
    const tile = (n, l, icon, col) => `<div class="stat"><div class="top"><div class="ic" style="background:${col}22;color:${col}">${svg(icon, 18)}</div></div><div class="n">${n}</div><div class="l">${l}</div></div>`;
    const blocked = S.meta.roles.filter((r) => r.blueprint.some((s) => !s.cases)).length;
    $('live-stats').innerHTML =
      tile(S.meta.roles.length, 'Hiring roles', 'users', '#6d5ef0') +
      tile(c.byLevel.associate || 0, 'Active associate cases', 'list', '#2f5fd0') +
      tile(c.byLevel.senior || 0, 'Active senior cases', 'list', '#0f8a43') +
      tile(blocked ? `${blocked}` : '0', blocked ? 'Roles with an empty slot' : 'Every slot can be filled', blocked ? 'ban' : 'check', blocked ? '#ca3b30' : '#0f8a43');
  }

  function renderRoles() {
    const roles = S.meta.roles;
    if (!roles.length) {
      $('live-roles').innerHTML = `<p class="muted" style="margin:0">No hiring roles yet. ${canEdit() ? 'Use <b>Import bank file</b> above to bring in the Associate and Senior CXE roles with their cases.' : 'Ask a manager to import the bank file.'}</p>`;
      return;
    }
    $('live-roles').innerHTML = roles.map((r) => `
      <div class="live-role" data-role="${esc(r.slug)}">
        <h3>${esc(r.title)}</h3>
        <div class="meta">${esc(r.role)} · ${esc(LEVEL_LABEL[r.level] || r.level)} · ${r.duration_minutes} minutes for ${r.blueprint.length} cases · prefers ${esc(r.difficulty.map((d) => DIFF_LABEL[d] || d).join(' and ') || 'any difficulty')}</div>
        <div class="live-slots">${r.blueprint.map((s, i) => `<span class="live-slot${s.cases ? '' : ' empty'}"><b>Slot ${i + 1}</b> · ${esc(s.categories.map((c) => CAT_LABEL[c] || c).join(' or '))}${s.weight && s.weight !== 1 ? ` · weight ${s.weight}` : ''} · ${s.cases ? `${s.cases} active case${s.cases === 1 ? '' : 's'}` : 'no active case: add one'}</span>`).join('')}</div>
        <details${r.profile ? '' : ' open'}>
          <summary>What we check at this level</summary>
          ${canEdit() ? `
            <textarea id="lr-profile-${esc(r.slug)}" aria-label="What we check for ${esc(r.title)}">${esc(r.profile)}</textarea>
            <div class="row">
              <label>Clock <input type="number" min="5" max="120" id="lr-min-${esc(r.slug)}" value="${r.duration_minutes}" /> minutes</label>
              <span>Prefer:</span>${['easy', 'moderate', 'tough'].map((d) => `<label><input type="checkbox" data-diff="${d}" ${r.difficulty.includes(d) ? 'checked' : ''}/> ${DIFF_LABEL[d]}</label>`).join('')}
              <button class="primary sm" type="button" data-save-role="${esc(r.slug)}">Save role</button>
            </div>
            <div class="notice hidden" id="lr-status-${esc(r.slug)}"></div>`
          : `<div class="live-md" style="margin-top:8px">${md(r.profile) || '<p class="muted">Not written yet.</p>'}</div>`}
        </details>
      </div>`).join('');
    $('live-roles').querySelectorAll('[data-save-role]').forEach((b) => b.addEventListener('click', () => saveRole(b.dataset.saveRole)));
  }

  async function saveRole(slug) {
    const box = document.querySelector(`.live-role[data-role="${CSS.escape(slug)}"]`);
    const difficulty = [...box.querySelectorAll('[data-diff]')].filter((x) => x.checked).map((x) => x.dataset.diff);
    try {
      await api(`/api/admin/live/roles/${encodeURIComponent(slug)}`, { method: 'PUT', body: JSON.stringify({ profile: $(`lr-profile-${slug}`).value, duration_minutes: Number($(`lr-min-${slug}`).value), difficulty }) });
      setNotice(`lr-status-${slug}`, 'Saved.', 'ok');
      const meta = await api('/api/admin/live'); S.meta = meta; renderStats();
    } catch (e) { setNotice(`lr-status-${slug}`, e.message, 'warn'); }
  }

  function filtered() {
    const lv = $('live-f-level').value, ct = $('live-f-cat').value, df = $('live-f-diff').value, st = $('live-f-status').value;
    const q = $('live-search').value.trim().toLowerCase();
    return S.cases.filter((c) => (!lv || c.level === lv) && (!ct || c.category === ct) && (!df || c.difficulty === df) && (!st || c.status === st)
      && (!q || c.title.toLowerCase().includes(q) || c.slug.includes(q) || (c.tags || []).some((t) => t.includes(q))));
  }

  function renderTable() {
    const tb = document.querySelector('#live-table tbody');
    const rows = filtered();
    if (!S.cases.length) { tb.innerHTML = `<tr><td colspan="6" class="empty">No cases yet. ${canEdit() ? 'Import the bank file, or add a case.' : 'Ask a manager to import the bank file.'}</td></tr>`; return; }
    if (!rows.length) { tb.innerHTML = '<tr><td colspan="6" class="empty">No case matches these filters.</td></tr>'; return; }
    tb.innerHTML = rows.map((c) => `
      <tr data-case="${esc(c.id)}" class="${c.id === S.openId ? 'on' : ''}" tabindex="0">
        <td><span>${esc(c.title)}</span><span class="sub">${esc(c.slug)} · v${c.version}</span></td>
        <td>${esc(LEVEL_LABEL[c.level] || c.level)}</td>
        <td>${esc(CAT_LABEL[c.category] || c.category)}</td>
        <td>${esc(DIFF_LABEL[c.difficulty] || c.difficulty)}</td>
        <td class="tnum">${c.used_count}</td>
        <td>${c.status === 'active' ? '<span class="pill ok">Active</span>' : '<span class="pill muted">Retired</span>'}</td>
      </tr>`).join('');
    tb.querySelectorAll('tr[data-case]').forEach((tr) => {
      tr.addEventListener('click', () => openCase(tr.dataset.case));
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') openCase(tr.dataset.case); });
    });
  }
  ['live-f-level', 'live-f-cat', 'live-f-diff', 'live-f-status'].forEach((id) => $(id).addEventListener('change', renderTable));
  $('live-search').addEventListener('input', renderTable);

  async function openCase(id) {
    try {
      const { case: c } = await api(`/api/admin/live/cases/${encodeURIComponent(id)}`);
      S.openId = id; renderTable();
      $('live-editor-card').classList.add('hidden');
      $('live-case-title').textContent = c.title;
      $('live-case-actions').innerHTML = (canEdit() ? `<button class="secondary sm" type="button" id="lc-edit">Edit</button>
        <button class="secondary sm" type="button" id="lc-status">${c.status === 'active' ? 'Retire' : 'Restore'}</button>` : '') + '<button class="secondary sm" type="button" id="lc-close">Close</button>';
      $('live-case-body').innerHTML = `
        <div class="meta muted" style="font-size:12.5px">${esc(LEVEL_LABEL[c.level])} · ${esc(CAT_LABEL[c.category] || c.category)} · ${esc(DIFF_LABEL[c.difficulty] || c.difficulty)} · about ${c.time_hint_min} minutes · version ${c.version} · ${c.status === 'active' ? 'active' : 'retired'} · used ${c.used_count} time${c.used_count === 1 ? '' : 's'}</div>
        ${c.tags.length ? `<div class="live-tags" style="margin-top:8px">${c.tags.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
        <div class="live-sec"><h4>Scenario</h4><div class="live-md">${md(c.body_md)}</div></div>
        <div class="live-sec"><h4>Exhibits</h4>${c.exhibits.map((x) => `<figure class="live-ex" style="margin:0 0 10px"><figcaption class="cap"><b>${esc(x.label)}</b><span>${esc(x.caption)}</span><span class="muted" style="margin-left:auto">${esc(KIND_LABEL[x.kind] || x.kind)}</span></figcaption><pre>${esc(x.content)}</pre></figure>`).join('')}</div>
        <div class="live-sec"><h4>The ask</h4><div class="live-md">${md(c.ask_md)}</div></div>
        <div class="live-sec live-staff"><h4>Rubric (interviewers only)</h4><ol class="live-rubric">${c.rubric.map((r) => `<li>${esc(r.label)} <span class="muted">(0 to ${r.max})</span></li>`).join('')}</ol></div>
        <div class="live-sec live-staff"><h4>What a strong response reaches</h4><div class="live-md">${md(c.strong_md)}</div></div>
        <div class="live-sec live-staff"><h4>Red flags</h4><div class="live-md">${md(c.red_flags_md)}</div></div>`;
      $('live-case-card').classList.remove('hidden');
      $('lc-close').addEventListener('click', () => { $('live-case-card').classList.add('hidden'); S.openId = null; renderTable(); });
      if (canEdit()) {
        $('lc-edit').addEventListener('click', () => openEditor(c));
        $('lc-status').addEventListener('click', () => setStatus(c));
      }
      $('live-case-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { setNotice('live-status', e.message, 'warn'); }
  }

  async function setStatus(c) {
    const to = c.status === 'active' ? 'retired' : 'active';
    if (to === 'retired' && !confirm(`Retire "${c.title}"? It is never drawn again until you restore it. Tests already issued keep their copy.`)) return;
    try {
      await api(`/api/admin/live/cases/${encodeURIComponent(c.id)}/status`, { method: 'POST', body: JSON.stringify({ status: to }) });
      await reload(); openCase(c.id);
    } catch (e) { setNotice('live-status', e.message, 'warn'); }
  }

  async function reload() {
    const [meta, list] = await Promise.all([api('/api/admin/live'), api('/api/admin/live/cases')]);
    S.meta = meta; S.cases = list.cases || [];
    renderStats(); renderRoles(); renderTable();
  }

  /* ---- Editor ---- */
  function exhibitRow(x = {}) {
    return `<div class="live-ed-item" data-ex>
      <div class="two">
        <div><label class="field">Label</label><input type="text" data-k="label" maxlength="40" value="${esc(x.label || '')}" placeholder="Exhibit A" /></div>
        <div><label class="field">Caption</label><input type="text" data-k="caption" maxlength="120" value="${esc(x.caption || '')}" placeholder="connector.log, source src_48812" /></div>
        <div><label class="field">Kind</label><select data-k="kind">${opts(KIND_LABEL, ['log', 'code', 'json', 'text'], x.kind || 'log')}</select></div>
        <button type="button" class="secondary sm" data-remove>Remove</button>
      </div>
      <textarea data-k="content" aria-label="Exhibit content">${esc(x.content || '')}</textarea>
    </div>`;
  }
  function rubricRow(r = {}) {
    return `<div class="live-ed-item" data-rub>
      <div class="rub">
        <div><label class="field">Criterion</label><input type="text" data-k="label" maxlength="200" value="${esc(r.label || '')}" placeholder="Establishes blast radius before making any change" /></div>
        <div><label class="field">Top mark</label><input type="number" data-k="max" min="1" max="5" value="${r.max || 3}" /></div>
        <button type="button" class="secondary sm" data-remove>Remove</button>
      </div>
      <input type="hidden" data-k="id" value="${esc(r.id || '')}" />
    </div>`;
  }
  function wireRemove() {
    document.querySelectorAll('#le-exhibits [data-remove], #le-rubric [data-remove]').forEach((b) => { b.onclick = () => b.closest('.live-ed-item').remove(); });
  }
  function openEditor(c) {
    S.editId = c ? c.id : null;
    $('live-editor-title').textContent = c ? `Edit: ${c.title}` : 'New case';
    $('le-level').value = c ? c.level : ($('live-f-level').value || 'associate');
    $('le-cat').value = c ? c.category : ($('live-f-cat').value || 'sql');
    $('le-diff').value = c ? c.difficulty : 'moderate';
    $('le-hint').value = c ? c.time_hint_min : 10;
    $('le-title').value = c ? c.title : '';
    $('le-tags').value = c ? c.tags.join(', ') : '';
    $('le-body').value = c ? c.body_md : '';
    $('le-ask').value = c ? c.ask_md : '';
    $('le-strong').value = c ? c.strong_md : '';
    $('le-red').value = c ? c.red_flags_md : '';
    $('le-exhibits').innerHTML = (c ? c.exhibits : [{}]).map(exhibitRow).join('');
    $('le-rubric').innerHTML = (c ? c.rubric : [{}, {}, {}]).map(rubricRow).join('');
    wireRemove();
    $('le-status').classList.add('hidden');
    $('live-case-card').classList.add('hidden');
    $('live-editor-card').classList.remove('hidden');
    $('live-editor-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => $('le-title').focus(), 300);
  }
  $('le-add-ex').addEventListener('click', () => {
    if (document.querySelectorAll('#le-exhibits [data-ex]').length >= 4) { setNotice('le-status', 'A case has at most 4 exhibits.', 'warn'); return; }
    $('le-exhibits').insertAdjacentHTML('beforeend', exhibitRow()); wireRemove();
  });
  $('le-add-rub').addEventListener('click', () => {
    if (document.querySelectorAll('#le-rubric [data-rub]').length >= 5) { setNotice('le-status', 'A rubric has at most 5 criteria.', 'warn'); return; }
    $('le-rubric').insertAdjacentHTML('beforeend', rubricRow()); wireRemove();
  });
  $('le-cancel').addEventListener('click', () => { $('live-editor-card').classList.add('hidden'); if (S.editId) openCase(S.editId); });
  $('le-save').addEventListener('click', async () => {
    const read = (el) => Object.fromEntries([...el.querySelectorAll('[data-k]')].map((i) => [i.dataset.k, i.type === 'number' ? Number(i.value) : i.value]));
    const body = {
      level: $('le-level').value, category: $('le-cat').value, difficulty: $('le-diff').value, time_hint_min: Number($('le-hint').value),
      title: $('le-title').value, tags: $('le-tags').value, body_md: $('le-body').value, ask_md: $('le-ask').value,
      exhibits: [...document.querySelectorAll('#le-exhibits [data-ex]')].map(read),
      rubric: [...document.querySelectorAll('#le-rubric [data-rub]')].map(read).map((r) => ({ ...r, id: r.id || undefined })),
      strong_md: $('le-strong').value, red_flags_md: $('le-red').value,
    };
    const btn = $('le-save'); btn.disabled = true;
    try {
      const r = S.editId
        ? await api(`/api/admin/live/cases/${encodeURIComponent(S.editId)}`, { method: 'PUT', body: JSON.stringify(body) })
        : await api('/api/admin/live/cases', { method: 'POST', body: JSON.stringify(body) });
      const id = S.editId || r.id;
      $('live-editor-card').classList.add('hidden');
      await reload();
      await openCase(id);
    } catch (e) { setNotice('le-status', e.message, 'warn'); }
    finally { btn.disabled = false; }
  });
  $('live-new-btn').addEventListener('click', () => openEditor(null));

  /* ---- Import ---- */
  $('live-import-btn').addEventListener('click', () => $('live-import-file').click());
  $('live-import-file').addEventListener('change', async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = '';
    if (!f) return;
    if (f.size > 4 * 1024 * 1024) { setNotice('live-status', 'That file is over 4 MB. A bank file is usually well under 1 MB.', 'warn'); return; }
    let data;
    try { data = JSON.parse(await f.text()); } catch (e) { setNotice('live-status', "That file isn't valid JSON. Choose the bank file (touchstone-bank.json).", 'warn'); return; }
    setNotice('live-status', `Importing ${f.name}…`);
    try {
      const { report: r } = await api('/api/admin/live/import', { method: 'POST', body: JSON.stringify(data) });
      const parts = [
        `Hiring roles: ${r.roles.added} added, ${r.roles.updated} updated.`,
        `Cases: ${r.cases.added} added, ${r.cases.updated} updated, ${r.cases.unchanged} unchanged${r.cases.keptEdited ? `, ${r.cases.keptEdited} kept as edited in Talo` : ''}.`,
        `AI prompts: ${r.prompts.added} added${r.prompts.kept ? `, ${r.prompts.kept} kept as they were` : ''}.`,
      ];
      if (r.invalid.length) parts.push(`Skipped ${r.invalid.length}: ${r.invalid.slice(0, 5).map((x) => `${x.item} (${x.error})`).join('; ')}${r.invalid.length > 5 ? '; …' : ''}`);
      setNotice('live-status', parts.join(' '), r.invalid.length ? 'warn' : 'ok');
      await reload(); loadPrompts();
    } catch (e) { setNotice('live-status', e.message, 'warn'); }
  });

  /* ---- AI prompts ---- */
  const PROMPT_VARS = { probes: '{{profile}}, {{focus_note}}, {{resume}}, {{cases}}', precheck: '{{profile}}, {{focus_note}}, {{case}}, {{rubric}}, {{strong}}, {{red_flags}}, {{response}}' };
  async function loadPrompts() {
    try {
      const { prompts } = await api('/api/admin/live/prompts');
      $('live-prompts').innerHTML = prompts.map((p) => `
        <div class="live-prompt">
          <h3 style="margin:0 0 4px;font-size:14.5px">${esc(p.title)}</h3>
          <p class="muted" style="margin:0 0 6px;font-size:12.5px">Placeholders: <code>${esc(PROMPT_VARS[p.key] || '')}</code>${p.updated_at ? ` · last changed ${esc(String(p.updated_at).slice(0, 10))}${p.updated_by ? ` by ${esc(p.updated_by)}` : ''}` : ''}</p>
          <textarea id="lp-${esc(p.key)}" ${canEdit() ? '' : 'readonly'} aria-label="${esc(p.title)}" placeholder="Not set yet: import the bank file to bring in Touchstone's prompts.">${esc(p.body)}</textarea>
          ${canEdit() ? `<div class="btn-row"><button class="primary sm" type="button" data-save-prompt="${esc(p.key)}">Save prompt</button></div><div class="notice hidden" id="lp-status-${esc(p.key)}"></div>` : ''}
        </div>`).join('');
      $('live-prompts').querySelectorAll('[data-save-prompt]').forEach((b) => b.addEventListener('click', async () => {
        const k = b.dataset.savePrompt;
        try { await api(`/api/admin/live/prompts/${k}`, { method: 'PUT', body: JSON.stringify({ body: $(`lp-${k}`).value }) }); setNotice(`lp-status-${k}`, 'Saved.', 'ok'); }
        catch (e) { setNotice(`lp-status-${k}`, e.message, 'warn'); }
      }));
    } catch (e) { $('live-prompts').innerHTML = `<p class="muted">${esc(e.message)}</p>`; }
  }


  /* ---- Candidates (phase 2) ---- */
  const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');
  const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const roleTitle = (slug) => { const r = S.c && S.c.roles.find((x) => x.slug === slug); return r ? r.title : slug; };

  async function loadCands() {
    try {
      S.c = await api('/api/admin/live/candidates');
      $('live-cands-card').classList.remove('hidden');
      $('live-c-scope').classList.toggle('hidden', S.c.canEdit);
      renderCands();
    } catch (e) {
      // Panel members have no live candidates: the card is simply not shown.
      $('live-cands-card').classList.add('hidden'); $('live-c-card').classList.add('hidden'); $('live-c-editor').classList.add('hidden');
    }
  }

  function renderCands() {
    const tb = document.querySelector('#live-c-table tbody');
    const q = $('live-c-search').value.trim().toLowerCase();
    const all = S.c.candidates;
    const rows = all.filter((c) => !q || [c.name, c.email, c.interviewer_name].some((v) => (v || '').toLowerCase().includes(q)));
    if (!all.length) {
      tb.innerHTML = `<tr><td colspan="6" class="empty">${S.c.canEdit ? (S.c.roles.length ? 'No candidates yet. Use <b>Add candidate</b>.' : 'Import the bank file below first: a candidate needs a hiring role.') : 'No candidates are assigned to you yet.'}</td></tr>`;
      return;
    }
    if (!rows.length) { tb.innerHTML = '<tr><td colspan="6" class="empty">No candidate matches.</td></tr>'; return; }
    tb.innerHTML = rows.map((c) => `
      <tr data-cand="${esc(c.id)}" class="${c.id === S.cOpen ? 'on' : ''}" tabindex="0">
        <td><span>${esc(c.name)}</span><span class="sub">${esc(c.email || c.phone || '')}</span></td>
        <td>${esc(roleTitle(c.template_slug))}</td>
        <td>${c.interviewer_name ? esc(c.interviewer_name) : '<span class="muted">Not assigned</span>'}</td>
        <td>${c.has_resume ? (c.resume_chars >= 200 ? '<span class="pill ok">PDF</span>' : '<span class="pill warn">No text</span>') : (c.resume_chars >= 200 ? '<span class="pill ok">Text</span>' : '<span class="muted">None</span>')}</td>
        <td>${c.probe_count ? `<span class="pill ok">${c.probe_count}</span>` : '<span class="muted">None</span>'}</td>
        <td>${esc(fmtDate(c.created_at))}</td>
      </tr>`).join('');
    tb.querySelectorAll('tr[data-cand]').forEach((tr) => {
      tr.addEventListener('click', () => openCand(tr.dataset.cand));
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') openCand(tr.dataset.cand); });
    });
  }
  $('live-c-search').addEventListener('input', () => S.c && renderCands());

  function probeHtml(p, i) {
    return `<div class="live-probe">
      <div class="n">${i + 1}</div>
      <div>
        <div class="claim">“${esc(p.claim)}”</div>
        <div class="q">${esc(p.question)}</div>
        <div class="sw"><div><b>Strong</b> ${esc(p.strong_answer)}</div><div><b>Weak</b> ${esc(p.weak_answer)}</div></div>
        ${p.linked_case ? `<div class="muted" style="font-size:12px;margin-top:4px">Connects to: ${esc(p.linked_case)}</div>` : ''}
      </div>
    </div>`;
  }

  async function openCand(id) {
    try {
      const { candidate: c } = await api(`/api/admin/live/candidates/${encodeURIComponent(id)}`);
      S.cOpen = id; renderCands();
      $('live-c-editor').classList.add('hidden');
      const edit = S.c.canEdit;
      $('live-c-title').textContent = c.name;
      $('live-c-actions').innerHTML = (edit ? '<button class="secondary sm" type="button" id="lcc-edit">Edit</button><button class="secondary sm" type="button" id="lcc-del">Remove</button>' : '') + '<button class="secondary sm" type="button" id="lcc-close">Close</button>';
      const hasText = (c.resume_text || '').trim().length >= 50;
      $('live-c-body').innerHTML = `
        <div class="meta muted" style="font-size:12.5px">${esc(roleTitle(c.role))} · interviewer ${c.interviewer_name ? esc(c.interviewer_name) : 'not assigned'}${c.email ? ` · ${esc(c.email)}` : ''}${c.phone ? ` · ${esc(c.phone)}` : ''} · added ${esc(fmtDate(c.created_at))}${c.created_by ? ` by ${esc(c.created_by)}` : ''}</div>
        <div class="live-sec"><h4>Focus note</h4>${c.focus_note ? `<div class="live-md">${md(c.focus_note)}</div>` : '<p class="muted" style="margin:0">None.</p>'}</div>
        <div class="live-sec"><h4>Resume</h4>
          <div class="live-resume-row">
            ${c.has_resume ? `<a class="btn secondary sm" href="/api/admin/live/candidates/${encodeURIComponent(c.id)}/resume" target="_blank" rel="noopener">Open PDF</a><span class="muted">${esc(c.resume_filename || 'resume.pdf')} · ${kb(c.resume_size)} · uploaded ${esc(fmtWhen(c.resume_at))}</span>` : '<span class="muted">No PDF uploaded.</span>'}
            ${edit ? `<button class="secondary sm" type="button" id="lcc-up">${c.has_resume ? 'Replace PDF' : 'Upload PDF'}</button><input type="file" id="lcc-file" accept="application/pdf,.pdf" hidden />` : ''}
          </div>
          <details class="live-rtext"${hasText ? '' : ' open'}>
            <summary>Resume text${hasText ? ` (${c.resume_text.length.toLocaleString()} characters)` : ''}: what the AI reads</summary>
            ${edit ? `<textarea id="lcc-text" rows="10" placeholder="Read from the PDF on upload. If the PDF is a scan, paste the resume text here.">${esc(c.resume_text)}</textarea><div class="btn-row"><button class="secondary sm" type="button" id="lcc-text-save">Save text</button></div>`
              : `<pre>${esc(c.resume_text || 'No text.')}</pre>`}
          </details>
          <div id="lcc-r-status" class="notice hidden"></div>
        </div>
        <div class="live-sec"><h4>Resume probes for the interview</h4>
          <p class="muted" style="margin:0 0 8px;font-size:12.5px">Questions anchored in what the resume claims, with what a strong and a weak answer sound like. Staff only: never shown to the candidate.</p>
          ${c.probes_stale ? '<div class="notice warn">These were made from an earlier resume. Make them again.</div>' : ''}
          <div class="btn-row" style="margin-top:0">
            <button class="primary sm" type="button" id="lcc-probes" ${hasText && S.c.ai ? '' : 'disabled'}>${c.probes.length ? 'Make probes again' : 'Make probes'}</button>
            <span class="muted" style="font-size:12.5px">${!S.c.ai ? 'AI is not set up on this site.' : !hasText ? 'Needs the resume text first.' : c.probes_at ? `Made ${esc(fmtWhen(c.probes_at))}${c.probes_by ? ` by ${esc(c.probes_by)}` : ''}` : ''}</span>
          </div>
          <div id="lcc-p-status" class="notice hidden"></div>
          <div id="lcc-probes-list">${c.probes.map(probeHtml).join('')}</div>
        </div>`;
      $('live-c-card').classList.remove('hidden');
      $('lcc-close').addEventListener('click', () => { $('live-c-card').classList.add('hidden'); S.cOpen = null; renderCands(); });
      $('lcc-probes').addEventListener('click', () => makeProbes(c));
      if (edit) {
        $('lcc-edit').addEventListener('click', () => openCandEditor(c));
        $('lcc-del').addEventListener('click', () => removeCand(c));
        $('lcc-up').addEventListener('click', () => $('lcc-file').click());
        $('lcc-file').addEventListener('change', async (ev) => {
          const f = ev.target.files && ev.target.files[0]; ev.target.value = '';
          if (!f) return;
          setNotice('lcc-r-status', `Uploading ${f.name}…`);
          try { const r = await uploadResume(c.id, f); await refreshCands(); await openCand(c.id); if (r.warning) setNotice('lcc-r-status', r.warning, 'warn'); }
          catch (e) { setNotice('lcc-r-status', e.message, 'warn'); }
        });
        $('lcc-text-save').addEventListener('click', async () => {
          try {
            await api(`/api/admin/live/candidates/${encodeURIComponent(c.id)}`, { method: 'PUT', body: JSON.stringify({ ...candBody(c), resume_text: $('lcc-text').value }) });
            await refreshCands(); await openCand(c.id); setNotice('lcc-r-status', 'Saved.', 'ok');
          } catch (e) { setNotice('lcc-r-status', e.message, 'warn'); }
        });
      }
      $('live-c-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { setNotice('live-c-status', e.message, 'warn'); }
  }

  const candBody = (c) => ({ name: c.name, email: c.email, phone: c.phone, role: c.role, interviewer_id: c.interviewer_id || '', focus_note: c.focus_note });

  async function uploadResume(id, f) {
    if (f.size > 5 * 1024 * 1024) throw new Error('That PDF is larger than 5 MB.');
    const fd = new FormData(); fd.append('file', f);
    return api(`/api/admin/live/candidates/${encodeURIComponent(id)}/resume`, { method: 'POST', body: fd });
  }

  async function makeProbes(c) {
    const btn = $('lcc-probes'); btn.disabled = true;
    setNotice('lcc-p-status', 'Reading the resume and writing probes… this takes up to a minute.');
    try {
      const r = await api(`/api/admin/live/candidates/${encodeURIComponent(c.id)}/probes`, { method: 'POST', body: '{}' });
      await refreshCands(); await openCand(c.id);
      setNotice('lcc-p-status', `${r.probes.length} probes ready.`, 'ok');
    } catch (e) { setNotice('lcc-p-status', e.message, 'warn'); btn.disabled = false; }
  }

  async function removeCand(c) {
    if (!confirm(`Remove ${c.name}? Their resume and probes are deleted too. This can't be undone.`)) return;
    try {
      await api(`/api/admin/live/candidates/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      $('live-c-card').classList.add('hidden'); S.cOpen = null; await refreshCands();
      setNotice('live-c-status', `${c.name} removed.`, 'ok');
    } catch (e) { setNotice('live-c-status', e.message, 'warn'); }
  }

  async function refreshCands() { S.c = await api('/api/admin/live/candidates'); renderCands(); }

  function openCandEditor(c) {
    if (!S.c.roles.length) { setNotice('live-c-status', 'Import the bank file first (Case bank, below): a candidate needs a hiring role.', 'warn'); return; }
    S.cEdit = c ? c.id : null;
    $('live-c-ed-title').textContent = c ? `Edit: ${c.name}` : 'Add a candidate';
    $('lce-name').value = c ? c.name : '';
    $('lce-email').value = c ? c.email : '';
    $('lce-phone').value = c ? c.phone : '';
    $('lce-role').innerHTML = S.c.roles.map((r) => `<option value="${esc(r.slug)}"${c && c.role === r.slug ? ' selected' : ''}>${esc(r.title)}</option>`).join('');
    const ivs = S.c.interviewers.slice();
    if (c && c.interviewer_id && !ivs.some((s) => s.id === c.interviewer_id)) ivs.push({ id: c.interviewer_id, name: `${c.interviewer_name || 'Someone'} (no longer in the team)`, role: '' });
    const ROLE_WORD = { owner: 'owner', manager: 'manager', interviewer: 'interviewer' };
    $('lce-iv').innerHTML = '<option value="">Not assigned yet</option>' + ivs.map((s) => `<option value="${esc(s.id)}"${c && c.interviewer_id === s.id ? ' selected' : ''}>${esc(s.name)}${ROLE_WORD[s.role] ? ` (${ROLE_WORD[s.role]})` : ''}</option>`).join('');
    $('lce-focus').value = c ? c.focus_note : '';
    $('lce-file').value = '';
    $('lce-file-row').classList.toggle('hidden', !!c);
    $('lce-status').classList.add('hidden');
    $('live-c-card').classList.add('hidden');
    $('live-c-editor').classList.remove('hidden');
    $('live-c-editor').scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => $('lce-name').focus(), 300);
  }
  $('live-c-new').addEventListener('click', () => openCandEditor(null));
  $('lce-cancel').addEventListener('click', () => { $('live-c-editor').classList.add('hidden'); if (S.cEdit) openCand(S.cEdit); });
  $('lce-save').addEventListener('click', async () => {
    const body = { name: $('lce-name').value, email: $('lce-email').value, phone: $('lce-phone').value, role: $('lce-role').value, interviewer_id: $('lce-iv').value, focus_note: $('lce-focus').value };
    const f = !S.cEdit && $('lce-file').files && $('lce-file').files[0];
    const btn = $('lce-save'); btn.disabled = true;
    try {
      let id = S.cEdit, warning = null;
      if (id) await api(`/api/admin/live/candidates/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
      else id = (await api('/api/admin/live/candidates', { method: 'POST', body: JSON.stringify(body) })).id;
      if (f) {
        S.cEdit = id; // a failed upload leaves the candidate added: the PDF can be uploaded from their page
        try { warning = (await uploadResume(id, f)).warning; } catch (e) { warning = `Added, but the resume didn't upload: ${e.message}`; }
      }
      $('live-c-editor').classList.add('hidden');
      await refreshCands(); await openCand(id);
      if (warning) setNotice('lcc-r-status', warning, 'warn');
    } catch (e) { setNotice('lce-status', e.message, 'warn'); }
    finally { btn.disabled = false; }
  });

  window.TaloLive = { load };
})();
