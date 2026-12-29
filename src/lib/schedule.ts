import type { Env } from '../types';
import { addColumn, ensureOnce } from './db';

/**
 * Scheduled test window and per-candidate extra time (both teams).
 *
 * Window: a manager sets when the test opens and closes for STARTING (settings key
 * `<open key>_window`, JSON {opensAt, closesAt}, ISO UTC). While a window is set it
 * decides whether the test is open; pressing Open or Close by hand removes it.
 * Closing only stops new starts: anyone already in the test keeps their own clock.
 *
 * Extra time: candidates.extra_time_pct (0–100), e.g. 25 for an accessibility need.
 * Each part's clock is the part's minutes × (1 + pct/100), set when the part starts.
 */

export const SCHEDULE_LIMITS = { maxExtraPct: 100, maxWindowDays: 14, maxAheadDays: 90 };
export interface TestWindow { opensAt: string; closesAt: string }

export const windowKey = (openKey: string) => `${openKey}_window`;

export function parseWindow(raw: string | null | undefined): TestWindow | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TestWindow>;
    if (typeof v.opensAt === 'string' && typeof v.closesAt === 'string' && Number.isFinite(Date.parse(v.opensAt)) && Number.isFinite(Date.parse(v.closesAt))) return { opensAt: v.opensAt, closesAt: v.closesAt };
  } catch { /* ignore a bad value */ }
  return null;
}

export type WindowState = 'before' | 'open' | 'after';
export function windowState(w: TestWindow, now = Date.now()): WindowState {
  if (now < Date.parse(w.opensAt)) return 'before';
  return now < Date.parse(w.closesAt) ? 'open' : 'after';
}

/** Checks a window a manager sent; returns the cleaned window or an error. */
export function validateWindow(v: unknown, now = Date.now()): { ok: true; window: TestWindow } | { ok: false; error: string } {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const a = Date.parse(String(o.opensAt ?? '')), b = Date.parse(String(o.closesAt ?? ''));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return { ok: false, error: 'Give an opening and a closing time.' };
  if (b <= a) return { ok: false, error: 'The closing time must be after the opening time.' };
  if (b <= now) return { ok: false, error: 'The closing time has already passed.' };
  if (b - a > SCHEDULE_LIMITS.maxWindowDays * 86400_000) return { ok: false, error: `The window can be at most ${SCHEDULE_LIMITS.maxWindowDays} days long.` };
  if (a - now > SCHEDULE_LIMITS.maxAheadDays * 86400_000) return { ok: false, error: `The test can be scheduled at most ${SCHEDULE_LIMITS.maxAheadDays} days ahead.` };
  return { ok: true, window: { opensAt: new Date(a).toISOString(), closesAt: new Date(b).toISOString() } };
}

/** A time for candidates and emails, in TIME_ZONE (default India time). */
export function timeText(env: Env, iso: string): string {
  const tz = (env as unknown as { TIME_ZONE?: string }).TIME_ZONE || 'Asia/Kolkata';
  try {
    const d = new Date(iso);
    const s = d.toLocaleString('en-IN', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    const zone = new Intl.DateTimeFormat('en-IN', { timeZone: tz, timeZoneName: 'short' }).formatToParts(d).find((p) => p.type === 'timeZoneName')?.value || tz;
    return `${s} ${zone}`;
  } catch { return `${iso} UTC`; }
}

/** What a candidate sees when they try to start while the test isn't open. */
export function notOpenMessage(env: Env, w: TestWindow | null, now = Date.now()): string {
  if (w && windowState(w, now) === 'before') return `The assessment opens at ${timeText(env, w.opensAt)}. Please come back then.`;
  if (w && windowState(w, now) === 'after') return `The assessment closed at ${timeText(env, w.closesAt)}. If you think this is a mistake, contact your coordinator.`;
  return 'The assessment has not opened yet. Please wait for the invigilator to open it.';
}

export async function ensureExtraTimeCol(env: Env): Promise<void> {
  await ensureOnce(env.DB, 'candidates.extra_time_pct', async () => {
    const cols = await env.DB.prepare('PRAGMA table_info(candidates)').all<{ name: string }>();
    if (!(cols.results ?? []).some((c) => c.name === 'extra_time_pct')) await addColumn(env, 'ALTER TABLE candidates ADD COLUMN extra_time_pct INTEGER');
  });
}

export function extraPctOf(c: unknown): number {
  const n = Number((c as { extra_time_pct?: unknown } | null)?.extra_time_pct);
  return Number.isFinite(n) ? Math.max(0, Math.min(SCHEDULE_LIMITS.maxExtraPct, Math.round(n))) : 0;
}

export function withExtra(seconds: number, pct: number): number {
  return pct > 0 ? Math.round(seconds * (1 + pct / 100)) : seconds;
}
