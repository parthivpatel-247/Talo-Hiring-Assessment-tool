// Talo admin: the Platform page (company workspaces), for Talo's owner only.
// Server side: src/lib/workspaces.ts (/api/admin/platform/…). Uses admin.js's api(),
// $(), escapeHtml() and setNotice().
(function () {
  const NUM = (n) => Number(n || 0).toLocaleString('en-IN');
  let last = null;

  function bar(used, max) {
    const pct = max ? Math.min(100, Math.round((used / max) * 100)) : 100;
    return `<span class="pf-use"><span class="pf-meter${pct >= 90 ? ' hot' : ''}" title="${NUM(used)} of ${NUM(max)}"><span style="width:${pct}%"></span></span> <span class="muted">${NUM(used)} / ${NUM(max)}</span></span>`;
  }

  function setup(r) {
    const steps = [
      [r.enabledFlag, 'WORKSPACES_ENABLED = "true" in wrangler.toml'],
      [!!r.baseDomain, r.baseDomain ? `Address: *.${r.baseDomain}` : 'WORKSPACE_BASE_DOMAIN set to your domain (e.g. talo.app), with a wildcard route and DNS record'],
      [r.free.length > 0 || r.workspaces.length > 0, r.free.length ? `Free company databases: ${r.free.map(escapeHtml).join(', ')}` : 'At least one company database bound as DB_CO_<NAME>, with the migrations applied'],
      [r.emailReady, "Talo's email sender, to send owner invites (otherwise copy the link)"],
    ];
    return `<ul class="pf-steps">${steps.map(([ok, t]) => `<li class="${ok ? 'ok' : ''}">${ok ? '✓' : '○'} ${escapeHtml(t)}</li>`).join('')}</ul>
      <p class="muted" style="margin:8px 0 0;font-size:12.5px">${r.on ? 'Switched on.' : 'Not live yet: finish the steps above, then deploy.'} AI for companies: ${r.sharedAi ? "those without their own OpenAI key use Talo's (counted against their AI limit)" : 'each company adds its own OpenAI key'}.</p>`;
  }

  function limitsForm(w) {
    const l = w.limits;
    return `<div class="pf-limits hidden" data-limits-for="${escapeHtml(w.slug)}">
      <label>Candidates a month <input type="number" min="0" data-l="candidatesPerMonth" value="${l.candidatesPerMonth}" /></label>
      <label>Staff <input type="number" min="0" data-l="staff" value="${l.staff}" /></label>
      <label>Shared AI calls a month <input type="number" min="0" data-l="aiCallsPerMonth" value="${l.aiCallsPerMonth}" /></label>
      <button class="secondary sm" type="button" data-pf-savelimits="${escapeHtml(w.slug)}">Save</button></div>`;
  }

  function render(r) {
    last = r;
    $('pf-setup').innerHTML = setup(r);
    const pending = r.requests.filter((q) => q.status === 'pending');
    const done = r.requests.filter((q) => q.status !== 'pending').slice(0, 10);
    $('pf-requests').innerHTML = !r.requests.length ? '<p class="muted" style="margin:0">None yet.</p>' : `<table class="mini"><thead><tr><th>Company</th><th>Contact</th><th>Size</th><th>Asked</th><th></th></tr></thead><tbody>${[...pending, ...done].map((q) => `<tr>
        <td><b>${escapeHtml(q.company)}</b>${q.slug ? ` <span class="muted">${escapeHtml(q.slug)}</span>` : ''}${q.note ? `<div class="muted" style="font-size:12.5px;max-width:340px">${escapeHtml(q.note)}</div>` : ''}</td>
        <td>${escapeHtml(q.contact_name)}<div class="muted" style="font-size:12.5px">${escapeHtml(q.email)}</div></td>
        <td>${escapeHtml(q.size || '')}</td>
        <td>${escapeHtml(shortWhen(q.created_at))}</td>
        <td style="white-space:nowrap">${q.status === 'pending'
          ? `<input type="text" class="pf-slug-in" data-req-slug="${escapeHtml(q.id)}" value="${escapeHtml(q.slug || '')}" placeholder="address name" maxlength="32" /> <button class="primary sm" type="button" data-pf-approve="${escapeHtml(q.id)}" ${r.on ? '' : 'disabled title="Switch workspaces on first"'}>Approve</button> <button class="secondary sm" type="button" data-pf-decline="${escapeHtml(q.id)}">Decline</button>`
          : `<span class="pill ${q.status === 'approved' ? 'ok' : ''}">${escapeHtml(q.status)}</span> <span class="muted" style="font-size:12px">${escapeHtml(q.decided_by || '')}</span>`}</td></tr>`).join('')}</tbody></table>`;
    $('pf-companies').innerHTML = !r.workspaces.length ? '<p class="muted" style="margin:0 0 8px">No companies yet.</p>' : `<table class="mini"><thead><tr><th>Company</th><th>Candidates this month</th><th>Staff</th><th>Shared AI calls</th><th>Status</th><th></th></tr></thead><tbody>${r.workspaces.map((w) => `<tr>
        <td><b>${escapeHtml(w.name)}</b><div class="muted" style="font-size:12.5px">${w.url ? `<a href="${escapeHtml(w.url)}" target="_blank" rel="noopener">${escapeHtml(w.slug)}.${escapeHtml(r.baseDomain || '')}</a>` : escapeHtml(w.slug)} · ${escapeHtml(w.db_binding)}${w.writers_binding ? ` + Writers on ${escapeHtml(w.writers_binding)}` : ''}${w.bound ? '' : ' <span class="pill danger">not bound</span>'}${w.bound && !w.ready ? ' <span class="pill danger">no tables</span>' : ''}</div>${w.contact_email ? `<div class="muted" style="font-size:12.5px">${escapeHtml(w.contact_email)}</div>` : ''}</td>
        <td>${w.usage ? bar(w.usage.candidatesThisMonth, w.limits.candidatesPerMonth) : '—'}</td>
        <td>${w.usage ? bar(w.usage.staff, w.limits.staff) : '—'}</td>
        <td>${w.usage ? bar(w.usage.aiCallsThisMonth, w.limits.aiCallsPerMonth) : '—'}</td>
        <td><span class="pill ${w.status === 'active' ? 'ok' : 'danger'}">${w.status === 'active' ? 'active' : 'paused'}</span></td>
        <td style="white-space:nowrap">${!w.writers_binding && r.freeWriters && r.freeWriters.length ? `<button class="secondary sm" type="button" data-pf-writers="${escapeHtml(w.slug)}">Add a Writers team</button> ` : ''}<button class="secondary sm" type="button" data-pf-limits="${escapeHtml(w.slug)}">Limits</button> <button class="secondary sm" type="button" data-pf-invite="${escapeHtml(w.slug)}">Invite a manager</button> <button class="secondary sm" type="button" data-pf-status="${escapeHtml(w.slug)}" data-to="${w.status === 'active' ? 'suspended' : 'active'}">${w.status === 'active' ? 'Pause' : 'Resume'}</button></td></tr>
        <tr class="pf-sub"><td colspan="6">${limitsForm(w)}</td></tr>`).join('')}</tbody></table>`;
    $('pf-add-btn').disabled = !r.on;
  }

  async function load() {
    try { render(await api('/api/admin/platform/workspaces')); }
    catch (e) { $('pf-setup').innerHTML = `<div class="notice warn">${escapeHtml(e.message)}</div>`; }
  }
  function showLink(r, who) {
    const el = $('pf-link');
    el.innerHTML = `${r.emailed ? `Invite emailed to ${escapeHtml(who)}.` : `Email isn't set up, so send ${escapeHtml(who)} this link yourself.`} The link works once, for 7 days:<br><code class="int-once">${escapeHtml(r.link)}</code> <button class="secondary sm" type="button" id="pf-copy">Copy</button>`;
    el.classList.remove('hidden');
    $('pf-status').classList.add('hidden');
    $('pf-copy').addEventListener('click', () => navigator.clipboard.writeText(r.link).then(() => { $('pf-copy').textContent = 'Copied'; }).catch(() => {}));
  }
  const fail = (e) => setNotice('pf-status', e.message, 'warn');

  document.addEventListener('click', async (ev) => {
    const t = ev.target.closest('[data-pf-approve],[data-pf-decline],[data-pf-limits],[data-pf-savelimits],[data-pf-invite],[data-pf-status],[data-pf-writers]');
    if (!t || !$('view-platform') || $('view-platform').contains(t) === false) return;
    try {
      if (t.dataset.pfApprove) {
        const id = t.dataset.pfApprove;
        const slug = (document.querySelector(`[data-req-slug="${CSS.escape(id)}"]`) || {}).value || '';
        const q = last && last.requests.find((x) => x.id === id);
        if (!confirm(`Create a workspace for ${q ? q.company : 'this company'}${slug ? ` at ${slug}` : ''} and email its manager an invite?`)) return;
        t.disabled = true;
        const r = await api(`/api/admin/platform/requests/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify(slug ? { slug } : {}) });
        showLink(r, q ? q.email : 'the contact');
      } else if (t.dataset.pfDecline) {
        if (!confirm('Decline this request? Nothing is sent to them.')) return;
        await api(`/api/admin/platform/requests/${encodeURIComponent(t.dataset.pfDecline)}/decline`, { method: 'POST', body: '{}' });
      } else if (t.dataset.pfLimits) {
        document.querySelector(`[data-limits-for="${CSS.escape(t.dataset.pfLimits)}"]`).classList.toggle('hidden');
        return;
      } else if (t.dataset.pfSavelimits) {
        const box = document.querySelector(`[data-limits-for="${CSS.escape(t.dataset.pfSavelimits)}"]`);
        const limits = {};
        box.querySelectorAll('[data-l]').forEach((i) => { limits[i.dataset.l] = Number(i.value); });
        await api(`/api/admin/platform/workspaces/${encodeURIComponent(t.dataset.pfSavelimits)}/limits`, { method: 'PUT', body: JSON.stringify({ limits }) });
        setNotice('pf-status', 'Limits saved. They apply within a minute.', 'ok');
      } else if (t.dataset.pfInvite) {
        const email = prompt('Email of the manager to invite:');
        if (!email) return;
        const r = await api(`/api/admin/platform/workspaces/${encodeURIComponent(t.dataset.pfInvite)}/owner-invite`, { method: 'POST', body: JSON.stringify({ email, send: true }) });
        showLink(r, email);
      } else if (t.dataset.pfWriters) {
        if (!confirm('Give this company a Writers team too? It gets the next free Writers database, and its owner can switch between Support and Writers.')) return;
        const r = await api(`/api/admin/platform/workspaces/${encodeURIComponent(t.dataset.pfWriters)}/writers`, { method: 'POST', body: '{}' });
        setNotice('pf-status', `Writers team added (database ${r.binding}).`, 'ok');
      } else if (t.dataset.pfStatus) {
        const to = t.dataset.to;
        if (!confirm(to === 'suspended' ? 'Pause this company? Its staff and candidates are refused until you resume it. Nothing is deleted.' : 'Resume this company?')) return;
        await api(`/api/admin/platform/workspaces/${encodeURIComponent(t.dataset.pfStatus)}/status`, { method: 'POST', body: JSON.stringify({ status: to }) });
      }
      await load();
    } catch (e) { fail(e); } finally { t.disabled = false; }
  });

  const add = $('pf-add-btn');
  if (add) add.addEventListener('click', async () => {
    const name = $('pf-name').value.trim(), slug = $('pf-slug').value.trim().toLowerCase(), email = $('pf-email').value.trim();
    try {
      add.disabled = true;
      const r = await api('/api/admin/platform/workspaces', { method: 'POST', body: JSON.stringify({ name, slug, contactEmail: email }) });
      if (email) showLink(await api(`/api/admin/platform/workspaces/${encodeURIComponent(r.slug)}/owner-invite`, { method: 'POST', body: JSON.stringify({ email, send: true }) }), email);
      else setNotice('pf-status', `Added ${r.slug}. Invite its first manager from the list.`, 'ok');
      $('pf-name').value = ''; $('pf-slug').value = ''; $('pf-email').value = '';
      await load();
    } catch (e) { fail(e); } finally { add.disabled = false; }
  });

  window.TaloPlatform = { load };
})();
