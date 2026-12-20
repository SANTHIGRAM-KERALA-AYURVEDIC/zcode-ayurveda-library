/**
 * /api/users — role-based multi-user management (admins only).
 *
 *   GET    → the roster
 *   POST   → add a user { email, displayName, role, password }
 *   PATCH  → change a role, active flag, or password  { email, ... }
 *   DELETE → remove a user  ?email=...
 *
 * The last remaining admin can't be demoted or removed, or the library would
 * lock itself out of its own editorial tooling.
 * Reads/writes Neon on TEST; D1 on Production.
 */

import type { Env, Role } from '../../_shared/json';
import { audit, can, currentUser, hashPassword, json, preflight, neonClient, randomSalt } from '../../_shared/json';

const ROLES: Role[] = ['admin', 'curator', 'viewer'];

function isEmail(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value.trim());
}

async function adminCount(env: Env): Promise<number> {
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const row = await sql`
      SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1
    `;
    return Number((row as { n: number | string }[])[0]?.n ?? 0);
  }
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1`,
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'admin')) return json({ error: 'Administrators only.' }, 403);

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`
      SELECT email, display_name, role, active, created_at, created_by, last_login_at
      FROM users ORDER BY created_at ASC
    `;
    return json({ users: rows });
  }

  const users = await env.DB.prepare(
    `SELECT email, display_name, role, active, created_at, created_by, last_login_at
       FROM users ORDER BY created_at ASC`,
  ).all();

  return json({ users: users.results || [] });
};

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'admin')) return json({ error: 'Administrators only.' }, 403);

  const body = (await request.json().catch(() => null)) as {
    email?: string;
    displayName?: string;
    role?: Role;
    password?: string;
  } | null;

  const email = (body?.email || '').trim().toLowerCase();
  const displayName = (body?.displayName || '').trim() || email;
  const role = body?.role || 'curator';
  const password = body?.password || '';

  if (!isEmail(email)) return json({ error: 'A valid email address is required.' }, 400);
  if (!ROLES.includes(role)) return json({ error: 'Unknown role.' }, 400);
  if (password.length < 10) {
    return json({ error: 'Set a password of at least 10 characters.' }, 400);
  }

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const existing = await sql`SELECT email FROM users WHERE email = ${email}`;
    if ((existing as any[]).length > 0) return json({ error: 'That person already has an account.' }, 409);
  } else {
    const existing = await env.DB.prepare(`SELECT email FROM users WHERE email = ?`).bind(email).first();
    if (existing) return json({ error: 'That person already has an account.' }, 409);
  }

  const salt = randomSalt();
  const hash = await hashPassword(password, salt);

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    await sql`
      INSERT INTO users (email, display_name, role, password_hash, password_salt, created_by)
      VALUES (${email}, ${displayName}, ${role}, ${hash}, ${salt}, ${session.email})
    `;
  } else {
    await env.DB.prepare(
      `INSERT INTO users (email, display_name, role, password_hash, password_salt, created_by)
            VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(email, displayName, role, hash, salt, session.email)
      .run();
  }

  await audit(env, session.email, 'user.create', email, { role, by: session.name });
  return json({ ok: true, email, role });
};

export const onRequestPatch: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'admin')) return json({ error: 'Administrators only.' }, 403);

  const body = (await request.json().catch(() => null)) as {
    email?: string;
    role?: Role;
    active?: boolean;
    password?: string;
    displayName?: string;
  } | null;

  const email = (body?.email || '').trim().toLowerCase();
  if (!isEmail(email)) return json({ error: 'A valid email address is required.' }, 400);

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const target = await sql`SELECT * FROM users WHERE email = ${email}`;
    if ((target as any[]).length === 0) return json({ error: 'No such user.' }, 404);
  } else {
    const target = await env.DB.prepare(`SELECT * FROM users WHERE email = ?`).bind(email).first<{
      email: string;
      role: Role;
      active: number;
    }>();
    if (!target) return json({ error: 'No such user.' }, 404);
  }

  const demotes = body?.role !== undefined && body.role !== 'admin';
  const deactivates = body?.active === false;
  if (demotes || deactivates) {
    if ((await adminCount(env)) <= 1) {
      return json({ error: 'The last administrator cannot be demoted or deactivated.' }, 409);
    }
  }

  const changes: Record<string, unknown> = {};

  if (body?.role !== undefined && ROLES.includes(body.role) && body.role !== 'admin') {
    changes.role = body.role;
  }
  if (body?.active !== undefined) changes.active = body.active ? 1 : 0;
  if (typeof body?.displayName === 'string' && body.displayName.trim()) {
    changes.display_name = body.displayName.trim();
  }

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    if (changes.role) {
      await sql`UPDATE users SET role = ${changes.role} WHERE email = ${email}`;
    }
    if (changes.active !== undefined) {
      await sql`UPDATE users SET active = ${changes.active} WHERE email = ${email}`;
    }
    if (changes.display_name) {
      await sql`UPDATE users SET display_name = ${changes.display_name} WHERE email = ${email}`;
    }
  } else {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (changes.role) {
      sets.push('role = ?');
      values.push(changes.role);
    }
    if (changes.active !== undefined) {
      sets.push('active = ?');
      values.push(changes.active);
    }
    if (changes.display_name) {
      sets.push('display_name = ?');
      values.push(changes.display_name);
    }
    values.push(email);

    if (sets.length) {
      await env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE email = ?`).bind(...values).run();
    }
  }

  if (typeof body?.password === 'string' && body.password.length >= 10) {
    const salt = randomSalt();
    const hash = await hashPassword(body.password, salt);
    if (env.NEON_DATABASE_URL) {
      const sql: any = neonClient(env.NEON_DATABASE_URL);
      await sql`UPDATE users SET password_hash = ${hash}, password_salt = ${salt} WHERE email = ${email}`;
    } else {
      await env.DB.prepare(`UPDATE users SET password_hash = ?, password_salt = ? WHERE email = ?`)
        .bind(hash, salt, email)
        .run();
    }
    changes.password = 'rotated';
  }

  await audit(env, session.email, 'user.update', email, { changes, by: session.name });
  return json({ ok: true, email });
};

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'admin')) return json({ error: 'Administrators only.' }, 403);

  const email = (new URL(request.url).searchParams.get('email') || '').trim().toLowerCase();
  if (!isEmail(email)) return json({ error: 'An email address is required.' }, 400);

  if (email === session.email) {
    return json({ error: 'You cannot remove your own account.' }, 409);
  }

  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const targetResult = await sql`SELECT role FROM users WHERE email = ${email}`;
    const target = (targetResult as any[])[0];
    if (!target) return json({ error: 'No such user.' }, 404);

    if (target.role === 'admin' && (await adminCount(env)) <= 1) {
      return json({ error: 'The last administrator cannot be removed.' }, 409);
    }
    await sql`DELETE FROM users WHERE email = ${email}`;
  } else {
    const target = await env.DB.prepare(`SELECT role FROM users WHERE email = ?`).bind(email).first<{
      role: Role;
    }>();
    if (!target) return json({ error: 'No such user.' }, 404);

    if (target.role === 'admin' && (await adminCount(env)) <= 1) {
      return json({ error: 'The last administrator cannot be removed.' }, 409);
    }

    await env.DB.prepare(`DELETE FROM users WHERE email = ?`).bind(email).run();
  }

  await audit(env, session.email, 'user.delete', email, { by: session.name });

  return json({ ok: true, email });
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
