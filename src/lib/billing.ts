import type { Env } from '../types';
import { json } from './auth';
import { ensureOnce, addColumnTo } from './db';
import { ensureUsage } from './workspace-limits';

/**
 * Bills for company workspaces (Platform page, Hevo's owner). Talo works out what each
 * company owes for a month from its plan and its usage, and keeps whether it was paid.
 * Money is not taken here: Hevo invoices and collects the usual way, then marks the
 * month paid. A paid month keeps the figures it was paid on.
 *
 * Plan (per company, workspaces.billing):
 *   currency            "INR" (or USD, EUR, GBP)
 *   monthlyFee          a fixed amount each month
 *   includedCandidates  candidates in the fee each month
 *   perCandidate        each candidate over that
 *   aiPer1000           per 1,000 AI calls on Hevo's shared key (companies with their own key aren't counted)
 *
 * Usage: new candidates are counted as they are added (workspace_usage kind 'cand'), so
 * the 15-day clean-up doesn't lower a month's count; AI calls on the shared key are
 * counted already (kind 'ai'). Both teams of a company are added up.
 *
 *   PUT  /api/admin/platform/workspaces/:slug/billing   { plan }
 *   GET  /api/admin/platform/bills?month=YYYY-MM[&page=N]   20 companies a page
 *   GET  /api/admin/platform/bills.csv?month=YYYY-MM
 *   POST /api/admin/platform/bills/:slug/:month   { paid: boolean, note? }
 */
export interface BillingPlan { currency: string; monthlyFee: number; includedCandidates: number; perCandidate: number; aiPer1000: number }
export const DEFAULT_PLAN: BillingPlan = { currency: 'INR', monthlyFee: 0, includedCandidates: 0, perCandidate: 0, aiPer1000: 0 };
const CURRENCIES = new Set(['INR', 'USD', 'EUR', 'GBP']);
const PAGE = 20; // 2 statements a company (both teams): inside the 50-per-request limit
const MONTH_RE = /^20\d\d-(0[1-9]|1[0-2])$/;

const money = (n: number) => Math.round(n * 100) / 100;
export function cleanPlan(v: unknown, base: BillingPlan = DEFAULT_PLAN): BillingPlan {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const out = { ...base };
  if (typeof o.currency === 'string' && CURRENCIES.has(o.currency.toUpperCase())) out.currency = o.currency.toUpperCase();
  for (const k of ['monthlyFee', 'perCandidate', 'aiPer1000'] as const) {
    const n = Number(o[k]);
    if (o[k] !== undefined && o[k] !== null && o[k] !== '' && Number.isFinite(n) && n >= 0) out[k] = Math.min(money(n), 10_000_000);
  }
  const inc = Math.round(Number(o.includedCandidates));
  if (o.includedCandidates !== undefined && o.includedCandidates !== '' && Number.isFinite(inc) && inc >= 0) out.includedCandidates = Math.min(inc, 1_000_000);
  return out;
}
export function parsePlan(s: unknown): BillingPlan {
  try { return cleanPlan(typeof s === 'string' && s ? JSON.parse(s) : null); } catch { return { ...DEFAULT_PLAN }; }
}

/** What a month costs on a plan. */
export function billFor(plan: BillingPlan, candidates: number, aiCalls: number): { amount: number; lines: { what: string; amount: number }[] } {
  const extra = Math.max(0, candidates - plan.includedCandidates);
  const aiUnits = Math.ceil(aiCalls / 1000);
  const lines = [
    { what: 'Monthly fee', amount: plan.monthlyFee },
    { what: `${extra} candidate(s) over the ${plan.includedCandidates} included`, amount: money(extra * plan.perCandidate) },
    { what: `${aiCalls} AI call(s) on Talo's key`, amount: money(aiUnits * plan.aiPer1000) },
  ].filter((l) => l.amount > 0);
  return { amount: money(lines.reduce((s, l) => s + l.amount, 0)), lines };
}

