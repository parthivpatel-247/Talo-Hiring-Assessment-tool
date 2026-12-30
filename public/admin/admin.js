const $ = (id) => document.getElementById(id);

/* ---- Icons (inline, stroke-based) ---- */
const IC = {
  grid: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
  building: '<path d="M4 21V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v16M15 9h4a1 1 0 0 1 1 1v11M2 21h20M8 8h3M8 12h3M8 16h3"/>',
  funnel: '<path d="M3 4h18l-7 8.5V19l-4 2v-8.5z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  hourglass: '<path d="M5 22h14M5 2h14M7 2v4a5 5 0 0 0 10 0V2M7 22v-4a5 5 0 0 1 10 0v4"/>',
  star: '<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/>',
  rotate: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  trash: '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m2 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/>',
  dots: '<circle cx="12" cy="5" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="12" cy="19" r="1.6"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
};
const svg = (name, w = 16) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${IC[name] || ''}</svg>`;

/* ---- Theme ---- */
(function initTheme() {
  const btn = $('theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('talo-theme', next); } catch (e) {}
  });
})();

async function api(path, opts = {}, tries = 0) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body instanceof FormData ? {} : { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    credentials: 'include',
    cache: 'no-store', // never serve a cached candidate/question list after a change
  });
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    // A short per-request ceiling (429, kind 'ceiling'): wait a few seconds and send
    // the same request again, up to 3 times. A sign-in pause is shown as is, never
    // retried (that would resend a password).
    if (res.status === 429 && b.kind === 'ceiling' && tries < 3) {
      await new Promise((r) => setTimeout(r, (Number(b.retryAfter) || 5) * 1000));
      return api(path, opts, tries + 1);
    }
    // On a 500 the detail carries the real cause — surface it so failures are diagnosable.
    const msg = (res.status >= 500 && b.detail) ? `${b.error || 'Server error'}: ${b.detail}` : (b.error || `Request failed (${res.status})`);
    throw new Error(msg);
  }
  return res.json();
}
// Numbers from the server, escaped anyway: a value stored as text must never become markup.
function num(v) { return escapeHtml(v == null ? '' : String(v)); }
// Escapes text for HTML content AND attribute values (quotes included).
function escapeHtml(s) { const d = document.createElement('div'); d.textContent = s ?? ''; return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }

// Candidate-accurate renderer — IDENTICAL logic to the exam portal's renderRich
// (public/app.js), so the admin "shown to candidate" preview matches exactly what
// a student sees. Kept in sync by copy; both must change together.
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
function renderRich(md) {
  if (!md) return '';
  const lines = md.split('\n');
  let html = '', i = 0, inExample = false;
  const closeEx = () => { if (inExample) { html += '</div>'; inExample = false; } };
  const DIFF = { easy: 'diff-easy', medium: 'diff-medium', hard: 'diff-hard' };
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    if (/^```/.test(t)) {
      let code = ''; i++;
      while (i < lines.length && !/^```/.test(lines[i].trim())) { code += lines[i] + '\n'; i++; }
      i++; html += `<pre>${escapeHtml(code.replace(/\n$/, ''))}</pre>`; continue;
    }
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
    if (/^>\s+/.test(t)) {
      closeEx();
      let topic = t.replace(/^>\s+/, ''); let pill = '';
      const m = topic.match(/\s·\s*(Easy|Medium|Hard)\s*$/i);
      if (m) { topic = topic.slice(0, m.index).trim(); pill = `<span class="badge ${DIFF[m[1].toLowerCase()]}">${escapeHtml(m[1])}</span>`; }
      html += `<div class="q-topicrow"><span class="q-topic">${escapeHtml(topic)}</span>${pill}</div>`;
      i++; continue;
    }
    const exm = t.match(/^\*\*((?:Example|Buggy pseudocode|Buggy program|Pseudocode|Sample)[^*]*)\*\*$/i);
    if (exm) { closeEx(); html += `<div class="example"><div class="ex-head">${escapeHtml(exm[1])}</div>`; inExample = true; i++; continue; }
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
function setNotice(id, msg, kind = '') { const el = $(id); if (!el) return; el.textContent = msg; el.className = 'notice' + (kind ? ' ' + kind : ''); el.classList.remove('hidden'); }

/* ---- Who is signed in: owner flag and role in this team (set by loadConfig) ---- */
let MY_OWNER = false;
let TEAM_ROLE = 'manager';
const ROLE_NAMES = { manager: 'Manager', interviewer: 'Interviewer', member: 'Panel member' };
const roleName = (r) => ROLE_NAMES[r] || 'Panel member';

/* ---- Nav / views ---- */
const VIEWS = {
  overview: { title: 'Overview', sub: 'Campus drive · Batch 2026' },
  room: { title: 'Test room', sub: 'Who is in the test right now' },
  funnel: { title: 'Hiring funnel', sub: 'From resume to hire, by college' },
  questions: { title: 'Question bank', sub: 'SQL & Python problems' },
  resumes: { title: 'Resumes', sub: 'Upload & parse candidate resumes' },
  live: { title: 'Live interviews', sub: 'Associate and Senior CXE: candidates, hiring roles, cases and AI prompts' },
  access: { title: 'Access', sub: 'People, roles, invites and sign-in' },
  activity: { title: 'Activity log', sub: 'Recent admin actions' },
  platform: { title: 'Platform', sub: 'Company workspaces, sign-ups and limits' },
};
document.querySelectorAll('.nav-item').forEach((it) => {
  const icon = it.dataset.icon;
  if (icon) it.insertAdjacentHTML('afterbegin', svg(icon, 17));
  it.addEventListener('click', () => showView(it.dataset.view));
});
function currentView() {
  const v = document.querySelector('.view:not(.hidden)');
  return v ? v.id.replace(/^view-/, '') : 'overview';
}
function showView(name) {
  const switching = currentView() !== name; // reload data only on an actual view change
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.toggle('on', n.dataset.view === name));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${name}`));
  if (name === 'access' && IS_MANAGER) loadMembers();
  if (switching && name === 'activity') { refreshFlags().catch(() => {}); refreshAudit().catch(() => {}); }
  if (switching && name === 'questions') { refreshQuestions().catch(() => {}); refreshInsights().catch(() => {}); loadDrafts().catch(() => {}); }
  if (switching && name === 'overview') refreshCandidates().catch(() => {});
  if (switching && name === 'funnel') refreshFunnel().catch((e) => { $('funnel-body').innerHTML = `<div class="notice warn">${escapeHtml(e.message)}</div>`; });
  if (switching && name === 'live' && window.TaloLive) window.TaloLive.load();
  if (switching && name === 'platform' && window.TaloPlatform) window.TaloPlatform.load();
  if (window.TaloRoom) window.TaloRoom.visible(name === 'room');
  const meta = VIEWS[name] || VIEWS.overview;
  $('page-title').textContent = meta.title;
  $('page-sub').textContent = `${meta.sub} · ${MY_OWNER ? 'Owner' : roleName(TEAM_ROLE)}`;
  $('shell').classList.remove('nav-open');
  window.scrollTo({ top: 0 });
}
$('nav-toggle').addEventListener('click', () => $('shell').classList.toggle('nav-open'));
$('scrim').addEventListener('click', () => $('shell').classList.remove('nav-open'));

/* ---- Role + colleges (loaded from /config) ---- */
let ROLE = 'manager';
let IS_MANAGER = true;
let COLLEGES = [];
// Question sections for the "Add a question" dropdown — loaded from /config so new
// sections (DSA, Scenario, or any future type) appear automatically.
let CATEGORIES = [
  { value: 'sql', label: 'SQL', marks: 3 },
  { value: 'python', label: 'Python', marks: 4 },
  { value: 'dsa', label: 'DSA', marks: 5 },
  { value: 'scenario', label: 'Scenario', marks: 5 },
];
// Candidate list filter/sort state.
let allCandidates = [];
let filterCollege = 'all';
let filterStatus = 'all';
let sortBy = 'total';
let ASSESSMENT_MINUTES = 60;
// Writers site (TEAM = "docs"): two-part writing test. Set from /config.
let IS_DOCS = false;
let SUP_COUNTS = null, SUP_POOL = null; // support: questions per type + bank counts
const SUP_CATS = ['sql', 'python', 'dsa', 'scenario', 'mcq'];
let DOCS = null; // { part1: {questions, minutes, marks}, part2: {...}, wordLimit, pool: {part1, part2}, limits }
// Assessment settings (both sites): the feature switches, see src/lib/features.ts.
let FEATURES = null, FEATURE_LIMITS = null, PART2_POOL = null;
const PART_LABELS = { part1: 'Part 1', part2: 'Part 2' };
function categoryLabel(cat) { return IS_DOCS ? (PART_LABELS[cat] || cat) : String(cat || '').toUpperCase(); }

// True if the manager has unsaved edits in the college editor (renamed/added/
// removed a row but not yet clicked Save). A background refresh must not wipe them.
function isCollegeEditorDirty() {
  const box = $('college-editor'); if (!box) return false;
  const rows = Array.from(box.querySelectorAll('.college-row'));
  if (rows.length !== COLLEGES.length) return true;
  return rows.some((r) => {
    const inp = r.querySelector('.college-input');
    return inp && inp.value.trim() !== (inp.dataset.orig || '').trim();
  });
}

// preserveEdits: on a background/auto refresh, keep whatever the user is mid-editing
// (college editor, focused duration field) instead of clobbering it with server state.
async function loadConfig({ preserveEdits = false } = {}) {
  try {
    const cfg = await api('/api/admin/config');
    ROLE = cfg.role || 'manager';
    applyWorkspaceBrand(cfg.workspace);
    COLLEGES = Array.isArray(cfg.colleges) ? cfg.colleges : [];
    if (Array.isArray(cfg.questionCategories) && cfg.questionCategories.length) CATEGORIES = cfg.questionCategories;
    if (cfg.assessmentMinutes) ASSESSMENT_MINUTES = cfg.assessmentMinutes;
    if (cfg.questionCounts) { SUP_COUNTS = cfg.questionCounts; SUP_POOL = cfg.pool || null; }
    IS_DOCS = cfg.team === 'docs';
    DOCS = IS_DOCS ? cfg.docs : null;
    SIGNIN_PAUSES = Number(cfg.signinPauses) || 0;
    START_OPEN = !!cfg.startOpen;
    TEST_WINDOW = cfg.testWindow || null;
    FEATURES = cfg.features || null; FEATURE_LIMITS = cfg.featureLimits || null; PART2_POOL = cfg.part2Pool || null;
    renderTeamSwitch(cfg);
    CURRENT_TEAM = cfg.teamId || (cfg.team === 'docs' ? 'writers' : 'support');
    MY_USER_ID = cfg.userId || null;
    MY_OWNER = !!cfg.owner;
    if ($('nav-platform')) $('nav-platform').classList.toggle('hidden', !cfg.platform);
    TEAM_ROLE = cfg.teamRole || (cfg.role === 'manager' ? 'manager' : 'member');
  } catch { ROLE = 'manager'; COLLEGES = []; }
  IS_MANAGER = ROLE === 'manager';
  document.body.classList.toggle('member', !IS_MANAGER);
  // Interviewers look but don't act: no decisions, grading runs or exports on the campus test.
  document.body.classList.toggle('interviewer', TEAM_ROLE === 'interviewer');
  document.body.classList.toggle('team-docs', IS_DOCS);
  renderPauses();
  renderDocsOpen();
  if (IS_DOCS && $('bulk-json')) $('bulk-json').placeholder = '{"questions":[{"part":1,"prompt":"...","marks":5,"wordLimit":150},{"part":2,"prompt":"..."}]}';
  const driveName = IS_DOCS ? 'Writers drive' : 'Campus drive';
  $('page-sub').textContent = `${driveName} · Batch 2026 · ${MY_OWNER ? 'Owner' : roleName(TEAM_ROLE)}`;
  if (IS_DOCS) {
    document.title = 'Talo Admin — Writers hiring';
    VIEWS.overview.sub = 'Writers drive · Batch 2026';
    VIEWS.questions.sub = 'Writing questions for Part 1 and Part 2';
    const qp = $('q-prompt'); if (qp) qp.placeholder = 'e.g. Rewrite this error message so a first-time user understands what went wrong and what to do next: …';
    renderDocsLength(preserveEdits);
    const addBtn = $('q-add-btn'); if (addBtn && !addBtn.disabled) addBtn.textContent = 'Add question';
    const note = $('analysis-note');
    if (note && !analyzing && note.dataset.docsDefault !== '1') { note.dataset.docsDefault = '1'; note.textContent = 'AI reads each submitted answer as a whole and gives marks with a short reason. Export the results to CSV to review them.'; }
    const th = document.querySelector('#question-table thead th:nth-child(4)'); if (th) th.textContent = 'Word limit';
    const pb = $('process-btn'); if (pb && !pb.disabled) pb.textContent = 'Parse resumes';
  }
  const who = $('side-who');
  if (who) who.innerHTML = `<b>${escapeHtml(TEAM_SHORT[CURRENT_TEAM] || (IS_DOCS ? 'Writers' : 'Support'))} hiring</b>${escapeHtml(MY_OWNER ? 'Owner' : roleName(TEAM_ROLE))}`;
  populateCollegeControls();
  if (!(preserveEdits && isCollegeEditorDirty())) renderCollegeEditor();
  populateCategorySelect();
  const durInput = $('duration-input');
  if (durInput && ASSESSMENT_MINUTES) {
    const userBusy = preserveEdits && (durInput === document.activeElement || Number(durInput.value) !== ASSESSMENT_MINUTES);
    if (!userBusy) durInput.value = ASSESSMENT_MINUTES;
  }
  if (!IS_DOCS) renderSupportLength(preserveEdits);
  renderFeatures(preserveEdits);
  if (IS_MANAGER) loadMail(preserveEdits);
  loadPhotoCheck();
  if (!IS_DOCS) loadPaperRules().catch(() => {});
}

// ---- Emails to candidates (Overview, manager only; src/routes/admin-mail.ts) ----
const MAIL_LABEL = { invite: 'Invite', reminder: 'Reminder', shortlisted: 'Result: shortlisted', rejected: 'Result: not selected', interview: 'Interview invite', offer: 'Offer', not_selected: 'Not selected after interview' };
const MAIL_WHO = { invite: "haven't been invited", reminder: "haven't started", shortlisted: 'shortlisted, not told yet', rejected: 'rejected, not told yet', interview: 'at Interview, not emailed yet', offer: 'at Offer, not emailed yet', not_selected: 'not selected after shortlist, not told yet' };
let MAIL = null, MAIL_KIND = 'invite', mailSending = false;
function mailDirty() {
  const k = MAIL && MAIL.kinds.find((x) => x.kind === MAIL_KIND);
  return !!k && ($('mail-subject').value !== k.subject || $('mail-body').value !== k.body);
}
async function loadMail(preserveEdits) {
  if (!$('mail-card')) return;
  try { MAIL = await api('/api/admin/candidate-mail'); } catch { return; }
  renderMail(preserveEdits && (mailDirty() || $('mail-card').contains(document.activeElement)));
}
function renderMail(keepText) {
  if (!MAIL) return;
  const off = $('mail-off');
  off.classList.toggle('hidden', MAIL.configured);
  off.textContent = MAIL.configured ? '' : "Email isn't set up for Talo yet, so nothing can be sent. You can still write and preview the emails. To send them, set up Gmail or Resend (docs/GO-LIVE.md, step 3: Email).";
  $('mail-kinds').innerHTML = MAIL.kinds.map((k) =>
    `<button class="fchip ${k.kind === MAIL_KIND ? 'on' : ''}" data-mail-kind="${k.kind}" role="tab" aria-selected="${k.kind === MAIL_KIND}">${escapeHtml(MAIL_LABEL[k.kind])} <span class="fchip-n">${num(k.waiting)}</span></button>`).join('');
  $('mail-link').textContent = MAIL.link;
  const chk = $('mail-code-chk');
  if (chk) { chk.checked = !!MAIL.signinCode; chk.disabled = !MAIL.configured && !MAIL.signinCode; }
  const k = MAIL.kinds.find((x) => x.kind === MAIL_KIND);
  if (!keepText) { $('mail-subject').value = k.subject; $('mail-body').value = k.body; }
  const send = $('mail-send');
  send.textContent = k.waiting ? `Send to ${k.waiting} student${k.waiting === 1 ? '' : 's'}` : 'Nobody waiting';
  send.disabled = mailSending || !MAIL.configured || !k.waiting;
  send.title = !MAIL.configured ? 'Email is not set up' : (k.waiting ? `${k.waiting} student(s) ${MAIL_WHO[k.kind]}` : `Nobody is waiting for this email (${k.sent} already sent)`);
}
if ($('mail-kinds')) $('mail-kinds').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mail-kind]'); if (!b || mailSending) return;
  if (mailDirty() && !confirm('Leave this email without saving your changes?')) return;
  MAIL_KIND = b.dataset.mailKind;
  $('mail-preview').classList.add('hidden'); $('mail-status').classList.add('hidden');
  renderMail(false);
});
if ($('mail-code-chk')) $('mail-code-chk').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (!confirm(on ? 'From now on, students need a code sent to their email to sign in. Turn it on?' : 'Students will sign in with their email only. Turn the code off?')) { e.target.checked = !on; return; }
  try {
    await api('/api/admin/candidate-mail/signin-code', { method: 'PUT', body: JSON.stringify({ on }) });
    MAIL = await api('/api/admin/candidate-mail'); renderMail(true);
    setNotice('mail-status', on ? 'Code at sign-in is on.' : 'Code at sign-in is off.', 'ok');
  } catch (err) { e.target.checked = !on; setNotice('mail-status', err.message, 'warn'); }
});
async function saveMailText(reset) {
  const body = reset ? { kind: MAIL_KIND, subject: '', body: '' } : { kind: MAIL_KIND, subject: $('mail-subject').value, body: $('mail-body').value };
  await api('/api/admin/candidate-mail/template', { method: 'PUT', body: JSON.stringify(body) });
  MAIL = await api('/api/admin/candidate-mail');
  renderMail(false);
}
if ($('mail-save')) $('mail-save').addEventListener('click', async () => {
  try { await saveMailText(false); setNotice('mail-status', 'Saved.', 'ok'); } catch (e) { setNotice('mail-status', e.message, 'warn'); }
});
if ($('mail-default')) $('mail-default').addEventListener('click', async () => {
  if (!confirm(`Replace the ${MAIL_LABEL[MAIL_KIND].toLowerCase()} text with Talo's default?`)) return;
  try { await saveMailText(true); setNotice('mail-status', 'Back to the default text.', 'ok'); } catch (e) { setNotice('mail-status', e.message, 'warn'); }
});
if ($('mail-preview-btn')) $('mail-preview-btn').addEventListener('click', async () => {
  try {
    if (mailDirty()) await saveMailText(false);
    const p = await api('/api/admin/candidate-mail/preview', { method: 'POST', body: JSON.stringify({ kind: MAIL_KIND }) });
    const el = $('mail-preview');
    el.className = 'notice';
    el.textContent = `${p.example ? 'Example (nobody is waiting for this email): ' : ''}To: ${p.to}\nSubject: ${p.subject}\n\n${p.text}`;
  } catch (e) { setNotice('mail-status', e.message, 'warn'); }
});
if ($('mail-send')) $('mail-send').addEventListener('click', async () => {
  const k = MAIL && MAIL.kinds.find((x) => x.kind === MAIL_KIND); if (!k || !k.waiting) return;
  if (mailDirty() && !confirm('Your changes to the text are not saved. Save them and send?')) return;
  if (!confirm(`Send "${MAIL_LABEL[MAIL_KIND]}" to ${k.waiting} student${k.waiting === 1 ? '' : 's'} who ${MAIL_WHO[MAIL_KIND]}? Each student gets it once.`)) return;
  mailSending = true; renderMail(true);
  let sent = 0, failed = 0;
  try {
    if (mailDirty()) await saveMailText(false);
    for (let round = 0; round < 200; round++) {
      const r = await api('/api/admin/candidate-mail/send', { method: 'POST', body: JSON.stringify({ kind: MAIL_KIND }) });
      sent += r.sent; failed += r.failed;
      setNotice('mail-status', `Sending… ${sent} sent${failed ? `, ${failed} failed` : ''}${r.remaining ? `, ${r.remaining} to go` : ''}.`);
      if (!r.remaining || (r.sent === 0 && r.failed === 0)) break;
    }
    setNotice('mail-status', `Done: ${sent} sent${failed ? `, ${failed} failed. Failed ones can be sent again after 10 minutes (Activity log has the totals).` : '.'}`, failed ? 'warn' : 'ok');
  } catch (e) {
    setNotice('mail-status', `Stopped after ${sent} sent: ${e.message}`, 'warn');
  } finally {
    mailSending = false;
    try { MAIL = await api('/api/admin/candidate-mail'); } catch { /* keep the old counts */ }
    renderMail(false);
  }
});

// ---- Assessment settings (both sites, manager only) ----
// Support: every switch. Writers: two parts, word limits and the question order are
// built in, so only AI-likelihood on every answer and the interview guide switch.
function renderFeatures(preserveEdits) {
  const card = $('features-card'); if (!card || !FEATURES) return;
  const box = $('features-form');
  if (preserveEdits && box && box.contains(document.activeElement)) return;
  const f = FEATURES;
  const set = (id, v) => { const el = $(id); if (!el) return; if (el.type === 'checkbox') el.checked = !!v; else el.value = v; el.disabled = !IS_MANAGER; };
  set('feat-two-part', f.twoPart); set('feat-p2-q', f.part2Questions); set('feat-p2-min', f.part2Minutes);
  set('feat-pinned-last', f.pinnedLast); set('feat-word-limit', f.wordLimit);
  set('feat-ai-all', f.aiLikelihoodAll); set('feat-interview', f.interviewGuide); set('feat-run-code', f.runCode);
  const p2 = $('feat-p2-pool');
  if (p2 && PART2_POOL) {
    const have = PART2_POOL.active || 0, need = f.part2Questions, req = PART2_POOL.required || 0;
    p2.innerHTML = have >= need
      ? `<span class="pool-ok">${have} Part 2 question${have === 1 ? '' : 's'} active${req ? ` · ${req} for every candidate` : ''}</span>`
      : `<span class="pool-low">${have} Part 2 question${have === 1 ? '' : 's'} active · needs at least ${need}${f.twoPart ? ' — candidates can\'t start Part 2 until the bank has enough' : ''}</span>`;
  }
  const p2Rows = document.querySelectorAll('.feat-p2-only');
  p2Rows.forEach((r) => { r.classList.toggle('feat-dim', !f.twoPart); r.querySelectorAll('input, select').forEach((i) => { i.disabled = !f.twoPart || !IS_MANAGER; }); });
  const btn = $('features-save-btn'); if (btn) btn.disabled = !IS_MANAGER;
}
if ($('feat-two-part')) $('feat-two-part').addEventListener('change', () => {
  document.querySelectorAll('.feat-p2-only').forEach((r) => { const off = !$('feat-two-part').checked; r.classList.toggle('feat-dim', off); r.querySelectorAll('input, select').forEach((i) => { i.disabled = off || !IS_MANAGER; }); });
});
if ($('features-save-btn')) $('features-save-btn').addEventListener('click', async () => {
  const body = { aiLikelihoodAll: $('feat-ai-all').checked, interviewGuide: $('feat-interview').checked };
  if (!IS_DOCS) {
    Object.assign(body, {
      twoPart: $('feat-two-part').checked,
      part2Questions: Math.round(Number($('feat-p2-q').value)),
      part2Minutes: Math.round(Number($('feat-p2-min').value)),
      pinnedLast: $('feat-pinned-last').checked,
      wordLimit: Math.round(Number($('feat-word-limit').value)),
      runCode: $('feat-run-code').checked,
    });
  }
  const btn = $('features-save-btn'); btn.disabled = true;
  try {
    const r = await api('/api/admin/features', { method: 'POST', body: JSON.stringify(body) });
    FEATURES = r.features; if (r.part2Pool) PART2_POOL = r.part2Pool; renderDocsOpen();
    renderFeatures(false);
    setNotice('features-status', 'Saved. Candidates who start from now get these settings; tests already running keep theirs.', 'ok');
  } catch (e) { setNotice('features-status', e.message, 'warn'); }
  finally { btn.disabled = !IS_MANAGER; }
});

// ---- Support: questions of each type per candidate (Assessment length) ----
function renderSupportLength(preserveEdits) {
  if (!SUP_COUNTS) return;
  for (const c of SUP_CATS) {
    const el = $(`sup-q-${c}`);
    if (el) {
      const busy = preserveEdits && el.value !== '' && (el === document.activeElement || Number(el.value) !== SUP_COUNTS[c]);
      if (!busy) el.value = SUP_COUNTS[c];
      el.disabled = !IS_MANAGER;
    }
    const cell = $(`sup-pool-${c}`); if (!cell || !SUP_POOL) continue;
    const have = SUP_POOL.active[c] || 0, need = SUP_COUNTS[c], req = SUP_POOL.required[c] || 0;
    const reqText = req ? ` · ${req} for every candidate, ${need - req > 0 ? `${need - req} drawn at random` : 'none drawn'}` : '';
    cell.innerHTML = req > need
      ? `<span class="pool-low">${have} active · ${req} must go to every candidate, so this needs at least ${req}</span>`
      : have >= need
        ? `<span class="pool-ok">${have} active${reqText}</span>`
        : `<span class="pool-low">${have} active · needs at least ${need}</span>`;
  }
  const tot = $('sup-length-total');
  if (tot) { const n = SUP_CATS.reduce((s, c) => s + (SUP_COUNTS[c] || 0), 0); tot.textContent = `${n} question${n === 1 ? '' : 's'} per candidate`; }
  const btn = $('duration-save-btn'); if (btn) btn.disabled = !IS_MANAGER;
  const d = $('duration-input'); if (d) d.disabled = !IS_MANAGER;
}

// ---- Flags (integrity alerts) in the manager portal ----
async function refreshFlags() {
  const list = $('flags-list'); if (!list) return;
  let data;
  try { data = await api('/api/admin/flags'); }
  catch { list.innerHTML = '<p class="muted" style="margin:0">Could not load flags.</p>'; return; }
  const flags = data.flags || [];
  if (!flags.length) { list.innerHTML = '<p class="muted" style="margin:0">No flags — nothing suspicious so far.</p>'; return; }
  list.innerHTML = flags.map((f) => {
    const sev = f.severity === 'high' ? 'danger' : 'warn';
    const items = f.items.map((it) => `<li><span class="pill ${it.severity === 'high' ? 'danger' : 'warn'}">${escapeHtml(it.label)}</span> ${escapeHtml(it.detail)}</li>`).join('');
    const who = escapeHtml(f.name || '(no name)') + ' · ' + escapeHtml(f.email) + (f.college ? ' · ' + escapeHtml(f.college) : '');
    return `<div class="flag-card ${sev}" style="border:1px solid var(--border);border-left:4px solid var(--${f.severity === 'high' ? 'danger' : 'warn'});border-radius:10px;padding:10px 12px;margin-bottom:8px">
      <div style="font-weight:600;margin-bottom:4px">${who}</div>
      <ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.7">${items}</ul>
    </div>`;
  }).join('');
}

// Fill the "Add a question" Type dropdown from CATEGORIES (loaded from /config),
// so DSA, Scenario and any future section show up without a code change.
function populateCategorySelect() {
  const sel = $('q-category'); if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = CATEGORIES.map((c) => `<option value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</option>`).join('');
  if (CATEGORIES.some((c) => c.value === prev)) sel.value = prev;
  updateMarksPlaceholder();
}
function updateMarksPlaceholder() {
  const sel = $('q-category'), marks = $('q-marks'); if (!sel || !marks) return;
  const c = CATEGORIES.find((x) => x.value === sel.value);
  marks.placeholder = c ? `auto (${c.label} ${c.marks})` : 'auto';
  // Multiple choice: options and the right one instead of a reference answer; Part 1 only.
  const mcq = !IS_DOCS && sel.value === 'mcq';
  if ($('q-mcq-box')) $('q-mcq-box').classList.toggle('hidden', !mcq);
  if ($('q-answer-box')) $('q-answer-box').classList.toggle('hidden', mcq);
  if ($('q-part')) { if (mcq) $('q-part').value = '1'; $('q-part').disabled = mcq; }
  if ($('q-wordlimit')) $('q-wordlimit').disabled = mcq;
  const add = $('q-add-btn'); if (add && !add.disabled && !IS_DOCS) add.textContent = mcq ? 'Add question' : 'Add question & enrich with AI';
}
function mcqOptionsTyped() { return ($('q-options') ? $('q-options').value : '').split('\n').map((o) => o.trim()).filter(Boolean); }
function renderCorrectSelect() {
  const sel = $('q-correct'); if (!sel) return;
  const opts = mcqOptionsTyped(), prev = sel.value;
  sel.innerHTML = opts.length ? '<option value="">Choose the right option</option>' + opts.map((o, i) => `<option value="${i}">${String.fromCharCode(65 + i)}. ${escapeHtml(o.length > 80 ? o.slice(0, 80) + '…' : o)}</option>`).join('') : '<option value="">Type the options first</option>';
  if (prev !== '' && Number(prev) < opts.length) sel.value = prev;
}
if ($('q-options')) $('q-options').addEventListener('input', renderCorrectSelect);

/* ---- College editor (manager, on Resumes tab) ---- */
function collegeRowHtml(name) {
  return `<div class="college-row"><input class="college-input" data-orig="${escapeHtml(name)}" value="${escapeHtml(name)}" maxlength="80" placeholder="College name" /><button class="icon-btn college-del" type="button" aria-label="Remove">${svg('x', 15)}</button></div>`;
}
function wireCollegeDelButtons() {
  const box = $('college-editor'); if (!box) return;
  box.querySelectorAll('.college-del').forEach((b) => {
    b.onclick = () => {
      const row = b.closest('.college-row');
      const name = (row.querySelector('.college-input').dataset.orig || '').trim();
      // Existing college: warn before removing so no one drops one by accident —
      // and tell them how many candidates it will unassign.
      if (name) {
        const inIt = (allCandidates || []).filter((c) => c.college === name).length;
        const msg = inIt
          ? `Remove the college "${name}"?\n\n${inIt} candidate(s) are in it — they will become Unassigned when you click "Save colleges". This cannot be undone.`
          : `Remove the college "${name}"? It takes effect when you click "Save colleges".`;
        if (!confirm(msg)) return;
      }
      row.remove();
    };
  });
}
function renderCollegeEditor() {
  const box = $('college-editor'); if (!box) return;
  box.innerHTML = COLLEGES.map(collegeRowHtml).join('');
  wireCollegeDelButtons();
}
if ($('college-add-btn')) $('college-add-btn').addEventListener('click', () => {
  $('college-editor').insertAdjacentHTML('beforeend', collegeRowHtml(''));
  wireCollegeDelButtons();
});
if ($('college-save-btn')) $('college-save-btn').addEventListener('click', async () => {
  const rows = Array.from($('college-editor').querySelectorAll('.college-row'));
  const colleges = [], renames = [], seen = new Set();
  for (const row of rows) {
    const inp = row.querySelector('.college-input');
    const val = inp.value.trim();
    const orig = inp.dataset.orig || '';
    if (!val) continue;
    if (seen.has(val.toLowerCase())) { setNotice('college-status', `Duplicate name: "${val}". College names must be unique.`, 'warn'); return; }
    seen.add(val.toLowerCase());
    colleges.push(val);
    if (orig && orig !== val) renames.push({ from: orig, to: val });
  }
  // Zero colleges is allowed — colleges are optional. Confirm clearing them all,
  // since every candidate will be moved to Unassigned.
  if (!colleges.length && !confirm('Remove ALL colleges? Every candidate will become Unassigned, and new uploads won\'t have a college. Continue?')) return;
  try {
    const r = await api('/api/admin/colleges', { method: 'POST', body: JSON.stringify({ colleges, renames }) });
    COLLEGES = r.colleges || colleges;
    // If the active filter pointed at a college that was just removed, reset it.
    if (filterCollege !== 'all' && filterCollege !== '__none' && !COLLEGES.includes(filterCollege)) filterCollege = 'all';
    populateCollegeControls();
    renderCollegeEditor();
    await refreshCandidates();
    const unassigned = r.unassigned || 0;
    setNotice('college-status',
      `Saved ${COLLEGES.length} college(s).`
      + (renames.length ? ` Renamed ${renames.length} — existing candidates updated.` : '')
      + (unassigned ? ` ${unassigned} candidate(s) moved to Unassigned.` : ''),
      'ok');
  } catch (e) { setNotice('college-status', `Error: ${e.message}`, 'warn'); }
});

// ---- Assessment length (manager only) ----
if ($('duration-save-btn')) $('duration-save-btn').addEventListener('click', async () => {
  const mins = Math.round(Number($('duration-input').value));
  if (!Number.isFinite(mins) || mins < 5 || mins > 240) {
    setNotice('duration-status', 'Enter a whole number of minutes between 5 and 240.', 'warn');
    return;
  }
  const counts = {};
  for (const c of SUP_CATS) {
    const v = $(`sup-q-${c}`) ? $(`sup-q-${c}`).value.trim() : '';
    counts[c] = v === '' ? 0 : Number(v);
  }
  try {
    const r = await api('/api/admin/assessment-length', { method: 'POST', body: JSON.stringify({ counts, minutes: mins }) });
    ASSESSMENT_MINUTES = r.assessmentMinutes || mins;
    SUP_COUNTS = r.counts; SUP_POOL = r.pool; renderDocsOpen();
    $('duration-input').value = ASSESSMENT_MINUTES;
    renderSupportLength(false);
    const n = SUP_CATS.reduce((s, c) => s + (SUP_COUNTS[c] || 0), 0);
    setNotice('duration-status', `Saved: ${SUP_CATS.map((c) => `${c === 'dsa' ? 'DSA' : c === 'sql' ? 'SQL' : c[0].toUpperCase() + c.slice(1)} ${SUP_COUNTS[c]}`).join(', ')} (${n} question${n === 1 ? '' : 's'}) in ${ASSESSMENT_MINUTES} minutes. Candidates who start from now get this.`, 'ok');
  } catch (e) { setNotice('duration-status', `Error: ${e.message}`, 'warn'); }
});

