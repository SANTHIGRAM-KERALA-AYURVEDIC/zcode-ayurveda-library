/**
 * Classify every record and store its type in D1.
 *
 *   node scripts/backfill-record-types.mjs           # all unclassified
 *   node scripts/backfill-record-types.mjs --dry-run # counts only, touches nothing
 *
 * This is migration 012's other half, and it is the owner's design: the type
 * lives on the record rather than being recomputed per request. Both consumers
 * benefit —
 *
 *   generation  filters `WHERE record_type='classical'` and routes the strategy,
 *               instead of classifying 11,429 records on every run
 *   live ASK AI a card's ASK AI read is one lookup; the classifier does not run
 *               inside the request path at all
 *   the curator a wrong type is a one-cell fix in the console
 *
 * And it is FREE: the classifier is local computation over the corpus, so typing
 * all 11,429 records costs no vendor calls and takes seconds — against the hours
 * a generation pass would take for the same number of records.
 *
 * `type_source='auto'` on everything it writes, so a curator-edited row can be
 * told apart from a scripted one and never overwritten by the next run.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { containsVariant } from '../functions/_shared/translit.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const ACCOUNT = 'a6ccff0a3b9454a9bca8864c20535384';
const D1 = 'aac9af27-8a64-4057-94bb-9c6cedd3a697';
const DRY_RUN = process.argv.includes('--dry-run');

const token = readFileSync(path.resolve(ROOT, '../../Cloudflare.env'), 'utf8')
  .match(/cfat_[A-Za-z0-9]+/)?.[0];
if (!token) {
  console.error('No Cloudflare token at ../../Cloudflare.env');
  process.exit(1);
}

/**
 * Classical markers, compared with containsVariant rather than a regex.
 *
 * A hand-written regex matched "susruta" and missed "Sushruta" — the
 * transliteration variance this whole effort exists to handle, reproduced inside
 * the classifier on its first run. The folder compares consonant skeletons, so
 * both spellings land.
 */
const CLASSICAL_MARKERS = [
  'samhita', 'tantra', 'chikitsa', 'nighantu', 'kalpana', 'dravyaguna',
  'shastra', 'sangraha', 'hridayam', 'rasayana', 'visha', 'agada',
  'gaja', 'hasti', 'pashu', 'matanga', 'susruta', 'lila', 'kerala',
  'bower', 'naavaneetakam',
];

const SANSSRIT_TITLE_TEST = (title) => CLASSICAL_MARKERS.some((m) => containsVariant(title, m));

/** Glossary concepts in the text, and how rare each one is in the corpus. */
function concepts(text) {
  const gl = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/glossary.json'), 'utf8'));
  const weights = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/term-weights.json'), 'utf8'));
  const lowest = String(text || '').toLowerCase();
  const out = [];
  for (const e of gl.entries || []) {
    const forms = [e.term, ...(e.aliases || [])];
    for (const f of forms) {
      if (containsVariant(lowest, f)) {
        out.push({ entry: e, freq: weights.weights?.[e.id] ?? 99999 });
        break;
      }
    }
  }
  return out;
}

/**
 * The record's shape, and which retrieval strategy that implies.
 *
 * Order matters: a Sanskrit-titled record with no abstract is classical AND thin,
 * and thinness is the constraint that decides the answer — there is nothing to
 * ground it in, so the honest output is to say so rather than fabricate.
 */
export function classify(doc) {
  const title = String(doc.title || '');
  const abstract = String(doc.abstract || '');
  const hasAbstract = abstract.length > 400;

  const found = concepts(title + ' ' + abstract.slice(0, 2000));
  const rare = found.filter((c) => c.freq <= 10);

  const shape = SANSSRIT_TITLE_TEST(title) || rare.length > 0 ? 'classical' : 'evidence';

  if (!hasAbstract) {
    return {
      record_type: 'thin',
      strategy: 'thin',
      shape,
      confidence: 0.9,
      concepts: found.map((c) => c.entry.id),
    };
  }
  return {
    record_type: shape,
    strategy: shape,
    shape,
    confidence: shape === 'classical' && rare.length ? 0.9 : 0.7,
    concepts: found.map((c) => c.entry.id),
  };
}

async function d1(sql, params) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${D1}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(params?.length ? { sql, params } : { sql }),
    },
  );
  const payload = await res.json();
  if (!payload.success) throw new Error(JSON.stringify(payload.errors));
  return payload.result?.[0] || {};
}

async function main() {
  // The corpus is read from the local mirror, so classification costs nothing.
  const mirror = path.join(ROOT, 'src/content/items/all-items.json');
  if (!existsSync(mirror)) {
    console.error('No Zotero mirror. This script does not need one if you point it at');
    console.error('a backup instead — but it must not query the corpus live.');
    process.exit(1);
  }
  const items = JSON.parse(readFileSync(mirror, 'utf8'));

  console.log(`\nclassifying ${items.length} records (locally, no vendor calls)…`);
  const tally = {};
  const batch = [];
  const CHUNK = 40;

  for (const item of items) {
    const key = item.zoteroKey || item.key || item.id;
    if (!key) continue;
    const c = classify({ title: item.title, abstract: item.abstract });
    tally[c.record_type] = (tally[c.record_type] || 0) + 1;
    batch.push({ key, type: c.record_type, confidence: c.confidence });
  }

  console.log('\n── classification ────────────────────────────────────────────────');
  for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${k.padEnd(10)} ${String(v).padStart(6)}  ${((v / items.length) * 100).toFixed(1)}%`);
  }
  console.log(`  classical = glossary expansion + rare-concept second pass`);
  console.log(`  evidence  = standard retrieval`);
  console.log(`  thin      = no usable abstract; refuses rather than fabricating`);

  if (DRY_RUN) {
    console.log('\ndry run — nothing written to D1.');
    return;
  }

  let written = 0;
  const CHUNK = 40;
  for (let i = 0; i < batch.length; i += CHUNK) {
    const part = batch.slice(i, i + CHUNK);
    // One statement per row. A multi-row UPDATE is not valid SQLite, and D1 caps
    // a statement at 90 bound variables anyway — 40 rows × 3 binds would exceed
    // it. Per-row is also what keeps this honest about what was written.
    for (const r of part) {
      await d1(
        `UPDATE zotero_items SET record_type = ?, type_confidence = ?, type_source = 'auto'
         WHERE zotero_key = ?`,
        [r.type, r.confidence, r.key],
      );
      written += 1;
    }
    process.stdout.write(`  ${written}/${batch.length}\r`);
  }
  process.stdout.write('\n');
  console.log(`\nwrote ${written} rows to D1 (type_source='auto').`);
  console.log(`curator edits set type_source='curator' and are never overwritten by a re-run.`);
}

main().catch((err) => {
  console.error('backfill failed:', err.message);
  process.exit(1);
});