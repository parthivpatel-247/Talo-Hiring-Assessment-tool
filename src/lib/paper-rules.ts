import type { Env } from '../types';
import { addColumnTo, ensureOnce } from './db';
import type { SupportCounts } from './supportconfig';

/**
 * Question tags and paper rules (Support, Part 1).
 *
 * Tags: topics on a question (question_bank.tags, comma-separated, e.g. "joins,window
 * functions"), set when adding or editing it, or in Bulk import.
 *
 * Paper rules (setting "paper_rules"): constraints inside Assessment length, such as
 * "of the SQL questions, 1 easy and 1 hard with the tag joins". Each rule is a type, an
 * optional difficulty, an optional tag and a count. A candidate's paper meets every rule
 * for a type first ("Every candidate" questions count toward a rule they match), then
 * fills the rest of that type's count at random, by the same least-used rotation.
 */
export const TAG_LIMITS = { maxTags: 8, maxChars: 30 };
export const RULE_LIMITS = { maxRules: 20, maxCount: 20 };
export const RULE_CATEGORIES = ['sql', 'python', 'dsa', 'scenario', 'mcq'] as const;
export const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export interface PaperRule { category: (typeof RULE_CATEGORIES)[number]; difficulty: (typeof DIFFICULTIES)[number] | null; tag: string | null; count: number }

const RULES_KEY = 'paper_rules';

export async function ensureTagsCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'qbank.tags', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE question_bank ADD COLUMN tags TEXT');
  });
}

/** One tag, cleaned (lowercase; letters, digits, spaces and + # . - only), or null. */
export function cleanTag(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.toLowerCase().replace(/[^a-z0-9 +#.\-]/g, ' ').replace(/\s+/g, ' ').trim();
  return t && t.length <= TAG_LIMITS.maxChars ? t : null;
}

/** "Joins, window functions" or ["joins", …] → "joins,window functions" (or null). */
export function cleanTags(v: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v == null || v === '') return { ok: true, value: null };
  const parts = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : null;
  if (!parts) return { ok: false, error: 'Tags must be text, separated by commas.' };
  const out: string[] = [];
  for (const p of parts) {
    if (typeof p === 'string' && !p.trim()) continue;
    const t = cleanTag(p);
    if (!t) return { ok: false, error: `Each tag must be up to ${TAG_LIMITS.maxChars} characters.` };
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > TAG_LIMITS.maxTags) return { ok: false, error: `At most ${TAG_LIMITS.maxTags} tags on a question.` };
  return { ok: true, value: out.length ? out.join(',') : null };
}

export function tagsOf(text: string | null | undefined): string[] {
  return String(text || '').split(',').map((t) => t.trim()).filter(Boolean);
}

export function ruleMatches(rule: PaperRule, q: { difficulty?: string | null; tags?: string | null }): boolean {
  return (!rule.difficulty || (q.difficulty || 'medium') === rule.difficulty) && (!rule.tag || tagsOf(q.tags).includes(rule.tag));
}

export function ruleLabel(r: PaperRule): string {
  return `${r.count} ${r.category.toUpperCase()}${r.difficulty ? ` · ${r.difficulty}` : ''}${r.tag ? ` · ${r.tag}` : ''}`;
}

export async function getPaperRules(env: Env): Promise<PaperRule[]> {
  try {
    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(RULES_KEY).first<{ value: string }>();
    const parsed = row ? JSON.parse(row.value) : [];
    const v = validateRules(parsed, null);
    return v.ok ? v.rules : [];
  } catch { return []; }
}

/** Validates rules; with `counts`, also that the rules fit inside Assessment length. */
export function validateRules(v: unknown, counts: SupportCounts | null): { ok: true; rules: PaperRule[] } | { ok: false; error: string } {
  if (!Array.isArray(v)) return { ok: false, error: 'Rules must be a list.' };
  if (v.length > RULE_LIMITS.maxRules) return { ok: false, error: `At most ${RULE_LIMITS.maxRules} rules.` };
  const rules: PaperRule[] = [];
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') return { ok: false, error: 'Each rule needs a type and a count.' };
    if (!(RULE_CATEGORIES as readonly string[]).includes(String(r.category))) return { ok: false, error: 'Each rule needs a question type: SQL, Python, DSA, Scenario or MCQ.' };
    const count = Number(r.count);
    if (!Number.isInteger(count) || count < 1 || count > RULE_LIMITS.maxCount) return { ok: false, error: `Each rule's count must be a whole number from 1 to ${RULE_LIMITS.maxCount}.` };
    const difficulty = r.difficulty == null || r.difficulty === '' ? null : String(r.difficulty);
    if (difficulty && !(DIFFICULTIES as readonly string[]).includes(difficulty)) return { ok: false, error: 'Difficulty must be easy, medium or hard (or any).' };
    const tag = r.tag == null || r.tag === '' ? null : cleanTag(r.tag);
    if (r.tag != null && r.tag !== '' && !tag) return { ok: false, error: `A tag must be up to ${TAG_LIMITS.maxChars} characters.` };
    if (!difficulty && !tag) return { ok: false, error: 'A rule needs a difficulty, a tag, or both (otherwise it is just the type count in Assessment length).' };
    rules.push({ category: r.category as PaperRule['category'], difficulty: difficulty as PaperRule['difficulty'], tag, count });
  }
  if (counts) {
    for (const cat of RULE_CATEGORIES) {
      const sum = rules.filter((r) => r.category === cat).reduce((n, r) => n + r.count, 0);
      if (sum > counts[cat]) return { ok: false, error: `The ${cat.toUpperCase()} rules add up to ${sum} questions, but each candidate gets ${counts[cat]} ${cat.toUpperCase()} (Assessment length). Lower the rules or raise the count.` };
    }
  }
  return { ok: true, rules };
}

export async function savePaperRules(env: Env, rules: PaperRule[]): Promise<void> {
  await env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(RULES_KEY, JSON.stringify(rules)).run();
}
