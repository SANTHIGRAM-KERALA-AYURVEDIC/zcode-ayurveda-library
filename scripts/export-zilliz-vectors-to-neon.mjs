/**
 * Export the 384-dim bge-small-en-v1.5 vectors that already exist in Zilliz into
 * Neon's record_vectors table — the option the plan itself sanctioned for Phase 1
 * ("vectors exported from Zilliz or re-run with the same model"), used here to
 * finish Phase 4 without burning Workers AI neurons (the daily 10,000 free
 * allocation is exhausted; Zilliz already holds the same model's vectors).
 *
 *   node scripts/export-zilliz-vectors-to-neon.mjs [--batch 500]
 *
 * Reads:  ENV/NEON.env (connection string), ENV/Zlliz-Vector.env (API key + host)
 * Writes: Neon record_vectors (upsert) — derived data, re-buildable
 * Never prints a credential.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { zillizConfig } from './zilliz-credentials.mjs';
import { neon } from '@neondatabase/serverless';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const batchAt = args.indexOf('--batch');
const ZBATCH = batchAt >= 0 ? Number(args[batchAt + 1]) || 500 : 500;
// --all: overwrite EVERY vector with Zilliz's (single provenance). Default: fill only missing.
// --full: cover EVERY record key (no abstract filter) — Zilliz indexed title/authors/
//         journal even for abstract-less records, so the faithful mirror does too.
const ALL = args.includes('--all') || args.includes('--full');

const { apiKey, host, collection } = zillizConfig();
const sql = neon(readNeonUrl());

async function zilliz(endpoint, body) {
  const res = await fetch(`${host}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${endpoint} → HTTP ${res.status} ${text.slice(0, 160)}`);
  }
  if (!res.ok || (typeof payload.code === 'number' && payload.code !== 0)) {
    throw new Error(`${endpoint} → ${payload.message || 'failed'}${payload.code ? ` (code ${payload.code})` : ''}`);
  }
  return payload;
}

const q = async (text, params) => {
  const r = await sql.query(text, params);
  return Array.isArray(r) ? r : r.rows;
};

// 1. The keys to copy: every record (with abstracts) when --all, otherwise only
//    the ones still missing a vector
const FULL = args.includes('--full');
const missing = await q(
  FULL
    ? `SELECT r.zotero_key FROM records r ORDER BY r.zotero_key`
    : ALL
      ? `SELECT r.zotero_key
         FROM records r
         WHERE r.abstract IS NOT NULL AND r.abstract != ''
         ORDER BY r.zotero_key`
      : `SELECT r.zotero_key
         FROM records r
         LEFT JOIN record_vectors rv ON rv.zotero_key = r.zotero_key
         WHERE r.abstract IS NOT NULL AND r.abstract != ''
           AND rv.zotero_key IS NULL
         ORDER BY r.zotero_key`,
);
const keys = missing.map((m) => m.zotero_key);
console.log(`${FULL ? 'Full mirror:' : ALL ? 'Overwriting' : 'Missing in Neon:'} ${keys.length} keys. Pulling from Zilliz ${collection} at ${host}`);

// 2. Fetch each key's vector from Zilliz in batches (zkey field holds the Zotero key)
const vecByKey = new Map();
for (let i = 0; i < keys.length; i += ZBATCH) {
  const slice = keys.slice(i, i + ZBATCH);
  const filter = `zkey in [${slice.map((k) => `"${k}"`).join(',')}]`;
  const payload = await zilliz('/v2/vectordb/entities/query', {
    collectionName: collection,
    filter,
    outputFields: ['zkey', 'vector'],
    limit: slice.length,
  });
  const rows = payload.data || [];
  for (const row of rows) {
    if (row.zkey && Array.isArray(row.vector)) vecByKey.set(row.zkey, row.vector);
  }
  process.stdout.write(`  fetched ${Math.min(i + ZBATCH, keys.length)}/${keys.length} (matched so far ${vecByKey.size})\r`);
}
console.log(`\nMatched in Zilliz: ${vecByKey.size} of ${keys.length}`);

// 3. Upsert into Neon. Keys are parameters; vectors are numeric literals we
//    formatted ourselves (no injection surface).
let done = 0;
const IBATCH = 100;
const foundKeys = keys.filter((k) => vecByKey.has(k));
for (let i = 0; i < foundKeys.length; i += IBATCH) {
  const slice = foundKeys.slice(i, i + IBATCH);
  const values = [];
  const params = [];
  let p = 1;
  for (const k of slice) {
    const vec = vecByKey.get(k).map((v) => Number(Number(v).toFixed(6))).join(',');
    values.push(`($${p}, '[${vec}]'::vector(384), 'bge-small-en-v1.5', NOW())`);
    params.push(k);
    p++;
  }
  const text =
    'INSERT INTO record_vectors (zotero_key, embedding, model, updated_at) VALUES ' +
    values.join(',') +
    ' ON CONFLICT (zotero_key) DO UPDATE SET embedding = excluded.embedding, model = excluded.model, updated_at = NOW()';
  await q(text, params);
  done += slice.length;
  process.stdout.write(`  inserted ${done}/${foundKeys.length}\r`);
}

const notFound = keys.filter((k) => !vecByKey.has(k));
const total = await q('SELECT COUNT(*)::int AS n FROM record_vectors');
console.log(`\nDone: ${done} vectors copied into Neon. Not found in Zilliz: ${notFound.length}`);
console.log('record_vectors now:', total[0].n);
if (notFound.length) {
  const out = path.join(ROOT, 'backups', `zilliz-missing-keys-${new Date().toISOString().slice(0, 10)}.txt`);
  console.log(`(keys listed in ${out} — to write by a later embedding run)`);
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, notFound.join('\n') + '\n');
}
process.exit(0);