// ---- Writers site: questions + minutes for each part (manager only) ----
// Sign-in pauses (both sites): shown on Overview only while one is active.
let SIGNIN_PAUSES = 0;
function renderPauses() {
  const card = $('pauses-card'); if (!card) return;
  card.classList.toggle('hidden', !SIGNIN_PAUSES);
  $('pauses-pill').textContent = String(SIGNIN_PAUSES);
  const btn = $('pauses-lift-btn');
  btn.disabled = !IS_MANAGER;
  btn.title = IS_MANAGER ? '' : 'Only a manager can lift sign-in pauses';
}
if ($('pauses-lift-btn')) $('pauses-lift-btn').addEventListener('click', async () => {
  if (!confirm('Lift every sign-in pause now? Anyone paused can sign in again straight away, and all wrong-sign-in counts start from zero.')) return;
  const btn = $('pauses-lift-btn'); btn.disabled = true;
  try { await api('/api/admin/signin-pauses/clear', { method: 'POST' }); SIGNIN_PAUSES = 0; }
  catch (e) { alert('Could not lift the pauses: ' + e.message); }
  finally { renderPauses(); }
});

// Open / close the test (both sites). Writers starts closed; support starts open.
let START_OPEN = false;
// Scheduled window for starting the test ({opensAt, closesAt}, ISO) or null; see lib/schedule.ts.
let TEST_WINDOW = null;
function windowStateNow(w) { const n = Date.now(); return n < Date.parse(w.opensAt) ? 'before' : n < Date.parse(w.closesAt) ? 'open' : 'after'; }
function testOpenNow() { return TEST_WINDOW ? windowStateNow(TEST_WINDOW) === 'open' : !!START_OPEN; }
function whenShort(iso) { return new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }); }
function scheduleText(w) {
  if (!w) return '';
  const st = windowStateNow(w);
  return st === 'before' ? `Opens ${whenShort(w.opensAt)} · closes ${whenShort(w.closesAt)} (scheduled)`
    : st === 'open' ? `Open until ${whenShort(w.closesAt)} (scheduled)` : `Closed at ${whenShort(w.closesAt)} (scheduled)`;
}
// Local "YYYY-MM-DDTHH:MM" for a datetime-local field, and back to ISO.
function toLocalInput(iso) { const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }
function fromLocalInput(v) { const d = new Date(v); return Number.isFinite(d.getTime()) ? d.toISOString() : ''; }
setInterval(() => { if (TEST_WINDOW) renderDocsOpen(); }, 30000); // the schedule opens and closes by itself
/**
 * What the question bank is short of for the set each candidate gets (Assessment
 * length). With a shortfall a candidate can't start: their page says the test isn't
 * ready. Empty when the bank is big enough.
 */
function bankShortfalls() {
  const out = [];
  const add = (label, have, need, req) => {
    if (req > need) out.push(`${label}: ${req} questions are marked for every candidate, but each candidate gets only ${need}`);
    else if (have < need) out.push(`${label}: ${have} active, each candidate needs ${need}`);
  };
  if (IS_DOCS && DOCS && DOCS.pool) {
    for (const p of ['part1', 'part2']) add(p === 'part1' ? 'Part 1' : 'Part 2', DOCS.pool[p] || 0, DOCS[p].questions, (DOCS.pool.required && DOCS.pool.required[p]) || 0);
  } else if (!IS_DOCS && SUP_COUNTS && SUP_POOL) {
    const NAME = { sql: 'SQL', python: 'Python', dsa: 'DSA', scenario: 'Scenario', mcq: 'MCQ' };
    for (const c of SUP_CATS) if (SUP_COUNTS[c] > 0 || (SUP_POOL.required[c] || 0) > 0) add(NAME[c], SUP_POOL.active[c] || 0, SUP_COUNTS[c] || 0, SUP_POOL.required[c] || 0);
    // Part 2 (open book), when it is switched on: candidates stop at Part 2 instead.
    if (FEATURES && FEATURES.twoPart && PART2_POOL) add('Part 2', PART2_POOL.active || 0, FEATURES.part2Questions || 0, PART2_POOL.required || 0);
  }
  return out;
}

function renderDocsOpen() {
  const short = bankShortfalls();
  const warn = $('bank-short');
  if (warn) {
    warn.classList.toggle('hidden', !short.length);
    warn.innerHTML = short.length
      ? `<b>${short.every((x) => x.startsWith('Part 2')) ? "Candidates can't start Part 2 yet." : "Candidates can't start yet."}</b> The question bank is short: ${short.map(escapeHtml).join('; ')}. Add questions in Question bank, or change the numbers in Resumes → Assessment length.`
      : '';
  }
  const open = testOpenNow();
  const what = IS_DOCS ? 'Part 1' : 'the test';
  const pill = $('docs-open-pill'), btn = $('docs-open-btn'), note = $('docs-open-note');
  if (pill) { pill.textContent = open ? 'Open' : 'Closed'; pill.className = 'pill ' + (open ? 'ok' : 'warn'); }
  if (note) note.textContent = (TEST_WINDOW ? scheduleText(TEST_WINDOW) + '. ' : '') + `Candidates can sign in and read the rules at any time, but can start ${what} only while the test is open. Anyone given Resume or Retake can start for 3 hours even while it is closed.`;
  const sch = $('sched-row');
  if (sch) {
    $('sched-open').disabled = $('sched-close').disabled = $('sched-save').disabled = !IS_MANAGER;
    $('sched-clear').classList.toggle('hidden', !TEST_WINDOW || !IS_MANAGER);
    if (TEST_WINDOW && document.activeElement !== $('sched-open') && document.activeElement !== $('sched-close')) {
      $('sched-open').value = toLocalInput(TEST_WINDOW.opensAt); $('sched-close').value = toLocalInput(TEST_WINDOW.closesAt);
    }
  }
  if (btn) {
    btn.textContent = open ? 'Close the test' : 'Open the test';
    btn.className = open ? 'secondary' : 'primary';
    btn.disabled = !IS_MANAGER;
    btn.title = IS_MANAGER ? '' : 'Only a manager can open or close the test';
  }
}
if ($('docs-open-btn')) $('docs-open-btn').addEventListener('click', async () => {
  const next = !testOpenNow();
  const what = IS_DOCS ? 'Part 1' : 'the test';
  const sched = TEST_WINDOW ? ' This removes the schedule.' : '';
  if (!confirm((next ? `Open the test? Candidates who have signed in can then start ${what}.` : `Close the test? Candidates already in the test carry on; nobody new can start ${what}.`) + sched)) return;
  const btn = $('docs-open-btn'); btn.disabled = true;
  try {
    const r = await api('/api/admin/start-open', { method: 'POST', body: JSON.stringify({ open: next }) });
    START_OPEN = !!r.startOpen; TEST_WINDOW = null;
  } catch (e) { alert('Could not change the test status: ' + e.message); }
  finally { renderDocsOpen(); }
});
if ($('sched-save')) $('sched-save').addEventListener('click', async () => {
  const st = $('sched-status');
  const opensAt = fromLocalInput($('sched-open').value), closesAt = fromLocalInput($('sched-close').value);
  if (!opensAt || !closesAt) { st.textContent = 'Pick both times.'; return; }
  try {
    const r = await api('/api/admin/test-window', { method: 'PUT', body: JSON.stringify({ opensAt, closesAt }) });
    TEST_WINDOW = r.window; st.textContent = 'Saved. ' + scheduleText(TEST_WINDOW) + '.';
  } catch (e) { st.textContent = e.message; }
  renderDocsOpen();
});
if ($('sched-clear')) $('sched-clear').addEventListener('click', async () => {
  if (!confirm('Remove the schedule? The test then stays open or closed as set by the Open / Close button.')) return;
  try {
    const r = await api('/api/admin/test-window', { method: 'DELETE' });
    TEST_WINDOW = null; START_OPEN = !!r.open; $('sched-status').textContent = 'Schedule removed.';
    $('sched-open').value = ''; $('sched-close').value = '';
  } catch (e) { $('sched-status').textContent = e.message; }
  renderDocsOpen();
});

function renderDocsLength(preserveEdits) {
  if (!DOCS) return;
  const fields = [['docs-p1-q', DOCS.part1.questions], ['docs-p1-min', DOCS.part1.minutes], ['docs-p2-q', DOCS.part2.questions], ['docs-p2-min', DOCS.part2.minutes]];
  const busy = preserveEdits && fields.some(([id, v]) => { const el = $(id); return el && (el === document.activeElement || Number(el.value) !== v) && el.value !== ''; });
  if (!busy) fields.forEach(([id, v]) => { const el = $(id); if (el) el.value = v; });
  for (const p of ['part1', 'part2']) {
    const cell = $(p === 'part1' ? 'docs-p1-pool' : 'docs-p2-pool'); if (!cell) continue;
    const have = (DOCS.pool && DOCS.pool[p]) || 0, need = DOCS[p].questions;
    const req = (DOCS.pool && DOCS.pool.required && DOCS.pool.required[p]) || 0;
    const reqText = req ? ` · ${req} for every candidate, ${need - req > 0 ? `${need - req} drawn at random` : 'none drawn'}` : '';
    cell.innerHTML = req > need
      ? `<span class="pool-low">${have} active · ${req} must go to every candidate, so this part needs at least ${req} questions</span>`
      : have >= need
        ? `<span class="pool-ok">${have} active${reqText}</span>`
        : `<span class="pool-low">${have} active · needs at least ${need}</span>`;
  }
  const tot = $('docs-length-total');
  if (tot) tot.textContent = `Total time per candidate: ${DOCS.part1.minutes + DOCS.part2.minutes} min`;
  ['docs-p1-q', 'docs-p1-min', 'docs-p2-q', 'docs-p2-min'].forEach((id) => { const el = $(id); if (el) el.disabled = !IS_MANAGER; });
  const btn = $('docs-length-save-btn'); if (btn) btn.disabled = !IS_MANAGER;
}
if ($('docs-length-save-btn')) $('docs-length-save-btn').addEventListener('click', async () => {
  const v = (id) => Math.round(Number($(id).value));
  const body = { part1: { questions: v('docs-p1-q'), minutes: v('docs-p1-min') }, part2: { questions: v('docs-p2-q'), minutes: v('docs-p2-min') } };
  try {
    const r = await api('/api/admin/assessment-length', { method: 'POST', body: JSON.stringify(body) });
    DOCS = r.docs; renderDocsLength(false); renderDocsOpen();
    const qs = (n) => `${n} question${n === 1 ? '' : 's'}`;
    setNotice('docs-length-status', `Saved. Part 1: ${qs(DOCS.part1.questions)} in ${DOCS.part1.minutes} min. Part 2: ${qs(DOCS.part2.questions)} in ${DOCS.part2.minutes} min. Candidates who start from now get this.`, 'ok');
  } catch (e) { setNotice('docs-length-status', e.message, 'warn'); }
});

/* ---- Access (manager): people in this team, add people, invites, sign-in options ---- */
let PEOPLE = [];
let PENDING_INVITES = 0;
async function loadMembers() {
  const tb = document.querySelector('#member-table tbody');
  if ($('access-team-name')) $('access-team-name').textContent = TEAM_LABEL[CURRENT_TEAM] || 'this team';
  loadInvites();
  loadSigninSettings();
  if (IS_MANAGER) loadIntegrations().catch(() => {});
  if (IS_MANAGER) loadSiteCheck().catch(() => {});
  if (IS_MANAGER) loadSso().catch(() => {});
  try {
    const { members } = await api('/api/admin/members');
    PEOPLE = members || [];
    renderMembers();
  } catch (e) { if (tb) tb.innerHTML = `<tr><td colspan="6" class="empty">Could not load people: ${escapeHtml(e.message)}</td></tr>`; }
}
// "2026-11-25 14:05" in this browser's time zone.
function shortWhen(iso) {
  const d = iso ? new Date(iso) : null;
  if (!d || isNaN(d)) return '—';
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/* ---- Sign-in options (manager) ---- */
// Single sign-on (Access; owners set it up; src/lib/sso.ts).
async function loadSso() {
  const box = $('sso-summary'); if (!box) return;
  const r = await api('/api/admin/sso').catch(() => null);
  if (!r) { box.innerHTML = ''; return; }
  box.innerHTML = `${r.on ? `<p style="margin:0"><span class="pill ok">On</span> <b>${escapeHtml(r.label)}</b> · ${escapeHtml(r.issuer)} · ${r.domains.map(escapeHtml).join(', ')}</p>` : '<p class="muted" style="margin:0">Off.</p>'}
    <p class="muted" style="margin:6px 0 0;font-size:12.5px">In your provider, register a web app with this redirect address: <code>${escapeHtml(r.redirectUri)}</code>${r.canEdit ? '' : '. Only an owner can change these settings.'}</p>`;
  $('sso-form').classList.toggle('hidden', !r.canEdit);
  $('sso-off').classList.toggle('hidden', !r.on);
  if (r.on) { $('sso-label').value = r.label; $('sso-issuer').value = r.issuer; $('sso-client').value = r.clientId; $('sso-domains').value = r.domains.join(', '); }
}
if ($('sso-save')) $('sso-save').addEventListener('click', async () => {
  const btn = $('sso-save'); btn.disabled = true;
  try {
    await api('/api/admin/sso', { method: 'PUT', body: JSON.stringify({ label: $('sso-label').value, issuer: $('sso-issuer').value, clientId: $('sso-client').value, clientSecret: $('sso-secret').value, domains: $('sso-domains').value }) });
    $('sso-secret').value = '';
    setNotice('sso-out', 'Saved. Try it in a private window before telling staff.', 'ok');
    await loadSso();
  } catch (e) { setNotice('sso-out', e.message, 'warn'); }
  finally { btn.disabled = false; }
});
if ($('sso-off')) $('sso-off').addEventListener('click', async () => {
  if (!confirm('Turn off single sign-on? Staff then sign in with a password, Google or an emailed code.')) return;
  try { await api('/api/admin/sso', { method: 'DELETE' }); setNotice('sso-out', 'Single sign-on is off.', 'ok'); await loadSso(); }
  catch (e) { setNotice('sso-out', e.message, 'warn'); }
});

// Site check (Access, managers; src/lib/site-check.ts).
async function loadSiteCheck() {
  const box = $('sc-summary'); if (!box) return;
  const r = await api('/api/admin/site-check').catch(() => null);
  if (!r) { box.innerHTML = ''; return; }
  const row = (k, v, ok) => `<tr><td>${escapeHtml(k)}</td><td>${ok === true ? '<span class="pill ok">✓</span> ' : ok === false ? '<span class="pill">–</span> ' : ''}${escapeHtml(v)}</td></tr>`;
  box.innerHTML = `<table class="mini"><tbody>
    ${row('Talo version', `v${r.version}`)}
    ${row('AI', r.ai.key ? `${r.ai.model}${r.ai.fallback ? ` (fallback ${r.ai.fallback})` : ''}` : 'no OpenAI key', r.ai.key)}
    ${row('Email', r.email || 'not set up (links are copied by hand)', !!r.email)}
    ${row('Google sign-in', r.google ? 'on' : 'off', r.google)}
    ${row('Code-running server', r.codeRunner ? 'set up' : 'not set up (Java, C++ and others are AI-marked)', r.codeRunner)}
    ${row('Files', r.files)}
    ${row('Interview tool', r.interviewTool ? 'connected' : 'not connected', r.interviewTool)}
    ${r.company ? '' : row('Company workspaces', r.workspaces)}
  </tbody></table>`;
}
async function siteTest(btn, path, label) {
  btn.disabled = true; setNotice('sc-out', `${label}…`, '');
  try {
    const r = await api(path, { method: 'POST', body: '{}' });
    if (!r.ok) setNotice('sc-out', `${label}: failed. ${r.error || ''}`, 'warn');
    else if (r.model) setNotice('sc-out', `AI works: ${r.model} answered in ${(r.ms / 1000).toFixed(1)} s.${r.fallbackUsed ? ` Note: ${r.configured} was refused, so the fallback answered. Check the model name and the key's access before the fallback is retired.` : ''}`, r.fallbackUsed ? 'warn' : 'ok');
    else setNotice('sc-out', `The code server works: it ran a test program in ${(r.ms / 1000).toFixed(1)} s.`, 'ok');
  } catch (e) { setNotice('sc-out', e.message, 'warn'); }
  finally { btn.disabled = false; }
}
if ($('sc-ai')) $('sc-ai').addEventListener('click', () => siteTest($('sc-ai'), '/api/admin/site-check/ai', 'Testing the AI'));
if ($('sc-runner')) $('sc-runner').addEventListener('click', () => siteTest($('sc-runner'), '/api/admin/site-check/runner', 'Testing the code server'));

// API keys and webhooks (Access, managers; src/lib/webhooks.ts).
const EVENT_LABEL = { 'candidate.graded': 'Graded', 'candidate.decided': 'Shortlisted or rejected', 'candidate.stage_changed': 'Stage changed', 'interview.booked': 'Interview booked, changed or cancelled' };
async function loadIntegrations() {
  const box = $('int-keys'); if (!box) return;
  const r = await api('/api/admin/integrations');
  box.innerHTML = r.keys.length ? `<table class="mini"><thead><tr><th>Name</th><th>Key</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>${r.keys.map((k) => `<tr><td>${escapeHtml(k.name)}</td><td><code>talo_${escapeHtml(r.team)}_…${escapeHtml(k.last4)}</code></td><td>${escapeHtml(shortWhen(k.created_at))} <span class="muted">${escapeHtml(k.created_by || '')}</span></td><td>${k.last_used_at ? escapeHtml(shortWhen(k.last_used_at)) : '<span class="muted">never</span>'}</td><td><button class="secondary sm" type="button" data-keyrevoke="${escapeHtml(k.id)}">Revoke</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted" style="margin:0 0 8px">No keys.</p>';
  if (!$('int-hook-events').children.length) $('int-hook-events').innerHTML = r.events.map((e) => `<label><input type="checkbox" value="${escapeHtml(e)}" checked /> ${escapeHtml(EVENT_LABEL[e] || e)}</label>`).join('');
  const st = (s) => (s == null ? '<span class="muted">not sent yet</span>' : s >= 200 && s < 300 ? `<span class="pill ok">${s}</span>` : `<span class="pill danger">${s || 'no answer'}</span>`);
  $('int-hooks').innerHTML = r.webhooks.length ? `<table class="mini"><thead><tr><th>Address</th><th>Events</th><th>Last delivery</th><th></th></tr></thead><tbody>${r.webhooks.map((h) => `<tr><td style="word-break:break-all">${escapeHtml(h.url)}</td><td>${h.events.map((e) => escapeHtml(EVENT_LABEL[e] || e)).join(', ')}</td><td>${st(h.last_status)}${h.last_at ? ` <span class="muted">${escapeHtml(shortWhen(h.last_at))}</span>` : ''}</td><td style="white-space:nowrap"><button class="secondary sm" type="button" data-hooktest="${escapeHtml(h.id)}">Send a test</button> <button class="secondary sm" type="button" data-hookdel="${escapeHtml(h.id)}">Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="muted" style="margin:0 0 8px">No webhooks.</p>';
  $('int-deliveries').innerHTML = r.deliveries.length ? `<table class="mini"><thead><tr><th>When</th><th>Event</th><th>To</th><th>Result</th></tr></thead><tbody>${r.deliveries.map((d) => `<tr><td>${escapeHtml(shortWhen(d.created_at))}</td><td>${escapeHtml(d.event)}</td><td style="word-break:break-all" class="muted">${escapeHtml(d.url)}</td><td>${d.delivered_at ? '<span class="pill ok">delivered</span>' : d.attempts ? `${st(d.last_status)} <span class="muted">tried ${num(d.attempts)}×, will retry</span>` : '<span class="muted">waiting</span>'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted" style="margin:0">None yet.</p>';
}
function showOnce(title, value, note) {
  const el = $('int-secret');
  el.innerHTML = `<b>${escapeHtml(title)}</b> <code class="int-once">${escapeHtml(value)}</code> <button class="secondary sm" type="button" id="int-copy">Copy</button><br><span style="font-size:12.5px">${escapeHtml(note)}</span>`;
  el.classList.remove('hidden');
  $('int-status').classList.add('hidden');
  $('int-copy').addEventListener('click', () => navigator.clipboard.writeText(value).then(() => { $('int-copy').textContent = 'Copied'; }).catch(() => {}));
}
if ($('int-key-add')) $('int-key-add').addEventListener('click', async () => {
  try {
    const r = await api('/api/admin/integrations/keys', { method: 'POST', body: JSON.stringify({ name: $('int-key-name').value }) });
    $('int-key-name').value = '';
    showOnce('New API key:', r.key, "Copy it now: it won't be shown again. Send it as Authorization: Bearer <key>.");
    loadIntegrations();
  } catch (e) { setNotice('int-status', e.message, 'warn'); }
});
if ($('int-hook-add')) $('int-hook-add').addEventListener('click', async () => {
  const events = [...document.querySelectorAll('#int-hook-events input:checked')].map((x) => x.value);
  try {
    const r = await api('/api/admin/integrations/webhooks', { method: 'POST', body: JSON.stringify({ url: $('int-hook-url').value, events }) });
    $('int-hook-url').value = '';
    showOnce('Signing secret:', r.secret, "Copy it now: it won't be shown again. Use it to check X-Talo-Signature on each delivery (docs/API.md).");
    loadIntegrations();
  } catch (e) { setNotice('int-status', e.message, 'warn'); }
});
document.addEventListener('click', async (ev) => {
  const rk = ev.target.closest('[data-keyrevoke]'), hd = ev.target.closest('[data-hookdel]'), ht = ev.target.closest('[data-hooktest]');
  if (!rk && !hd && !ht) return;
  try {
    if (rk) { if (!confirm('Revoke this key? Anything using it stops working at once.')) return; await api(`/api/admin/integrations/keys/${encodeURIComponent(rk.dataset.keyrevoke)}`, { method: 'DELETE' }); }
    if (hd) { if (!confirm('Remove this webhook? Events waiting for it are dropped.')) return; await api(`/api/admin/integrations/webhooks/${encodeURIComponent(hd.dataset.hookdel)}`, { method: 'DELETE' }); }
    if (ht) { ht.disabled = true; const r = await api(`/api/admin/integrations/webhooks/${encodeURIComponent(ht.dataset.hooktest)}/test`, { method: 'POST', body: '{}' }); setNotice('int-status', r.ok ? `Test delivered (${r.status}).` : `The test wasn't accepted (${r.status || 'no answer'}). Check the address and that it answers within 8 seconds.`, r.ok ? 'ok' : 'warn'); }
    loadIntegrations();
  } catch (e) { setNotice('int-status', e.message, 'warn'); }
  finally { if (ht) ht.disabled = false; }
});
async function loadSigninSettings() {
  const box = $('ss-email-code');
  if (!box) return;
  try {
    const r = await api('/api/admin/signin-settings');
    box.checked = !!r.settings.emailCode;
    if ($('ss-2step-rule')) { $('ss-2step-rule').value = r.twoStepRule || (r.twoStepManagers ? 'managers' : 'off'); $('ss-2step-rule').dataset.was = $('ss-2step-rule').value; }
    if ($('ss-domains') && document.activeElement !== $('ss-domains')) $('ss-domains').value = (r.settings.domains || []).join(', ');
    box.disabled = !r.email;
    $('ss-email-note').textContent = r.email
      ? 'Staff can sign in with a one-time code sent to their email: for people without Google, or without a password.'
      : 'Needs email set up: Gmail or Resend (docs/GO-LIVE.md, step 3). Until then this option is not offered.';
  } catch (e) { setNotice('ss-status', e.message, 'warn'); }
}
if ($('ss-email-code')) $('ss-email-code').addEventListener('change', async (ev) => {
  const on = ev.target.checked;
  try {
    await api('/api/admin/signin-settings', { method: 'POST', body: JSON.stringify({ emailCode: on }) });
    setNotice('ss-status', on ? 'Email codes are on.' : 'Email codes are off: staff sign in with Google or a password.', 'ok');
    loadInvites();
  } catch (e) { ev.target.checked = !on; setNotice('ss-status', e.message, 'warn'); }
});

if ($('ss-2step-rule')) $('ss-2step-rule').addEventListener('change', async (ev) => {
  const sel = ev.target, rule = sel.value, was = sel.dataset.was || 'off';
  const who = rule === 'all' ? 'everyone on the staff' : 'managers';
  if (rule !== 'off' && !confirm(`Require two-step sign-in for ${who}? Anyone without it is asked to set it up at their next password or email-code sign-in. Set yours up first (left menu → Two-step sign-in).`)) { sel.value = was; return; }
  try {
    await api('/api/admin/two-step-settings', { method: 'PUT', body: JSON.stringify({ rule }) });
    sel.dataset.was = rule;
    setNotice('ss-status', rule === 'off' ? 'Two-step sign-in is optional for everyone.' : `Two-step sign-in is now required for ${who}.`, 'ok');
  } catch (e) { sel.value = was; setNotice('ss-status', e.message, 'warn'); }
});

if ($('ss-domains-save')) $('ss-domains-save').addEventListener('click', async () => {
  const domains = $('ss-domains').value.split(/[\s,;]+/).map((d) => d.trim()).filter(Boolean);
  try {
    const r = await api('/api/admin/signin-settings', { method: 'POST', body: JSON.stringify({ domains }) });
    const list = r.settings.domains || [];
    $('ss-domains').value = list.join(', ');
    setNotice('ss-status', list.length ? `Saved. People at ${list.join(', ')} can join as panel members.` : 'Saved. Everyone new needs an invite.', 'ok');
  } catch (e) { setNotice('ss-status', e.message, 'warn'); }
});

/* ---- Invite links (manager): a one-use link, accepted with a password, Google or an emailed code ---- */
async function loadInvites() {
  const tb = document.querySelector('#invite-table tbody');
  if (!tb) return;
  try {
    // An invite works without Google or email: the person sets their own password.
    const { invites } = await api('/api/admin/invites');
    PENDING_INVITES = (invites || []).filter((i) => i.status === 'pending').length;
    renderAccessStats();
    renderInvites(invites || []);
  } catch (e) { tb.innerHTML = `<tr><td colspan="6" class="empty">Could not load invites: ${escapeHtml(e.message)}</td></tr>`; }
}
const INVITE_PILL = { pending: 'info', used: 'ok', revoked: 'muted', expired: 'muted' };
function renderInvites(invites) {
  const tb = document.querySelector('#invite-table tbody');
  if (!invites.length) { tb.innerHTML = '<tr><td colspan="6" class="empty">No invites in the last 30 days.</td></tr>'; return; }
  const roleWord = (r) => (r === 'manager' ? 'Manager' : 'Panel member');
  tb.innerHTML = invites.map((i) => `<tr>
      <td style="font-size:12.5px">${escapeHtml(i.email)}</td>
      <td><span class="pill ${i.role === 'manager' ? 'ok' : 'info'}">${roleWord(i.role)}</span></td>
      <td><span class="pill ${INVITE_PILL[i.status] || 'muted'}">${escapeHtml(i.status)}</span>${i.emailed ? ' <span class="muted" style="font-size:11.5px">emailed</span>' : ''}</td>
      <td style="font-size:12.5px;color:var(--faint)">${escapeHtml(i.invitedBy || '—')}</td>
      <td class="tnum" style="font-size:12px;color:var(--faint)">${escapeHtml(i.status === 'used' ? 'joined ' + shortWhen(i.usedAt) : shortWhen(i.expiresAt))}</td>
      <td><div class="rowmenu">
        ${i.status === 'used' ? '' : `<button class="secondary sm" data-iresend="${escapeHtml(i.id)}">New link</button>`}
        ${i.status === 'pending' ? `<button class="danger sm" data-irevoke="${escapeHtml(i.id)}" data-email="${escapeHtml(i.email)}">Withdraw</button>` : ''}
      </div></td>
    </tr>`).join('');
  tb.querySelectorAll('[data-iresend]').forEach((b) => b.addEventListener('click', async () => {
    try {
      const r = await api(`/api/admin/invites/${b.dataset.iresend}/resend`, { method: 'POST', body: '{}' });
      showInviteLink(r, 'New link made: the old one no longer works.');
      await loadInvites();
    } catch (e) { setNotice('inv-status', e.message, 'warn'); }
  }));
  tb.querySelectorAll('[data-irevoke]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Withdraw the invite for ${b.dataset.email}? The link stops working.`)) return;
    try { await api(`/api/admin/invites/${b.dataset.irevoke}/revoke`, { method: 'POST', body: '{}' }); setNotice('inv-status', 'Invite withdrawn.', 'ok'); $('inv-link-row').classList.add('hidden'); await loadInvites(); }
    catch (e) { setNotice('inv-status', e.message, 'warn'); }
  }));
}
function showInviteLink(r, lead) {
  $('inv-link').value = r.link;
  $('inv-link-row').classList.remove('hidden');
  const who = r.invite ? r.invite.email : '';
  setNotice('inv-status', `${lead} ${r.emailed ? `It was emailed to ${who}. You can also copy it.` : `Copy it and send it to ${who} yourself. It works once, for 7 days.`}`, 'ok');
}
if ($('inv-btn')) $('inv-btn').addEventListener('click', async () => {
  const email = $('inv-email').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setNotice('inv-status', 'Enter a valid email address.', 'warn'); return; }
  const btn = $('inv-btn'); btn.disabled = true;
  try {
    const r = await api('/api/admin/invites', { method: 'POST', body: JSON.stringify({ email, role: $('inv-role').value }) });
    showInviteLink(r, 'Invite link ready.');
    $('inv-email').value = '';
    await loadInvites();
  } catch (e) { setNotice('inv-status', e.message, 'warn'); $('inv-link-row').classList.add('hidden'); }
  finally { btn.disabled = false; }
});
if ($('inv-copy')) $('inv-copy').addEventListener('click', async () => {
  const el = $('inv-link');
  try { await navigator.clipboard.writeText(el.value); } catch (e) { el.select(); try { document.execCommand('copy'); } catch (e2) {} }
  $('inv-copy').textContent = 'Copied';
  setTimeout(() => { if ($('inv-copy')) $('inv-copy').textContent = 'Copy link'; }, 1500);
});
const TEAM_LABEL = { support: 'Support hiring', writers: 'Writers hiring' };
const TEAM_SHORT = { support: 'Support', writers: 'Writers' };
let CURRENT_TEAM = 'support';
let MY_USER_ID = null;

