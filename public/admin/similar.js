/* Talo: similar answers (admin, Overview → Similar answers). Compares every pair of
   answers to the same question in the staff member's browser (the data comes from
   GET /api/admin/similar) and lists the pairs that are close.

   How: each answer becomes a set of overlapping pieces ("shingles"): 5 tokens in a row
   for code, 4 words in a row for prose. In Python / DSA code, names are replaced by "v"
   so renaming variables doesn't hide a copy; comments are dropped. Two answers' score is
   the share of their pieces they have in common, where pieces many candidates use (the
   textbook way to solve it) count for little and rare ones count for a lot. Very short
   answers are skipped: they can't be told apart. It's a pointer for a person to read
   both answers, never proof. */
(function () {
  'use strict';
  const CODE = new Set(['sql', 'python', 'dsa', 'scenario']);
  const MIN_CODE_TOKENS = 20, MIN_WORDS = 30;
  const KEEP = new Set(('def return if elif else for while in not and or is none true false class import from try except finally with as lambda yield pass break continue ' +
    'function var let const new this null undefined public private static void int long double float char bool boolean string string[] vector map set list dict len range print ' +
    'count sum min max abs sorted enumerate zip append pop push len size length').split(' ')); // names kept when renaming variables (not SQL: SQL isn't renamed)

  function stripComments(t, cat) {
    let s = t.replace(/\/\*[\s\S]*?\*\//g, ' ');
    s = cat === 'sql' ? s.replace(/--[^\n]*/g, ' ') : s.replace(/(^|[^:])\/\/[^\n]*/g, '$1 ').replace(/#[^\n]*/g, ' ');
    return s;
  }
  /** The pieces of one answer, or null if it's too short to judge. */
  function shingles(text, cat) {
    const code = CODE.has(cat) && cat !== 'scenario' ? true : cat === 'scenario' ? /\b(def|return|for|while)\b|[{};=]/.test(text) : false;
    let toks, raw;
    if (code) {
      toks = (stripComments(text, cat).toLowerCase().match(/[a-z_][a-z0-9_]*|\d+(?:\.\d+)?|'[^'\n]*'|"[^"\n]*"|[^\s\w]/g) || []);
      raw = toks.join(' ');
      if (cat !== 'sql') toks = toks.map((w) => (/^[a-z_]/.test(w) && !KEEP.has(w) ? 'v' : w));
      if (toks.length < MIN_CODE_TOKENS) return null;
    } else {
      toks = text.toLowerCase().match(/[a-z0-9']+/g) || [];
      if (toks.length < MIN_WORDS) return null;
    }
    const k = code ? 5 : 4;
    const out = new Set();
    for (let i = 0; i + k <= toks.length; i++) out.add(toks.slice(i, i + k).join('\u0001'));
    out.raw = raw != null ? raw : toks.join(' '); // the same text apart from spacing and comments (names kept)
    out.rawLen = toks.length;
    return out;
  }

  // Fingerprints (copy check against past drives): a MinHash of an answer's own pieces,
  // 64 numbers. The answer can't be rebuilt from it; two fingerprints agree in roughly
  // the share of pieces the two answers have in common.
  const SIG = 64;
  const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
  function signature(pieces) {
    const sig = new Uint32Array(SIG).fill(0xffffffff);
    for (const p of pieces) {
      const h = fnv(p);
      for (let i = 0; i < SIG; i++) {
        let x = Math.imul(h ^ Math.imul(i + 1, 0x9e3779b1), 0x85ebca6b) >>> 0;
        x = (x ^ (x >>> 13)) >>> 0; x = Math.imul(x, 0xc2b2ae35) >>> 0; x = (x ^ (x >>> 16)) >>> 0;
        if (x < sig[i]) sig[i] = x;
      }
    }
    let bin = ''; const bytes = new Uint8Array(sig.buffer);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function sigSimilarity(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    const x = new Uint32Array(Uint8Array.from(atob(a), (c) => c.charCodeAt(0)).buffer), y = new Uint32Array(Uint8Array.from(atob(b), (c) => c.charCodeAt(0)).buffer);
    let same = 0; for (let i = 0; i < x.length; i++) if (x[i] === y[i]) same++;
    return same / x.length;
  }

  /** Pairs of answers to one question scoring at least `min` (0 to 1), best first. */
  function comparePairs(items, cat, min) {
    const docs = items.map((it) => ({ ...it, sh: shingles(it.t, cat) })).filter((d) => d.sh && d.sh.size);
    const n = docs.length;
    if (n < 1) return { pairs: [], compared: 0, sigs: [] };
    const df = new Map();
    for (const d of docs) for (const s of d.sh) df.set(s, (df.get(s) || 0) + 1);
    // Pieces many candidates share are the standard way to write it, not copying: they're
    // left out entirely (as plagiarism tools do with "base code"). What remains is what
    // makes each answer its own; rarer pieces weigh more.
    const commonAt = Math.max(3, Math.ceil(n * 0.1));
    const own = docs.map((d) => [...d.sh].filter((s) => df.get(s) <= commonAt));
    const w = (s) => Math.log((n + 1) / df.get(s));
    const total = own.map((l) => l.reduce((t, s) => t + w(s), 0));
    const MIN_OWN = 8; // an answer with fewer pieces of its own is too standard to tell apart
    // Fingerprints of the answers distinctive enough to match against past drives.
    const sigs = own.map((l, i) => (l.length >= MIN_OWN ? { c: docs[i].c, sig: signature(l) } : null)).filter(Boolean);
    if (n < 2) return { pairs: [], compared: n, sigs };
    const inv = new Map();
    own.forEach((l, i) => { if (l.length < MIN_OWN) return; for (const s of l) { let x = inv.get(s); if (!x) inv.set(s, (x = [])); x.push(i); } });
    const shared = new Map();
    for (const [s, list] of inv) {
      if (list.length < 2) continue;
      const ws = w(s);
      for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) {
        const key = list[a] * n + list[b];
        shared.set(key, (shared.get(key) || 0) + ws);
      }
    }
    const pairs = [];
    // The same text, character for character apart from spacing and comments, from
    // several candidates: one group, if it isn't just the standard answer. A long
    // identical answer that is also standard is listed, marked as such.
    const same = new Map();
    docs.forEach((d, i) => { let l = same.get(d.sh.raw); if (!l) same.set(d.sh.raw, (l = [])); l.push(i); });
    const grouped = new Set();
    for (const idx of same.values()) {
      if (idx.length < 2) continue;
      const d = docs[idx[0]];
      const standard = own[idx[0]].length < MIN_OWN;
      if (standard && d.sh.rawLen < 80) continue; // short and textbook: coincidence is likely
      pairs.push({ members: idx.map((i) => docs[i].c), score: 1, identical: true, standard });
      idx.forEach((i) => grouped.add(i));
    }
    for (const [key, inter] of shared) {
      const i = Math.floor(key / n), j = key % n;
      if (grouped.has(i) && grouped.has(j) && docs[i].sh.raw === docs[j].sh.raw) continue;
      const score = inter / Math.max(1e-9, total[i] + total[j] - inter);
      if (score >= min) pairs.push({ members: [docs[i].c, docs[j].c], score: Math.min(score, 0.999) });
    }
    pairs.sort((x, y) => y.score - x.score);
    return { pairs, compared: n, sigs };
  }

  /** Everything: { rows: [{ q, a, b, score }], compared } for every question. */
  function run(data, opts) {
    const min = (opts && opts.min) || 0.6;
    const pastMin = (opts && opts.pastMin) || 0.7;
    const byQ = new Map();
    for (const a of data.answers) { let l = byQ.get(a.q); if (!l) byQ.set(a.q, (l = [])); l.push(a); }
    const qs = new Map(data.questions.map((q) => [q.id, q]));
    const pastByQ = new Map();
    for (const p of data.past || []) { let l = pastByQ.get(p.q); if (!l) pastByQ.set(p.q, (l = [])); l.push(p); }
    const rows = [], prints = []; let compared = 0;
    for (const [qid, items] of byQ) {
      const q = qs.get(qid); if (!q) continue;
      const r = comparePairs(items, q.category, min);
      compared += r.compared;
      for (const p of r.pairs) rows.push({ q: qid, ...p });
      for (const s of r.sigs) {
        prints.push({ q: qid, c: s.c, sig: s.sig });
        // Close to an answer from an earlier drive (only its fingerprint is kept).
        let best = null;
        for (const p of pastByQ.get(qid) || []) { const sc = sigSimilarity(s.sig, p.sig); if (sc >= pastMin && (!best || sc > best.score)) best = { score: sc, label: p.label, at: p.at }; }
        if (best) rows.push({ q: qid, members: [s.c], score: Math.min(best.score, 0.999), past: best });
      }
    }
    rows.sort((x, y) => y.score - x.score);
    return { rows, compared, prints };
  }

  window.TaloSimilar = { shingles, comparePairs, run, signature, sigSimilarity };
})();
