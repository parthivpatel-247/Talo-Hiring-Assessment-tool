import type { Env } from '../types';
import { ensurePart3Schema, seedDefaultPart3 } from './part3bank';
import { ensurePerfSchema, ensureRequiredCol, newId } from './db';
import { getDocsConfig, DocsPoolTooSmall } from './team';
import { getSupportCounts, WRITTEN_CATEGORIES } from './supportconfig';
import { getFeatures, ensureFeatureCols } from './features';
import { ensureTagsCol, getPaperRules, ruleMatches, ruleLabel } from './paper-rules';

/**
 * Assigns each candidate a Part 1 set (N SQL + M Python + DSA + Scenario) by a
 * LEAST-USED ROTATION: each category's questions are drawn in order of how many
 * students have seen them so far (fewest first), with a random tie-break among
 * equally-used questions. So the whole bank is cycled through before any question
 * repeats, repeats are spread as evenly as the pool allows, and a candidate never
 * sees a question twice across attempts (their own history is excluded). No
 * question repeats within a single student's set.
 */
// A candidate's lifetime "seen" set lives in part1_seen — every question ever
// assigned to them, across ALL attempts. Unlike part1_assignments (which a retake
// deletes), it is never cleared, so a retake excludes everything already seen.
// part1_seen and the question_usage counter are created by ensurePerfSchema.

async function seenQuestionIds(env: Env, candidateId: string): Promise<Set<string>> {
  try {
    const rows = await env.DB.prepare('SELECT question_id FROM part1_seen WHERE candidate_id = ?')
      .bind(candidateId)
      .all<{ question_id: string }>();
    return new Set((rows.results ?? []).map((r) => r.question_id));
  } catch {
    return new Set();
  }
}

/** The support bank can't give this candidate a full Part 1 (too few active questions in a
 *  type, or more "every candidate" questions than the type's count). The candidate is told
 *  the test isn't ready; the reason, for the manager, goes to the log and the Overview. */
export class SupportPart1TooSmall extends Error {}

