/* Candidate assessment flow — split-screen written answers.
 * Privacy: the server never sends any score/marks, so nothing here can display
 * or leak them. Answers are limited to 1000 words and autosaved. */

const $ = (id) => document.getElementById(id);
const show = (id) => { const el = $(id); if (el) el.classList.remove('hidden'); if (id === 'done-section') renderRating(); };
// Rating the test after submitting (src/lib/rating.ts): the token comes with the start of
// Part 1, because the sign-in ends at submit. Without it (e.g. after a reload) no form.
let RATE_TOKEN = '';
function renderRating() {
  const box = document.getElementById('rate-box');
  if (!box || !RATE_TOKEN || box.dataset.done) return;
  box.classList.remove('hidden');
  box.innerHTML = `<p class="rate-q">How was the test for you?</p>
    <div class="rate-stars" role="radiogroup" aria-label="Rating">${[1, 2, 3, 4, 5].map((n) => `<button type="button" class="rate-star" role="radio" aria-checked="false" data-stars="${n}" aria-label="${n} of 5">★</button>`).join('')}</div>
    <textarea id="rate-comment" rows="3" maxlength="1000" placeholder="Anything that didn't work, or could be clearer? (optional)"></textarea>
    <button type="button" class="secondary" id="rate-send" disabled>Send</button>
    <p class="rate-note" id="rate-note"></p>`;
  let stars = 0;
  box.querySelectorAll('.rate-star').forEach((b) => b.addEventListener('click', () => {
    stars = Number(b.dataset.stars);
    box.querySelectorAll('.rate-star').forEach((x) => { const on = Number(x.dataset.stars) <= stars; x.classList.toggle('on', on); x.setAttribute('aria-checked', String(Number(x.dataset.stars) === stars)); });
    document.getElementById('rate-send').disabled = false;
  }));
  document.getElementById('rate-send').addEventListener('click', async () => {
    const btn = document.getElementById('rate-send'); btn.disabled = true;
    try {
      const res = await fetch('/api/rating', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: RATE_TOKEN, stars, comment: document.getElementById('rate-comment').value }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not send. Please try again.');
      box.dataset.done = '1';
      box.innerHTML = '<p class="rate-q">Thank you for the feedback.</p>';
    } catch (e) { document.getElementById('rate-note').textContent = e.message; btn.disabled = false; }
  });
}
const hide = (id) => { const el = $(id); if (el) el.classList.add('hidden'); };
const WORD_LIMIT = 1000;
// Which site this page belongs to. The writers' site (two-part writing test) serves
// a page with <body data-team="docs">; the support test's page has no team attribute.
const TEAM = document.body && document.body.dataset.team === 'docs' ? 'docs' : 'support';
const IS_DOCS = TEAM === 'docs';
// Candidates may run their SQL / Python (Assessment settings, "Candidates can run their code").
let RUN_CODE = false;
// Languages Hevo's code-running server can run (any language; src/lib/coderunner.ts), if it is set up.
let RUN_SERVER = new Set();
// Both teams on one Talo: the Writers page lives at /writers/ and its calls go to
// /api/writers/…, which the server runs against the Writers team's database.
const API_BASE = IS_DOCS && /^\/writers(\/|$)/.test(location.pathname) ? '/api/writers/' : '/api/';
const apiUrl = (path) => (API_BASE === '/api/' ? path : path.replace(/^\/api\//, API_BASE));
// Two parts (closed book, then open book). Always on the writers' site; on the support
// site it follows Assessment settings, fixed per candidate when Part 1 starts (the
// server says which in /api/candidate/me).
let TWO_PART = IS_DOCS;
let DEFAULT_WORDS = 1000;
// Per-question word limit (writers' questions carry their own); support uses WORD_LIMIT.
// Writers' site: the clock syncs every 30 s and the same request saves the answer
// being typed (support: 10 s sync + a separate 15 s autosave). Fewer requests and
// database writes keep a full drive inside Cloudflare's free daily limits.
const HEARTBEAT_MS = IS_DOCS ? 30000 : 10000;
const HEARTBEAT_FAILS_BEFORE_OFFLINE = IS_DOCS ? 1 : 2;
function limitFor(q) { return (q && Number(q.wordLimit) > 0) ? Number(q.wordLimit) : (DEFAULT_WORDS || WORD_LIMIT); }
// Support: wording that changes when the test has two parts.
function applyTwoPartUi() {
  if (IS_DOCS) return;
  const note = $('two-part-note'); if (note) note.classList.toggle('hidden', !TWO_PART);
  const sub = $('part1-submit-btn'); if (sub) sub.textContent = TWO_PART ? 'Submit Part 1' : 'Submit assessment';
}

// Theme toggle
(function initTheme() {
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('talo-theme', next); } catch (e) {}
  });
})();

// Fill the duration / word-limit / grace figures shown on the intro page from the
// live config, so they always match what the assessment actually enforces (the
// admin can change the assessment length).
(function fillMeta() {
  function setAll(cls, value) {
    document.querySelectorAll('.' + cls).forEach((el) => { el.textContent = String(value); });
  }
  function run() {
    setAll('js-words', WORD_LIMIT);
    setAll('js-grace', RETURN_GRACE_SECONDS);
    fetch(apiUrl('/api/candidate/config'), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg) => {
        if (cfg && cfg.assessmentMinutes) setAll('js-min', cfg.assessmentMinutes);
        if (cfg && cfg.photo) Photo.enable();
        if (cfg && cfg.photo && cfg.video) { Photo.video = true; const n = $('photo-note'); if (n) n.textContent = 'This test uses your camera: one photo and a 10-second video clip (no sound) when you begin, and up to two more of each at random times. Only the hiring team sees them, and they are deleted after 15 days. If you don\'t allow the camera, you can still take the test.'; }
        if (cfg && cfg.runCode) RUN_CODE = true;
        if (cfg && Array.isArray(cfg.runServer)) RUN_SERVER = new Set(cfg.runServer);
        if (cfg && cfg.brand) applyBrand(cfg.brand);
        if (!IS_DOCS && cfg && cfg.questions) { setAll('js-qcount', cfg.questions); setAll('js-qcount-s', cfg.questions === 1 ? '' : 's'); }
        if (!IS_DOCS && cfg && Number(cfg.wordLimit) > 0) { DEFAULT_WORDS = Number(cfg.wordLimit); setAll('js-words', DEFAULT_WORDS); }
        if (!IS_DOCS && cfg) {
          // Before sign-in the setting decides; after sign-in /me (the attempt's own) wins.
          if (!signedIn) TWO_PART = !!cfg.twoPart;
          if (cfg.parts && cfg.parts.part2) {
            setAll('js-p2q', cfg.parts.part2.questions); setAll('js-p2min', cfg.parts.part2.minutes);
            setAll('js-p2q-s', cfg.parts.part2.questions === 1 ? '' : 's');
          }
          applyTwoPartUi();
        }
        if (IS_DOCS && cfg && cfg.parts) {
          setAll('js-p1q', cfg.parts.part1.questions); setAll('js-p1min', cfg.parts.part1.minutes);
          setAll('js-p2q', cfg.parts.part2.questions); setAll('js-p2min', cfg.parts.part2.minutes);
          setAll('js-p1q-s', cfg.parts.part1.questions === 1 ? '' : 's'); setAll('js-p2q-s', cfg.parts.part2.questions === 1 ? '' : 's');
          setAll('js-total', cfg.parts.part1.minutes + cfg.parts.part2.minutes);
          // "1 Hour 15 Minutes": both parts together, following Assessment length in admin.
          const total = cfg.parts.part1.minutes + cfg.parts.part2.minutes;
          const h = Math.floor(total / 60), m = total % 60;
          setAll('js-duration', [h ? `${h} Hour${h === 1 ? '' : 's'}` : '', m ? `${m} Minute${m === 1 ? '' : 's'}` : ''].filter(Boolean).join(' '));
        }
      })
      .catch(() => {});
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
})();

// A company workspace's name and logo on its candidate page (src/lib/workspace-settings.ts).
function applyBrand(b) {
  document.querySelectorAll('.brand-by').forEach((el) => { el.textContent = `for ${b.name}`; });
  document.querySelectorAll('.footnote').forEach((el) => { el.textContent = el.textContent.replace('Talo by Hevo', `Talo for ${b.name}`); });
  if (b.logo) document.querySelectorAll('.brand-text').forEach((el) => {
    if (el.parentElement.querySelector('.ws-logo')) return;
    const img = document.createElement('img'); img.src = b.logo; img.alt = b.name; img.className = 'ws-logo';
    el.insertAdjacentElement('beforebegin', img);
  });
}

// Python runner for "Run on the examples" (public/pycheck/run.js), loaded on the first click.
let runnerLoading = null;
function loadRunner() {
  if (window.TaloPyCheck) return Promise.resolve();
  if (!runnerLoading) runnerLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = '/pycheck/run.js?v=6';
    s.onload = () => resolve(); s.onerror = () => { runnerLoading = null; reject(new Error('Could not load the runner. Check your connection and try again.')); };
    document.head.appendChild(s);
  });
  return runnerLoading;
}

