/**
 * Shared helpers for the G.O.A.L. Pages Functions.
 *
 * Cloudflare Pages Functions run in the Workers runtime: no Node builtins, but
 * Web Crypto (subtle) and the D1 binding are available. Everything the editorial
 * API needs — hashing, signing, verifying — is done with those.
 */

import { neonClient } from './neon';
export { neonClient };

export interface Env {
  DB: D1Database;
  /** Workers AI binding, used to embed search queries and nightly deltas. */
  AI?: Ai;
  VECTOR_INDEX?: VectorizeIndex;
  BUCKET?: R2Bucket;
  AUTH_SECRET?: string;
  /** NVIDIA NIM — the generation layer for /api/ask. Verified live 2026-12-04. */
  NVIDIA_API_KEY?: string;
  /** Zilliz Cloud — the primary vector store. Set it to switch on. */
  ZILLIZ_API_KEY?: string;
  ZILLIZ_HOST?: string;
  ZILLIZ_COLLECTION?: string;
  /** Zotero — the source collection, for searching the whole group library. */
  ZOTERO_API_KEY?: string;
  ZOTERO_LIBRARY_ID?: string;
  /** Force a store instead of inferring it from which credentials are present. */
  VECTOR_PROVIDER?: 'zilliz' | 'vectorize';
  /** Deployment notification is optional; without it the admin must publish manually. */
  DEPLOY_HOOK_URL?: string;
  /** Neon serverless database URL — console editorial layer on TEST. */
  NEON_DATABASE_URL?: string;
}

export function json(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

/**
 * The origin this API serves, and the one CORS will trust. Override it for a
 * test by setting it on globalThis before the module loads.
 *
 * No `process.env`: workerd has no `process`, so referencing one throws
 * "ReferenceError: process is not defined" at module scope — which takes the whole
 * Function down and leaves the previous version serving, so the change looks
 * ignored rather than broken. That is exactly how a CORS fix sat unpublished for
 * one deploy before the deploy output said so.
 */
const SITE_ORIGIN = ((globalThis as { SITE_ORIGIN?: string }).SITE_ORIGIN) as string
  || 'https://goal-ayurveda-library.pages.dev';

export function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      // Our own origin only. A wildcard here meant any site could call these
      // routes from a visitor's browser, which is how an attacker's page reads a
      // response it should not have; the routes are all called by this site's own
      // pages. Set SITE_ORIGIN to move it, and note the preflight cache above:
      // browsers keep this answer for a day, so a change takes effect on the next.
      'Access-Control-Allow-Origin': SITE_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    },
  });
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlEncode(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(s: string): Uint8Array {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/') + '===='.slice(0, (4 - (s.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Constant-time-ish string compare so a valid prefix can't be extended by timing. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signingKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

/** Random salt, hex encoded. */
export function randomSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** PBKDF2-SHA256, 100k iterations — cheap enough for a Worker, slow for a guesser. */
export async function hashPassword(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100_000 },
    key,
    256,
  );
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyPassword(password: string, salt: string, expected: string): Promise<boolean> {
  const got = await hashPassword(password, salt);
  return safeEqual(got, expected);
}

export interface Session {
  email: string;
  role: Role;
  name: string;
  exp: number;
}

export type Role = 'admin' | 'curator' | 'viewer';

/** Signed, opaque-ish session token: base64url(payload).base64url(hmac). */
export async function signToken(env: Env, session: Session): Promise<string> {
  const payload = b64urlEncode(enc.encode(JSON.stringify(session)));
  const key = await signingKey(authSecret(env));
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return `${payload}.${b64urlEncode(new Uint8Array(sig))}`;
}

export async function readSession(secret: string, token: string | null): Promise<Session | null> {
  if (!token) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const key = await signingKey(secret);
  // Copy into a fresh ArrayBuffer: workers-types requires BufferSource, and a
  // Uint8Array view is not assignable to it.
  const sigBytes = b64urlDecode(sig);
  const ok = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer,
    enc.encode(payload),
  );
  if (!ok) return null;
  try {
    const session = JSON.parse(dec.decode(b64urlDecode(payload))) as Session;
    if (typeof session.exp === 'number' && session.exp * 1000 < Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

export function bearer(req: Request): string | null {
  const header = req.headers.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/** The secret used to sign tokens; a stable default keeps local dev working. */
export function authSecret(env: Env): string {
  return env.AUTH_SECRET || 'goal-local-development-secret-please-override';
}

export async function currentUser(req: Request, env: Env): Promise<Session | null> {
  return readSession(authSecret(env), bearer(req));
}

const RANK: Record<Role, number> = { viewer: 1, curator: 2, admin: 3 };

export function can(role: Role, minimum: Role): boolean {
  return RANK[role] >= RANK[minimum];
}

/** Append an audit entry. Never throws — logging must not break the action. */
export async function audit(
  env: Env,
  actor: string,
  action: string,
  target: string | null,
  detail: unknown,
): Promise<void> {
  try {
    if (env.NEON_DATABASE_URL) {
      const sql = neonClient(env.NEON_DATABASE_URL);
      await sql`
        INSERT INTO audit_log (actor, action, target, detail)
        VALUES (${actor}, ${action}, ${target}, ${detail == null ? null : JSON.stringify(detail)})
      `;
    } else {
      await env.DB.prepare(
        `INSERT INTO audit_log (actor, action, target, detail) VALUES (?, ?, ?, ?)`,
      )
        .bind(actor, action, target, detail == null ? null : JSON.stringify(detail))
        .run();
    }
  } catch {
    /* ignore */
  }
}