// "support:manager,writers:member" (from the server) → [{team, role}], this team first.
function teamsOf(m) {
  const list = m.teams
    ? String(m.teams).split(',').map((t) => { const [team, role] = t.split(':'); return { team, role: role || 'member' }; }).filter((t) => t.team)
    : [{ team: CURRENT_TEAM, role: m.role }];
  return list.sort((a, b) => (a.team === CURRENT_TEAM ? -1 : b.team === CURRENT_TEAM ? 1 : a.team.localeCompare(b.team)));
}
function initials(name, email) {
  const words = String(name || email || '?').replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  return ((words[0] || '?')[0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}
function renderAccessStats() {
  const box = $('access-stats');
  if (!box) return;
  const managers = PEOPLE.filter((m) => m.role === 'manager').length;
  const active = PEOPLE.filter((m) => m.active).length;
  const tile = (n, l, icon, col) => `<div class="stat"><div class="top"><div class="ic" style="background:${col}22;color:${col}">${svg(icon, 18)}</div></div><div class="n">${n}</div><div class="l">${l}</div></div>`;
  box.innerHTML =
    tile(PEOPLE.length, `People in ${TEAM_SHORT[CURRENT_TEAM] || 'this team'}`, 'users', '#6d5ef0') +
    tile(managers, 'Managers', 'star', '#0f8a43') +
    tile(`${active}<small style="font-size:14px;color:var(--faint)"> / ${PEOPLE.length}</small>`, 'Active accounts', 'check', '#2f5fd0') +
    tile(PENDING_INVITES, 'Pending invites', 'send', '#b26a09');
}
function renderMembers() {
  const tb = document.querySelector('#member-table tbody');
  if (!tb) return;
  renderAccessStats();
  const q = ($('people-search') ? $('people-search').value : '').trim().toLowerCase();
  const rows = PEOPLE.filter((m) => !q || String(m.username || '').toLowerCase().includes(q) || String(m.email || '').toLowerCase().includes(q));
  if (!PEOPLE.length) { tb.innerHTML = '<tr><td colspan="6" class="empty">Nobody in this team yet. Use Add people below.</td></tr>'; return; }
  if (!rows.length) { tb.innerHTML = `<tr><td colspan="6" class="empty">Nobody matches "${escapeHtml(q)}".</td></tr>`; return; }
  tb.innerHTML = rows.map((m) => {
    const teams = teamsOf(m);
    const me = MY_USER_ID && m.id === MY_USER_ID;
    const inOthers = teams.length > 1;
    const chips = teams.map((t) => `<span class="team-chip${t.team === CURRENT_TEAM ? ' here' : ''}">${escapeHtml(TEAM_SHORT[t.team] || t.team)} · <b>${escapeHtml(roleName(t.role))}</b></span>`).join('');
    const removeLabel = inOthers ? `Remove from ${escapeHtml(TEAM_SHORT[CURRENT_TEAM] || 'this team')}` : 'Delete account';
    // An owner's account (password, status, deletion) is changed only by an owner.
    const isOwnerRow = !!Number(m.owner);
    const guarded = isOwnerRow && !MY_OWNER;
    return `<tr>
      <td><div class="person"><span class="avatar" aria-hidden="true">${escapeHtml(initials(m.username, m.email))}</span><span class="who"><span class="nm">${escapeHtml(m.username)}${me ? '<span class="you">You</span>' : ''}${isOwnerRow ? '<span class="you owner-tag">Owner</span>' : ''}</span><span class="em">${escapeHtml(m.email || '—')}</span></span></div></td>
      <td><div class="team-chips">${chips}</div></td>
      <td style="font-size:12.5px">${m.google ? 'Google' : 'Password'}${m.two_step ? ' <span class="pill ok" title="Two-step sign-in is on">2-step</span>' : ''}</td>
      <td>${m.active ? '<span class="pill ok">Active</span>' : '<span class="pill muted">Disabled</span>'}</td>
      <td class="tnum" style="font-size:12px;color:var(--faint)">${escapeHtml(m.last_signin_at ? shortWhen(m.last_signin_at) : 'Not yet')}</td>
      <td>
        <div class="rowmenu">
          <div class="kebab-wrap">
            <button class="kebab" data-kebab aria-label="Actions for ${escapeHtml(m.username)}">${svg('dots', 16)}</button>
            <div class="menu" hidden>
              ${['manager', 'interviewer', 'member'].filter((r) => r !== m.role).map((r) => `<button data-mrole="${escapeHtml(m.id)}" data-to="${r}">${svg('star', 15)} Make ${roleName(r).toLowerCase()}</button>`).join('')}
              ${guarded ? '' : `<button data-mreset="${escapeHtml(m.id)}" data-user="${escapeHtml(m.username)}" data-google="${m.google ? 1 : 0}">${svg('send', 15)} Send a reset link</button>
              <button data-mpass="${escapeHtml(m.id)}" data-google="${m.google ? 1 : 0}">${svg('rotate', 15)} ${m.google ? 'Use a password instead' : 'Set a new password'}</button>`}
              ${m.two_step && !guarded && !me ? `<button data-m2step="${escapeHtml(m.id)}" data-user="${escapeHtml(m.username)}">${svg('rotate', 15)} Turn off two-step (lost phone)</button>` : ''}
              ${MY_OWNER && !me ? `<button data-mowner="${escapeHtml(m.id)}" data-on="${isOwnerRow ? 0 : 1}">${svg('star', 15)} ${isOwnerRow ? 'Remove owner rights' : 'Make owner (every team)'}</button>` : ''}
              ${me || guarded ? '' : `<button data-mtoggle="${escapeHtml(m.id)}" data-active="${m.active ? 1 : 0}">${svg(m.active ? 'ban' : 'check', 15)} ${m.active ? 'Disable account' : 'Enable account'}</button>`}
              ${me || (guarded && !inOthers) ? '' : `<div class="sep"></div>
              <button class="danger" data-mdel="${escapeHtml(m.id)}" data-user="${escapeHtml(m.username)}" data-others="${inOthers ? 1 : 0}">${svg(inOthers ? 'x' : 'trash', 15)} ${removeLabel}</button>`}
            </div>
          </div>
        </div>
      </td>
    </tr>`;
  }).join('');
  wireKebabs(tb);
  tb.querySelectorAll('[data-mrole]').forEach((b) => b.addEventListener('click', () => memberUpdate(b.dataset.mrole, { role: b.dataset.to })));
  tb.querySelectorAll('[data-mowner]').forEach((b) => b.addEventListener('click', () => {
    const on = b.dataset.on === '1';
    if (on && !confirm('Make this person an owner? Owners see and run every team, and can make other owners.')) return;
    memberUpdate(b.dataset.mowner, { owner: on });
  }));
  tb.querySelectorAll('[data-mtoggle]').forEach((b) => b.addEventListener('click', () => {
    const on = b.dataset.active !== '1';
    if (!on && !confirm('Disable this account? They are signed out now and cannot sign in to any team until enabled again.')) return;
    memberUpdate(b.dataset.mtoggle, { active: on });
  }));
  tb.querySelectorAll('[data-mreset]').forEach((b) => b.addEventListener('click', () => makeResetLink(b.dataset.mreset, b.dataset.user, b.dataset.google === '1')));
  tb.querySelectorAll('[data-m2step]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(`Turn off two-step sign-in for ${b.dataset.user}? Do this only if you're sure it's them (for example, they lost their phone). If it's required for managers, they set it up again at their next sign-in.`)) return;
    try { await api(`/api/admin/users/${encodeURIComponent(b.dataset.m2step)}/2step/reset`, { method: 'POST', body: '{}' }); loadMembers(); }
    catch (e) { alert(e.message); }
  }));
  tb.querySelectorAll('[data-mpass]').forEach((b) => b.addEventListener('click', () => {
    const lead = b.dataset.google === '1' ? 'This account signs in with Google. Setting a password switches it to password sign-in instead.\n\n' : '';
    const pw = prompt(lead + 'New password for this person (at least 10 characters):');
    if (!pw) return;
    memberUpdate(b.dataset.mpass, { password: pw });
  }));
  tb.querySelectorAll('[data-mdel]').forEach((b) => b.addEventListener('click', async () => {
    const team = TEAM_LABEL[CURRENT_TEAM] || 'this team';
    const msg = b.dataset.others === '1'
      ? `Remove "${b.dataset.user}" from ${team}? Their account and their other teams stay.`
      : `Delete "${b.dataset.user}"'s account? They will no longer be able to sign in.`;
    if (!confirm(msg)) return;
    try { await api(`/api/admin/members/${b.dataset.mdel}`, { method: 'DELETE' }); setNotice('m-status', b.dataset.others === '1' ? `Removed from ${team}.` : 'Account deleted.', 'ok'); await loadMembers(); }
    catch (e) { setNotice('m-status', e.message, 'warn'); }
  }));
}
if ($('people-search')) $('people-search').addEventListener('input', () => renderMembers());
// A one-use link (1 hour) for the person to choose their own new password.
async function makeResetLink(id, name, google) {
  const lead = google ? `${name} signs in with Google. The link switches them to a password.\n\n` : '';
  if (!confirm(`${lead}Make a password reset link for ${name}? It works once, for 1 hour, and any older link stops working.`)) return;
  $('reset-out').classList.add('hidden');
  try {
    const r = await api(`/api/admin/members/${id}/reset-link`, { method: 'POST', body: '{}' });
    $('m-status').classList.add('hidden');
    $('reset-out-text').textContent = r.emailed
      ? `Reset link for ${name} emailed. It works once, for ${r.minutes || 60} minutes. You can also copy it:`
      : `Reset link for ${name}. Send it to them (for example on Slack). It works once, for ${r.minutes || 60} minutes:`;
    $('reset-out-link').value = r.link;
    $('reset-out').classList.remove('hidden');
    $('reset-out').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) { setNotice('m-status', e.message, 'warn'); }
}
if ($('reset-out-copy')) $('reset-out-copy').addEventListener('click', async () => {
  const inp = $('reset-out-link');
  try { await navigator.clipboard.writeText(inp.value); $('reset-out-copy').textContent = 'Copied'; }
  catch (e) { inp.focus(); inp.select(); $('reset-out-copy').textContent = 'Press Ctrl+C'; }
  setTimeout(() => { $('reset-out-copy').textContent = 'Copy'; }, 2000);
});
async function memberUpdate(id, body) {
  try { await api(`/api/admin/members/${id}`, { method: 'POST', body: JSON.stringify(body) }); setNotice('m-status', 'Saved.', 'ok'); await loadMembers(); }
  catch (e) { setNotice('m-status', e.message, 'warn'); }
}

// Add people: two ways, one card.
function showAddTab(which) {
  const inv = which !== 'password';
  if (!$('add-tab-invite')) return;
  $('add-tab-invite').classList.toggle('on', inv); $('add-tab-invite').setAttribute('aria-selected', String(inv));
  $('add-tab-password').classList.toggle('on', !inv); $('add-tab-password').setAttribute('aria-selected', String(!inv));
  $('add-pane-invite').hidden = !inv; $('add-pane-password').hidden = inv;
}
if ($('add-tab-invite')) $('add-tab-invite').addEventListener('click', () => showAddTab('invite'));
if ($('add-tab-password')) $('add-tab-password').addEventListener('click', () => showAddTab('password'));
if ($('add-people-btn')) $('add-people-btn').addEventListener('click', () => {
  $('add-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  setTimeout(() => (($('add-pane-invite').hidden ? $('m-name') : $('inv-email')) || {}).focus?.(), 350);
});
if ($('m-add-btn')) $('m-add-btn').addEventListener('click', async () => {
  const name = $('m-name').value.trim();
  const email = $('m-email').value.trim();
  const password = $('m-password').value;
  const role = $('m-role').value;
  if (!name) { setNotice('m-add-status', 'Enter a name.', 'warn'); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setNotice('m-add-status', 'Enter a valid email address.', 'warn'); return; }
  // Someone who already has a Talo account (in the other team) is added without a new password.
  if (password && password.length < 10) { setNotice('m-add-status', 'Password must be at least 10 characters.', 'warn'); return; }
  try {
    const r = await api('/api/admin/members', { method: 'POST', body: JSON.stringify({ name, email, password, role }) });
    setNotice('m-status', r.added ? `${email} already had a Talo account: added to this team as ${roleName(role)}. They sign in as before.` : `Added ${name} (${email}) as ${roleName(role)}. They sign in with this email and password.`, 'ok');
    $('m-name').value = ''; $('m-email').value = ''; $('m-password').value = '';
    if ($('m-add-status')) $('m-add-status').classList.add('hidden');
    await loadMembers();
    $('people-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) { setNotice('m-add-status', e.message, 'warn'); }
});

function populateCollegeControls() {
  // Upload college dropdown — keep the current selection across a refresh.
  const up = $('upload-college');
  if (up) {
    const prevSel = up.value;
    up.innerHTML = `<option value="">— Select college —</option>` + COLLEGES.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if (prevSel && COLLEGES.includes(prevSel)) up.value = prevSel;
  }
  // College filter chips
  const fc = $('filter-college');
  if (fc) {
    fc.innerHTML = [`<button class="fchip ${filterCollege === 'all' ? 'on' : ''}" data-college="all" data-label="All">All</button>`]
      .concat(COLLEGES.map((c) => `<button class="fchip ${filterCollege === c ? 'on' : ''}" data-college="${escapeHtml(c)}" data-label="${escapeHtml(c)}">${escapeHtml(c)}</button>`))
      .concat([`<button class="fchip ${filterCollege === '__none' ? 'on' : ''}" data-college="__none" data-label="Unassigned">Unassigned</button>`])
      .join('');
    fc.querySelectorAll('[data-college]').forEach((b) => b.addEventListener('click', () => { filterCollege = b.dataset.college; renderCandidateTable(); }));
  }
}

/* ---- Team switcher: one Talo, two teams (Support, Writers) ---- */
function renderTeamSwitch(cfg) {
  const box = $('team-switch'), sel = $('team-select');
  if (!box || !sel) return;
  const teams = Array.isArray(cfg.teams) ? cfg.teams : [];
  box.classList.toggle('hidden', teams.length < 2);
  if (teams.length < 2) return;
  sel.innerHTML = teams.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}${t.role === 'manager' ? '' : ' (panel)'}</option>`).join('');
  sel.value = cfg.teamId;
  if (!sel._wired) {
    sel._wired = true;
    sel.addEventListener('change', async () => {
      sel.disabled = true;
      try {
        await api('/api/admin/team', { method: 'POST', body: JSON.stringify({ team: sel.value }) });
        // Reload so no candidate, question or setting of the other team stays on the page.
        location.replace('/admin/');
      } catch (e) { alert(e.message); sel.disabled = false; sel.value = cfg.teamId; }
    });
  }
}

/* ---- Login ---- */
// Messages for ?signin_error=<code> (the same text as SIGNIN_ERRORS in src/routes/admin-auth.ts).
const SIGNIN_ERRORS = {
  google_failed: 'Google sign-in did not complete. Please try again.',
  google_cancelled: 'Google sign-in was cancelled.',
  email_unverified: 'Google has not verified this email address.',
  expired_attempt: 'That sign-in took too long or was started in another tab. Please try again.',
  no_access: 'This account has no access to Talo admin. Ask a manager to send you an invite.',
  disabled: 'This account is disabled. Ask a manager to enable it.',
  invite_invalid: 'This invite link has expired, been used or been withdrawn. Ask a manager for a new one.',
  invite_email_mismatch: 'This invite is for a different email address. Sign in with the account for the invited email.',
  account_mismatch: 'This email is already linked to a different Google account.',
  google_in_use: 'This Google account is already linked to another Talo account.',
  shared_account: 'The shared panel login cannot sign in this way. Ask a manager for your own invite.',
  not_authoritative: 'Google cannot confirm this address belongs to you (it is not a Gmail or Google Workspace address). Ask a manager to send you an invite.',
  not_configured: 'Google sign-in is not set up on this site.',
  code_off: 'Sign-in with an emailed code is not available on this site.',
  code_wrong: 'That code is wrong or has expired. Use the code in the latest email, or send a new one.',
  reset_invalid: 'This reset link has expired, been used or been replaced. Ask a manager for a new one.',
  use_google: 'This account signs in with Google. Use "Continue with Google" to accept the invite.',
  sso_failed: 'Single sign-on did not complete. Please try again.',
  sso_cancelled: 'Single sign-on was cancelled.',
  sso_no_email: 'Your sign-in provider did not send an email address. Ask your IT team to include the email claim.',
  sso_domain: 'Your email is not in a domain this site\u2019s single sign-on is set up for.',
  sso_off: 'Single sign-on is not set up on this site.',
};
let INVITE_TOKEN = '';
let RESET_TOKEN = '';
let JOIN_EXISTING = false;
// A reset link is /admin/#reset=<token> (kept in the fragment, like an invite).
function readResetFromUrl() {
  const m = /(?:^#|&)reset=([A-Za-z0-9_-]{20,100})/.exec(location.hash || '');
  return m ? m[1] : '';
}
function clearLinkFromUrl() { try { history.replaceState(null, '', location.pathname); } catch (e) {} }
let SIGNIN_OPTS = { google: false, emailCode: false };
// The invite link is /admin/#invite=<token>: the token stays in the fragment, so it
// is never sent to the server in a URL or a Referer.
function readInviteFromUrl() {
  const m = /(?:^#|&)invite=([A-Za-z0-9_-]{20,100})/.exec(location.hash || '');
  return m ? m[1] : '';
}
function readSigninError() {
  const p = new URLSearchParams(location.search);
  const code = p.get('signin_error');
  if (!code) return '';
  p.delete('signin_error');
  const q = p.toString();
  try { history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash); } catch (e) {}
  return SIGNIN_ERRORS[code] || SIGNIN_ERRORS.google_failed;
}
async function setupSignin() {
  const err = readSigninError();
  if (err) $('login-error').textContent = err;
  INVITE_TOKEN = readInviteFromUrl();
  let opts = { google: false, emailCode: false };
  try { opts = await api('/api/admin/auth/options'); } catch (e) {}
  SIGNIN_OPTS = opts;
  $('google-block').classList.toggle('hidden', !opts.google);
  // Single sign-on (lib/sso.ts): for signing in, not for accepting an invite.
  if ($('sso-block')) {
    $('sso-block').classList.toggle('hidden', !opts.sso || !!readInviteFromUrl());
    if (opts.sso) $('sso-btn').textContent = `Continue with ${opts.sso}`;
  }
  $('mode-toggle').classList.toggle('hidden', !opts.emailCode);
  RESET_TOKEN = INVITE_TOKEN ? '' : readResetFromUrl();
  if (RESET_TOKEN) return setupReset();
  if (!INVITE_TOKEN) return;
  const banner = $('invite-banner');
  try {
    const inv = await api('/api/admin/auth/invite/lookup', { method: 'POST', body: JSON.stringify({ token: INVITE_TOKEN }) });
    const roleText = inv.role === 'manager' ? 'a manager' : 'a panel member';
    const by = inv.invitedBy ? ` ${inv.invitedBy} invited you.` : '';
    document.body.classList.add('signin-invite', 'signin-join');
    $('join-email').value = inv.email;
    $('join-btn').textContent = `Join ${inv.siteName}`;
    $('or-sep').querySelector('span').textContent = 'or';
    JOIN_EXISTING = inv.account === 'password';
    if (inv.account === 'disabled') {
      banner.textContent = `You're invited to ${inv.siteName} as ${roleText}, but the Talo account for ${inv.email} is turned off. Ask a manager to turn it on.`;
      banner.className = 'notice warn';
      $('join-block').classList.add('hidden'); $('google-block').classList.add('hidden');
      document.body.classList.remove('signin-join');
      $('password-block').classList.add('hidden');
      return;
    }
    if (inv.account === 'google') {
      banner.textContent = `You're invited to ${inv.siteName} as ${roleText}.${by} Your Talo account signs in with Google: continue with the Google account for ${inv.email} to join.`;
      banner.className = 'notice ok';
      document.body.classList.remove('signin-join');
      $('password-block').classList.add('hidden');
      $('or-sep').classList.add('hidden');
      return;
    }
    banner.textContent = JOIN_EXISTING
      ? `You're invited to ${inv.siteName} as ${roleText}.${by} You already have a Talo account: enter its password to add this team to it.`
      : `You're invited to ${inv.siteName} as ${roleText}.${by} Set your name and a password to join${inv.google ? ', or continue with Google' : ''}.`;
    banner.className = 'notice ok';
    // An existing account confirms with its password: no name, no second password box.
    $('join-name-wrap').hidden = JOIN_EXISTING;
    $('join-again-wrap').hidden = JOIN_EXISTING;
    $('join-password-label').textContent = JOIN_EXISTING ? 'Your Talo password' : 'Choose a password';
    $('join-password').autocomplete = JOIN_EXISTING ? 'current-password' : 'new-password';
    if (inv.google) $('or-sep').querySelector('span').textContent = JOIN_EXISTING ? 'or' : 'or set a password';
    if (inv.emailCode) {
      $('join-code').classList.remove('hidden');
      $('login-email').value = inv.email;
      $('login-email').readOnly = true;
    }
    setTimeout(() => (JOIN_EXISTING ? $('join-password') : $('join-name')).focus(), 0);
  } catch (e) {
    banner.textContent = e.message;
    banner.className = 'notice warn';
    INVITE_TOKEN = '';
  }
}
async function acceptInvite() {
  const name = $('join-name').value.trim();
  const password = $('join-password').value;
  $('login-error').textContent = '';
  if (!JOIN_EXISTING) {
    if (!name) { $('login-error').textContent = 'Enter your name.'; return; }
    if (password.length < 10) { $('login-error').textContent = 'Use a password of at least 10 characters.'; return; }
    if (password !== $('join-password2').value) { $('login-error').textContent = "The two passwords don't match."; return; }
  } else if (!password) { $('login-error').textContent = 'Enter the password of your Talo account.'; return; }
  $('join-btn').disabled = true;
  try {
    const r = await api('/api/admin/auth/invite/accept', { method: 'POST', body: JSON.stringify(JOIN_EXISTING ? { token: INVITE_TOKEN, password } : { token: INVITE_TOKEN, name, password }) });
    clearLinkFromUrl(); INVITE_TOKEN = '';
    document.body.classList.remove('signin-invite', 'signin-join', 'signin-code');
    if (window.TaloTwoStep && window.TaloTwoStep.handle(r)) return;
    await enterDashboard();
  } catch (e) { $('login-error').textContent = e.message; }
  finally { $('join-btn').disabled = false; }
}
$('join-btn').addEventListener('click', acceptInvite);
['join-name', 'join-password', 'join-password2'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') acceptInvite(); }));
$('join-code').addEventListener('click', () => {
  const on = !document.body.classList.contains('signin-code');
  setCodeMode(on);
  $('join-code').textContent = on ? 'Set a password instead' : 'Email me a sign-in code instead';
});

async function setupReset() {
  const banner = $('invite-banner');
  try {
    const r = await api('/api/admin/auth/reset/lookup', { method: 'POST', body: JSON.stringify({ token: RESET_TOKEN }) });
    document.body.classList.add('signin-reset');
    banner.textContent = `Choose a new password for ${r.name}. The link works once.`;
    banner.className = 'notice ok';
    $('reset-email').value = r.email;
    setTimeout(() => $('reset-password').focus(), 0);
  } catch (e) {
    banner.textContent = e.message;
    banner.className = 'notice warn';
    RESET_TOKEN = '';
    clearLinkFromUrl();
  }
}
async function saveReset() {
  const password = $('reset-password').value;
  $('login-error').textContent = '';
  if (password.length < 10) { $('login-error').textContent = 'Use a password of at least 10 characters.'; return; }
  if (password !== $('reset-password2').value) { $('login-error').textContent = "The two passwords don't match."; return; }
  $('reset-btn').disabled = true;
  try {
    const r = await api('/api/admin/auth/reset', { method: 'POST', body: JSON.stringify({ token: RESET_TOKEN, password }) });
    clearLinkFromUrl(); RESET_TOKEN = '';
    document.body.classList.remove('signin-reset');
    if (window.TaloTwoStep && window.TaloTwoStep.handle(r)) return;
    if (r.signedIn) { await enterDashboard(); return; }
    const banner = $('invite-banner');
    banner.textContent = r.message || 'Your password is saved.';
    banner.className = 'notice ok';
  } catch (e) { $('login-error').textContent = e.message; }
  finally { $('reset-btn').disabled = false; }
}
$('reset-btn').addEventListener('click', saveReset);
['reset-password', 'reset-password2'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') saveReset(); }));
/* Email-code sign-in: ask for a code, then type it. */
function setCodeMode(on) {
  document.body.classList.toggle('signin-code', on);
  $('mode-toggle').textContent = on ? 'Use my password instead' : 'Email me a sign-in code instead';
  $('login-error').textContent = '';
  if (on) setTimeout(() => ($('login-email').value ? $('code-send') : $('login-email')).focus(), 0);
}
async function sendCode() {
  const email = $('login-email').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { $('login-error').textContent = 'Enter your email address first.'; return; }
  $('code-send').disabled = true; $('code-resend').disabled = true;
  $('login-error').textContent = '';
  try {
    const r = await api('/api/admin/auth/email/start', { method: 'POST', body: JSON.stringify(INVITE_TOKEN ? { email, invite: INVITE_TOKEN } : { email }) });
    // Same answer whether or not the email has access, so this can't be used to probe emails.
    $('code-note').textContent = `If ${email} can sign in here, a 6-digit code is on its way. It works once, for ${r.minutes || 10} minutes. Check spam if it doesn't arrive.`;
    $('code-send').classList.add('hidden');
    $('code-entry').classList.remove('hidden');
    $('login-code').value = '';
    $('login-code').focus();
  } catch (e) { $('login-error').textContent = e.message; }
  finally {
    $('code-send').disabled = false;
    // A new code only after a short wait, so a double click doesn't use up the email's codes.
    setTimeout(() => { $('code-resend').disabled = false; }, 20000);
  }
}
async function verifyCode() {
  const email = $('login-email').value.trim();
  const code = $('login-code').value.replace(/\D/g, '');
  if (code.length !== 6) { $('login-error').textContent = 'Enter the 6-digit code from the email.'; return; }
  $('code-verify').disabled = true;
  try {
    const r = await api('/api/admin/auth/email/verify', { method: 'POST', body: JSON.stringify(INVITE_TOKEN ? { email, code, invite: INVITE_TOKEN } : { email, code }) });
    if (INVITE_TOKEN) { clearLinkFromUrl(); INVITE_TOKEN = ''; }
    document.body.classList.remove('signin-code', 'signin-invite', 'signin-invite-nocode', 'signin-join');
    if (window.TaloTwoStep && window.TaloTwoStep.handle(r)) return;
    await enterDashboard();
  } catch (e) { $('login-error').textContent = e.message; }
  finally { $('code-verify').disabled = false; }
}
$('mode-toggle').addEventListener('click', () => setCodeMode(!document.body.classList.contains('signin-code')));
$('code-send').addEventListener('click', sendCode);
$('code-resend').addEventListener('click', sendCode);
$('code-verify').addEventListener('click', verifyCode);
$('login-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') verifyCode(); });

async function startGoogle() {
  const btn = $('google-btn');
  btn.disabled = true;
  $('login-error').textContent = '';
  try {
    const { url } = await api('/api/admin/auth/google/start', { method: 'POST', body: JSON.stringify(INVITE_TOKEN ? { invite: INVITE_TOKEN } : {}) });
    location.assign(url);
  } catch (e) { $('login-error').textContent = e.message; btn.disabled = false; }
}
if ($('sso-btn')) $('sso-btn').addEventListener('click', async () => {
  const btn = $('sso-btn');
  btn.disabled = true; $('login-error').textContent = '';
  try { const { url } = await api('/api/admin/auth/sso/start', { method: 'POST', body: '{}' }); location.assign(url); }
  catch (e) { $('login-error').textContent = e.message; btn.disabled = false; }
});
if ($('google-btn')) {
  $('google-btn').insertAdjacentHTML('afterbegin', svg('users', 17));
  $('google-btn').addEventListener('click', startGoogle);
}
$('login-btn').addEventListener('click', doLogin);
$('login-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
if ($('login-email')) $('login-email').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (!document.body.classList.contains('signin-code')) doLogin();
  else if ($('code-entry').classList.contains('hidden')) sendCode();
});

// Logout — clears the session and returns to the login screen, so you can sign
// back in with a different role (manager <-> panel member).
async function doLogout() {
  stopAutoRefresh();
  try { await api('/api/admin/logout', { method: 'POST' }); } catch (e) {}
  // Reload so no candidate data, resume, or running loop stays in this page.
  try { location.replace('/admin/'); return; } catch (e) {}
  $('shell').classList.add('hidden');
  $('login-section').classList.remove('hidden');
  if ($('login-email')) $('login-email').value = '';
  if ($('login-password')) $('login-password').value = '';
  if ($('login-error')) $('login-error').textContent = '';
  window.scrollTo({ top: 0 });
}
const logoutBtn = $('logout-btn');
if (logoutBtn) {
  logoutBtn.insertAdjacentHTML('afterbegin', svg('logout', 17));
  logoutBtn.addEventListener('click', doLogout);
}
async function doLogin() {
  const email = $('login-email') ? $('login-email').value.trim() : '';
  const password = $('login-password').value;
  if (!email || !password) { $('login-error').textContent = 'Enter both your email and password.'; return; }
  try {
    const r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ email, password }) });
    if (window.TaloTwoStep && window.TaloTwoStep.handle(r)) return; // a code from the app first
    await enterDashboard();
  } catch (err) { $('login-error').textContent = err.message; }
}
async function enterDashboard() {
  $('login-section').classList.add('hidden');
  $('shell').classList.remove('hidden');
  await loadConfig();
  buildStatusFilter();
  refreshAll();
  startAutoRefresh();
}
// Status filter chips.
const STATUS_FILTERS = [
  ['all', 'All'], ['in_progress', 'In progress'], ['submitted', 'Submitted'],
  ['evaluated', 'Evaluated'], ['shortlisted', 'Shortlisted'], ['interview', 'Interview'], ['offer', 'Offer'], ['hired', 'Hired'],
  ['rejected', 'Rejected'], ['part2_ready', 'Not started'],
];
function buildStatusFilter() {
  const fs = $('filter-status');
  if (!fs) return;
  fs.innerHTML = STATUS_FILTERS.map(([v, l]) => `<button class="fchip ${filterStatus === v ? 'on' : ''}" data-status="${v}" data-label="${l}">${l}</button>`).join('');
  fs.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => { filterStatus = b.dataset.status; renderCandidateTable(); }));
  const sb = $('sort-by');
  if (sb && !sb._wired) { sb._wired = true; sb.addEventListener('change', () => { sortBy = sb.value; renderCandidateTable(); }); }
}
$('refresh-btn').addEventListener('click', () => refreshAll());
$('detail-close').addEventListener('click', () => $('detail-section').classList.add('hidden'));

/* ---- Resumes ---- */
let _uploading = false;
$('upload-btn').addEventListener('click', async () => {
  if (_uploading) return; // a double-click must not upload the same files twice
  const files = $('resume-files').files;
  if (!files.length) { setNotice('upload-status', 'Choose one or more PDF files first.', 'warn'); return; }
  // College is OPTIONAL: if none is picked (or none exist), the batch uploads as
  // "Unassigned". Only prompt when colleges DO exist but none was selected, so the
  // admin doesn't forget to group a batch by accident.
  const col = $('upload-college') ? $('upload-college').value : '';
  if (!col && COLLEGES.length && !confirm('No college selected — upload this batch as "Unassigned"?')) return;
  _uploading = true;
  const ubtn = $('upload-btn'); ubtn.disabled = true;
  setNotice('upload-status', `Uploading ${files.length} file(s)${col ? ` for ${col}` : ''}…`);
  // Chunks of 10 (the server's MAX_UPLOAD_FILES on both teams, for the Workers Free
  // per-request limits). If a chunk fails, say exactly which files already went in, so
  // a re-upload doesn't create duplicates.
  const list = Array.from(files);
  const size = 10; // 10 files per request on both teams (each file is a database write)
  const r = { uploaded: [], skipped: [] };
  let failedAt = -1, failMsg = '';
  for (let i = 0; i < list.length; i += size) {
    const part = new FormData();
    for (const f of list.slice(i, i + size)) part.append('files', f);
    part.append('college', col);
    setNotice('upload-status', `Uploading ${Math.min(i + size, list.length)} of ${list.length} file(s)…`);
    try {
      const rr = await api('/api/admin/resumes/upload', { method: 'POST', body: part });
      r.uploaded.push(...(rr.uploaded || [])); r.skipped.push(...(rr.skipped || []));
    } catch (err) { failedAt = i; failMsg = err.message; break; }
  }
  const skipped = r.skipped || [];
  const skipTail = skipped.length ? ` Skipped ${skipped.length}: ${skipped.map((s) => `${s.filename} (${s.reason})`).join('; ')}.` : '';
  if (failedAt >= 0) {
    const notSent = list.slice(failedAt).map((f) => f.name);
    setNotice('upload-status', `Error: ${failMsg}. ${r.uploaded.length} resume(s) were uploaded before the error. Not uploaded (choose only these and try again): ${notSent.join(', ')}.${skipTail}`, 'warn');
  } else {
    setNotice('upload-status', `Uploaded ${r.uploaded.length} resume(s) — they appear below as "(unparsed)". Now click "Parse resumes" to fill in each name & email.` + skipTail, skipped.length ? 'warn' : 'ok');
    // Clear the picker, so pressing Upload again can't add the same resumes twice.
    $('resume-files').value = '';
  }
  _uploading = false; ubtn.disabled = false;
  await refreshCandidates().catch(() => {});
});
// Parse requests sent at once each round. The writers site keeps each request small
// (2 resumes), so it sends more of them; support sends 2 requests of up to 20.
const parseWave = () => (IS_DOCS ? 5 : 2); // read at click time: IS_DOCS is set once the config loads
let _parsing = false;
$('process-btn').addEventListener('click', async () => {
  if (_parsing) return;
  _parsing = true;
  const btn = $('process-btn');
  const prevLabel = btn.innerHTML;
  btn.disabled = true;
  try {
    // Auto-loop through every waiting resume so a cohort of 100 is ONE click. Each
    // round sends parseWave() requests at once; the server gives each request its own
    // claimed set of resumes, so none is parsed twice. A round where every waiting
    // resume is already being parsed elsewhere (another admin, or a request that
    // died and is waiting to be taken over) just waits a few seconds.
    let totalProcessed = 0, totalFailed = 0, rounds = 0, idleRounds = 0;
    const failures = [];
    while (true) {
      rounds++;
      btn.innerHTML = '<span class="spinner"></span> Parsing…';
      setNotice('upload-status', totalProcessed || totalFailed
        ? `Parsing… ${totalProcessed} done so far${totalFailed ? ` (${totalFailed} failed)` : ''}. Working through the rest…`
        : 'Parsing resumes — several at once…');
      // While waiting on resumes another request holds, one request a round is enough.
      const settled = await Promise.allSettled(Array.from({ length: idleRounds ? 1 : parseWave() }, () => api('/api/admin/resumes/process', { method: 'POST' })));
      const rs = settled.filter((x) => x.status === 'fulfilled').map((x) => x.value);
      if (!rs.length) throw settled[0].reason;
      let remaining = 0, claimed = 0, inFlight = 0;
      for (const r of rs) {
        const done = (r.processed || []).filter((p) => !p.skipped); // skipped: another request took it over
        const failed = done.filter((p) => !p.ok);
        totalProcessed += done.length - failed.length;
        totalFailed += failed.length;
        for (const f of failed) failures.push(`${f.filename}: ${f.error}`);
        claimed += r.claimed ?? (r.processed || []).length;
        remaining = Math.max(remaining, r.remainingToProcess || 0);
        inFlight = Math.max(inFlight, r.inFlight || 0);
      }
      await refreshCandidates(); // show progress filling into the table each round
      if (rounds === 1 && claimed === 0 && remaining === 0) {
        setNotice('upload-status', 'No resumes waiting to be parsed. Upload PDFs first, or every uploaded resume is already processed.', 'ok');
        return;
      }
      if (remaining === 0) break;
      if (claimed === 0) {
        // Everything left is being parsed by another request. Wait, but not forever:
        // a request that died is taken over after 10 minutes.
        if (++idleRounds > 240) { setNotice('upload-status', `Stopped waiting — ${remaining} resume(s) are still marked as being parsed elsewhere. Click Parse resumes again in a few minutes.`, 'warn'); return; }
        setNotice('upload-status', `Parsing… ${totalProcessed} done here; ${inFlight || remaining} being parsed by another session or a request that will be retried. Waiting…`);
        await new Promise((r) => setTimeout(r, 3000));
      } else idleRounds = 0;
    }
    const failTail = failures.length ? ` Failures: ${failures.join('; ')}` : '';
    const msg = totalFailed
      ? `Done. Parsed ${totalProcessed} (${totalFailed} failed). Use "Fix email" on any failed candidate, then re-parse.` + failTail
      : `All done ✓ Parsed ${totalProcessed} resume(s). Candidates are ready in the table.`;
    setNotice('upload-status', msg, totalFailed ? 'warn' : 'ok');
  } catch (err) {
    setNotice('upload-status', `Error: ${err.message}`, 'warn');
  } finally {
    btn.disabled = false; btn.innerHTML = prevLabel; _parsing = false;
  }
});

