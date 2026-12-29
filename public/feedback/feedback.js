/* Talo: a candidate reads the feedback the hiring team wrote for them (src/lib/feedback.ts).
   The link's token is after # in the address, so opening the page doesn't send it
   anywhere; the page sends it only with its own request. No marks are ever shown. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const token = (new URLSearchParams(location.hash.slice(1))).get('t') || '';
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const levelClass = (l) => ({ Strong: 'l-strong', Good: 'l-good', Developing: 'l-developing' }[l] || 'l-needs');
  const msg = (text) => { const m = $('fb-msg'); m.textContent = text; m.classList.toggle('hidden', !text); };

  async function load() {
    if (!token) { $('fb-hello').textContent = ''; msg('This link is incomplete. Please open the link from your email again.'); return; }
    try {
      const res = await fetch(`/api/feedback?t=${encodeURIComponent(token)}`, { cache: 'no-store' });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
      const r = d.report;
      $('fb-hello').textContent = d.name ? `Hello ${d.name}. Thank you for taking our assessment.` : 'Thank you for taking our assessment.';
      const list = (items) => `<ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
      $('fb-body').innerHTML = `<p class="fb-summary">${esc(r.summary)}</p>
        ${r.sections && r.sections.length ? `<h2>By section</h2><div class="fb-sections">${r.sections.map((s) => `<div class="fb-sec"><span>${esc(s.name)}</span><span class="fb-level ${levelClass(s.level)}">${esc(s.level)}</span></div>`).join('')}</div>` : ''}
        ${r.strengths && r.strengths.length ? `<h2>What went well</h2>${list(r.strengths)}` : ''}
        ${r.improve && r.improve.length ? `<h2>What to work on next</h2>${list(r.improve)}` : ''}`;
      $('fb-print').classList.remove('hidden');
    } catch (e) { $('fb-hello').textContent = ''; msg(e.message); }
  }
  $('fb-print').addEventListener('click', () => window.print());
  load();
})();
