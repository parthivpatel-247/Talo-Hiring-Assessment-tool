/* Test room: who is in the test right now (both teams). Loaded after admin.js and
 * uses its globals (api, $, escapeHtml, IS_MANAGER, IS_DOCS, START_OPEN, showDetail).
 * Polls GET /api/admin/proctor every 10 s while the page is open and the tab is visible;
 * between polls the clocks of online candidates count down locally. */
(function () {
  'use strict';
  const POLL_MS = 10000;
  let data = null, fetchedAt = 0, timer = null, tick = null, shown = false, filter = 'all', busy = false;

  const mmss = (s) => {
    s = Math.max(0, Math.round(s));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const ago = (s) => s == null ? 'never' : s < 15 ? 'just now' : s < 90 ? `${s} s ago` : s < 5400 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`;
  const elapsed = () => (Date.now() - fetchedAt) / 1000;

  function live(r) {
    const e = elapsed();
    const lastSeen = r.lastSeenSecondsAgo == null ? null : Math.round(r.lastSeenSecondsAgo + e);
    const online = lastSeen != null && lastSeen <= data.offlineAfter;
    const left = r.online ? Math.max(0, r.secondsLeft - e) : r.secondsLeft; // offline clocks are paused
    return { lastSeen, online, left };
  }

  function renderHead() {
    const pill = $('room-open-pill'), btn = $('room-open-btn');
    if (data && 'window' in data) TEST_WINDOW = data.window || null;
    const open = data ? data.open : testOpenNow();
    $('room-sched').textContent = TEST_WINDOW ? scheduleText(TEST_WINDOW) : '';
    pill.textContent = open ? 'Open' : 'Closed';
    pill.className = 'pill ' + (open ? 'ok' : 'warn');
    btn.textContent = open ? 'Close the test' : 'Open the test';
    btn.className = open ? 'secondary sm' : 'primary sm';
    btn.disabled = !IS_MANAGER;
    btn.title = IS_MANAGER ? (open ? 'Nobody new can start; candidates already in the test carry on' : 'Candidates who have signed in can start') : 'Only a manager can open or close the test';
  }

  function render() {
    if (!data) return;
    renderHead();
    const rows = data.rows.map((r) => ({ r, l: live(r) }));
    const online = rows.filter((x) => x.l.online).length;
    const tile = (n, l, cls) => `<div class="stat${cls ? ' ' + cls : ''}"><div class="top"></div><div class="n">${n}</div><div class="l">${l}</div></div>`;
    $('room-stats').innerHTML =
      tile(rows.length, 'In the test') + tile(online, 'Online') +
      tile(rows.length - online, 'Connection lost', rows.length - online ? 'room-bad' : '') +
      tile(data.counts.waiting, 'Not started yet') + tile(data.counts.finished, 'Finished (last 3 h)');
    const badge = $('nav-room');
    badge.textContent = rows.length; badge.classList.toggle('hidden', !rows.length);

    const q = ($('room-search').value || '').trim().toLowerCase();
    const shownRows = rows.filter(({ r, l }) => {
      if (filter === 'offline' && l.online) return false;
      if (filter === 'flags' && !(r.leftTest || r.pastes)) return false;
      if (filter === 'low' && l.left >= 600) return false;
      if (q && ![r.name, r.email, r.college].some((v) => String(v || '').toLowerCase().includes(q))) return false;
      return true;
    }).sort((a, b) => (a.l.online - b.l.online) || (a.l.left - b.l.left));
    const parts = new Set(rows.map((x) => x.r.part));
    $('room-table').tBodies[0].innerHTML = shownRows.map(({ r, l }) => {
      const pct = r.questions ? Math.round((r.answered / r.questions) * 100) : 0;
      const time = l.online
        ? `<span class="room-time${l.left < 300 ? ' low' : ''}" data-left="${r.id}">${mmss(l.left)}</span>`
        : `<span class="room-time">${mmss(l.left)}</span> <span class="pill muted">paused</span>`;
      const more = IS_MANAGER
        ? `<button class="secondary sm" type="button" data-addtime="${escapeHtml(r.id)}" data-min="5" title="Give 5 more minutes">+5</button><button class="secondary sm" type="button" data-addtime="${escapeHtml(r.id)}" data-min="10" title="Give 10 more minutes">+10</button>`
        : '';
      return `<tr class="${l.online ? '' : 'room-off'}">
        <td><div class="room-name">${escapeHtml(r.name || r.email || r.id)}${r.extraPct ? ` <span class="pill info" title="Extra time on every part">+${r.extraPct}% time</span>` : ''}${r.revoked ? ' <span class="pill danger">access ended</span>' : ''}</div><div class="muted sm-text">${escapeHtml(r.college || r.email || '')}</div></td>
        <td>${parts.size > 1 || IS_DOCS || r.part === 2 ? `Part ${r.part}` : 'Test'}</td>
        <td>${time}</td>
        <td><span class="${l.online ? 'room-on' : 'room-warn'}">${ago(l.lastSeen)}</span></td>
        <td><div class="room-prog" title="${r.answered} of ${r.questions} answered"><span style="width:${pct}%"></span></div><span class="sm-text">${r.answered}/${r.questions}</span></td>
        <td>${r.leftTest ? `<span class="room-warn">${r.leftTest}</span>` : '<span class="muted">0</span>'}</td>
        <td>${r.pastes ? `<span class="room-warn">${r.pastes}</span>` : '<span class="muted">0</span>'}</td>
        <td class="room-act">${more}<button class="secondary sm" type="button" data-roomopen="${escapeHtml(r.id)}">Open</button></td>
      </tr>`;
    }).join('');
    $('room-empty').classList.toggle('hidden', rows.length > 0);
    if (rows.length && !shownRows.length) $('room-table').tBodies[0].innerHTML = '<tr><td colspan="8" class="muted">No one matches this filter.</td></tr>';
    stamp();
  }

  function stamp() {
    if (!data) return;
    const e = Math.round(elapsed());
    $('room-updated').textContent = (data.truncated ? `Showing the first ${data.rows.length}. ` : '') + (e < 3 ? 'Updated just now' : `Updated ${e} s ago`);
  }

  // Local 1 s countdown between polls (only the clock cells and the "updated" note).
  function onTick() {
    if (!data) return;
    stamp();
    document.querySelectorAll('#room-table [data-left]').forEach((el) => {
      const r = data.rows.find((x) => x.id === el.dataset.left);
      if (!r) return;
      const left = Math.max(0, r.secondsLeft - elapsed());
      el.textContent = mmss(left);
      el.classList.toggle('low', left < 300);
    });
  }

  async function load() {
    if (busy) return;
    busy = true;
    try {
      data = await api('/api/admin/proctor');
      fetchedAt = Date.now();
      render();
    } catch (e) {
      $('room-updated').textContent = 'Could not refresh: ' + e.message;
    } finally { busy = false; }
  }

  function schedule() {
    clearInterval(timer); clearInterval(tick); timer = tick = null;
    if (!shown || document.hidden) return;
    load();
    timer = setInterval(load, POLL_MS);
    tick = setInterval(onTick, 1000);
  }

  async function addTime(url, minutes, label) {
    if (!confirm(`Give ${label} ${minutes} more minutes? Their clock and hard end time move by ${minutes} minutes.`)) return;
    try {
      const r = await api(url, { method: 'POST', body: JSON.stringify({ minutes }) });
      $('room-updated').textContent = r.count != null ? `Added ${minutes} min for ${r.count} candidate${r.count === 1 ? '' : 's'}.` : `Added ${minutes} min.`;
      load();
    } catch (e) { alert('Could not add time: ' + e.message); }
  }

  $('room-table').addEventListener('click', (ev) => {
    const add = ev.target.closest('[data-addtime]');
    if (add) {
      const r = data && data.rows.find((x) => x.id === add.dataset.addtime);
      addTime(`/api/admin/candidates/${encodeURIComponent(add.dataset.addtime)}/add-time`, Number(add.dataset.min), r ? r.name || r.email : 'this candidate');
      return;
    }
    const open = ev.target.closest('[data-roomopen]');
    if (open && typeof showDetail === 'function') showDetail(open.dataset.roomopen);
  });
  $('room-all-btn').addEventListener('click', () => {
    if (!data || !data.rows.length) { alert('Nobody is in the test right now.'); return; }
    addTime('/api/admin/add-time-all', Number($('room-all-min').value), `everyone in the test (${data.rows.length})`);
  });
  document.querySelectorAll('[data-room-filter]').forEach((b) => b.addEventListener('click', () => {
    filter = b.dataset.roomFilter;
    document.querySelectorAll('[data-room-filter]').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); });
    render();
  }));
  $('room-search').addEventListener('input', render);
  $('room-refresh').addEventListener('click', load);
  $('room-open-btn').addEventListener('click', async () => {
    const next = !(data ? data.open : testOpenNow());
    const what = IS_DOCS ? 'Part 1' : 'the test';
    if (!confirm((next ? `Open the test? Candidates who have signed in can then start ${what}.` : `Close the test? Candidates already in the test carry on; nobody new can start ${what}.`) + (TEST_WINDOW ? ' This removes the schedule.' : ''))) return;
    $('room-open-btn').disabled = true;
    try {
      const r = await api('/api/admin/start-open', { method: 'POST', body: JSON.stringify({ open: next }) });
      START_OPEN = !!r.startOpen; TEST_WINDOW = null;
      if (data) { data.open = START_OPEN; data.window = null; }
      if (typeof renderDocsOpen === 'function') renderDocsOpen();
    } catch (e) { alert('Could not change the test status: ' + e.message); }
    finally { renderHead(); }
  });
  document.addEventListener('visibilitychange', schedule);

  window.TaloRoom = { visible(on) { if (on === shown) return; shown = on; if (on) renderHead(); schedule(); }, load };
})();