/* ---- Question bank ---- */
$('q-category')?.addEventListener('change', updateMarksPlaceholder);
$('q-add-btn').addEventListener('click', async () => {
  const category = $('q-category').value;
  const prompt = $('q-prompt').value.trim();
  const referenceAnswer = $('q-answer').value.trim();
  const marksRaw = $('q-marks').value.trim();
  if (!prompt) { setNotice('qform-status', 'Enter the question text.', 'warn'); return; }
  const btn = $('q-add-btn'); btn.disabled = true; btn.innerHTML = IS_DOCS ? '<span class="spinner"></span> Adding…' : '<span class="spinner"></span> Enriching…';
  try {
    const body = IS_DOCS ? { category, prompt } : { category, prompt, referenceAnswer, difficulty: $('q-difficulty').value, part: Number(($('q-part') && $('q-part').value) || 1), tags: ($('q-tags') && $('q-tags').value) || '' };
    if (!IS_DOCS && category === 'mcq') {
      body.options = mcqOptionsTyped(); body.correct = $('q-correct').value === '' ? null : Number($('q-correct').value);
      delete body.referenceAnswer; delete body.wordLimit;
    }
    if (marksRaw) body.marks = Number(marksRaw);
    if ($('q-wordlimit') && $('q-wordlimit').value.trim() && category !== 'mcq') body.wordLimit = Number($('q-wordlimit').value.trim());
    if ($('q-required')) body.required = $('q-required').checked;
    const r = await api('/api/admin/questions', { method: 'POST', body: JSON.stringify(body) });
    if (IS_DOCS) setNotice('qform-status', `Added to ${categoryLabel(category)}.`, 'ok');
    else if (body.part === 2 && !r.enrichError) setNotice('qform-status', 'Added to Part 2 (open book) and enriched.', 'ok');
    else if (category === 'mcq') setNotice('qform-status', 'Added. It is marked instantly by its right option.', 'ok');
    else setNotice('qform-status', r.enrichError ? `Added, but AI enrichment failed (${r.enrichError}).` : 'Added and enriched.', r.enrichError ? 'warn' : 'ok');
    $('q-prompt').value = ''; $('q-answer').value = ''; $('q-marks').value = ''; if ($('q-tags')) $('q-tags').value = '';
    if ($('q-options')) { $('q-options').value = ''; renderCorrectSelect(); }
    if ($('q-wordlimit')) $('q-wordlimit').value = '';
    if ($('q-required')) $('q-required').checked = false;
    await refreshQuestions();
    loadConfig({ preserveEdits: true }); // refresh the "In the bank" counts
  } catch (err) { setNotice('qform-status', `Error: ${err.message}`, 'warn'); }
  finally { btn.disabled = false; btn.textContent = IS_DOCS ? 'Add question' : 'Add question & enrich with AI'; updateMarksPlaceholder(); }
});
let enrichingAll = false;
$('enrich-all-btn').addEventListener('click', async () => {
  if (enrichingAll) return;
  enrichingAll = true;
  const btn = $('enrich-all-btn'); btn.disabled = true;
  try {
    let remaining = Infinity, totalOk = 0, lastErr = '';
    while (remaining > 0) {
      btn.innerHTML = '<span class="spinner"></span> Enriching…';
      const r = await api('/api/admin/questions/enrich-all', { method: 'POST' });
      remaining = r.remaining;
      const ok = r.processed.filter((p) => p.ok);
      const failed = r.processed.filter((p) => !p.ok);
      totalOk += ok.length;
      if (failed.length) lastErr = failed[failed.length - 1].error || 'unknown error';
      setNotice('enrich-all-status',
        `Enriched ${totalOk} so far, ${remaining} remaining.` + (failed.length ? ` ${failed.length} failed this round — e.g. "${lastErr}"` : ''),
        failed.length ? 'warn' : 'ok');
      await refreshQuestions();
      // Stop when done, when nothing was attempted, or when NO progress was made
      // this round (every attempt failed) — otherwise this loops forever.
      if (remaining === 0 || r.processed.length === 0 || ok.length === 0) break;
    }
    if (remaining === 0) {
      setNotice('enrich-all-status', 'All questions enriched — sample data, expected output and rubrics are ready.', 'ok');
    } else {
      setNotice('enrich-all-status',
        `Stopped with ${remaining} question(s) still not enriched — the AI enrichment call is failing. Last error: "${lastErr || 'unknown'}". This is almost always the OPENAI_API_KEY secret on the deployed Worker being missing, invalid, or out of quota/credit — check that, then click again.`,
        'warn');
    }
    await refreshQuestions();
  } catch (err) { setNotice('enrich-all-status', `Error: ${err.message}`, 'warn'); }
  finally { enrichingAll = false; btn.disabled = false; btn.textContent = 'Enrich all with AI'; }
});
// Shared importer: accepts {questions:[...]} OR a bare [...] array; gives clear
// messages for an empty box or malformed JSON instead of a raw parser error.
async function importQuestionsFromText(text) {
  const raw = (text || '').trim();
  if (!raw) { setNotice('bank-status', 'Nothing to import — choose a .json file or paste the JSON first.', 'warn'); return; }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { setNotice('bank-status', "That doesn't look like valid JSON. Pick the .json file instead, or paste its full contents (it should start with { and end with }).", 'warn'); return; }
  const questions = Array.isArray(parsed) ? parsed : parsed.questions;
  if (!Array.isArray(questions) || !questions.length) {
    setNotice('bank-status', 'No questions found in that JSON. It should be {"questions":[ … ]} with at least one entry.', 'warn'); return;
  }
  try {
    let r;
    if (IS_DOCS) {
      // The writers site takes at most 30 per request (Workers Free query limit), so
      // send the file in chunks of 30 and add up the results.
      r = { imported: 0, duplicates: 0, skipped: 0 };
      for (let i = 0; i < questions.length; i += 30) {
        setNotice('bank-status', `Importing ${Math.min(i + 30, questions.length)} of ${questions.length}…`);
        const part = await api('/api/admin/questions/bulk-import', { method: 'POST', body: JSON.stringify({ questions: questions.slice(i, i + 30) }) });
        r.imported += part.imported || 0; r.duplicates += part.duplicates || 0; r.skipped += part.skipped || 0;
      }
      const tail = (r.duplicates ? ` Skipped ${r.duplicates} already in the bank.` : '') + (r.skipped ? ` Skipped ${r.skipped} with a missing or invalid part, prompt, marks or word limit.` : '');
      setNotice('bank-status', r.imported ? `Imported ${r.imported} question(s).${tail}` : `Nothing new imported.${tail}`, r.imported && !r.skipped ? 'ok' : 'warn');
      $('bulk-json').value = ''; const f = $('bulk-json-file'); if (f) f.value = '';
      await refreshQuestions();
      loadConfig({ preserveEdits: true }); // refresh the "In the bank" counts
      return;
    }
    r = await api('/api/admin/questions/bulk-import', { method: 'POST', body: JSON.stringify({ questions }) });
    const dupTail = r.duplicates ? ` Skipped ${r.duplicates} already in the bank (no duplicates added).` : '';
    const msg = r.imported
      ? `Imported ${r.imported} question(s).${dupTail} Now click "Enrich all with AI" to generate their sample data and rubrics.`
      : `Nothing new imported — all ${r.duplicates || 0} were already in the bank.`;
    setNotice('bank-status', msg, r.imported ? 'ok' : 'warn');
    $('bulk-json').value = ''; const f = $('bulk-json-file'); if (f) f.value = '';
    await refreshQuestions();
  } catch (err) { setNotice('bank-status', `Error: ${err.message}`, 'warn'); }
}
$('bulk-import-btn').addEventListener('click', () => importQuestionsFromText($('bulk-json').value));
// Choosing a .json file imports it directly (no copy-paste needed).
const bulkFileInput = $('bulk-json-file');
if (bulkFileInput) {
  bulkFileInput.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setNotice('bank-status', `Reading ${file.name}…`);
    try {
      const text = await file.text();
      $('bulk-json').value = text; // show it too, so they can see what loaded
      await importQuestionsFromText(text);
    } catch (err) { setNotice('bank-status', `Could not read file: ${err.message}`, 'warn'); }
  });
}

let showingDeletedQuestions = false;
// ---- Question insights and results by college (src/routes/admin-insights.ts) ----
let INSIGHTS = null, insightsFilter = 'all';
const INSIGHT_NOTE = { easy: ['Very easy', 'Most candidates score 90% or more: it barely separates anyone.'], hard: ['Very hard', 'Most candidates score 20% or less: check the wording and the marking.'], flat: ['Doesn\'t separate', 'Its score hardly moves with the rest of the test: strong and weak candidates do about as well.'], few: ['Few answers', 'Fewer than 5 graded answers so far.'] };
const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
// Candidates' 1–5 ratings of the test and their comments (lib/rating.ts).
async function refreshRatings() {
  const el = $('ratings-body'); if (!el) return;
  let r;
  try { r = await api('/api/admin/ratings'); } catch (e) { el.innerHTML = `<p class="muted" style="margin:0">${escapeHtml(e.message)}</p>`; return; }
  if (!r.count) { el.innerHTML = '<p class="muted" style="margin:0">No ratings yet. After submitting, candidates can rate the test from 1 to 5 and leave a comment.</p>'; return; }
  const max = Math.max(...r.byStars, 1);
  el.innerHTML = `<div class="rate-sum"><div class="rate-avg"><span class="n">${escapeHtml(String(r.average))}</span><span class="muted"> / 5 from ${r.count} candidate${r.count === 1 ? '' : 's'}</span></div>
    <div class="rate-bars">${[5, 4, 3, 2, 1].map((s) => `<div class="rb"><span>${s}★</span><span class="bar"><span style="width:${Math.round((r.byStars[s - 1] / max) * 100)}%"></span></span><span class="tnum">${r.byStars[s - 1]}</span></div>`).join('')}</div></div>
    ${r.recent.filter((x) => x.comment).length ? `<ul class="rate-comments">${r.recent.filter((x) => x.comment).slice(0, 20).map((x) => `<li><span class="pill muted">${'★'.repeat(x.stars)}</span> ${escapeHtml(x.comment)} <span class="muted">· ${escapeHtml(x.name || 'deleted')}${x.college ? `, ${escapeHtml(x.college)}` : ''}</span></li>`).join('')}</ul>` : '<p class="muted" style="margin:8px 0 0">No comments yet.</p>'}`;
}
async function refreshInsights() {
  const tb = document.querySelector('#insights-table tbody'); if (!tb) return;
  refreshRatings().catch(() => {});
  try { INSIGHTS = await api('/api/admin/insights'); }
  catch (e) { tb.innerHTML = `<tr><td colspan="8" class="empty">Could not load the insights: ${escapeHtml(e.message)}</td></tr>`; return; }
  renderInsights();
}
function renderInsights() {
  if (!INSIGHTS) return;
  const qs = INSIGHTS.questions;
  const count = (f) => qs.filter((q) => (f === 'all' ? true : f === 'flagged' ? q.flag && q.flag !== 'few' : q.flag === f)).length;
  const filters = [['all', 'All'], ['flagged', 'Needs a look'], ['easy', 'Very easy'], ['hard', 'Very hard'], ['flat', "Doesn't separate"], ['few', 'Few answers']];
  $('insights-filter').innerHTML = filters.map(([v, l]) => `<button class="fchip ${insightsFilter === v ? 'on' : ''}" data-ins="${v}">${l} <span class="fchip-n">${count(v)}</span></button>`).join('');
  const shown = qs.filter((q) => (insightsFilter === 'all' ? true : insightsFilter === 'flagged' ? q.flag && q.flag !== 'few' : q.flag === insightsFilter));
  const tb = document.querySelector('#insights-table tbody');
  tb.innerHTML = shown.length ? shown.map((q) => {
    const note = q.flag ? INSIGHT_NOTE[q.flag] : null;
    const sep = q.separation == null ? '—' : q.separation.toFixed(2);
    return `<tr${q.active ? '' : ' class="muted"'}>
      <td><span class="badge muted">${escapeHtml(categoryLabel(q.category))}</span>${!IS_DOCS && q.part === 2 ? ' <span class="badge">Part 2</span>' : ''}${q.active ? '' : ' <span class="pill muted">off</span>'}</td>
      <td>${escapeHtml(q.prompt.slice(0, 90))}${q.prompt.length > 90 ? '…' : ''}</td>
      <td class="tnum">${num(q.seenEver)} / ${num(q.inCohort)}</td>
      <td class="tnum">${num(q.graded)}</td>
      <td class="tnum">${pct(q.avgPct)}</td>
      <td class="tnum">${pct(q.blankPct)}</td>
      <td class="tnum">${sep}</td>
      <td>${note ? `<span class="pill ${q.flag === 'few' ? 'muted' : 'warn'}" title="${escapeHtml(note[1])}">${escapeHtml(note[0])}</span>` : (q.graded ? '<span class="pill ok">fine</span>' : '')}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="8" class="empty">No questions here.</td></tr>';
  const cb = document.querySelector('#college-table tbody');
  cb.innerHTML = INSIGHTS.colleges.length ? INSIGHTS.colleges.map((c) => `<tr><td>${escapeHtml(c.college || 'Unassigned')}</td><td class="tnum">${num(c.candidates)}</td><td class="tnum">${num(c.finished)}</td><td class="tnum">${num(c.graded)}</td><td class="tnum">${pct(c.avgPct)}</td><td class="tnum">${num(c.shortlisted)}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">No candidates yet.</td></tr>';
}
if ($('insights-filter')) $('insights-filter').addEventListener('click', (e) => { const b = e.target.closest('[data-ins]'); if (!b) return; insightsFilter = b.dataset.ins; renderInsights(); });
if ($('insights-refresh')) $('insights-refresh').addEventListener('click', refreshInsights);

// Photo check: a candidate's photos on their page (src/lib/photos.ts).
async function loadDetailPhotos(id) {
  const box = $('detail-photos'); if (!box) return;
  let r; try { r = await api(`/api/admin/candidates/${encodeURIComponent(id)}/photos`); } catch { return; }
  if (!r.photos.length) { box.innerHTML = r.on ? '<h3 style="margin:14px 0 6px">Photos</h3><p class="muted" style="font-size:12.5px;margin:0">None yet.</p>' : ''; return; }
  const when = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  box.innerHTML = '<h3 style="margin:14px 0 6px">Photos</h3><div class="photo-row">' + r.photos.map((p) => p.kind === 'none'
    ? `<div class="photo none"><span>No photo</span><small>camera not allowed or missing · ${escapeHtml(when(p.taken_at))}</small></div>`
    : `<a class="photo" href="/api/admin/candidates/${encodeURIComponent(id)}/photos/${encodeURIComponent(p.id)}" target="_blank" rel="noopener"><img src="/api/admin/candidates/${encodeURIComponent(id)}/photos/${encodeURIComponent(p.id)}" alt="${p.kind === 'start' ? 'At the start' : 'During the test'}" loading="lazy" /><small>${p.kind === 'start' ? 'Start' : 'During'} · ${escapeHtml(when(p.taken_at))}</small></a>`).join('') + '</div><p class="muted" style="font-size:12px;margin:6px 0 0">Deleted with the candidate. For checking who took the test, nothing else.</p>';
  // Video clips, if any (src/lib/videos.ts).
  const v = await api(`/api/admin/candidates/${encodeURIComponent(id)}/videos`).catch(() => null);
  if (v && v.videos.length) box.insertAdjacentHTML('beforeend', `<h3 style="margin:14px 0 6px">Video clips</h3><div class="photo-row">${v.videos.map((x) => `<figure class="photo"><video controls preload="none" width="240" src="/api/admin/candidates/${encodeURIComponent(id)}/videos/${encodeURIComponent(x.id)}"></video><small>${x.kind === 'start' ? 'Start' : 'During'} · ${escapeHtml(when(x.taken_at))}</small></figure>`).join('')}</div>`);
}
// Company workspace (src/lib/workspace-settings.ts): its name and logo, and its settings card.
let WORKSPACE = null;
function applyWorkspaceBrand(ws) {
  WORKSPACE = ws || null;
  if (!ws) return;
  const by = document.querySelector('.sidebar .brand .by'); if (by) by.textContent = `for ${ws.name}`;
  const m = document.querySelector('.sidebar .brand .m');
  if (m && ws.logo) { m.innerHTML = ''; const img = document.createElement('img'); img.src = ws.logo; img.alt = ws.name; img.className = 'ws-logo'; m.appendChild(img); }
  const card = $('ws-card'); if (card) card.classList.remove('hidden');
  if (IS_MANAGER) loadWorkspaceSettings().catch(() => {});
}
async function loadWorkspaceSettings() {
  const r = await api('/api/admin/workspace-settings');
  $('ws-ai').value = ''; $('ws-mail-key').value = '';
  $('ws-ai-state').textContent = r.ai.own ? `Set (${r.ai.last4}).` : r.ai.shared ? 'Not set: using Talo\'s shared key.' : 'Not set: AI features (resume reading, grading) won\'t work until you add one.';
  $('ws-mail-provider').value = r.email ? r.email.provider : '';
  $('ws-mail-from').value = r.email ? r.email.from : '';
  $('ws-mail-state').textContent = r.email ? `Key set (${r.email.keyLast4}).` : 'No sender: Talo sends no emails for you yet.';
  $('ws-logo-preview').innerHTML = r.logo ? `<img src="${escapeHtml(r.logo)}" alt="Logo" class="ws-logo-big" />` : '';
  // The plan's limits and this month's use (src/lib/workspace-limits.ts).
  if (r.limits && r.usage) {
    const parts = [`${num(r.usage.candidatesThisMonth)} of ${num(r.limits.candidatesPerMonth)} new candidates this month`, `${num(r.usage.staff)} of ${num(r.limits.staff)} staff (with pending invites)`];
    if (r.ai.shared) parts.push(`${num(r.usage.aiCallsThisMonth)} of ${num(r.limits.aiCallsPerMonth)} AI calls on Talo's shared key`);
    $('ws-usage').textContent = `Your plan: ${parts.join(' · ')}. Ask Talo to raise a limit.`;
  }
}
async function saveWorkspace(body, done) {
  try { await api('/api/admin/workspace-settings', { method: 'PUT', body: JSON.stringify(body) }); setNotice('ws-status', done, 'ok'); await loadWorkspaceSettings(); }
  catch (err) { setNotice('ws-status', err.message, 'warn'); }
}
if ($('ws-save')) {
  $('ws-save').addEventListener('click', async () => {
    const body = {};
    if ($('ws-ai').value.trim()) body.openaiKey = $('ws-ai').value.trim();
    const prov = $('ws-mail-provider').value;
    body.email = prov ? { provider: prov, from: $('ws-mail-from').value.trim(), key: $('ws-mail-key').value.trim() || undefined } : null;
    const f = $('ws-logo').files[0];
    if (f) body.logo = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsDataURL(f); });
    await saveWorkspace(body, 'Saved. It applies within a minute.');
    $('ws-logo').value = '';
  });
  $('ws-clear-ai').addEventListener('click', () => { if (confirm('Remove your OpenAI key? AI features stop until you add one.')) saveWorkspace({ openaiKey: null }, 'AI key removed.'); });
  $('ws-clear-logo').addEventListener('click', () => saveWorkspace({ logo: null }, 'Logo removed.'));
}

// Photo check switch (Resumes page, manager only).
async function loadPhotoCheck() {
  const chk = $('photo-check-chk'); if (!chk) return;
  try { chk.checked = !!(await api('/api/admin/photo-check')).on; } catch { /* keep */ }
  chk.disabled = !IS_MANAGER;
  // Video clips and file storage (src/lib/videos.ts, src/lib/files.ts).
  try {
    const v = await api('/api/admin/video-check');
    $('video-check-chk').checked = v.on;
    $('video-check-chk').disabled = !IS_MANAGER || !v.available;
    $('video-check-note').textContent = v.available ? 'Clips are small (about 200 KB), kept in your S3 bucket, shown only to this team, and deleted with the candidate.' : 'Needs files in Amazon S3 first (docs/STORAGE.md).';
    const s = await api('/api/admin/storage');
    $('storage-note').textContent = s.store === 's3'
      ? `New files go to Amazon S3 (bucket ${s.bucket}).${s.inD1.files ? ` ${s.inD1.files} older file${s.inD1.files === 1 ? ' is' : 's are'} still in D1 and work as before.` : ''}`
      : `Files are kept in this team's D1 database: ${s.inD1.files} file${s.inD1.files === 1 ? '' : 's'}, ${(s.inD1.bytes / 1048576).toFixed(1)} MB of the 500 MB a database can hold.`;
    $('storage-move').classList.toggle('hidden', !(s.store === 's3' && s.inD1.files && IS_MANAGER));
  } catch { /* older server */ }
}
if ($('video-check-chk')) $('video-check-chk').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (on && !confirm('Turn on video clips? Candidates who start from now on also get three 10-second camera clips (no sound). Use it only once Hevo has agreed it may be used (docs/PRIVACY.md).')) { e.target.checked = false; return; }
  try { await api('/api/admin/video-check', { method: 'PUT', body: JSON.stringify({ on }) }); setNotice('photo-check-status', on ? 'Video clips are on.' : 'Video clips are off.', 'ok'); }
  catch (err) { e.target.checked = !on; setNotice('photo-check-status', err.message, 'warn'); }
});
if ($('storage-move')) $('storage-move').addEventListener('click', async () => {
  const b = $('storage-move'); b.disabled = true;
  try {
    let left = 1;
    for (let i = 0; i < 400 && left; i++) {
      const r = await api('/api/admin/storage/move', { method: 'POST', body: '{}' });
      left = r.left; $('storage-note').textContent = `Moving files to S3… ${left} left.`;
      if (!r.moved) break;
    }
    await loadPhotoCheck();
  } catch (err) { setNotice('photo-check-status', err.message, 'warn'); }
  finally { b.disabled = false; }
});
if ($('photo-check-chk')) $('photo-check-chk').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (on && !confirm('Turn on the photo check? Candidates who start from now on are asked for their camera: one photo at the start and up to two more during the test. Use it only once Hevo has agreed it may be used (docs/PRIVACY.md).')) { e.target.checked = false; return; }
  try { await api('/api/admin/photo-check', { method: 'PUT', body: JSON.stringify({ on }) }); setNotice('photo-check-status', on ? 'Photo check is on.' : 'Photo check is off.', 'ok'); }
  catch (err) { e.target.checked = !on; setNotice('photo-check-status', err.message, 'warn'); }
});

// SQL check: run a candidate's SQL answer on the question's sample tables, in this
// browser (public/admin/sqlcheck.js, loaded the first time it's used).
let sqlCheckLoading = null;
function loadSqlCheck() {
  if (window.TaloSqlCheck) return Promise.resolve();
  if (!sqlCheckLoading) sqlCheckLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = '/admin/sqlcheck.js?v=3';
    s.onload = () => resolve(); s.onerror = () => { sqlCheckLoading = null; reject(new Error('Could not load the SQL check.')); };
    document.head.appendChild(s);
  });
  return sqlCheckLoading;
}
// Hidden tests for JavaScript and SQL answers (public/admin/hiddentests.js).
let hiddenTestsLoading = null;
function loadHiddenTests(kind) {
  const need = kind === 'sql' ? loadSqlCheck() : loadPyCheck();
  if (window.TaloHiddenTests) return need;
  if (!hiddenTestsLoading) hiddenTestsLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = '/admin/hiddentests.js?v=2';
    s.onload = () => resolve(); s.onerror = () => { hiddenTestsLoading = null; reject(new Error('Could not load the hidden-test check.')); };
    document.head.appendChild(s);
  });
  return Promise.all([need, hiddenTestsLoading]);
}
/** Keeps one answer's hidden-test result for grading (not for interviewers). */
function saveCodeCheck(a, res) {
  if (res && a.answer_version && CURRENT_DETAIL && CURRENT_DETAIL.candidate && TEAM_ROLE !== 'interviewer') {
    api('/api/admin/code-checks', { method: 'POST', body: JSON.stringify({ results: [{ candidateId: CURRENT_DETAIL.candidate.id, questionId: a.question_id, version: a.answer_version, ...res }] }) }).catch(() => {});
  }
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-sqlrun]'); if (!b || !CURRENT_DETAIL) return;
  const a = (CURRENT_DETAIL.part1Answers || [])[Number(b.dataset.sqlrun)]; const out = $(`sqlout-${b.dataset.sqlrun}`);
  if (!a || !out) return;
  b.disabled = true;
  try {
    await loadSqlCheck(); await window.TaloSqlCheck.check(out, { sql: a.answer_text, sampleData: a.sample_data, expectedOutput: a.expected_output });
    // With a model answer or hidden datasets, also check every dataset and keep the result for grading.
    if ((a.reference_answer || '').trim() || (a.test_inputs || '').trim()) {
      await loadHiddenTests('sql');
      const r = await window.TaloHiddenTests.runSql({ sql: a.answer_text, reference: a.reference_answer, sampleData: a.sample_data, testInputs: a.test_inputs, expectedOutput: a.expected_output });
      out.insertAdjacentHTML('beforeend', `<h4 style="margin:12px 0 4px;font-size:13px">Against the model answer${(a.test_inputs || '').trim() ? ', on the hidden datasets too' : ''}</h4>${window.TaloPyCheck ? window.TaloPyCheck.render(r) : ''}`);
      saveCodeCheck(a, codeCheckResult(r, null, 'sql'));
    }
  }
  catch (err) { out.innerHTML = `<div class="notice warn">${escapeHtml(err.message)}</div>`; }
  finally { b.disabled = false; b.textContent = 'Run again'; }
});
// JavaScript DSA answers: the hidden tests (expected values from the Python model answer).
function jsCheckable(a) { return a.category === 'dsa' && a.code_lang === 'javascript' && (a.answer_text || '').trim() && (a.test_inputs || '').trim(); }
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-jsrun]'); if (!b || !CURRENT_DETAIL) return;
  const a = (CURRENT_DETAIL.part1Answers || [])[Number(b.dataset.jsrun)]; const out = $(`jsout-${b.dataset.jsrun}`);
  if (!a || !out) return;
  b.disabled = true;
  out.innerHTML = '<p class="muted" style="font-size:12.5px;margin:6px 0">Working out the expected values with the Python model answer, then running the JavaScript…</p>';
  try {
    await loadHiddenTests('javascript');
    const r = await window.TaloHiddenTests.runJs({ code: a.answer_text, reference: a.reference_answer, testInputs: a.test_inputs });
    out.innerHTML = window.TaloPyCheck.render(r) + '<p class="muted" style="font-size:11.5px;margin:6px 0 0">Ran in this browser, with no network. A hint for marking, not a mark.</p>';
    saveCodeCheck(a, codeCheckResult(r, a.test_inputs, 'javascript'));
  }
  catch (err) { out.innerHTML = `<div class="notice warn">${escapeHtml(err.message)}</div>`; }
  finally { b.disabled = false; b.textContent = 'Run again'; }
});

// Python check: run a candidate's Python answer on the question's test inputs, in this
// browser (public/pycheck/run.js). Loaded only when someone clicks.
/** A data question's stored files (=== name lines) → [{ name, text }] (src/lib/notebook.ts). */
function parseDataFiles(text) {
  const files = [];
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^===\s+(\S+)\s*$/.exec(line);
    if (m) files.push({ name: m[1], text: '' });
    else if (files.length) files[files.length - 1].text += `${line}\n`;
  }
  return files;
}
function pyCheckable(a) {
  const code = (a.answer_text || '').trim();
  if (!code) return false;
  if (a.category === 'python') return true;
  return a.category === 'dsa' && (a.code_lang ? a.code_lang === 'python' : /^\s*(def|class)\s+\w+/m.test(code)); // DSA answers in Python
}
let pyCheckLoading = null;
function loadPyCheck() {
  if (window.TaloPyCheck) return Promise.resolve();
  if (!pyCheckLoading) pyCheckLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = '/pycheck/run.js?v=6';
    s.onload = () => resolve(); s.onerror = () => { pyCheckLoading = null; reject(new Error('Could not load the Python check.')); };
    document.head.appendChild(s);
  });
  return pyCheckLoading;
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-pyrun]'); if (!b || !CURRENT_DETAIL) return;
  const a = (CURRENT_DETAIL.part1Answers || [])[Number(b.dataset.pyrun)]; const out = $(`pyout-${b.dataset.pyrun}`);
  if (!a || !out) return;
  b.disabled = true;
  try {
    await loadPyCheck();
    if (a.data_files) { // a data question: both notebooks on the question's files
      await window.TaloPyCheck.checkNotebook(out, { code: a.answer_text, reference: a.reference_answer, files: parseDataFiles(a.data_files) });
      return;
    }
    const r = await window.TaloPyCheck.check(out, { code: a.answer_text, reference: a.reference_answer, testInputs: a.test_inputs, expectedOutput: a.expected_output, quality: true });
    // Keep the result for grading, like the bulk check does (only with test inputs).
    saveCodeCheck(a, codeCheckResult(r, a.test_inputs));
  }
  catch (err) { out.innerHTML = `<div class="notice warn">${escapeHtml(err.message)}</div>`; }
  finally { b.disabled = false; b.textContent = 'Run again'; }
});
// Difficulty and tags on a question (Question bank → View, managers).
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-tagsave]'); if (!b) return;
  const id = b.dataset.tagsave; const st = $(`qd-tags-st-${id}`);
  b.disabled = true;
  try {
    await api(`/api/admin/questions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ difficulty: $(`qd-diff-${id}`).value, tags: $(`qd-tags-${id}`).value }) });
    if (st) st.textContent = 'Saved.';
    refreshQuestions().catch(() => {}); loadPaperRules().catch(() => {});
  } catch (err) { if (st) st.textContent = err.message; }
  finally { b.disabled = false; }
});

// Paper rules (Resumes page, Support; src/lib/paper-rules.ts).
let RULES = null;
async function loadPaperRules() {
  const body = $('rules-body'); if (!body || IS_DOCS) return;
  RULES = await api('/api/admin/paper-rules');
  const dl = $('tag-list'); if (dl) dl.innerHTML = RULES.tags.map((t) => `<option value="${escapeHtml(t.tag)}">`).join('');
  renderPaperRules();
}
function renderPaperRules(local) {
  const body = $('rules-body'); if (!body || !RULES) return;
  const rules = local || RULES.rules;
  const cats = { sql: 'SQL', python: 'Python', dsa: 'DSA', scenario: 'Scenario', mcq: 'MCQ' };
  const dis = IS_MANAGER ? '' : ' disabled';
  body.innerHTML = rules.length ? rules.map((r, i) => `<tr data-rule="${i}">
      <td><input type="number" min="1" max="20" class="r-count" value="${num(r.count)}" style="width:70px"${dis} /></td>
      <td><select class="r-cat"${dis}>${Object.entries(cats).map(([k, v]) => `<option value="${k}"${r.category === k ? ' selected' : ''}>${v}</option>`).join('')}</select> <span class="muted" style="font-size:12px">of ${num(RULES.counts[r.category] || 0)}</span></td>
      <td><select class="r-diff"${dis}><option value="">any</option>${['easy', 'medium', 'hard'].map((d) => `<option value="${d}"${r.difficulty === d ? ' selected' : ''}>${d}</option>`).join('')}</select></td>
      <td><input type="text" class="r-tag" list="tag-list" value="${escapeHtml(r.tag || '')}" placeholder="any" style="width:170px"${dis} /></td>
      <td class="muted">${local ? '—' : (() => { const n = RULES.available[i] || 0; return n >= r.count ? `${n} active` : `<span style="color:var(--danger)">${n} active: too few</span>`; })()}</td>
      <td>${IS_MANAGER ? `<button class="ghost sm" type="button" data-rule-del="${i}">Remove</button>` : ''}</td></tr>`).join('')
    : '<tr><td colspan="6" class="muted">No rules: each type is drawn at random from all of its questions.</td></tr>';
}
function rulesFromForm() {
  return [...document.querySelectorAll('#rules-body [data-rule]')].map((tr) => ({
    count: Number(tr.querySelector('.r-count').value), category: tr.querySelector('.r-cat').value,
    difficulty: tr.querySelector('.r-diff').value || null, tag: tr.querySelector('.r-tag').value.trim() || null,
  }));
}
if ($('rules-add')) {
  $('rules-add').addEventListener('click', () => renderPaperRules([...rulesFromForm(), { count: 1, category: 'sql', difficulty: 'easy', tag: null }]));
  $('rules-body').addEventListener('click', (e) => { const b = e.target.closest('[data-rule-del]'); if (!b) return; const r = rulesFromForm(); r.splice(Number(b.dataset.ruleDel), 1); renderPaperRules(r); });
  $('rules-save').addEventListener('click', async () => {
    const st = $('rules-status'); st.textContent = 'Saving…';
    try {
      RULES = await api('/api/admin/paper-rules', { method: 'PUT', body: JSON.stringify({ rules: rulesFromForm() }) }); renderPaperRules();
      const short = RULES.rules.filter((r, i) => (RULES.available[i] || 0) < r.count).length;
      st.textContent = short ? `Saved, but ${short} rule${short === 1 ? ' has' : 's have'} too few matching questions: candidates can't start until you add or tag more, or change the rule.` : 'Saved. Applies to candidates who start from now on.';
      st.style.color = short ? 'var(--danger)' : '';
    }
    catch (err) { st.textContent = err.message; }
  });
}