async function api(path, opts = {}, tries = 0) {
  const { noRetry, ...fetchOpts } = opts;
  const res = await fetch(apiUrl(path), {
    ...fetchOpts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    credentials: 'include',
    cache: 'no-store',
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // The server asked for a few seconds' pause (a short per-request ceiling): wait
    // and send the same request again, up to twice. The clock sync opts out
    // (noRetry), since it simply runs again on its next tick.
    if (res.status === 429 && body.kind === 'ceiling' && !noRetry && tries < 2) {
      await new Promise((r) => setTimeout(r, Math.min(15, Number(body.retryAfter) || 5) * 1000));
      return api(path, opts, tries + 1);
    }
    const err = new Error(body.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = body.code;
    err.data = body;
    throw err;
  }
  return res.json();
}

function formatTime(s) {
  const m = Math.floor(s / 60).toString().padStart(2, '0');
  const sec = Math.floor(s % 60).toString().padStart(2, '0');
  return `${m}:${sec}`;
}
function updateTimer(seconds) {
  const el = $('timer');
  el.classList.remove('hidden');
  el.textContent = formatTime(seconds);
  el.classList.toggle('low', seconds <= 60);
}
// Escapes text for HTML content AND attribute values (quotes included).
function escapeHtml(str) {
  const d = document.createElement('div');
  d.textContent = str ?? '';
  return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function countWords(t) {
  const w = (t || '').trim();
  return w ? w.split(/\s+/).length : 0;
}
function clampWords(t, limit) {
  const parts = (t || '').trim().split(/\s+/);
  if (parts.length <= limit) return t;
  return parts.slice(0, limit).join(' ');
}
function insertAtCursor(el, text) {
  const s = el.selectionStart, e = el.selectionEnd;
  el.value = el.value.slice(0, s) + text + el.value.slice(e);
  el.selectionStart = el.selectionEnd = s + text.length;
}
function flashSavedTag(part) {
  const t = document.getElementById(`${part}-saved`);
  if (!t) return;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 1400);
}

// Render sample data (markdown pipe tables / code fences) to safe HTML.
// Inline markdown on a single line: escape first, then `code` and **bold**.
function renderInline(s) {
  let h = escapeHtml(s);
  h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
  h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  h = h.replace(/\[u\]([\s\S]*?)\[\/u\]/g, '<u>$1</u>');
  h = h.replace(/\[i\]([\s\S]*?)\[\/i\]/g, '<em>$1</em>');
  return h;
}
// A table cell: inline formatting, and "<br>" as a line break (the only tag allowed;
// it is matched after escaping, so nothing else in the cell can become markup).
function renderCell(s) {
  return renderInline(s).replace(/&lt;br\s*\/?&gt;/gi, '<br>').replace(/&amp;nbsp;/g, '&nbsp;');
}

// Rich renderer for question prompts and example boxes. Supports:
//   ## Title           -> problem title
//   > topic · Easy      -> topic subtitle + a coloured difficulty pill
//   ### Constraints     -> section sub-heading
//   - item / 1. item    -> lists
//   **Example 1**       -> starts an example card
//   Input:/Output:/Expected output:/Actual output:  -> monospace labelled rows
//   Explanation:/Note:  -> labelled prose rows
//   ```lang ... ```      -> code block (stays inside an example card if open)
//   | a | b |           -> table
//   **bold**, `code`    -> inline
function renderRich(md) {
  if (!md) return '';
  const lines = md.split('\n');
  let html = '', i = 0, inExample = false;
  const closeEx = () => { if (inExample) { html += '</div>'; inExample = false; } };
  const DIFF = { easy: 'diff-easy', medium: 'diff-medium', hard: 'diff-hard' };
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();

    // fenced code — kept inside an open example card (e.g. a buggy program)
    if (/^```/.test(t)) {
      let code = ''; i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { code += lines[i] + '\n'; i++; }
      i++; html += `<pre>${escapeHtml(code.replace(/\n$/, ''))}</pre>`; continue;
    }

    // table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
      closeEx();
      const head = line.split('|').map((c) => c.trim()).filter((c, idx, a) => !(idx === 0 && c === '') && !(idx === a.length - 1 && c === ''));
      i += 2; const rows = [];
      while (i < lines.length && lines[i].includes('|')) {
        const cells = lines[i].split('|').map((c) => c.trim());
        if (cells[0] === '') cells.shift(); if (cells[cells.length - 1] === '') cells.pop();
        rows.push(cells); i++;
      }
      html += '<table class="mini"><thead><tr>' + head.map((h) => `<th>${renderCell(h)}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => `<td>${renderCell(c)}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
      continue;
    }

    if (/^##\s+/.test(t)) { closeEx(); html += `<div class="q-title">${renderInline(t.replace(/^##\s+/, ''))}</div>`; i++; continue; }
    if (/^####\s+/.test(t)) { closeEx(); html += `<div class="q-h4">${renderInline(t.replace(/^####\s+/, ''))}</div>`; i++; continue; }
    if (/^###\s+/.test(t)) { closeEx(); html += `<div class="q-subhead">${renderInline(t.replace(/^###\s+/, ''))}</div>`; i++; continue; }

    // topic line: "> Arrays · Two Pointers · Easy" -> subtitle + difficulty pill
    if (/^>\s+/.test(t)) {
      closeEx();
      let topic = t.replace(/^>\s+/, '');
      let pill = '';
      const m = topic.match(/\s·\s*(Easy|Medium|Hard)\s*$/i);
      if (m) { topic = topic.slice(0, m.index).trim(); pill = `<span class="badge ${DIFF[m[1].toLowerCase()]}">${escapeHtml(m[1])}</span>`; }
      html += `<div class="q-topicrow"><span class="q-topic">${escapeHtml(topic)}</span>${pill}</div>`;
      i++; continue;
    }

    // example / buggy-program card header
    const exm = t.match(/^\*\*((?:Example|Buggy pseudocode|Buggy program|Pseudocode|Sample)[^*]*)\*\*$/i);
    if (exm) { closeEx(); html += `<div class="example"><div class="ex-head">${escapeHtml(exm[1])}</div>`; inExample = true; i++; continue; }

    // labelled row
    const lab = t.match(/^(Input|Output|Expected Output|Actual Output|Explanation|Note|Constraints)\s*:\s*(.*)$/i);
    if (lab) {
      const label = lab[1], val = lab[2];
      const mono = /^(input|output|expected output|actual output)$/i.test(label);
      const valHtml = mono ? `<code class="ex-val">${escapeHtml(val)}</code>` : `<span class="ex-exp">${renderInline(val)}</span>`;
      html += `<div class="ex-row"><span class="ex-label">${escapeHtml(label)}</span>${valHtml}</div>`;
      i++; continue;
    }

    if (/^[-*]\s+/.test(t)) {
      closeEx(); html += '<ul>';
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const sub = /^\s{2,}/.test(lines[i]) ? ' class="li-sub"' : '';
        html += `<li${sub}>${renderInline(lines[i].trim().replace(/^[-*]\s+/, ''))}</li>`; i++;
      }
      html += '</ul>'; continue;
    }
    if (/^\d+\.\s+/.test(t)) {
      closeEx();
      const startAt = parseInt(t, 10);
      html += startAt > 1 ? `<ol start="${startAt}">` : '<ol>';
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) { html += `<li>${renderInline(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`; i++; }
      html += '</ol>'; continue;
    }

    if (!t) { i++; continue; }
    closeEx();
    html += `<p>${renderInline(t)}</p>`; i++;
  }
  closeEx();
  return html;
}

// Back-compat: the example box uses the same rich renderer.
function renderSample(md) { return renderRich(md); }
/** A data question's files: name, size and the first lines of each (the whole file is used by Run). */
function dataFilesHtml(q) {
  if (!q.dataFiles || !q.dataFiles.length) return '';
  return `<div class="datafiles"><div class="datafiles-h">Data files</div>${q.dataFiles.map((f) => {
    const lines = f.text.split('\n').filter((l) => l !== '');
    return `<details${f === q.dataFiles[0] ? ' open' : ''}><summary><code>${escapeHtml(f.name)}</code> <span class="muted">${lines.length} line${lines.length === 1 ? '' : 's'}</span></summary><pre class="datafile">${escapeHtml(lines.slice(0, 12).join('\n'))}${lines.length > 12 ? '\n…' : ''}</pre></details>`;
  }).join('')}</div>`;
}

// --- Login ---
$('login-btn').addEventListener('click', () => doLogin());
$('login-email').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
// Email code at sign-in (when the hiring team switched it on): the server answers the
// first try with codeRequired, and the student types the 6 digits it emailed them.
let codeStep = false;
if ($('login-code')) $('login-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
if ($('login-code-resend')) $('login-code-resend').addEventListener('click', () => doLogin({ resend: true }));
if ($('login-email')) $('login-email').addEventListener('input', () => { if (codeStep) showCodeStep(false); });
function showCodeStep(on, sentTo) {
  codeStep = on;
  $('login-code-wrap').classList.toggle('hidden', !on);
  if (on) {
    if (sentTo) $('login-code-note').textContent = `We sent a 6-digit code to ${sentTo}. It works for 10 minutes.`;
    $('login-code').value = '';
    $('login-code').focus();
  }
}
async function doLogin({ resend = false } = {}) {
  const email = $('login-email').value.trim();
  $('login-error').textContent = '';
  if (!email) { $('login-error').textContent = 'Please enter your email.'; return; }
  const code = codeStep && !resend ? $('login-code').value.replace(/\s+/g, '') : '';
  if (codeStep && !resend && !/^\d{6}$/.test(code)) { $('login-error').textContent = 'Type the 6-digit code from your email.'; return; }
  const btn = $('login-btn'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
  const idle = () => { btn.disabled = false; btn.textContent = codeStep ? 'Continue' : 'Start assessment'; };
  try {
    const r = await api('/api/candidate/login', { method: 'POST', body: JSON.stringify(code ? { email, code } : { email }) });
    if (r.codeRequired) { showCodeStep(true, r.sentTo); idle(); return; }
    await routeToStage(r.name);
  } catch (err) {
    const d = err.data || {};
    if (d.codeRequired && !codeStep) showCodeStep(true, d.sentTo);
    if (d.expired) $('login-code').value = '';
    $('login-error').textContent = err.message; idle();
  }
}
let signedIn = false;
async function routeToStage(name) {
  const me = await api('/api/candidate/me');
  const attempt = me.attempt;
  signedIn = true;
  if (!IS_DOCS && typeof me.twoPart === 'boolean') { TWO_PART = me.twoPart; applyTwoPartUi(); }
  hide('login-section');
  if (TWO_PART) return routeDocs(attempt, name);
  // Single-part assessment. Fully done → terminal screen.
  if (attempt?.part1_submitted_at) { show('done-section'); return; }
  // Anti-cheat: a fresh page load while the timed test is running ends it — a
  // deliberate reload does NOT resume the clock (the server freezes it meanwhile).
  if (attempt?.part1_started_at) {
    await closeAssessment('Your assessment was closed because the page was reloaded while the timed test was in progress. Any answers you had saved have been submitted. If you believe this was a mistake, contact the assessment coordinator.');
    return;
  }
  $('overview-name').textContent = name ? `, ${name.split(' ')[0]}` : '';
  show('overview-section');
  P1.prefetch(); // load the questions in the background while they read the intro
}
// The consent checkbox must be ticked before the assessment can begin.
(function wireConsent() {
  const chk = $('consent-chk');
  const btn = $('begin-part1-btn');
  if (chk && btn) {
    const sync = () => { btn.disabled = !chk.checked; };
    chk.addEventListener('change', sync);
    sync();
  }
})();
$('begin-part1-btn').addEventListener('click', async () => {
  const chk = $('consent-chk');
  if (chk && !chk.checked) return; // guard: can't begin without consenting
  // Photo check: ask for the camera now, before full screen, so the browser's question
  // can't count as leaving the test. The photo is sent once the clock starts.
  if (Photo.on) { const b = $('begin-part1-btn'); b.disabled = true; await Photo.takeStart(); b.disabled = false; }
  hide('overview-section'); show('part1-section'); P1.prefetch();
});

// ---- Photo check (only when the hiring team turned it on; src/lib/photos.ts) ----
// One photo when the test starts and up to 2 more at random times. Small (320×240
// JPEG), sent only to Talo. No camera, or not allowed: the test goes on, and the
// panel sees "no photo".
const Photo = {
  on: false, video: false, start: null, timers: [],
  enable() {
    if (this.on) return;
    this.on = true;
    const consent = document.querySelector('label.consent');
    if (consent && !$('photo-note')) {
      const n = document.createElement('div');
      n.id = 'photo-note'; n.className = 'notice';
      n.textContent = 'This test uses your camera: one photo when you begin and up to two more at random times. Only the hiring team sees them, and they are deleted after 15 days. If you don\'t allow the camera, you can still take the test.';
      consent.parentNode.insertBefore(n, consent);
    }
  },
  async snap() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240, facingMode: 'user' }, audio: false });
      const v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.srcObject = stream;
      await v.play();
      await new Promise((r) => setTimeout(r, 400)); // let the camera settle on exposure
      const c = document.createElement('canvas'); c.width = 320; c.height = 240;
      c.getContext('2d').drawImage(v, 0, 0, 320, 240);
      return c.toDataURL('image/jpeg', 0.6);
    } catch { return null; }
    finally { if (stream) stream.getTracks().forEach((t) => t.stop()); }
  },
  async takeStart() { if (!this.start) this.start = (await this.snap()) || 'none'; },
  /** Video clips (when the hiring team turned them on; src/lib/videos.ts): 10 s, no sound, small WebM. */
  async clip(kind) {
    if (!this.video || !window.MediaRecorder || !navigator.mediaDevices) return;
    const type = ['video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
    if (!type) return; // e.g. Safari records MP4 only: photos are enough there
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240, facingMode: 'user', frameRate: 12 }, audio: false });
      const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 150000 });
      const parts = [];
      rec.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
      const done = new Promise((r) => { rec.onstop = r; });
      rec.start(); setTimeout(() => rec.stop(), 10000); await done;
      const blob = new Blob(parts, { type: 'video/webm' });
      if (blob.size > 1000 && blob.size < 1500000) {
        await fetch(apiUrl(`/api/candidate/video?kind=${kind}`), { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'video/webm' }, body: blob }).catch(() => {});
      }
    } catch { /* no camera or not allowed: photos already say so */ }
    finally { if (stream) stream.getTracks().forEach((t) => t.stop()); }
  },
  send(kind, image) {
    return api('/api/candidate/photo', { method: 'POST', noRetry: true, body: JSON.stringify(image && image !== 'none' ? { kind, image } : { kind: 'none' }) }).catch(() => {});
  },
  /** After the clock starts: the start photo, then 2 more at random times in the part. */
  started(seconds) {
    if (!this.on || this.timers.length) return;
    this.send('start', this.start);
    if (!this.start || this.start === 'none') return; // no camera: nothing more to take
    this.clip('start');
    const span = Math.max(60, Number(seconds) || 0) * 1000;
    for (let k = 0; k < 2; k++) {
      const at = span * (0.2 + Math.random() * 0.65);
      this.timers.push(setTimeout(async () => { const img = await this.snap(); if (img) { this.send('random', img); this.clip('random'); } }, at));
    }
  },
};

