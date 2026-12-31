/**
 * GET /api/curation/load — read the live editorial state from Neon on TEST
 * (D1 on Production). Public read: the home page hydrates its carousels from
 * this, so curator edits are visible without a rebuild.
 */

import type { Env } from '../../_shared/json';
import { can, currentUser, json, preflight, neonClient } from '../../_shared/json';

interface PinRow {
  zotero_key: string;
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
  slot: string | null;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  try {
    // Public read by design: the home page hydrates its carousels from this
    // endpoint without a session (see LivePicks). Requiring sign-in here
    // broke that hydration outright (401 → stale build-time pins forever).
    // Staff-only fields below stay gated: the user roster and raw adder
    // emails are only included when a curator/admin session is present;
    // everyone else gets display labels, never logins.
    const session = await currentUser(request, env);
    const staff = Boolean(session && can(session.role, 'curator'));

    const useNeon = Boolean(env.NEON_DATABASE_URL);
    const neonUrl = env.NEON_DATABASE_URL;

    let pins: PinRow[] = [];
    if (useNeon && neonUrl) {
      const sql: any = neonClient(neonUrl);
      const rows = await sql`
        SELECT zotero_key, image, headline, impact, pillar, note, source_category,
               added_by, added_at, updated_at,
               findings, reviewed, reviewed_by, reviewed_at, slot
         FROM pins ORDER BY updated_at DESC
      `;
      pins = rows as PinRow[];
    } else {
      pins = await env.DB.prepare(
        `SELECT zotero_key, image, headline, impact, pillar, note, source_category,
                added_by, added_at, updated_at,
                findings, reviewed, reviewed_by, reviewed_at, slot
           FROM pins ORDER BY updated_at DESC`,
      )
        .all<PinRow>()
        .then((r) => r.results || []);
    }

    let settings: { slot: string; perYear: number }[] = [];
    try {
      if (useNeon && neonUrl) {
        const sql = neonClient(neonUrl);
        const rows = await sql`SELECT slot, per_year FROM carousel_settings`;
        settings = (rows as { slot: string; per_year: number }[]).map((r) => ({
          slot: r.slot,
          perYear: Number(r.per_year),
        }));
      } else {
        settings = (await env.DB.prepare(`SELECT slot, per_year FROM carousel_settings`)
          .all<{ slot: string; per_year: number }>().then((r) => r.results || []))
          .map((r) => ({ slot: r.slot, perYear: Number(r.per_year) }));
      }
    } catch { /* a secondary table must not take the pins down with it */ }

    let collections: any[] = [];
    try {
      if (useNeon && neonUrl) {
        const sql: any = neonClient(neonUrl);
        const result = await sql`
          SELECT c.id, c.title, c.description, c.visibility, c.created_by, c.updated_at,
                 (SELECT COUNT(*) FROM collection_items ci WHERE ci.collection_id = c.id) AS item_count
          FROM collections c ORDER BY c.updated_at DESC
        `;
        collections = (result as any[]);
      } else {
        collections = await env.DB.prepare(
          `SELECT c.id, c.title, c.description, c.visibility, c.created_by, c.updated_at,
                  (SELECT COUNT(*) FROM collection_items ci WHERE ci.collection_id = c.id) AS item_count
                 FROM collections c ORDER BY c.updated_at DESC`,
        ).all<{ email: string; display_name: string; role: string; active: number; last_login_at: string | null }>().then((r) => r.results || []);
      }
    } catch { /* an older collections schema is not a reason to lose the pins */ }

    let usersList: { email: string; display_name: string; role: string; active: number; last_login_at: string | null }[] = [];
    try {
      if (useNeon && neonUrl) {
        const sql: any = neonClient(neonUrl);
        const result = await sql`
          SELECT email, display_name, role, active, last_login_at
          FROM users ORDER BY created_at ASC
        `;
        usersList = (result as { email: string; display_name: string; role: string; active: number; last_login_at: string | null }[]) || [];
      } else {
        usersList = await env.DB.prepare(
          `SELECT email, display_name, role, active, last_login_at
                 FROM users ORDER BY created_at ASC`,
        ).all<{ email: string; display_name: string; role: string; active: number; last_login_at: string | null }>().then((r) => r.results || []);
      }
    } catch { /* labels fall back to the editorial team */ }

    const labelBy = new Map(usersList.map((u) => [u.email, u.display_name]));
    const fallback = 'G.O.A.L. Editorial Team';

    return json({
      configured: true,
      settings,
      pins: pins.map((p) => ({
        key: p.zotero_key,
        image: p.image || undefined,
        headline: p.headline || undefined,
        impact: p.impact || undefined,
        pillar: p.pillar || undefined,
        slot: p.slot || 'editorial',
        note: p.note || undefined,
        sourceCategory: p.source_category || undefined,
        addedByLabel: labelBy.get(p.added_by ?? '') || fallback,
        addedBy: staff ? p.added_by || undefined : undefined,
        addedAt: p.added_at || undefined,
        updatedAt: p.updated_at || undefined,
        findings: p.findings || undefined,
        reviewedByLabel: p.reviewed ? labelBy.get(p.reviewed_by ?? '') || 'G.O.A.L. Editorial Team' : undefined,
        reviewedByEmail: staff ? p.reviewed_by || undefined : undefined,
      })),
      collections: (collections as any[]).map((c: any) => ({
        id: c.id,
        title: c.title,
        description: c.description,
        visibility: c.visibility,
        created_by: c.created_by,
        updated_at: c.updated_at,
        item_count: Number(c.item_count),
      })),
      users: staff ? usersList : undefined,
      me: session ? {
        email: session.email,
        name: session.name,
        role: session.role,
      } : null,
    });
  } catch (err) {
    return json({ configured: false, error: (err as Error).message, pins: [] }, 200);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