// Auto-check on hidden tests (src/routes/admin-codecheck.ts): run each finished Python
// answer on its question's test inputs in this browser and store passed/total, which
// grading gives the AI as evidence.
function codeCheckResult(r, testInputs, kind = 'python') {
  // Python and JavaScript: one test per test-input line. SQL: the sample tables plus each hidden dataset.
  const total = kind === 'sql' ? ((r.result && r.result.tests) || []).length : window.TaloPyCheck.parseTests(testInputs || '').length;
  if (!total) return null;
  if (r.error) return { passed: 0, total, summary: r.timeout ? 'stopped after 5 seconds (endless loop?)' : `could not run: ${r.error}`.slice(0, 200) };
  const x = r.result || {};
  if (!x.fn) return { passed: 0, total, summary: x.loadError ? `the answer does not run: ${x.loadError}`.slice(0, 200) : 'no function found to call' };
  // A broken test (bad input line, a dataset with no table) says nothing about the answer: leave it out.
  const tests = (x.tests || []).filter((t) => t.status !== 'badtest');
  if (!tests.length) return null;
  const passed = tests.filter((t) => t.status === 'pass' || t.status === 'printed').length;
  const q = x.quality ? { quality: x.quality.score, qualityNotes: (x.quality.notes || []).map((n) => `${n.cat}: ${n.msg}${n.line ? ` (line ${n.line})` : ''}`).join('\n').slice(0, 600) } : {};
  return { ...q, passed, total: Math.max(1, tests.length), summary: tests.map((t) => (t.status === 'error' ? `error (${String(t.error || '').slice(0, 60)})` : t.status)).join(', ').slice(0, 600) };
}
let codeCheckStop = false;
async function runCodeChecks(onProgress) {
  await loadPyCheck();
  const seen = new Set(); let done = 0, failedPosts = 0;
  codeCheckStop = false;
  for (;;) {
    if (codeCheckStop) break;
    const { items } = await api('/api/admin/code-checks/pending');
    const fresh = (items || []).filter((it) => !seen.has(`${it.candidateId}/${it.questionId}/${it.version}`));
    if (!fresh.length) break;
    fresh.forEach((it) => seen.add(`${it.candidateId}/${it.questionId}/${it.version}`));
    // Three at a time, each in a fresh worker (no answer can affect another's run).
    const results = [];
    let next = 0;
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (next < fresh.length && !codeCheckStop) {
        const it = fresh[next++];
        let r;
        if (it.kind === 'sql') { await loadHiddenTests('sql'); r = await window.TaloHiddenTests.runSql({ sql: it.code, reference: it.reference, sampleData: it.sampleData, testInputs: it.testInputs, expectedOutput: it.expectedOutput }); }
        else if (it.kind === 'javascript') { await loadHiddenTests('javascript'); r = await window.TaloHiddenTests.runJs({ code: it.code, reference: it.reference, testInputs: it.testInputs }); }
        else r = await window.TaloPyCheck.run({ code: it.code, reference: it.reference || '', tests: window.TaloPyCheck.parseTests(it.testInputs), quality: true });
        const res = codeCheckResult(r, it.testInputs, it.kind || 'python');
        if (res) results.push({ candidateId: it.candidateId, questionId: it.questionId, version: it.version, ...res });
        done++; onProgress(done);
      }
    }));
    for (let i = 0; i < results.length; i += 50) {
      try { await api('/api/admin/code-checks', { method: 'POST', body: JSON.stringify({ results: results.slice(i, i + 50) }) }); }
      catch { failedPosts++; }
    }
  }
  return { done, failedPosts };
}
async function refreshCodeCheckStatus() {
  const el = $('codecheck-status'); if (!el || IS_DOCS) return null;
  try {
    const s = await api('/api/admin/code-checks/status');
    const parts = [];
    if (s.pending) parts.push(`${s.pending} code answer${s.pending === 1 ? '' : 's'} (Python, JavaScript, SQL) to check in this browser`);
    if (s.serverPending) parts.push(`${s.serverPending} answer${s.serverPending === 1 ? '' : 's'} to check on the code-running server (program tests)`);
    el.textContent = parts.length ? `Not yet checked on hidden tests: ${parts.join('; ')}.` : (s.done ? 'Every code answer with hidden tests is checked.' : '');
    $('codecheck-btn').hidden = !s.pending && !s.serverPending;
    return s;
  } catch { return null; }
}
if ($('codecheck-btn')) $('codecheck-btn').addEventListener('click', async () => {
  const btn = $('codecheck-btn'), el = $('codecheck-status');
  if (btn.dataset.running) { codeCheckStop = true; btn.textContent = 'Stopping…'; return; }
  btn.dataset.running = '1'; btn.textContent = 'Stop';
  try {
    const r = await runCodeChecks((n) => { el.textContent = `Checking code on hidden tests in this browser… ${n} done.`; });
    // Then program tests on the code-running server, a few answers per call.
    let onServer = 0, serverNote = '';
    for (let guard = 0; guard < 200 && !codeCheckStop; guard++) {
      const st = await api('/api/admin/code-checks/status').catch(() => null);
      if (!st || !st.server || !st.serverPending) break;
      try {
        const x = await api('/api/admin/code-checks/run-server', { method: 'POST', body: '{}' });
        onServer += x.checked || 0;
        el.textContent = `Checking program tests on the code-running server… ${onServer} done, ${x.remaining} left.`;
        if (!x.remaining || !x.checked) break;
      } catch (err) { serverNote = ` ${err.message}`; break; }
    }
    el.textContent = `Checked ${r.done + onServer} answer${r.done + onServer === 1 ? '' : 's'}${onServer ? ` (${onServer} on the code-running server)` : ''}.${r.failedPosts ? ' Some results could not be saved; run it again.' : ''}${serverNote}`;
  } catch (err) { el.textContent = err.message; }
  finally { delete btn.dataset.running; btn.textContent = 'Check code on hidden tests'; setTimeout(refreshCodeCheckStatus, 1500); }
});

// Examples candidates can run on a Python/DSA question (Question bank, managers).
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-resave]'); if (!b) return;
  const id = b.dataset.resave; const st = $(`re-status-${id}`);
  b.disabled = true;
  try { await api(`/api/admin/questions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ run_examples: $(`re-${id}`).value }) }); if (st) st.textContent = 'Saved. Candidates who load the question from now on get the Run button.'; }
  catch (err) { if (st) st.textContent = err.message; }
  finally { b.disabled = false; }
});
// AI question drafts (Question bank, managers; src/lib/question-drafts.ts).
async function loadDrafts() {
  const box = $('qd-list'); if (!box || IS_DOCS || !IS_MANAGER) return;
  const r = await api('/api/admin/question-drafts').catch(() => null);
  if (!r) return;
  const TYPE = { sql: 'SQL', python: 'Python', dsa: 'DSA', scenario: 'Scenario', mcq: 'Multiple choice' };
  box.innerHTML = !r.drafts.length ? '' : `<h3 class="int-h" style="margin-top:14px">Drafts waiting (${r.drafts.length})</h3>${r.drafts.map((d) => `<div class="qd-item" data-draft="${escapeHtml(d.id)}">
      <div class="qd-meta"><span class="pill">${escapeHtml(TYPE[d.category] || d.category)}</span> <span class="pill">${escapeHtml(d.difficulty)}</span>${d.tags.map((t) => ` <span class="pill">${escapeHtml(t)}</span>`).join('')} <span class="muted" style="font-size:12px">${escapeHtml(d.created_by || '')} · ${escapeHtml(shortWhen(d.created_at))}</span></div>
      <label class="field">Question</label><textarea rows="4" data-qd="prompt">${escapeHtml(d.prompt)}</textarea>
      ${d.options ? `<label class="field">Options (the correct one is ticked)</label>${d.options.map((o, i) => `<label class="check-inline qd-opt"><input type="radio" name="qd-ok-${escapeHtml(d.id)}" value="${i}"${i === d.correct_option ? ' checked' : ''} /> <input type="text" data-qd-opt="${i}" value="${escapeHtml(o)}" /></label>`).join('')}` : ''}
      <label class="field">Model answer (staff only)</label><textarea rows="${d.category === 'scenario' ? 4 : 5}" class="mono" data-qd="ref">${escapeHtml(d.reference_answer || '')}</textarea>
      <div class="btn-row"><button class="primary sm" type="button" data-qd-approve="${escapeHtml(d.id)}">Approve and add to the bank</button><button class="secondary sm" type="button" data-qd-discard="${escapeHtml(d.id)}">Discard</button></div>
    </div>`).join('')}`;
}
if ($('qd-go')) $('qd-go').addEventListener('click', async () => {
  const btn = $('qd-go');
  btn.disabled = true; setNotice('qd-status', 'Drafting… this takes up to a minute.', '');
  try {
    const r = await api('/api/admin/question-drafts', { method: 'POST', body: JSON.stringify({ category: $('qd-cat').value, topic: $('qd-topic').value, difficulty: $('qd-level').value, count: Number($('qd-count').value) }) });
    setNotice('qd-status', `${r.added} draft${r.added === 1 ? '' : 's'} added below. Read each one before approving it.`, 'ok');
    await loadDrafts();
  } catch (e) { setNotice('qd-status', e.message, 'warn'); }
  finally { btn.disabled = false; }
});
document.addEventListener('click', async (e) => {
  const ap = e.target.closest('[data-qd-approve]'), di = e.target.closest('[data-qd-discard]');
  if (!ap && !di) return;
  const item = (ap || di).closest('[data-draft]');
  const id = item.dataset.draft;
  try {
    if (di) { await api(`/api/admin/question-drafts/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
    else {
      ap.disabled = true;
      const body = { prompt: item.querySelector('[data-qd="prompt"]').value, referenceAnswer: item.querySelector('[data-qd="ref"]').value };
      const opts = [...item.querySelectorAll('[data-qd-opt]')];
      if (opts.length) { body.options = opts.map((o) => o.value); const c = item.querySelector('input[type=radio]:checked'); body.correct = c ? Number(c.value) : -1; }
      const r = await api(`/api/admin/question-drafts/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(body) });
      setNotice('qd-status', r.enrichError ? `Added to the bank, but AI enrichment failed (${r.enrichError}). Use Enrich with AI on the question.` : 'Added to the bank.', r.enrichError ? 'warn' : 'ok');
      refreshQuestions().catch(() => {});
    }
    await loadDrafts();
  } catch (err) { setNotice('qd-status', err.message, 'warn'); if (ap) ap.disabled = false; }
});
// Program tests (any language) on a Python/DSA question (Question bank, managers).
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-iosave]'); if (!b) return;
  const id = b.dataset.iosave; const st = $(`io-status-${id}`);
  b.disabled = true;
  try {
    await api(`/api/admin/questions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ io_examples: $(`io_examples-${id}`).value, io_tests: $(`io_tests-${id}`).value }) });
    if (st) st.textContent = 'Saved.';
  } catch (err) { if (st) st.textContent = err.message; }
  finally { b.disabled = false; }
});
// Data files on a Python question (Question bank, managers; src/lib/notebook.ts).
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-dfsave]'); if (!b) return;
  const id = b.dataset.dfsave; const st = $(`df-status-${id}`);
  b.disabled = true;
  try {
    await api(`/api/admin/questions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ data_files: $(`df-${id}`).value }) });
    if (st) st.textContent = 'Saved.';
  } catch (err) { if (st) st.textContent = err.message; }
  finally { b.disabled = false; }
});
// Test inputs on a Python/DSA question (Question bank, managers).
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-tisave]'); if (!b) return;
  const id = b.dataset.tisave; const st = $(`ti-status-${id}`);
  b.disabled = true;
  try {
    await api(`/api/admin/questions/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify({ test_inputs: $(`ti-${id}`).value }) });
    if (st) st.textContent = 'Saved.';
  } catch (err) { if (st) st.textContent = err.message; }
  finally { b.disabled = false; }
});

// Similar answers (Overview): loads public/admin/similar.js and the answers, compares
// them here (src/routes/admin-similar.ts says why), and lists the close pairs.
let SIMILAR = null; // { data, rows } from the last run
function loadSimilarJs() {
  if (window.TaloSimilar) return Promise.resolve();
  return new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = '/admin/similar.js?v=4'; s.onload = resolve; s.onerror = () => reject(new Error('Could not load the comparison.')); document.head.appendChild(s); });
}
function renderSimilar() {
  const out = $('similar-out'); if (!out || !SIMILAR) return;
  const { data, rows, compared } = SIMILAR;
  const cand = new Map(data.candidates.map((c) => [c.id, c]));
  const qs = new Map(data.questions.map((q) => [q.id, q]));
  const sameCollege = $('similar-same-college').checked;
  const shown = rows.filter((r) => r.past || !sameCollege || new Set(r.members.map((m) => (cand.get(m) || {}).college || '')).size === 1);
  const who = (id) => { const c = cand.get(id) || {}; return `<button class="linkish" type="button" data-similar-view="${escapeHtml(id)}">${escapeHtml(c.name || c.email || id)}</button>${c.college ? ` <span class="muted">(${escapeHtml(c.college)})</span>` : ''}`; };
  const answerOf = (qid, cid) => data.answers.find((a) => a.q === qid && a.c === cid) || { t: '' };
  const pre = (q, a) => { const l = q && window.TaloCodeEditor && !IS_DOCS ? answerLangOf({ category: q.category, code_lang: a.lang }) : null;
    return l ? `<pre class="softpre codepre">${window.TaloCodeEditor.highlight(a.t, l)}</pre>` : `<pre class="softpre">${escapeHtml(a.t)}</pre>`; };
  if (!shown.length) { out.innerHTML = `<p class="muted" style="margin:0">No close pairs${sameCollege ? ' within a college' : ''} among ${num(compared)} answers long enough to compare.</p>`; return; }
  const pastN = shown.filter((r) => r.past).length;
  out.innerHTML = `<p class="muted" style="margin:0 0 8px;font-size:13px">${num(shown.length - pastN)} pair${shown.length - pastN === 1 ? '' : 's'} or group${shown.length - pastN === 1 ? '' : 's'} among ${num(compared)} answers compared${SIMILAR.pastCount ? `; ${num(pastN)} close to an answer from an earlier drive (${num(SIMILAR.pastCount)} kept)` : ''}.</p>
    <div class="table-wrap"><table class="mini simtable"><thead><tr><th>Question</th><th>Candidates</th><th>Match</th><th></th></tr></thead><tbody>${shown.slice(0, 300).map((r, i) => {
      const q = qs.get(r.q);
      if (r.past) return `<tr><td title="${escapeHtml(q ? q.prompt : '')}">${q ? `${escapeHtml(q.category.toUpperCase())}${Number(q.part) === 2 ? ' · Part 2' : ''}` : ''}<div class="muted" style="font-size:11.5px">${escapeHtml(q ? q.prompt.slice(0, 70) : '')}</div></td>
        <td>${r.members.map(who).join('<br>')}<br><span class="muted">and an earlier drive: ${escapeHtml(r.past.label || 'unknown')}</span></td><td><span class="pill ${r.score >= 0.85 ? 'danger' : 'warn'}" title="Close to an answer from an earlier drive. Only its fingerprint is kept, not the answer.">Past drive · ${Math.round(r.score * 100)}%</span></td>
        <td><details><summary>Answer</summary><div class="simcmp"><div><strong>${escapeHtml((cand.get(r.members[0]) || {}).name || r.members[0])}</strong>${pre(q, answerOf(r.q, r.members[0]))}</div><div class="muted" style="font-size:12.5px">The earlier answer isn't kept (only a fingerprint of it), so it can't be shown. Ask the candidate to walk you through theirs.</div></div></details></td></tr>`;
      const label = r.identical ? `<span class="pill ${r.standard ? 'warn' : 'danger'}" title="${r.standard ? 'The same text, but written the common way: could be coincidence' : 'The same text apart from spacing and comments'}">Identical${r.standard ? ' (common solution)' : ''}${r.members.length > 2 ? ` · ${r.members.length} candidates` : ''}</span>` : `<span class="pill ${r.score >= 0.85 ? 'danger' : 'warn'}">${Math.round(r.score * 100)}%</span>`;
      return `<tr><td title="${escapeHtml(q ? q.prompt : '')}">${q ? `${escapeHtml(q.category.toUpperCase())}${Number(q.part) === 2 ? ' · Part 2' : ''}` : ''}<div class="muted" style="font-size:11.5px">${escapeHtml(q ? q.prompt.slice(0, 70) : '')}</div></td>
        <td>${r.members.map(who).join('<br>')}</td><td>${label}</td>
        <td><details><summary>Compare</summary><div class="simcmp">${r.members.slice(0, 4).map((m) => `<div><strong>${escapeHtml((cand.get(m) || {}).name || m)}</strong>${pre(q, answerOf(r.q, m))}</div>`).join('')}</div></details></td></tr>`;
    }).join('')}</tbody></table></div>${shown.length > 300 ? '<p class="muted">The first 300 are shown.</p>' : ''}`;
}
if ($('similar-run')) {
  $('similar-run').addEventListener('click', async () => {
    const btn = $('similar-run'), out = $('similar-out');
    btn.disabled = true; out.innerHTML = '<p class="muted" style="margin:0">Loading the answers…</p>';
    try {
      const [data] = await Promise.all([api('/api/admin/similar'), loadSimilarJs()]);
      out.innerHTML = '<p class="muted" style="margin:0">Comparing…</p>';
      await new Promise((r) => setTimeout(r, 20));
      const t0 = performance.now();
      const res = window.TaloSimilar.run(data, { min: 0.6, pastMin: 0.7 });
      SIMILAR = { data, rows: res.rows, compared: res.compared, ms: Math.round(performance.now() - t0), pastCount: (data.past || []).length };
      renderSimilar();
      // Keep this drive's fingerprints for comparing with later drives (not for interviewers).
      if (TEAM_ROLE !== 'interviewer' && res.prints && res.prints.length) {
        for (let i = 0; i < res.prints.length; i += 100) {
          try { await api('/api/admin/similar/prints', { method: 'POST', body: JSON.stringify({ prints: res.prints.slice(i, i + 100) }) }); } catch { break; }
        }
      }
    } catch (err) { out.innerHTML = `<div class="notice warn">${escapeHtml(err.message)}</div>`; }
    finally { btn.disabled = false; btn.textContent = 'Check again'; }
  });
  $('similar-same-college').addEventListener('change', renderSimilar);
  $('similar-out').addEventListener('click', (e) => { const b = e.target.closest('[data-similar-view]'); if (b) showDetail(b.dataset.similarView); });
}

async function refreshQuestions() {
  if (!IS_DOCS && !RULES) loadPaperRules().catch(() => {}); // the tag suggestions
  const { questions, deletedCount } = await api('/api/admin/questions' + (showingDeletedQuestions ? '?deleted=1' : ''));
  // nav badge always reflects the LIVE bank size, even while viewing the deleted bin.
  if (!showingDeletedQuestions) $('nav-q').textContent = questions.length;

  // "Show deleted (N)" / "Back to active bank" toggle — only shown when a bin exists.
  const tb = $('toggle-deleted-q');
  if (tb) {
    if (showingDeletedQuestions) {
      tb.hidden = false;
      tb.textContent = '← Back to active bank';
    } else if (deletedCount > 0) {
      tb.hidden = false;
      tb.textContent = `View deleted (${deletedCount})`;
    } else {
      tb.hidden = true;
    }
    if (!tb._wired) {
      tb._wired = true;
      tb.addEventListener('click', async () => { showingDeletedQuestions = !showingDeletedQuestions; await refreshQuestions(); });
    }
  }

  const tbody = document.querySelector('#question-table tbody');
  if (!questions.length) {
    tbody.innerHTML = showingDeletedQuestions
      ? '<tr><td colspan="6" class="empty">No deleted questions. Anything you delete lands here and can be restored.</td></tr>'
      : '<tr><td colspan="6" class="empty">No questions yet — add one above.</td></tr>';
    return;
  }

  if (showingDeletedQuestions) {
    // Deleted bin: show when it was removed, with a Restore action.
    tbody.innerHTML = questions.map((q) => `<tr class="deleted-row">
        <td><span class="badge muted">${escapeHtml(categoryLabel(q.category))}</span></td>
        <td>${escapeHtml(q.prompt.slice(0, 96))}${q.prompt.length > 96 ? '…' : ''}</td>
        <td class="tnum">${num(q.marks)}</td>
        <td>${questionExtraCell(q)}</td>
        <td><span class="pill muted">deleted</span></td>
        <td><div class="rowmenu"><button class="secondary sm" data-view="${q.id}">View</button><button class="primary sm" data-qrestore="${q.id}">Restore</button></div></td>
      </tr>`).join('');
    wireQuestionDetail(tbody, questions);
    tbody.querySelectorAll('[data-qrestore]').forEach((b) => b.addEventListener('click', async () => {
      b.disabled = true; b.innerHTML = '<span class="spinner"></span> Restoring…';
      try { await api(`/api/admin/questions/${b.dataset.qrestore}/restore`, { method: 'POST' }); await refreshQuestions(); }
      catch (e) { alert('Restore failed: ' + e.message); b.disabled = false; b.textContent = 'Restore'; }
    }));
    return;
  }

  tbody.innerHTML = questions.map((q) => `<tr>
      <td><span class="badge muted">${escapeHtml(categoryLabel(q.category))}</span>${!IS_DOCS && Number(q.part) === 2 ? ' <span class="badge">Part 2 · open book</span>' : ''}${q.required ? ' <span class="badge">Every candidate</span>' : ''}${!IS_DOCS ? `<div class="qtags">${q.difficulty ? `<span class="qtag diff-${escapeHtml(q.difficulty)}">${escapeHtml(q.difficulty)}</span>` : ''}${String(q.tags || '').split(',').filter(Boolean).map((t) => `<span class="qtag">${escapeHtml(t)}</span>`).join('')}</div>` : ''}</td>
      <td>${escapeHtml(q.prompt.slice(0, 96))}${q.prompt.length > 96 ? '…' : ''}</td>
      <td class="tnum">${num(q.marks)}</td>
      <td>${questionExtraCell(q)}</td>
      <td>${q.active ? '<span class="pill ok">active</span>' : '<span class="pill muted">off</span>'}</td>
      <td><div class="rowmenu"><button class="secondary sm" data-view="${q.id}">View</button>${!q.deleted_at ? `<button class="secondary sm" data-qreq="${q.id}" data-on="${q.required ? 0 : 1}">${q.required ? 'Draw at random' : 'Every candidate'}</button>` : ''}<button class="secondary sm" data-toggle="${q.id}">${q.active ? 'Disable' : 'Enable'}</button><button class="danger sm" data-qdel="${q.id}">Delete</button></div></td>
    </tr>`).join('');
  tbody.querySelectorAll('[data-qreq]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await api(`/api/admin/questions/${b.dataset.qreq}`, { method: 'PUT', body: JSON.stringify({ required: b.dataset.on === '1' }) });
      await refreshQuestions(); loadConfig({ preserveEdits: true });
    } catch (err) { b.disabled = false; setNotice('qform-status', `Error: ${err.message}`, 'warn'); }
  }));
  tbody.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    if (b.disabled) return; b.disabled = true;
    try { await api(`/api/admin/questions/${b.dataset.toggle}/toggle-active`, { method: 'POST' }); await refreshQuestions(); loadConfig({ preserveEdits: true }); }
    catch (e) { alert('Could not change the question: ' + e.message); b.disabled = false; }
  }));
  wireQuestionDetail(tbody, questions);
  tbody.querySelectorAll('[data-qdel]').forEach((b) => b.addEventListener('click', async () => {
    const q = questions.find((x) => x.id === b.dataset.qdel);
    const preview = (q?.prompt || '').replace(/\s+/g, ' ').slice(0, 90);
    if (!confirm(`Delete this ${q ? categoryLabel(q.category) : ''} question?\n\n"${preview}…"\n\nIt moves to the deleted bin and is no longer assigned to candidates. You can restore it anytime from "View deleted".`)) return;
    try { await api(`/api/admin/questions/${b.dataset.qdel}`, { method: 'DELETE' }); await refreshQuestions(); }
    catch (e) { alert('Delete failed: ' + e.message); }
  }));
}

// Shared: wire up the inline "View" expand/collapse for a question table.
function wireQuestionDetail(tbody, questions) {
  tbody.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
    const row = b.closest('tr');
    const next = row.nextElementSibling;
    const alreadyOpen = next && next.classList.contains('qdetail-row');
    tbody.querySelectorAll('.qdetail-row').forEach((r) => r.remove()); // close any open one
    if (alreadyOpen) { b.textContent = 'View'; return; }              // toggle closed
    tbody.querySelectorAll('[data-view]').forEach((x) => (x.textContent = 'View'));
    const q = questions.find((x) => x.id === b.dataset.view);
    const tr = document.createElement('tr');
    tr.className = 'qdetail-row';
    tr.innerHTML = `<td colspan="6">${questionDetailHtml(q)}</td>`;
    row.insertAdjacentElement('afterend', tr);
    const save = tr.querySelector('[data-qsave]');
    if (save) save.addEventListener('click', async () => {
      const id = save.dataset.qsave, st = $(`qe-status-${id}`);
      const marks = $(`qe-marks-${id}`).value.trim(), wlEl = $(`qe-wl-${id}`);
      const body = {};
      if (marks) body.marks = Number(marks);
      if (wlEl) body.wordLimit = wlEl.value.trim() ? Number(wlEl.value.trim()) : '';
      const partEl = $(`qe-part-${id}`); if (partEl) body.part = Number(partEl.value);
      save.disabled = true; st.textContent = 'Saving…';
      try {
        await api(`/api/admin/questions/${id}`, { method: 'PUT', body: JSON.stringify(body) });
        st.textContent = 'Saved.';
        await refreshQuestions();
      } catch (err) { st.textContent = `Error: ${err.message}`; save.disabled = false; }
    });
    const mcqSave = tr.querySelector('[data-mcqsave]');
    if (mcqSave) mcqSave.addEventListener('click', async () => {
      const id = mcqSave.dataset.mcqsave, st = $(`qe-status-${id}`);
      const options = $(`qe-opts-${id}`).value.split('\n').map((o) => o.trim()).filter(Boolean);
      const body = { options, correct: Number($(`qe-right-${id}`).value) };
      const marks = $(`qe-marks-${id}`).value.trim(); if (marks) body.marks = Number(marks);
      mcqSave.disabled = true; st.textContent = 'Saving…';
      try { await api(`/api/admin/questions/${id}`, { method: 'PUT', body: JSON.stringify(body) }); st.textContent = 'Saved.'; await refreshQuestions(); }
      catch (err) { st.textContent = `Error: ${err.message}`; mcqSave.disabled = false; }
    });
    b.textContent = 'Hide';
    tr.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }));
}

async function refreshPart3Questions() {
  const table = document.querySelector('#part3-table');
  if (!table) return;
  const tbody = table.querySelector('tbody');
  let questions = [];
  try { questions = (await api('/api/admin/part3/questions')).questions || []; }
  catch (e) { tbody.innerHTML = `<tr><td colspan="5" class="empty">Could not load Part 3 bank: ${escapeHtml(e.message)}</td></tr>`; return; }
  if (!questions.length) { tbody.innerHTML = '<tr><td colspan="5" class="empty">No Part 3 questions yet — click "Load / refresh built-in Part 3 bank" above.</td></tr>'; return; }
  tbody.innerHTML = questions.map((q) => `<tr>
      <td><span class="badge ${q.kind === 'buggy_fix' ? 'muted' : ''}">${q.kind === 'buggy_fix' ? 'Buggy fix' : 'Scenario'}</span></td>
      <td>${escapeHtml(((q.title ? q.title + ' — ' : '') + q.prompt).slice(0, 96))}${((q.title ? q.title + ' — ' : '') + q.prompt).length > 96 ? '…' : ''}</td>
      <td class="tnum">${num(q.marks)}</td>
      <td>${q.active ? '<span class="pill ok">active</span>' : '<span class="pill muted">off</span>'}</td>
      <td><div class="rowmenu"><button class="secondary sm" data-p3view="${q.id}">View</button></div></td>
    </tr>`).join('');
  tbody.querySelectorAll('[data-p3view]').forEach((b) => b.addEventListener('click', () => {
    const row = b.closest('tr');
    const next = row.nextElementSibling;
    const alreadyOpen = next && next.classList.contains('qdetail-row');
    tbody.querySelectorAll('.qdetail-row').forEach((r) => r.remove());
    tbody.querySelectorAll('[data-p3view]').forEach((x) => (x.textContent = 'View'));
    if (alreadyOpen) { b.textContent = 'View'; return; }
    const q = questions.find((x) => x.id === b.dataset.p3view);
    const tr = document.createElement('tr');
    tr.className = 'qdetail-row';
    tr.innerHTML = `<td colspan="5"><div class="qdetail">
      <h3 style="font-family:'Fraunces';font-size:15px;margin:0 0 8px">${q.kind === 'buggy_fix' ? 'Buggy-code fix' : 'Break-fix scenario'} · ${num(q.marks)} marks</h3>
      ${q.title ? `<p style="margin:0 0 6px"><strong>${escapeHtml(q.title)}</strong></p>` : ''}
      <p style="margin:0 0 8px">${escapeHtml(q.prompt)}</p>
      ${q.code_snippet ? `<pre class="softpre" style="background:#0f172a;color:#e2e8f0">${escapeHtml(q.code_snippet)}</pre>` : ''}
      ${q.reference_answer ? `<p class="muted" style="margin:8px 0 0"><strong>Reference (admin only):</strong> ${escapeHtml(q.reference_answer)}</p>` : ''}
    </div></td>`;
    row.insertAdjacentElement('afterend', tr);
    b.textContent = 'Hide';
    tr.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }));
}

const part3SeedBtn = document.getElementById('part3-seed-btn');
if (part3SeedBtn) part3SeedBtn.addEventListener('click', async () => {
  part3SeedBtn.disabled = true;
  try {
    const r = await api('/api/admin/part3/seed', { method: 'POST' });
    setNotice('part3-seed-status', `Part 3 bank ready — ${r.total} question(s) in the bank${r.inserted ? ` (${r.inserted} newly added)` : ' (already loaded)'}.`, 'ok');
    await refreshPart3Questions();
  } catch (e) { setNotice('part3-seed-status', `Error: ${e.message}`, 'warn'); }
  finally { part3SeedBtn.disabled = false; }
});

