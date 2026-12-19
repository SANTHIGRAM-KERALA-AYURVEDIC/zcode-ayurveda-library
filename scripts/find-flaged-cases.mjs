/**
 * Find the four curator-flagged records in the corpus, so the eval suite can
 * assert on real keys rather than guesses.
 *
 *   node scripts/find-flagged-cases.mjs
 *
 * The four cases are quoted in docs/knowledge/09-ask-ai-relevance.md. This
 * locates each one's zotero_key and prints the neighbours that would compete
 * with it, which is what tells us whether a re-rank is actually working.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const CASES = [
  {
    id: '#1',
    title: 'The Fountain of Youth',
    note: 'many on-topic articles exist; the recommendation was poor',
    match: /fountain of youth/i,
  },
  {
    id: '#2',
    title: 'Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus',
    note: 'connections were not correct; elephant care findable by title',
    match: /matang|līlā|lila|elephant lore/i,
  },
  {
    id: '#3',
    title: 'Susruta and Wise on Ancient Indian Medicine',
    note: 'on-topic articles should have come',
    match: /su[śs]ruta|susruta/i,
  },
  {
    id: '#4',
    title: 'A critical review on vrischika visha W.S.R. to keraliya visha chikitsa',
    note: 'about scorpion-venom toxicology; answers were all about chikitsa generally',
    match: /vri[śs]cika|vrischika|visha chikitsa|keraliya/i,
  },
];

const dir = path.join(ROOT, 'backups');
const newest = existsSync(dir) ? readdirSync(dir).sort().reverse()[0] : null;
if (!newest) {
  console.error('No backup. Run: npm run backup');
  process.exit(1);
}
const rows = JSON.parse(readFileSync(path.join(dir, newest, 'd1', 'zotero_items.json'), 'utf8'));

for (const c of CASES) {
  const hits = rows.filter((r) => c.match.test(String(r.title || '')));
  console.log(`\n${c.id} ${c.title}`);
  console.log(`   ${c.note}`);
  console.log(`   ${hits.length} record(s) whose title matches:`);
  for (const h of hits.slice(0, 12)) {
    console.log(`     ${h.zotero_key}  ${String(h.title).slice(0, 88)}`);
  }
  if (!hits.length) console.log('     (none — the title spelling in the corpus differs)');
}

console.log(`\ncorpus: ${rows.length} records from ${newest}`);