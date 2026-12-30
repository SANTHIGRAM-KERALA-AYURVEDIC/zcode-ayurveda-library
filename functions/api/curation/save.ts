/**
 * PUT /api/curation/save — persist the pin set to Neon on TEST
 * (D1 on Production). The admin's write path. Nothing is written back to the
 * Git repository — the repository holds the code, the database holds the
 * editorial layer. Publishing the static site is a separate, explicit action.
 *
 * Requires a signed-in curator or admin. Every change is recorded in audit_log.
 */

import type { Env } from '../../_shared/json';
import { audit, can, currentUser, json, preflight, neonClient } from '../../_shared/json';

interface Pin {
  key: string;
  image?: string;
  headline?: string;
  impact?: string;
  pillar?: string;
  note?: string;
  sourceCategory?: string;
  addedBy?: string;
  slot?: string;
  findings?: string;
  reviewed?: boolean;
}

const PILLARS = ['explore', 'evidence', 'innovation', 'integration'];
const SLOTS = ['monthly', 'editorial', ...PILLARS];
const SOURCE_CATEGORIES = ['classical', 'clinical', 'research', 'media', 'editorial'];

function clean(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

export const onRequestPut: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'curator')) {
    return json({ error: 'Your role may not edit curation.' }, 403);
  }

  const body = (await request.json().catch(() => null)) as { pins?: Pin[] } | null;
  if (!body || !Array.isArray(body.pins)) {
    return json({ error: 'Expected a body of the shape { pins: [...] }.' }, 400);
  }

  const useNeon = Boolean(env.NEON_DATABASE_URL);

  // Get existing keys so we can delete pins that are no longer in the set.
  let beforeKeys: Set<string> = new Set();
  if (useNeon && env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`SELECT zotero_key FROM pins`;
    beforeKeys = new Set((rows as { zotero_key: string }[]).map((r) => r.zotero_key));
  } else {
    const before = await env.DB.prepare(`SELECT zotero_key FROM pins`).all<{ zotero_key: string }>();
    beforeKeys = new Set((before.results || []).map((r) => r.zotero_key));
  }

  // Deduplicate by Zotero key — a pin is a single editorial record per item.
  const byKey = new Map<string, Pin>();
  for (const pin of body.pins) {
    if (!pin || typeof pin.key !== 'string' || !pin.key.trim()) continue;
    byKey.set(pin.key.trim(), pin);
  }

  const afterKeys = new Set(byKey.keys());

  if (useNeon && env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);

    try {
    // Upsert every pin.
    for (const [key, pin] of byKey) {
      const pillar = pin.pillar !== undefined && PILLARS.includes(pin.pillar) ? pin.pillar : null;
      const sourceCategory =
        pin.sourceCategory !== undefined && SOURCE_CATEGORIES.includes(pin.sourceCategory)
          ? pin.sourceCategory
          : null;
      const slot = pin.slot !== undefined && SLOTS.includes(pin.slot) ? pin.slot : 'editorial';

      await sql`
        INSERT INTO pins (zotero_key, image, headline, impact, pillar, note, source_category,
                          findings, reviewed, reviewed_by, reviewed_at, added_by, slot)
        VALUES (${key}, ${clean(pin.image, 500) || null}, ${clean(pin.headline, 300)},
                ${clean(pin.impact, 1200)}, ${pillar}, ${clean(pin.note, 2000)},
                ${sourceCategory}, ${clean(pin.findings, 4000)},
                ${pin.reviewed ? 1 : 0},
                ${pin.reviewed ? session.email : null},
                ${pin.reviewed ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null},
                ${session.email}, ${slot})
        ON CONFLICT(zotero_key) DO UPDATE SET
          image          = CASE WHEN excluded.image IS NULL THEN pins.image ELSE excluded.image END,
          headline       = excluded.headline,
          impact         = excluded.impact,
          pillar         = excluded.pillar,
          note           = excluded.note,
          source_category= excluded.source_category,
          findings       = excluded.findings,
          slot           = excluded.slot,
          reviewed       = excluded.reviewed,
          reviewed_by    = CASE WHEN excluded.reviewed = 1 THEN excluded.reviewed_by ELSE pins.reviewed_by END,
          reviewed_at    = CASE WHEN excluded.reviewed = 1 THEN excluded.reviewed_at ELSE pins.reviewed_at END,
          updated_at     = NOW()
      `;
    }

    // Remove pins not in the new set.
    for (const key of beforeKeys) {
      if (!afterKeys.has(key)) {
        await sql`DELETE FROM pins WHERE zotero_key = ${key}`;
      }
    }
    } catch (err) {
      // JSON error, mirroring the D1 branch below — a bare 500 surfaces in
      // the admin only as "HTTP 500" with no reason attached.
      return json({ error: `Database write failed: ${(err as Error).message}` }, 500);
    }
  } else {
    const statements = [];
    for (const [key, pin] of byKey) {
      const pillar = pin.pillar && PILLARS.includes(pin.pillar) ? pin.pillar : null;
      const sourceCategory =
        pin.sourceCategory && SOURCE_CATEGORIES.includes(pin.sourceCategory) ? pin.sourceCategory : null;
      const slot = pin.slot && SLOTS.includes(pin.slot) ? pin.slot : 'editorial';

      statements.push(
        env.DB.prepare(
          `INSERT INTO pins (zotero_key, image, headline, impact, pillar, note, source_category,
                              findings, reviewed, reviewed_by, reviewed_at, added_by, slot)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(zotero_key) DO UPDATE SET
                          image          = CASE WHEN excluded.image IS NULL
                                                THEN pins.image ELSE excluded.image END,
                          headline       = excluded.headline,
                          impact         = excluded.impact,
                          pillar         = excluded.pillar,
                          note           = excluded.note,
                          source_category= excluded.source_category,
                          findings       = excluded.findings,
                          slot           = excluded.slot,
                          reviewed       = excluded.reviewed,
                          reviewed_by    = CASE WHEN excluded.reviewed = 1
                                                THEN excluded.reviewed_by ELSE pins.reviewed_by END,
                          reviewed_at    = CASE WHEN excluded.reviewed = 1
                                                THEN excluded.reviewed_at ELSE pins.reviewed_at END,
                          updated_at     = datetime('now')`,
        ).bind(
          key,
          clean(pin.image, 500) || null,
          clean(pin.headline, 300),
          clean(pin.impact, 1200),
          pillar,
          clean(pin.note, 2000),
          sourceCategory,
          clean(pin.findings, 4000),
          pin.reviewed ? 1 : 0,
          pin.reviewed ? session.email : null,
          pin.reviewed ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null,
          session.email,
          slot,
        ),
      );
    }

    try {
      if (statements.length) {
        const BATCH = 40;
        for (let i = 0; i < statements.length; i += BATCH) {
          await env.DB.batch(statements.slice(i, i + BATCH));
        }
      }
    } catch (err) {
      return json({ error: `Database write failed: ${(err as Error).message}` }, 500);
    }

    // Remove deleted pins (D1 path).
    for (const key of beforeKeys) {
      if (!afterKeys.has(key)) {
        await env.DB.prepare(`DELETE FROM pins WHERE zotero_key = ?`).bind(key).run();
      }
    }
  }

  const added = [...afterKeys].filter((k) => !beforeKeys.has(k)).length;
  const removed = [...beforeKeys].filter((k) => !afterKeys.has(k)).length;
  const saved = byKey.size;

  try {
    await audit(env, session.email, 'pin.save', null, {
      saved,
      added,
      removed,
      by: session.name,
    });
  } catch {
    /* ignore — logging must not break the action */
  }

  return json({ ok: true, saved, added, removed });
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