// Detail markup for a question, shown inline (expanded row) right under the
// question in the Question bank — not on the Overview page.
// 4th column of the question table: sample data (support) or word limit (writers).
function docsDefaultWords(q) {
  if (!DOCS) return 'default';
  return q.category === 'part1' ? (DOCS.part1WordLimit || DOCS.wordLimit) : DOCS.wordLimit;
}
function questionExtraCell(q) {
  if (IS_DOCS) return q.word_limit ? `<span class="tnum">${num(q.word_limit)}</span>` : `<span class="tnum" title="Default word limit for this part">${num(docsDefaultWords(q))}</span>`;
  if (q.category === 'mcq') return `<span class="muted" title="Multiple choice: nothing to enrich">${mcqOpts(q).length} options</span>`;
  return q.sample_data ? '<span style="color:var(--ok)">✓</span>' : '—';
}
function mcqOpts(q) { try { const a = JSON.parse(q.options_json || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } }
function mcqDetailHtml(q) {
  const opts = mcqOpts(q), right = q.correct_option == null ? -1 : Number(q.correct_option);
  return `<div class="qdetail">
    <h3 style="font-family:'Fraunces';font-size:15px;margin:0 0 8px">MCQ · Part 1 (closed book) · ${num(q.marks)} marks · marked instantly · ${q.required ? 'every candidate gets it' : 'drawn at random'}</h3>
    <div class="detail-block" style="border:0;margin:0;padding:0"><h3>Question <span class="muted" style="font-weight:400;font-size:12px">— exactly as the candidate sees it</span></h3><div class="cand-preview">${renderRich(q.prompt)}</div></div>
    <div class="detail-block"><h3>Options <span class="muted" style="font-weight:400;font-size:12px">— the right one is for staff only</span></h3>
      <ol type="A" style="margin:0;padding-left:22px;line-height:1.8">${opts.map((o, i) => `<li>${escapeHtml(o)}${i === right ? ' <span class="pill ok">right answer</span>' : ''}</li>`).join('')}</ol></div>
    ${IS_MANAGER && !q.deleted_at ? `<div class="detail-block qedit"><h3>Change options, the right answer or marks</h3>
      <label class="field" for="qe-opts-${q.id}">Options (one per line)</label>
      <textarea id="qe-opts-${q.id}" rows="4">${escapeHtml(opts.join('\n'))}</textarea>
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap;margin-top:8px">
        <div><label class="field" for="qe-right-${q.id}">Right answer</label><select id="qe-right-${q.id}">${opts.map((o, i) => `<option value="${i}"${i === right ? ' selected' : ''}>${String.fromCharCode(65 + i)}</option>`).join('')}</select></div>
        <div><label class="field" for="qe-marks-${q.id}">Marks</label><input type="number" id="qe-marks-${q.id}" min="1" max="100" step="1" value="${num(q.marks)}" style="width:110px" /></div>
        <button class="primary sm" data-mcqsave="${q.id}">Save</button>
        <span class="muted" id="qe-status-${q.id}" style="font-size:12.5px"></span>
      </div>
      <p class="muted" style="margin:8px 0 0;font-size:12.5px">The right-answer letter follows the order above. Already-graded answers keep their marks until you grade again.</p>
    </div>` : ''}
  </div>`;
}
function questionDetailHtml(q) {
  if (!IS_DOCS && q.category === 'mcq') return mcqDetailHtml(q);
  if (IS_DOCS) {
    return `<div class="qdetail">
    <h3 style="font-family:'Fraunces';font-size:15px;margin:0 0 8px">${escapeHtml(categoryLabel(q.category))} · ${num(q.marks)} marks · word limit ${q.word_limit ? num(q.word_limit) : num(docsDefaultWords(q))} · ${q.required ? 'every candidate gets it' : 'drawn at random'}</h3>
    <div class="detail-block" style="border:0;margin:0;padding:0"><h3>Question <span class="muted" style="font-weight:400;font-size:12px">— exactly as the candidate sees it</span></h3><div class="cand-preview">${renderRich(q.prompt)}</div></div>
    ${q.reference_answer ? `<div class="detail-block"><h3>Model answer (admin and grader only)</h3><pre class="softpre">${escapeHtml(q.reference_answer)}</pre></div>` : ''}
    ${q.rubric ? `<div class="detail-block"><h3>Marking guidance (admin and grader only)</h3><pre class="softpre">${escapeHtml(q.rubric)}</pre></div>` : ''}
    ${IS_MANAGER && !q.deleted_at ? `<div class="detail-block qedit"><h3>Change marks or word limit</h3>
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div><label class="field" for="qe-marks-${q.id}">Marks</label><input type="number" id="qe-marks-${q.id}" min="0.5" max="100" step="0.5" value="${num(q.marks)}" style="width:110px" /></div>
        <div><label class="field" for="qe-wl-${q.id}">Word limit</label><input type="number" id="qe-wl-${q.id}" min="50" max="10000" step="10" value="${q.word_limit ? num(q.word_limit) : ''}" placeholder="default" style="width:130px" /></div>
        <button class="primary sm" data-qsave="${q.id}">Save</button>
        <span class="muted" id="qe-status-${q.id}" style="font-size:12.5px"></span>
      </div>
      <p class="muted" style="margin:8px 0 0;font-size:12.5px">Applies to candidates who start after you save. Already-graded answers keep their marks until you grade again.</p>
    </div>` : ''}
  </div>`;
  }
  return `<div class="qdetail">
    <h3 style="font-family:'Fraunces';font-size:15px;margin:0 0 8px">${escapeHtml(q.category.toUpperCase())} · ${Number(q.part) === 2 ? 'Part 2 (open book)' : 'Part 1 (closed book)'} · ${num(q.marks)} marks · word limit ${q.word_limit ? num(q.word_limit) : `${num((FEATURES && FEATURES.wordLimit) || 1000)} (default)`} · ${q.required ? 'every candidate gets it' : 'drawn at random'}</h3>
    <div class="detail-block" style="border:0;margin:0;padding:0"><h3>Question <span class="muted" style="font-weight:400;font-size:12px">— exactly as the candidate sees it</span></h3><div class="cand-preview">${renderRich(q.prompt)}</div></div>
    <div class="detail-block"><h3>Hint (shown to candidate on demand)</h3><pre class="softpre">${escapeHtml(q.hint || '(none — click Enrich all to generate)')}</pre></div>
    <div class="detail-block"><h3>Sample data (shown to candidate)</h3><div class="cand-preview">${q.sample_data ? renderRich(q.sample_data) : '<span class="muted">(none — click Enrich all to generate)</span>'}</div></div>
    <div class="detail-block"><h3>Expected output (used for grading)</h3><pre class="softpre">${escapeHtml(q.expected_output || '(none — click Enrich all to generate)')}</pre></div>
    <div class="detail-block"><h3>Reference answer (admin only)</h3><pre class="softpre">${escapeHtml(q.reference_answer || '(none)')}</pre></div>
    <div class="detail-block"><h3>Grading rubric (admin only)</h3><pre class="softpre">${escapeHtml(q.rubric || '(none)')}</pre></div>
    <div class="detail-block"><h3>Difficulty and topic tags (for paper rules)</h3>
      ${IS_MANAGER && !q.deleted_at
        ? `<div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap"><div><label class="field" for="qd-diff-${q.id}">Difficulty</label><select id="qd-diff-${q.id}">${['easy', 'medium', 'hard'].map((d) => `<option value="${d}"${(q.difficulty || 'medium') === d ? ' selected' : ''}>${d}</option>`).join('')}</select></div>
          <div style="flex:1;min-width:220px"><label class="field" for="qd-tags-${q.id}">Topic tags</label><input type="text" id="qd-tags-${q.id}" list="tag-list" maxlength="300" value="${escapeHtml(String(q.tags || '').split(',').join(', '))}" placeholder="joins, window functions" /></div>
          <button class="secondary sm" type="button" data-tagsave="${q.id}">Save</button><span class="muted" id="qd-tags-st-${q.id}" style="font-size:12.5px"></span></div>`
        : `<p style="margin:0">${escapeHtml(q.difficulty || 'medium')}${q.tags ? ` · ${escapeHtml(String(q.tags).split(',').join(', '))}` : ''}</p>`}</div>
    ${(q.category === 'dsa' || q.category === 'scenario') ? `<div class="detail-block"><h3>Marking checkpoints (admin only · used for grace-mark grading)</h3><pre class="softpre">${escapeHtml(q.checkpoints || '(none — click "Enrich all with AI" to generate)')}</pre></div>` : ''}
    ${(q.category === 'python' || q.category === 'dsa') ? `<div class="detail-block"><h3>Test inputs (admin only · for the Python check)</h3>
      ${IS_MANAGER && !q.deleted_at
        ? `<textarea id="ti-${q.id}" rows="5" class="mono" spellcheck="false" placeholder="[1, 2, 2, 3]&#10;'a b  c', 2&#10;[3, 1, 2] -> [1, 2, 3]">${escapeHtml(q.test_inputs || '')}</textarea>
          <div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button class="secondary sm" type="button" data-tisave="${q.id}">Save test inputs</button><span class="muted" id="ti-status-${q.id}" style="font-size:12.5px"></span></div>`
        : `<pre class="softpre">${escapeHtml(q.test_inputs || '(none)')}</pre>`}
      <p class="muted" style="margin:6px 0 0;font-size:12.5px">One test per line: the arguments of one call to the answer's function. The check compares the candidate's function with the reference answer's on each line; add <code>-> value</code> to give the expected value yourself. Candidates never see these.</p></div>
    <div class="detail-block"><h3>Examples candidates can run (shown to candidates)</h3>
      ${IS_MANAGER && !q.deleted_at
        ? `<textarea id="re-${q.id}" rows="3" class="mono" spellcheck="false" placeholder="[1, 2, 2, 3] -> [1, 2, 3]&#10;[] -> []">${escapeHtml(q.run_examples || '')}</textarea>
          <div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button class="secondary sm" type="button" data-resave="${q.id}">Save examples</button><span class="muted" id="re-status-${q.id}" style="font-size:12.5px"></span></div>`
        : `<pre class="softpre">${escapeHtml(q.run_examples || '(none)')}</pre>`}
      <p class="muted" style="margin:6px 0 0;font-size:12.5px">With examples here, candidates get <strong>Run on the examples</strong> under this question (Part 1): their own code runs in their browser on these, and they see whether it gives the answer after <code>-></code>. Every line needs one. Use simple cases; keep the hard ones in the test inputs above. Empty = no Run button.</p></div>
    <div class="detail-block"><h3>Program tests, any language (needs the code-running server)</h3>
      ${['io_examples', 'io_tests'].map((k) => `<label class="field" for="${k}-${q.id}" style="margin-top:6px">${k === 'io_examples' ? 'Examples (shown to candidates, up to 3)' : 'Hidden tests (admin only, up to 8)'}</label>
        ${IS_MANAGER && !q.deleted_at
          ? `<textarea id="${k}-${q.id}" rows="${k === 'io_tests' ? 6 : 4}" class="mono" spellcheck="false" placeholder="5&#10;1 2 3 4 5&#10;---&#10;15&#10;===&#10;1&#10;7&#10;---&#10;7">${escapeHtml(q[k] || '')}</textarea>`
          : `<pre class="softpre">${escapeHtml(q[k] || '(none)')}</pre>`}`).join('')}
      ${IS_MANAGER && !q.deleted_at ? `<div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button class="secondary sm" type="button" data-iosave="${q.id}">Save program tests</button><span class="muted" id="io-status-${q.id}" style="font-size:12.5px"></span></div>` : ''}
      <p class="muted" style="margin:6px 0 0;font-size:12.5px">For answers in any language (Java, C++, Go, …): the candidate writes a whole program that reads the input and prints the answer. Each test is the input, a line <code>---</code>, then the expected output; put a line <code>===</code> between tests. Candidates can run their program on the examples during the test; the hidden tests are checked by <strong>Check code on hidden tests</strong> after it. Say in the question that the answer reads the input and prints the result.</p></div>` : ''}
    ${q.category === 'python' ? `<div class="detail-block"><h3>Data files: a notebook question with pandas (shown to candidates)</h3>
      ${IS_MANAGER && !q.deleted_at
        ? `<textarea id="df-${q.id}" rows="7" class="mono" spellcheck="false" placeholder="=== sales.csv&#10;region,month,revenue&#10;North,Jan,120&#10;South,Jan,95">${escapeHtml(q.data_files || '')}</textarea>
          <div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button class="secondary sm" type="button" data-dfsave="${q.id}">Save data files</button><span class="muted" id="df-status-${q.id}" style="font-size:12.5px"></span></div>`
        : `<pre class="softpre">${escapeHtml(q.data_files || '(none)')}</pre>`}
      <p class="muted" style="margin:6px 0 0;font-size:12.5px">With files here, this becomes a data question: candidates see the files and get <strong>Run the notebook</strong>, which runs their pandas code in their browser with the files in the current folder. They split their work into cells with lines <code># %%</code>. Start each file with a line <code>=== name.csv</code>; up to 5 files, 200 KB in all. Write the reference answer as a notebook too: on the answer page, staff run both and see whether the last outputs match. Never put the answer in the data.</p></div>` : ''}
    ${q.category === 'sql' ? `<div class="detail-block"><h3>Hidden datasets (admin only · for Auto-check on hidden tests)</h3>
      ${IS_MANAGER && !q.deleted_at
        ? `<textarea id="ti-${q.id}" rows="7" class="mono" spellcheck="false" placeholder="orders&#10;| id | customer_id | amount |&#10;|----|-------------|--------|&#10;| 1  | 7           | 0      |&#10;===&#10;orders&#10;| id | customer_id | amount |&#10;|----|-------------|--------|">${escapeHtml(q.test_inputs || '')}</textarea>
          <div style="display:flex;gap:10px;align-items:center;margin-top:6px"><button class="secondary sm" type="button" data-tisave="${q.id}">Save datasets</button><span class="muted" id="ti-status-${q.id}" style="font-size:12.5px"></span></div>`
        : `<pre class="softpre">${escapeHtml(q.test_inputs || '(none)')}</pre>`}
      <p class="muted" style="margin:6px 0 0;font-size:12.5px">Other versions of the sample tables, written the same way (each table under its name), one dataset after another with a line <code>===</code> between them. Use them for the cases a query can get wrong: empty tables, ties, NULLs, duplicates. The candidate's query must give the same result as the model answer on the sample tables and on each dataset. For a question that changes data (INSERT, UPDATE, DELETE), the tables after the candidate's statements must match the tables after the model answer's. Candidates never see these.</p></div>` : ''}
    ${IS_MANAGER && !q.deleted_at ? `<div class="detail-block qedit"><h3>Change marks, word limit or part</h3>
      <div style="display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div><label class="field" for="qe-marks-${q.id}">Marks</label><input type="number" id="qe-marks-${q.id}" min="1" max="100" step="1" value="${num(q.marks)}" style="width:110px" /></div>
        <div><label class="field" for="qe-wl-${q.id}">Word limit</label><input type="number" id="qe-wl-${q.id}" min="50" max="10000" step="10" value="${q.word_limit ? num(q.word_limit) : ''}" placeholder="default" style="width:130px" /></div>
        <div><label class="field" for="qe-part-${q.id}">Part</label><select id="qe-part-${q.id}"><option value="1"${Number(q.part) === 2 ? '' : ' selected'}>Part 1 · closed book</option><option value="2"${Number(q.part) === 2 ? ' selected' : ''}>Part 2 · open book</option></select></div>
        <button class="primary sm" data-qsave="${q.id}">Save</button>
        <span class="muted" id="qe-status-${q.id}" style="font-size:12.5px"></span>
      </div>
      <p class="muted" style="margin:8px 0 0;font-size:12.5px">Applies to candidates who start after you save. Already-graded answers keep their marks until you grade again.</p>
    </div>` : ''}
  </div>`;
}

/* ---- Avatars ---- */
const AV_GRADS = ['linear-gradient(135deg,#818cf8,#6366f1)','linear-gradient(135deg,#34d399,#10b981)','linear-gradient(135deg,#fbbf24,#f59e0b)','linear-gradient(135deg,#f472b6,#ec4899)','linear-gradient(135deg,#22d3ee,#06b6d4)','linear-gradient(135deg,#a78bfa,#8b5cf6)'];
function initials(name, email) {
  const n = (name || '').trim();
  if (n) { const p = n.split(/\s+/); return ((p[0][0] || '') + (p[1]?.[0] || '')).toUpperCase(); }
  return (email || '?').slice(0, 2).toUpperCase();
}
function avColor(seed) { let h = 0; for (const c of seed || '') h = (h * 31 + c.charCodeAt(0)) % AV_GRADS.length; return AV_GRADS[h]; }

/* ---- Revoke access: always marks the candidate Rejected; Restore puts the status back ---- */
function revokeDialog(c) {
  return new Promise((resolve) => {
    const dlg = document.createElement('dialog');
    dlg.className = 'revoke-dialog';
    const who = escapeHtml(c.name || c.email || 'this candidate');
    dlg.innerHTML = `<form method="dialog">
      <h3>Revoke access and reject ${who}?</h3>
      <p class="muted">They can no longer sign in and are marked <strong>Rejected</strong>. If the test is running, it is submitted now with the answers saved so far.</p>
      <p class="muted" style="font-size:12.5px;margin:6px 0 0">Restore access later puts back the status they had before.</p>
      <div class="btn-row" style="justify-content:flex-end;margin-top:16px">
        <button value="cancel" class="secondary">Cancel</button>
        <button value="ok" class="danger" id="revoke-ok">Revoke and reject</button>
      </div></form>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => {
      const ok = dlg.returnValue === 'ok';
      dlg.remove();
      resolve(ok);
    });
    dlg.showModal();
  });
}

/* ---- Tab switches on the candidate list ---- */
// Times the candidate left the test (tab or window switch, or leaving full-screen).
// Writers: Part 1 is closed book (every exit counts against them); Part 2 is open book
// (switching is allowed, shown for context). Support: one count for the test.
function tabTotal(c) { const t = c.tabSwitches || {}; return (t.part1 || 0) + (t.part2 || 0) + (t.part3 || 0); }
function tabBadge(n, label, title) {
  const cls = n >= 3 ? 'tabs-high' : n > 0 ? 'tabs-some' : 'tabs-none';
  return `<span class="tabs ${cls}" title="${escapeHtml(title)}">${label ? `<small>${label}</small> ` : ''}${num(n)}</span>`;
}
function tabSwitchCell(c) {
  const t = c.tabSwitches || { part1: 0, part2: 0, part3: 0 };
  if (IS_DOCS || (c.part2 && c.part2.max > 0)) {
    return tabBadge(t.part1, 'P1', `Part 1 (closed book): left the test ${t.part1} time(s)`) + ' ' +
      tabBadge(t.part2, 'P2', `Part 2 (open book, switching allowed): switched tab or window ${t.part2} time(s)`);
  }
  const extra = (t.part2 || 0) + (t.part3 || 0);
  return tabBadge(t.part1 + extra, '', `Left the test ${t.part1 + extra} time(s)${extra ? ` (test ${t.part1}, later parts ${extra})` : ''}`);
}

/* ---- Candidates + stats + analysis ---- */
async function refreshCandidates() {
  refreshCodeCheckStatus();
  loadSlots();
  const { candidates } = await api('/api/admin/candidates');
  allCandidates = candidates || [];
  renderCandidateTable();
  // Stats + analysis reflect the whole cohort (not the filter) and never block
  // the table — a failure here must not hide candidates.
  try { renderStats(allCandidates); } catch (e) {}
  try { await refreshAnalysis(); } catch (e) {}
}

const STATUS_ORDER = { in_progress: 0, submitted: 1, evaluated: 2, shortlisted: 3, part2_ready: 4, parsed: 5, uploaded: 6, rejected: 7, parse_failed: 8 };
function applyFilterSort(list) {
  let out = list.slice();
  out = out.filter((c) => matchesCollege(c, filterCollege) && matchesStatus(c, filterStatus));
  out.sort((a, b) => {
    if (sortBy === 'name') return (a.name || a.email || '').localeCompare(b.name || b.email || '');
    if (sortBy === 'status') return (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
    if (sortBy === 'college') return (a.college || '~~~').localeCompare(b.college || '~~~');
    if (sortBy === 'tabs') return tabTotal(b) - tabTotal(a);
    const at = (a.part1.graded || a.part2.graded || (a.part3 && a.part3.graded)) ? a.totalAwarded : -1; // graded first, highest total
    const bt = (b.part1.graded || b.part2.graded || (b.part3 && b.part3.graded)) ? b.totalAwarded : -1;
    return bt - at;
  });
  return out;
}

function collegeCell(c) {
  if (IS_MANAGER) {
    const opts = [`<option value="">Unassigned</option>`]
      .concat(COLLEGES.map((x) => `<option value="${escapeHtml(x)}" ${c.college === x ? 'selected' : ''}>${escapeHtml(x)}</option>`))
      .join('');
    return `<select class="col-select" data-college-for="${c.id}" aria-label="College for ${escapeHtml(c.name || c.email || 'this candidate')}">${opts}</select>`;
  }
  return `<span class="col-text">${escapeHtml(c.college || '—')}</span>`;
}

// Keep both chip rows in sync on EVERY table render: the active chip is highlighted
// immediately, and each chip shows how many candidates it would show given the
// OTHER filter (college counts respect the status filter and vice versa), so an
// empty combination is obviously empty rather than looking broken.
function matchesCollege(c, f) { return f === 'all' ? true : f === '__none' ? !c.college : c.college === f; }
function matchesStatus(c, f) {
  if (f === 'all') return true;
  if (STAGE_KEYS.includes(f)) return c.status === 'shortlisted' && c.stage === f; // a hiring stage
  return c.status === f;
}
function syncFilterChips() {
  const list = allCandidates || [];
  document.querySelectorAll('#filter-status [data-status]').forEach((b) => {
    const v = b.dataset.status;
    const n = list.filter((c) => matchesCollege(c, filterCollege) && matchesStatus(c, v)).length;
    b.classList.toggle('on', filterStatus === v);
    b.innerHTML = `${escapeHtml(b.dataset.label || v)} <span class="fchip-n">${n}</span>`;
  });
  document.querySelectorAll('#filter-college [data-college]').forEach((b) => {
    const v = b.dataset.college;
    const n = list.filter((c) => matchesStatus(c, filterStatus) && matchesCollege(c, v)).length;
    b.classList.toggle('on', filterCollege === v);
    b.innerHTML = `${escapeHtml(b.dataset.label || v)} <span class="fchip-n">${n}</span>`;
  });
}
function clearFilters() { filterCollege = 'all'; filterStatus = 'all'; renderCandidateTable(); }

function renderCandidateTable() {
  const tbody = document.querySelector('#candidate-table tbody');
  if (!tbody) return;
  syncFilterChips();
  if (boardView) renderBoard();
  syncSelection();
  const rows = applyFilterSort(allCandidates);
  const countEl = $('filter-count');
  if (countEl) countEl.textContent = allCandidates.length ? `${rows.length} of ${allCandidates.length} shown` : '';
  if (!allCandidates.length) { tbody.innerHTML = '<tr><td colspan="8" class="empty">No candidates yet — upload resumes in the Resumes tab.</td></tr>'; return; }
  if (!rows.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="empty">No candidates match this filter. <button class="secondary sm" id="clear-filters-btn" style="margin-left:8px">Clear filters</button></td></tr>';
    const cb = $('clear-filters-btn'); if (cb) cb.addEventListener('click', clearFilters);
    return;
  }
  tbody.innerHTML = rows.map((c) => {
    const nm = c.name || '(unparsed)';
    const em = c.email || '(pending)';
    const flags = (c.accessRevoked ? '<span class="flag">revoked</span>' : '') + (c.loginCount > 1 ? `<span class="flag" title="${num(c.loginCount)} logins — check for a second person">⚠ ${num(c.loginCount)} logins</span>` : '');
    const fix = IS_MANAGER && (c.status === 'parse_failed' || !c.email) ? `<button data-fix="${c.id}">${svg('mail', 15)} Fix email</button>` : '';
    const mgrItems = IS_MANAGER ? `
              <button data-force="${c.id}">${svg('send', 15)} Force submit</button>
              <button data-resume="${c.id}">${svg('rotate', 15)} Resume (same Qs + answers)</button>
              <button data-retake="${c.id}">${svg('rotate', 15)} Retake (new questions)</button>
              <button data-toggle-access="${c.id}">${svg('ban', 15)} ${c.accessRevoked ? 'Restore access' : 'Revoke and reject'}</button>
              ${fix}` : '';
    const delItem = IS_MANAGER ? `<button class="danger" data-delete="${c.id}">${svg('trash', 15)} Delete</button>` : '';
    return `<tr class="${SELECTED.has(c.id) ? 'selrow' : ''}">
      <td class="selcol"><input type="checkbox" data-sel="${c.id}" aria-label="Select ${escapeHtml(nm)}"${SELECTED.has(c.id) ? ' checked' : ''} /></td>
      <td><div class="cand"><span class="avatar" style="background:${avColor(c.id)}">${escapeHtml(initials(c.name, c.email))}</span><div><div class="nm">${escapeHtml(nm)}</div><div class="em">${escapeHtml(em)}</div></div></div></td>
      <td>${collegeCell(c)}</td>
      <td>${statusCell(c)}${flags}</td>
      <td>${tabSwitchCell(c)}</td>
      <td>${IS_DOCS || (c.part2 && c.part2.max > 0)
        ? (c.part1.graded || c.part2.graded ? `<span class="score" title="Part 1">${num(c.part1.awarded)}<small>/${num(c.part1.max)}</small></span> <span class="score" title="Part 2">${num(c.part2.awarded)}<small>/${num(c.part2.max)}</small></span>` : '<span class="muted">—</span>')
        : (c.part1.graded ? `<span class="score">${num(c.part1.awarded)}<small>/${num(c.part1.max)}</small></span>` : '<span class="muted">—</span>')}</td>
      <td>${c.part1.graded || c.part2.graded || c.manualTotal != null ? `<span class="score"${c.manualTotal != null ? ` title="Set by a manager${c.manualTotalReason ? `: ${escapeHtml(c.manualTotalReason)}` : ''} (sum of answers ${num(c.aiTotal)})"` : ''}>${num(c.totalAwarded)}<small>/${num(c.totalMax)}</small>${c.manualTotal != null ? ' <span class="edited-mark">edited</span>' : ''}</span>` : '<span class="muted">—</span>'}</td>
      <td>
        <div class="rowmenu">
          <button class="secondary sm" data-view="${c.id}">${svg('eye', 14)} View</button>
          <div class="kebab-wrap">
            <button class="kebab" data-kebab aria-label="More actions">${svg('dots', 16)}</button>
            <div class="menu" hidden>
              ${['submitted', 'evaluated', 'shortlisted', 'rejected'].includes(c.status) ? `<button data-grade="${c.id}">${svg('bolt', 15)} Grade now</button>` : ''}${mgrItems}
              ${['evaluated', 'shortlisted', 'rejected'].includes(c.status) ? `<div class="sep"></div>
              <button data-shortlist="${c.id}">${svg('star', 15)} Shortlist</button>
              <button class="danger" data-reject="${c.id}">${svg('x', 15)} Reject</button>` : ''}
              ${delItem}
            </div>
          </div>
        </div>
      </td>
    </tr>`;
  }).join('');
  wireCandidateRows(tbody);
}

function wireCandidateRows(tb) {
  wireKebabs(tb);
  tb.querySelectorAll('[data-college-for]').forEach((sel) => sel.addEventListener('change', async () => {
    const id = sel.dataset.collegeFor;
    try {
      await api(`/api/admin/candidates/${id}/college`, { method: 'POST', body: JSON.stringify({ college: sel.value }) });
      const c = allCandidates.find((x) => x.id === id); if (c) c.college = sel.value || null;
      if (filterCollege !== 'all') renderCandidateTable(); // may move out of the current filter
    } catch (e) { alert('Could not set college: ' + e.message); }
  }));
  tb.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => showDetail(b.dataset.view).catch((e) => alert('Could not open this candidate: ' + e.message))));
  tb.querySelectorAll('[data-grade]').forEach((b) => b.addEventListener('click', async () => {
    if (b.disabled) return;
    b.disabled = true; // one grading per click (the server also refuses a second at once)
    b.innerHTML = '<span class="spinner"></span> Grading…';
    try { await api(`/api/admin/candidates/${b.dataset.grade}/grade`, { method: 'POST' }); await refreshCandidates(); await showDetail(b.dataset.grade); }
    catch (e) { alert('Grading failed: ' + e.message); await refreshCandidates().catch(() => {}); }
  }));
  // Every row action reports failures (e.g. "needs manager access") instead of failing silently.
  const act = async (label, fn) => {
    try { await fn(); } catch (e) { alert(`${label} failed: ${e.message}`); }
    finally { await refreshCandidates().catch(() => {}); }
  };
  tb.querySelectorAll('[data-force]').forEach((b) => b.addEventListener('click', () => {
    const c = allCandidates.find((x) => x.id === b.dataset.force);
    if (!confirm(`Force-submit ${(c && (c.name || c.email)) || 'this candidate'}? Their timer stops and saved answers are submitted for grading.`)) return;
    act('Force submit', () => api(`/api/admin/candidates/${b.dataset.force}/force-submit`, { method: 'POST' }));
  }));
  tb.querySelectorAll('[data-fix]').forEach((b) => b.addEventListener('click', () => {
    const email = prompt("Enter this candidate's email (from their resume). They'll be able to log in once set:");
    if (!email) return;
    act('Fix email', () => api(`/api/admin/candidates/${b.dataset.fix}/manual`, { method: 'POST', body: JSON.stringify({ email: email.trim() }) }));
  }));
  tb.querySelectorAll('[data-retake]').forEach((b) => b.addEventListener('click', () => {
    if (!confirm('Reset this candidate to retake? Their answers will be cleared and questions reshuffled.')) return;
    act('Retake', () => api(`/api/admin/candidates/${b.dataset.retake}/retake`, { method: 'POST' }));
  }));
  tb.querySelectorAll('[data-resume]').forEach((b) => b.addEventListener('click', () => {
    if (!confirm(IS_DOCS ? 'Re-open the part this candidate was cut off in? They keep the SAME questions and every saved answer, with a fresh clock for that part.' : 'Re-open this candidate\'s test? They keep the SAME questions, and every answer they already typed is restored. Use this when a connection drop submitted them early.')) return;
    act('Resume', async () => { const r = await api(`/api/admin/candidates/${b.dataset.resume}/resume`, { method: 'POST' }); if (r && r.message) alert(r.message); });
  }));
  tb.querySelectorAll('[data-toggle-access]').forEach((b) => b.addEventListener('click', () => {
    const c = allCandidates.find((x) => x.id === b.dataset.toggleAccess);
    if (!c) return;
    if (c.accessRevoked) {
      act('Restore access', () => api(`/api/admin/candidates/${b.dataset.toggleAccess}/unrevoke`, { method: 'POST' }));
      return;
    }
    revokeDialog(c).then((ok) => {
      if (!ok) return;
      act('Revoke and reject', () => api(`/api/admin/candidates/${b.dataset.toggleAccess}/revoke`, { method: 'POST' }));
    });
  }));
  tb.querySelectorAll('[data-shortlist]').forEach((b) => b.addEventListener('click', () => {
    b.innerHTML = '<span class="spinner"></span> Shortlisting…';
    act('Shortlist', () => api(`/api/admin/candidates/${b.dataset.shortlist}/shortlist`, { method: 'POST' }));
  }));
  tb.querySelectorAll('[data-reject]').forEach((b) => b.addEventListener('click', () => {
    if (!confirm('Reject this candidate?')) return;
    act('Reject', () => api(`/api/admin/candidates/${b.dataset.reject}/reject`, { method: 'POST' }));
  }));
  tb.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', () => {
    const c = allCandidates.find((x) => x.id === b.dataset.delete);
    const who = (c && (c.name || c.email)) || 'this entry';
    if (!confirm(`Delete ${who}? This permanently removes the candidate, their answers, scores and resume. This cannot be undone.`)) return;
    act('Delete', async () => { await api(`/api/admin/candidates/${b.dataset.delete}`, { method: 'DELETE' }); $('detail-section').classList.add('hidden'); });
  }));
}

// The menu is position:fixed (so it can't be clipped by the table's
// overflow-x container). Place it just under the kebab, right-aligned, and
// flip above / clamp to the viewport when there isn't room below.
function positionMenu(btn, menu) {
  const r = btn.getBoundingClientRect();
  const w = menu.offsetWidth || 190;
  const h = menu.offsetHeight || 0;
  let left = Math.round(r.right - w);
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = Math.round(r.bottom + 6);
  if (top + h > window.innerHeight - 8) top = Math.max(8, Math.round(r.top - 6 - h));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.style.right = 'auto';
}
function closeMenus() { document.querySelectorAll('.menu').forEach((m) => (m.hidden = true)); }
function wireKebabs(scope) {
  scope.querySelectorAll('[data-kebab]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = b.nextElementSibling;
    const willOpen = menu.hidden;
    closeMenus();
    if (willOpen) { menu.hidden = false; positionMenu(b, menu); }
  }));
}
document.addEventListener('click', closeMenus);
// A fixed menu doesn't follow the page as it scrolls, so close it on scroll/resize.
window.addEventListener('scroll', closeMenus, true);
window.addEventListener('resize', closeMenus);

function renderStats(candidates) {
  const total = candidates.length;
  const submitted = candidates.filter((c) => ['submitted', 'evaluated', 'shortlisted', 'rejected'].includes(c.status)).length;
  const inProgress = candidates.filter((c) => c.status === 'in_progress').length;
  const shortlisted = candidates.filter((c) => c.status === 'shortlisted').length;
  const tile = (n, l, icon, col) => `<div class="stat"><div class="top"><div class="ic" style="background:${col}22;color:${col}">${svg(icon, 18)}</div></div><div class="n">${n}</div><div class="l">${l}</div></div>`;
  $('stats').innerHTML =
    tile(total, 'Total students', 'users', '#6d5ef0') +
    tile(submitted, 'Completed', 'check', '#10b981') +
    tile(inProgress, 'In progress', 'hourglass', '#e0a34e') +
    tile(shortlisted, 'Shortlisted', 'star', '#8b5cf6');
}

let analyzing = false;
async function refreshAnalysis() {
  const s = await api('/api/admin/analysis/status');
  const btn = $('analyze-btn');
  if (analyzing) return;
  if (s.total === 0) { btn.disabled = true; $('analysis-note').textContent = 'No candidates yet.'; return; }
  // Analyze whoever has SUBMITTED so far — no need to wait for everyone. Re-running
  // later picks up students who submitted in the meantime.
  if (s.awaitingGrade > 0) {
    btn.disabled = false;
    $('analysis-note').textContent = s.pending > 0
      ? `${s.awaitingGrade} submitted and ready to analyze now. ${s.pending} still in progress — analyze these now and run again later for the rest.`
      : `All ${s.total} students have submitted. ${s.awaitingGrade} awaiting grading.`;
  } else if (s.pending > 0) {
    btn.disabled = true;
    $('analysis-note').textContent = `No submissions to analyze yet — ${s.pending} still in progress.`;
  } else {
    btn.disabled = true;
    $('analysis-note').textContent = `All ${s.graded} students graded. Results are in the table below.`;
  }
}
// How many grading calls to fire AT ONCE each round. The server hands each call a
// disjoint batch (atomic claim), so this multiplies throughput — grading a 100-
// student cohort drops from many minutes to under a minute — without double-grading.
const GRADE_WAVE = 5;
$('analyze-btn').addEventListener('click', async () => {
  if (!IS_DOCS && TEAM_ROLE !== 'interviewer') {
    const st = await refreshCodeCheckStatus();
    if (st && st.pending && confirm(`${st.pending} Python answer${st.pending === 1 ? " hasn't" : "s haven't"} been checked on the hidden tests yet. Check them first, in this browser, so grading can use the results?\n\nOK: check, then grade. Cancel: grade now.`)) {
      const el = $('codecheck-status');
      try { await runCodeChecks((n) => { el.textContent = `Checking code on hidden tests… ${n} done.`; }); } catch (err) { el.textContent = err.message; }
      refreshCodeCheckStatus();
    }
  }
  analyzing = true;
  const btn = $('analyze-btn'); btn.disabled = true;
  try {
    let remaining = Infinity, prev = Infinity, stalls = 0, totalFailed = 0;
    while (remaining > 0) {
      btn.innerHTML = '<span class="spinner"></span> Grading…';
      // Fire a wave of grading calls in parallel; each grades its own batch.
      // allSettled: one failed call (a dropped connection, say) doesn't stop the run;
      // its candidates are released and picked up by a later call.
      const settled = await Promise.allSettled(Array.from({ length: GRADE_WAVE }, () => api('/api/admin/analysis/run', { method: 'POST' })));
      const rs = settled.filter((x) => x.status === 'fulfilled').map((x) => x.value);
      if (!rs.length) throw settled[0].reason;
      let roundOk = 0;
      remaining = 0;
      const failures = [];
      for (const r of rs) {
        const failed = (r.processed || []).filter((p) => !p.ok);
        roundOk += (r.processed || []).length - failed.length;
        totalFailed += failed.length;
        for (const f of failed) failures.push(`${f.name}: ${f.error}`);
        remaining = Math.max(remaining, r.remaining || 0);
      }
      setNotice('analysis-status', `Grading… ${remaining} remaining.` + (failures.length ? ` Recent failures: ${failures.slice(0, 3).join('; ')}` : ''), failures.length ? 'warn' : 'ok');
      await refreshCandidatesSilent();
      if (remaining === 0) break;
      // No-progress guard so a batch that can't complete never spins forever.
      if (roundOk === 0 && remaining >= prev) { if (++stalls >= 2) { setNotice('analysis-status', `Stopped — ${remaining} could not be graded (e.g. OpenAI errors). Click Analyze again to retry them.`, 'warn'); break; } }
      else stalls = 0;
      prev = remaining;
    }
    if (remaining === 0) setNotice('analysis-status', 'All submissions graded. Open each candidate to see per-question marks and deduction reasons.', 'ok');
  } catch (err) { setNotice('analysis-status', `Error: ${err.message}`, 'warn'); }
  finally { analyzing = false; btn.textContent = 'Analyze all submissions'; await refreshCandidates().catch(() => {}); }
});
async function refreshCandidatesSilent() { try { const { candidates } = await api('/api/admin/candidates'); renderStats(candidates); } catch {} }

function statusPill(s) {
  if (s === 'shortlisted' || s === 'evaluated') return 'ok';
  if (s === 'rejected' || s === 'parse_failed') return 'danger';
  if (s === 'submitted') return 'info';
  if (s === 'in_progress') return 'warn';
  return 'muted';
}
// Human-readable status labels. The assessment is now a SINGLE part, so the old
// internal 'part2_ready' (ready-to-start) shows as "Not started", not "part2 ready".
const STATUS_LABELS = {
  uploaded: 'Uploaded', parsed: 'Parsed', parse_failed: 'Parse failed',
  part2_ready: 'Not started', in_progress: 'In progress', grading: 'Grading…',
  submitted: 'Submitted', evaluated: 'Evaluated', shortlisted: 'Shortlisted', rejected: 'Rejected',
};
function statusLabel(s) { return STATUS_LABELS[s] || (s || '').replace(/_/g, ' '); }

