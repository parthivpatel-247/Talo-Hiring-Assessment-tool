/* The candidate's page for a live interview test: /live/#<token>.
 * Everything from the server is text: it is escaped before it goes into the page.
 * Text saves as you type; the interviewer can add time, swap an untouched case or
 * close the test, and this page picks that up within 10 seconds. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const words = (s) => (String(s || '').trim() ? String(s).trim().split(/\s+/).length : 0);
  const CAT = { incident: 'Incident', database: 'Database', connectivity: 'Connectivity', 'api-cloud': 'API and cloud', 'code-reading': 'Code reading', escalation: 'Escalation', sql: 'SQL', python: 'Python' };
  const token = decodeURIComponent((location.hash || '').replace(/^#/, '')).trim();
  const base = `/api/live/${encodeURIComponent(token)}`;

  let S = null;            // the latest state from the server
  let offset = 0;          // server clock minus this browser's
  let active = 1;
  const texts = {};        // position -> text on this page
  const dirty = new Set();
  const timers = {};
  let saveState = 'saved';
  let submitting = false;
  let tick = null, poll = null;

  function inline(s) {
    return esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/(^|[\s(])_([^_]+)_(?=$|[\s).,;:!?])/g, '$1<i>$2</i>');
  }
  function md(text) {
    return String(text || '').replace(/\r\n/g, '\n').trim().split(/\n{2,}/).filter(Boolean).map((b) => {
      const lines = b.split('\n');
      if (lines.every((l) => /^[-*] /.test(l))) return `<ul>${lines.map((l) => `<li>${inline(l.slice(2))}</li>`).join('')}</ul>`;
      return `<p>${lines.map(inline).join('<br>')}</p>`;
    }).join('');
  }
  const clock = (sec) => { sec = Math.max(0, Math.round(sec)); const m = Math.floor(sec / 60), s = sec % 60; return `${m}:${String(s).padStart(2, '0')}`; };
  const serverNow = () => Date.now() + offset;

  async function api(path, opts = {}) {
    const res = await fetch(base + path, { ...opts, headers: opts.body ? { 'Content-Type': 'application/json' } : {}, cache: 'no-store', credentials: 'omit' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(body.error || `Something went wrong (${res.status}).`); e.status = res.status; throw e; }
    return body;
  }

  let toastT = null;
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), 3500); }

  function header(s) {
    $('who').innerHTML = s ? `<span class="n">${esc(s.candidate_name)}</span><span class="r">${esc(s.role)}</span>` : '';
  }

  /* Takes a new state from the server. Local text is kept, except for a case that was swapped. */
  function absorb(s) {
    const prevTitles = S && S.cases ? Object.fromEntries(S.cases.map((c) => [c.position, c.title])) : null;
    offset = s.server_now - Date.now();
    S = s;
    if (s.status === 'started') {
      for (const c of s.cases) {
        if (prevTitles && prevTitles[c.position] && prevTitles[c.position] !== c.title) { texts[c.position] = ''; dirty.delete(c.position); toast(`Your interviewer replaced case ${c.position}.`); }
        else if (texts[c.position] == null) texts[c.position] = (s.answers.find((a) => a.position === c.position) || {}).text || '';
      }
    }
    render();
  }

  function render() {
    header(S);
    const started = S.status === 'started';
    $('clock').classList.toggle('hidden', !started);
    $('timeline').classList.toggle('hidden', !started);
    if (S.status === 'issued') return renderStart();
    if (started) return renderExam();
    stopTimers();
    if (S.status === 'submitted') return renderDone();
    $('app').innerHTML = `<div class="sheet"><h1>${S.status === 'expired' ? 'This link has expired.' : 'This link was withdrawn.'}</h1><p class="lede">Ask your interviewer for a new one.${S.started_at ? ' Nothing you wrote has been lost.' : ''}</p></div>`;
  }

  function renderStart() {
    const mins = Math.round(S.duration_sec / 60), n = S.case_count;
    $('app').innerHTML = `<div class="sheet">
      <p class="over">${esc(S.role)}</p>
      <h1>${n === 1 ? 'One case' : `${n} cases`}. ${mins} minutes. One clock.</h1>
      <p class="lede">You'll talk through your reasoning with your interviewer afterwards, so write your thinking down, not just the conclusion. A partial answer that shows the reasoning scores better than a confident one without it.</p>
      <ol class="rules">
        <li><b>1</b><span>The cases share one ${mins}-minute clock. Move between them freely and answer in any order.</span></li>
        <li><b>2</b><span>Your writing saves as you type. Refreshing the page or dropping off the call won't lose it.</span></li>
        <li><b>3</b><span>Search and documentation are allowed. Copy and paste are turned off on this page, and each attempt is shown to your interviewer, as is leaving this tab.</span></li>
        <li><b>4</b><span>The clock starts when you begin and doesn't pause. Hand it in early if you finish early.</span></li>
      </ol>
      <div class="ident"><span><span class="nm">${esc(S.candidate_name)}</span>${S.interviewer ? `<span class="muted"> · ${esc(S.interviewer)} interviewing</span>` : ''}</span><span class="muted">Not you? Say so on the call before you begin.</span></div>
      <div id="start-err" class="msg bad hidden" style="margin-bottom:16px"></div>
      <div class="go"><button class="primary lg" id="begin" type="button">Begin the test</button><p class="fine">Your interviewer is on the call. Ask anything about the format first.</p></div>
    </div>`;
    $('begin').addEventListener('click', async () => {
      $('begin').disabled = true;
      try { absorb(await api('/start', { method: 'POST' })); startTimers(); }
      catch (e) { $('begin').disabled = false; $('start-err').textContent = e.message; $('start-err').classList.remove('hidden'); }
    });
  }

  function caseStatus(p) { const w = words(texts[p]); return w === 0 ? '' : w < 60 ? 'started' : 'answered'; }

  function renderExam() {
    const n = S.cases.length;
    if (!S.cases.some((c) => c.position === active)) active = S.cases[0].position;
    const q = S.cases.find((c) => c.position === active);
    const keepFocus = document.activeElement && document.activeElement.id === 'answer';
    const sel = keepFocus ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    $('app').innerHTML = `
      <div class="split">
        <section class="case" aria-label="Case ${q.position}">
          <div class="tabs" role="tablist" aria-label="Cases">${S.cases.map((c) => `<button class="tab" type="button" role="tab" data-pos="${c.position}" aria-selected="${c.position === active}">Case ${c.position}<span class="st">${caseStatus(c.position)}</span></button>`).join('')}</div>
          <h1 class="qtitle">${esc(q.title)}</h1>
          <p class="qmeta">${esc(CAT[q.category] || q.category)} · about ${q.time_hint_min} minutes</p>
          <div class="md">${md(q.body_md)}</div>
          ${q.exhibits.map((x) => `<figure class="ex"><figcaption class="cap"><b>${esc(x.label)}</b><span>${esc(x.caption)}</span></figcaption><pre>${esc(x.content)}</pre></figure>`).join('')}
          <div class="ask"><div class="md">${md(q.ask_md)}</div></div>
        </section>
        <section class="response">
          <div class="rhd"><label for="answer">Your answer to case ${q.position}</label><span class="savest" id="savest"><i></i><span></span></span></div>
          <textarea id="answer" class="answer" spellcheck="true" maxlength="20000" placeholder="Start anywhere. Bullet points are fine."></textarea>
          <div class="rft"><span class="cnt" id="cnt"></span><div class="navb"><button type="button" id="prev" ${active === S.cases[0].position ? 'disabled' : ''}>Previous case</button><button type="button" id="next">${active === S.cases[n - 1].position ? 'Back to case 1' : 'Next case'}</button></div></div>
        </section>
      </div>
      <div class="submit"><p>Everything saves as you type. A case you leave blank is recorded as skipped.</p><button class="primary" type="button" id="submit">Hand in the test</button></div>`;
    const ta = $('answer');
    ta.value = texts[active] || '';
    if (keepFocus) { ta.focus(); try { ta.setSelectionRange(sel[0], sel[1]); } catch (e) { /* ignore */ } }
    ta.addEventListener('input', () => onType(active, ta.value));
    ta.addEventListener('blur', () => { if (dirty.has(active)) { clearTimeout(timers[active]); flush(active); } });
    document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => go(Number(b.dataset.pos))));
    $('prev').addEventListener('click', () => { const i = S.cases.findIndex((c) => c.position === active); if (i > 0) go(S.cases[i - 1].position); });
    $('next').addEventListener('click', () => { const i = S.cases.findIndex((c) => c.position === active); go(S.cases[(i + 1) % n].position); });
    $('submit').addEventListener('click', () => { if (confirm('Hand in the test now? You can\'t edit after this.')) submit(); });
    showSave(); showCount(); tickClock();
  }

  function go(p) {
    if (p === active) return;
    if (dirty.has(active)) { clearTimeout(timers[active]); flush(active); }
    active = p; renderExam(); window.scrollTo({ top: 0 });
    send('view', { position: p });
  }

  function showSave() {
    const el = $('savest'); if (!el) return;
    el.className = 'savest' + (saveState === 'saving' ? ' busy' : saveState === 'failed' ? ' bad' : '');
    el.lastChild.textContent = saveState === 'saved' ? 'Saved' : saveState === 'saving' ? 'Saving…' : 'Not saved yet. Retrying.';
  }
  function showCount() { const el = $('cnt'); if (el) el.textContent = `${words(texts[active])} words`; }

  function onType(p, value) {
    texts[p] = value; dirty.add(p); saveState = 'saving'; showSave(); showCount();
    const tab = document.querySelector(`.tab[data-pos="${p}"] .st`); if (tab) tab.textContent = caseStatus(p);
    clearTimeout(timers[p]); timers[p] = setTimeout(() => flush(p), 1200);
  }

  async function flush(p) {
    const text = texts[p] || '';
    saveState = 'saving'; showSave();
    try {
      const r = await api('/answer', { method: 'PUT', body: JSON.stringify({ position: p, text }) });
      offset = r.server_now - Date.now();
      if ((texts[p] || '') === text) dirty.delete(p);
      saveState = dirty.size ? 'saving' : 'saved';
    } catch (e) {
      if (e.status === 409) { absorb(await api('')); return; }
      saveState = 'failed';
      clearTimeout(timers[p]); timers[p] = setTimeout(() => flush(p), 4000); // keep trying
    }
    showSave();
  }

  async function submit() {
    if (submitting) return;
    submitting = true;
    const btn = $('submit'); if (btn) btn.disabled = true;
    for (const p of [...dirty]) { clearTimeout(timers[p]); await flush(p); }
    try { absorb(await api('/submit', { method: 'POST' })); }
    catch (e) { submitting = false; if (btn) btn.disabled = false; toast(e.message); }
  }

  function tickClock() {
    if (!S || S.status !== 'started' || !S.deadline) return;
    const left = (S.deadline - serverNow()) / 1000;
    const total = S.duration_sec;
    const late = left <= 300;
    $('clock-t').textContent = clock(left);
    $('clock').classList.toggle('late', late);
    $('timeline').classList.toggle('late', late);
    $('timeline-i').style.width = `${Math.min(100, Math.max(0, ((total - left) / total) * 100)).toFixed(2)}%`;
    if (left <= 0) submit();
  }

  function startTimers() {
    stopTimers();
    tick = setInterval(tickClock, 500);
    poll = setInterval(async () => {
      try {
        const s = await api('');
        const changed = !S || s.status !== S.status || s.deadline !== S.deadline || s.cases.map((c) => c.title).join('|') !== S.cases.map((c) => c.title).join('|');
        if (changed) {
          if (S && s.deadline > S.deadline) toast(`Your interviewer added ${Math.round((s.deadline - S.deadline) / 60000)} minutes.`);
          absorb(s);
        } else offset = s.server_now - Date.now();
      } catch (e) { /* the next poll tries again */ }
    }, 10000);
  }
  function stopTimers() { clearInterval(tick); clearInterval(poll); tick = poll = null; }

  function renderDone() {
    const reason = S.submit_reason;
    const filled = S.recap.filter((r) => r.words > 0).length;
    $('app').innerHTML = `<div class="sheet">
      <p class="okline">${reason === 'interviewer' ? 'Closed by your interviewer' : reason === 'timeout' ? 'Time is up' : 'Handed in'}</p>
      <h1 style="margin-top:16px">${reason === 'interviewer' ? 'Your interviewer has closed the test.' : `${filled} of ${S.recap.length} answers in.`}</h1>
      <p class="lede">Everything you wrote is saved. Your interviewer has your answers and will pick up from here on the call.</p>
      <ul class="recap">${S.recap.map((r) => `<li><span>${esc(r.title)}</span><span>${r.words} words</span></li>`).join('')}</ul>
      <p class="fine" style="margin-top:22px">Reference ${esc(S.reference)}.</p>
    </div>`;
  }

  /* What the interviewer sees: leaving the tab, and attempts to copy, cut, paste or drop text. */
  function send(type, meta) { if (S && S.status === 'started') fetch(base + '/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type, meta }), credentials: 'omit', keepalive: true }).catch(() => {}); }
  const inTest = () => S && S.status === 'started';
  document.addEventListener('visibilitychange', () => { if (inTest()) send(document.hidden ? 'blur' : 'focus', { position: active }); });
  document.addEventListener('paste', (e) => { if (!inTest()) return; e.preventDefault(); send('paste_blocked', { chars: ((e.clipboardData && e.clipboardData.getData('text')) || '').length, position: active }); toast('Pasting is turned off in this test. Type your answer.'); });
  document.addEventListener('copy', (e) => { if (!inTest()) return; e.preventDefault(); send('copy_blocked', { chars: String(window.getSelection() || '').length, position: active }); toast('Copying is turned off in this test.'); });
  document.addEventListener('cut', (e) => { if (!inTest()) return; e.preventDefault(); send('cut_blocked', { chars: String(window.getSelection() || '').length, position: active }); toast('Cutting is turned off in this test.'); });
  document.addEventListener('drop', (e) => { if (!inTest()) return; e.preventDefault(); send('drop_blocked', { chars: ((e.dataTransfer && e.dataTransfer.getData('text')) || '').length, position: active }); toast('Dropping text in is turned off in this test.'); });
  document.addEventListener('dragstart', (e) => { if (inTest()) e.preventDefault(); });
  document.addEventListener('dragover', (e) => { if (inTest()) e.preventDefault(); });
  document.addEventListener('contextmenu', (e) => { if (!inTest()) return; e.preventDefault(); send('contextmenu_blocked', { position: active }); });

  async function boot() {
    if (!/^[A-Za-z0-9_-]{40,64}$/.test(token)) {
      $('app').innerHTML = '<div class="sheet"><h1>This link doesn\'t look complete.</h1><p class="lede">Open the whole link your interviewer sent, or ask them to send it again.</p></div>';
      return;
    }
    try {
      absorb(await api(''));
      if (S.status === 'started') { startTimers(); send('view', { position: active }); }
    } catch (e) {
      $('app').innerHTML = `<div class="sheet"><h1>This link doesn't work.</h1><p class="lede">${esc(e.message)}</p></div>`;
    }
  }
  boot();
})();
