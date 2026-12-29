/* Two-step sign-in for staff (src/lib/twostep.ts). Loaded after admin.js; uses its
 * globals ($, api, escapeHtml, enterDashboard). The QR code is drawn in the browser
 * (vendor/qrcode, MIT) so the secret never leaves this page except to the server. */
(function () {
  'use strict';
  let TICKET = '';

  function qrImg(uri) {
    try { const q = window.qrcode(0, 'M'); q.addData(uri); q.make(); return q.createDataURL(5, 2); } catch { return ''; }
  }
  function setupHtml(prefix, s) {
    return `<p class="muted ts-help">Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy…), then type the 6-digit code it shows.</p>
      <div class="ts-qr"><img alt="QR code for your authenticator app" src="${qrImg(s.uri)}" width="180" height="180" /></div>
      <p class="muted ts-help">Can't scan? Enter this key in the app: <code class="ts-key">${escapeHtml(s.secret.replace(/(.{4})/g, '$1 ').trim())}</code></p>
      <label class="field" for="${prefix}-setup-code">Code from the app</label>
      <input type="text" id="${prefix}-setup-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="123456" />`;
  }
  function backupHtml(codes) {
    return `<p class="ts-help"><strong>Save these backup codes</strong> somewhere safe (a password manager, or printed). Each one works once if you lose your phone. They won't be shown again.</p>
      <ol class="ts-backup">${codes.map((c) => `<li><code>${escapeHtml(c)}</code></li>`).join('')}</ol>`;
  }

  /* ---- At sign-in ---- */
  function show(mode) {
    document.body.classList.add('signin-2step');
    $('login-error').textContent = '';
    const box = $('twostep-block');
    if (mode === 'code') {
      box.innerHTML = `<p class="ts-help">Enter the 6-digit code from your authenticator app, or one of your backup codes.</p>
        <label class="field" for="ts-code">Code</label>
        <input type="text" id="ts-code" autocomplete="one-time-code" maxlength="9" placeholder="123456" />
        <div style="height:12px"></div>
        <button id="ts-verify" class="primary block" type="button">Sign in</button>
        <button id="ts-cancel" class="linkbtn" type="button">Start again</button>`;
      $('ts-verify').addEventListener('click', verify);
      $('ts-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') verify(); });
      setTimeout(() => $('ts-code').focus(), 0);
    } else {
      box.innerHTML = `<p class="ts-help"><strong>Set up two-step sign-in.</strong> Your team asks managers to use a code from an authenticator app as well as their password.</p><div id="ts-setup">Loading…</div>`;
      api('/api/admin/auth/2step/setup', { method: 'POST', body: JSON.stringify({ ticket: TICKET }) }).then((s) => {
        $('ts-setup').innerHTML = `${setupHtml('ts', s)}<div style="height:12px"></div>
          <button id="ts-confirm" class="primary block" type="button">Turn on and sign in</button>
          <button id="ts-cancel" class="linkbtn" type="button">Start again</button>`;
        $('ts-confirm').addEventListener('click', confirmSetup);
        $('ts-setup-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') confirmSetup(); });
        $('ts-cancel').addEventListener('click', reset);
        setTimeout(() => $('ts-setup-code').focus(), 0);
      }).catch((e) => { $('login-error').textContent = e.message; });
    }
    if ($('ts-cancel')) $('ts-cancel').addEventListener('click', reset);
  }
  function reset() {
    TICKET = '';
    document.body.classList.remove('signin-2step');
    $('twostep-block').innerHTML = '';
    if ($('login-password')) $('login-password').value = '';
    $('login-error').textContent = '';
  }
  async function verify() {
    const btn = $('ts-verify'); btn.disabled = true;
    try {
      await api('/api/admin/auth/2step', { method: 'POST', body: JSON.stringify({ ticket: TICKET, code: $('ts-code').value }) });
      reset();
      await enterDashboard();
    } catch (e) { $('login-error').textContent = e.message; if (/expired/i.test(e.message)) reset(); }
    finally { if ($('ts-verify')) $('ts-verify').disabled = false; }
  }
  async function confirmSetup() {
    const btn = $('ts-confirm'); btn.disabled = true;
    try {
      const r = await api('/api/admin/auth/2step/confirm', { method: 'POST', body: JSON.stringify({ ticket: TICKET, code: $('ts-setup-code').value }) });
      $('twostep-block').innerHTML = `${backupHtml(r.backupCodes || [])}<button id="ts-continue" class="primary block" type="button">I've saved them: continue</button>`;
      $('login-error').textContent = '';
      $('ts-continue').addEventListener('click', async () => { reset(); await enterDashboard(); });
    } catch (e) { $('login-error').textContent = e.message; }
    finally { if ($('ts-confirm')) $('ts-confirm').disabled = false; }
  }

  /** Call with a sign-in response: true if two-step took over (don't enter yet). */
  function handle(r) {
    if (!r || !r.twoStep || !r.ticket) return false;
    TICKET = r.ticket;
    show(r.twoStep);
    return true;
  }

  /* ---- Your own two-step (sidebar button) ---- */
  async function openDialog() {
    let dlg = $('twostep-dialog');
    if (!dlg) {
      dlg = document.createElement('dialog');
      dlg.id = 'twostep-dialog'; dlg.className = 'revoke-dialog ts-dialog';
      document.body.appendChild(dlg);
    }
    const render = async (note) => {
      let s;
      try { s = await api('/api/admin/me/2step'); } catch (e) { dlg.innerHTML = `<h3>Two-step sign-in</h3><p>${escapeHtml(e.message)}</p><button class="secondary" type="button" data-close>Close</button>`; return; }
      dlg.innerHTML = `<h3>Two-step sign-in</h3>
        ${s.on
          ? `<p><span class="pill ok">On</span> Signing in with a password or an email code also asks for a code from your authenticator app. ${s.backupLeft} backup code${s.backupLeft === 1 ? '' : 's'} left.</p>
             <label class="field" for="tsd-code">A code from your app (to change anything here)</label>
             <input type="text" id="tsd-code" autocomplete="one-time-code" maxlength="9" placeholder="123456" />
             <div class="ts-row"><button class="secondary sm" type="button" id="tsd-backup">New backup codes</button>${s.requiredForMe ? '' : '<button class="secondary sm" type="button" id="tsd-off">Turn off</button>'}</div>
             ${s.requiredForMe ? '<p class="muted ts-help">Required for managers on this site, so it stays on.</p>' : ''}`
          : `<p><span class="pill muted">Off</span> Add a code from an authenticator app to your password, so a leaked password alone can't open Talo.${s.requiredForMe ? ' <strong>Required for managers here:</strong> you will be asked to set it up at your next sign-in.' : ''} Signing in with Google doesn't ask for it (Google has its own two-step).</p>
             <div id="tsd-setup"><button class="primary sm" type="button" id="tsd-start">Set it up</button></div>`}
        <p class="ts-note" id="tsd-note" role="status">${note ? escapeHtml(note) : ''}</p>
        <div class="ts-row" style="justify-content:flex-end"><button class="secondary" type="button" data-close>Close</button></div>`;
      const note2 = (t) => { $('tsd-note').textContent = t; };
      if ($('tsd-start')) $('tsd-start').addEventListener('click', async () => {
        try {
          const st = await api('/api/admin/me/2step/setup', { method: 'POST', body: '{}' });
          $('tsd-setup').innerHTML = `${setupHtml('tsd', st)}<div class="ts-row"><button class="primary sm" type="button" id="tsd-confirm">Turn on</button></div>`;
          $('tsd-confirm').addEventListener('click', async () => {
            try {
              const r = await api('/api/admin/me/2step/confirm', { method: 'POST', body: JSON.stringify({ code: $('tsd-setup-code').value }) });
              $('tsd-setup').innerHTML = backupHtml(r.backupCodes || []);
              note2('Two-step sign-in is on.');
              if (typeof loadMembers === 'function' && IS_MANAGER) loadMembers();
            } catch (e) { note2(e.message); }
          });
        } catch (e) { note2(e.message); }
      });
      if ($('tsd-backup')) $('tsd-backup').addEventListener('click', async () => {
        try {
          const r = await api('/api/admin/me/2step/backup', { method: 'POST', body: JSON.stringify({ code: $('tsd-code').value }) });
          dlg.querySelector('.ts-row').insertAdjacentHTML('afterend', backupHtml(r.backupCodes || []));
          note2('New backup codes made; the old ones no longer work.');
        } catch (e) { note2(e.message); }
      });
      if ($('tsd-off')) $('tsd-off').addEventListener('click', async () => {
        if (!confirm('Turn off two-step sign-in? A password alone will then open your account.')) return;
        try { await api('/api/admin/me/2step/off', { method: 'POST', body: JSON.stringify({ code: $('tsd-code').value }) }); render('Two-step sign-in is off.'); }
        catch (e) { note2(e.message); }
      });
    };
    dlg.onclick = (e) => { if (e.target.closest('[data-close]') || e.target === dlg) dlg.close(); };
    dlg.innerHTML = '<h3>Two-step sign-in</h3><p>Loading…</p>';
    if (!dlg.open) dlg.showModal();
    await render('');
  }

  if ($('twostep-open')) $('twostep-open').addEventListener('click', openDialog);
  window.TaloTwoStep = { handle, openDialog };
})();
