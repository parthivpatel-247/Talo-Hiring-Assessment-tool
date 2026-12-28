/* Talo: a shortlisted candidate picks an interview time (src/lib/booking.ts). The link's
   token is in the page address after #, so opening the page doesn't send it anywhere;
   the page sends it only with its own requests. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const token = (new URLSearchParams(location.hash.slice(1))).get('t') || '';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local time';
  $('book-tz').textContent = tz;
  const day = (iso) => new Date(iso).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  const time = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const msg = (text, ok) => { const m = $('book-msg'); m.textContent = text; m.className = `notice${ok ? ' ok' : ''}`; m.classList.toggle('hidden', !text); };

  async function call(method, body) {
    const res = await fetch(method === 'GET' ? `/api/booking?t=${encodeURIComponent(token)}` : '/api/booking', {
      method, headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
      body: method === 'GET' ? undefined : JSON.stringify({ t: token, ...(body || {}) }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  }

  function render(d) {
    $('book-hello').textContent = d.name ? `Hello ${d.name}. Choose a time that works for you.` : 'Choose a time that works for you.';
    const b = d.booked;
    $('book-current').innerHTML = b ? `<div class="booked"><span class="muted">Your interview</span>
      <strong>${esc(day(b.startsAt))}, ${esc(time(b.startsAt))} (${b.minutes} minutes)</strong>
      ${b.place ? `<div>Where: ${/^https:\/\//i.test(b.place) ? `<a href="${esc(b.place)}" target="_blank" rel="noopener noreferrer">${esc(b.place)}</a>` : esc(b.place)}</div>` : ''}
      ${b.interviewer && !/@/.test(b.interviewer) ? `<div>With: ${esc(b.interviewer)}</div>` : ''}
      <div class="actions"><button class="secondary" type="button" id="book-cancel">Cancel this time</button></div></div>` : '';
    const groups = new Map();
    for (const s of d.free) { const k = day(s.startsAt); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
    $('book-slots').innerHTML = d.free.length
      ? `<h2 style="font-size:1.05rem;margin:18px 0 0;text-align:left">${b ? 'Or change to another time' : 'Free times'}</h2>` + [...groups].map(([k, list]) => `<div class="slot-day">${esc(k)}</div><div class="slot-grid">${list.map((s) => `<button type="button" class="secondary" data-slot="${esc(s.id)}">${esc(time(s.startsAt))} · ${s.minutes} min</button>`).join('')}</div>`).join('')
      : (b ? '' : '<p class="muted">No free times right now. Please check again later, or reply to the email you got.</p>');
    const cancel = $('book-cancel');
    if (cancel) cancel.addEventListener('click', async () => {
      if (!confirm('Cancel your interview time?')) return;
      try { render({ ...(await call('DELETE')), ...(await call('GET')) }); msg('Your time was cancelled. Pick another when you can.', true); } catch (e) { msg(e.message); }
    });
  }

  $('book-slots').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-slot]'); if (!btn) return;
    document.querySelectorAll('[data-slot]').forEach((x) => { x.disabled = true; });
    try {
      await call('POST', { slotId: btn.dataset.slot });
      render(await call('GET'));
      msg('Booked. You will get an email with the details if email is set up; this page always shows your time.', true);
    } catch (err) { msg(err.message); try { render(await call('GET')); } catch { /* keep */ } }
  });

  if (!token) { $('book-hello').textContent = 'This link is incomplete. Open the whole link from your email.'; return; }
  call('GET').then(render).catch((e) => { $('book-hello').textContent = e.message; });
})();
