/**
 * Where do the right records actually sit in the retrieval pool?
 *
 *   node scripts/check-pool.mjs
 *
 * The re-rank can only reorder what retrieval already returned. If the correct
 * record is not in the top 24, no amount of re-ranking will find it — and the
 * fix has to be query expansion, not re-ranking. This says which of the two it
 * is, per case, so the next change is aimed at the right thing.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';

const TARGETS = [
  { case: '#1 Fountain of Youth', key: 'YKSDC64J' },
  { case: '#2 elephant', key: 'Y2QX56TV' },
  { case: '#2 elephant', key: 'F6EZZAGI' },
  { case: '#4 toxicology', key: '8BXKZJUR' },
  { case: '#4 toxicology', key: 'XFKPWBDX' },
  { case: '#4 toxicology', key: 'HXW8MK29' },
];

const index = JSON.parse(
  readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'),
);
const byKey = new Map(index.docs.map((d, i) => [d.key, i]));

const QUESTIONS = {
  '#1 Fountain of Youth': 'Tell me about "The Fountain of Youth"',
  '#2 elephant': 'Tell me about "Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus"',
  '#4 toxicology': 'A critical review on vrischika visha W.S.R. to keraliya visha chikitsa',
};

async function main() {
  const cache = {};
  for (const t of TARGETS) {
    const q = QUESTIONS[t.case];
    if (!cache[q]) {
      const [qv] = await embedWithOllama([q], MODEL, { inputType: 'search_query' });
      cache[q] = qv;
    }
    const qv = cache[q];
    const i = byKey.get(t.key);
    if (i === undefined) {
      console.log(`${t.case.padEnd(22)} ${t.key}  NOT IN CORPUS`);
      continue;
    }
    const score = cosine(qv, index.vectors[i]);
    // Its rank among all 11,429.
    const all = index.vectors.map((v) => cosine(qv, v));
    all.sort((a, b) => b - a);
    const rank = all.findIndex((s) => s <= score) + 1;
    console.log(
      `${t.case.padEnd(22)} ${t.key}  score ${score.toFixed(4)}  rank ${rank} of ${index.docs.length}`,
    );
  }
}

main();