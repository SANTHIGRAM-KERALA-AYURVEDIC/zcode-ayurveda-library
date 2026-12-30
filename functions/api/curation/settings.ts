/**
 * PUT /api/curation/settings — per-row item counts.
 *
 * Governance fixes Monthly Highlights at eight (two per pillar), and that number
 * is the centre rather than a limit: an editor may flex it by ±20%. This is where
 * the number is stored, so the admin's Carousel counts panel has somewhere to
 * write and the archive has somewhere to read.
 *
 * Admin-only: a count is a platform decision, not a curation one.
 * Reads/writes Neon on TEST; D1 on Production.
 */

import type { Env } from '../../_shared/json';
import { audit, can, currentUser, json, preflight, neonClient } from '../../_shared/json';

const SLOTS = ['monthly', 'editorial', 'explore', 'evidence', 'innovation', 'integration'];

/** Monthly's governance number, and the ±20% band it may be flexed within. */
export const MONTHLY_BASE = 8;
export const MONTHLY_TOLERANCE = 0.2;
export const monthlyRange = () => ({
  min: Math.floor(MONTHLY_BASE * (1 - MONTHLY_TOLERANCE)),
  max: Math.ceil(MONTHLY_BASE * (1 + MONTHLY_TOLERANCE)),
});

export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign-in required.' }, 401);
  if (!can(session.role, 'admin')) return json({ error: 'Only an administrator may change carousel counts.' }, 403);

  const body = await request.json().catch(() => null) as { settings?: { slot: string; perYear: number }[] } | null;
  if (!body || !Array.isArray(body.settings)) {
    return json({ error: 'Expected a body of the shape { settings: [{ slot, perYear }] }.' }, 400);
  }

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);

    try {
    for (const s of body.settings) {
      if (!s || typeof s.slot !== 'string' || !SLOTS.includes(s.slot)) continue;
      const n = Number(s.perYear);
      if (!Number.isInteger(n) || n < 1 || n > 40) continue;

      await sql`
        INSERT INTO carousel_settings (slot, per_year) VALUES (${s.slot}, ${n})
        ON CONFLICT(slot) DO UPDATE SET per_year = excluded.per_year, updated_at = NOW()
      `;
    }

    await audit(env, session.email, 'carousel_settings.save', null, { count: body.settings.length });
    return json({ ok: true, saved: body.settings.length });
    } catch (err) {
      return json({ ok: false, error: `Database write failed: ${(err as Error).message}` }, 500);
    }
  }

  const statements: any[] = [];
  for (const s of body.settings) {
    if (!s || typeof s.slot !== 'string' || !SLOTS.includes(s.slot)) continue;
    const n = Number(s.perYear);
    if (!Number.isInteger(n) || n < 1 || n > 40) continue;
    statements.push(env.DB.prepare(
      `INSERT INTO carousel_settings (slot, per_year) VALUES (?, ?)
       ON CONFLICT(slot) DO UPDATE SET per_year = excluded.per_year, updated_at = datetime('now')`,
    ).bind(s.slot, n));
  }

  if (!statements.length) return json({ ok: true, saved: 0 });

  try {
    await env.DB.batch(statements);
    await audit(env, session.email, 'carousel_settings.save', null, { count: statements.length });
    return json({ ok: true, saved: statements.length });
  } catch (err) {
    return json({ ok: false, error: (err as Error).message }, 500);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