// ---- Generic split-screen part controller ----
function makePart(part) {
  const state = { questions: [], answers: {}, langs: {}, idx: 0, interval: null, submitted: false, metrics: {} };
  // Per-question authenticity metrics (Part 2 only): how much was typed vs pasted
  // and how long the candidate actively spent. These are behavioral SIGNALS for
  // grading — never a verdict on their own.
  function met(qid) { return state.metrics[qid] || (state.metrics[qid] = { typed: 0, pasted: 0, maxPaste: 0, pastes: 0, firstAt: 0, lastAt: 0 }); }
  function touchTime(m) { const t = Date.now(); if (!m.firstAt) m.firstAt = t; m.lastAt = t; }
  const qnav = $(`${part}-qnav`);
  const qpanel = $(`${part}-qpanel`);
  const answer = $(`${part}-answer`);
  const apanel = answer.closest('.apanel') || answer.parentElement;
  // The code editor (public/editor/code-editor.js) wraps the textarea: hide or place things next to the wrapper.
  const answerHost = () => answer.closest('.ce-wrap') || answer;
  // SQL and Python questions are in their language; a DSA answer is in the language the
  // candidate picks (saved with the answer), Python until they pick another.
  const codeLang = (q) => (IS_DOCS || part !== 'part1' || !q || !window.TaloCodeEditor ? null
    : q.category === 'sql' ? 'sql' : q.category === 'python' ? 'python'
    : q.category === 'dsa' ? (state.langs[q.id] || q.lang || 'python') : null);
  const wc = $(`${part}-wc`);
  const savedTag = $(`${part}-saved`);
  const prevBtn = $(`${part}-prev`);
  const nextBtn = $(`${part}-next`);
  let saveTimer;

  function current() { return state.questions[state.idx]; }

  function renderNav() {
    qnav.innerHTML = state.questions.map((q, i) =>
      `<button type="button" class="qpill ${i === state.idx ? 'active' : ''} ${state.answers[q.id] && state.answers[q.id].trim() ? 'done' : ''}" data-i="${i}">Q${i + 1}</button>`
    ).join('');
    qnav.querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => goTo(Number(b.dataset.i))));
    prevBtn.disabled = state.idx === 0;
    // Only show the Submit button on the LAST question; until then "Next" is the
    // only way forward, so a candidate can't submit by accident on Q1.
    const isLast = state.idx === state.questions.length - 1;
    nextBtn.classList.toggle('hidden', isLast);
    const submitBtn = $(`${part}-submit-btn`);
    if (submitBtn) submitBtn.classList.toggle('hidden', !isLast);
  }

  // Writers' Part 2: a task that comes with a reference document (a "## Title" line
  // starts the document). The task sits in its own card at the top; the document
  // follows with a bar that stays in view and jumps to each of its sections.
  function promptHtml(q) {
    const plain = `<div class="qprompt">${renderRich(q.prompt)}</div>`;
    if (!(IS_DOCS && part === 'part2')) return plain;
    const lines = String(q.prompt || '').split('\n');
    const at = lines.findIndex((l) => /^##\s+/.test(l.trim()));
    if (at <= 0) return plain;
    const task = lines.slice(0, at).join('\n');
    const title = lines[at].trim().replace(/^##\s+/, '');
    const doc = lines.slice(at + 1).join('\n');
    return `<details class="task-card" open><summary>Your task</summary><div class="qprompt">${renderRich(task)}</div></details>` +
      `<div class="ref-doc"><div class="ref-jump"><span class="ref-title">${renderInline(title)}</span><span class="ref-chips"></span></div>` +
      `<div class="qprompt">${renderRich(doc)}</div></div>`;
  }
  function wireReferenceJumps() {
    const chips = qpanel.querySelector('.ref-chips');
    if (!chips) return;
    const add = (label, onClick) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ref-chip'; b.textContent = label;
      b.addEventListener('click', onClick);
      chips.appendChild(b);
    };
    add('Task', () => { const card = qpanel.querySelector('.task-card'); if (card) card.open = true; qpanel.scrollTo({ top: 0, behavior: 'smooth' }); });
    qpanel.querySelectorAll('.ref-doc .q-h4').forEach((h) => {
      // Scroll only the question panel (not the page), leaving room for the bar.
      add(h.textContent.replace(/:\s*$/, ''), () => {
        const bar = qpanel.querySelector('.ref-jump');
        const top = qpanel.scrollTop + h.getBoundingClientRect().top - qpanel.getBoundingClientRect().top - (bar ? bar.offsetHeight : 0) - 6;
        qpanel.scrollTo({ top, behavior: 'smooth' });
      });
    });
  }

  function renderQuestion() {
    const q = current();
    // Part 1 shows SQL/Python (useful context); Part 2 is theory — no language label;
    // Part 3 shows the question kind (buggy-code fix vs break-fix scenario).
    let badge = '';
    if ((part === 'part1' || part === 'part2') && !IS_DOCS && q.category) {
      badge = `<span class="badge muted">${escapeHtml((q.category || '').toUpperCase())}</span>`;
    } else if (part === 'part3') {
      badge = `<span class="badge">${q.kind === 'buggy_fix' ? 'Buggy-code fix' : 'Break-fix scenario'}</span>`;
    }
    const title = part === 'part3' && q.title ? `<div class="qtitle" style="font-weight:600;margin-bottom:6px">${escapeHtml(q.title)}</div>` : '';
    // Part 3 buggy-fix questions ship a broken code snippet the candidate must read.
    const code = q.codeSnippet ? `<pre class="codeblock" style="background:#0f172a;color:#e2e8f0;padding:14px;border-radius:10px;overflow:auto;font-size:13px;line-height:1.5;margin-top:10px">${escapeHtml(q.codeSnippet)}</pre>` : '';
    qpanel.innerHTML =
      `<div class="qhead"><span class="qnum">Question ${state.idx + 1} of ${state.questions.length}</span>${badge}</div>` +
      title +
      promptHtml(q) +
      code +
      (q.sampleData ? `<div class="sampledata">${renderSample(q.sampleData)}</div>` : '') +
      dataFilesHtml(q) +
      (q.hint ? `<details class="hintbox"><summary>💡 Show a hint</summary><div class="hinttext">${escapeHtml(q.hint)}</div></details>` : '');
    // Retrigger a quick fade so moving between questions reads as a smooth swap.
    qpanel.classList.remove('q-enter'); void qpanel.offsetWidth; qpanel.classList.add('q-enter');
    qpanel.scrollTop = 0;
    wireReferenceJumps();
    // Multiple choice: pick one option instead of writing (the answer is its number).
    const isMcq = Array.isArray(q.options);
    const label = apanel.querySelector(`label[for="${answer.id}"]`);
    if (window.TaloCodeEditor && !IS_DOCS) window.TaloCodeEditor.setLang(answer, null); // re-set below with the answer
    answerHost().classList.toggle('hidden', isMcq); wc.classList.toggle('hidden', isMcq);
    if (label) label.textContent = isMcq ? 'Choose one answer' : 'Your answer';
    let list = apanel.querySelector('.mcq-options');
    if (list) list.remove();
    apanel.querySelectorAll('.runbox').forEach((b) => b.remove());
    if (isMcq) {
      list = document.createElement('div');
      list.className = 'mcq-options'; list.setAttribute('role', 'radiogroup');
      const chosen = state.answers[q.id] ?? '';
      list.innerHTML = q.options.map((o, i) => `<label class="mcq-option${String(i) === chosen ? ' on' : ''}"><input type="radio" name="mcq-${escapeHtml(q.id)}" value="${i}"${String(i) === chosen ? ' checked' : ''} /> <b>${String.fromCharCode(65 + i)}.</b> <span>${escapeHtml(o)}</span></label>`).join('');
      answerHost().insertAdjacentElement('afterend', list);
      list.addEventListener('change', (e) => {
        const v = e.target.value;
        state.answers[q.id] = v;
        list.querySelectorAll('.mcq-option').forEach((l) => l.classList.toggle('on', l.querySelector('input').value === v));
        renderNav();
        saveCurrent();
      });
      return;
    }
    answer.value = state.answers[q.id] || '';
    if (codeLang(q)) {
      window.TaloCodeEditor.setLang(answer, codeLang(q), q.category === 'dsa' ? {
        choices: window.TaloCodeEditor.DSA_LANGS,
        onPick: (l) => { state.langs[q.id] = l; delete lastSaved[q.id]; saveCurrent(); addRunBoxes(q); },
      } : undefined);
    }
    updateWordCount();
    addRunBoxes(q);
  }
  function addRunBoxes(q) {
    apanel.querySelectorAll('.runbox').forEach((b) => b.remove());
    if (IS_DOCS || part !== 'part1') return;
    // Data questions (notebook style): Run shows each cell's output on the question's files.
    if (q.dataFiles && q.dataFiles.length) { addNotebookRun(q); return; }
    const lang = codeLang(q);
    // Program examples (stdin → output) run on the code-running server, in any language it has.
    if (q.ioExamples && q.ioExamples.length && lang && RUN_SERVER.has(lang)) { addServerRun(q, lang); return; }
    // Examples run in Python only; another language gets the plain Run (if on) and a note.
    if (q.runExamples && (!lang || lang === 'python')) { addRunBox(q); return; }
    if (lang && (RUN_CODE || q.runExamples)) addPlainRun(q, lang, !!q.runExamples);
  }

  // Data question (src/lib/notebook.ts): the candidate's notebook runs in this browser with
  // pandas, on the question's files. Cells are split by "# %%" lines. Saves nothing.
  function addNotebookRun(q) {
    const box = document.createElement('div');
    box.className = 'runbox';
    box.innerHTML = `<div class="runhead"><button type="button" class="secondary runbtn">▶ Run the notebook</button>
      <span class="runnote">Python with pandas, in this browser. The data files are in the current folder (<code>pd.read_csv("${escapeHtml(q.dataFiles[0].name)}")</code>). Start a new cell with a line <code># %%</code>; each cell shows what it prints and its last line's value. Running doesn't change your marks.</span></div>
      <div class="runout nbcells" aria-live="polite"></div>`;
    answerHost().insertAdjacentElement('afterend', box);
    const btn = box.querySelector('.runbtn'), out = box.querySelector('.runout');
    btn.addEventListener('click', async () => {
      if (!answer.value.trim()) { out.innerHTML = '<p class="runmsg">Write your code above first.</p>'; return; }
      btn.disabled = true;
      out.innerHTML = '<p class="runmsg">Loading Python and pandas in your browser (about 22 MB, only the first time)…</p>';
      try {
        await loadRunner();
        const r = await window.TaloPyCheck.notebook({ code: answer.value, files: q.dataFiles }, (stage) => {
          if (stage === 'running') out.innerHTML = '<p class="runmsg">Running…</p>';
        });
        out.innerHTML = window.TaloPyCheck.renderNotebook(r, false);
      } catch (err) { out.innerHTML = `<p class="runmsg bad">${escapeHtml((err && err.message) || 'Could not run your code.')}</p>`; }
      finally { btn.disabled = false; btn.textContent = '▶ Run again'; }
    });
  }

  // Run on the examples (Python and DSA questions with examples): the candidate's own code
  // runs in this browser (public/pycheck/), on the examples the question shows. It saves
  // nothing and changes no marks.
  function addRunBox(q) {
    const tests = parseExampleLines(q.runExamples);
    const box = document.createElement('div');
    box.className = 'runbox';
    box.innerHTML = `<div class="runhead"><button type="button" class="secondary runbtn">▶ Run on the examples</button>
      <span class="runnote">Runs your code in this browser on ${tests.length} example${tests.length === 1 ? '' : 's'}. Write it as a function. Running doesn't change your marks.</span></div>
      <div class="runout" aria-live="polite"></div>`;
    answerHost().insertAdjacentElement('afterend', box);
    const btn = box.querySelector('.runbtn'), out = box.querySelector('.runout');
    btn.addEventListener('click', async () => {
      if (!answer.value.trim()) { out.innerHTML = '<p class="runmsg">Write your code above first.</p>'; return; }
      btn.disabled = true;
      out.innerHTML = '<p class="runmsg">Loading Python in your browser (about 13 MB, only the first time)…</p>';
      try {
        await loadRunner();
        const r = await window.TaloPyCheck.run({ code: answer.value, reference: '', tests }, (stage) => {
          if (stage === 'running') out.innerHTML = '<p class="runmsg">Running…</p>';
        });
        out.innerHTML = runResultHtml(r);
      } catch (err) { out.innerHTML = `<p class="runmsg bad">${escapeHtml((err && err.message) || 'Could not run your code.')}</p>`; }
      finally { btn.disabled = false; btn.textContent = '▶ Run again'; }
    });
  }
  // Run (Assessment settings, "Candidates can run their code"): SQL runs on the question's
  // sample tables and shows the rows; Python shows what the code prints. In this browser;
  // never says whether the answer is right, saves nothing.
  let sqlLoading = null;
  function loadSqlRunner() {
    if (window.TaloSqlCheck) return Promise.resolve();
    if (!sqlLoading) sqlLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script'); s.src = '/admin/sqlcheck.js?v=3';
      s.onload = () => resolve(); s.onerror = () => { sqlLoading = null; reject(new Error('Could not load the SQL runner. Check your connection and try again.')); };
      document.head.appendChild(s);
    });
    return sqlLoading;
  }
  // JavaScript: a fresh worker each run (public/jsrun/worker.js: no network), ended after 5 s.
  function runJs(code) {
    return new Promise((resolve) => {
      let w;
      try { w = new Worker('/jsrun/worker.js?v=2'); } catch { resolve({ error: 'This browser could not start the JavaScript runner.' }); return; }
      const nonce = (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2);
      const timer = setTimeout(() => { w.terminate(); resolve({ error: 'Stopped after 5 seconds: the code ran too long (an endless loop?).' }); }, 5000);
      w.onmessage = (e) => { const m = e.data || {}; if (m.nonce !== nonce) return; clearTimeout(timer); w.terminate(); resolve({ out: String(m.out || ''), error: m.error ? String(m.error) : null }); };
      w.onerror = (e) => { e.preventDefault(); clearTimeout(timer); w.terminate(); resolve({ error: 'The JavaScript runner failed to start.' }); };
      w.postMessage({ nonce, code });
    });
  }
  function addPlainRun(q, lang, examplesArePython) {
    if (lang === 'sql' && !q.sampleData) return; // nothing to run the query on
    const name = window.TaloCodeEditor.label(lang);
    const box = document.createElement('div');
    box.className = 'runbox';
    if (RUN_CODE && !window.TaloCodeEditor.RUNNABLE.has(lang) && RUN_SERVER.has(lang)) { addServerRun(q, lang); return; }
    if (!RUN_CODE || !window.TaloCodeEditor.RUNNABLE.has(lang)) {
      if (lang === 'text') return;
      box.innerHTML = `<p class="runnote">${examplesArePython ? `The examples can be run in Python only. ` : ''}${RUN_CODE ? `${escapeHtml(name)} can't be run in the browser here (Python, JavaScript and SQL can). ` : ''}Your ${escapeHtml(name)} answer is saved and marked as usual.</p>`;
      answerHost().insertAdjacentElement('afterend', box);
      return;
    }
    box.innerHTML = `<div class="runhead"><button type="button" class="secondary runbtn">▶ ${lang === 'sql' ? 'Run query' : 'Run'}</button>
      <span class="runnote">${lang === 'sql' ? 'Runs your query on the sample tables above (SQLite, so a few functions differ from MySQL or PostgreSQL)' : lang === 'javascript' ? 'Runs your code in this browser and shows what it logs. Call your function inside console.log(...) to see a result' : 'Runs your code in this browser and shows what it prints. Call your function with print(...) to see a result'}. It doesn't check your answer or change your marks.</span></div>
      <div class="runout" aria-live="polite"></div>`;
    answerHost().insertAdjacentElement('afterend', box);
    const btn = box.querySelector('.runbtn'), out = box.querySelector('.runout');
    btn.addEventListener('click', async () => {
      if (!answer.value.trim()) { out.innerHTML = `<p class="runmsg">Write your ${lang === 'sql' ? 'query' : 'code'} above first.</p>`; return; }
      btn.disabled = true;
      try {
        if (lang === 'sql') {
          out.innerHTML = '<p class="runmsg">Running…</p>';
          await loadSqlRunner();
          const T = window.TaloSqlCheck;
          const tables = T.parseTables(q.sampleData || '');
          if (!tables.length) { out.innerHTML = '<p class="runmsg">This question has no sample tables to run on.</p>'; return; }
          const dml = T.isDml && T.isDml(answer.value);
          const r = await T.run(T.setupSql(tables), answer.value, dml ? { snapshot: tables.map((t) => t.name) } : {});
          if (dml && !r.error) { out.innerHTML = `<p class="runmsg">Your statements ran. The tables now:</p>${r.tables.map((t) => `<p class="runmsg"><b>${escapeHtml(t.name)}</b></p>${T.grid(t)}`).join('')}`; return; }
          out.innerHTML = r.error ? `<p class="runmsg bad">${escapeHtml(r.error)}</p>`
            : `${r.note ? `<p class="runmsg">${escapeHtml(r.note)}</p>` : `<p class="runmsg">${r.rows.length + (r.more || 0)} row${r.rows.length + (r.more || 0) === 1 ? '' : 's'}${r.more ? ` (first ${r.rows.length} shown)` : ''}.</p>`}${r.cols.length ? T.grid(r) : ''}`;
        } else if (lang === 'javascript') {
          out.innerHTML = '<p class="runmsg">Running…</p>';
          const r = await runJs(answer.value);
          out.innerHTML = (r.out ? `<pre class="runpre">${escapeHtml(r.out)}</pre>` : '')
            + (r.error ? `<p class="runmsg bad">${escapeHtml(r.error)}</p>` : '')
            + (!r.out && !r.error ? '<p class="runmsg">It ran and logged nothing. To see a result, add a line like <code>console.log(solve(…))</code>.</p>' : '');
        } else {
          out.innerHTML = '<p class="runmsg">Loading Python in your browser (about 13 MB, only the first time)…</p>';
          await loadRunner();
          const r = await window.TaloPyCheck.run({ code: answer.value, reference: '', tests: [], asMain: true }, (stage) => {
            if (stage === 'running') out.innerHTML = '<p class="runmsg">Running…</p>';
          });
          if (r.error) { out.innerHTML = `<p class="runmsg bad">${escapeHtml(r.error)}</p>`; return; }
          const x = r.result || {};
          const printed = x.loadOut ? `<pre class="runpre">${escapeHtml(x.loadOut)}</pre>` : '';
          const err = x.loadError ? `<p class="runmsg bad">${escapeHtml(x.loadError)}</p>` : '';
          const quiet = !x.loadOut && !x.loadError ? `<p class="runmsg">It ran and printed nothing.${x.fn ? ` To see a result, add a line like <code>print(${escapeHtml(x.fn.split('.').pop())}(…))</code>.` : ''}</p>` : '';
          out.innerHTML = printed + err + quiet;
        }
      } catch (e) { out.innerHTML = `<p class="runmsg bad">${escapeHtml((e && e.message) || 'Could not run it.')}</p>`; }
      finally { btn.disabled = false; btn.textContent = lang === 'sql' ? '▶ Run query again' : '▶ Run again'; }
    });
  }
  // Run on Hevo's code-running server (any language): on the question's examples, if it has
  // some, or on input the candidate types. A whole program: read the input, print the answer.
  // It saves nothing and changes no marks.
  function addServerRun(q, lang) {
    const name = window.TaloCodeEditor.label(lang);
    const ex = q.ioExamples || [];
    const box = document.createElement('div');
    box.className = 'runbox';
    box.innerHTML = `<div class="runhead">${ex.length ? `<button type="button" class="secondary runbtn" data-run="ex">▶ Run on the examples</button>` : ''}
        <button type="button" class="secondary runbtn" data-run="own">▶ Run${ex.length ? ' with my input' : ''}</button>
        <span class="runnote">Runs your ${escapeHtml(name)} program on Talo's server. It reads the input and prints the answer.${ex.length ? ` ${ex.length} example${ex.length === 1 ? '' : 's'}.` : ''} Running doesn't change your marks.</span></div>
      <label class="runstdin"><span>Input for “Run${ex.length ? ' with my input' : ''}” (optional)</span><textarea rows="2" spellcheck="false" aria-label="Program input"></textarea></label>
      <div class="runout" aria-live="polite"></div>`;
    answerHost().insertAdjacentElement('afterend', box);
    const out = box.querySelector('.runout'), stdin = box.querySelector('textarea');
    const pre = (s, cls = '') => `<pre class="runpre ${cls}">${escapeHtml(s)}</pre>`;
    box.querySelectorAll('.runbtn').forEach((btn) => btn.addEventListener('click', async () => {
      if (!answer.value.trim()) { out.innerHTML = '<p class="runmsg">Write your code above first.</p>'; return; }
      box.querySelectorAll('.runbtn').forEach((b) => { b.disabled = true; });
      out.innerHTML = '<p class="runmsg">Running…</p>';
      try {
        const body = { questionId: q.id, lang, code: answer.value };
        if (btn.dataset.run === 'own') body.stdin = stdin.value;
        const r = await api('/api/candidate/part1/run', { method: 'POST', body: JSON.stringify(body) });
        const rs = r.results || [];
        const first = rs[0] || {};
        if (first.error) { out.innerHTML = `<p class="runmsg bad">${escapeHtml(first.error)}</p>`; return; }
        if (first.compileError) { out.innerHTML = `<p class="runmsg bad">It doesn't compile:</p>${pre(first.compileError, 'bad')}`; return; }
        if (btn.dataset.run === 'own') {
          out.innerHTML = (first.stdout ? pre(first.stdout) : '<p class="runmsg">It ran and printed nothing.</p>')
            + (first.timedOut ? '<p class="runmsg bad">Stopped: it ran too long (an endless loop?).</p>' : '')
            + (first.stderr ? `<p class="runmsg bad">Errors:</p>${pre(first.stderr, 'bad')}` : '');
          return;
        }
        const ok = rs.filter((x) => x.pass).length;
        out.innerHTML = `<p class="runmsg ${ok === rs.length ? 'ok' : ''}">${ok} of ${rs.length} examples print the expected output.</p>
          <table class="runtable"><thead><tr><th>Input</th><th>Expected</th><th>Your output</th><th></th></tr></thead><tbody>${rs.map((x) => `<tr>
            <td>${pre(x.input || '(none)')}</td><td>${pre(x.expected || '')}</td>
            <td>${x.timedOut ? '<span class="bad">too slow</span>' : pre(x.stdout || '(nothing)')}${x.stderr ? pre(x.stderr, 'bad') : ''}</td>
            <td>${x.pass ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>'}</td></tr>`).join('')}</tbody></table>`;
      } catch (e) { out.innerHTML = `<p class="runmsg bad">${escapeHtml((e && e.message) || 'Could not run it.')}</p>`; }
      finally { box.querySelectorAll('.runbtn').forEach((b) => { b.disabled = false; }); }
    }));
  }
  function parseExampleLines(text) {
    return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
      const i = l.lastIndexOf(' -> ');
      return i > 0 ? { args: l.slice(0, i).trim(), expect: l.slice(i + 4).trim() } : { args: l, expect: null };
    });
  }
  function runResultHtml(r) {
    if (r.error) return `<p class="runmsg bad">${escapeHtml(r.error)}</p>`;
    const x = r.result || {};
    if (!x.fn) {
      if (x.loadError) return `<p class="runmsg bad">Your code doesn't run: ${escapeHtml(x.loadError)}</p>`;
      return `<p class="runmsg">No function found. Write your answer as a function (for example <code>def solve(nums):</code>) so it can be run on the examples.</p>${x.loadOut ? `<pre class="runpre">${escapeHtml(x.loadOut)}</pre>` : ''}`;
    }
    const tests = x.tests || [];
    const ok = tests.filter((t) => t.status === 'pass' || t.status === 'printed').length;
    const rows = tests.map((t) => {
      const good = t.status === 'pass' || t.status === 'printed';
      const got = t.status === 'error' || t.status === 'badtest' ? `<span class="bad">${escapeHtml(t.error)}</span>` : `<code>${escapeHtml(t.got)}</code>${t.status === 'printed' ? ' <small>(printed; return it instead)</small>' : t.status === 'order' ? ' <small>(same items, different order)</small>' : ''}`;
      return `<tr><td><code>${escapeHtml(t.args)}</code></td><td><code>${escapeHtml(t.expected ?? '')}</code></td><td>${got}</td><td>${good ? '<span class="ok">✓</span>' : '<span class="bad">✗</span>'}</td></tr>`;
    }).join('');
    return `<p class="runmsg ${ok === tests.length ? 'ok' : ''}">${ok} of ${tests.length} examples give the expected answer. Ran <code>${escapeHtml(x.fn)}</code>.</p>
      ${x.loadError ? `<p class="runmsg">Note: running your code once stopped with ${escapeHtml(x.loadError)}.</p>` : ''}
      <table class="runtable"><thead><tr><th>Input</th><th>Expected</th><th>Your result</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function updateWordCount() {
    const n = countWords(answer.value);
    const limit = limitFor(current());
    wc.textContent = `${n} / ${limit} words`;
    wc.classList.toggle('near', n >= limit - 30 && n < limit);
    wc.classList.toggle('at', n >= limit);
  }

  function goTo(i) {
    if (i < 0 || i >= state.questions.length) return;
    saveCurrent(); // snapshot the outgoing answer before switching
    state.idx = i; renderNav(); renderQuestion();
  }

  const lastSaved = {};
  const inFlight = {}; // questionId -> the save request currently being sent
  // Typing replay (Support Part 1; src/lib/replay.ts): every 2 s, if the answer changed,
  // record one edit (where, how much was replaced, the new text). Unsent edits go with
  // the next autosave of that question; nothing is sent on its own.
  const REPLAY_ON = IS_DOCS || part === 'part1'; // Support Part 1, and both Writers parts
  const replayPage = Math.random().toString(36).slice(2, 8) || 'p';
  const replay = {}; // questionId -> { last, seq, pending: [edit lines] }
  let replayT0 = 0;
  function sampleReplay() {
    const q = current(); if (!q || !REPLAY_ON) return;
    const r = replay[q.id] || (replay[q.id] = { last: lastSaved[q.id] ?? null, seq: 0, pending: [] });
    const val = state.answers[q.id] || '';
    if (r.last === null) { r.last = val; return; } // the text it started from
    if (val === r.last || r.seq >= 1500) return;
    let s = 0; const a = r.last, b = val;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length, eb = b.length;
    while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
    const t = replayT0 ? Math.round((Date.now() - replayT0) / 100) / 10 : 0;
    r.pending.push(JSON.stringify([replayPage, ++r.seq, t, s, ea - s, b.slice(s, eb)]));
    r.last = val;
  }
  // Snapshot the current answer to the server. Overwrites the same row, so only
  // the latest version is ever kept. Called on a 15s timer, on question switch,
  // and before submit. One save per question at a time: a newer save waits for the
  // older one, so an old version can never land after a newer one. Resolves to
  // true if the latest text is saved.
  function saveCurrent() {
    const q = current(); if (!q) return Promise.resolve(true);
    return saveQuestion(q.id);
  }
  function saveQuestion(qid) {
    const run = async () => {
      if (REPLAY_ON && current() && current().id === qid) sampleReplay(); // the latest edit goes with this save
      const val = state.answers[qid] || '';
      if (lastSaved[qid] === val) return true; // unchanged since the last good save
      try {
        // noRetry: never resend a stale copy later; the next autosave sends the latest.
        const lang = state.langs[qid];
        const r = replay[qid];
        const sending = r && r.pending.length ? r.pending.slice(0, 400) : [];
        const body = { questionId: qid, answerText: val, ...(lang ? { lang } : {}), ...(sending.length ? { replay: sending.join('\n') } : {}) };
        await api(`/api/candidate/${part}/answer`, { method: 'POST', noRetry: true, body: JSON.stringify(body) });
        if (sending.length) r.pending.splice(0, sending.length);
        lastSaved[qid] = val;
        savedTag.classList.add('show'); setTimeout(() => savedTag.classList.remove('show'), 1400);
        return true;
      } catch { return false; }
    };
    const p = (inFlight[qid] || Promise.resolve()).then(run, run);
    inFlight[qid] = p;
    return p;
  }
  answer.addEventListener('input', (e) => {
    const clamped = clampWords(answer.value, limitFor(current()));
    if (clamped !== answer.value) answer.value = clamped;
    const q = current();
    if (!q) return; // no questions loaded (e.g. the part could not start)
    state.answers[q.id] = answer.value;
    // Part 2: count genuine typing (not paste) toward the "typed" signal.
    if (part === 'part2' && q) {
      const it = e && e.inputType;
      const m = met(q.id);
      touchTime(m);
      if (it && it.indexOf('insert') === 0 && it !== 'insertFromPaste' && it !== 'insertFromDrop') {
        m.typed += (e.data ? e.data.length : 1);
      }
    }
    updateWordCount();
    renderNav();
  });
  // Extra safety net on top of the 15s autosave: snapshot the moment focus leaves
  // the answer box (e.g. clicking Next, a nav button, or away), so nothing typed is
  // ever lost between the timed saves.
  answer.addEventListener('blur', () => { saveCurrent(); });

  // Code-friendly editing for Part 1 (SQL/Python) and Part 3 (may include code
  // in a fix): Tab inserts spaces, Enter keeps indentation, a line ending in ':'
  // adds one more level.
  if ((part === 'part1' || part === 'part2' || part === 'part3') && !IS_DOCS) {
    answer.addEventListener('keydown', (e) => {
      if (answer.dataset.code === 'on') return; // the code editor handles keys itself
      if (e.key === 'Tab' && !e.shiftKey) {
        // Plain Tab indents; Shift+Tab is left alone so keyboard users can move
        // focus out of the editor to the nav/save buttons (accessibility).
        e.preventDefault();
        insertAtCursor(answer, '    ');
        answer.dispatchEvent(new Event('input'));
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const pos = answer.selectionStart;
        const val = answer.value;
        const lineStart = val.lastIndexOf('\n', pos - 1) + 1;
        const curLine = val.slice(lineStart, pos);
        let indent = (curLine.match(/^[ \t]*/) || [''])[0];
        if (curLine.replace(/\s+$/, '').endsWith(':')) indent += '    '; // block opener → deeper indent
        insertAtCursor(answer, '\n' + indent);
        answer.dispatchEvent(new Event('input'));
      }
    });
  }

  // Part 2 is open book on both sites: pasting is ALLOWED. Each paste is recorded
  // (size and question) for the hiring team, and counted in the answer's metrics.
  if (part === 'part2') {
    answer.addEventListener('paste', (e) => {
      let len = 0;
      try { len = ((e.clipboardData || window.clipboardData).getData('text') || '').length; } catch (_) {}
      const q = current();
      if (!q) return;
      const m = met(q.id);
      touchTime(m);
      m.pasted += len; m.pastes += 1; m.maxPaste = Math.max(m.maxPaste, len);
      logSwitch('part2', 'paste', { chars: len, questionId: q.id });
    });
  }

  // Send the aggregated authenticity metrics for every answered question. Called
  // once at submit so grading has typed-vs-pasted and time-spent signals.
  function metricsPayloads() {
    return Object.keys(state.metrics).map((qid) => {
      const m = state.metrics[qid];
      return { type: 'metrics', questionId: qid, typed: Math.round(m.typed), pasted: Math.round(m.pasted), pastes: m.pastes, ms: Math.max(0, m.lastAt - m.firstAt) };
    });
  }
  // Resolves once every metrics row has been sent (failures are ignored: these are
  // signals for the panel, never a reason to hold up a submit).
  function flushMetrics() {
    if (part !== 'part2') return Promise.resolve();
    return Promise.all(metricsPayloads().map((b) =>
      api('/api/candidate/part2/tab-switch', { method: 'POST', body: JSON.stringify(b) }).catch(() => {})));
  }
  // For a page that is closing or reloading: the browser delivers beacons even as
  // the page goes away, where an ordinary request would be cancelled.
  function beaconMetrics() {
    if (part !== 'part2' || !navigator.sendBeacon) return;
    for (const b of metricsPayloads()) {
      try { navigator.sendBeacon(apiUrl('/api/candidate/part2/tab-switch'), new Blob([JSON.stringify(b)], { type: 'application/json' })); } catch {}
    }
  }

  prevBtn.addEventListener('click', () => goTo(state.idx - 1));
  nextBtn.addEventListener('click', () => goTo(state.idx + 1));

  async function load(preloaded) {
    // Use questions returned by /start or /prepare when provided (no extra round-trip).
    const questions = preloaded || (await api(`/api/candidate/${part}/questions`)).questions;
    state.questions = questions || [];
    // Restore any previously-saved answers (e.g. after an admin "Resume" following
    // a dropped connection) so the candidate continues where they left off.
    for (const q of state.questions) {
      if (q && q.answer != null && q.answer !== '' && !state.answers[q.id]) state.answers[q.id] = q.answer;
    }
    state.idx = 0;
    if (!state.questions.length) {
      qnav.innerHTML = '';
      qpanel.innerHTML = '<div class="notice warn">No questions are available for this section yet. Please contact the assessment coordinator.</div>';
      return;
    }
    renderNav(); renderQuestion();
  }

  function startAutosave() {
    clearInterval(state.saveInterval);
    if (IS_DOCS) return; // writers' site: answers ride along with the clock sync
    state.saveInterval = setInterval(saveCurrent, 15000); // 15s snapshot
    if (REPLAY_ON) { replayT0 = replayT0 || Date.now(); clearInterval(state.replayInterval); state.replayInterval = setInterval(sampleReplay, 2000); }
  }
  // Writers' site: the current answer, if it changed since the last save.
  function pendingAnswer() {
    if (!IS_DOCS) return null;
    const q = current(); if (!q) return null;
    const val = state.answers[q.id] || '';
    return lastSaved[q.id] === val ? null : { questionId: q.id, answerText: val };
  }

  // Prefetch + pre-render questions into the (hidden) panel BEFORE the candidate
  // clicks begin, so the questions are already on screen the instant they start.
  // Does not start the timer or change status.
  async function prefetch() {
    if (state.prefetched || state.prefetching) return;
    state.prefetching = true;
    try {
      const { questions } = await api(`/api/candidate/${part}/prepare`, { method: 'POST' });
      if (questions && questions.length) {
        await load(questions);
        state.prefetched = true;
      }
    } catch {}
    finally { state.prefetching = false; }
  }

  function startHeartbeat(onExpire) {
    // Smooth 1-second local countdown so the clock never appears to freeze
    // between server syncs.
    clearInterval(state.tick);
    state.tick = setInterval(() => {
      if (state.remaining == null) return;
      state.remaining = Math.max(0, state.remaining - 1);
      updateTimer(state.remaining);
      if (state.remaining <= 0) { stop(); onExpire(); }
    }, 1000);
    // Periodic server sync — authoritative time, and pauses on disconnect.
    clearInterval(state.interval);
    state.hbFails = 0;
    state.interval = setInterval(async () => {
      try {
        const pending = pendingAnswer();
        const res = await api(`/api/candidate/${part}/heartbeat`, { method: 'POST', noRetry: true, ...(pending ? { body: JSON.stringify(pending) } : {}) });
        state.busy = 0;
        const remainingSeconds = res.remainingSeconds;
        if (pending && res.saved) {
          lastSaved[pending.questionId] = pending.answerText;
          savedTag.classList.add('show'); setTimeout(() => savedTag.classList.remove('show'), 1400);
        }
        state.hbFails = 0;
        if (typeof goOnline === 'function') goOnline(); // recovered
        state.remaining = remainingSeconds;
        updateTimer(remainingSeconds);
        if (remainingSeconds <= 0) { stop(); onExpire(); }
      } catch (err) {
        // A 401 means the session was ended (access revoked by the invigilator), not a
        // network problem — say so instead of "connection lost".
        if (err && err.status === 401) { stop(); sessionEnded(err.code); return; }
        // 429 = the server is up but asked us to slow down for a few seconds: skip
        // this sync (the local clock keeps running) rather than treat it as offline.
        if (err && err.status === 429) {
          state.busy = (state.busy || 0) + 1;
          if (state.busy === 4) flashWarning('The server is busy for a moment. Keep going — your answers and time are safe.', false);
          return;
        }
        // Connection lost: after 2 misses, pause the timer and show the overlay.
        state.hbFails = (state.hbFails || 0) + 1;
        if (state.hbFails >= HEARTBEAT_FAILS_BEFORE_OFFLINE && typeof goOffline === 'function') goOffline();
      }
    }, HEARTBEAT_MS);
  }
  function stop() { clearInterval(state.interval); clearInterval(state.saveInterval); clearInterval(state.tick); clearInterval(state.replayInterval); }

  return { state, load, startAutosave, prefetch, startHeartbeat, stop, renderNav, saveCurrent, flushMetrics, beaconMetrics };
}

const P1 = makePart('part1');
// The open-book Part 2: on the writers' page always, on the support page for a
// two-part test (its elements are on the page either way).
const P2 = $('part2-section') ? makePart('part2') : null;

// The single closed-book, locked-down part on screen right now, or null.
function activeLockedPart() {
  return isActive('part1') ? 'part1' : null;
}
function lockedCtrl() { return P1; }

// ---- Connection-loss handling ----
// If the internet drops mid-test, PAUSE the timer and show a blocking overlay;
// when the connection returns, resume automatically from where it left off (the
// server already freezes the clock while heartbeats stop). The candidate is told
// NOT to refresh — a deliberate reload still ends the test (anti-cheat).
let currentPart = null; // { ctrl, onExpire } of the part in progress
let offline = false;
function goOffline() {
  if (offline || !currentPart || currentPart.ctrl.state.submitted || assessmentClosed) return;
  offline = true;
  if (typeof clearAwayTimer === 'function') clearAwayTimer(); // a dropped connection is not a tab-switch — cancel any away countdown
  currentPart.ctrl.stop(); // freeze the local countdown + heartbeat + autosave
  showOfflineOverlay();
  if (IS_DOCS) startRecoveryProbe();
}
// Writers' site: while the "connection lost" screen is up, check every 10 s whether
// the server is reachable again (the browser's 'online' event doesn't fire when the
// network was up but a request failed), and resume as soon as it is.
let recoveryProbe = null;
function startRecoveryProbe() {
  clearInterval(recoveryProbe);
  recoveryProbe = setInterval(async () => {
    if (!offline) { clearInterval(recoveryProbe); recoveryProbe = null; return; }
    try { await api('/api/candidate/me'); clearInterval(recoveryProbe); recoveryProbe = null; goOnline(); }
    catch (err) { if (err && err.status === 401) { clearInterval(recoveryProbe); recoveryProbe = null; sessionEnded(err.code); } /* else still offline */ }
  }, 10000);
}
function goOnline() {
  if (!offline) return;
  offline = false;
  removeOfflineOverlay();
  if (currentPart && !currentPart.ctrl.state.submitted && !assessmentClosed) {
    currentPart.ctrl.startAutosave();
    currentPart.ctrl.startHeartbeat(currentPart.onExpire); // re-syncs remaining time + resumes the clock
  }
}
window.addEventListener('offline', goOffline);
// Optimistically resume on the browser's 'online' event; if the network is still
// flaky the heartbeat will just re-pause. The heartbeat itself is the primary,
// reliable detector (it works even when 'offline'/'online' events don't fire).
window.addEventListener('online', goOnline);
function removeOfflineOverlay() { const o = document.getElementById('offline-overlay'); if (o) o.remove(); }
function showOfflineOverlay() {
  removeOfflineOverlay();
  const o = document.createElement('div');
  o.id = 'offline-overlay';
  o.style.cssText = 'position:fixed;inset:0;background:rgba(2,6,23,0.97);color:#fff;display:flex;align-items:center;justify-content:center;text-align:center;z-index:100002;padding:24px;';
  o.innerHTML = '<div style="max-width:440px"><div style="font-size:40px;margin:0 0 6px">📡</div><h2 style="color:#fff;margin:0 0 12px">Connection lost — timer paused</h2><p style="color:#cbd5e1;margin:0 0 8px">Your clock is <strong>frozen at the exact time you had left</strong>. Please check your internet — the moment you are back online, the test resumes automatically from the same question with the same time remaining.</p><p style="color:#fca5a5;margin:14px 0 0">Do NOT refresh or close this page — refreshing will end your test.</p></div>';
  document.body.appendChild(o);
}

// ---- Part 1 ----
async function beginPart(part, resuming) {
  if (part === 'part1') {
    if (!resuming) {
      try { await document.documentElement.requestFullscreen(); } catch {}
    }
    hide('part1-fullscreen-gate'); show('part1-work');
    document.body.classList.add('assessment');
    try {
      // Questions were prefetched + pre-rendered on the intro screen, so this
      // only starts the timer. If prefetch didn't finish, fall back to the
      // questions the start call returns.
      const { durationSeconds, questions, rateToken } = await api('/api/candidate/part1/start', { method: 'POST' });
      if (rateToken) RATE_TOKEN = rateToken;
      P1.state.remaining = durationSeconds;
      updateTimer(durationSeconds);
      if (!P1.state.prefetched) await P1.load(questions);
      P1.startAutosave();
      engageLockdown();
      currentPart = { ctrl: P1, onExpire: finishPart1 };
      P1.startHeartbeat(() => finishPart1());
      if (!resuming) Photo.started(durationSeconds);
    } catch (err) {
      if (err && err.status === 401) { sessionEnded(err.code); return; }
      {
        // Go back to the start screen with the reason (for example "the assessment
        // has not opened yet"), out of full screen, so they can retry.
        hide('part1-work'); show('part1-fullscreen-gate');
        document.body.classList.remove('assessment');
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        let note = document.getElementById('part1-start-error');
        if (!note) { note = document.createElement('div'); note.id = 'part1-start-error'; note.className = 'notice warn'; $('part1-fullscreen-gate').prepend(note); }
        note.textContent = err.message;
        $('part1-fullscreen-btn').textContent = 'Try again';
        return;
      }
    }
  }
}
$('part1-fullscreen-btn').addEventListener('click', () => beginPart('part1', false));
async function submitPart1Clicked() {
  const answered = Object.values(P1.state.answers).filter((a) => a && a.trim()).length;
  lockdownArmed = false; // the confirm dialog blurs the window — don't count it as a violation
  if (answered < P1.state.questions.length && !confirm(`You've answered ${answered} of ${P1.state.questions.length}. Submit ${TWO_PART ? 'Part 1' : 'your assessment'} anyway?`)) {
    lockdownArmed = true; return;
  }
  if (!confirm(TWO_PART
    ? 'Submit Part 1? You will not be able to change your Part 1 answers after this. Part 2 starts when you are ready.'
    : 'Submit your assessment? You will not be able to change your answers after this.')) { lockdownArmed = true; return; }
  await finishPart1();
}
$('part1-submit-btn').addEventListener('click', submitPart1Clicked);
$('part1-save').addEventListener('click', async () => { if (await P1.saveCurrent()) flashSavedTag('part1'); else flashWarning('Not saved yet. Check your connection; it will be saved automatically when it can.', false); });
async function finishPart1() {
  if (P1.state.submitted) return; // guard against double submit (e.g. timer + auto-submit)
  currentPart = null; offline = false; removeOfflineOverlay();
  P1.state.submitted = true;
  disengageLockdown();
  await P1.saveCurrent();
  P1.stop();
  await api('/api/candidate/part1/submit', { method: 'POST' }).catch(() => {});
  document.body.classList.remove('assessment');
  hide('part1-section');
  $('timer').classList.add('hidden');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (TWO_PART) {
    // If the invigilator already ended the whole test (force submit), go to the end screen.
    const me = await api('/api/candidate/me').catch(() => null);
    if (me && me.attempt && me.attempt.part2_submitted_at) { show('done-section'); return; }
    showBetween(P1.state.remaining != null && P1.state.remaining <= 0);
    return;
  }
  show('done-section');
}

