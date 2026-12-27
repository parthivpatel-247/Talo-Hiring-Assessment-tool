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
