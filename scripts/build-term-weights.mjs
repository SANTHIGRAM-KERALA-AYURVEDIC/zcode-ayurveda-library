/**
 * How often each glossary concept actually occurs in the corpus.
 *
 *   node scripts/build-term-weights.mjs
 *
 * This is the input to R2 — "a term in 4 records outranks a term in 500" — and
 * it is computed here, offline, rather than per request. A frequency table
 * rebuilt on every question would add latency for a number that changes once a
 * night.
 *
 * WHY IT MATTERS — the #4 case, concretely:
 *
 *   GOAL-031 Agada Tantra    alias "Visha Chikitsa"   → few records
 *   GOAL-022 Kayachikitsa    alias "Chikitsa"        → thousands of records
 *
 * Both are glossary hits on "vrischika visha W.S.R. to keraliya visha chikitsa".
 * Unweighted, they tie and the answer comes out about medicine in general. The
 * weight from this file separates them: the compound that appears in a handful
 * of records outranks the word that appears everywhere.
 *
 * The corpus is the newest backup's zotero_items dump, so this runs against the
 * same records the site serves.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { containsVariant } from '../functions/_shared/translit.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const glossary = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/glossary.json'), 'utf8'));
const entries = (glossary.entries || []).filter((e) => !e.status || e.status === 'Active');

/** The newest backup's zotero_items dump. */
function corpusPath() {
  const dir = path.join(ROOT, 'backups');
  if (!existsSync(dir)) return null;
  const newest = readdirSync(dir).sort().reverse()[0];
  if (!newest) return null;
  const p = path.join(dir, newest, 'd1', 'zotero_items.json');
  return existsSync(p) ? p : null;
}

function main() {
  const cp = corpusPath();
  if (!cp) {
    console.error('No backup to count from. Run: npm run backup');
    process.exit(1);
  }
  const rows = JSON.parse(readFileSync(cp, 'utf8'));
  console.log(`counting ${entries.length} glossary concepts across ${rows.length} records…`);

  const weights = {};
  const titleHits = {};

  for (const row of rows) {
    const title = String(row.title || '');
    const body = String(row.abstract || '');
    const seen = new Set();

    for (const entry of entries) {
      const forms = [entry.term, ...(entry.aliases || [])];
      let hit = false;
      let titleHit = false;
      for (const f of forms) {
        if (containsVariant(title, f)) {
          titleHit = true;
          hit = true;
          break;
        }
      }
      if (!hit && body && containsVariant(body, entry.term)) hit = true;
      if (!hit) {
        for (const alias of entry.aliases || []) {
          if (containsVariant(body, alias)) {
            hit = true;
            break;
          }
        }
      }
      if (!hit) continue;
      // A record counts once for a concept even if it mentions it five times:
      // this is document frequency, not term frequency.
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      weights[entry.id] = (weights[entry.id] || 0) + 1;
      if (titleHit) titleHits[entry.id] = (titleHits[entry.id] || 0) + 1;
    }
  }

  const out = {
    generated: new Date().toISOString(),
    source: path.relative(ROOT, cp),
    records: rows.length,
    concepts: entries.length,
    weights,
    titleHits,
  };

  const target = path.join(ROOT, 'functions/_shared/term-weights.json');
  writeFileSync(target, JSON.stringify(out, null, 1) + '\n');

  const ranked = Object.entries(weights).sort((a, b) => b[1] - a[1]);
  console.log(`\nwrote ${path.relative(ROOT, target)}`);
  console.log(`\nmost common concepts:`);
  for (const [id, n] of ranked.slice(0, 8)) {
    const e = entries.find((x) => x.id === id);
    console.log(`  ${String(n).padStart(5)}  ${id}  ${e?.term}`);
  }
  console.log(`\nrarest:`);
  for (const [id, n] of ranked.slice(-8)) {
    const e = entries.find((x) => x.id === id);
    console.log(`  ${String(n).padStart(5)}  ${id}  ${e?.term}`);
  }
  const zero = entries.filter((e) => !weights[e.id]).map((e) => e.id);
  if (zero.length) console.log(`\nnot present in the corpus at all: ${zero.join(', ')}`);
}

main();