/* ---- Hiring stages after the test (src/lib/pipeline.ts) ---- */
const STAGE_KEYS = ['interview', 'offer', 'hired', 'not_selected', 'withdrew'];
const STAGE_LABELS = { shortlisted: 'Shortlisted', interview: 'Interview', offer: 'Offer', hired: 'Hired', not_selected: 'Not selected', withdrew: 'Withdrew', rejected: 'Rejected' };
const STAGE_PILL = { interview: 'info', offer: 'ok', hired: 'ok', not_selected: 'danger', withdrew: 'muted' };
function sinceText(at) {
  if (!at) return '';
  const d = Math.floor((Date.now() - new Date(String(at).replace(' ', 'T') + (String(at).endsWith('Z') ? '' : 'Z')).getTime()) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? '1 day' : `${d} days`;
}
function localTime(at) {
  if (!at) return '';
  const d = new Date(String(at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(at)) ? '' : 'Z')); // D1 times are UTC
  return isNaN(d) ? String(at) : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function statusCell(c) {
  if (c.status === 'shortlisted' && c.stage) {
    return `<span class="pill ${STAGE_PILL[c.stage] || 'muted'}" title="Shortlisted, then ${escapeHtml(STAGE_LABELS[c.stage])}${c.stageAt ? ` (${sinceText(c.stageAt)})` : ''}">${escapeHtml(STAGE_LABELS[c.stage] || c.stage)}</span>`;
  }
  return `<span class="pill ${statusPill(c.status)}">${escapeHtml(statusLabel(c.status))}</span>`;
}
async function moveStage(id, stage, note) {
  return api(`/api/admin/candidates/${encodeURIComponent(id)}/stage`, { method: 'POST', body: JSON.stringify({ stage, note: note || undefined }) });
}
// Candidate page: the current stage, a way to move it, and the history.
async function loadDetailStage(id) {
  const box = $('detail-stage'); if (!box) return;
  let r; try { r = await api(`/api/admin/candidates/${encodeURIComponent(id)}/stages`); } catch { return; }
  const hist = r.history || [];
  if (r.status !== 'shortlisted' && !hist.length) { box.innerHTML = ''; return; }
  const cur = r.stage || 'shortlisted';
  const canMove = r.status === 'shortlisted' && TEAM_ROLE !== 'interviewer';
  box.innerHTML = `<div class="kv"><span class="k">Hiring stage</span><span>${r.status === 'shortlisted' ? `<span class="pill ${STAGE_PILL[cur] || 'ok'}">${escapeHtml(STAGE_LABELS[cur])}</span>` : '<span class="muted">Not shortlisted</span>'}</span></div>
    ${canMove ? `<div class="stage-move"><select id="stage-to" aria-label="Move to stage">${['shortlisted', ...STAGE_KEYS].map((s) => `<option value="${s}"${s === cur ? ' selected' : ''}>${STAGE_LABELS[s]}</option>`).join('')}</select>
      <input type="text" id="stage-note" maxlength="500" placeholder="Note (optional), e.g. interview on 12 Jan with Priya" />
      <button class="primary sm" id="stage-save" type="button">Move</button><span class="muted" id="stage-status" style="font-size:12.5px"></span></div>` : ''}
    <div id="stage-mail"></div>
    ${hist.length ? `<ol class="stage-log">${hist.map((h) => `<li><strong>${escapeHtml(STAGE_LABELS[h.stage] || h.stage)}</strong> <span class="muted">· ${escapeHtml(h.by || '')} · ${escapeHtml(localTime(h.at))}</span>${h.note ? `<div class="stage-note">${escapeHtml(h.note)}</div>` : ''}</li>`).join('')}</ol>` : ''}`;
  if (IS_MANAGER && r.status === 'shortlisted' && ['interview', 'offer', 'not_selected'].includes(r.stage)) loadStageMail(id).catch(() => {});
  const btn = $('stage-save');
  if (btn) btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const out = await moveStage(id, $('stage-to').value, $('stage-note').value.trim());
      if (out.unchanged) { $('stage-status').textContent = 'Already at that stage.'; btn.disabled = false; return; }
      await loadDetailStage(id);
      refreshCandidates().catch(() => {});
    } catch (err) { $('stage-status').textContent = err.message; btn.disabled = false; }
  });
}
// The email for a candidate's stage (Interview invite, Offer, Not selected), from their page.
async function loadStageMail(id) {
  const box = $('stage-mail'); if (!box) return;
  const r = await api(`/api/admin/candidate-mail/one/${encodeURIComponent(id)}`);
  const kind = r.stage; const k = (r.kinds || []).find((x) => x.kind === kind); if (!k) { box.innerHTML = ''; return; }
  const prev = (r.mail || []).find((m) => m.kind === kind);
  const sent = prev && prev.state === 'sent';
  const field = (f, label, ph) => k.needs.includes(f) ? `<input type="text" id="sm-${f}" maxlength="300" placeholder="${ph}" aria-label="${label}" />` : '';
  box.innerHTML = `<div class="stage-mail"><span class="k">Email: ${escapeHtml(MAIL_LABEL[kind])}</span>
    ${sent ? `<span class="muted" style="font-size:12.5px">Sent ${escapeHtml(new Date(prev.at).toLocaleString())}${prev.sent_by ? ` by ${escapeHtml(prev.sent_by)}` : ''}</span>` : ''}
    <div class="stage-move">${field('when', 'Date and time', 'When, e.g. Mon 12 Jan, 3:00 pm IST')}${field('where', 'Place or meeting link', 'Where, e.g. https://meet.google.com/…')}
      <button class="secondary sm" type="button" id="sm-preview">Preview</button>
      <button class="${sent ? 'secondary' : 'primary'} sm" type="button" id="sm-send" ${r.configured ? '' : 'disabled title="Email is not set up"'}>${sent ? 'Send again' : 'Send'}</button>
      <span class="muted" id="sm-status" style="font-size:12.5px">${r.configured ? '' : 'Email isn\'t set up yet.'}</span></div>
    <pre class="softpre hidden" id="sm-out" style="white-space:pre-wrap"></pre></div>`;
  const body = (extra = {}) => JSON.stringify({ kind, when: $('sm-when') ? $('sm-when').value : undefined, where: $('sm-where') ? $('sm-where').value : undefined, ...extra });
  $('sm-preview').addEventListener('click', async () => {
    try { const p = await api(`/api/admin/candidate-mail/one/${encodeURIComponent(id)}/preview`, { method: 'POST', body: body() }); $('sm-out').textContent = `To: ${p.to}\nSubject: ${p.subject}\n\n${p.text}`; $('sm-out').classList.remove('hidden'); $('sm-status').textContent = ''; }
    catch (err) { $('sm-status').textContent = err.message; }
  });
  $('sm-send').addEventListener('click', async () => {
    if (!confirm(sent ? `Send the ${MAIL_LABEL[kind].toLowerCase()} again?` : `Send the ${MAIL_LABEL[kind].toLowerCase()} to this candidate?`)) return;
    $('sm-send').disabled = true;
    try { await api(`/api/admin/candidate-mail/one/${encodeURIComponent(id)}/send`, { method: 'POST', body: body({ again: !!sent }) }); await loadStageMail(id); $('sm-status').textContent = 'Sent.'; }
    catch (err) { $('sm-status').textContent = err.message; $('sm-send').disabled = false; }
  });
}

// Interview tool (ScreenAI) handoff on the candidate's page (src/lib/interview-tool.ts).
const TOOL_STATUS = { sent: 'Sent', invited: 'Invited', started: 'Interview started', completed: 'Interview done', expired: 'Invite expired', cancelled: 'Cancelled', failed: 'Not sent' };
async function loadDetailTool(id, c) {
  const box = $('detail-tool'); if (!box) return;
  let r; try { r = await api(`/api/admin/candidates/${encodeURIComponent(id)}/interview-tool`); } catch { return; }
  const h = r.handoff;
  if (!r.on && !h) { box.innerHTML = ''; return; }
  const canSend = r.on && IS_MANAGER && c && c.status === 'shortlisted' && !(r.handoff && r.handoff.status === 'completed');
  const sentOk = h && h.status !== 'failed';
  const parts = [];
  if (h) {
    const st = TOOL_STATUS[h.status] || h.status;
    parts.push(`<span class="pill ${h.status === 'completed' ? 'ok' : h.status === 'failed' || h.status === 'expired' || h.status === 'cancelled' ? 'warn' : 'info'}">${escapeHtml(st)}</span>`);
    if (h.score != null) parts.push(`<strong>${num(h.score)}${h.max_score != null ? `<small>/${num(h.max_score)}</small>` : ''}</strong>`);
    if (h.verdict) parts.push(`<span>${escapeHtml(h.verdict)}</span>`);
    if (h.report_url) parts.push(`<a href="${escapeHtml(h.report_url)}" target="_blank" rel="noopener noreferrer">Open the interview report</a>`);
  }
  box.innerHTML = `<div class="kv"><span class="k">Interview tool</span><span class="tool-line">${parts.join(' ') || '<span class="muted">Not sent</span>'}
    ${canSend ? `<button class="secondary sm" id="tool-send" type="button">${sentOk ? 'Send again' : 'Send to the interview tool'}</button>` : ''}</span></div>
    ${h && h.sent_at ? `<p class="muted" style="font-size:12px;margin:-2px 0 6px">Sent by ${escapeHtml(h.sent_by || 'a manager')} · ${escapeHtml(localTime(h.sent_at))}${h.updated_at && h.updated_at !== h.sent_at ? ` · last update ${escapeHtml(localTime(h.updated_at))}` : ''}</p>` : ''}
    ${h && h.last_error ? `<p class="muted" style="font-size:12px;margin:-2px 0 6px;color:var(--danger)">${escapeHtml(h.last_error)}</p>` : ''}
    <span class="muted" id="tool-status" style="font-size:12.5px"></span>`;
  const btn = $('tool-send');
  if (btn) btn.addEventListener('click', async () => {
    if (!confirm(`Send ${c.name || c.email} to the interview tool?\n\nIt receives their name, email, college, resume and Talo marks, and invites them to a video interview. Sending again never makes a second interview.`)) return;
    btn.disabled = true; $('tool-status').textContent = 'Sending…';
    try { await api(`/api/admin/candidates/${encodeURIComponent(id)}/interview-tool/send`, { method: 'POST' }); await loadDetailTool(id, c); loadDetailStage(id); refreshCandidates().catch(() => {}); }
    catch (err) { $('tool-status').textContent = err.message; btn.disabled = false; }
  });
}

// Hiring funnel (src/routes/admin-funnel.ts).
let FUNNEL = null;
async function refreshFunnel() {
  FUNNEL = await api('/api/admin/funnel');
  const f = FUNNEL; const top = f.steps[0].reached || 0;
  const pct = (n, d) => (d ? `${Math.round((n / d) * 100)}%` : '—');
  const days = (k) => { const d = f.daysInStage[k]; return d && d.avg != null ? `${num(d.avg)} days <span class="muted">(${num(d.n)})</span>` : '<span class="muted">—</span>'; };
  $('funnel-body').innerHTML = !f.total ? '<p class="muted" style="margin:0">No candidates yet.</p>' : `
    <div class="funnel">${f.steps.map((s, i) => `<div class="frow">
      <span class="flab">${escapeHtml(s.label)}</span>
      <span class="fbar"><span style="width:${top ? Math.max(1, (s.reached / top) * 100) : 0}%"></span></span>
      <span class="fnum">${num(s.reached)}</span>
      <span class="fpct muted" title="${i ? `Of those at “${escapeHtml(f.steps[i - 1].label)}”` : ''}">${i ? `${pct(s.reached, f.steps[i - 1].reached)} of previous` : ''}</span></div>`).join('')}</div>
    <div class="fmeta">
      <div><span class="k">Rejected after the test</span><strong>${num(f.outcomes.rejected)}</strong></div>
      <div><span class="k">Not selected after shortlist</span><strong>${num(f.outcomes.not_selected)}</strong></div>
      <div><span class="k">Withdrew</span><strong>${num(f.outcomes.withdrew)}</strong></div>
      <div><span class="k">Average time shortlisted</span><strong>${days('shortlisted')}</strong></div>
      <div><span class="k">… in interview</span><strong>${days('interview')}</strong></div>
      <div><span class="k">… at offer</span><strong>${days('offer')}</strong></div>
    </div>
    <p class="muted" style="font-size:12px;margin:10px 0 0">Each step counts everyone who got at least that far (a hire also counts as shortlisted). Time in a stage runs from entering it to the next move, or to now. Candidates are deleted after the retention period, so this covers the current drive.</p>`;
  const t = $('funnel-colleges');
  t.querySelector('thead').innerHTML = `<tr><th>College</th>${f.steps.map((s) => `<th>${escapeHtml(s.label)}</th>`).join('')}<th>Shortlisted of submitted</th></tr>`;
  t.querySelector('tbody').innerHTML = f.colleges.map((c) => `<tr><td>${escapeHtml(c.college)}</td>${c.reached.map((n) => `<td>${num(n)}</td>`).join('')}<td>${pct(c.reached[3], c.reached[2])}</td></tr>`).join('') || `<tr><td colspan="${f.steps.length + 2}" class="empty">No candidates yet.</td></tr>`;
}
if ($('funnel-csv')) $('funnel-csv').addEventListener('click', () => {
  if (!FUNNEL) return;
  const q = (v) => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = [['College', ...FUNNEL.steps.map((s) => s.label)], ...FUNNEL.colleges.map((c) => [c.college, ...c.reached]), ['All', ...FUNNEL.steps.map((s) => s.reached)]];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.map((r) => r.map(q).join(',')).join('\n') + '\n'], { type: 'text/csv' }));
  a.download = `talo-funnel-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// Bulk actions (src/routes/admin-bulk.ts): select candidates, then Shortlist, Reject or
// Move to a stage in one go. The selection survives refreshes and filter changes.
const SELECTED = new Set();
function shownCandidates() { return applyFilterSort(allCandidates || []); }
function syncSelection() {
  const ids = new Set((allCandidates || []).map((c) => c.id));
  for (const id of [...SELECTED]) if (!ids.has(id)) SELECTED.delete(id);
  const n = SELECTED.size, bar = $('bulk-bar'); if (!bar) return;
  $('bulk-count').textContent = n ? `${n} selected` : 'Select candidates with the boxes, or';
  $('bulk-top').hidden = !!n; $('bulk-acts').hidden = !n;
  const shown = shownCandidates();
  const all = $('sel-all');
  if (all) { const k = shown.filter((c) => SELECTED.has(c.id)).length; all.checked = !!shown.length && k === shown.length; all.indeterminate = k > 0 && k < shown.length; }
  const st = $('bulk-stage');
  if (st && st.options.length === 1) st.insertAdjacentHTML('beforeend', ['shortlisted', ...STAGE_KEYS].map((s) => `<option value="${s}">${STAGE_LABELS[s]}</option>`).join(''));
}
function namesOf(ids) {
  const by = new Map((allCandidates || []).map((c) => [c.id, c.name || c.email || c.id]));
  const names = ids.map((id) => by.get(id) || id);
  return names.slice(0, 12).join('\n') + (names.length > 12 ? `\n…and ${names.length - 12} more` : '');
}
async function runBulk(body, verb) {
  const ids = [...SELECTED];
  if (!ids.length) return;
  if (!confirm(`${verb} these ${ids.length} candidate(s)?\n\n${namesOf(ids)}`)) return;
  const st = $('bulk-status'); st.textContent = 'Working…';
  try {
    const r = await api('/api/admin/candidates/bulk', { method: 'POST', body: JSON.stringify({ ...body, ids }) });
    const parts = [`${r.changed} changed`];
    if (r.already) parts.push(`${r.already} already there`);
    if (r.skipped) parts.push(`${r.skipped} skipped (${body.action === 'stage' ? 'not shortlisted' : 'not graded yet, or revoked'})`);
    st.textContent = parts.join(' · ') + (body.action === 'shortlist' && r.changed ? '. Interview guides are written from each candidate’s page.' : '.');
    SELECTED.clear();
    await refreshCandidates();
  } catch (err) { st.textContent = err.message; }
}
if ($('bulk-bar')) {
  document.querySelector('#candidate-table tbody').addEventListener('change', (e) => {
    const box = e.target.closest('[data-sel]'); if (!box) return;
    if (box.checked) SELECTED.add(box.dataset.sel); else SELECTED.delete(box.dataset.sel);
    box.closest('tr').classList.toggle('selrow', box.checked);
    $('bulk-status').textContent = ''; syncSelection();
  });
  $('sel-all').addEventListener('change', (e) => {
    for (const c of shownCandidates()) { if (e.target.checked) SELECTED.add(c.id); else SELECTED.delete(c.id); }
    renderCandidateTable();
  });
  $('bulk-top-btn').addEventListener('click', () => {
    const n = Math.max(1, Math.min(200, Number($('bulk-top-n').value) || 10));
    const graded = shownCandidates().filter((c) => c.part1.graded || c.part2.graded || c.manualTotal != null)
      .sort((a, b) => (b.totalAwarded || 0) - (a.totalAwarded || 0)).slice(0, n);
    SELECTED.clear(); graded.forEach((c) => SELECTED.add(c.id));
    $('bulk-status').textContent = graded.length < n ? `Only ${graded.length} graded candidate(s) in this view.` : '';
    renderCandidateTable();
  });
  $('bulk-clear').addEventListener('click', () => { SELECTED.clear(); $('bulk-status').textContent = ''; renderCandidateTable(); });
  $('bulk-shortlist').addEventListener('click', () => runBulk({ action: 'shortlist' }, 'Shortlist'));
  $('bulk-reject').addEventListener('click', () => runBulk({ action: 'reject' }, 'Reject'));
  $('bulk-stage').addEventListener('change', (e) => {
    const s = e.target.value; e.target.value = '';
    if (s) runBulk({ action: 'stage', stage: s }, `Move to ${STAGE_LABELS[s]}:`);
  });
}

// Interview slots (Overview) and booking links (candidate page). src/lib/booking.ts.
let SLOTS = null;
const slotWhen = (iso, min) => `${new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })} · ${num(min)} min`;
async function loadSlots() {
  const box = $('slot-list'); if (!box) return;
  try { SLOTS = await api('/api/admin/slots'); } catch { return; }
  const upcoming = SLOTS.slots.filter((s) => Date.parse(s.starts_at) > Date.now() - 3600_000);
  box.innerHTML = upcoming.length ? `<div class="table-wrap"><table class="mini"><thead><tr><th>When</th><th>Interviewer</th><th>Place</th><th>Booked by</th><th></th></tr></thead><tbody>${upcoming.map((s) => `<tr>
      <td>${escapeHtml(slotWhen(s.starts_at, s.minutes))}</td><td>${escapeHtml(s.interviewer || '—')}</td>
      <td>${s.place ? (/^https:\/\//i.test(s.place) ? `<a href="${escapeHtml(s.place)}" target="_blank" rel="noopener noreferrer">link</a>` : escapeHtml(s.place)) : '—'}</td>
      <td>${s.candidate_id ? `<button class="linkish" type="button" data-slot-view="${escapeHtml(s.candidate_id)}">${escapeHtml(s.candidate_name || s.candidate_email || s.candidate_id)}</button>` : '<span class="muted">free</span>'}</td>
      <td>${IS_MANAGER ? `<button class="ghost sm" type="button" data-slot-del="${escapeHtml(s.id)}">Remove</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="muted" style="margin:0;font-size:13px">No upcoming slots.</p>';
}
if ($('slot-add')) {
  $('slot-add').addEventListener('click', async () => {
    const st = $('slot-status'), v = $('slot-start').value;
    if (!v) { st.textContent = 'Pick when the first slot starts.'; return; }
    try {
      const r = await api('/api/admin/slots', { method: 'POST', body: JSON.stringify({ startsAt: new Date(v).toISOString(), minutes: Number($('slot-min').value), count: Number($('slot-count').value), interviewer: $('slot-who').value, place: $('slot-place').value }) });
      st.textContent = `Added ${r.added} slot${r.added === 1 ? '' : 's'}.`; loadSlots();
    } catch (err) { st.textContent = err.message; }
  });
  $('slot-list').addEventListener('click', async (e) => {
    const v = e.target.closest('[data-slot-view]'); if (v) { showDetail(v.dataset.slotView); return; }
    const d = e.target.closest('[data-slot-del]'); if (!d) return;
    if (!confirm('Remove this slot? If someone booked it, they are told by email (if set up) and can pick another time.')) return;
    try { await api(`/api/admin/slots/${encodeURIComponent(d.dataset.slotDel)}`, { method: 'DELETE' }); loadSlots(); } catch (err) { alert(err.message); }
  });
}
// Feedback for the candidate after results (lib/feedback.ts): written by AI from their
// graded answers, editable, shared through a private link. Never marks.
async function loadDetailFeedback(id, c) {
  const box = $('detail-feedback'); if (!box) return;
  if (!c || !['evaluated', 'shortlisted', 'rejected'].includes(c.status)) { box.innerHTML = ''; return; }
  let d;
  try { d = await api(`/api/admin/candidates/${encodeURIComponent(id)}/feedback`); } catch { box.innerHTML = ''; return; }
  const r = d.report;
  const lines = (a) => escapeHtml((a || []).join('\n'));
  const meta = r ? `Written ${new Date(d.writtenAt).toLocaleString()}${d.editedAt ? ` · edited by ${escapeHtml(d.editedBy || '')}` : ''}${d.sentAt ? ` · emailed ${new Date(d.sentAt).toLocaleDateString()}` : ''}` : '';
  const levels = r && r.sections && r.sections.length ? `<div class="fb-levels">${r.sections.map((s) => `<span class="pill muted">${escapeHtml(s.name)}: ${escapeHtml(s.level)}</span>`).join(' ')}</div>` : '';
  if (!IS_MANAGER) {
    box.innerHTML = r ? `<div class="fb-box"><div class="kv"><span class="k">Feedback</span><span>${escapeHtml(r.summary)}</span></div>${levels}</div>` : '';
    return;
  }
  box.innerHTML = `<div class="fb-box"><div class="kv"><span class="k">Feedback</span><span class="tool-line">
      <button class="secondary sm" type="button" id="fb-write">${r ? 'Write again' : 'Write feedback'}</button>
      ${r ? `<button class="secondary sm" type="button" id="fb-copy">Copy link</button>${d.email ? '<button class="secondary sm" type="button" id="fb-send">Email link</button>' : ''}<button class="secondary sm" type="button" id="fb-del">Remove</button>` : ''}
      <span class="muted" id="fb-status" style="font-size:12px">${r ? meta : 'AI writes a summary, what went well and what to work on from their graded answers. You can edit it before sharing; it never shows marks or answers.'}</span></span></div>
    ${r ? `${levels}<label class="fb-field">Summary<textarea id="fb-summary" rows="3">${escapeHtml(r.summary)}</textarea></label>
    <div class="fb-cols"><label class="fb-field">What went well (one per line)<textarea id="fb-strengths" rows="4">${lines(r.strengths)}</textarea></label>
    <label class="fb-field">What to work on (one per line)<textarea id="fb-improve" rows="4">${lines(r.improve)}</textarea></label></div>
    <button class="secondary sm" type="button" id="fb-save">Save changes</button>` : ''}</div>`;
  const st = () => $('fb-status');
  const act = async (fn) => { try { await fn(); } catch (e) { st().textContent = e.message; } };
  $('fb-write').addEventListener('click', () => act(async () => {
    if (r && !confirm('Write the feedback again? Your edits will be replaced.')) return;
    st().textContent = 'Writing…'; $('fb-write').disabled = true;
    try { await api(`/api/admin/candidates/${encodeURIComponent(id)}/feedback`, { method: 'POST', body: '{}' }); } finally { $('fb-write').disabled = false; }
    loadDetailFeedback(id, c);
  }));
  if (!r) return;
  const link = async (send) => {
    const x = await api(`/api/admin/candidates/${encodeURIComponent(id)}/feedback/link`, { method: 'POST', body: JSON.stringify({ send }) });
    if (send) st().textContent = x.emailed ? 'Emailed.' : 'The email could not be sent; copy the link instead.';
    else { try { await navigator.clipboard.writeText(x.link); st().textContent = `Copied. Works until ${new Date(x.expiresAt).toLocaleDateString()}.`; } catch { st().textContent = x.link; } }
  };
  $('fb-copy').addEventListener('click', () => act(() => link(false)));
  if ($('fb-send')) $('fb-send').addEventListener('click', () => act(async () => { if (confirm('Email the feedback link to the candidate?')) await link(true); }));
  $('fb-del').addEventListener('click', () => act(async () => {
    if (!confirm('Remove this feedback? Links already shared stop working.')) return;
    await api(`/api/admin/candidates/${encodeURIComponent(id)}/feedback`, { method: 'DELETE' }); loadDetailFeedback(id, c);
  }));
  $('fb-save').addEventListener('click', () => act(async () => {
    await api(`/api/admin/candidates/${encodeURIComponent(id)}/feedback`, { method: 'PUT', body: JSON.stringify({ summary: $('fb-summary').value, strengths: $('fb-strengths').value, improve: $('fb-improve').value }) });
    st().textContent = 'Saved.';
  }));
}
if ($('feedback-all-btn')) $('feedback-all-btn').addEventListener('click', async () => {
  const btn = $('feedback-all-btn'), st = $('feedback-all-status');
  if (!confirm('Write feedback for every graded candidate (Evaluated, Shortlisted or Rejected) who has none yet? Nothing is sent to candidates; you share each one from their page.')) return;
  btn.disabled = true; let done = 0, failed = 0; const tried = new Set();
  try {
    for (;;) {
      const { ids, left } = await api('/api/admin/feedback/pending');
      const fresh = (ids || []).filter((x) => !tried.has(x));
      if (!fresh.length) { st.textContent = `Done: ${done} written${failed ? `, ${failed} failed` : ''}.${left - failed > 0 ? ` ${left - failed} more can't have feedback yet (answers still to grade, or nothing graded).` : ''}`; break; }
      fresh.forEach((x) => tried.add(x));
      let next = 0;
      await Promise.all(Array.from({ length: 2 }, async () => {
        while (next < fresh.length) {
          const x = fresh[next++];
          try { await api(`/api/admin/candidates/${encodeURIComponent(x)}/feedback`, { method: 'POST', body: '{}' }); done++; } catch { failed++; }
          st.textContent = `Writing feedback… ${done} done${failed ? `, ${failed} failed` : ''}.`;
        }
      }));
    }
  } catch (e) { st.textContent = e.message; }
  finally { btn.disabled = false; }
});

// Typing replay (lib/replay.ts): rebuilds the answer edit by edit, with a slider and Play.
// Edits that add a lot of text at once (more than 80 characters) are marked: Part 1
// blocks pasting, so they usually mean something worth a look.
function replaySteps(text, answer) {
  const seen = new Set(), edits = [];
  for (const line of String(text || '').split('\n')) {
    if (!line) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const k = `${e[0]}:${e[1]}`; if (seen.has(k)) continue; seen.add(k);
    edits.push({ page: e[0], t: Number(e[2]) || 0, s: e[3], d: e[4], ins: String(e[5] || '') });
  }
  const pages = [...new Set(edits.map((x) => x.page))];
  let cur = '';
  const steps = [{ text: '', t: 0, page: 0, big: false }];
  for (const x of edits) {
    const s = Math.min(Math.max(0, x.s), cur.length);
    cur = cur.slice(0, s) + x.ins + cur.slice(Math.min(cur.length, s + x.d));
    steps.push({ text: cur, t: x.t, page: pages.indexOf(x.page), big: x.ins.length > 80, s, n: x.ins.length });
  }
  return { steps, pages: pages.length, matches: cur === String(answer || ''), big: steps.filter((x) => x.big).length };
}
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('[data-replay]'); if (!b || !CURRENT_DETAIL) return;
  const [rpart, ri] = b.dataset.replay.split(':');
  const a = (CURRENT_DETAIL[rpart === 'part2' ? 'part2Answers' : 'part1Answers'] || [])[Number(ri)]; const out = $(`replay-${rpart}-${ri}`);
  if (!a || !out) return;
  if (out.dataset.open) { out.innerHTML = ''; delete out.dataset.open; b.textContent = 'Typing replay'; return; }
  b.disabled = true;
  try {
    const r = await api(`/api/admin/candidates/${encodeURIComponent(CURRENT_DETAIL.candidate.id)}/replay?q=${encodeURIComponent(a.question_id)}${rpart === 'part2' ? '&part=2' : ''}`);
    const R = replaySteps(r.replay, r.answer);
    const last = R.steps.length - 1;
    const mmss = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    out.dataset.open = '1'; b.textContent = 'Close replay';
    out.innerHTML = `<div class="replay">
      <div class="replay-bar"><button class="secondary sm" type="button" data-rplay>Play</button>
        <input type="range" min="0" max="${last}" value="${last}" data-rpos aria-label="Replay position" />
        <span class="muted" data-rlabel></span></div>
      <p class="muted" style="font-size:12px;margin:4px 0">${last} edit${last === 1 ? '' : 's'}${R.pages > 1 ? ` over ${R.pages} page loads` : ''}${R.big ? ` · <span class="rbig">${R.big} large insert${R.big === 1 ? '' : 's'}</span> (over 80 characters at once, marked on the slider)` : ''} · ${R.matches ? 'ends with the saved answer' : 'partial: the end differs from the saved answer (some edits were not recorded)'}</p>
      <div class="replay-marks">${R.steps.map((x, i) => (x.big ? `<span style="left:${(i / Math.max(1, last)) * 100}%"></span>` : '')).join('')}</div>
      <pre class="softpre replay-text" data-rtext></pre></div>`;
    const pos = out.querySelector('[data-rpos]'), txt = out.querySelector('[data-rtext]'), lab = out.querySelector('[data-rlabel]'), play = out.querySelector('[data-rplay]');
    const show = (i) => {
      const st = R.steps[i];
      txt.innerHTML = st.big ? `${escapeHtml(st.text.slice(0, st.s))}<mark>${escapeHtml(st.text.slice(st.s, st.s + st.n))}</mark>${escapeHtml(st.text.slice(st.s + st.n))}` : escapeHtml(st.text) || '<span class="muted">(empty)</span>';
      lab.textContent = `edit ${i} of ${last} · ${mmss(st.t)}${R.pages > 1 ? ` (page load ${st.page + 1})` : ''}`;
    };
    let timer = null;
    pos.addEventListener('input', () => show(Number(pos.value)));
    play.addEventListener('click', () => {
      if (timer) { clearInterval(timer); timer = null; play.textContent = 'Play'; return; }
      if (Number(pos.value) >= last) pos.value = 0;
      play.textContent = 'Pause';
      timer = setInterval(() => {
        if (!document.body.contains(pos)) { clearInterval(timer); return; }
        const n = Number(pos.value) + 1; pos.value = n; show(n);
        if (n >= last) { clearInterval(timer); timer = null; play.textContent = 'Play'; }
      }, 150);
    });
    show(last);
  } catch (err) { out.innerHTML = `<div class="notice warn">${escapeHtml(err.message)}</div>`; }
  finally { b.disabled = false; }
});

