/**
 * GET /api/audit — the editorial audit trail (signed-in curators and admins).
 *
 * The Editorial Governance document asks for traceable curation decisions; this
 * is the read side of that requirement. Reads from Neon on TEST; D1 on Production.
 */

import type { Env } from '../../_shared/json';
import { can, currentUser, json, preflight, neonClient } from '../../_shared/json';

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'curator')) return json({ error: 'Curators and admins only.' }, 403);

  const url = new URL(request.url);
  const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 500);

    if (env.NEON_DATABASE_URL) {
      const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`
      SELECT id, actor, action, target, detail, created_at
      FROM audit_log ORDER BY id DESC LIMIT ${limit}
    `;
    return json({ entries: rows });
  }

  const rows = await env.DB.prepare(
    `SELECT id, actor, action, target, detail, created_at
       FROM audit_log ORDER BY id DESC LIMIT ?`,
  )
    .bind(limit)
    .all();

  return json({ entries: rows.results || [] });
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