// (Part 2 and Part 3 are retired — the assessment is a single locked-down part.)

// ---- Part 1 lockdown ----
// Part 1 is closed-book and monitored. A browser can't truly prevent OS-level
// app/space switching, so we do the strongest thing a web app can: detect every
// way of leaving (tab hidden, window blur, full-screen exit), blank the content
// behind a countdown overlay, and auto-submit if they don't return within 10s.
// STRICT rule: leaving the test area (switching tab/app/window, or exiting
// full-screen) starts a 10-second countdown. Return within 10s and the test
// continues (the attempt is still recorded for the hiring team); fail to return
// in time and the assessment is submitted and closed automatically — no excuses.
const RETURN_GRACE_SECONDS = 10;
let lockdownArmed = false;
let fsWatch = null;
let fsOut = false; // debounce: true while currently out of full-screen
let awayTick = null;    // the 10s countdown interval while the candidate is away
let awayDeadline = 0;   // epoch ms by which they must be fully back

function engageLockdown() {
  lockdownArmed = true; fsOut = false; lastViolationAt = 0;
  // Watchdog: some browsers/OSes don't reliably fire fullscreenchange (e.g. an
  // OS gesture, or a missed event). Poll every 500ms so leaving full-screen is
  // ALWAYS caught, not just sometimes.
  clearInterval(fsWatch);
  fsWatch = setInterval(checkFullscreen, 500);
}
function disengageLockdown() { lockdownArmed = false; clearInterval(fsWatch); clearAwayTimer(); removeOverlay(); }

