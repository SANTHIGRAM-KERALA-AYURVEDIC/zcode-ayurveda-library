/**
 * Per-identity rate limiting, stored in D1.
 *
 * Why this exists: the generation routes call a language model on a paid free
 * tier. A single caller in a loop, or one stuck client retrying every second,
 * drains a quota that the whole site then shares — the failure looks like "Ask AI
 * is down" to everyone else, and nothing in the logs says why.
 *
 * Keyed on the strongest identity available, in order: the signed-in session's
 * email, then the client IP, then nothing (a route that cannot identify its caller
 * is declined by its own guard rather than left unlimited). D1 rather than a
 * Worker-local counter, because an isolate's memory is per-colo and a limit that
 * resets on every cold start is decoration.
 *
 * Deliberately generous: these are ceilings against accidents and abuse, not a
 * billing plan. A curator working through backfill will not hit them.
 */

/** Table created by migration 009. */
const TABLE = 'rate_limits';

export interface Limit {
  /** How many calls the identity may make in the window. */
  max: number;
  /** Window length in seconds. */
  windowSeconds: number;
}

// Not Record<string, Limit> on purpose. With that annotation keyof typeof LIMITS is
// string, so consume(env, 'anything') compiles — and a route with no entry here throws
// TypeError at runtime. The live /api/analytics beacon did exactly that: every pageview
// returned 500 "Cannot read properties of undefined (reading 'windowSeconds')", which
// the security audit only saw as "no 429 in 125 calls". A closed key union makes an
// unconfigured route a compile error instead of a 500 in production.
export const LIMITS = {
  // One question is 1 embed + up to 20 retrievals + one 550B generation. 30 in
  // ten minutes is a person asking quickly, or a script that will now be told no.
  ask: { max: 30, windowSeconds: 600 },
  // Drafting is curator-only and heavier: one generation of up to 900 tokens.
  draft: { max: 20, windowSeconds: 600 },
  // The whole-library Zotero search costs an upstream call on every request.
  zoteroSearch: { max: 60, windowSeconds: 600 },
  // The pageview beacon. Cheap per call, but a stuck client retrying every second
  // writes with no ceiling, and the analytics read is only as good as its data.
  // 60 page loads in ten minutes is heavy browsing; the security audit's 125-call
  // burst is a stuck client, and call 61 tells it no. Without this entry the route
  // called consume('analytics') against a LIMITS table with no rule for it, which
  // is unlimited by construction — the gate reported "no 429 in 125 calls".
  analytics: { max: 60, windowSeconds: 600 },
};

export class RateLimited extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super(`Rate limit reached. Try again in ${retryAfterSeconds} seconds.`);
    this.name = 'RateLimited';
  }
}

/**
 * Consume one call against `identity`, or throw RateLimited.
 *
 * Old rows are swept as a side effect of reading, so the table stays small without
 * a scheduled job: a window that has fully elapsed deletes itself when next read.
 */
export async function consume(env: { DB: D1Database }, route: keyof typeof LIMITS, identity: string): Promise<void> {
  const limit = LIMITS[route];
  const since = new Date(Date.now() - limit.windowSeconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM ${TABLE}
      WHERE route = ? AND identity = ? AND created_at > ?`,
  ).bind(route, identity, since).first<{ n: number; oldest: string | null }>();

  if ((row?.n ?? 0) >= limit.max) {
    // Retry after the oldest call in the window ages out, so waiting really works.
    const oldest = row?.oldest ? new Date(row.oldest.replace(' ', 'T') + 'Z').getTime() : Date.now();
    const retry = Math.max(1, Math.ceil((oldest + limit.windowSeconds * 1000 - Date.now()) / 1000));
    throw new RateLimited(retry);
  }

  await env.DB.prepare(
    `INSERT INTO ${TABLE} (route, identity) VALUES (?, ?)`,
  ).bind(route, identity).run();

  // Free the expired rows for this identity while we are here. Cheap because it
  // only runs on a call that was just allowed, and it needs no cron.
  await env.DB.prepare(
    `DELETE FROM ${TABLE} WHERE route = ? AND identity = ? AND created_at <= ?`,
  ).bind(route, identity, since).run();
}

/** The caller's identity for rate limiting: the session if there is one, else the IP. */
export function identityFor(request: Request, email?: string | null): string {
  if (email) return `user:${email}`;
  const ip = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'anonymous';
  return `ip:${ip.split(',')[0].trim()}`;
}