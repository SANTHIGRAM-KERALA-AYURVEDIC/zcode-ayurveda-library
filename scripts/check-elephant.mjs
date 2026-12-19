/**
 * The elephant question, measured directly.
 *
 *   node scripts/check-elephant.mjs
 *
 * The owner's hint: "Elephant is the keyword that will help." Case #2's question
 * already contains the word "Elephant" — "…The Elephant Lore Of The Hindus" — so
 * if the corpus's elephant records cannot be found, the cause is in the corpus
 * or the model, not in a query expansion that has nothing to add.
 *
 * This lists every record whose title or glossary membership is about elephants,
 * and its cosine rank for that question, so the answer is a number rather than a
 * guess about whether the glossary has a gap or the corpus does.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';
import { expandQuery } from '../functions/_shared/glossary-score.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';

const QUESTION = 'Tell me about "Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus"';

const index = JSON.parse(
  readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'),
);

async function main() {
  const [qvRaw] = await embedWithOllama([QUESTION], MODEL, { inputType: 'search_query' });
  const expanded = expandQuery(QUESTION);
  const [qvX] = expanded.added?.length
    ? await embedWithOllama([expanded.text], MODEL, { inputType: 'search_query' })
    : [qvRaw];

  const rankOf = (qv, key) => {
    const i = index.docs.findIndex((d) => d.key === key);
    if (i === -1) return null;
    const score = cosine(qv, index.vectors[i]);
    const all = index.vectors.map((v) => cosine(qv, v));
    all.sort((a, b) => b - a);
    return { score, rank: all.findIndex((s) => s <= score) + 1 };
  };

  const elephants = index.docs.filter((d) => /elephant|gaja|hasti|matang/i.test(String(d.title)));
  console.log(`\nquestion: ${QUESTION}`);
  console.log(`expansion: ${expanded.added?.join('; ') || '(nothing — the keyword is already there)'}`);
  console.log(`\n${elephants.length} record(s) whose title names an elephant / Matanga:\n`);
  console.log('  key        raw-score  raw-rank   expanded-score  expanded-rank  title');

  for (const e of elephants.slice(0, 20)) {
    const a = rankOf(qvRaw, e.key);
    const b = rankOf(qvX, e.key);
    console.log(
      `  ${e.key}  ${a ? a.score.toFixed(4) : '  —  '}  ${String(a?.rank ?? '—').padStart(6)}   ` +
      `${b ? b.score.toFixed(4) : '  —  '}  ${String(b?.rank ?? '—').padStart(6)}   ${String(e.title).slice(0, 50)}`,
    );
  }

  // And the glossary's own count for the elephant concepts.
  const gl = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/glossary.json'), 'utf8'));
  const w = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/term-weights.json'), 'utf8'));
  for (const id of ['GOAL-015', 'GOAL-016', 'GOAL-033']) {
    const e = gl.entries.find((x) => x.id === id);
    console.log(`  ${id} ${e?.term} — ${w.weights[id] ?? 0} records in the corpus`);
  }
}

main();