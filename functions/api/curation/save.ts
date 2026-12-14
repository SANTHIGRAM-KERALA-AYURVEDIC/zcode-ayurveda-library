/**
 * PUT /api/curation/save — persist the pin set to D1.
 *
 * The admin's write path. Nothing is written back to the Git repository — the
 * repository holds the code, the database holds the editorial layer. Publishing
 * the static site is a separate, explicit action (`npm run goal:publish` or the
 * Publish button in the admin), which rebuilds from this same database.
 *
 * Body:
 *   { pins: Pin[] }   — the complete set the editor is committing
 *
 * Requires a signed-in curator or admin. Every change is recorded in audit_log.
 */

import type { Env } from '../../_shared/json';
import { audit, can, currentUser, json, preflight } from '../../_shared/json';

interface Pin {
  key: string;
  /** The display image, as an R2 URL. Absent means "keep whatever is there". */
  image?: string;
  headline?: string;
  impact?: string;
  pillar?: string;
  note?: string;
  sourceCategory?: string;
  addedBy?: string;
  /**
   * Which carousel row this pin appears in.
   *
   * `monthly` and `editorial` are the two cross-pillar rows; the other four are
   * the theme carousels and match a pillar. A NULL or unrecognised slot is
   * normalised to `editorial`, so a pin written before this field existed keeps
   * appearing exactly where it already did.
   *
   * `monthly` carries a governance constraint the admin enforces rather than
   * this API: that row must be exactly eight items, two per pillar.
   */
  slot?: string;
  /** AI-drafted "what this record found" block. */
  findings?: string;
  /** True once an editor has reviewed the draft, by editing or by ticking. */
  reviewed?: boolean;
}

const PILLARS = ['explore', 'evidence', 'innovation', 'integration'];
/** Every carousel row a pin can be directed to. `editorial` is the default. */
const SLOTS = ['monthly', 'editorial', ...PILLARS];
const SOURCE_CATEGORIES = ['classical', 'clinical', 'research', 'media', 'editorial'];

function clean(value: unknown, max: number): string | null {
  // D1's bind() accepts string | number | null but NOT undefined — an empty
  // field must be normalised to null or the statement throws at runtime.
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

  const before = await env.DB.prepare(`SELECT zotero_key FROM pins`).all<{ zotero_key: string }>();
  const beforeKeys = new Set((before.results || []).map((r) => r.zotero_key));

  // Deduplicate by Zotero key — a pin is a single editorial record per item.
  const byKey = new Map<string, Pin>();
  for (const pin of body.pins) {
    if (!pin || typeof pin.key !== 'string' || !pin.key.trim()) continue;
    byKey.set(pin.key.trim(), pin);
  }

  const statements: D1PreparedStatement[] = [];

  for (const [key, pin] of byKey) {
    const pillar = pin.pillar && PILLARS.includes(pin.pillar) ? pin.pillar : null;
    const sourceCategory =
      pin.sourceCategory && SOURCE_CATEGORIES.includes(pin.sourceCategory) ? pin.sourceCategory : null;
    // Anything unrecognised — including absent — is Editorial Picks, which is
    // where every pre-migration pin already appears.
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
              -- Review is earned: editing the text or ticking the box. Once
              -- earned it stays earned, so re-saving a draft never un-reviews.
              reviewed_by    = CASE WHEN excluded.reviewed = 1
                                    THEN excluded.reviewed_by ELSE pins.reviewed_by END,
              reviewed_at    = CASE WHEN excluded.reviewed = 1
                                    THEN excluded.reviewed_at ELSE pins.reviewed_at END,
              updated_at     = datetime('now')`,
      ).bind(
        key,
        // Null rather than empty string: the upsert treats null as "unchanged",
        // so a save that carries no image never wipes the one already stored.
        clean(pin.image, 500) || null,
        clean(pin.headline, 300),
        clean(pin.impact, 1200),
        pillar,
        clean(pin.note, 2000),
        sourceCategory,
        clean(pin.findings, 4000),
        // Reviewed by editing the text, or by ticking the box in the admin.
        pin.reviewed ? 1 : 0,
        // Keep the original attribution if we already know who pinned this.
        // Who reviewed, and when — only when this save marks it reviewed.
        pin.reviewed ? session.email : null,
        pin.reviewed ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null,
        session.email,
        // Slot is the last column, so it must be the last bind — putting it in the
        // middle shifted every value after it and made added_by land null.
        slot,
      ),
    );
  }

  const afterKeys = new Set(byKey.keys());
  for (const key of beforeKeys) {
    if (!afterKeys.has(key)) {
      statements.push(env.DB.prepare(`DELETE FROM pins WHERE zotero_key = ?`).bind(key));
    }
  }

  try {
    if (statements.length) {
      // D1 batches are one transaction: either the whole set lands or none of it does.
      const BATCH = 40;
      for (let i = 0; i < statements.length; i += BATCH) {
        await env.DB.batch(statements.slice(i, i + BATCH));
      }
    }
  } catch (err) {
    // Surface the reason rather than a bare Worker 1101, which tells the editor nothing.
    return json({ error: `Database write failed: ${(err as Error).message}` }, 500);
  }

  const added = [...afterKeys].filter((k) => !beforeKeys.has(k)).length;
  const removed = [...beforeKeys].filter((k) => !afterKeys.has(k)).length;
  const saved = byKey.size;

  await audit(env, session.email, 'pin.save', null, {
    saved,
    added,
    removed,
    by: session.name,
  });

  return json({ ok: true, saved, added, removed });
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();