export async function assignPart1Questions(env: Env, candidateId: string): Promise<void> {
  const existing = await env.DB.prepare('SELECT 1 FROM part1_assignments WHERE candidate_id = ?')
    .bind(candidateId)
    .first();
  if (existing) return; // idempotent

  await ensurePerfSchema(env);
  const seen = await seenQuestionIds(env, candidateId); // exclude on retakes

  // Questions per type: what the manager set in admin (Assessment length), else
  // wrangler.toml. Questions marked "Every candidate" are always in their type's
  // share; the rest of that share is drawn by least-used rotation.
  await ensureRequiredCol(env);
  const counts = await getSupportCounts(env);
  const sqlCount = counts.sql;
  const pyCount = counts.python;
  const dsaCount = counts.dsa;
  const scenarioCount = counts.scenario;
  const mcqCount = counts.mcq;

  // Part 1 draws only from Part 1 questions (Part 2 questions sit in the same bank).
  await ensureFeatureCols(env);
  const features = await getFeatures(env);
  await ensureTagsCol(env);
  const rules = await getPaperRules(env);
  const pinnedRows = (await env.DB.prepare(
    "SELECT id, category, difficulty, tags FROM question_bank WHERE active = 1 AND deleted_at IS NULL AND required = 1 AND COALESCE(part, 1) = 1 AND category IN ('sql','python','dsa','scenario','mcq') ORDER BY created_at, rowid"
  ).all<{ id: string; category: string; difficulty: string | null; tags: string | null }>()).results ?? [];
  const pinned = (cat: string) => pinnedRows.filter((r) => r.category === cat).map((r) => r.id);
  // The optional Part 1 questions of all four types in ONE read (one counter row each),
  // instead of one read per type: the draw below picks from it per type.
  const pool = (await env.DB.prepare(
    `SELECT qb.id AS id, qb.category AS category, qb.difficulty AS difficulty, qb.tags AS tags, COALESCE(u.uses, 0) AS uses
     FROM question_bank qb
     LEFT JOIN question_usage u ON u.question_id = qb.id
     WHERE qb.category IN ('sql','python','dsa','scenario','mcq') AND qb.active = 1 AND qb.deleted_at IS NULL
       AND COALESCE(qb.required, 0) = 0 AND COALESCE(qb.part, 1) = 1`
  ).all<{ id: string; category: string; difficulty: string | null; tags: string | null; uses: number }>()).results ?? [];
  const pinnedPicked: string[] = [];
  const drawnPicked: string[] = [];
  const draw = (cat: 'sql' | 'python' | 'dsa' | 'scenario' | 'mcq', count: number) => {
    const must = pinned(cat).slice(0, count);
    if (pinned(cat).length > count) {
      throw new SupportPart1TooSmall(`${cat.toUpperCase()} has ${pinned(cat).length} questions every candidate must get, but each candidate gets only ${count}. Raise the ${cat.toUpperCase()} count in Assessment length or untick some.`);
    }
    // Paper rules for this type first: "Every candidate" questions count toward a rule
    // they match (each toward one rule), then the rule's remaining questions are drawn
    // from the questions that match it. The rest of the type is drawn from all of it.
    const taken = new Set(must);
    const credited = new Set<string>();
    const drawn: string[] = [];
    const catRules = rules.filter((r) => r.category === cat);
    const ruled = catRules.reduce((n, r) => n + r.count, 0);
    if (ruled > count) throw new SupportPart1TooSmall(`The ${cat.toUpperCase()} paper rules ask for ${ruled} questions, but each candidate gets ${count} ${cat.toUpperCase()}. Lower the rules or raise the count in Assessment length.`);
    for (const rule of catRules) {
      const have = pinnedRows.filter((r) => r.category === cat && taken.has(r.id) && !credited.has(r.id) && ruleMatches(rule, r)).slice(0, rule.count);
      have.forEach((r) => credited.add(r.id));
      const need = rule.count - have.length;
      if (need <= 0) continue;
      const got = pickFromPool(pool.filter((q) => q.category === cat && !taken.has(q.id) && ruleMatches(rule, q)), need, seen);
      if (got.length < need) throw new SupportPart1TooSmall(`The paper rule "${ruleLabel(rule)}" needs ${rule.count} active Part 1 questions that match, but the bank has ${have.length + got.length}. Tag or add more, or change the rule.`);
      got.forEach((id) => taken.add(id));
      drawn.push(...got);
    }
    drawn.push(...pickFromPool(pool.filter((q) => q.category === cat && !taken.has(q.id)), count - must.length - drawn.length, seen));
    pinnedPicked.push(...must);
    drawnPicked.push(...drawn);
    return [...must, ...drawn];
  };
  const sqlIds = draw('sql', sqlCount);
  const pyIds = draw('python', pyCount);
  const dsaIds = draw('dsa', dsaCount);
  const scenarioIds = draw('scenario', scenarioCount);
  const mcqIds = draw('mcq', mcqCount);

  if (sqlIds.length < sqlCount || pyIds.length < pyCount || dsaIds.length < dsaCount || scenarioIds.length < scenarioCount || mcqIds.length < mcqCount) {
    throw new SupportPart1TooSmall(
      `Question bank too small: need ${sqlCount} SQL + ${pyCount} Python + ${dsaCount} DSA + ${scenarioCount} Scenario + ${mcqCount} MCQ active questions, ` +
      `have ${sqlIds.length} + ${pyIds.length} + ${dsaIds.length} + ${scenarioIds.length} + ${mcqIds.length}.`
    );
  }

  const picked = [...sqlIds, ...pyIds, ...dsaIds, ...scenarioIds, ...mcqIds];
  // "Chosen questions last" (Assessment settings): the random questions come first in
  // a shuffled order and the "every candidate" ones last, in the order they were added
  // (as on the writers' site). Off: the whole set is shuffled, as before.
  const ordered = features.pinnedLast
    ? [...shuffle(drawnPicked), ...pinnedRows.map((r) => r.id).filter((id) => pinnedPicked.includes(id))]
    : shuffle(picked);
  // The whole set goes in as ONE statement, and only if the candidate has no set yet,
  // so overlapping prepare/start calls can't give one candidate two sets (the
  // statement is atomic; migration 0017's UNIQUE(candidate_id, position) backs it
  // up). json_each keeps the order: key 0 is position 0.
  await env.DB.prepare(
    `INSERT OR IGNORE INTO part1_assignments (candidate_id, question_id, position)
     SELECT ?, j.value, CAST(j.key AS INTEGER) FROM json_each(?) AS j
     WHERE NOT EXISTS (SELECT 1 FROM part1_assignments WHERE candidate_id = ?)`
  ).bind(candidateId, JSON.stringify(ordered), candidateId).run();
  // Book-keep only what was actually kept (a losing overlapping call keeps nothing).
  const kept = await env.DB.prepare('SELECT question_id FROM part1_assignments WHERE candidate_id = ?')
    .bind(candidateId)
    .all<{ question_id: string }>();
  const chosen = (kept.results ?? []).map((r) => r.question_id).filter((q) => picked.includes(q));
  if (!chosen.length) return;

  // Record everything this candidate has now seen (so a future retake excludes it),
  // and bump the per-question usage counter for questions NEW to this candidate —
  // the counter is "distinct students who have seen it", so a top-up repeat of a
  // question they already saw doesn't count twice. Two statements in all.
  await recordSeen(env, candidateId, chosen, seen);
}