// Panel report: one printable page per candidate for the interview panel (staff only),
// built here from the candidate's page data and printed or saved as PDF by the browser.
function panelReportHtml(d) {
  const c = d.candidate || {}, at = d.attempt || {};
  const row = (allCandidates || []).find((x) => x.id === c.id) || {};
  const e = escapeHtml;
  const mark = (a) => (a.manual_score != null ? a.manual_score : a.ai_score);
  const maxOf = (a) => (a.max_marks != null ? a.max_marks : a.question_marks);
  const qRows = (list, part) => list.map((a, i) => `<tr><td>${part}${i + 1}</td><td>${e(a.category || (part === 'P2-' ? 'open book' : ''))}${a.code_lang && a.category === 'dsa' ? ` (${e(a.code_lang)})` : ''}</td>
    <td class="q">${e(String(a.prompt || '').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').slice(0, 110))}</td>
    <td class="n">${mark(a) != null ? `${num(mark(a))} / ${num(maxOf(a))}` : (String(a.answer_text || '').trim() ? 'not graded' : 'blank')}${a.manual_score != null ? ' *' : ''}</td>
    <td class="n">${a.tests_total ? `${num(a.tests_passed)}/${num(a.tests_total)}` : ''}</td><td class="n">${a.code_quality != null ? `${num(a.code_quality)}/5` : ''}</td></tr>`).join('');
  let pastes = 0;
  try { pastes = (JSON.parse(at.part2_tab_switch_log || '[]') || []).filter((x) => x && x.type === 'paste').length; } catch { /* none */ }
  const slot = SLOTS && SLOTS.slots ? SLOTS.slots.find((s) => s.candidate_id === c.id) : null;
  const total = c.manual_total != null ? c.manual_total : row.aiTotal;
  const iq = d.interviewQuestions || [];
  return `<!doctype html><html><head><meta charset="utf-8"><title>Panel report: ${e(c.name || c.email || '')}</title><style>
    body{font:12.5px/1.45 -apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#111;margin:28px;max-width:780px}
    h1{font-size:20px;margin:0 0 2px}h2{font-size:14px;margin:18px 0 6px;border-bottom:1px solid #ddd;padding-bottom:3px}
    .meta{color:#555;margin:0 0 10px}.kv{display:grid;grid-template-columns:150px 1fr;gap:3px 10px}.kv b{font-weight:600;color:#444}
    table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:4px 6px;border-bottom:1px solid #eee;vertical-align:top}th{font-size:11px;color:#666;text-transform:uppercase;letter-spacing:.03em}
    td.n{white-space:nowrap;text-align:right}td.q{color:#333}.muted{color:#666}ol{padding-left:18px;margin:4px 0}li{margin:0 0 8px}.ma{color:#444;font-size:12px;margin-top:2px}
    .foot{margin-top:18px;color:#777;font-size:11px}@media print{body{margin:12mm}a{color:inherit}}
  </style></head><body>
    <h1>${e(c.name || '(no name)')}</h1>
    <p class="meta">${e(c.college || 'No college')} · ${e(c.email || '')} · Talo panel report, ${e(new Date().toLocaleDateString())}</p>
    <div class="kv">
      <b>Status</b><span>${e(statusLabel(c.status))}${c.stage ? ` · stage: ${e(c.stage)}` : ''}</span>
      <b>Total</b><span>${row.totalMax ? `${num(total)} / ${num(row.totalMax)}${c.manual_total != null ? ' (set by a manager)' : ''}` : 'not graded yet'}</span>
      <b>Skills (resume)</b><span>${e((c.skills || []).slice(0, 15).join(', ') || '—')}</span>
      ${slot ? `<b>Interview</b><span>${e(slotWhen(slot.starts_at, slot.minutes))}${slot.interviewer ? ` with ${e(slot.interviewer)}` : ''}</span>` : ''}
    </div>
    <h2>Marks by question</h2>
    <table><thead><tr><th>#</th><th>Type</th><th>Question</th><th>Marks</th><th>Hidden tests</th><th>Quality</th></tr></thead>
      <tbody>${qRows(d.part1Answers || [], 'Q')}${qRows(d.part2Answers || [], 'P2-')}</tbody></table>
    <p class="muted">* changed by a manager. Hidden tests and quality come from running and reading the code in a staff browser.</p>
    <h2>Integrity</h2>
    <div class="kv">
      <b>Left the test</b><span>${num(at.part1_tab_switch_count || 0)} time(s) in Part 1${at.part2_started_at ? `, ${num(at.part2_tab_switch_count || 0)} in Part 2` : ''}</span>
      ${at.part2_started_at ? `<b>Pastes (open book)</b><span>${num(pastes)}</span>` : ''}
      <b>Access</b><span>${c.access_revoked ? 'revoked' : 'normal'}</span>
    </div>
    ${iq.length ? `<h2>Interview guide</h2><ol>${iq.map((q) => `<li><b>${e(q.question)}</b>${q.based_on ? ` <span class="muted">(${e(q.based_on)})</span>` : ''}${q.model_answer ? `<div class="ma">Strong answer: ${e(q.model_answer)}</div>` : ''}${q.follow_up ? `<div class="ma">Follow-up: ${e(q.follow_up)}</div>` : ''}</li>`).join('')}</ol>` : ''}
    <p class="foot">For the hiring panel only: it holds marks and model answers. Don't share it with the candidate.</p>
  </body></html>`;
}
document.addEventListener('click', (ev) => {
  if (!ev.target.closest('#panel-report-btn') || !CURRENT_DETAIL) return;
  const w = window.open('', '_blank');
  if (!w) { alert('Allow pop-ups for this site to open the report.'); return; }
  w.document.open(); w.document.write(panelReportHtml(CURRENT_DETAIL)); w.document.close();
  setTimeout(() => { try { w.focus(); w.print(); } catch { /* the user can print from the menu */ } }, 300);
});

// Extra time (e.g. an accessibility need): a percentage added to every part's clock
// when the candidate starts it. See lib/schedule.ts.
function renderDetailExtra(id, c) {
  const box = $('detail-extra'); if (!box || !c) return;
  const pct = Number(c.extra_time_pct) || 0;
  if (!IS_MANAGER) { box.innerHTML = pct ? `<div class="kv"><span class="k">Extra time</span><span>+${pct}% on every part</span></div>` : ''; return; }
  const opts = [0, 10, 25, 33, 50, 100];
  if (!opts.includes(pct)) opts.push(pct);
  box.innerHTML = `<div class="kv extra-row"><span class="k">Extra time</span><span class="tool-line"><select id="extra-pct" class="sm-select" aria-label="Extra time">${opts.sort((a, b) => a - b).map((p) => `<option value="${p}"${p === pct ? ' selected' : ''}>${p ? `+${p}%` : 'None'}</option>`).join('')}</select><button class="secondary sm" type="button" id="extra-save">Save</button><span class="muted" id="extra-status" style="font-size:12px"></span></span></div>`;
  $('extra-save').addEventListener('click', async () => {
    const st = $('extra-status');
    try {
      const r = await api(`/api/admin/candidates/${encodeURIComponent(id)}/extra-time`, { method: 'POST', body: JSON.stringify({ pct: Number($('extra-pct').value) }) });
      c.extra_time_pct = r.pct;
      st.textContent = r.running ? 'Saved. It applies to parts they start from now on; for the part they are in, use +5 / +10 in the Test room.' : 'Saved. It applies when they start.';
    } catch (e) { st.textContent = e.message; }
  });
}
async function loadDetailBooking(id, c) {
  const box = $('detail-booking'); if (!box) return;
  if (!c || c.status !== 'shortlisted') { box.innerHTML = ''; return; }
  if (!SLOTS) await loadSlots();
  const mine = SLOTS && SLOTS.slots.find((s) => s.candidate_id === id);
  box.innerHTML = `<div class="kv"><span class="k">Interview time</span><span class="tool-line">${mine ? `<strong>${escapeHtml(slotWhen(mine.starts_at, mine.minutes))}</strong>${mine.interviewer ? ` <span class="muted">with ${escapeHtml(mine.interviewer)}</span>` : ''}` : '<span class="muted">Not booked</span>'}
    ${IS_MANAGER ? `<button class="secondary sm" type="button" id="booking-copy">Copy booking link</button>${SLOTS && SLOTS.email ? '<button class="secondary sm" type="button" id="booking-send">Email booking link</button>' : ''}` : ''}</span></div>
    <p class="muted" id="booking-status" style="font-size:12px;margin:-2px 0 6px"></p>`;
  const make = async (send) => {
    const st = $('booking-status');
    try {
      const r = await api(`/api/admin/candidates/${encodeURIComponent(id)}/booking-link`, { method: 'POST', body: JSON.stringify({ send }) });
      if (!send) { try { await navigator.clipboard.writeText(r.link); st.textContent = `Copied. Works until ${new Date(r.expiresAt).toLocaleDateString()}.`; } catch { st.textContent = r.link; } }
      else st.textContent = r.emailed ? 'Emailed.' : 'The email could not be sent; copy the link instead.';
    } catch (err) { st.textContent = err.message; }
  };
  if ($('booking-copy')) $('booking-copy').addEventListener('click', () => make(false));
  if ($('booking-send')) $('booking-send').addEventListener('click', () => make(true));
}

// Hiring board: shortlisted candidates in columns by stage (follows the College filter).
let boardView = false;
const BOARD_COLS = [['shortlisted', 'Shortlisted'], ['interview', 'Interview'], ['offer', 'Offer'], ['hired', 'Hired'], ['closed', 'Closed']];
function renderBoard() {
  const el = $('pipeline-board'); if (!el) return;
  const list = (allCandidates || []).filter((c) => c.status === 'shortlisted' && matchesCollege(c, filterCollege));
  const colOf = (c) => (!c.stage ? 'shortlisted' : c.stage === 'not_selected' || c.stage === 'withdrew' ? 'closed' : c.stage);
  const canMove = TEAM_ROLE !== 'interviewer';
  el.innerHTML = BOARD_COLS.map(([key, label]) => {
    const cards = list.filter((c) => colOf(c) === key).sort((a, b) => (b.totalAwarded || 0) - (a.totalAwarded || 0));
    return `<section class="bcol" data-col="${key}"><h3>${escapeHtml(label)} <span class="fchip-n">${cards.length}</span></h3>${cards.map((c) => `
      <article class="bcard">
        <button class="bname" type="button" data-view="${c.id}">${escapeHtml(c.name || c.email || '(unparsed)')}</button>
        <div class="bmeta">${escapeHtml(c.college || 'Unassigned')} · ${num(c.totalAwarded)}/${num(c.totalMax)}${c.stageAt ? ` · ${escapeHtml(sinceText(c.stageAt))}` : ''}${c.stage === 'not_selected' || c.stage === 'withdrew' ? ` · ${escapeHtml(STAGE_LABELS[c.stage])}` : ''}</div>
        ${canMove ? `<select class="bmove" data-move="${c.id}" aria-label="Move ${escapeHtml(c.name || '')}"><option value="">Move to…</option>${['shortlisted', ...STAGE_KEYS].filter((s) => s !== (c.stage || 'shortlisted')).map((s) => `<option value="${s}">${STAGE_LABELS[s]}</option>`).join('')}</select>` : ''}
      </article>`).join('') || '<p class="muted bempty">None</p>'}</section>`;
  }).join('');
  if (!list.length) el.insertAdjacentHTML('afterbegin', '<p class="muted" style="grid-column:1/-1;margin:0">No shortlisted candidates yet. Shortlist candidates from the list after grading; they appear here.</p>');
}
function setBoardView(on) {
  boardView = on;
  $('pipeline-board').hidden = !on; $('candidate-table-wrap').hidden = on;
  $('view-board').classList.toggle('on', on); $('view-list').classList.toggle('on', !on);
  $('view-board').setAttribute('aria-pressed', String(on)); $('view-list').setAttribute('aria-pressed', String(!on));
  const fs = document.querySelector('#filter-status')?.closest('.fgroup'); if (fs) fs.hidden = on;
  if (on) renderBoard();
}
if ($('view-board')) {
  $('view-board').addEventListener('click', () => setBoardView(true));
  $('view-list').addEventListener('click', () => setBoardView(false));
  $('pipeline-board').addEventListener('change', async (e) => {
    const s = e.target.closest('[data-move]'); if (!s || !s.value) return;
    s.disabled = true;
    try { await moveStage(s.dataset.move, s.value); await refreshCandidates(); }
    catch (err) { alert(err.message); s.disabled = false; s.value = ''; }
  });
  $('pipeline-board').addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b) showDetail(b.dataset.view); });
}

// The language of a Part 1 answer: SQL / Python questions have theirs; a DSA answer is in
// the language the candidate picked (older answers, from before the picker: Python).
function answerLangOf(a) {
  if (a.category === 'sql') return 'sql';
  if (a.category === 'python') return 'python';
  if (a.category === 'dsa') return a.code_lang || 'python';
  return null;
}
// A candidate's answer; SQL and Python answers highlighted like the candidate's editor saw them.
function answerPre(a, part) {
  const text = a.answer_text || '';
  const lang = !IS_DOCS && part === 'part1' && text && window.TaloCodeEditor ? answerLangOf(a) : null;
  return lang ? `<pre class="softpre codepre">${window.TaloCodeEditor.highlight(text, lang)}</pre>` : `<pre class="softpre">${escapeHtml(text || '(no answer)')}</pre>`;
}
function countWordsAdmin(t) { const w = (t || '').trim(); return w ? w.split(/\s+/).length : 0; }
// Writers site: Part 1 and Part 2 answers, each with its integrity notes.
function docsAnswerSections(data, answerBlockFor, pasteCount, pasteMax) {
  const at = data.attempt || {};
  const sum = (rows) => rows.reduce((s, a) => s + (effScore(a) ?? 0), 0);
  const max = (rows) => rows.reduce((s, a) => s + (Number(a.max_marks) || 0), 0);
  const head = (label, rows) => rows.some((a) => effScore(a) != null) ? `${label} <span class="pill ok" style="margin-left:6px">${num(sum(rows))}/${num(max(rows))}</span>` : label;
  return `<div class="detail-block"><h3>${head('Part 1 — closed book', data.part1Answers)}</h3>${data.part1Answers.map(answerBlockFor('part1')).join('') || '<p class="muted">Not started yet.</p>'}
      <p class="muted" style="margin-top:4px">Left the test (full-screen exit / tab switch): <strong>${num(at.part1_tab_switch_count ?? 0)}</strong></p></div>
    <div class="detail-block"><h3>${head('Part 2 — open book', data.part2Answers)}</h3>${data.part2Answers.map(answerBlockFor('part2')).join('') || '<p class="muted">Not started yet.</p>'}
      <p class="muted" style="margin-top:4px">Tab switches: <strong>${num(at.part2_tab_switch_count ?? 0)}</strong> · Pastes: <strong>${num(pasteCount)}</strong>${pasteCount ? ` (largest ${num(pasteMax)} characters)` : ''} — allowed in Part 2, shown for context.</p></div>`;
}

// Manual marks: the manager's mark counts instead of the AI's when there is one.
function effScore(a) { return a.manual_score != null ? Number(a.manual_score) : a.ai_score != null ? Number(a.ai_score) : null; }
function answerMax(a) { return Number(a.scored_at || a.manual_score != null ? a.max_marks : a.question_marks) || Number(a.max_marks) || 0; }
function scorePill(a) {
  const e = effScore(a);
  if (e == null) return '<span style="margin-left:auto" class="pill muted">not graded</span>';
  const tip = a.manual_score != null ? `Changed by ${a.manual_by || 'a manager'}${a.ai_score != null ? ` · AI gave ${num(a.ai_score)}` : ''}` : 'AI marks';
  return `<span style="margin-left:auto" class="pill ok" title="${escapeHtml(tip)}">${num(e)}/${num(answerMax(a))}${a.manual_score != null ? ' · edited' : ''}</span>`;
}
// The "Change marks" row under an answer (managers, once that part is submitted).
function marksEditor(a, part, canEdit) {
  const note = a.manual_score != null
    ? `<p class="manual-note"><strong>Marks changed</strong> by ${escapeHtml(a.manual_by || 'a manager')}${a.manual_at ? ` on ${escapeHtml(String(a.manual_at).slice(0, 10))}` : ''}: ${num(a.ai_score ?? 0)} (AI) → <strong>${num(a.manual_score)}</strong>${a.manual_reason ? ` · “${escapeHtml(a.manual_reason)}”` : ''}</p>`
    : '';
  if (!canEdit || !a.question_id) return note;
  const key = `${part}-${a.question_id}`;
  return `${note}<details class="mk-edit"><summary>${a.manual_score != null ? 'Change marks again' : 'Change marks'}</summary>
    <div class="mk-row">
      <div><label class="field" for="mk-score-${key}">Marks (0–${num(answerMax(a))})</label><input type="number" id="mk-score-${key}" min="0" max="${answerMax(a)}" step="0.25" value="${effScore(a) ?? ''}" style="width:110px" /></div>
      <div style="flex:1;min-width:200px"><label class="field" for="mk-reason-${key}">Reason (optional)</label><input type="text" id="mk-reason-${key}" maxlength="300" value="${escapeHtml(a.manual_reason || '')}" placeholder="e.g. answer is correct, AI missed the second query" /></div>
      <button class="primary sm" data-mk-save="${key}" data-part="${part}" data-qid="${escapeHtml(a.question_id)}">Save marks</button>
      ${a.manual_score != null ? `<button class="secondary sm" data-mk-clear="${key}" data-part="${part}" data-qid="${escapeHtml(a.question_id)}">Use AI marks</button>` : ''}
      <span class="muted" id="mk-status-${key}" style="font-size:12.5px"></span>
    </div></details>`;
}

let CURRENT_DETAIL = null;
async function showDetail(id) {
  const data = await api(`/api/admin/candidates/${id}`);
  CURRENT_DETAIL = data;
  setTimeout(() => { loadDetailPhotos(id); loadDetailStage(id); loadDetailTool(id, data.candidate); loadDetailBooking(id, data.candidate); renderDetailExtra(id, data.candidate); loadDetailFeedback(id, data.candidate); }, 0); // after the page below is drawn
  showView('overview');
  $('detail-section').classList.remove('hidden');
  $('detail-section').scrollIntoView({ behavior: 'smooth' });
  const c = data.candidate;
  // Paste activity in Part 2 (open-book): a wholesale paste is a sign of a
  // pasted/AI answer and is penalized in grading — surface it to the admin too.
  let pasteCount = 0, pasteMax = 0;
  if (IS_DOCS && data.integrity) { pasteCount = data.integrity.pastes || 0; pasteMax = data.integrity.maxPaste || 0; }
  else try {
    const log = data.attempt?.part2_tab_switch_log ? JSON.parse(data.attempt.part2_tab_switch_log) : [];
    for (const e of log) if (e && (e.type === 'paste' || e.type === 'paste_blocked')) { pasteCount++; pasteMax = Math.max(pasteMax, Number(e.chars) || 0); }
  } catch (_) {}
  const dedHtml = (raw) => {
    let arr = []; try { arr = raw ? JSON.parse(raw) : []; } catch {}
    if (!arr.length) return '';
    return '<ul class="deductions">' + arr.map((d) => `<li>−${escapeHtml(String(d.marks))}: ${escapeHtml(d.reason)}</li>`).join('') + '</ul>';
  };
  const at0 = data.attempt || {};
  const canEdit = (part) => IS_MANAGER && !!at0[`${part}_submitted_at`];
  const answerBlockFor = (part) => (a, i) => `
    <div class="question">
      <div class="qhead"><span class="qnum">Q${i + 1}</span>${IS_DOCS ? `<span class="badge muted">${countWordsAdmin(a.answer_text)} words</span>` : `${a.category ? `<span class="badge muted">${escapeHtml(a.category)}</span>` : ''}${a.category === 'dsa' && a.code_lang && window.TaloCodeEditor ? `<span class="badge">${escapeHtml(window.TaloCodeEditor.label(a.code_lang))}</span>` : ''}${a.tests_total ? `<span class="badge ${Number(a.tests_passed) === Number(a.tests_total) ? 'ok' : 'warn'}" title="Hidden tests run on this answer (in a browser) and given to the AI grader">Hidden tests ${num(a.tests_passed)}/${num(a.tests_total)}</span>` : ''}${a.code_quality != null ? `<span class="badge ${Number(a.code_quality) >= 4 ? 'ok' : Number(a.code_quality) >= 2.5 ? '' : 'warn'}" title="${escapeHtml(a.code_quality_notes || 'No notes')}">Quality ${num(a.code_quality)}/5</span>` : ''}${a.based_on_skill ? `<span class="badge">${escapeHtml(a.based_on_skill)}</span>` : ''}`}
        ${scorePill(a)}</div>
      <div class="qprompt cand-preview">${renderRich(a.prompt)}</div>
      ${answerPre(a, part)}
      ${!IS_DOCS && part === 'part1' && a.category === 'sql' && a.sample_data && (a.answer_text || '').trim() ? `<div class="sqlcheck"><button class="secondary sm" type="button" data-sqlrun="${i}">Run against the sample tables</button><div class="sqlcheck-out" id="sqlout-${i}"></div></div>` : ''}
      ${(IS_DOCS || part === 'part1') && Number(a.replay_size) > 0 ? `<div class="sqlcheck"><button class="secondary sm" type="button" data-replay="${part}:${i}">Typing replay</button><div class="sqlcheck-out" id="replay-${part}-${i}"></div></div>` : ''}
      ${!IS_DOCS && part === 'part1' && jsCheckable(a) ? `<div class="sqlcheck"><button class="secondary sm" type="button" data-jsrun="${i}">Run the tests (JavaScript)</button><div class="sqlcheck-out" id="jsout-${i}"></div></div>` : ''}
      ${!IS_DOCS && part === 'part1' && pyCheckable(a) ? `<div class="sqlcheck"><button class="secondary sm" type="button" data-pyrun="${i}">${a.data_files ? 'Run the notebook (with the reference)' : a.test_inputs ? 'Run the tests (Python)' : 'Run the Python'}</button><div class="sqlcheck-out" id="pyout-${i}"></div></div>` : ''}
      ${a.ai_content_pct != null ? `<p class="muted" style="margin:8px 0 0"><strong>AI-likelihood (estimate):</strong> <span class="pill ${a.ai_content_pct >= 70 ? 'danger' : a.ai_content_pct >= 40 ? 'warn' : 'ok'}">${Math.round(a.ai_content_pct)}%</span> <span style="font-size:11px">how AI-generated the answer looks — a guide, not proof</span></p>` : ''}
      ${a.ai_reasoning ? `<p class="muted" style="margin:8px 0 0"><strong>Grading:</strong> ${escapeHtml(a.ai_reasoning)}</p>` : ''}
      ${dedHtml(a.deductions)}
      ${marksEditor(a, part, canEdit(part))}
    </div>`;
  // Final total: the sum of the answers, or the manager's override.
  const listRow = allCandidates.find((x) => x.id === id) || {};
  const totalMax = listRow.totalMax || 0, aiTotal = listRow.aiTotal ?? 0;
  const hasTotal = totalMax > 0;
  const totalHtml = !hasTotal ? '' : `<div class="kv"><span class="k">Total</span><span><span class="score">${num(c.manual_total != null ? c.manual_total : aiTotal)}<small>/${num(totalMax)}</small></span>${c.manual_total != null ? ` <span class="pill warn" title="Sum of the answers: ${num(aiTotal)}">set by ${escapeHtml(c.manual_total_by || 'a manager')}</span>${c.manual_total_reason ? ` <span class="muted">“${escapeHtml(c.manual_total_reason)}”</span>` : ''}` : ''}</span></div>
        ${IS_MANAGER ? `<details class="mk-edit" style="margin:0 0 6px"><summary>${c.manual_total != null ? 'Change the total again' : 'Change the total'}</summary>
          <div class="mk-row">
            <div><label class="field" for="mt-score">Total (0–${num(totalMax)})</label><input type="number" id="mt-score" min="0" max="${totalMax}" step="0.25" value="${c.manual_total != null ? c.manual_total : aiTotal}" style="width:110px" /></div>
            <div style="flex:1;min-width:200px"><label class="field" for="mt-reason">Reason (optional)</label><input type="text" id="mt-reason" maxlength="300" value="${escapeHtml(c.manual_total_reason || '')}" placeholder="e.g. panel review after the interview" /></div>
            <button class="primary sm" id="mt-save">Save total</button>
            ${c.manual_total != null ? '<button class="secondary sm" id="mt-clear">Use sum of answers</button>' : ''}
            <span class="muted" id="mt-status" style="font-size:12.5px"></span>
          </div>
          <p class="muted" style="margin:6px 0 0;font-size:12.5px">The total overrides the sum of the answers (now ${num(aiTotal)}). To change one answer, use <em>Change marks</em> under it.</p></details>` : ''}`;
  $('detail-content').innerHTML = `
    <div class="detail-split">
      <div class="resume-pane">
        <h3 style="margin-bottom:10px">Resume</h3>
        <iframe class="resume-frame" src="/api/admin/candidates/${id}/resume" title="Resume"></iframe>
        <p class="muted" style="font-size:.8rem;margin-top:6px">${escapeHtml(c.resume_filename || '')}</p>
        <div id="detail-photos"></div>
      </div>
      <div class="detail-main">
        <h2 style="margin-top:0;display:flex;gap:10px;align-items:center;flex-wrap:wrap">${escapeHtml(c.name || '(unparsed)')} <button class="secondary sm" type="button" id="panel-report-btn" title="One page for the interview panel: marks, checks, integrity and the interview guide">Panel report</button></h2>
        <div class="kv"><span class="k">Email</span><span>${escapeHtml(c.email)}</span></div>
        <div class="kv"><span class="k">College</span><span>${escapeHtml(c.college || '—')}</span></div>
        <div class="kv"><span class="k">Status</span><span><span class="pill ${statusPill(c.status)}">${escapeHtml(statusLabel(c.status))}</span></span></div>
        <div id="detail-stage"></div>
        <div id="detail-booking"></div>
        <div id="detail-extra"></div>
        <div id="detail-feedback"></div>
        <div id="detail-tool"></div>
        ${totalHtml}
        <div class="kv"><span class="k">Skills</span><span>${(c.skills || []).map(escapeHtml).join(', ') || '—'}</span></div>
        <div class="kv"><span class="k">Projects</span><span>${(c.projects || []).map((p) => escapeHtml(p.name)).join(', ') || '—'}</span></div>
        ${IS_DOCS || Number(at0.two_part) === 1 || data.part2Answers.length ? docsAnswerSections(data, answerBlockFor, pasteCount, pasteMax) : `<div class="detail-block"><h3>Assessment answers — closed book</h3>${data.part1Answers.map(answerBlockFor('part1')).join('') || '<p class="muted">No answers yet (latest attempt).</p>'}
          <p class="muted" style="margin-top:4px">Left the test (full-screen exit / tab switch): <strong>${num(data.attempt?.part1_tab_switch_count ?? 0)}</strong></p></div>`}
        ${data.interviewGuide === false ? '' : `<div class="detail-block">
          <h3 style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">Interview guide <button class="secondary sm" id="gen-interview-btn">${data.interviewQuestions.length ? 'Regenerate' : 'Generate'}</button></h3>
          <p class="muted" style="margin:0 0 12px;font-size:12.5px">Personalised questions from this candidate's own projects &amp; skills — why they made a choice and what would work better — each with a model answer so the interviewer has clarity. Built from the latest attempt.</p>
          ${data.interviewQuestions.length ? data.interviewQuestions.map((q, i) => `
            <div style="margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--border)">
              <p style="margin:0 0 6px"><strong>${i + 1}. ${escapeHtml(q.question)}</strong>${q.based_on ? ` <span class="badge muted">${escapeHtml(q.based_on)}</span>` : ''}</p>
              ${q.model_answer ? `<p style="margin:0 0 6px"><span class="pill ok">Model answer</span> ${escapeHtml(q.model_answer)}</p>` : ''}
              ${q.follow_up ? `<p class="muted" style="margin:0">Follow-up: ${escapeHtml(q.follow_up)}</p>` : ''}
            </div>`).join('') : '<p class="muted">No interview questions yet — click <strong>Generate</strong> to build them from the resume &amp; latest answers.</p>'}
        </div>`}
      </div>
    </div>`;
  wireMarksEditors(id);
  const genBtn = $('gen-interview-btn');
  if (genBtn) genBtn.addEventListener('click', async () => {
    genBtn.disabled = true; genBtn.innerHTML = '<span class="spinner"></span> Generating…';
    try { await api(`/api/admin/candidates/${id}/interview`, { method: 'POST' }); await showDetail(id); }
    catch (e) { alert('Could not generate interview questions: ' + e.message); genBtn.disabled = false; genBtn.textContent = 'Generate'; }
  });
}

function wireMarksEditors(id) {
  const box = $('detail-content'); if (!box) return;
  const after = async () => { await refreshCandidates(); await showDetail(id); };
  box.querySelectorAll('[data-mk-save]').forEach((b) => b.addEventListener('click', async () => {
    const key = b.dataset.mkSave, st = $(`mk-status-${key}`);
    const raw = $(`mk-score-${key}`).value.trim();
    if (raw === '') { st.textContent = 'Enter the marks.'; return; }
    b.disabled = true; st.textContent = 'Saving…';
    try {
      await api(`/api/admin/candidates/${id}/marks`, { method: 'POST', body: JSON.stringify({ part: b.dataset.part, questionId: b.dataset.qid, score: Number(raw), reason: $(`mk-reason-${key}`).value }) });
      await after();
    } catch (e) { st.textContent = `Error: ${e.message}`; b.disabled = false; }
  }));
  box.querySelectorAll('[data-mk-clear]').forEach((b) => b.addEventListener('click', async () => {
    const st = $(`mk-status-${b.dataset.mkClear}`);
    b.disabled = true; st.textContent = 'Saving…';
    try { await api(`/api/admin/candidates/${id}/marks`, { method: 'POST', body: JSON.stringify({ part: b.dataset.part, questionId: b.dataset.qid, score: null }) }); await after(); }
    catch (e) { st.textContent = `Error: ${e.message}`; b.disabled = false; }
  }));
  const ts = $('mt-save');
  if (ts) ts.addEventListener('click', async () => {
    const st = $('mt-status'), raw = $('mt-score').value.trim();
    if (raw === '') { st.textContent = 'Enter the total.'; return; }
    ts.disabled = true; st.textContent = 'Saving…';
    try { await api(`/api/admin/candidates/${id}/total`, { method: 'POST', body: JSON.stringify({ total: Number(raw), reason: $('mt-reason').value }) }); await after(); }
    catch (e) { st.textContent = `Error: ${e.message}`; ts.disabled = false; }
  });
  const tc = $('mt-clear');
  if (tc) tc.addEventListener('click', async () => {
    const st = $('mt-status'); tc.disabled = true; st.textContent = 'Saving…';
    try { await api(`/api/admin/candidates/${id}/total`, { method: 'POST', body: JSON.stringify({ total: null }) }); await after(); }
    catch (e) { st.textContent = `Error: ${e.message}`; tc.disabled = false; }
  });
}

async function refreshAudit() {
  try {
    const { events } = await api('/api/admin/audit');
    const tbody = document.querySelector('#audit-table tbody');
    if (!tbody) return;
    if (!events.length) { tbody.innerHTML = '<tr><td colspan="4" class="empty">No activity yet.</td></tr>'; return; }
    tbody.innerHTML = events.map((e) => `<tr>
        <td style="white-space:nowrap" class="tnum">${escapeHtml((e.created_at || '').replace('T', ' ').slice(0, 19))}</td>
        <td><span class="badge muted">${escapeHtml(e.action)}</span></td>
        <td style="font-size:.8rem;color:var(--faint)">${escapeHtml(e.candidate_id || '')}</td>
        <td style="font-size:.82rem">${auditDetailHtml(e)}</td>
      </tr>`).join('');
  } catch {}
}

// Delete actions store a full JSON snapshot in `detail` so a mistaken delete is
// recoverable. Render that as a compact, readable summary (with the raw snapshot
// tucked behind a details toggle) instead of dumping a long JSON blob in the cell.
function auditDetailHtml(e) {
  const raw = e.detail || '';
  if ((e.action === 'delete' || e.action === 'delete_question') && raw.trim().startsWith('{')) {
    try {
      const o = JSON.parse(raw);
      let summary = '';
      if (o.candidate) {
        const c = o.candidate;
        summary = `Candidate: ${escapeHtml(c.name || c.email || c.id)}${c.college ? ' · ' + escapeHtml(c.college) : ''} · ${escapeHtml(c.status || '')}`;
      } else if (o.snapshot) {
        const q = o.snapshot;
        summary = `Question: ${escapeHtml((q.category || '').toUpperCase())} · ${escapeHtml((q.prompt || '').replace(/\s+/g, ' ').slice(0, 70))}…`;
      }
      return `${summary} <details class="auditsnap"><summary>snapshot</summary><pre class="softpre">${escapeHtml(JSON.stringify(o, null, 2))}</pre></details>`;
    } catch { /* fall through to raw */ }
  }
  return escapeHtml(raw);
}

// allSettled so one panel failing (e.g. the question API) can never stop the
// others — the candidate table must always load even if another call errors.
let _refreshing = false;
// quiet: a background/auto refresh — skip the spinner and dimming so it isn't
// visually noisy every 15s. preserveEdits keeps anything the user is mid-typing.
async function refreshAll({ quiet = false } = {}) {
  if (_refreshing) return; // ignore rapid double-clicks / overlap with the auto-poll
  _refreshing = true;
  const btn = $('refresh-btn');
  const prev = btn ? btn.innerHTML : '';
  if (!quiet && btn) { btn.disabled = true; btn.classList.add('is-busy'); btn.innerHTML = '<span class="spinner"></span> Refreshing…'; }
  const shell = $('shell'); if (!quiet && shell) shell.classList.add('refreshing');
  try {
    // loadConfig re-pulls colleges, question categories and the assessment length
    // so a change another admin made (e.g. adding a college) shows up on refresh
    // without needing a full page reload.
    // A manual Refresh reloads everything. The background auto-refresh reloads only
    // the view you're looking at — reloading every panel on every tick, in every
    // open tab, was a big part of the drive-day database read volume.
    const tasks = [loadConfig({ preserveEdits: true })];
    if (!quiet) {
      tasks.push(refreshQuestions(), refreshCandidates(), refreshAudit(), refreshFlags());
    } else {
      const v = currentView();
      if (v === 'overview') tasks.push(refreshCandidates());
      else if (v === 'questions') tasks.push(refreshQuestions());
      else if (v === 'activity') tasks.push(refreshAudit(), refreshFlags());
    }
    await Promise.allSettled(tasks);
  } finally {
    if (!quiet && btn) { btn.disabled = false; btn.classList.remove('is-busy'); btn.innerHTML = prev; }
    if (!quiet && shell) shell.classList.remove('refreshing');
    _refreshing = false;
  }
}

// ---- Auto-refresh: keep every open portal in sync without manual clicks. ----
// Polls every 60s (only the visible view) while the tab is visible and signed in. Quiet (no spinner),
// and preserves in-progress edits. Pauses on a hidden tab and does one immediate
// refresh when the tab comes back, so returning to the tab shows fresh data.
const AUTO_REFRESH_MS = 60000;
let _autoRefreshTimer = null;
function loggedIn() { const s = $('shell'); return s && !s.classList.contains('hidden'); }
function startAutoRefresh() {
  if (_autoRefreshTimer) return;
  _autoRefreshTimer = setInterval(() => {
    if (document.hidden || !loggedIn()) return;
    refreshAll({ quiet: true });
  }, AUTO_REFRESH_MS);
}
function stopAutoRefresh() { if (_autoRefreshTimer) { clearInterval(_autoRefreshTimer); _autoRefreshTimer = null; } }
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && loggedIn()) refreshAll({ quiet: true });
});

/* ---- Export (honors current college + status filter) ---- */
function exportCsv(format) {
  const params = new URLSearchParams({ format });
  if (filterCollege && filterCollege !== 'all') params.set('college', filterCollege);
  if (filterStatus && filterStatus !== 'all') params.set('status', filterStatus);
  const a = document.createElement('a');
  a.href = `/api/admin/export.csv?${params.toString()}`;
  document.body.appendChild(a); a.click(); a.remove();
}
$('export-summary') && $('export-summary').addEventListener('click', () => exportCsv('summary'));
$('export-full') && $('export-full').addEventListener('click', () => exportCsv('full'));

(async () => {
  // Opening an invite link shows the invite, even in a browser already signed in.
  if (readInviteFromUrl() || readResetFromUrl()) { await setupSignin(); return; }
  try { await api('/api/admin/candidates'); await enterDashboard(); } catch { await setupSignin(); }
})();
