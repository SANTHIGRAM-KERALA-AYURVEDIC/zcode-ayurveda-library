/**
 * Build glossary.json from the curator's v03 CSV.
 *
 *   node scripts/build-glossary-v3.mjs <csv>
 *
 * The v03 table is the first version to carry the two columns the retrieval has been
 * guessing at:
 *
 *   english_gloss  "Abhyanga" → "therapeutic oil massage; external oleation"
 *   theme_pillar   "Evidence" | "ExploreAyurveda" | "Innovation" | "Integration"
 *
 * The English gloss is the Sanskrit→English bridge, and it is the whole failure mode
 * this project has been fighting: bge-small is an English embedder, so *Gajashastra*
 * carries almost no signal to it while *elephant* carries all of it. The gloss gives
 * the model the English it can actually use, from the curator rather than inferred by
 * a `SANSSRIT_MARKERS` heuristic.
 *
 * THEME PILLAR IS THE ROUTING KEY. A question about toxicology should not be answered
 * from plant science. The pillar is what makes "don't serve oranges for apples" a
 * check rather than a hope.
 *
 * The CSV is the curator's export — untrusted third-party data. It is parsed, never
 * executed, and it is written to a JSON file the code reads. Nothing is interpolated
 * into HTML.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const src = process.argv[2];
if (!src) {
  console.error('usage: node scripts/build-glossary-v3.mjs <path-to-csv>');
  process.exit(1);
}

/**
 * Minimal CSV parse: quoted fields, doubled quotes as an escape.
 *
 * The v03 table is quoted and comma-separated with semicolon-separated alias lists,
 * so a naive split on commas breaks on "Garbha; Garbha Vigyana; Embryo; Fetus". A
 * parser that drops one alias silently is worse than no parser.
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += c;
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      continue;
    }
    if (c === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    if (c === '\r') continue;
    field += c;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim()));
}

const rows = parseCsv(readFileSync(src, 'utf8'));

// Row 1 is the title; row 2 is the header.
const header = rows[1]?.map((h) => h.trim().toLowerCase()) || [];
const idx = {
  id: header.indexOf('id'),
  term: header.findIndex((h) => h.includes('primary term')),
  category: header.indexOf('category'),
  aliases: header.findIndex((h) => h.includes('aliases')),
  gloss: header.findIndex((h) => h.includes('english gloss')),
  pillar: header.findIndex((h) => h.includes('theme pillar') || h.includes('pillar')),
};

console.log(`\nheader: ${header.join(' | ')}`);
console.log(`columns found: id=${idx.id} term=${idx.term} category=${idx.category} aliases=${idx.aliases} gloss=${idx.gloss} pillar=${idx.pillar}\n`);

if (idx.id < 0 || idx.term < 0 || idx.aliases < 0) {
  console.error('The CSV does not have the columns this build expects.');
  process.exit(1);
}

const entries = [];
const pillarTally = {};
const categoryTally = {};

for (const r of rows.slice(2)) {
  const id = (r[idx.id] || '').trim();
  if (!id || !id.startsWith('GOAL-')) continue;

  const term = (r[idx.term] || '').trim();
  const aliases = (r[idx.aliases] || '')
    .split(';')
    .map((a) => a.trim())
    .filter(Boolean);
  const gloss = (r[idx.gloss] || '').trim();
  const pillar = (r[idx.pillar] || '').trim();

  // Every alias becomes an entry in the flat synonym list, so a query mentioning any
  // of them maps to the same concept. The term itself leads.
  const forms = [term, ...aliases];

  entries.push({
    id,
    term,
    category: (r[idx.category] || '').trim(),
    aliases,
    forms,
    english_gloss: gloss,
    theme_pillar: pillar,
    status: 'Active',
  });

  pillarTally[pillar] = (pillarTally[pillar] || 0) + 1;
  categoryTally[(r[idx.category] || '').trim()] = (categoryTally[(r[idx.category] || '').trim()] || 0) + 1;
}

const out = {
  generated: new Date().toISOString(),
  source: path.basename(src),
  count: entries.length,
  columns: { id: idx.id, term: idx.term, category: idx.category, aliases: idx.aliases, gloss: idx.gloss, pillar: idx.pillar },
  entries,
};

writeFileSync(path.join(ROOT, 'functions/_shared/glossary.json'), JSON.stringify(out, null, 1) + '\n');

console.log(`wrote functions/_shared/glossary.json — ${entries.length} entries\n`);

console.log('by theme pillar:');
for (const [k, v] of Object.entries(pillarTally).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(4)}  ${k || '(none)'}`);
}

console.log('\nby category:');
for (const [k, v] of Object.entries(categoryTally).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(4)}  ${k}`);
}

const withGloss = entries.filter((e) => e.english_gloss).length;
console.log(`\n${withGloss}/${entries.length} entries carry an English gloss — the bridge the model can use.`);
if (withGloss < entries.length) {
  console.log('Entries without one must not be expanded into English by guesswork;');
  console.log('their Sanskrit aliases alone are what the previous version relied on.');
}