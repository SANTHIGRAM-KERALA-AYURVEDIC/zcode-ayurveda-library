/**
 * Neon serverless client for the G.O.A.L. Pages Functions.
 *
 *   import { neonClient } from '../_shared/neon';
 *   const sql = neonClient(env.NEON_DATABASE_URL);
 *   const rows = await sql`SELECT * FROM users WHERE email = ${email}`;
 *
 * Uses @neondatabase/serverless over HTTP — no TCP connection, works inside
 * Cloudflare Pages Functions. The client is cached per module so repeated calls
 * reuse the same underlying fetch pool.
 *
 * Nothing is written to Neon here — this is just the client factory. Each
 * caller is responsible for its own SQL. Production (D1) is untouched.
 */

import { neon } from '@neondatabase/serverless';

let client: ReturnType<typeof neon> | null = null;

/** Get (or create) the Neon SQL client for the given database URL. */
export function neonClient(databaseUrl: string): ReturnType<typeof neon> {
  if (!client) {
    client = neon(databaseUrl);
  }
  return client;
}
