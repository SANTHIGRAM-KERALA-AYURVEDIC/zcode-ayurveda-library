/**
 * GET /api/curation/load — read the live editorial state from D1.
 *
 * Public read: this is what the home page hydrates its carousels from, so
 * curator edits are visible without a rebuild. It also reports the collections
 * and, when the caller is signed in, the user list and recent audit entries.
 */

import type { Env } from '../../_shared/json';
import { can, currentUser, json, preflight } from '../../_shared/json';

interface PinRow {
  zotera_key: string;
  /** The display image as an R2 URL; NULL means fall back to the static path. */
  image: string | null;
  headline: string | null;
  impact: string | null;
  pillar: string | null;
  note: string | null;
  source_category: string | null;
  added_by: string | null;
  added_at: string | null;
  updated_at: string | null;
  findings: string | null;
  reviewed: number | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  /** NULL for a pin saved before the slot column existed. */
  slot: string | null;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const pins = await env.DB.prepare(
      `SELECT zotero_key, image, headline, impact, pillar, note, source_category,
              added_by, added_at, updated_at,
              findings, reviewed, reviewed_by, reviewed_at, slot
         FROM pins ORDER BY updated_at DESC`,
    )
      .all<PinRow>()
      .then((r) => r.results || []);

    // Per-row item counts. The home page does not read this — it renders its
    // static fallback until an editor pins items — but the admin's governance
    // check needs it to know what band Monthly Highlights is allowed.
    let settings: { slot: string; perYear: number }[] = [];
    try {
      settings = (await env.DB.prepare(`SELECT slot, per_year FROM carousel_settings`)
        .all<{ slot: string; per_year: number }>().then((r) => r.results || []))
        .map((r) => ({ slot: r.slot, perYear: Number(r.per_year) }));
    } catch { /* table absent before migration 005 — governance defaults apply */ }

    const collections = await env.DB.prepare(
      `SELECT c.id, c.title, c.description, c.visibility, c.created_by, c.updated_at,
              (SELECT COUNT(*) FROM collection_items ci WHERE ci.collection_id = c.id) AS item_count
         FROM collections c ORDER BY c.updated_at DESC`,
    )
      .all()
      .then((r) => r.results || []);

    const users = await env.DB.prepare(
      `SELECT email, display_name, role, active, last_login_at
         FROM users ORDER BY created_at ASC`,
    )
      .all()
      .then((r) => r.results || []);

    const session = await currentUser(request, env);
    const staff = session && can(session.role, 'curator');

    // The email is the internal identifier; a public card shows a label. The
    // display_name is set when the account is created, so a team can use a role
    // ("Editorial Team") or a personal name — their choice, but the choice is
    // explicit rather than leaking a login.
    const labelBy = new Map((users || []).map((u) => [u.email, u.display_name]));
    const fallback = 'G.O.A.L. Editorial Team';

    return json({
      configured: true,
      settings,
pins: pins.map((p) => ({
        key: p.zotera_key,
        // The display image, when the curator has uploaded one. Absent means
        // the card keeps rendering its static path.
        image: p.image || undefined,
        headline: p.headline || undefined,
        impact: p.impact || undefined,
        pillar: p.pillar || undefined,
        // Which carousel row this pin belongs to. Absent (a pin saved
        // before the field existed) reads as editorial, where it already
        // appears — the home page depends on that default.
        slot: p.slot || 'editorial',
        note: p.note || undefined,
        sourceCategory: p.source_category || undefined,
        addedByLabel: labelBy.get(p.added_by) || fallback,
        // The email itself only goes to signed-in staff, for attribution.
        addedBy: staff ? p.added_by || undefined : undefined,
        addedAt: p.added_at || undefined,
        updatedAt: p.updated_at || undefined,
        findings: p.findings || undefined,
        // A block an editor has reviewed. Drafts carry nothing, so a reader sees a
        // clean card either way — the tag is earned, not a warning.
        // A label, never the reviewer's login — same rule as addedByLabel.
        reviewedByLabel: p.reviewed ? labelBy.get(p.reviewed_by) || 'G.O.A.L. Editorial Team' : undefined,
        // The email itself only goes to signed-in staff, for attribution.
        reviewedByEmail: staff ? p.reviewed_by || undefined : undefined,
      })),
      collections,
      // The roster is only shared with signed-in curators and admins.
      users: staff ? users : undefined,
      me: session ? { email: session.email, name: session.name, role: session.role } : null,
    });
  } catch (err) {
    return json({ configured: false, error: (err as Error).message, pins: [] }, 200);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();