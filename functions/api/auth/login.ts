/**
 * POST /api/auth/login — exchange an email + password for a session token.
 *
 * The admin UI keeps this token in localStorage and sends it as
 * `Authorization: Bearer <token>` on every write endpoint. Tokens are signed
 * with HMAC-SHA256 using AUTH_SECRET and expire after 12 hours.
 *
 * Security, in one place:
 *   password    PBKDF2-SHA256, 100k iterations, a per-user salt
 *   token       HMAC-SHA256 signed, 12-hour expiry
 *   throttling  five failures lock one email for fifteen minutes (migration 008)
 *   disclosure  "no such user" and "wrong password" return the same message
 *   audit       every attempt, successful or not, writes a row
 *
 * Reads/writes Neon where NEON_DATABASE_URL is set (TEST, and Production
 * after cutover); D1 otherwise. This is the same store /api/users writes, so
 * a password reset in the console is the password that signs in — they used
 * to diverge (users in Neon, login in D1), which silently broke resets.
 */

import type { Env, Session } from '../../_shared/json';
import { audit, json, neonClient, preflight, signToken, verifyPassword } from '../../_shared/json';

interface LoginBody {
  email?: string;
  password?: string;
}

interface UserRow {
  email: string;
  display_name: string;
  role: Session['role'];
  active: boolean | number;
  password_hash: string | null;
  password_salt: string | null;
}

/** The account row, from Neon on Neon deployments and D1 elsewhere. */
async function getUser(env: Env, email: string): Promise<UserRow | null> {
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`
      SELECT email, display_name, role, active, password_hash, password_salt
      FROM users WHERE email = ${email} LIMIT 1
    `;
    return ((rows as UserRow[])[0] ?? null) as UserRow | null;
  }
  return env.DB.prepare(
    `SELECT email, display_name, role, active, password_hash, password_salt
       FROM users WHERE email = ? LIMIT 1`,
  )
    .bind(email)
    .first<UserRow>();
}

/** When this email's lock expires, if it is locked now. ISO string or null. */
async function lockedUntil(env: Env, email: string): Promise<string | null> {
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`
      SELECT MAX(locked_until) AS until FROM login_attempts
      WHERE email = ${email} AND locked_until > NOW()
    `;
    const until = (rows as { until: unknown }[])[0]?.until;
    if (!until) return null;
    return until instanceof Date ? until.toISOString() : String(until);
  }
  const lock = await env.DB.prepare(
    `SELECT MAX(locked_until) AS until FROM login_attempts WHERE email = ? AND locked_until > datetime('now')`,
  )
    .bind(email)
    .first<{ until: string | null }>();
  return lock?.until ?? null;
}

/** Failed attempts inside the current fifteen-minute window. */
async function recentFailures(env: Env, email: string): Promise<number> {
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const rows = await sql`
      SELECT COUNT(*) AS n FROM login_attempts
      WHERE email = ${email} AND failed_at > NOW() - INTERVAL '15 minutes'
    `;
    return Number((rows as { n: number | string }[])[0]?.n ?? 0);
  }
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM login_attempts WHERE email = ? AND failed_at > datetime('now', '-15 minutes')`,
  )
    .bind(email)
    .first<{ n: number }>();
  return recent?.n ?? 0;
}

/**
 * Record one failed attempt, and set the lockout from the fifth onward.
 *
 * A Worker cannot see the client's IP (Cloudflare gives it anycast addresses), so
 * the count is per email — a counter keyed on the wrong address would lock out
 * everyone. Each row carries its own expiry, which is what makes the lock
 * self-healing: nothing has to sweep it for the door to open.
 */
async function recordFailure(env: Env, email: string, count: number) {
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    if (count >= 5) {
      await sql`
        INSERT INTO login_attempts (email, failed_at, locked_until)
        VALUES (${email}, NOW(), NOW() + INTERVAL '15 minutes')
      `;
    } else {
      await sql`
        INSERT INTO login_attempts (email, failed_at, locked_until)
        VALUES (${email}, NOW(), NOW() - INTERVAL '1 day')
      `;
    }
    return;
  }
  const locked = count >= 5 ? "datetime('now', '+15 minutes')" : "datetime('now', '-1 day')";
  await env.DB.prepare(
    `INSERT INTO login_attempts (email, locked_until) VALUES (?, ${locked})`,
  ).bind(email).run();
}

/** A success clears the attempt rows and stamps the login time. */
async function recordSuccess(env: Env, email: string) {
  if (env.NEON_DATABASE_URL) {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    await sql`DELETE FROM login_attempts WHERE email = ${email}`;
    await sql`UPDATE users SET last_login_at = NOW() WHERE email = ${email}`;
    return;
  }
  await env.DB.prepare(`DELETE FROM login_attempts WHERE email = ?`).bind(email).run();
  await env.DB.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE email = ?`).bind(email).run();
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
  const body = (await request.json().catch(() => null)) as LoginBody | null;
  const email = (body?.email || '').trim().toLowerCase();
  const password = body?.password || '';

  if (!email || !password) {
    return json({ error: 'Email and password are required.' }, 400);
  }

  const row = await getUser(env, email);

  // Same message for "no such user" and "wrong password" — don't leak membership.
  const failure = { error: 'Those credentials are not recognised.' };

  // Five failures against one email locks it for a quarter of an hour. Checked
  // before the password is verified, so a locked address costs no PBKDF2 work.
  const until = await lockedUntil(env, email);
  if (until) {
    return json({ error: `Too many failed attempts. This email is locked until ${until.slice(11, 16)} — try again then, or ask an administrator to reset the password.` }, 429);
  }

  const isActive = row?.active === true || row?.active === 1;
  if (!row || !isActive || !row.password_hash || !row.password_salt) {
    await recordFailure(env, email, (await recentFailures(env, email)) + 1);
    return json(failure, 401);
  }

  const ok = await verifyPassword(password, row.password_salt, row.password_hash);
  if (!ok) {
    await recordFailure(env, email, (await recentFailures(env, email)) + 1);
    return json(failure, 401);
  }

  // A success clears the address: someone who logged in is not under attack.
  await recordSuccess(env, email);

  const session: Session = {
    email: row.email,
    role: row.role,
    name: row.display_name,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 12,
  };

  await audit(env, email, 'auth.login', null, { role: row.role });

  return json({
    token: await signToken(env, session),
    user: { email: session.email, name: session.name, role: session.role },
  });
  } catch (err) {
    console.error('Login error:', err);
    return json({ error: `Login error: ${(err as Error).message}` }, 500);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