/** For the upload batch: adds n new candidates to this month's count (a company's database). */
export function countNewCandidates(env: Env, n: number): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO workspace_usage (month, kind, n) VALUES (?, 'cand', ?)
     ON CONFLICT (month, kind) DO UPDATE SET n = n + excluded.n`
  ).bind(new Date().toISOString().slice(0, 7), n);
}

/** One team's usage for a month, in one statement. Null if its tables aren't there. */
async function monthUsage(db: D1Database, month: string): Promise<{ candidates: number; ai: number } | null> {
  const [y, m] = month.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
  try {
    const r = await db.prepare(
      `SELECT MAX((SELECT COUNT(*) FROM candidates WHERE created_at >= ?1 AND created_at < ?2),
                  (SELECT COALESCE(SUM(n), 0) FROM workspace_usage WHERE month = ?3 AND kind = 'cand')) AS c,
              (SELECT COALESCE(SUM(n), 0) FROM workspace_usage WHERE month = ?3 AND kind = 'ai') AS a`
    ).bind(`${month}-01 00:00:00`, `${next}-01 00:00:00`, month).first<{ c: number; a: number }>();
    return { candidates: Number(r?.c) || 0, ai: Number(r?.a) || 0 };
  } catch { return null; }
}

export async function ensureBilling(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'workspace_bills', async () => {
    await addColumnTo(env.DB, 'ALTER TABLE workspaces ADD COLUMN billing TEXT');
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS workspace_bills (
         slug TEXT NOT NULL, month TEXT NOT NULL, candidates INTEGER NOT NULL, ai_calls INTEGER NOT NULL,
         amount REAL NOT NULL, currency TEXT NOT NULL, paid_at TEXT, paid_by TEXT, note TEXT,
         PRIMARY KEY (slug, month))`
    ).run();
  });
}

interface Ws { slug: string; name: string; status: string; db_binding: string; writers_binding?: string | null; contact_email?: string | null; billing?: string | null }
export interface BillingDeps {
  companyEnv: (ws: Ws) => Env | null;
  audit: (action: string, detail: string) => Promise<void>;
  who: string;
}

const thisMonth = () => new Date().toISOString().slice(0, 7);

async function billRows(env: Env, month: string, page: number, all: boolean, deps: BillingDeps) {
  const list = (await env.DB.prepare('SELECT slug, name, status, db_binding, writers_binding, contact_email, billing FROM workspaces ORDER BY name').all<Ws>()).results ?? [];
  const paid = new Map(((await env.DB.prepare('SELECT * FROM workspace_bills WHERE month = ?').bind(month).all<Record<string, unknown>>()).results ?? []).map((r) => [String(r.slug), r]));
  const slice = all ? list.slice(0, PAGE) : list.slice(page * PAGE, page * PAGE + PAGE);
  const rows = await Promise.all(slice.map(async (w) => {
    const plan = parsePlan(w.billing);
    const p = paid.get(w.slug);
    if (p?.paid_at) { // a paid month keeps what it was paid on
      return { slug: w.slug, name: w.name, contact: w.contact_email ?? null, plan, candidates: Number(p.candidates), aiCalls: Number(p.ai_calls), amount: Number(p.amount), currency: String(p.currency), paidAt: p.paid_at, paidBy: p.paid_by, note: p.note ?? null, lines: billFor(plan, Number(p.candidates), Number(p.ai_calls)).lines };
    }
    const cenv = deps.companyEnv(w);
    let candidates = 0, ai = 0, missing = !cenv;
    for (const db of cenv ? [cenv.DB, cenv.DB_WRITERS].filter(Boolean) as D1Database[] : []) {
      const u = await monthUsage(db, month);
      if (u) { candidates += u.candidates; ai += u.ai; } else missing = true;
    }
    const b = billFor(plan, candidates, ai);
    return { slug: w.slug, name: w.name, contact: w.contact_email ?? null, plan, candidates, aiCalls: ai, amount: b.amount, currency: plan.currency, paidAt: null, paidBy: null, note: p?.note ?? null, lines: b.lines, incomplete: missing || undefined };
  }));
  return { rows, total: list.length, pages: Math.max(1, Math.ceil(list.length / PAGE)) };
}

