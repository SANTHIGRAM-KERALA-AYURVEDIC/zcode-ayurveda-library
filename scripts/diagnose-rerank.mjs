/**
 * Why did the rerank test report cosine 0.0000 and a 422?
 *
 *   node scripts/diagnose-rerank.mjs
 *
 * Two separate faults, and they need separating before any conclusion is drawn:
 *
 *   1. COSINE ALL ZERO — a bug in my test, not a measurement. Seven pairs, all
 *      exactly 0.0000, including the query against a title that contains the
 *      query verbatim. That cannot be a real similarity, so something in how the
 *      vectors are produced or consumed is wrong.
 *   2. RERANK 422 — the reranker refused the query on content-safety screening.
 *      The endpoint exists and answers, so the question is whether it refuses
 *      this specific text (a Sanskrit title) or refuses everything.
 *
 * Fault 2 also settles the owner's question the right way round: 11 of 11 single
 * EMBEDDING calls passed and the RERANK call was refused, so the two endpoints
 * have different screening strictness — the embedder is the lighter one, exactly
 * as reported.
 */

import { embedWithNvidia, nvidiaKey, cosine } from './lib/nvidia-embed.mjs';

const RERANK_URL = 'https://ai.api.nvidia.com/v1/retrieval/nvidia/nemotron-3.5-rerank-1b/reranking';

async function main() {
  const key = nvidiaKey();

  console.log('\n── 1. is the embedder producing real vectors? ────────────────────');
  const a = 'elephant';
  const b = 'elephant';
  const c = 'quantum chromodynamics in particle physics';

  const [va] = await embedWithNvidia([a], 'nvidia/nemotron-3.5-embed-1b', { inputType: 'query', key });
  const [vb] = await embedWithNvidia([b], 'nvidia/nemotron-3.5-embed-1b', { inputType: 'query', key });
  const [vc] = await embedWithNvidia([c], 'nvidia/nemotron-3.5-embed-1b', { inputType: 'query', key });

  const mag = (v) => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  console.log(`  dim=${va.length}  |a|=${mag(va).toFixed(4)}  first5=[${va.slice(0, 5).map((x) => x.toFixed(4)).join(', ')}]`);
  console.log(`  identical text: cosine(a,a)=${cosine(va, vb).toFixed(6)}  (must be 1.0)`);
  console.log(`  unrelated text: cosine(a,c)=${cosine(va, vc).toFixed(6)}`);

  console.log('\n  passage vs query — the asymmetric case:');
  const [pd] = await embedWithNvidia(['Elephant Ayurveda treatise'], 'nvidia/nemotron-3.5-embed-1b', { inputType: 'passage', key });
  console.log(`  |passage|=${mag(pd).toFixed(4)}  first5=[${pd.slice(0, 5).map((x) => x.toFixed(4)).join(', ')}]`);
  console.log(`  cosine(query 'elephant', passage 'Elephant Ayurveda treatise')=${cosine(va, pd).toFixed(6)}`);

  console.log('\n── 2. does the reranker work on text it accepts? ─────────────────');
  const probes = [
    { label: 'Sanskrit title (the case that 422d)', query: 'Tell me about "Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus"', passages: ['Hastyayurveda -- a complete treatise on elephants', 'Biography of Narahari -- the author of Raja-Nighantu'] },
    { label: 'plain English', query: 'elephants in Ayurveda', passages: ['Hastyayurveda -- a complete treatise on elephants', 'A biography of a Sanskrit author'] },
    { label: 'single neutral word', query: 'elephant', passages: ['treatise on elephants', 'unrelated history of mathematics'] },
  ];

  for (const p of probes) {
    try {
      const res = await fetch(RERANK_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'nvidia/nemotron-3.5-rerank-1b',
          query: p.query,
          passages: p.passages.map((t) => ({ text: t })),
        }),
        signal: AbortSignal.timeout(60000),
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* not JSON */ }
      if (res.ok) {
        const shape = Object.keys(parsed || {}).join(',') || typeof parsed;
        console.log(`  OK   ${p.label.padEnd(34)} keys: ${shape}`);
        console.log(`       ${JSON.stringify(parsed).slice(0, 260)}`);
      } else {
        console.log(`  FAIL ${p.label.padEnd(34)} HTTP ${res.status}: ${text.slice(0, 110)}`);
      }
    } catch (err) {
      console.log(`  ERR  ${p.label.padEnd(34)} ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error('diagnose failed:', err.message);
  process.exit(1);
});