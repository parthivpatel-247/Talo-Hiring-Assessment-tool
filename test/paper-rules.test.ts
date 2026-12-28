import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { migrate, req, seedQuestions, seedCandidate, adminCookie, panelCookie, candidateCookie } from './helpers';
import { cleanTags, validateRules } from '../src/lib/paper-rules';

/** Question tags and paper rules (src/lib/paper-rules.ts, src/lib/randomize.ts). */
const send = (cookie: string, body: unknown, method = 'PUT'): RequestInit => ({ method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('Tags and paper rules', () => {
  let mgr = '';
  beforeEach(async () => {
    await migrate(); await seedQuestions(); mgr = await adminCookie();
    // A bigger SQL pool: 2 easy, 2 hard (one tagged joins), and the seed's mediums.
    await req('/api/admin/questions', { headers: { Cookie: mgr } }); // tags column
    const add = (id: string, diff: string, tags: string | null) => env.DB.prepare("INSERT INTO question_bank (id, category, prompt, reference_answer, marks, difficulty, status, active, tags) VALUES (?, 'sql', ?, 'SELECT 1', 3, ?, 'active', 1, ?)").bind(id, `Prompt ${id}`, diff, tags).run();
    await add('e1', 'easy', 'filters'); await add('e2', 'easy', null); await add('h1', 'hard', 'joins,window functions'); await add('h2', 'hard', 'subqueries');
    await req('/api/admin/assessment-length', send(mgr, { counts: { sql: 2, python: 1, dsa: 1, scenario: 1, mcq: 0 }, minutes: 60 }, 'POST'));
  });

  it('tags are cleaned and saved on add, edit and import, and listed', async () => {
    expect(cleanTags(' Joins,  WINDOW functions, joins ,')).toEqual({ ok: true, value: 'joins,window functions' });
    expect(cleanTags('x'.repeat(31)).ok).toBe(false);
    expect(cleanTags(Array.from({ length: 9 }, (_, i) => `t${i}`)).ok).toBe(false);
    const add = await (await req('/api/admin/questions', send(mgr, { category: 'sql', prompt: 'Tagged?', enrich: false, tags: 'Joins, CTE' }, 'POST'))).json<any>();
    expect((await req(`/api/admin/questions/${add.id}`, send(mgr, { tags: 'cte, recursion' }))).status).toBe(200);
    expect((await req(`/api/admin/questions/${add.id}`, send(await panelCookie(), { tags: 'x' }))).status).toBe(403);
    await req('/api/admin/questions/bulk-import', send(mgr, { questions: [{ category: 'python', prompt: 'Imported tagged', tags: ['Strings', 'two pointers'] }] }, 'POST'));
    const qs = (await (await req('/api/admin/questions', { headers: { Cookie: mgr } })).json<any>()).questions;
    expect(qs.find((q: any) => q.id === add.id).tags).toBe('cte,recursion');
    expect(qs.find((q: any) => q.prompt === 'Imported tagged').tags).toBe('strings,two pointers');
  });

  it('rules are validated against Assessment length and every paper meets them', async () => {
    expect((await req('/api/admin/paper-rules', send(await panelCookie(), { rules: [] }))).status).toBe(403);
    expect((await req('/api/admin/paper-rules', send(mgr, { rules: [{ category: 'sql', count: 1 }] }))).status).toBe(400); // no difficulty or tag
    expect((await req('/api/admin/paper-rules', send(mgr, { rules: [{ category: 'sql', difficulty: 'easy', count: 3 }] }))).status).toBe(400); // more than 2 SQL
    const ok = await req('/api/admin/paper-rules', send(mgr, { rules: [{ category: 'sql', difficulty: 'easy', count: 1 }, { category: 'sql', difficulty: 'hard', tag: 'Joins', count: 1 }] }));
    expect(ok.status).toBe(200);
    const body = await ok.json<any>();
    expect(body.rules[1]).toEqual({ category: 'sql', difficulty: 'hard', tag: 'joins', count: 1 });
    expect(body.available).toEqual([2, 1]);
    expect(body.tags.map((t: any) => t.tag)).toContain('window functions');
    // Lowering SQL below the rules is refused.
    expect((await req('/api/admin/assessment-length', send(mgr, { counts: { sql: 1, python: 1, dsa: 1, scenario: 1, mcq: 0 }, minutes: 60 }, 'POST'))).status).toBe(400);

    // Six candidates: each gets one easy SQL and the hard joins one.
    for (let i = 0; i < 6; i++) {
      await seedCandidate(`r${i}`, `r${i}@x.com`, 'part2_ready');
      const c = (await candidateCookie(`r${i}@x.com`)).cookie;
      const st = await (await req('/api/candidate/part1/start', send(c, {}, 'POST'))).json<any>();
      const sqlIds = st.questions.filter((q: any) => q.category === 'sql').map((q: any) => q.id).sort();
      expect(sqlIds).toHaveLength(2);
      expect(sqlIds).toContain('h1');
      expect(sqlIds.some((id: string) => id === 'e1' || id === 'e2')).toBe(true);
    }
    // An "Every candidate" question counts toward a rule it matches: pin h2 (hard,
    // subqueries) and ask for "1 SQL · hard": h2 fills it, and the other is drawn freely.
    await env.DB.prepare("UPDATE question_bank SET required = 1 WHERE id = 'h2'").run();
    await req('/api/admin/paper-rules', send(mgr, { rules: [{ category: 'sql', difficulty: 'hard', count: 1 }] }));
    await seedCandidate('p1', 'p1@x.com', 'part2_ready');
    const cp = (await candidateCookie('p1@x.com')).cookie;
    const sp = await (await req('/api/candidate/part1/start', send(cp, {}, 'POST'))).json<any>();
    const sqlP = sp.questions.filter((q: any) => q.category === 'sql').map((q: any) => q.id);
    expect(sqlP).toContain('h2');
    expect(sqlP).toHaveLength(2);
    await env.DB.prepare("UPDATE question_bank SET required = 0 WHERE id = 'h2'").run();
    await req('/api/admin/paper-rules', send(mgr, { rules: [{ category: 'sql', difficulty: 'easy', count: 1 }, { category: 'sql', difficulty: 'hard', tag: 'Joins', count: 1 }] }));
    // Not enough matching questions: the candidate is told the test isn't ready.
    await env.DB.prepare("UPDATE question_bank SET active = 0 WHERE id = 'h1'").run();
    await seedCandidate('r9', 'r9@x.com', 'part2_ready');
    const c9 = (await candidateCookie('r9@x.com')).cookie;
    expect((await req('/api/candidate/part1/start', send(c9, {}, 'POST'))).status).toBeGreaterThanOrEqual(400);
  });

  it('a rule for a type candidates get none of is refused', () => {
    expect(validateRules([{ category: 'mcq', tag: 'x', count: 1 }], { sql: 1, python: 1, dsa: 1, scenario: 1, mcq: 0 }).ok).toBe(false);
  });
});