/**
 * Pick `count` active question ids from a category by LEAST-USED ROTATION.
 *
 * Goal: every candidate gets the questions seen by the FEWEST students so far, so
 * the whole bank is cycled through before any question repeats — repeats are
 * minimised and spread as evenly as the pool allows. With a pool of P questions
 * and S students, each question is used either floor(S/P) or ceil(S/P) times.
 *
 *   - "times seen" = number of DISTINCT students who have ever been assigned the
 *     question, kept in the small question_usage counter (one row per question,
 *     bumped on assignment, never dropped by a retake). So the rotation reads ~one
 *     row per question instead of re-counting every past assignment.
 *   - FAIRNESS PER CANDIDATE: the `exclude` set (everything this candidate has
 *     already seen) is skipped first, so a retake is a genuinely fresh paper.
 *   - RANDOM TIE-BREAK: among questions with the SAME least-used count, one is
 *     chosen at random (key = uses + random in [0,1)), so two students sitting at
 *     the same usage tier don't deterministically get the same question — yet the
 *     ordering by usage is never violated.
 *
 * If excluding the seen set leaves too few questions (a candidate past the pool
 * size on repeated retakes), we top up from the seen ones by the same ordering,
 * so assignment never fails.
 */
async function pickLeastUsed(
  env: Env,
  category: 'sql' | 'python' | 'dsa' | 'scenario' | 'part1' | 'part2' | null,
  count: number,
  exclude: Set<string> = new Set(),
  optionalOnly = false,
  supportPart?: 1 | 2
): Promise<string[]> {
  if (count <= 0) return [];
  // Reads only this category's pool (via idx_qbank_cat_active) plus one counter row
  // per question — not the whole assignment history, which grew with every student.
  // Support: supportPart limits the pool to Part 1 or Part 2 questions; category null
  // (support Part 2) draws across all four types.
  const where = [
    category ? 'qb.category = ?' : `qb.category IN (${WRITTEN_CATEGORIES.map((c) => `'${c}'`).join(',')})`,
    'qb.active = 1', 'qb.deleted_at IS NULL',
    ...(optionalOnly ? ['COALESCE(qb.required, 0) = 0'] : []),
    ...(supportPart ? ['COALESCE(qb.part, 1) = ?'] : []),
  ];
  const binds: (string | number)[] = [...(category ? [category] : []), ...(supportPart ? [supportPart] : [])];
  const rows = await env.DB.prepare(
    `SELECT qb.id AS id, COALESCE(u.uses, 0) AS uses
     FROM question_bank qb
     LEFT JOIN question_usage u ON u.question_id = qb.id
     WHERE ${where.join(' AND ')}`
  )
    .bind(...binds)
    .all<{ id: string; uses: number }>();
  return pickFromPool(rows.results ?? [], count, exclude);
}

/** The least-used rotation itself, on a pool already read (see pickLeastUsed). */
function pickFromPool(pool: { id: string; uses: number }[], count: number, exclude: Set<string>): string[] {
  if (count <= 0) return [];
  // Lower key wins. The integer usage dominates; the random fraction only breaks
  // ties within the same usage count.
  const keyOf = (uses: number) => Number(uses) + Math.random();

  const fresh = pool.filter((q) => !exclude.has(q.id)).map((q) => ({ id: q.id, key: keyOf(q.uses) }));
  fresh.sort((a, b) => a.key - b.key);
  const picked = fresh.slice(0, count).map((k) => k.id);

  if (picked.length < count) {
    const used = new Set(picked);
    const rest = pool
      .filter((q) => exclude.has(q.id) && !used.has(q.id))
      .map((q) => ({ id: q.id, key: keyOf(q.uses) }));
    rest.sort((a, b) => a.key - b.key);
    for (const r of rest) {
      if (picked.length >= count) break;
      picked.push(r.id);
    }
  }
  return picked;
}

