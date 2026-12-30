// Talo product site (/): the light/dark switch (same setting as every Talo page) and
// the menu on narrow screens.
(function () {
  const theme = document.getElementById('theme-toggle');
  if (theme) theme.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('talo-theme', next); } catch (e) { /* private mode */ }
  });
  const nav = document.getElementById('nav');
  const toggle = document.getElementById('nav-toggle');
  if (nav && toggle) {
    const set = (open) => { nav.classList.toggle('open', open); toggle.setAttribute('aria-expanded', String(open)); };
    toggle.addEventListener('click', () => set(!nav.classList.contains('open')));
    nav.addEventListener('click', (e) => { if (e.target.closest('a')) set(false); });
  }
})();

// "Use Talo for your company": shown only when company workspaces are switched on.
(function () {
  const box = document.getElementById('for-companies');
  const form = document.getElementById('signup-form');
  if (!box || !form) return;
  fetch('/api/signup').then((r) => r.json()).then((r) => { if (r && r.open) box.classList.remove('hidden'); }).catch(() => {});
  const msg = document.getElementById('signup-msg');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form).entries());
    data.slug = String(data.slug || '').trim().toLowerCase();
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true; msg.textContent = 'Sending…'; msg.className = 'small';
    try {
      const res = await fetch('/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || 'Something went wrong. Try again.');
      form.reset(); msg.textContent = r.message; msg.className = 'small ok';
    } catch (err) { msg.textContent = err.message; msg.className = 'small err'; }
    finally { btn.disabled = false; }
  });
})();
