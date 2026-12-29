/* Talo: check your computer before the test (/check/, /check/?team=writers).
   Runs in the student's browser; nothing is saved or sent anywhere except a few small
   requests to Talo to measure the connection. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const writers = new URLSearchParams(location.search).get('team') === 'writers';
  const results = {};

  function mark(id, state, text) {
    const li = $(id); if (!li) return;
    li.dataset.state = state; // ok | warn | bad | wait
    const note = li.querySelector('.note');
    const btn = note.querySelector('button');
    note.textContent = text;
    if (btn && state !== 'ok') { note.append(' '); note.append(btn); }
    if (id !== 'c-py') results[id] = state;
    summarize();
  }

  function summarize() {
    const needed = ['c-browser', 'c-screen', 'c-cookies', 'c-net', 'c-full'].concat($('c-cam').hidden ? [] : ['c-cam']);
    const s = $('summary');
    const states = needed.map((k) => results[k]);
    if (states.some((x) => !x || x === 'wait')) {
      s.className = 'notice info'; s.textContent = states.includes(undefined) || states.includes('wait') ? 'Some checks need you: press the buttons above.' : 'Checking…';
      return;
    }
    if (states.includes('bad')) { s.className = 'notice bad'; s.textContent = 'Not ready yet: fix the items marked in red, then reload this page.'; return; }
    if (states.includes('warn')) { s.className = 'notice'; s.textContent = 'Mostly ready: read the items in amber. You can take the test, but fix them if you can.'; return; }
    s.className = 'notice ok'; s.textContent = 'Ready. This computer and network are fine for the test.';
  }

  // 1. Browser: a desktop browser recent enough for the test page.
  (function browser() {
    const ua = navigator.userAgent;
    const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(ua)) /* iPad */;
    const m = /(Edg|Chrome|Firefox|Version)\/(\d+)/.exec(ua);
    const name = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'this browser';
    const ver = m ? Number(m[2]) : 0;
    const modern = typeof Promise.allSettled === 'function' && 'fetch' in window && typeof structuredClone === 'function' && typeof WebAssembly === 'object';
    if (mobile) return mark('c-browser', 'bad', `This looks like a phone or tablet. Take the test on a laptop or desktop computer.`);
    if (!modern) return mark('c-browser', 'bad', `${name} ${ver || ''} is too old for the test. Use the latest Chrome, Edge or Firefox.`);
    if (name === 'Safari') return mark('c-browser', 'warn', 'Safari works, but Chrome, Edge or Firefox are more reliable for the test.');
    mark('c-browser', 'ok', `${name} ${ver}: fine.`);
  })();

  // 2. Screen size: the test shows the question and the answer side by side.
  (function screenSize() {
    const w = Math.max(window.screen.width, window.innerWidth);
    if (w < 1000) mark('c-screen', 'warn', `Your screen is narrow (${w} pixels). The test is easier on a wider screen.`);
    else mark('c-screen', 'ok', `${window.screen.width} × ${window.screen.height}: fine.`);
  })();

  // 3. Cookies: the sign-in uses one.
  (function cookies() {
    let ok = navigator.cookieEnabled;
    try { document.cookie = 'talo_check=1; path=/check/; SameSite=Strict; Secure'; ok = ok && /talo_check=1/.test(document.cookie); document.cookie = 'talo_check=; path=/check/; max-age=0; Secure'; } catch { ok = false; }
    if (location.protocol !== 'https:') ok = navigator.cookieEnabled; // Secure cookies need https (local preview)
    mark('c-cookies', ok ? 'ok' : 'bad', ok ? 'Allowed: fine.' : 'Cookies are blocked. Allow cookies for this site, or sign-in will not work.');
  })();

  // 4. Connection: round trips to Talo, and a short download.
  (async function network() {
    if (!navigator.onLine) return mark('c-net', 'bad', 'You are offline.');
    try {
      const times = [];
      for (let i = 0; i < 5; i++) {
        const t = performance.now();
        const r = await fetch(`/api/health?check=${Date.now()}-${i}`, { cache: 'no-store' });
        if (!r.ok) throw new Error(String(r.status));
        times.push(performance.now() - t);
      }
      times.sort((a, b) => a - b);
      const rtt = Math.round(times[2]);
      const t0 = performance.now();
      const big = await fetch(`/styles.css?check=${Date.now()}`, { cache: 'no-store' });
      const bytes = (await big.arrayBuffer()).byteLength;
      const secs = Math.max((performance.now() - t0) / 1000, 0.001);
      const mbps = (bytes * 8) / secs / 1e6;
      const speed = mbps >= 10 ? 'fast' : `about ${mbps.toFixed(1)} Mbit/s`;
      if (rtt > 1500) mark('c-net', 'bad', `Very slow to reach Talo (${rtt} ms per request). Move closer to the Wi-Fi, or use another network.`);
      else if (rtt > 600 || mbps < 1) mark('c-net', 'warn', `Slow (${rtt} ms per request, ${speed}). The test pauses the clock if you lose connection, but a steadier network is better.`);
      else mark('c-net', 'ok', `Good (${rtt} ms per request, ${speed}).`);
    } catch {
      mark('c-net', 'bad', 'Could not reach Talo. Check your internet connection, or whether a firewall or VPN blocks this site.');
    }
  })();

  // 5. Full screen: the test asks for it and counts leaving it.
  mark('c-full', 'wait', 'The test runs in full screen.');
  $('full-btn').addEventListener('click', async () => {
    const el = document.documentElement;
    if (!el.requestFullscreen) return mark('c-full', 'bad', 'This browser cannot go full screen. Use the latest Chrome, Edge or Firefox.');
    try {
      await el.requestFullscreen();
      await new Promise((r) => setTimeout(r, 600));
      const ok = !!document.fullscreenElement;
      if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
      mark('c-full', ok ? 'ok' : 'bad', ok ? 'Works. (Press Esc during the test only if you mean to leave it: it is recorded.)' : 'Full screen did not open. Allow it for this site.');
    } catch {
      mark('c-full', 'bad', 'Full screen was blocked. Allow it for this site, or try another browser.');
    }
  });

  // 6. Camera: only when the hiring team turned on the photo check.
  fetch(writers ? '/api/writers/candidate/config' : '/api/candidate/config', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((cfg) => {
      if (!cfg || !cfg.photo) { summarize(); return; }
      $('c-cam').hidden = false;
      mark('c-cam', 'wait', 'This test takes a few photos to check who is taking it.');
    })
    .catch(() => summarize());
  $('cam-btn').addEventListener('click', async () => {
    const v = $('cam-preview');
    let stream;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('none');
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: 320, height: 240, facingMode: 'user' }, audio: false });
      v.srcObject = stream; v.hidden = false; await v.play();
      await new Promise((r) => setTimeout(r, 2500));
      mark('c-cam', 'ok', 'Works. You should have seen yourself for a moment.');
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      mark('c-cam', 'warn', denied
        ? 'The camera was not allowed. Allow it for this site in the browser’s address bar. (Without it you can still take the test; the hiring team sees “no photo”.)'
        : 'No camera found. You can still take the test; the hiring team sees “no photo”.');
    } finally {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      v.hidden = true; v.srcObject = null;
    }
  });

  // 7. Optional: the Python runner (Run on the examples), about 13 MB the first time.
  $('py-btn').addEventListener('click', async () => {
    const btn = $('py-btn'); btn.disabled = true;
    $('c-py').dataset.state = 'wait'; $('c-py').querySelector('.note').firstChild.textContent = 'Downloading the Python runner… ';
    const t0 = performance.now();
    try {
      if (!window.TaloPyCheck) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/pycheck/run.js?v=4'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
      const r = await window.TaloPyCheck.run({ code: 'def double(x):\n    return x * 2\n', reference: '', tests: [{ args: '21', expect: '42' }] });
      const secs = Math.round((performance.now() - t0) / 1000);
      const ok = r.result && r.result.tests && r.result.tests[0] && r.result.tests[0].status === 'pass';
      if (!ok) mark('c-py', 'warn', `It did not run: ${(r && r.error) || 'unknown error'}. Coding questions can still be answered; only the Run button needs this.`);
      else mark('c-py', secs > 45 ? 'warn' : 'ok', secs > 45 ? `Works, but took ${secs} s to download. It is saved after the first time, so run this check again on the same browser before the test.` : `Works (${secs} s). It is saved in this browser now.`);
    } catch {
      mark('c-py', 'warn', 'The Python runner did not download. Coding questions can still be answered; only the Run button needs this.');
    } finally { btn.disabled = false; }
  });
})();
