/**
 * Ask a question of the local corpus, with no cloud call.
 *
 *   node scripts/local-ask.mjs "how do UK practitioners position themselves in NCD care?"
 *   node scripts/local-ask.mjs --model nomic-embed-text "…"   # a different space, to compare ranking
 *   node scripts/local-ask.mjs --build                        # embed the corpus once, cached
 *   node scripts/local-ask.mjs --compare "…"                 # all-minilm beside nomic-embed-text
 *
 * Pipeline: embed the question locally → rank the local corpus by cosine →
 * print the top records with their scores. Generation is not part of this: the
 * question "is retrieval finding the right records" is answerable without
 * spending an NVIDIA call, and separation is the point — it is what let the
 * 45–90s answer time be traced to generation rather than retrieval.
 *
 * The corpus is the local mirror (the same records the site searches), and the
 * vectors are cached next to it so a second run costs nothing.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkOllama, embedWithOllama, cosine, MODELS } from './lib/ollama-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.local-trial');
const DEFAULT_MODEL = 'all-minilm';

/** The local corpus: the newest backup's zotero_items dump, as the seeder sees it. */
function corpusPath() {
  const backupsDir = path.join(ROOT, 'backups');
  if (!existsSync(backupsDir)) return null;
  const newest = readdirSync(backupsDir).sort().reverse()[0];
  if (!newest) return null;
  const p = path.join(backupsDir, newest, 'd1', 'zotero_items.json');
  return existsSync(p) ? p : null;
}

function loadCorpus() {
  const p = corpusPath();
  if (!p) {
    console.error('No local corpus. Run a backup first: npm run backup — it dumps zotero_items.json.');
    process.exit(1);
  }
  const rows = JSON.parse(readFileSync(p, 'utf8'));
  return rows.map((r) => ({
    key: r.zotero_key || r.zkey || r.key,
    title: r.title || 'Untitled record',
    abstract: r.abstract || '',
    authors: r.authors || '',
    year: r.year || '',
    journal: r.publication || r.journal || '',
  }));
}

/** The text a record is ranked on: title carries most of the signal for a
 * "tell me about <paper>" question, the abstract the rest. */
function docText(d) {
  return [d.title, d.abstract].filter(Boolean).join('\n').slice(0, 4000);
}

function cacheFile(model) {
  const safe = model.replace(/[^a-z0-9-]/gi, '-');
  return path.join(CACHE, `corpus-${safe}.json`);
}

async function buildIndex(model) {
  const docs = loadCorpus();
  console.log(`embedding ${docs.length} records with ${model} (locally, one time)…`);
  const start = Date.now();

  const texts = docs.map(docText);
  const vectors = [];
  const BATCH = 8;

  // Embedded in batches so a 274 MB model with a large corpus does not hit a
  // request-size limit, and so progress is visible on a slow machine.
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const out = await embedWithOllama(batch, model, { inputType: 'search_document' });
    vectors.push(...out);
    if (i % 800 === 0) {
      const done = Math.min(i + BATCH, texts.length);
      const s = ((Date.now() - start) / 1000).toFixed(0);
      process.stdout.write(`  ${done}/${texts.length}  ${s}s\r`);
    }
  }
  process.stdout.write('\n');

  mkdirSync(CACHE, { recursive: true });
  writeFileSync(
    cacheFile(model),
    JSON.stringify({ model, dim: vectors[0].length, count: vectors.length, docs, vectors }),
  );
  console.log(`index at ${path.relative(ROOT, cacheFile(model))} (${vectors[0].length}-dim, ${((Date.now() - start) / 1000).toFixed(0)}s)`);
  return docs;
}

function loadIndex(model) {
  const f = cacheFile(model);
  if (!existsSync(f)) return null;
  return JSON.parse(readFileSync(f, 'utf8'));
}

async function rank(question, model, topK, index) {
  const [qv] = await embedWithOllama([question], model, { inputType: 'search_query' });
  const scored = index.docs.map((d, i) => ({
    doc: d,
    score: cosine(qv, index.vectors[i]),
  }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

function show(question, results, label) {
  console.log(`\n── ${label} ──`);
  console.log(`question: ${question}\n`);
  if (!results.length) {
    console.log('  (no records)');
    return;
  }
  for (const [i, r] of results.entries()) {
    console.log(`  ${i + 1}. ${r.score.toFixed(4)}  ${r.doc.title}`);
    if (r.doc.year || r.doc.journal) console.log(`     ${[r.doc.authors, r.doc.year, r.doc.journal].filter(Boolean).join(' · ')}`);
    console.log(`     key ${r.doc.key}`);
  }
  const scores = results.map((r) => r.score);
  const top = scores[0];
  const near = scores.filter((s) => s >= top - 0.05).length;
  console.log(`\n  top ${top.toFixed(4)}, ${near} record(s) within 0.05 of it`);
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => {
    const i = args.indexOf(name);
    return i === -1 ? null : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true);
  };
  const question = args.filter((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--model' && args[args.indexOf(a) - 1] !== '--top').join(' ') || null;
  const model = flag('--model') || DEFAULT_MODEL;
  const topK = Number(flag('--top') || 6);

  if (args.includes('--build')) {
    await buildIndex(model);
    return;
  }

  if (!question) {
    console.error('Give a question, or --build to create the local index first.');
    process.exit(1);
  }

  const names = await checkOllama(model);
  const dim = MODELS[model]?.dim;
  if (dim && dim !== 384) {
    console.log(`note: ${model} is ${dim}-dim — a different space from the 384-dim index.`);
    console.log(`      Scores rank within this run, but they are not comparable to production scores.\n`);
  }

  let index = loadIndex(model);
  if (!index) {
    console.log(`no local index for ${model} yet — building it (this happens once)…`);
    await buildIndex(model);
    index = loadIndex(model);
  }

  if (args.includes('--compare')) {
    const other = 'nomic-embed-text';
    let otherIndex = loadIndex(other);
    if (!otherIndex) {
      console.log(`building a ${other} index to compare against…`);
      await buildIndex(other);
      otherIndex = loadIndex(other);
    }
    const a = await rank(question, model, topK, index);
    const b = await rank(question, other, topK, otherIndex);
    show(question, a, `${model} (index-shaped, 384-dim)`);
    show(question, b, `${other} (different space, ${MODELS[other].dim}-dim)`);
    const keysA = new Set(a.map((r) => r.doc.key));
    const overlap = b.filter((r) => keysA.has(r.doc.key)).length;
    console.log(`\n  ${overlap} of ${topK} records appear in both rankings.`);
    return;
  }

  const results = await rank(question, model, topK, index);
  show(question, results, `${model}`);
}

main().catch((err) => {
  console.error('local trial failed:', err.message);
  process.exit(1);
});