// Single source of truth for "are we still in full-screen during Part 1?".
// Called by the watchdog and by every fullscreenchange event, and debounced so
// one exit counts as one violation. Re-entering full-screen also counts as
// "returning", which cancels the away countdown.
function checkFullscreen() {
  if (offline) return; // paused for connection loss — don't count focus/fullscreen changes
  const lp = activeLockedPart();
  if (!lockdownArmed || !lp || lockedCtrl(lp).state.submitted) return;
  const inFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
  if (!inFs) {
    // Out of full screen with no countdown running (for example a second exit right
    // after returning, which the 1.5 s debounce swallowed): raise it again, so staying
    // out of full screen always leads to the countdown.
    if (!fsOut || !awayTick) { fsOut = true; violation('fullscreen_exited'); }
  } else {
    fsOut = false;
    checkReturned();
  }
}

// True only when the candidate is fully present: in full-screen, tab visible,
// and the window focused. Anything less means they've left the test area.
function fullyPresent() {
  const inFs = !!(document.fullscreenElement || document.webkitFullscreenElement || document.mozFullScreenElement);
  return inFs && !document.hidden && document.hasFocus();
}

// If an away countdown is running and the candidate is now fully back, cancel it.
function checkReturned() {
  if (!awayTick) return;
  if (fullyPresent()) {
    clearAwayTimer();
    flashWarning('You are back — your timer kept running. Leaving again will auto-submit your assessment.', true);
  }
}