/**
 * Assign each candidate their Part 3 set: N buggy_fix + M scenario questions,
 * drawn randomly from the active Part 3 bank. Self-heals the schema and, if the
 * bank is empty, seeds the built-in default questions first — so Part 3 works
 * even if the admin never manually seeded and migrations weren't run. Never
 * throws for a too-small bank (Part 3 must never block finishing the assessment):
 * it assigns as many of each kind as exist.
 */
export async function assignPart3Questions(env: Env, candidateId: string): Promise<void> {
  await ensurePart3Schema(env);
  const existing = await env.DB.prepare('SELECT 1 FROM part3_assignments WHERE candidate_id = ?')
    .bind(candidateId)
    .first();
  if (existing) return; // idempotent

  // Auto-seed the built-in bank the first time it's needed and still empty.
  const count = await env.DB.prepare('SELECT COUNT(*) as n FROM part3_questions WHERE active = 1').first<{ n: number }>();
  if (!count || count.n === 0) {
    await seedDefaultPart3(env);
  }

  const buggyCount = Number(env.PART3_BUGGY_PER_STUDENT ?? 1);
  const scenarioCount = Number(env.PART3_SCENARIO_PER_STUDENT ?? 1);

  const buggyPool = await env.DB.prepare("SELECT id FROM part3_questions WHERE kind = 'buggy_fix' AND active = 1")
    .all<{ id: string }>();
  const scenarioPool = await env.DB.prepare("SELECT id FROM part3_questions WHERE kind = 'scenario' AND active = 1")
    .all<{ id: string }>();

  const buggyIds = shuffle(buggyPool.results?.map((r) => r.id) ?? []).slice(0, buggyCount);
  const scenarioIds = shuffle(scenarioPool.results?.map((r) => r.id) ?? []).slice(0, scenarioCount);

  // buggy first, then scenario (stable ordering the candidate sees).
  const ordered = [...buggyIds, ...scenarioIds];
  if (!ordered.length) return; // nothing to assign — candidate will simply finish

  const stmt = env.DB.prepare(
    'INSERT OR IGNORE INTO part3_assignments (candidate_id, question_id, position) VALUES (?, ?, ?)'
  );
  await env.DB.batch(ordered.map((qId, i) => stmt.bind(candidateId, qId, i)));
}

/* ------------------------------------------------------------------ *
 * Writers site (TEAM = "docs") — two parts, each drawn from its own bank.
 * Part 1 questions live in category 'part1', Part 2 in 'part2'. Both use the
 * same least-used rotation with a random tie-break as the support test, so
 * the draw is random but spreads questions evenly across the cohort.
 * ------------------------------------------------------------------ */

/** Record what a candidate has seen (so a retake gets fresh questions) and bump usage. */
async function recordSeen(env: Env, candidateId: string, chosen: string[], seen: Set<string>): Promise<void> {
  try {
    const fresh = chosen.filter((qId) => !seen.has(qId));
    // Two set-based statements however many questions there are (a part can hold
    // 20+ short items), instead of one statement per question.
    const stmts = [
      env.DB.prepare('INSERT OR IGNORE INTO part1_seen (candidate_id, question_id) SELECT ?, value FROM json_each(?)')
        .bind(candidateId, JSON.stringify(chosen)),
    ];
    if (fresh.length) {
      stmts.push(env.DB.prepare(
        'INSERT INTO question_usage (question_id, uses) SELECT value, 1 FROM json_each(?) WHERE true ON CONFLICT(question_id) DO UPDATE SET uses = uses + 1'
      ).bind(JSON.stringify(fresh)));
    }
    await env.DB.batch(stmts);
  } catch { /* best effort */ }
}

