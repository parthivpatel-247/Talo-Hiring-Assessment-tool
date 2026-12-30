#!/usr/bin/env node
// After a deploy: checks a live Talo site from the outside, with no sign-in.
//   node scripts/smoke-site.mjs https://talo-staging.hevo-talo.workers.dev
// Then sign in as a manager and use Access → Site check for the AI and code-server tests.
const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https:\/\//.test(base)) { console.error('Usage: node scripts/smoke-site.mjs https://<your Talo site>'); process.exit(2); }
let failed = 0;
const check = async (name, fn) => {
  try { const note = await fn(); console.log(`ok   ${name}${note ? ` (${note})` : ''}`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
};
const get = async (path) => { const r = await fetch(base + path, { redirect: 'manual' }); return r; };
await check('API is up', async () => { const r = await get('/api/health'); if (!r.ok) throw new Error(`status ${r.status}`); });
for (const page of ['/', '/test/', '/writers/', '/admin/', '/check/', '/pad/']) {
  await check(`page ${page}`, async () => {
    const r = await get(page);
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    const csp = r.headers.get('content-security-policy') || '';
    if (!/frame-ancestors 'none'/.test(csp)) throw new Error('security headers missing');
  });
}
await check('candidate config', async () => { const r = await (await get('/api/candidate/config')).json(); return `${r.questions} questions, ${r.assessmentMinutes} min`; });
await check('admin needs sign-in', async () => { const r = await get('/api/admin/candidates'); if (r.status !== 401) throw new Error(`status ${r.status}, expected 401`); });
await check('API needs a key', async () => { const r = await get('/api/v1/candidates'); if (r.status !== 401) throw new Error(`status ${r.status}, expected 401`); });
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll checks passed. Now: Access → Site check → Test the AI.');
process.exit(failed ? 1 : 0);