function clearAwayTimer() { if (awayTick) { clearInterval(awayTick); awayTick = null; } removeOverlay(); }

// Brief warning toast that auto-dismisses after 2 seconds. Gives the candidate
// an immediate heads-up the moment a switch is detected, on top of the blocking
// overlay for Part 1 (and as a gentle notice for open-book Part 2).
function flashWarning(text, danger = true) {
  let t = document.getElementById('warn-toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'warn-toast';
    t.setAttribute('role', 'alert');
    document.body.appendChild(t);
  }
  t.style.cssText = `position:fixed;top:20px;left:50%;transform:translateX(-50%) translateY(0);
    background:${danger ? '#ef4444' : '#334155'};color:#fff;padding:12px 22px;border-radius:12px;
    font-weight:600;font-size:0.95rem;max-width:92vw;text-align:center;z-index:100001;
    box-shadow:0 10px 30px rgba(0,0,0,0.35);opacity:1;transition:opacity .35s ease;`;
  t.textContent = text;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.style.opacity = '0'; }, 2000);
}

let lastViolationAt = 0;
function violation(type) {
  if (offline) return; // connection lost — the test is paused, not being cheated on
  const lp = activeLockedPart();
  if (!lockdownArmed || !lp || lockedCtrl(lp).state.submitted) return;
  // A single "leave" can fire several events at once (tab hidden + window blur +
  // full-screen exit, plus the 500ms watchdog). Debounce so one real switch is
  // recorded once.
  const now = Date.now();
  if (now - lastViolationAt < 1500) return;
  lastViolationAt = now;
  logSwitch(lp, type); // recorded for the hiring team's integrity flags
  if (awayTick) return; // already counting down — don't restart the clock

  // Start the 10-second return-or-submit countdown.
  awayDeadline = Date.now() + RETURN_GRACE_SECONDS * 1000;
  showAwayCountdown(RETURN_GRACE_SECONDS);
  awayTick = setInterval(() => {
    // They may have come back without any further event firing — check first.
    if (fullyPresent()) { checkReturned(); return; }
    const left = Math.ceil((awayDeadline - Date.now()) / 1000);
    if (left <= 0) {
      clearAwayTimer();
      closeAssessment(`You left the test area and did not return within ${RETURN_GRACE_SECONDS} seconds. Your assessment has been submitted and closed automatically, and this has been recorded for the hiring team.`);
    } else {
      updateAwayCountdown(left);
    }
  }, 250);
}

