#!/usr/bin/env node
/**
 * Sync the Zotero collection list (names + counts) for the library.
 *
 * The item snapshot already carries per-item collection membership
 * (`data.collections`), so this only needs the collection NAMES:
 *
 *   /groups/{id}/collections  ->  src/content/items/collections.json
 *
 * Read-only against Zotero. Never writes to the library.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'src', 'content', 'items');
const OUT_FILE = path.join(CONTENT_DIR, 'collections.json');
const GROUP_ID = process.env.ZOTERO_GROUP_ID || '4545912';

async function loadDotEnv() {
  try {
    const raw = await fs.readFile(path.join(ROOT, '.env'), 'utf-8');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i < 0) continue;
      const k = t.slice(0, i).trim();
      const v = t.slice(i + 1).trim().replace(/^['"]|['"]$/g, '');
      if (!(k in process.env)) process.env[k] = v;
    }
  } catch {
    // .env is optional when the environment already carries the key.
  }
}

async function main() {
  await loadDotEnv();
  const apiKey = process.env.ZOTERO_API_KEY;
  if (!apiKey) {
    console.error('ZOTERO_API_KEY is not set (env or .env).');
    process.exit(1);
  }

  const collections = [];
  let start = 0;
  for (;;) {
    const url = `https://api.zotero.org/groups/${GROUP_ID}/collections?limit=100&start=${start}`;
    const res = await fetch(url, {
      headers: { 'Zotero-API-Version': '3', 'Zotero-API-Key': apiKey },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const batch = await res.json();
    for (const c of batch) {
      collections.push({
        key: c.data.key,
        name: c.data.name,
        numItems: c.meta.numItems,
        parentCollection: c.data.parentCollection || false,
      });
    }
    if (batch.length < 100) break;
    start += batch.length;
  }

  collections.sort((a, b) => a.name.localeCompare(b.name));
  await fs.mkdir(CONTENT_DIR, { recursive: true });
  await fs.writeFile(OUT_FILE, JSON.stringify(collections, null, 2));
  console.log(`Saved ${collections.length} collections -> ${path.relative(ROOT, OUT_FILE)}`);
  for (const c of collections) console.log(`  ${c.name} [${c.key}] ${c.numItems}`);
}

main().catch((err) => {
  console.error('Collection sync failed:', err.message);
  process.exit(1);
});