const csvCell = (v: unknown) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // never a formula in a spreadsheet
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function handleBilling(request: Request, env: Env, sub: string, deps: BillingDeps): Promise<Response | null> {
  const method = request.method;
  const planM = sub.match(/^\/workspaces\/([a-z0-9-]+)\/billing$/);
  const paidM = sub.match(/^\/bills\/([a-z0-9-]+)\/(20\d\d-\d\d)$/);
  if (!planM && !paidM && sub !== '/bills' && sub !== '/bills.csv') return null;
  await ensureBilling(env);
  const url = new URL(request.url);

  if (planM && method === 'PUT') {
    const ws = await env.DB.prepare('SELECT slug, billing FROM workspaces WHERE slug = ?').bind(planM[1]).first<{ slug: string; billing: string | null }>();
    if (!ws) return json({ error: 'Not found' }, { status: 404 });
    const b = await request.json<{ plan?: unknown }>().catch(() => ({} as { plan?: unknown }));
    const plan = cleanPlan(b.plan, parsePlan(ws.billing));
    await env.DB.prepare('UPDATE workspaces SET billing = ? WHERE slug = ?').bind(JSON.stringify(plan), ws.slug).run();
    await deps.audit('workspace_billing', `${ws.slug}: ${plan.currency} ${plan.monthlyFee}/month, ${plan.includedCandidates} candidates included, ${plan.perCandidate} each over, ${plan.aiPer1000} per 1,000 AI calls`);
    return json({ ok: true, plan });
  }

  if ((sub === '/bills' || sub === '/bills.csv') && method === 'GET') {
    const month = url.searchParams.get('month') || thisMonth();
    if (!MONTH_RE.test(month) || month > thisMonth()) return json({ error: 'Pick a month (YYYY-MM), up to this one.' }, { status: 400 });
    const page = Math.max(0, Math.floor(Number(url.searchParams.get('page')) || 0));
    const r = await billRows(env, month, page, false, deps);
    if (sub === '/bills') return json({ month, current: month === thisMonth(), page, pages: r.pages, companies: r.total, bills: r.rows });
    const head = ['Company', 'Address', 'Contact', 'Month', 'Candidates', 'AI calls (shared key)', 'Currency', 'Amount', 'Paid on', 'Note'];
    const lines = r.rows.map((x) => [x.name, x.slug, x.contact, month, x.candidates, x.aiCalls, x.currency, x.amount.toFixed(2), x.paidAt ? String(x.paidAt).slice(0, 10) : '', x.note].map(csvCell).join(','));
    return new Response([head.join(','), ...lines].join('\r\n') + '\r\n', {
      headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="talo-bills-${month}${r.pages > 1 ? `-page${page + 1}` : ''}.csv"`, 'Cache-Control': 'no-store' },
    });
  }

  if (paidM && method === 'POST') {
    const [, slug, month] = paidM;
    if (!MONTH_RE.test(month) || month >= thisMonth()) return json({ error: 'Only a finished month can be marked paid.' }, { status: 400 });
    const b = await request.json<{ paid?: unknown; note?: unknown }>().catch(() => ({} as { paid?: unknown; note?: unknown }));
    if (typeof b.paid !== 'boolean') return json({ error: 'Say whether it is paid.' }, { status: 400 });
    const note = typeof b.note === 'string' ? b.note.replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || null : null;
    const ws = await env.DB.prepare('SELECT slug, name, status, db_binding, writers_binding, contact_email, billing FROM workspaces WHERE slug = ?').bind(slug).first<Ws>();
    if (!ws) return json({ error: 'Not found' }, { status: 404 });
    if (!b.paid) {
      await env.DB.prepare('UPDATE workspace_bills SET paid_at = NULL, paid_by = NULL, note = COALESCE(?, note) WHERE slug = ? AND month = ?').bind(note, slug, month).run();
      await deps.audit('bill_unpaid', `${slug} ${month} marked not paid`);
      return json({ ok: true, paid: false });
    }
    // Freeze the figures as they are now: later changes to the plan don't change a paid bill.
    const cenv = deps.companyEnv(ws);
    let candidates = 0, ai = 0;
    for (const db of cenv ? [cenv.DB, cenv.DB_WRITERS].filter(Boolean) as D1Database[] : []) {
      await ensureUsage({ ...cenv!, DB: db } as Env).catch(() => {});
      const u = await monthUsage(db, month);
      if (u) { candidates += u.candidates; ai += u.ai; }
    }
    const plan = parsePlan(ws.billing);
    const bill = billFor(plan, candidates, ai);
    await env.DB.prepare(
      `INSERT INTO workspace_bills (slug, month, candidates, ai_calls, amount, currency, paid_at, paid_by, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (slug, month) DO UPDATE SET candidates = excluded.candidates, ai_calls = excluded.ai_calls, amount = excluded.amount,
         currency = excluded.currency, paid_at = excluded.paid_at, paid_by = excluded.paid_by, note = COALESCE(excluded.note, workspace_bills.note)`
    ).bind(slug, month, candidates, ai, bill.amount, plan.currency, new Date().toISOString(), deps.who, note).run();
    await deps.audit('bill_paid', `${slug} ${month}: ${plan.currency} ${bill.amount.toFixed(2)} marked paid`);
    return json({ ok: true, paid: true, amount: bill.amount, currency: plan.currency });
  }
  return json({ error: 'Not found' }, { status: 404 });
}