/** Writers Part 1: N random questions from the Part 1 bank into part1_assignments. */
export async function assignDocsPart1(env: Env, candidateId: string): Promise<void> {
  const existing = await env.DB.prepare('SELECT 1 FROM part1_assignments WHERE candidate_id = ?').bind(candidateId).first();
  if (existing) return; // idempotent — the same set survives reloads and Resume
  await ensurePerfSchema(env);
  await ensureRequiredCol(env);
  const need = (await getDocsConfig(env)).part1.questions;
  const seen = await seenQuestionIds(env, candidateId);
  // Questions marked "every candidate gets this" are always in the set; the rest of
  // the set is drawn from the other Part 1 questions by least-used rotation. The drawn
  // questions are shuffled and come first; the required ones always come last, in the
  // order they were added to the bank (e.g. Q11 Exercise I, Q12 Exercise II).
  const required = ((await env.DB.prepare(
    "SELECT id FROM question_bank WHERE category = 'part1' AND active = 1 AND deleted_at IS NULL AND required = 1 ORDER BY created_at, rowid"
  ).all<{ id: string }>()).results ?? []).map((r) => r.id);
  if (required.length > need) {
    throw new DocsPoolTooSmall('part1', need, required.length,
      `Part 1 has ${required.length} questions every candidate must get, but each candidate gets only ${need}. Raise Part 1's question count or untick some.`);
  }
  const drawn = await pickLeastUsed(env, 'part1', need - required.length, seen, true);
  const ids = [...required, ...drawn];
  if (ids.length < need) throw new DocsPoolTooSmall('part1', need, ids.length);
  const ordered = [...shuffle(drawn), ...required];
  // The whole set goes in as ONE statement, and only if the candidate has no set yet,
  // so two overlapping calls (prefetch + start) can't give one candidate two sets.
  // json_each keeps the shuffled order: key 0 is position 0. (UNIQUE(candidate_id,
  // position) backs this up.)
  await env.DB.prepare(
    `INSERT OR IGNORE INTO part1_assignments (candidate_id, question_id, position)
     SELECT ?, j.value, CAST(j.key AS INTEGER) FROM json_each(?) AS j
     WHERE NOT EXISTS (SELECT 1 FROM part1_assignments WHERE candidate_id = ?)`
  ).bind(candidateId, JSON.stringify(ordered), candidateId).run();
  const kept = await env.DB.prepare('SELECT question_id FROM part1_assignments WHERE candidate_id = ?').bind(candidateId).all<{ question_id: string }>();
  await recordSeen(env, candidateId, (kept.results ?? []).map((r) => r.question_id), seen);
}

/**
 * Writers Part 2: N random questions from the Part 2 bank, copied into this
 * candidate's part2_questions (the table the Part 2 flow, grading and exports
 * already use). Each copy keeps its source question id, marks and word limit.
 */
export async function assignDocsPart2(env: Env, candidateId: string): Promise<void> {
  const existing = await env.DB.prepare('SELECT 1 FROM part2_questions WHERE candidate_id = ?').bind(candidateId).first();
  if (existing) return; // idempotent
  await ensurePerfSchema(env);
  await ensureRequiredCol(env);
  const need = (await getDocsConfig(env)).part2.questions;
  const seen = await seenQuestionIds(env, candidateId);
  // As in Part 1: questions marked "every candidate gets this" are always in the set,
  // the rest are drawn by least-used rotation. Here they come first.
  const required = ((await env.DB.prepare(
    "SELECT id FROM question_bank WHERE category = 'part2' AND active = 1 AND deleted_at IS NULL AND required = 1 ORDER BY created_at, rowid"
  ).all<{ id: string }>()).results ?? []).map((r) => r.id);
  if (required.length > need) {
    throw new DocsPoolTooSmall('part2', need, required.length,
      `Part 2 has ${required.length} questions every candidate must get, but each candidate gets only ${need}. Raise Part 2's question count or untick some.`);
  }
  const drawn = await pickLeastUsed(env, 'part2', need - required.length, seen, true);
  const ids = [...required, ...drawn];
  if (ids.length < need) throw new DocsPoolTooSmall('part2', need, ids.length);
  const ordered = [...required, ...shuffle(drawn)];
  const rows = await env.DB.prepare(
    `SELECT id, prompt, marks, word_limit FROM question_bank WHERE id IN (${ordered.map(() => '?').join(',')})`
  )
    .bind(...ordered)
    .all<{ id: string; prompt: string; marks: number; word_limit: number | null }>();
  const byId = new Map((rows.results ?? []).map((r) => [r.id, r]));
  const stmt = env.DB.prepare(
    `INSERT INTO part2_questions (id, candidate_id, position, prompt, based_on_skill, rubric, marks, source_question_id, word_limit)
     SELECT ?, ?, ?, ?, 'Part 2', '', ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM part2_questions WHERE candidate_id = ? AND position = ?)`
  );
  await env.DB.batch(
    ordered.map((qId, i) => {
      const q = byId.get(qId)!;
      return stmt.bind(newId('p2q'), candidateId, i, q.prompt, q.marks, q.id, q.word_limit ?? null, candidateId, i);
    })
  );
  const kept = await env.DB.prepare('SELECT source_question_id AS id FROM part2_questions WHERE candidate_id = ?').bind(candidateId).all<{ id: string }>();
  await recordSeen(env, candidateId, (kept.results ?? []).map((r) => r.id).filter(Boolean), seen);
}

