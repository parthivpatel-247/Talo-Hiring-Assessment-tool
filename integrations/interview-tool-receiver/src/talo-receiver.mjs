// The interview tool's side of the Talo handoff. Contract: docs/INTERVIEW-TOOL-API.md
// in the Talo repo. No dependencies: Node 18+ (Web Crypto and fetch), or any runtime
// with them. Framework-neutral: give it the method, headers and raw body of a request,
// and it gives back a status and a JSON body. src/express.mjs wires it into Express.
//
//   1. Talo → tool   POST /api/v1/talo/candidates   handleCandidate()
//   2. Tool → Talo   POST <callback_url>            notifyTalo()  (signed; retried)

export const EVENTS = ['invited', 'started', 'completed', 'expired', 'cancelled'];
const MAX_BODY = 8 * 1024 * 1024; // the resume is base64 inside the JSON
const MAX_RESUME = 5 * 1024 * 1024;
const enc = new TextEncoder();

async function hmacHex(secret, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)))].map((b) => b.toString(16).padStart(2, '0')).join('');
}
/** Compares two secrets in constant time (by hashing both first). */
export async function sameSecret(a, b) {
  const [x, y] = await Promise.all([a, b].map(async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(s))))));
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function header(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const k = Object.keys(headers).find((h) => h.toLowerCase() === name.toLowerCase());
  const v = k ? headers[k] : '';
  return Array.isArray(v) ? v[0] : v || '';
}
const out = (status, body) => ({ status, body });
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** The checked candidate from Talo's request: what the tool's own code receives. */
function parseCandidate(b) {
  const ref = str(b.talo_ref, 200);
  if (!/^(support|writers):[A-Za-z0-9_-]{1,100}$/.test(ref)) return { error: 'talo_ref is missing or malformed' };
  const c = b.candidate && typeof b.candidate === 'object' ? b.candidate : {};
  const email = str(c.email, 200).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'candidate.email is required' };
  const callback = str(b.callback_url, 500);
  let resume = null;
  if (b.resume && typeof b.resume === 'object' && typeof b.resume.base64 === 'string') {
    let bytes;
    try { bytes = Uint8Array.from(atob(b.resume.base64), (ch) => ch.charCodeAt(0)); } catch { return { error: 'resume.base64 is not base64' }; }
    if (bytes.length > MAX_RESUME) return { error: 'resume is larger than 5 MB' };
    const isPdf = bytes.length > 4 && String.fromCharCode(...bytes.slice(0, 5)) === '%PDF-';
    if (!isPdf) return { error: 'resume must be a PDF' };
    resume = { filename: str(b.resume.filename, 200) || 'resume.pdf', contentType: 'application/pdf', bytes };
  }
  const t = b.talo && typeof b.talo === 'object' ? b.talo : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    candidate: {
      taloRef: ref,
      team: ref.split(':')[0],
      name: str(c.name, 200) || null,
      email,
      college: str(c.college, 200) || null,
      taloTotal: num(t.total), taloMax: num(t.max),
      skills: Array.isArray(t.skills) ? t.skills.filter((s) => typeof s === 'string').slice(0, 20).map((s) => s.slice(0, 60)) : [],
      resume,
      callbackUrl: callback,
    },
  };
}

/**
 * options:
 *   apiKey          the key Talo sends (Talo's INTERVIEW_TOOL_KEY)
 *   webhookSecret   shared with Talo (Talo's INTERVIEW_TOOL_WEBHOOK_SECRET)
 *   taloOrigins     the Talo sites allowed as callback_url, e.g. ['https://talo.hevo-talo.workers.dev'].
 *                   Any other callback_url is refused, so the tool never posts to an address a caller chose.
 *   store           { findByRef(ref), insert(record) → true | false (false: talo_ref already there), update(ref, fields) }
 *   createInterview async (candidate) → { id, status?, interviewUrl? }: the tool's own code. Called at
 *                   most once per talo_ref, even if Talo sends twice.
 */