// Finalize and end the entire assessment: stop timers, submit both parts
// (keeping whatever answers were saved), exit full-screen, and show a terminal
// message. Used by the 3-strike lockdown and by reload detection.
let assessmentClosed = false;
async function closeAssessment(message) {
  if (assessmentClosed) return;
  assessmentClosed = true;
  currentPart = null; offline = false; removeOfflineOverlay();
  lockdownArmed = false;
  clearInterval(fsWatch);
  // Single-part assessment — finalize the one live part.
  P1.state.submitted = true;
  try { await P1.saveCurrent(); } catch {}
  P1.stop();
  if (TWO_PART) {
    // Two-part test: closing early ends BOTH parts (saved answers are kept).
    if (P2) {
      const p2Started = P2.state.questions.length > 0;
      P2.state.submitted = true; try { await P2.saveCurrent(); } catch {} P2.stop();
      if (p2Started) await P2.flushMetrics();
    }
    await api('/api/candidate/part2/submit', { method: 'POST' }).catch(() => {});
  } else {
    await api('/api/candidate/part1/submit', { method: 'POST' }).catch(() => {});
  }
  document.body.classList.remove('assessment');
  removeOverlay();
  ['overview-section', 'part1-section'].forEach(hide);
  if (P2) ['between-section', 'part2-section'].forEach(hide);
  $('timer').classList.add('hidden');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const p = document.querySelector('#done-section p');
  if (p && message) p.textContent = message;
  show('done-section');
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (activeLockedPart()) violation('tab_hidden'); }
  else { checkReturned(); } // came back to this tab — cancel the countdown if fully present
});
// Both events route through the same debounced check (plus the 500ms watchdog),
// so leaving full-screen is caught consistently across browsers.
document.addEventListener('fullscreenchange', checkFullscreen);
document.addEventListener('webkitfullscreenchange', checkFullscreen);
window.addEventListener('blur', () => {
  if (!activeLockedPart()) return;
  // Filter transient blurs (e.g. focus flicker); only a real app/space switch
  // leaves the document without focus a moment later.
  setTimeout(() => { if (!document.hasFocus() && activeLockedPart()) violation('window_blur'); }, 400);
});
// Regaining window focus can cancel the away countdown (they clicked back in).
window.addEventListener('focus', () => { checkReturned(); });