/** Support Part 2 (open book) is not big enough for the setting. */
export class SupportPart2TooSmall extends Error {}

/**
 * Support Part 2 (open book, Assessment settings → Two parts): N questions from the
 * Part 2 questions of the bank (any type), copied into this candidate's
 * part2_questions with their source question, marks and word limit, the same way
 * as the writers' Part 2. "Every candidate" questions are always in the set; the
 * order follows the "chosen questions last" switch.
 */
export async function assignSupportPart2(env: Env, candidateId: string): Promise<void> {
  const existing = await env.DB.prepare('SELECT 1 FROM part2_questions WHERE candidate_id = ?').bind(candidateId).first();
  if (existing) return; // idempotent
  await ensurePerfSchema(env);
  await ensureRequiredCol(env);
  await ensureFeatureCols(env);
  const f = await getFeatures(env);
  const need = f.part2Questions;
  const seen = await seenQuestionIds(env, candidateId);
  const cats = WRITTEN_CATEGORIES.map((c) => `'${c}'`).join(','); // Part 2 is written: never multiple choice
  const required = ((await env.DB.prepare(
    `SELECT id FROM question_bank WHERE COALESCE(part, 1) = 2 AND category IN (${cats}) AND active = 1 AND deleted_at IS NULL AND required = 1 ORDER BY created_at, rowid`
  ).all<{ id: string }>()).results ?? []).map((r) => r.id);
  if (required.length > need) {
    throw new SupportPart2TooSmall(`Part 2 has ${required.length} questions every candidate must get, but each candidate gets only ${need}.`);
  }
  const drawn = await pickLeastUsed(env, null, need - required.length, seen, true, 2);
  if (required.length + drawn.length < need) {
    throw new SupportPart2TooSmall(`The Part 2 bank has ${required.length + drawn.length} active question(s); each candidate needs ${need}.`);
  }
  const ordered = f.pinnedLast ? [...shuffle(drawn), ...required] : shuffle([...required, ...drawn]);
  const rows = await env.DB.prepare(
    `SELECT id, category, prompt, marks, word_limit FROM question_bank WHERE id IN (${ordered.map(() => '?').join(',')})`
  ).bind(...ordered).all<{ id: string; category: string; prompt: string; marks: number; word_limit: number | null }>();
  const byId = new Map((rows.results ?? []).map((r) => [r.id, r]));
  const stmt = env.DB.prepare(
    `INSERT INTO part2_questions (id, candidate_id, position, prompt, based_on_skill, rubric, marks, source_question_id, word_limit)
     SELECT ?, ?, ?, ?, ?, '', ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM part2_questions WHERE candidate_id = ? AND position = ?)`
  );
  await env.DB.batch(ordered.map((qId, i) => {
    const q = byId.get(qId)!;
    return stmt.bind(newId('p2q'), candidateId, i, q.prompt, q.category, q.marks, q.id, q.word_limit ?? null, candidateId, i);
  }));
  const kept = await env.DB.prepare('SELECT source_question_id AS id FROM part2_questions WHERE candidate_id = ?').bind(candidateId).all<{ id: string }>();
  await recordSeen(env, candidateId, (kept.results ?? []).map((r) => r.id).filter(Boolean), seen);
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
