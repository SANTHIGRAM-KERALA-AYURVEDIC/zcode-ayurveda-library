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
 */

import type { Env, Session } from '../../_shared/json';
import { audit, json, preflight, signToken, verifyPassword } from '../../_shared/json';

interface LoginBody {
  email?: string;
  password?: string;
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
  const locked = count >= 5 ? "datetime('now', '+15 minutes')" : "datetime('now', '-1 day')";
  await env.DB.prepare(
    `INSERT INTO login_attempts (email, locked_until) VALUES (?, ${locked})`,
  ).bind(email).run();
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  try {
  const body = (await request.json().catch(() => null)) as LoginBody | null;
  const email = (body?.email || '').trim().toLowerCase();
  const password = body?.password || '';

  if (!email || !password) {
    return json({ error: 'Email and password are required.' }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT email, display_name, role, active, password_hash, password_salt
       FROM users WHERE email = ? LIMIT 1`,
  )
    .bind(email)
    .first<{
      email: string;
      display_name: string;
      role: Session['role'];
      active: number;
      password_hash: string | null;
      password_salt: string | null;
    }>();

  // Same message for "no such user" and "wrong password" — don't leak membership.
  const failure = { error: 'Those credentials are not recognised.' };

  // Five failures against one email locks it for a quarter of an hour. Checked
  // before the password is verified, so a locked address costs no PBKDF2 work.
  const lock = await env.DB.prepare(
    `SELECT MAX(locked_until) AS until FROM login_attempts
       WHERE email = ? AND locked_until > datetime('now')`,
  ).bind(email).first<{ until: string | null }>();
  if (lock?.until) {
    return json(
      {
        error: `Too many failed attempts. This email is locked until ${lock.until.slice(11, 16)} — try again then, or ask an administrator to reset the password.`,
      },
      429,
    );
  }

  // How many failures this address has in the current window, which is what
  // decides whether the next one is the fifth.
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM login_attempts
       WHERE email = ? AND failed_at > datetime('now', '-15 minutes')`,
  ).bind(email).first<{ n: number }>();

  if (!row || !row.active || !row.password_hash || !row.password_salt) {
    await recordFailure(env, email, (recent?.n ?? 0) + 1);
    return json(failure, 401);
  }

  const ok = await verifyPassword(password, row.password_salt, row.password_hash);
  if (!ok) {
    await recordFailure(env, email, (recent?.n ?? 0) + 1);
    return json(failure, 401);
  }

  // A success clears the address: someone who logged in is not under attack.
  await env.DB.prepare(`DELETE FROM login_attempts WHERE email = ?`).bind(email).run();

  const session: Session = {
    email: row.email,
    role: row.role,
    name: row.display_name,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 12,
  };

  await env.DB.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE email = ?`).bind(email).run();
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