// Closed-book: block paste, COPY, CUT, drag-drop and the right-click menu during
// the assessment — on the answer box AND document-wide, so neither the question
// text nor the answer can be copied out to an external tool.
(function guardLockedInput() {
  const ta = $('part1-answer');
  if (ta) ['paste', 'drop', 'copy', 'cut'].forEach((ev) =>
    ta.addEventListener(ev, (e) => {
      if (!activeLockedPart()) return;
      e.preventDefault();
      if (ev === 'copy' || ev === 'cut') flashWarning('Copying is disabled during the assessment.', true);
      else if (ev === 'paste') flashWarning('Pasting is disabled — type your answer in your own words.', true);
    }));
  // Document-wide guards (catch copying the QUESTION text, not just the answer).
  ['copy', 'cut', 'paste'].forEach((ev) =>
    document.addEventListener(ev, (e) => {
      if (!activeLockedPart()) return;
      e.preventDefault();
      if (ev !== 'paste') flashWarning('Copying is disabled during the assessment.', true);
    }));
  document.addEventListener('contextmenu', (e) => { if (activeLockedPart()) e.preventDefault(); });
})();

function isActive(part) {
  return !$(`${part}-section`).classList.contains('hidden') && !$(`${part}-work`).classList.contains('hidden');
}
function logSwitch(part, type, meta) {
  api(`/api/candidate/${part}/tab-switch`, { method: 'POST', body: JSON.stringify({ type, ...(meta || {}) }) }).catch(() => {});
}
function removeOverlay() { const o = document.getElementById('lockdown-overlay'); if (o) o.remove(); }

// The 10-second "return or be submitted" overlay. Shows a live countdown and a
// button to jump back into full-screen. Returning (full-screen + focus + visible)
// cancels it automatically; reaching 0 auto-submits.
function showAwayCountdown(seconds) {
  removeOverlay();
  const o = document.createElement('div');
  o.id = 'lockdown-overlay';
  o.style.cssText = 'position:fixed;inset:0;background:rgba(2,6,23,0.98);color:#fff;display:flex;align-items:center;justify-content:center;text-align:center;z-index:99999;padding:24px;';
  o.innerHTML = `<div style="max-width:440px">
      <h2 style="color:#fff;margin:0 0 10px">You left the test area</h2>
      <p style="color:#cbd5e1;margin:0 0 8px">Your assessment must stay in full-screen — no switching tabs, windows, or apps.</p>
      <div id="away-count" style="font-size:54px;font-weight:800;line-height:1.1;margin:14px 0;color:#fca5a5">${seconds}</div>
      <p style="color:#fca5a5;margin:0 0 20px">Return within <strong>${RETURN_GRACE_SECONDS} seconds</strong> or your assessment is <strong>submitted automatically</strong>. This has been recorded.</p>
      <button id="lockdown-return">Return to full-screen now</button>
    </div>`;
  document.body.appendChild(o);
  document.getElementById('lockdown-return').addEventListener('click', async () => {
    try { await document.documentElement.requestFullscreen(); } catch {}
    checkReturned();
  });
}
function updateAwayCountdown(seconds) {
  const el = document.getElementById('away-count');
  if (el) el.textContent = seconds;
}

// ---- Writers' site: two parts (Part 1 closes, then Part 2 opens) ----
// Where to put a signed-in writer on page load.
async function routeDocs(attempt, name) {
  const a = attempt || {};
  if (a.part2_submitted_at) { show('done-section'); return; }
  // A fresh page load while a part is running ends the assessment (same rule as
  // the support test). Between the parts nothing is running, so a reload is fine.
  if ((a.part1_started_at && !a.part1_submitted_at) || a.part2_started_at) {
    await closeAssessment('Your assessment was closed because the page was reloaded while a timed part was in progress. Any answers you had saved have been submitted. If you believe this was a mistake, contact the assessment coordinator.');
    return;
  }
  if (a.part1_submitted_at) { showBetween(false); return; }
  $('overview-name').textContent = name ? `, ${name.split(' ')[0]}` : '';
  show('overview-section');
  P1.prefetch();
}

// The session ended: access revoked, an admin Resume/Retake (sign in again), or the
// test was started from another browser (only that browser can continue).
function sessionEnded(code) {
  currentPart = null; offline = false; removeOfflineOverlay();
  lockdownArmed = false; clearInterval(fsWatch); clearAwayTimer();
  [P1, P2].forEach((c) => { if (c) { c.state.submitted = true; c.stop(); } });
  document.body.classList.remove('assessment');
  ['overview-section', 'part1-section', 'between-section', 'part2-section'].forEach(hide);
  $('timer').classList.add('hidden');
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const p = document.querySelector('#done-section p');
  if (p) p.textContent = code === 'other_session'
    ? 'This test is running in another browser, and only the browser that started it can continue. Your saved answers have been kept. Speak to the invigilator.'
    : code === 'session_ended'
      ? 'Your session has ended. Reload the page and sign in again to continue. Your saved answers have been kept.'
      : 'Your session was ended by the hiring team. Your saved answers have been kept. If you think this is a mistake, speak to the invigilator.';
  show('done-section');
}

function showBetween(timeUp) {
  ['overview-section', 'part1-section', 'part2-section'].forEach(hide);
  if (timeUp) {
    $('between-title').textContent = "Time's up for Part 1";
    $('between-note').textContent = 'Your saved Part 1 answers have been submitted and can no longer be changed.';
  }
  show('between-section');
}

let p2Starting = false;
async function beginPart2() {
  if (p2Starting || !P2) return;
  p2Starting = true;
  const btn = $('start-part2-btn'); btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>';
  $('between-error').textContent = '';
  try {
    const { durationSeconds, questions } = await api('/api/candidate/part2/start', { method: 'POST' });
    hide('between-section'); show('part2-section');
    document.body.classList.add('assessment'); // wide two-column layout, as in Part 1
    P2.state.remaining = durationSeconds;
    updateTimer(durationSeconds);
    await P2.load(questions);
    P2.startAutosave();
    currentPart = { ctrl: P2, onExpire: finishPart2 };
    P2.startHeartbeat(() => finishPart2());
  } catch (err) {
    if (err && err.status === 401) { sessionEnded(err.code); return; }
    $('between-error').textContent = `Could not start Part 2: ${err.message}. Please tell the invigilator.`;
    btn.disabled = false; btn.textContent = 'Start Part 2';
  } finally { p2Starting = false; }
}

async function submitPart2Clicked() {
  const answered = Object.values(P2.state.answers).filter((a) => a && a.trim()).length;
  if (answered < P2.state.questions.length && !confirm(`You've answered ${answered} of ${P2.state.questions.length} Part 2 questions. Submit your assessment anyway?`)) return;
  if (!confirm('Submit your assessment? You will not be able to change your answers after this.')) return;
  await finishPart2();
}

async function finishPart2() {
  if (!P2 || P2.state.submitted) return;
  currentPart = null; offline = false; removeOfflineOverlay();
  P2.state.submitted = true;
  await P2.saveCurrent();
  P2.stop();
  await P2.flushMetrics();
  await api('/api/candidate/part2/submit', { method: 'POST' }).catch(() => {});
  document.body.classList.remove('assessment');
  hide('part2-section'); show('done-section');
  $('timer').classList.add('hidden');
}

if (P2) {
  $('start-part2-btn').addEventListener('click', beginPart2);
  $('part2-submit-btn').addEventListener('click', submitPart2Clicked);
  $('part2-save').addEventListener('click', async () => { if (await P2.saveCurrent()) flashSavedTag('part2'); else flashWarning('Not saved yet. Check your connection; it will be saved automatically when it can.', false); });
  // Part 2 is open book: leaving the tab is allowed, never blocked, and recorded.
  const part2Running = () => P2 && !P2.state.submitted && !$('part2-section').classList.contains('hidden') && currentPart && currentPart.ctrl === P2;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && part2Running() && !offline) logSwitch('part2', 'tab_hidden');
  });
  // Switching to another window (a second monitor, say) blurs the page without hiding
  // the tab. Wait a moment so a tab switch, which fires both, is logged only once.
  window.addEventListener('blur', () => {
    if (!part2Running() || offline) return;
    setTimeout(() => { if (!document.hidden && !document.hasFocus() && part2Running() && !offline) logSwitch('part2', 'window_blur'); }, 400);
  });
  // Closing or reloading the page during Part 2 (a reload ends the test) still
  // delivers the typing metrics the panel sees next to each answer.
  window.addEventListener('pagehide', () => { if (part2Running()) P2.beaconMetrics(); });
}

// Resume on refresh
(async () => { try { await routeToStage(); } catch {} })();

// End screen: sign this browser out so the next candidate can sign in (shared lab PCs).
if ($('switch-user-btn')) $('switch-user-btn').addEventListener('click', async () => {
  try { await api('/api/candidate/logout', { method: 'POST' }); } catch {}
  location.reload();
});
