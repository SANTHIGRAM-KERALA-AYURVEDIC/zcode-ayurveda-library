/**
 * Would a second, targeted retrieval pass reach the elephant records?
 *
 *   node scripts/check-second-pass.mjs
 *
 * The measurement said expansion lifts "Hastyăyurvĕda--a complete treatise on
 * elephants" from rank 74 to rank 40 — real movement, but still outside a
 * top-24 pool, and production's Zilliz topK ceiling is 20. So the question is
 * not whether expansion helps, it is whether a SECOND query built from the rare
 * concept's own vocabulary can reach what the first one cannot.
 *
 * This embeds the concept text alone and reports where the elephant records land.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';

const index = JSON.parse(
  readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'),
);

const TARGETS = ['YLBTUQAK', 'T8LRQVP3', 'Y2QX56TV', 'F6EZZAGI'];

const QUERIES = [
  'Elephant Ayurveda',
  'Hastyayurveda',
  'Gajashastra',
  'Matanga Lila',
  'Elephant Ayurveda; Hastyayurveda; Gajashastra; Pashu Ayurveda; Elephant Medicine',
];

async function main() {
  for (const q of QUERIES) {
    const [qv] = await embedWithOllama([q], MODEL, { inputType: 'search_query' });
    const all = index.vectors.map((v, i) => ({ key: index.docs[i].key, s: cosine(qv, v) }));
    all.sort((a, b) => b.s - a.s);

    const found = TARGETS.map((k) => {
      const i = all.findIndex((x) => x.key === k);
      return i === -1 ? `${k}:—` : `${k}:${i + 1}`;
    }).join('  ');

    console.log(`  "${q}"`);
    console.log(`     ranks: ${found}`);
  }
}

main();