/**
 * GET/PUT /api/curation/dates — the Astro post date and status per record.
 *
 * Zotero holds one date: when a record entered the Zotero library. That is not
 * when it is *posted* here. This endpoint holds the second date and the status
 * that follows from it:
 *
 *   post_date  when it is posted. NULL means use the record's Zotero date.
 *   status     archive  — lives in the archive only
 *              main     — a regular post
 *              featured — a home-page carousel row
 *
 * Reads are public (the home page and the archive both need them); writes need a
 * signed-in curator or admin. Every change is recorded in audit_log.
 * Reads/writes Neon on TEST; D1 on Production.
 */

import type { Env } from '../../_shared/json';
import { audit, can, currentUser, json, preflight, neonClient } from '../../_shared/json';

const STATUSES = ['archive', 'featured'];
const SLOTS = ['monthly', 'editorial', 'explore', 'evidence', 'innovation', 'integration'];

/** YYYY-MM or YYYY-MM-DD. Anything else is a typo, not a date. */
const DATE_RE = /^\d{4}-\d{2}(-\d{2})?$/;

interface DateRow {
  zotero_key: string;
  post_date: string | null;
  status: string;
  slot: string | null;
  note: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

export const onRequestGet: PagesFunction<Env> = async ({ env }) => {
  try {
    if (env.NEON_DATABASE_URL) {
      const sql: any = neonClient(env.NEON_DATABASE_URL);
      const rows = await sql`
        SELECT zotero_key, post_date, status, slot, note, updated_by, updated_at
        FROM post_dates ORDER BY updated_at DESC
      `;
      return json({
        configured: true,
        dates: (rows as DateRow[]).map((r) => ({
          key: r.zotero_key,
          postDate: r.post_date || null,
          status: r.status,
          slot: r.slot || null,
          note: r.note || null,
          updatedBy: r.updated_by || null,
          updatedAt: r.updated_at || null,
        })),
      });
    }

    const rows = await env.DB.prepare(
      `SELECT zotero_key, post_date, status, slot, note, updated_by, updated_at
         FROM post_dates ORDER BY updated_at DESC`,
    ).all<DateRow>().then((r) => r.results || []);

    return json({
      configured: true,
      dates: rows.map((r) => ({
        key: r.zotero_key,
        postDate: r.post_date || null,
        status: r.status,
        slot: r.slot || null,
        note: r.note || null,
        updatedBy: r.updated_by || null,
        updatedAt: r.updated_at || null,
      })),
    });
  } catch (err) {
    return json({ configured: false, error: (err as Error).message, dates: [] }, 200);
  }
};

export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'curator')) return json({ error: 'Your role may not edit post dates.' }, 403);

  const body = await request.json().catch(() => null) as { dates?: unknown[]; remove?: unknown[] } | null;
  if (!body || !Array.isArray(body.dates)) {
    return json({ error: 'Expected a body of the shape { dates: [...] }.' }, 400);
  }

  if (env.NEON_DATABASE_URL) {
    const sql = neonClient(env.NEON_DATABASE_URL);

    try {
    for (const raw of body.dates) {
      if (!raw || typeof raw !== 'object') continue;
      const d = raw as Record<string, unknown>;
      const key = typeof d.key === 'string' ? d.key.trim() : '';
      if (!key) continue;

      const status = typeof d.status === 'string' && STATUSES.includes(d.status) ? d.status : 'archive';
      const postDate = d.postDate == null || d.postDate === ''
        ? null
        : (DATE_RE.test(String(d.postDate)) ? String(d.postDate) : null);
      const slot = status === 'featured' && typeof d.slot === 'string' && SLOTS.includes(d.slot)
        ? d.slot
        : null;
      const note = typeof d.note === 'string' ? d.note.trim().slice(0, 2000) : null;

      await sql`
        INSERT INTO post_dates (zotero_key, post_date, status, slot, note, updated_by)
        VALUES (${key}, ${postDate ?? null}, ${status}, ${slot ?? null}, ${note ?? null}, ${session.email})
        ON CONFLICT(zotero_key) DO UPDATE SET
          post_date  = excluded.post_date,
          status     = excluded.status,
          slot       = excluded.slot,
          note       = excluded.note,
          updated_by = excluded.updated_by,
          updated_at = NOW()
      `;
    }

    const remove = Array.isArray(body.remove)
      ? body.remove.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];
    for (const key of remove) {
      await sql`DELETE FROM post_dates WHERE zotero_key = ${key.trim()}`;
    }

    await audit(env, session.email, 'post_date.save', null, { count: body.dates.length });
    return json({
      ok: true,
      saved: body.dates.length - remove.length,
      removed: remove.length,
    });
    } catch (err) {
      // A JSON error, not a bare 500: the admin shows "unknown" otherwise,
      // which is how the TEST Neon schema drift hid for weeks.
      return json({ ok: false, error: `Database write failed: ${(err as Error).message}` }, 500);
    }
  }

  // D1 path
  const statements: any[] = [];
  for (const raw of body.dates) {
    if (!raw || typeof raw !== 'object') continue;
    const d = raw as Record<string, unknown>;
    const key = typeof d.key === 'string' ? d.key.trim() : '';
    if (!key) continue;

    const status = typeof d.status === 'string' && STATUSES.includes(d.status) ? d.status : 'archive';
    const postDate = d.postDate == null || d.postDate === ''
      ? null
      : (DATE_RE.test(String(d.postDate)) ? String(d.postDate) : null);
    const slot = status === 'featured' && typeof d.slot === 'string' && SLOTS.includes(d.slot)
      ? d.slot
      : null;
    const note = typeof d.note === 'string' ? d.note.trim().slice(0, 2000) : null;

    statements.push(env.DB.prepare(
      `INSERT INTO post_dates (zotero_key, post_date, status, slot, note, updated_by)
            VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(zotero_key) DO UPDATE SET
                  post_date  = excluded.post_date,
                  status     = excluded.status,
                  slot       = excluded.slot,
                  note       = excluded.note,
                  updated_by = excluded.updated_by,
                  updated_at = datetime('now')`,
    ).bind(key, postDate, status, slot, note, session.email));
  }

  const remove = Array.isArray(body.remove)
    ? body.remove.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    : [];
  for (const key of remove) {
    statements.push(env.DB.prepare(`DELETE FROM post_dates WHERE zotero_key = ?`).bind(key.trim()));
  }

  if (!statements.length) return json({ ok: true, saved: 0, removed: 0 });

  try {
    await env.DB.batch(statements);
    await audit(env, session.email, 'post_date.save', null, { count: statements.length });
    return json({
      ok: true,
      saved: statements.length - remove.length,
      removed: remove.length,
    });
  } catch (err) {
    return json({ ok: false, error: (err as Error).message }, 500);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