export function createTaloReceiver(options) {
  const { apiKey, webhookSecret, taloOrigins = [], store, createInterview, fetchImpl = globalThis.fetch, log = console } = options || {};
  if (!apiKey || String(apiKey).length < 16) throw new Error('apiKey (16+ characters) is required');
  if (!webhookSecret || String(webhookSecret).length < 16) throw new Error('webhookSecret (16+ characters) is required');
  if (!store || !createInterview) throw new Error('store and createInterview are required');
  const origins = new Set(taloOrigins.map((o) => new URL(o).origin));
  const callbackAllowed = (u) => {
    try { const x = new URL(u); return x.protocol === 'https:' && origins.has(x.origin) && x.pathname === '/api/integrations/interview-tool/result'; } catch { return false; }
  };
  const reply = (rec) => ({ id: rec.id, status: rec.status || 'invited', ...(rec.interviewUrl ? { interview_url: rec.interviewUrl } : {}) });

  /** Talo → tool. request = { method, headers, rawBody (string) }. Returns { status, body }. */
  async function handleCandidate({ method, headers, rawBody }) {
    if (method !== 'POST') return out(405, { error: 'Method not allowed' });
    if (!(await sameSecret(header(headers, 'authorization'), `Bearer ${apiKey}`))) return out(401, { error: 'Unauthorized' });
    if (typeof rawBody !== 'string' || rawBody.length > MAX_BODY) return out(413, { error: 'Too large' });
    let b;
    try { b = JSON.parse(rawBody); } catch { return out(400, { error: 'Body must be JSON' }); }
    const p = parseCandidate(b || {});
    if (p.error) return out(400, { error: p.error });
    const idem = header(headers, 'idempotency-key');
    if (idem && idem !== p.candidate.taloRef) return out(400, { error: 'Idempotency-Key must equal talo_ref' });
    if (!callbackAllowed(p.candidate.callbackUrl)) return out(400, { error: 'callback_url is not a known Talo site' });
    const existing = await store.findByRef(p.candidate.taloRef);
    if (existing && existing.id) return out(200, reply(existing));
    // Claim the talo_ref first (unique), so two Sends at the same moment make one interview.
    const claimed = await store.insert({ taloRef: p.candidate.taloRef, callbackUrl: p.candidate.callbackUrl, status: 'pending', createdAt: new Date().toISOString() });
    if (!claimed) {
      const other = await store.findByRef(p.candidate.taloRef);
      return other && other.id ? out(200, reply(other)) : out(409, { error: 'Already being created; send again in a moment' });
    }
    try {
      const made = await createInterview(p.candidate);
      if (!made || !made.id) throw new Error('createInterview returned no id');
      const rec = { id: String(made.id), status: EVENTS.includes(made.status) ? made.status : 'invited', interviewUrl: made.interviewUrl || null };
      await store.update(p.candidate.taloRef, rec);
      return out(201, reply(rec));
    } catch (err) {
      await store.update(p.candidate.taloRef, { status: 'failed' }).catch(() => {});
      await store.remove?.(p.candidate.taloRef).catch?.(() => {});
      log.error?.('Talo handoff failed:', err);
      return out(500, { error: 'Could not create the interview' });
    }
  }

  /**
   * Tool → Talo: tell Talo what happened. Call it whenever the interview's state changes.
   * fields: { externalId?, score?, maxScore?, verdict?, reportUrl?, interviewUrl? }.
   * Retries network errors and 5xx (3 tries, 1 s, 4 s); a 4xx is final.
   */
  async function notifyTalo(taloRef, event, fields = {}) {
    if (!EVENTS.includes(event)) throw new Error(`event must be one of ${EVENTS.join(', ')}`);
    const rec = await store.findByRef(taloRef);
    if (!rec || !rec.callbackUrl) throw new Error(`Unknown talo_ref ${taloRef}`);
    if (!callbackAllowed(rec.callbackUrl)) throw new Error('Stored callback_url is not a known Talo site');
    const payload = {
      talo_ref: taloRef, event,
      ...(fields.externalId ?? rec.id ? { external_id: String(fields.externalId ?? rec.id) } : {}),
      ...(typeof fields.score === 'number' ? { score: fields.score } : {}),
      ...(typeof fields.maxScore === 'number' ? { max_score: fields.maxScore } : {}),
      ...(fields.verdict ? { verdict: String(fields.verdict).slice(0, 300) } : {}),
      ...(fields.reportUrl ? { report_url: fields.reportUrl } : {}),
      ...(fields.interviewUrl ? { interview_url: fields.interviewUrl } : {}),
    };
    const body = JSON.stringify(payload);
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, attempt === 1 ? 1000 : 4000));
      const ts = String(Math.floor(Date.now() / 1000)); // fresh each try: Talo allows 5 minutes
      try {
        const res = await fetchImpl(rec.callbackUrl, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000), body,
          headers: { 'Content-Type': 'application/json', 'X-Talo-Timestamp': ts, 'X-Talo-Signature': `sha256=${await hmacHex(webhookSecret, `${ts}.${body}`)}` },
        });
        if (res.status >= 200 && res.status < 300) { await store.update(taloRef, { status: event }); return { ok: true, status: res.status }; }
        last = res.status;
        if (res.status < 500) return { ok: false, status: res.status }; // wrong secret, unknown ref, bad body: retrying won't help
      } catch (err) { last = err?.message || 'network error'; }
    }
    return { ok: false, status: last };
  }

  return { handleCandidate, notifyTalo };
}

/** Exported for tests and for anyone checking a signature by hand. */
export { hmacHex as signHex };
