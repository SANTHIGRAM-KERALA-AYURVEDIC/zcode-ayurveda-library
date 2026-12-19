/**
 * Does a multilingual NVIDIA embedder fix the Sanskrit cases that bge-small cannot?
 *
 *   node scripts/eval-nvidia.mjs                     # 2048-dim, full
 *   node scripts/eval-nvidia.mjs --dim 384           # Matryoshka-truncated
 *   node scripts/eval-nvidia.mjs --rebuild           # re-embed the corpus
 *
 * The hypothesis this tests, in one line: the four flagged cases fail because
 * bge-small-en is an ENGLISH embedder and the titles are Sanskrit. The measured
 * evidence for that is in scripts/check-elephant.mjs — "Gajashastra" lands the
 * elephant treatise at rank 6,056 while "Elephant Ayurveda" lands it at rank 2.
 * If that is the cause, a model trained on 100+ languages should close it.
 *
 * The corpus is embedded once and cached in .local-trial/, so a second run at a
 * different truncation costs nothing. Nothing here touches Zilliz or production.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithNvidia, nvidiaKey, cosine, truncate, NVIDIA_MODELS } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'nvidia/nemotron-3.5-embed-1b';
const CACHE = path.join(ROOT, '.local-trial');

const args = process.argv.slice(2);
const dim = args.includes('--dim') ? Number(args[args.indexOf('--dim') + 1]) : null;
const rebuild = args.includes('--rebuild');

const CASES = [
  {
    id: '#1',
    q: 'Tell me about "The Fountain of Youth"',
    curator: 'Many articles exist — the recommendation was poor',
    expectKeys: ['YKSDC64J'],
    neighbourTest: (t) => /youth|longev|rasayana|rejuvenat|elixir|amrit/i.test(t),
    minNeighbours: 1,
  },
  {
    id: '#2',
    q: 'Tell me about "Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus"',
    curator: 'Connections were not correct; elephant care findable by title',
    expectKeys: ['F6EZZAGI'],
    neighbourKeys: ['YLBTUQAK', 'T8LRQVP3', 'Y2QX56TV'],
    neighbourTest: (t) => /elephant|gaja|hasti|matang|hasty|pashu/i.test(t),
    minNeighbours: 1,
    // The case that decides everything: the same work, two spellings.
    siblingTest: ['F6EZZAGI', 'Y2QX56TV'],
  },
  {
    id: '#3',
    q: 'Tell me about "Susruta and Wise on Ancient Indian Medicine"',
    curator: 'On-topic articles should have come',
    expectKeys: ['FC2Q9DJ5'],
    neighbourTest: (t) => /su[śsr]?[cs]?[ru]ta|ancient indian|physicians of ancient/i.test(t),
    minNeighbours: 3,
  },
  {
    id: '#4',
    q: 'A critical review on vrischika visha W.S.R. to keraliya visha chikitsa',
    curator: 'About scorpion-venom toxicology; references were all about chikitsa generally',
    expectKeys: [],
    neighbourKeys: ['8BXKZJUR', 'XFKPWBDX', 'HXW8MK29'],
    neighbourTest: (t) => /visha|viṣa|agada|toxicol|scorpion|vrischika|poison/i.test(t),
    minNeighbours: 3,
  },
];

function corpusPath() {
  const dir = path.join(ROOT, 'backups');
  if (!existsSync(dir)) return null;
  const newest = readdirSync(dir).sort().reverse()[0];
  const p = path.join(dir, newest, 'd1', 'zotero_items.json');
  return existsSync(p) ? p : null;
}

function cacheFile(d) {
  return path.join(CACHE, `nvidia-${MODEL.split('/').pop()}${d ? `-${d}` : ''}.json`);
}

function loadCorpus() {
  const p = corpusPath();
  if (!p) throw new Error('No backup corpus. Run: npm run backup');
  return JSON.parse(readFileSync(p, 'utf8')).map((r) => ({
    key: r.zotero_key,
    title: r.title || 'Untitled record',
    abstract: r.abstract || '',
    authors: r.authors || '',
    year: r.year || '',
    journal: r.publication || '',
  }));
}

async function buildIndex(corpus, d) {
  mkdirSync(CACHE, { recursive: true });
  const texts = corpus.map((c) => [c.title, c.abstract].filter(Boolean).join('\n').slice(0, 4000));
  const key = nvidiaKey();

  const BATCH = 32; // 11,429 / 32 = 357 calls, inside the 40/min free tier
  const vectors = [];
  const started = Date.now();

  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const out = await embedWithNvidia(batch, MODEL, { inputType: 'passage', key });
    vectors.push(...out);
    if (i % 320 === 0) {
      const done = Math.min(i + BATCH, texts.length);
      const s = ((Date.now() - started) / 1000).toFixed(0);
      process.stdout.write(`  ${done}/${texts.length}  ${s}s  \r`);
    }
    // Stay under 40 requests/minute.
    if (i + BATCH < texts.length) await new Promise((r) => setTimeout(r, 1600));
  }
  process.stdout.write('\n');

  const truncated = d ? vectors.map((v) => truncate(v, d)) : vectors;
  writeFileSync(
    cacheFile(d),
    JSON.stringify({ model: MODEL, dim: d || truncated[0].length, docs: corpus, vectors: truncated }),
  );
  return truncated;
}

async function main() {
  const corpus = loadCorpus();
  console.log(`\nmodel ${MODEL}${dim ? ` truncated to ${dim}-dim` : ' full'}`);
  console.log(`corpus ${corpus.length} records`);

  let vectors;
  if (rebuild || !existsSync(cacheFile(dim))) {
    console.log('embedding the corpus (once)…');
    vectors = await buildIndex(corpus, dim);
  } else {
    console.log('using the cached index');
    vectors = null;
  }

  const cached = JSON.parse(readFileSync(cacheFile(dim), 'utf8'));
  if (!vectors) vectors = cached.vectors;
  const docs = cached.docs;

  const byKey = new Map(docs.map((d, i) => [d.key, i]));
  const key = nvidiaKey();
  let pass = 0;
  let fail = 0;

  for (const c of CASES) {
    const [qv] = await embedWithNvidia([c.q], MODEL, { inputType: 'query', key });
    const q = dim ? truncate(qv, dim) : qv;

    const scored = docs.map((d, i) => ({ key: d.key, title: d.title, score: cosine(q, vectors[i]) }));
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, 6);

    console.log(`\n${'─'.repeat(74)}`);
    console.log(`${c.id}  ${c.q}`);
    console.log(`    curator: ${c.curator}`);
    for (const [i, r] of top.entries()) {
      console.log(`    ${i + 1}. ${r.score.toFixed(4)}  ${r.key}  ${String(r.title).slice(0, 62)}`);
    }

    const keys = top.map((r) => r.key);
    let ok = c.expectKeys.length ? c.expectKeys.some((k) => keys.includes(k)) : true;

    if (c.siblingTest) {
      // THE test: does one embedding model put two spellings of the same work
      // near each other? bge-small measured 0.89 vs 0.36 — ranks 1 and 679.
      const sib = c.siblingTest.map((k) => scored.findIndex((r) => r.key === k) + 1);
      console.log(`    sibling ranks: ${c.siblingTest.join(' vs ')} → ${sib.join(' vs ')}`);
      ok = ok && sib.every((r) => r <= 12);
    }

    let neighbourHits = 0;
    if (c.neighbourTest) {
      const others = keys.filter((k) => !c.expectKeys.includes(k));
      const onTopic = others.filter((k) => c.neighbourTest(byKey.has(k) ? docs[byKey.get(k)].title : ''));
      const named = (c.neighbourKeys || []).filter((k) => others.includes(k));
      neighbourHits = new Set([...onTopic, ...named]).size;
      console.log(`    neighbours on-topic: ${neighbourHits}/${others.length} (need ${c.minNeighbours || 1})`);
      ok = ok && neighbourHits >= (c.minNeighbours || 1);
    }

    console.log(ok ? '    PASS\n' : '    FAIL\n');
    if (ok) pass += 1;
    else fail += 1;
  }

  console.log(`${'─'.repeat(74)}`);
  console.log(`${pass} passed, ${fail} failed — ${MODEL}${dim ? ` @ ${dim}-dim` : ''}`);
  console.log(`\ncompare against bge-small on the same four cases:`);
  console.log(`  node "D:/Kimi/Zcode-SSG-library/prototype/zcode-library/scripts/eval-retrieval.mjs"`);
}

main().catch((err) => {
  console.error('nvidia trial failed:', err.message);
  process.exit(1);
});