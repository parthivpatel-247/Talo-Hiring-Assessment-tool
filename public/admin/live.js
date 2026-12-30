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

  /* ---- Tabs: Candidates, Hiring roles, Case bank, AI prompts ---- */
  function setTab(t) {
    const view = $('view-live');
    view.dataset.tab = t;
    view.querySelectorAll('[data-ltab-go]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.ltabGo === t)));
  }
  document.querySelectorAll('#view-live [data-ltab-go]').forEach((b) => b.addEventListener('click', () => { closeMarking(); setTab(b.dataset.ltabGo); }));

  // The sticky top bar's height, for whatever sticks or scrolls below it.
  const setTopbarH = () => { const tb = document.querySelector('.topbar'); document.documentElement.style.setProperty('--topbar-h', `${tb ? tb.offsetHeight : 0}px`); };
  window.addEventListener('resize', setTopbarH);

  async function load() {
    setTopbarH();
    try {
      const [meta, list] = await Promise.all([api('/api/admin/live'), api('/api/admin/live/cases')]);
      S.meta = meta; S.cases = list.cases || [];
      fillFilters();
      renderStats(); renderRoles(); renderTable(); loadPrompts();
      $('ltab-bank-n').textContent = String(S.meta.counts.active || 0);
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
      tile(blocked, 'Roles with an empty slot', blocked ? 'ban' : 'check', blocked ? '#ca3b30' : '#0f8a43');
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
      $('ltab-candidates').classList.remove('hidden');
      $('live-c-scope').classList.toggle('hidden', S.c.canEdit);
      $('live-c-export').classList.toggle('hidden', !S.c.canEdit);
      renderCands();
    } catch (e) {
      // Panel members have no live candidates: the card is simply not shown.
      $('live-cands-card').classList.add('hidden'); $('live-c-card').classList.add('hidden'); $('live-c-editor').classList.add('hidden');
      $('ltab-candidates').classList.add('hidden');
      if ($('view-live').dataset.tab === 'candidates') setTab('roles');
    }
  }

  function renderCands() {
    const tb = document.querySelector('#live-c-table tbody');
    const q = $('live-c-search').value.trim().toLowerCase();
    const all = S.c.candidates;
    const rows = all.filter((c) => !q || [c.name, c.email, c.interviewer_name].some((v) => (v || '').toLowerCase().includes(q)));
    if (!all.length) {
      tb.innerHTML = `<tr><td colspan="8" class="empty">${S.c.canEdit ? (S.c.roles.length ? 'No candidates yet. Use <b>Add candidate</b>.' : 'Import the bank file below first: a candidate needs a hiring role.') : 'No candidates are assigned to you yet.'}</td></tr>`;
      return;
    }
    if (!rows.length) { tb.innerHTML = '<tr><td colspan="8" class="empty">No candidate matches.</td></tr>'; return; }
    tb.innerHTML = rows.map((c) => `
      <tr data-cand="${esc(c.id)}" class="${c.id === S.cOpen ? 'on' : ''}" tabindex="0">
        <td><span>${esc(c.name)}</span><span class="sub">${esc(c.email || c.phone || '')}</span></td>
        <td>${esc(roleTitle(c.template_slug))}</td>
        <td>${c.interviewer_name ? esc(c.interviewer_name) : '<span class="muted">Not assigned</span>'}</td>
        <td><span class="${c.resume_chars >= 200 ? '' : 'muted'}">${c.resume_chars >= 200 ? 'Resume' : 'No resume'}</span><span class="sub">${c.probe_count ? `${c.probe_count} probes` : 'no probes'}</span></td>
        <td>${testPill(c.test_status)}</td>
        <td class="tnum">${scoreCell(c)}</td>
        <td>${decisionPill(c.decision)}</td>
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

  // Coding pad (src/lib/pad.ts): a shared editor for the call. The candidate gets a link;
  // the interviewer opens the same pad in a new tab.
  async function renderPads(c) {
    const box = $('lcc-pads'); if (!box) return;
    const { pads } = await api(`/api/admin/live/pads?candidate=${encodeURIComponent(c.id)}`);
    box.innerHTML = `<h4>Coding pad</h4>
      <p class="muted" style="margin:0 0 8px;font-size:12.5px">A code editor you and the candidate share during the call (video stays on Meet or Zoom). Whoever types holds the pen for a few seconds, so you never overwrite each other. The code is kept with this candidate.</p>
      <div class="btn-row" style="margin-top:0"><select id="lcc-pad-lang" aria-label="Language">${(window.TaloCodeEditor ? window.TaloCodeEditor.DSA_LANGS : ['python', 'javascript', 'java']).map((l) => `<option value="${l}">${esc(window.TaloCodeEditor ? window.TaloCodeEditor.label(l) : l)}</option>`).join('')}</select>
        <button class="primary sm" type="button" id="lcc-pad-new">Open a new pad</button></div>
      <div id="lcc-pad-link" class="notice ok hidden"></div>
      ${pads.length ? `<ul class="live-pads">${pads.map((p) => `<li>${esc(fmtWhen(p.created_at))} · ${esc(p.lang)} · ${p.version} edit${p.version === 1 ? '' : 's'}${p.closed_at ? ' · ended' : ''} · <a href="/pad/?pad=${encodeURIComponent(p.id)}" target="_blank" rel="noopener">Open</a></li>`).join('')}</ul>` : ''}`;
    $('lcc-pad-new').addEventListener('click', async () => {
      try {
        const r = await api('/api/admin/live/pads', { method: 'POST', body: JSON.stringify({ candidateId: c.id, lang: $('lcc-pad-lang').value }) });
        const el = $('lcc-pad-link');
        el.innerHTML = `Send the candidate this link (it works for this pad only): <code>${esc(r.link)}</code> <button class="secondary sm" type="button" id="lcc-pad-copy">Copy</button> <a class="btn secondary sm" href="${esc(r.staffLink)}" target="_blank" rel="noopener">Open the pad</a>`;
        el.classList.remove('hidden');
        $('lcc-pad-copy').addEventListener('click', () => navigator.clipboard.writeText(r.link).then(() => { $('lcc-pad-copy').textContent = 'Copied'; }).catch(() => {}));
      } catch (e) { alert(e.message); }
    });
  }

  async function openCand(id) {
    try {
      const { candidate: c, tests } = await api(`/api/admin/live/candidates/${encodeURIComponent(id)}`);
      stopWatch(); if (S.cOpen !== id) closeMarking();
      S.cOpen = id; renderCands();
      $('live-c-editor').classList.add('hidden');
      const edit = S.c.canEdit;
      $('live-c-title').textContent = c.name;
      $('live-c-actions').innerHTML = (edit ? '<button class="secondary sm" type="button" id="lcc-edit">Edit</button><button class="secondary sm" type="button" id="lcc-del">Remove</button>' : '') + '<button class="secondary sm" type="button" id="lcc-close">Close</button>';
      const hasText = (c.resume_text || '').trim().length >= 50;
      $('live-c-body').innerHTML = `
        <div class="meta muted" style="font-size:12.5px">${esc(roleTitle(c.role))} · interviewer ${c.interviewer_name ? esc(c.interviewer_name) : 'not assigned'}${c.email ? ` · ${esc(c.email)}` : ''}${c.phone ? ` · ${esc(c.phone)}` : ''} · added ${esc(fmtDate(c.created_at))}${c.created_by ? ` by ${esc(c.created_by)}` : ''}</div>
        <div class="live-sec live-test" id="lcc-test"></div>
        <div class="live-sec" id="lcc-pads"></div>
        <div class="live-sec" id="lcc-decision"></div>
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
        </div>
        <div class="live-sec" id="lcc-keep"></div>`;
      $('live-c-card').classList.remove('hidden');
      $('live-split').classList.add('has-detail');
      $('lcc-close').addEventListener('click', () => { stopWatch(); closeMarking(); $('live-c-card').classList.add('hidden'); $('live-split').classList.remove('has-detail'); S.cOpen = null; renderCands(); });
      initTests(c, tests || []);
      renderPads(c).catch(() => {});
      renderDecision(c);
      renderKeep(c);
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
      // Side by side on a wide screen (nothing to scroll to); stacked below the list otherwise.
      if (window.innerWidth < 1280) $('live-c-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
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
      stopWatch(); $('live-c-card').classList.add('hidden'); $('live-split').classList.remove('has-detail'); S.cOpen = null; await refreshCands();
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
    $('live-c-card').classList.add('hidden'); $('live-split').classList.remove('has-detail');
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


  /* ---- The live test (phase 3): issue, watch, run ---- */
  const TEST_LABEL = { issued: 'Link sent', started: 'In progress', submitted: 'Handed in', expired: 'Link expired', revoked: 'Revoked' };
  const TEST_PILL = { issued: 'warn', started: 'ok', submitted: 'ok', expired: 'muted', revoked: 'muted' };
  function testPill(st) { return st ? `<span class="pill ${TEST_PILL[st] || 'muted'}">${esc(TEST_LABEL[st] || st)}</span>` : '<span class="muted">Not sent</span>'; }
  const REASON = { candidate: 'by the candidate', timeout: 'when time ran out', interviewer: 'closed by the interviewer' };
  const EVENT_LABEL = {
    issued: 'Link issued', opened: 'Opened the link', started: 'Started the clock', view: 'Looked at case', blur: 'Left the tab', focus: 'Came back',
    paste_blocked: 'Tried to paste', copy_blocked: 'Tried to copy', cut_blocked: 'Tried to cut', drop_blocked: 'Tried to drop text in', contextmenu_blocked: 'Right-clicked',
    submit: 'Handed in', extend: 'Time added', revoke: 'Revoked', reissue: 'New link', swap: 'Case swapped',
  };
  const W = { testId: null, timer: null, cand: null, data: null, offset: 0, tick: null };
  function stopWatch() { clearInterval(W.timer); clearInterval(W.tick); W.timer = W.tick = null; W.testId = null; }

  function initTests(c, tests) {
    W.cand = c; W.tests = tests;
    const open = tests.find((t) => t.status === 'issued' || t.status === 'started');
    const latest = open || tests[0];
    if (latest) loadTest(latest.id); else renderNoTest();
  }

  function pastList(currentId) {
    const others = (W.tests || []).filter((t) => t.id !== currentId);
    if (!others.length) return '';
    return `<div class="lt-past"><span class="muted">Earlier tests:</span> ${others.map((t) => `<button type="button" class="linkish" data-test="${esc(t.id)}">${esc(t.reference)} · ${esc(TEST_LABEL[t.status] || t.status)} · ${esc(fmtDate(new Date(t.created_at).toISOString()))}</button>`).join(' ')}</div>`;
  }
  function wirePast() { document.querySelectorAll('#lcc-test [data-test]').forEach((b) => b.addEventListener('click', () => loadTest(b.dataset.test))); }

  function renderNoTest() {
    const box = $('lcc-test'); if (!box) return;
    box.innerHTML = `<h4>Live test</h4>
      <p class="muted" style="margin:0 0 8px;font-size:12.5px">Issuing draws one case per slot of ${esc(roleTitle(W.cand.role))} (never a case this person has already seen) and makes a link that works for ${48} hours. Send it on the call; the clock starts when they press Begin.</p>
      <div class="btn-row" style="margin-top:0"><button class="primary sm" type="button" id="lt-issue">Issue a test</button></div>
      <div id="lt-status" class="notice hidden"></div>${pastList(null)}`;
    $('lt-issue').addEventListener('click', issue);
    wirePast();
  }

  async function issue() {
    const btn = $('lt-issue'); if (btn) btn.disabled = true;
    try {
      const r = await api(`/api/admin/live/candidates/${encodeURIComponent(W.cand.id)}/tests`, { method: 'POST', body: '{}' });
      W.tests = [{ id: r.id, reference: r.reference, status: 'issued', created_at: Date.now() }, ...(W.tests || [])];
      await loadTest(r.id); refreshCands().catch(() => {});
    } catch (e) { setNotice('lt-status', e.message, 'warn'); if (btn) btn.disabled = false; }
  }

  async function loadTest(id) {
    clearInterval(W.timer); clearInterval(W.tick);
    W.testId = id;
    try {
      const d = await api(`/api/admin/live/tests/${encodeURIComponent(id)}`);
      if (W.testId !== id) return;
      W.data = d; W.offset = d.server_now - Date.now();
      renderTest();
      if (d.test.status === 'issued' || d.test.status === 'started') {
        W.timer = setInterval(watch, 5000);
        W.tick = setInterval(tickWatch, 1000);
      }
    } catch (e) { const box = $('lcc-test'); if (box) box.innerHTML = `<h4>Live test</h4><p class="muted">${esc(e.message)}</p>`; }
  }

  async function watch() {
    const id = W.testId; if (!id) return;
    try {
      const w = await api(`/api/admin/live/tests/${encodeURIComponent(id)}/watch`);
      if (W.testId !== id || !$('lcc-test')) return;
      W.offset = w.server_now - Date.now();
      const before = W.data.test.status;
      W.data.test = w.test; W.data.answers = w.answers; W.data.live = w;
      if (w.test.status !== before) { await loadTest(id); refreshCands().catch(() => {}); return; }
      renderLive();
    } catch (e) { /* the next poll tries again */ }
  }

  function leftText() {
    const t = W.data.test;
    if (!t.deadline) return '';
    const left = Math.max(0, Math.round((t.deadline - (Date.now() + W.offset)) / 1000));
    return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  }
  function tickWatch() { const el = $('lt-left'); if (el && W.data) el.textContent = leftText(); }

  function renderTest() {
    const box = $('lcc-test'); if (!box || !W.data) return;
    const d = W.data, t = d.test;
    const head = `<div class="lt-head"><h4>Live test ${esc(t.reference)}</h4>${testPill(t.status)}</div>`;
    let body = '';
    if (t.status === 'issued') {
      body = `<div class="lt-link"><input type="text" readonly id="lt-link" value="${esc(t.link)}" aria-label="Test link" /><button type="button" class="secondary sm" id="lt-copy">Copy link</button></div>
        <p class="muted" style="margin:6px 0 10px;font-size:12.5px">Works until ${esc(fmtWhen(new Date(t.link_expires_at).toISOString()))}. The candidate sees the cases only once they press Begin. ${Math.round(t.duration_sec / 60)} minutes on the clock.</p>
        <div class="lt-cases">${d.cases.map((q) => caseRow(q, null)).join('')}</div>
        <div class="btn-row"><button type="button" class="secondary sm" id="lt-revoke">Revoke the link</button></div>`;
    } else if (t.status === 'started') {
      body = `<div class="lt-watch" id="lt-watch"></div><div class="lt-cases" id="lt-cases"></div>
        <div class="btn-row"><button type="button" class="secondary sm" id="lt-extend">Add 5 minutes</button><button type="button" class="secondary sm" id="lt-close">Close the test now</button><button type="button" class="secondary sm" id="lt-revoke">Revoke</button><button type="button" class="secondary sm" id="lt-mark">Open marking</button></div>`;
    } else {
      const reason = t.submit_reason ? ` ${REASON[t.submit_reason] || ''}` : '';
      const when = t.submitted_at ? ` at ${esc(fmtWhen(new Date(t.submitted_at).toISOString()))}` : '';
      body = `<p class="muted" style="margin:0 0 10px;font-size:12.5px">${t.status === 'submitted' ? `Handed in${reason}${when}.` : t.status === 'expired' ? 'The link expired before it was used.' : 'This test was revoked.'}${t.started_at ? ` Started ${esc(fmtWhen(new Date(t.started_at).toISOString()))}.` : ''}</p>
        <div class="lt-cases">${d.cases.map((q) => caseRow(q, d.answers.find((a) => a.position === q.position) || null, true)).join('')}</div>
        ${timeline(d.events)}
        <div class="btn-row">${!t.started_at && (t.status === 'expired' || t.status === 'revoked') ? '<button type="button" class="secondary sm" id="lt-reissue">Send a fresh link</button>' : ''}${t.started_at ? '<button type="button" class="primary sm" id="lt-mark">Mark this test</button>' : ''}<button type="button" class="${t.started_at ? 'secondary' : 'primary'} sm" id="lt-issue">Issue a new test</button></div>`;
    }
    box.innerHTML = head + body + '<div id="lt-status" class="notice hidden"></div>' + pastList(t.id);
    wirePast();
    const on = (id, fn) => { const el = $(id); if (el) el.addEventListener('click', fn); };
    on('lt-copy', async () => { try { await navigator.clipboard.writeText(t.link); setNotice('lt-status', 'Link copied. Paste it into the call chat.', 'ok'); } catch (e) { $('lt-link').select(); setNotice('lt-status', 'Press Ctrl+C (or Cmd+C) to copy the selected link.', 'warn'); } });
    on('lt-revoke', () => act('revoke', {}, 'Revoke this test? The link stops working at once. Anything written so far is kept.'));
    on('lt-close', () => act('force-submit', {}, 'Close the test now? The candidate can\'t write any more; what they wrote is kept.'));
    on('lt-extend', () => act('extend', { minutes: 5 }));
    on('lt-reissue', () => act('reissue', {}));
    on('lt-issue', issue);
    on('lt-mark', () => openMarking(t.id));
    wireSwaps();
    if (t.status === 'started') { W.data.live = W.data.live || null; renderLive(); watch(); }
  }

  function caseRow(q, ans, full) {
    const wc = ans ? ans.word_count : 0;
    const canSwap = (W.data.test.status === 'issued' || W.data.test.status === 'started') && !wc;
    return `<div class="lt-case" data-pos="${q.position}">
      <div class="lt-case-h"><b>Case ${q.position}</b><span>${esc(q.title)}</span><span class="muted">${esc(CAT_LABEL[q.category] || q.category)} · ${esc(DIFF_LABEL[q.difficulty] || q.difficulty)}</span>
        <span class="lt-wc">${ans || full ? `${wc} words` : ''}</span>${canSwap ? `<button type="button" class="secondary sm" data-swap="${q.position}">Swap</button>` : ''}</div>
      ${full ? (ans && ans.text ? `<pre class="lt-text">${esc(ans.text)}</pre>` : '<p class="muted" style="margin:6px 0 0;font-size:12.5px">Left blank.</p>') : ''}
      <div class="lt-swap hidden" id="lt-swap-${q.position}"></div>
    </div>`;
  }

  function renderLive() {
    const d = W.data, w = d.live;
    const wbox = $('lt-watch'), cbox = $('lt-cases'); if (!wbox || !cbox) return;
    const lastAt = w && w.last_event ? Math.round(((Date.now() + W.offset) - w.last_event.at) / 1000) : null;
    wbox.innerHTML = `<div class="lt-stat"><span class="n" id="lt-left">${esc(leftText())}</span><span class="l">left${d.test.extension_sec ? ` (incl. +${Math.round(d.test.extension_sec / 60)} min)` : ''}</span></div>
      <div class="lt-stat"><span class="n">${w ? (w.on_case ? `Case ${w.on_case}` : '—') : '…'}</span><span class="l">${w && w.away ? '<b class="away">away from the tab</b>' : 'looking at'}</span></div>
      <div class="lt-stat"><span class="n">${w ? w.tab_switches : '…'}</span><span class="l">times left the tab</span></div>
      <div class="lt-stat"><span class="n">${w ? w.blocked : '…'}</span><span class="l">copy/paste attempts</span></div>
      <div class="lt-stat wide"><span class="l">Last: ${w && w.last_event ? `${esc(EVENT_LABEL[w.last_event.type] || w.last_event.type)}, ${lastAt < 60 ? `${lastAt}s` : `${Math.round(lastAt / 60)} min`} ago` : '…'}</span></div>`;
    const openPos = [...document.querySelectorAll('#lt-cases .lt-swap:not(.hidden)')].map((x) => x.id);
    const scrolls = Object.fromEntries([...document.querySelectorAll('#lt-cases .lt-text')].map((x) => [x.dataset.pos, x.scrollTop]));
    cbox.innerHTML = d.cases.map((q) => {
      const a = (d.answers || []).find((x) => x.position === q.position) || null;
      return caseRow(q, a, false).replace('<div class="lt-swap', `${a && a.text ? `<pre class="lt-text" data-pos="${q.position}">${esc(a.text)}</pre>` : '<p class="muted" style="margin:6px 0 0;font-size:12.5px">Nothing written yet.</p>'}<div class="lt-swap`);
    }).join('');
    document.querySelectorAll('#lt-cases .lt-text').forEach((x) => { x.scrollTop = scrolls[x.dataset.pos] != null ? scrolls[x.dataset.pos] : x.scrollHeight; });
    wireSwaps();
    openPos.forEach((id) => { const el = $(id); if (el) openSwap(Number(id.split('-').pop()), true); });
  }

  function wireSwaps() { document.querySelectorAll('#lcc-test [data-swap]').forEach((b) => b.addEventListener('click', () => openSwap(Number(b.dataset.swap)))); }

  async function openSwap(pos, keep) {
    const el = $(`lt-swap-${pos}`); if (!el) return;
    if (!keep && !el.classList.contains('hidden')) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    if (keep && W.swapCache && W.swapCache[pos]) { el.innerHTML = W.swapCache[pos]; wireSwapBox(pos); return; }
    el.innerHTML = '<span class="muted">Loading cases…</span>';
    try {
      const o = await api(`/api/admin/live/tests/${encodeURIComponent(W.testId)}/options?position=${pos}`);
      const opt = (q) => `<option value="${esc(q.id)}">${esc(q.title)} · ${esc(CAT_LABEL[q.category] || q.category)} · ${esc(DIFF_LABEL[q.difficulty] || q.difficulty)}</option>`;
      const html = `<select id="lt-swap-sel-${pos}"><option value="">Let Talo pick one for this slot</option>${o.same_slot.length ? `<optgroup label="Same slot">${o.same_slot.map(opt).join('')}</optgroup>` : ''}${o.other.length ? `<optgroup label="Other categories">${o.other.map(opt).join('')}</optgroup>` : ''}</select>
        <button type="button" class="primary sm" id="lt-swap-go-${pos}">Swap case ${pos}</button>`;
      W.swapCache = W.swapCache || {}; W.swapCache[pos] = html;
      el.innerHTML = html; wireSwapBox(pos);
    } catch (e) { el.innerHTML = `<span class="muted">${esc(e.message)}</span>`; }
  }
  function wireSwapBox(pos) {
    const go = $(`lt-swap-go-${pos}`); if (!go) return;
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const r = await api(`/api/admin/live/tests/${encodeURIComponent(W.testId)}/swap`, { method: 'POST', body: JSON.stringify({ position: pos, case_id: $(`lt-swap-sel-${pos}`).value || undefined }) });
        W.swapCache = {};
        await loadTest(W.testId);
        setNotice('lt-status', `Case ${pos} is now "${r.title}".${W.data.test.status === 'started' ? ' The candidate\'s page shows it within 10 seconds.' : ''}`, 'ok');
      } catch (e) { go.disabled = false; setNotice('lt-status', e.message, 'warn'); }
    });
  }

  async function act(what, body, confirmText) {
    if (confirmText && !confirm(confirmText)) return;
    try {
      const r = await api(`/api/admin/live/tests/${encodeURIComponent(W.testId)}/${what}`, { method: 'POST', body: JSON.stringify(body) });
      await loadTest(W.testId); refreshCands().catch(() => {});
      const msg = { extend: 'Added 5 minutes. The candidate\'s clock updates within 10 seconds.', revoke: 'Revoked.', 'force-submit': 'Closed. The candidate\'s page shows it within 10 seconds.', reissue: 'A fresh link is ready: copy it below.' }[what];
      setNotice('lt-status', msg || 'Done.', 'ok');
      return r;
    } catch (e) { setNotice('lt-status', e.message, 'warn'); }
  }

  function timeline(events) {
    if (!events || !events.length) return '';
    const start = (events.find((e) => e.type === 'started') || events[0]).at;
    const rel = (at) => { const s = Math.round((at - start) / 1000); const sign = s < 0 ? '-' : ''; const a = Math.abs(s); return `${sign}${Math.floor(a / 60)}:${String(a % 60).padStart(2, '0')}`; };
    const shown = events.filter((e) => e.type !== 'focus');
    const meta = (e) => {
      const m = e.meta || {};
      if (e.type === 'view' || e.type === 'blur') return m.position ? ` (case ${m.position})` : '';
      if (/_blocked$/.test(e.type)) return `${m.position ? ` on case ${m.position}` : ''}${m.chars ? `, ${m.chars} characters` : ''}`;
      if (e.type === 'extend') return ` +${m.minutes} min${m.by ? ` by ${m.by}` : ''}`;
      if (e.type === 'swap') return ` case ${m.position}: ${m.from} → ${m.to}`;
      if (e.type === 'submit') return m.reason ? ` ${REASON[m.reason] || ''}` : '';
      return m.by ? ` by ${m.by}` : '';
    };
    return `<details class="lt-timeline"><summary>Timeline (${shown.length})</summary><ol>${shown.map((e) => `<li class="${/_blocked$|^blur$/.test(e.type) ? 'flag' : ''}"><span class="t">${rel(e.at)}</span>${esc(EVENT_LABEL[e.type] || e.type)}${esc(meta(e))}</li>`).join('')}</ol></details>`;
  }


  /* ---- Marking, verdicts, the board and the decision (phase 4) ---- */
  const VERDICT_LABEL = { no: 'No hire', hold: 'Hold', hire: 'Hire', strong: 'Strong hire' };
  const VERDICT_PILL = { no: 'danger', hold: 'warn', hire: 'ok', strong: 'ok' };
  const ONCALL_LABEL = { yes: 'Ready for on-call', unsure: 'Not sure', no: 'Not yet' };
  const DECISION_LABEL = { advance: 'Advance', hold: 'Hold', reject: 'Reject' };
  const DECISION_PILL = { advance: 'ok', hold: 'warn', reject: 'danger' };
  function decisionPill(d) { return d ? `<span class="pill ${DECISION_PILL[d] || 'muted'}">${esc(DECISION_LABEL[d] || d)}</span>` : '<span class="muted">—</span>'; }
  function scoreCell(c) {
    if (c.score == null) return '<span class="muted">—</span>';
    const tip = c.blind ? 'Your own marks only: give your verdict to see everyone\'s.' : `${c.markers} marker${c.markers === 1 ? '' : 's'}${c.score_basis === 'marks' ? ', no verdict yet' : ''}${c.disagree ? `; markers ${c.spread} points apart` : ''}`;
    return `<span title="${esc(tip)}"><b>${c.score}</b>${c.blind ? '<span class="sub">your marks</span>' : c.disagree ? `<span class="sub warn-text">${c.spread} pts apart</span>` : `<span class="sub">${esc(c.verdicts.filter((v) => v.verdict).map((v) => VERDICT_LABEL[v.verdict]).join(', ') || 'no verdict')}</span>`}</span>`;
  }

  function renderDecision(c) {
    const box = $('lcc-decision'); if (!box) return;
    const by = c.decision && c.decided_by ? ` · ${esc(c.decided_by)}${c.decided_at ? `, ${esc(fmtWhen(new Date(c.decided_at).toISOString()))}` : ''}` : '';
    if (!S.c.canEdit) {
      box.innerHTML = `<h4>Decision</h4><p style="margin:0">${decisionPill(c.decision)}<span class="muted" style="font-size:12.5px">${by}</span></p>${c.decision_note ? `<div class="live-md" style="margin-top:6px">${md(c.decision_note)}</div>` : ''}`;
      return;
    }
    box.innerHTML = `<h4>Decision</h4>
      <div class="seg" id="ld-seg" role="radiogroup" aria-label="Decision">${['advance', 'hold', 'reject'].map((d) => `<button type="button" role="radio" aria-checked="${c.decision === d}" data-d="${d}" class="${c.decision === d ? 'on ' + d : ''}">${DECISION_LABEL[d]}</button>`).join('')}<button type="button" data-d="" class="${c.decision ? '' : 'on'}">Not decided</button></div>
      <textarea id="ld-note" rows="2" maxlength="4000" placeholder="Why, in a line or two (shown to the team)">${esc(c.decision_note || '')}</textarea>
      <div class="btn-row" style="margin-top:6px"><button type="button" class="primary sm" id="ld-save">Save decision</button><span class="muted" style="font-size:12.5px;align-self:center">${c.decision ? `Now: ${esc(DECISION_LABEL[c.decision])}${by}` : ''}</span></div>
      <div id="ld-status" class="notice hidden"></div>`;
    let pick = c.decision || '';
    box.querySelectorAll('#ld-seg button').forEach((b) => b.addEventListener('click', () => {
      pick = b.dataset.d;
      box.querySelectorAll('#ld-seg button').forEach((x) => { const on = x.dataset.d === pick; x.className = on ? `on ${pick}` : ''; x.setAttribute('aria-checked', on); });
    }));
    $('ld-save').addEventListener('click', async () => {
      try {
        await api(`/api/admin/live/candidates/${encodeURIComponent(c.id)}/decision`, { method: 'PUT', body: JSON.stringify({ decision: pick, note: $('ld-note').value }) });
        await refreshCands(); await openCand(c.id); setNotice('ld-status', 'Saved.', 'ok');
      } catch (e) { setNotice('ld-status', e.message, 'warn'); }
    });
  }

  // Retention: deleted LIVE_RETENTION_DAYS after the last activity, unless a manager keeps them.
  function renderKeep(c) {
    const box = $('lcc-keep'); if (!box || c.retention_days == null) return;
    const when = c.delete_after ? new Date(c.delete_after) : null;
    const line = c.keep
      ? `Kept: not deleted automatically.`
      : `Deleted on ${when ? esc(when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })) : '…'}, ${c.retention_days} days after the last activity (any change, test, mark or decision moves it on).`;
    box.innerHTML = `<h4>Data</h4><p class="muted" style="margin:0;font-size:12.5px">${line}</p>${S.c.canEdit ? `<label class="check-inline" style="margin-top:6px"><input type="checkbox" id="lcc-keep-chk" ${c.keep ? 'checked' : ''}/> <span>Keep this candidate past ${c.retention_days} days</span></label><div id="lcc-keep-status" class="notice hidden"></div>` : ''}`;
    const chk = $('lcc-keep-chk'); if (!chk) return;
    chk.addEventListener('change', async () => {
      try { await api(`/api/admin/live/candidates/${encodeURIComponent(c.id)}/keep`, { method: 'POST', body: JSON.stringify({ keep: chk.checked }) }); await openCand(c.id); }
      catch (e) { chk.checked = !chk.checked; setNotice('lcc-keep-status', e.message, 'warn'); }
    });
  }

  const M = { testId: null, d: null, timers: {} };
  function closeMarking() {
    const was = !!M.testId;
    M.testId = null; M.d = null;
    const card = $('live-mark-card'); if (card) card.classList.add('hidden');
    $('view-live').classList.remove('marking');
    if (was && $('live-c-card') && !$('live-c-card').classList.contains('hidden')) $('live-c-card').scrollIntoView({ block: 'start' });
  }

  async function openMarking(testId, keepScroll) {
    try {
      const d = await api(`/api/admin/live/tests/${encodeURIComponent(testId)}/marking`);
      if (M.testId !== testId) M.pos = (d.cases[0] || {}).position || 1;
      M.testId = testId; M.d = d;
      // Marking is a page of its own: the rest of Live interviews steps aside.
      setTab('candidates');
      $('view-live').classList.add('marking');
      setTopbarH();
      renderMarking();
      $('live-mark-card').classList.remove('hidden');
      if (!keepScroll) window.scrollTo({ top: 0 });
    } catch (e) { setNotice('lt-status', e.message, 'warn'); }
  }

  const myMark = (pos) => (M.d.mine && M.d.mine.marks.find((m) => m.position === pos)) || { scores: {}, note: '', conversation_score: null, conversation_note: '', asked: [] };
  const segBtns = (name, max, val) => Array.from({ length: max + 1 }, (_, i) => `<button type="button" role="radio" aria-checked="${val === i}" data-${name}="${i}" class="${val === i ? 'on' : ''}">${i}</button>`).join('');

  function myTotal() {
    // The same sum as the server's (src/lib/live.ts scoreTest), for the live figure while marking.
    let wsum = 0, acc = 0;
    for (const c of M.d.cases) {
      const m = myMark(c.position);
      const max = c.rubric.reduce((a, r) => a + r.max, 0);
      const have = c.rubric.filter((r) => typeof m.scores[r.id] === 'number');
      const written = have.length && max ? have.reduce((a, r) => a + m.scores[r.id], 0) / max : null;
      const conv = m.conversation_score != null ? m.conversation_score / 3 : null;
      const comb = written != null && conv != null ? (written + conv) / 2 : written != null ? written : conv;
      if (comb != null) { acc += comb * (c.weight || 1); wsum += (c.weight || 1); }
    }
    return wsum ? Math.round((acc / wsum) * 100) : null;
  }

  function renderMarking() {
    const d = M.d;
    $('live-mark-title').innerHTML = `<nav class="lm-crumbs" aria-label="Breadcrumb"><button type="button" class="linkish" id="lm-back-live">Live interviews</button><span aria-hidden="true">/</span><button type="button" class="linkish" id="lm-back-cand">${esc(d.candidate.name)}</button><span aria-hidden="true">/</span><span>Marking ${esc(d.test.reference)}</span></nav>`;
    $('live-mark-actions').innerHTML = `<span class="lm-total" id="lm-total"></span><button class="secondary sm" type="button" id="lm-close">Back to ${esc(d.candidate.name)}</button>`;
    $('lm-close').addEventListener('click', closeMarking);
    $('lm-back-cand').addEventListener('click', closeMarking);
    $('lm-back-live').addEventListener('click', () => { closeMarking(); $('live-c-card').classList.add('hidden'); $('live-split').classList.remove('has-detail'); stopWatch(); S.cOpen = null; renderCands(); window.scrollTo({ top: 0 }); });
    const probes = d.candidate.probes || [];
    const caseHtml = (c) => {
      const m = myMark(c.position);
      const rv = (d.reviews.find((r) => r.position === c.position) || {}).review;
      const fups = rv ? rv.follow_ups : [];
      return `<section class="lm-case${c.position === M.pos ? ' on' : ''}" data-pos="${c.position}" role="tabpanel">
        <div class="lm-case-h"><h3>Case ${c.position}: ${esc(c.title)}</h3><span class="muted">${esc(CAT_LABEL[c.category] || c.category)} · ${esc(DIFF_LABEL[c.difficulty] || c.difficulty)}${c.weight !== 1 ? ` · weight ${c.weight}` : ''}</span><span class="lm-saved" id="lm-saved-${c.position}"></span></div>
        <div class="lm-grid">
          <div>
            <h4>The answer (${c.word_count} words)</h4>
            ${c.answer ? `<pre class="lt-text lm-answer">${esc(c.answer)}</pre>` : '<p class="muted">Left blank.</p>'}
            <details class="lm-ref"><summary>The case, the strong response and the red flags</summary>
              <div class="live-md">${md(c.body_md)}</div>${c.exhibits.map((x) => `<figure class="live-ex"><figcaption class="cap"><b>${esc(x.label)}</b><span>${esc(x.caption)}</span></figcaption><pre>${esc(x.content)}</pre></figure>`).join('')}
              <div class="live-md"><b>Ask:</b> ${md(c.ask_md)}</div>
              <div class="live-staff" style="margin-top:8px"><h4>What a strong response reaches</h4><div class="live-md">${md(c.strong_md)}</div><h4>Red flags</h4><div class="live-md">${md(c.red_flags_md)}</div></div>
            </details>
            ${d.can_precheck ? `<div class="btn-row"><button type="button" class="secondary sm" data-precheck="${c.position}">${rv ? 'Suggest marks again' : 'Suggest marks (AI)'}</button></div>` : ''}
            <div id="lm-ai-${c.position}">${rv ? aiHtml(c, rv) : ''}</div>
          </div>
          <div>
            <h4>Written answer</h4>
            ${c.rubric.map((r) => `<div class="lm-crit"><span>${esc(r.label)}</span><div class="seg sm" role="radiogroup" aria-label="${esc(r.label)}" data-crit="${esc(r.id)}">${segBtns('v', r.max, m.scores[r.id])}</div></div>`).join('')}
            <textarea data-k="note" rows="2" maxlength="4000" placeholder="Note on the written answer">${esc(m.note)}</textarea>
            <h4 style="margin-top:12px">Conversation on this case</h4>
            <div class="lm-crit"><span>How well they defended and extended it (0 to 3)</span><div class="seg sm" role="radiogroup" aria-label="Conversation" data-conv="1">${segBtns('v', 3, m.conversation_score)}</div></div>
            <textarea data-k="conversation_note" rows="2" maxlength="8000" placeholder="What they said on the call">${esc(m.conversation_note)}</textarea>
            ${probes.length || fups.length ? `<details class="lm-asked"${m.asked.length ? ' open' : ''}><summary>Questions asked (${m.asked.length})</summary>
              ${fups.map((f, i) => `<label><input type="checkbox" data-ask="f${i + 1}" ${m.asked.includes(`f${i + 1}`) ? 'checked' : ''}/> <span class="tag">AI follow-up</span> ${esc(f)}</label>`).join('')}
              ${probes.map((p, i) => `<label><input type="checkbox" data-ask="p${i + 1}" ${m.asked.includes(`p${i + 1}`) ? 'checked' : ''}/> <span class="tag">Resume probe</span> ${esc(p.question)}</label>`).join('')}
            </details>` : ''}
          </div>
        </div>
      </section>`;
    };
    const v = (d.mine && d.mine.verdict) || '';
    const oc = (d.mine && d.mine.oncall) || '';
    $('live-mark-body').innerHTML = `
      <p class="muted" style="margin:0 0 10px;font-size:12.5px">Your marks save as you go. ${d.unlocked ? (S.c.canEdit ? 'As a manager you see everyone\'s marks.' : 'You have given your verdict, so you see everyone\'s marks.') : 'Marking is blind: you see other markers\' marks after you give your verdict.'}</p>
      <div class="lm-tabs" role="tablist" aria-label="Cases">${d.cases.map((c) => `<button type="button" role="tab" data-lm-tab="${c.position}" aria-selected="${c.position === M.pos}">Case ${c.position}<span class="st" id="lm-st-${c.position}">${caseState(c)}</span></button>`).join('')}</div>
      ${d.cases.map(caseHtml).join('')}
      <section class="lm-verdict">
        <h3>Your verdict</h3>
        <div class="seg" id="lm-v" role="radiogroup" aria-label="Verdict">${['no', 'hold', 'hire', 'strong'].map((x) => `<button type="button" role="radio" aria-checked="${v === x}" data-v="${x}" class="${v === x ? 'on ' + x : ''}">${VERDICT_LABEL[x]}</button>`).join('')}</div>
        <div class="seg sm" id="lm-oc" role="radiogroup" aria-label="On-call readiness" style="margin-top:8px">${['yes', 'unsure', 'no'].map((x) => `<button type="button" role="radio" aria-checked="${oc === x}" data-v="${x}" class="${oc === x ? 'on' : ''}">${ONCALL_LABEL[x]}</button>`).join('')}</div>
        <div class="two-col"><textarea id="lm-strengths" rows="3" maxlength="8000" placeholder="Strengths">${esc((d.mine && d.mine.strengths) || '')}</textarea><textarea id="lm-concerns" rows="3" maxlength="8000" placeholder="Concerns">${esc((d.mine && d.mine.concerns) || '')}</textarea></div>
        <div class="btn-row"><button type="button" class="primary sm" id="lm-v-save">${v ? 'Update verdict' : 'Give verdict'}</button></div>
        <div id="lm-v-status" class="notice hidden"></div>
      </section>
      <section class="lm-people" id="lm-people">${peopleHtml()}</section>`;
    wireMarking();
    showTotal();
  }

  /** marked: every criterion and the conversation; started: some of it; blank: nothing yet. */
  function caseState(c) {
    const m = myMark(c.position);
    const n = c.rubric.filter((r) => typeof m.scores[r.id] === 'number').length + (m.conversation_score != null ? 1 : 0);
    return n === 0 ? 'not marked' : n === c.rubric.length + 1 ? 'marked' : 'started';
  }
  function showCase(pos) {
    M.pos = pos;
    document.querySelectorAll('#live-mark-body .lm-case').forEach((x) => x.classList.toggle('on', Number(x.dataset.pos) === pos));
    document.querySelectorAll('#live-mark-body [data-lm-tab]').forEach((b) => b.setAttribute('aria-selected', String(Number(b.dataset.lmTab) === pos)));
  }

  function aiHtml(c, rv) {
    return `<div class="lm-ai">
      <div class="lm-ai-h"><b>Suggested marks</b><span class="muted">a suggestion: you decide</span><button type="button" class="secondary sm" data-use="${c.position}">Use these marks</button></div>
      ${rv.evidence.map((e) => `<div class="lm-ev"><span class="pill ${e.score >= 2 ? 'ok' : e.score === 1 ? 'warn' : 'muted'}">${e.score}</span><div><b>${esc(e.label)}</b>${e.quote ? `<blockquote class="${e.quote_found ? '' : 'nf'}">${esc(e.quote)}${e.quote_found ? '' : '<span class="nf-note">Not found in the answer as written: check before relying on it.</span>'}</blockquote>` : ''}<div class="muted">${esc(e.reason)}</div></div></div>`).join('')}
      ${rv.summary ? `<p style="margin:8px 0 0">${esc(rv.summary)}</p>` : ''}
    </div>`;
  }

  function peopleHtml() {
    const d = M.d;
    if (!d.unlocked) return d.others_hidden ? `<p class="muted" style="margin:0">${d.others_hidden} other marker${d.others_hidden === 1 ? ' has' : 's have'} marked this test. You'll see their marks after you give your verdict.</p>` : '';
    if (!d.people.length) return '';
    const c = d.combined;
    return `<h3>Everyone's marks</h3>
      ${c.spread != null && c.spread >= 25 ? `<div class="notice warn">Markers are ${c.spread} points apart: talk it through before deciding.</div>` : ''}
      <div class="table-wrap"><table class="lm-table"><thead><tr><th>Marker</th><th class="tnum">Score</th><th>Verdict</th><th>On-call</th><th>Strengths</th><th>Concerns</th></tr></thead><tbody>
      ${d.people.map((p) => `<tr><td>${esc(p.name)}${p.complete ? '' : '<span class="sub">marking not finished</span>'}</td><td class="tnum">${p.total ?? '—'}</td><td>${p.verdict ? `<span class="pill ${VERDICT_PILL[p.verdict]}">${VERDICT_LABEL[p.verdict]}</span>` : '<span class="muted">—</span>'}</td><td>${esc(ONCALL_LABEL[p.oncall] || '—')}</td><td>${esc(p.strengths)}</td><td>${esc(p.concerns)}</td></tr>`).join('')}
      </tbody></table></div>
      <p class="muted" style="font-size:12.5px;margin:6px 0 0">Candidate score: <b>${c.score ?? '—'}</b>${c.score != null ? ` (mean of ${c.n} marker${c.n === 1 ? '' : 's'}${c.basis === 'marks' ? ' with marks; nobody has given a verdict yet' : ' with a verdict'})` : ''}.</p>`;
  }

  function showTotal() {
    const el = $('lm-total'); if (el) { const t = myTotal(); el.innerHTML = t == null ? '<span class="muted">Not marked yet</span>' : `Your score <b>${t}</b> / 100`; }
    if (M.d) M.d.cases.forEach((c) => { const st = $(`lm-st-${c.position}`); if (st) st.textContent = caseState(c); });
  }

  function setMine(pos, patch) {
    const d = M.d;
    if (!d.mine) d.mine = { scorer_id: d.me.scorer_id, name: d.me.name, marks: [], verdict: null };
    let m = d.mine.marks.find((x) => x.position === pos);
    if (!m) { m = { position: pos, scores: {}, note: '', conversation_score: null, conversation_note: '', asked: [] }; d.mine.marks.push(m); }
    Object.assign(m, patch);
    showTotal();
    const el = $(`lm-saved-${pos}`); if (el) el.textContent = 'Saving…';
    clearTimeout(M.timers[pos]);
    M.timers[pos] = setTimeout(async () => {
      try {
        await api(`/api/admin/live/tests/${encodeURIComponent(M.testId)}/marks/${pos}`, { method: 'PUT', body: JSON.stringify({ scores: m.scores, note: m.note, conversation_score: m.conversation_score, conversation_note: m.conversation_note, asked: m.asked }) });
        const e2 = $(`lm-saved-${pos}`); if (e2) e2.textContent = 'Saved';
      } catch (e) { const e2 = $(`lm-saved-${pos}`); if (e2) e2.textContent = `Not saved: ${e.message}`; }
    }, 700);
  }

  function wireMarking() {
    document.querySelectorAll('#live-mark-body [data-lm-tab]').forEach((b) => b.addEventListener('click', () => showCase(Number(b.dataset.lmTab))));
    document.querySelectorAll('#live-mark-body .lm-case').forEach((sec) => {
      const pos = Number(sec.dataset.pos);
      sec.querySelectorAll('[data-crit] button').forEach((b) => b.addEventListener('click', () => {
        const box = b.parentElement, crit = box.dataset.crit, val = Number(b.dataset.v);
        const m = myMark(pos); const scores = { ...m.scores };
        if (scores[crit] === val) delete scores[crit]; else scores[crit] = val; // a second click clears
        box.querySelectorAll('button').forEach((x) => { const on = scores[crit] === Number(x.dataset.v); x.classList.toggle('on', on); x.setAttribute('aria-checked', on); });
        setMine(pos, { scores });
      }));
      sec.querySelectorAll('[data-conv] button').forEach((b) => b.addEventListener('click', () => {
        const val = Number(b.dataset.v); const cur = myMark(pos).conversation_score;
        const next = cur === val ? null : val;
        b.parentElement.querySelectorAll('button').forEach((x) => { const on = next === Number(x.dataset.v); x.classList.toggle('on', on); x.setAttribute('aria-checked', on); });
        setMine(pos, { conversation_score: next });
      }));
      sec.querySelectorAll('textarea[data-k]').forEach((ta) => ta.addEventListener('input', () => setMine(pos, { [ta.dataset.k]: ta.value })));
      sec.querySelectorAll('[data-ask]').forEach((cb) => cb.addEventListener('change', () => {
        setMine(pos, { asked: [...sec.querySelectorAll('[data-ask]:checked')].map((x) => x.dataset.ask) });
        const sum = sec.querySelector('.lm-asked summary'); if (sum) sum.textContent = `Questions asked (${sec.querySelectorAll('[data-ask]:checked').length})`;
      }));
      const pc = sec.querySelector('[data-precheck]');
      if (pc) pc.addEventListener('click', async () => {
        pc.disabled = true; $(`lm-ai-${pos}`).innerHTML = '<p class="muted">Reading the answer against the rubric… up to a minute.</p>';
        try {
          const r = await api(`/api/admin/live/tests/${encodeURIComponent(M.testId)}/precheck/${pos}`, { method: 'POST', body: '{}' });
          M.d.reviews = M.d.reviews.filter((x) => x.position !== pos).concat([{ position: pos, review: r.review }]);
          M.d.can_precheck && renderMarkingKeep();
        } catch (e) { $(`lm-ai-${pos}`).innerHTML = `<div class="notice warn">${esc(e.message)}</div>`; pc.disabled = false; }
      });
      const use = sec.querySelector('[data-use]');
      if (use) use.addEventListener('click', () => {
        const rv = M.d.reviews.find((x) => x.position === pos).review;
        setMine(pos, { scores: { ...myMark(pos).scores, ...rv.suggested } });
        renderMarkingKeep();
      });
    });
    const pickSeg = (id) => { let val = ''; const box = $(id); box.querySelectorAll('button').forEach((b) => { if (b.classList.contains('on')) val = b.dataset.v; b.addEventListener('click', () => { val = b.dataset.v; box.querySelectorAll('button').forEach((x) => { const on = x === b; x.className = on ? `on ${id === 'lm-v' ? val : ''}`.trim() : ''; x.setAttribute('aria-checked', on); }); }); }); return () => val; };
    const getV = pickSeg('lm-v'), getOc = pickSeg('lm-oc');
    $('lm-v-save').addEventListener('click', async () => {
      if (!getV()) { setNotice('lm-v-status', 'Pick a verdict first.', 'warn'); return; }
      try {
        // Any marks still waiting are saved first.
        for (const p of Object.keys(M.timers)) clearTimeout(M.timers[p]);
        await Promise.all((M.d.mine ? M.d.mine.marks : []).map((m) => api(`/api/admin/live/tests/${encodeURIComponent(M.testId)}/marks/${m.position}`, { method: 'PUT', body: JSON.stringify({ scores: m.scores, note: m.note, conversation_score: m.conversation_score, conversation_note: m.conversation_note, asked: m.asked }) })));
        await api(`/api/admin/live/tests/${encodeURIComponent(M.testId)}/verdict`, { method: 'PUT', body: JSON.stringify({ verdict: getV(), oncall: getOc(), strengths: $('lm-strengths').value, concerns: $('lm-concerns').value }) });
        await openMarking(M.testId, true); refreshCands().catch(() => {});
        setNotice('lm-v-status', 'Verdict saved.', 'ok');
        $('lm-people').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (e) { setNotice('lm-v-status', e.message, 'warn'); }
    });
  }
  function renderMarkingKeep() { const y = window.scrollY; renderMarking(); window.scrollTo({ top: y }); }
  $('live-c-export').addEventListener('click', () => { window.location.href = '/api/admin/live/export.csv'; });

  window.TaloLive = { load };
})();
