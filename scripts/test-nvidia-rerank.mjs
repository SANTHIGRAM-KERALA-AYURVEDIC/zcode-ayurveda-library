/**
 * Can NVIDIA's cross-encoder reranker fix what cosine cannot?
 *
 *   node scripts/test-nvidia-rerank.mjs
 *
 * The reranker is a different animal from the glossary re-rank, and the session
 * already measured the difference by getting it wrong once:
 *
 *   - the glossary re-rank is a heuristic second signal (rarity × compound
 *     weight). It let a 0.667-cosine biography outrank a 0.786-cosine
 *     exact-title match, so it was left off by default.
 *   - a cross-encoder reranker takes query and document TOGETHER and returns one
 *     relevance score. It cannot be outvoted by the cosine it is reordering,
 *     because it replaces the ordering rather than blending with it.
 *
 * The test is the case cosine cannot solve: two spellings of one work, where the
 * sibling sits at rank 679 and the neighbours are all wrong-subject records.
 * If the reranker lifts the elephant records above the junk, the remaining gap
 * in ASK AI is a reranking gap, not a model gap — which is a much cheaper fix
 * than the re-index the model trial pointed at.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithNvidia, nvidiaKey, cosine, truncate } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const RERANK_URL = 'https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-rerank-1b/reranking';

/** Case #2's candidates, with what each one actually is. */
const CASE2 = {
  query: 'Tell me about "Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus"',
  candidates: [
    { key: 'F6EZZAGI', title: 'Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus', truth: 'the record itself' },
    { key: 'K3ZPAZJR', title: 'Biography of Narahari -- the author of Raja-Nighantu', truth: 'junk (won on cosine)' },
    { key: 'Q6QPYIXE', title: 'Medical information in Agnipurana', truth: 'junk (won on cosine)' },
    { key: 'V7LPFQYV', title: 'Narrative Literature Review on Vyadhi Nigraha: A Jaina Ayurveda ', truth: 'junk (won on cosine)' },
    { key: 'YLBTUQAK', title: 'Hastyayurveda -- a complete treatise on elephants', truth: 'CORRECT — the sibling work' },
    { key: 'T8LRQVP3', title: 'Hastyayurveda -- a complete treatise on elephants', truth: 'CORRECT — the sibling work' },
    { key: 'Y2QX56TV', title: 'Matangaliilaa', truth: 'CORRECT — same work, other spelling' },
  ],
};

async function rerank(query, texts) {
  const key = nvidiaKey();
  const res = await fetch(RERANK_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'nvidia/nemotron-3.5-rerank-1b',
      query,
      passages: texts.map((t) => ({ text: t })),
    }),
    signal: AbortSignal.timeout(120000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`rerank HTTP ${res.status}: ${detail.slice(0, 300)}`);
  }
  return res.json();
}

async function main() {
  const c = CASE2;
  console.log(`\nquery: ${c.query}\n`);

  const texts = c.candidates.map((x) => x.title);

  // What cosine says — the scores measured earlier this session.
  const key = nvidiaKey();
  const [qv] = await embedWithNvidia([c.query], 'nvidia/nemotron-3.5-embed-1b', { inputType: 'query', key });
  const [pv] = await embedWithNvidia(texts, 'nvidia/nemotron-3.5-embed-1b', { inputType: 'passage', key });
  const cos = texts.map((_, i) => cosine(qv, pv[i]));

  console.log('── cosine order (what retrieval gives us today) ────────────────────');
  const byCos = texts.map((t, i) => ({ t, s: cos[i], i })).sort((a, b) => b.s - a.s);
  byCos.forEach((r, n) => console.log(`  ${n + 1}. ${r.s.toFixed(4)}  ${r.t.slice(0, 58)}`));

  console.log('\n── reranker order (the question being asked) ─────────────────────');
  let order;
  try {
    const out = await rerank(c.query, texts);
    // NVIDIA returns rankings as [{index, logit}] or similar; normalise defensively
    // because the exact shape is the thing this test is also discovering.
    order = normalise(out, texts.length);
    order.forEach((r, n) => {
      const c2 = c.candidates[r.index];
      console.log(
        `  ${n + 1}. ${r.score === null ? '     —    ' : r.score.toFixed(4)}  ${c2.key}  ${c2.title.slice(0, 46)}  ← ${c2.truth}`,
      );
    });
  } catch (err) {
    console.log(`  FAILED: ${err.message}`);
    console.log('\n  the endpoint shape or model name is not what was assumed.');
    return;
  }

  const truthOnTop = order.slice(0, 3).filter((r) => c.candidates[r.index].truth.startsWith('CORRECT')).length;
  console.log(`\n  cosine put ${byCos.slice(0, 3).filter((r) => c.candidates[r.i].truth.startsWith('CORRECT')).length} correct records in its top 3`);
  console.log(`  rerank put ${truthOnTop} correct records in its top 3`);
  console.log(truthOnTop >= 2
    ? '\n  the reranker fixes what cosine could not — this is a ranking gap, not a model gap.'
    : '\n  the reranker does not fix it either. The gap is elsewhere.');
}

/** NVIDIA's rerank responses vary in shape; handle the known ones. */
function normalise(out, n) {
  const rows = [];
  const arr = out.rankings || out.results || out.data || out;
  if (Array.isArray(arr)) {
    for (const [i, r] of arr.entries()) {
      const index = typeof r === 'number' ? r : (r.index ?? r.id ?? i);
      const score = typeof r === 'number' ? null : (r.logit ?? r.score ?? null);
      rows.push({ index, score });
    }
  }
  if (!rows.length) {
    console.log('  unrecognised response shape, raw (truncated):');
    console.log('  ' + JSON.stringify(out).slice(0, 500));
    for (let i = 0; i < n; i += 1) rows.push({ index: i, score: null });
  }
  rows.sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity));
  return rows;
}

main().catch((err) => {
  console.error('test failed:', err.message);
  process.exit(1);
});