/**
 * GET /api/auth/session — who is the bearer of this token?
 *
 * The admin calls this on load so a page refresh doesn't ask the editor to type
 * their password again while the token is still valid.
 *
 * Reads Neon where NEON_DATABASE_URL is set (the same store login and
 * /api/users use); D1 otherwise.
 */

import type { Env } from '../../_shared/json';
import { currentUser, json, neonClient, preflight } from '../../_shared/json';

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ user: null }, 401);

  // Confirm the account still exists and hasn't been deactivated since sign-in.
  let row: { email: string; display_name: string; role: typeof session.role; active: boolean | number } | null = null;
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`
      SELECT email, display_name, role, active FROM users WHERE email = ${session.email} LIMIT 1
    `;
    row = (rows as typeof row[])[0] ?? null;
  } else {
    row = await env.DB.prepare(
      `SELECT email, display_name, role, active FROM users WHERE email = ? LIMIT 1`,
    )
      .bind(session.email)
      .first<{ email: string; display_name: string; role: typeof session.role; active: number }>();
  }

  const isActive = row?.active === true || row?.active === 1;
  if (!row || !isActive) return json({ user: null }, 401);

  return json({
    user: { email: row.email, name: row.display_name, role: row.role },
  });
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
