/**
 * Pull curation pins from Neon into src/data/pins.json at build time.
 *
 *   node scripts/sync-curation.js
 *
 * The database is the source of truth for editorial pins; the static build bakes
 * the current state in so the home page renders without a round trip. The client
 * then asks /api/curation/load for anything newer, which is how an edit becomes
 * visible without a rebuild.
 *
 * Reads from Neon on TEST (via NEON_DATABASE_URL), falling back to Cloudflare D1
 * on Production.
 *
 * If neither is configured (a local build without credentials) the committed
 * pins.json is used unchanged, so the build never breaks.
 */

import fs from 'fs/promises';
import { readFileSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { neon } from '@neondatabase/serverless';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PINS = path.join(ROOT, 'src', 'data', 'pins.json');

/** Splice a 12-pin carousel: Monthly Highlights (8) then editorial picks (4). */
const HIGHLIGHTS = 8;
const PICKS = 4;

async function loadDotEnv() {
  // Node does not load .env by itself, and the build runs from `npm run build:all`.
  for (const file of ['.env.local', '.env']) {
    try {
      const raw = await fs.readFile(path.join(ROOT, file), 'utf-8');
      for (const line of raw.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const eq = t.indexOf('=');
        if (eq === -1) continue;
        const key = t.slice(0, eq).trim();
        const value = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (key && process.env[key] === undefined) process.env[key] = value;
      }
    } catch { /* not present — fine */ }
  }
}

async function neonCredentials() {
  const url = process.env.NEON_DATABASE_URL;
  if (!url) return null;
  return { url };
}

async function neonQuery(sql) {
  const sqlClient = neon(process.env.NEON_DATABASE_URL);
  // The Neon driver only accepts tagged templates (sql`...`) or .query() for
  // dynamic text; calling it as a plain function throws and silently demoted
  // the build to D1 (keeping the stale pins.json).
  return await sqlClient.query(sql);
}

async function cloudflareCredentials() {
  // Cloudflare.env sits one level above the project; fall back to environment.
  const candidates = [
    process.env.CLOUDFLARE_ENV_FILE,
    path.resolve(ROOT, '../../Cloudflare.env'),
    path.resolve(ROOT, '../Cloudflare.env'),
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      const text = await fs.readFile(file, 'utf-8');
      const token = /cfat_[A-Za-z0-9]+/.exec(text)?.[0];
      const account = /accounts\/([0-9a-f]+)/.exec(text)?.[1];
      if (token && account) return { token, account };
    } catch { /* try the next candidate */ }
  }

  return {
    token: process.env.CLOUDFLARE_API_TOKEN,
    account: process.env.CLOUDFLARE_ACCOUNT_ID,
  };
}

async function d1Query({ token, account, databaseId }, sql) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }),
    },
  );
  const payload = await res.json();
  if (!payload.success) throw new Error(JSON.stringify(payload.errors || 'query failed'));
  const result = payload.result?.[0];
  return result?.results || [];
}

function databaseId() {
  if (process.env.GOAL_D1_DATABASE_ID) return process.env.GOAL_D1_DATABASE_ID;
  try {
    const toml = readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
    return /database_id\s*=\s*"([^"]+)"/.exec(toml)?.[1];
  } catch {
    return undefined;
  }
}

async function main() {
  await loadDotEnv();

  // Prefer Neon on TEST; fall back to Cloudflare D1 on Production.
  const neonUrl = process.env.NEON_DATABASE_URL;
  if (neonUrl) {
    try {
      const rows = await neonQuery(`
        SELECT zotero_key, headline, impact, pillar, note, source_category,
               image, slot, added_by, added_at, updated_at
          FROM pins ORDER BY updated_at DESC
      `);

      // Shape-tolerant: the Neon mirror table was created from the D1 backup
      // with (id, name), while the editorial schema uses
      // (id, title, description, visibility, updated_at). SELECT * reads both.
      const rawCollections = await neonQuery(`SELECT * FROM collections`);
      const collections = (rawCollections || [])
        .map((c) => ({
          id: String(c.id),
          title: c.title ?? c.name ?? String(c.id),
          description: c.description ?? null,
          visibility: c.visibility ?? 'public',
          updatedAt: c.updated_at ?? null,
        }))
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

      const items = (rows || []).map((r) => ({
        key: r.zotero_key,
        headline: r.headline || undefined,
        impact: r.impact || undefined,
        pillar: r.pillar || undefined,
        note: r.note || undefined,
        sourceCategory: r.source_category || undefined,
        image: r.image || undefined,
        slot: r.slot || undefined,
        addedBy: r.added_by || undefined,
        addedAt: r.added_at || undefined,
        updatedAt: r.updated_at || undefined,
      }));

      const payload = {
        version: 2,
        updatedAt: new Date().toISOString(),
        carousel: items.slice(0, HIGHLIGHTS + PICKS),
        collections: collections || [],
        pins: items,
      };

      await fs.writeFile(PINS, JSON.stringify(payload, null, 2) + '\n');
      console.log(`Pulled ${items.length} pin(s) from Neon into pins.json`);
      return;
    } catch (err) {
      console.warn(`WARNING: could not read Neon (${err.message}) — falling back to Cloudflare D1`);
    }
  }

  const cf = await cloudflareCredentials();
  const dbId = databaseId();

  if (!cf.token || !cf.account || !dbId || dbId.includes('REPLACE')) {
    console.log('Cloudflare D1 not configured — keeping existing pins.json');
    return;
  }

  try {
    const pins = await d1Query({ ...cf, databaseId: dbId }, `
      SELECT zotero_key, headline, impact, pillar, note, source_category,
             image, slot, added_by, added_at, updated_at
        FROM pins ORDER BY updated_at DESC
    `);

    const collections = await d1Query({ ...cf, databaseId: dbId }, `
      SELECT c.id, c.title, c.description, c.visibility
        FROM collections c ORDER BY c.updated_at DESC
    `);

    const items = (pins || []).map((r) => ({
      key: r.zotero_key,
      headline: r.headline || undefined,
      impact: r.impact || undefined,
      pillar: r.pillar || undefined,
      note: r.note || undefined,
      sourceCategory: r.source_category || undefined,
      image: r.image || undefined,
      slot: r.slot || undefined,
      addedBy: r.added_by || undefined,
      addedAt: r.added_at || undefined,
      updatedAt: r.updated_at || undefined,
    }));

    const payload = {
      version: 2,
      updatedAt: new Date().toISOString(),
      carousel: items.slice(0, HIGHLIGHTS + PICKS),
      collections: collections || [],
      pins: items,
    };

    await fs.writeFile(PINS, JSON.stringify(payload, null, 2) + '\n');
    console.log(`Pulled ${items.length} pin(s) from Cloudflare D1 into pins.json`);
  } catch (err) {
    console.warn(`WARNING: could not read Cloudflare D1 (${err.message}) — keeping existing pins.json`);
  }
}

main();