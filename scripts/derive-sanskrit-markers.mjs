/**
 * Derive the Sanskrit vocabulary from the corpus, rather than memorising it.
 *
 *   node scripts/derive-sanskrit-markers.mjs --dry      # stage 1 only, no model
 *   node scripts/derive-sanskrit-markers.mjs            # stage 1 + 2, writes the JSON
 *   node scripts/derive-sanskrit-markers.mjs --limit 200 # only the top 200, to sample
 *
 * THE MEASUREMENT THAT KILLED THE FIRST VERSION
 *
 * The first version of this script discriminated Sanskrit from English by the
 * title-to-abstract frequency ratio, on the theory that "terms live in titles,
 * prose lives in abstracts". It produced 184 candidates led by "exploring",
 * "episode", "santhigram" and "scoping" — and it did not contain a single one of
 * the nine terms it was asked for. The reason is in the numbers it printed:
 *
 *   exploring    210 titles / 147 abstracts   ratio 1.43
 *   episode       79 titles /  21 abstracts   ratio 3.76
 *   chikitsa      91 titles / 363 abstracts   ratio 0.25   <- Sanskrit
 *   visha         43 titles / 106 abstracts   ratio 0.41   <- Sanskrit
 *   sushruta      46 titles / 296 abstracts   ratio 0.16   <- Sanskrit
 *   matanga        1 title   /   1 abstract   ratio 1.00   <- Sanskrit, dropped by tf<3
 *
 * The ratio is ANTI-correlated with Sanskrit-ness. A word common in abstracts is
 * usually English prose, and a Sanskrit term that is the actual subject of a
 * paper appears in that paper's abstract a great deal — that is what makes it the
 * subject. "A critical review on vrischika visha W.S.R. to keraliya visha
 * chikitsa" mentions chikitsa in its own abstract because the paper is about it.
 *
 * So the title/abstract ratio says nothing about language. It had to go, and with
 * it the stopword list that was papering over it: a stopword list is not a
 * dictionary, and the words it let through — exploring, scoping, unveiling,
 * ameliorates, nanotechnological — were exactly the failures.
 *
 * WHAT REPLACES IT — two stages with two different jobs
 *
 * STAGE 1 (mechanical, no model): shrink 14,017 distinct title tokens to a pool
 * a language model can read, using three rules that need no dictionary:
 *
 *   1. subtract what the curator has ALREADY mapped. The glossary is the
 *      authority on vocabulary; deriving a word it already carries is noise.
 *      Matched by folded form or consonant skeleton, so "Matanaga" is covered
 *      by GOAL-073 "Matanga Lila" rather than derived again.
 *   2. subtract English DERIVATIONAL MORPHOLOGY. A word ending in a productive
 *      English suffix whose stem is also in the corpus is an inflected English
 *      word. "exploring" → "explore" is in the corpus → English. This needs no
 *      dictionary because the corpus supplies the stems.
 *   3. subtract CORPUS PROSE. A word used across many abstracts is English prose:
 *      the abstracts are English, so a word that appears in 15+ of them is being
 *      used as English. Absolute frequency, not a ratio — the ratio is what
 *      failed. "chikitsa" appears in 363 abstracts and is still Sanskrit, but the
 *      curator has already mapped it, so rule 1 removes it first.
 *
 *   What survives is a pool of ~2,000 words that are neither mapped English nor
 *   mapped Sanskrit — and it is still mixed, containing "quote", "boon" and
 *   "professor" next to "shwitra" and "sandhigatavata".
 *
 * STAGE 2 (the language model): classify each survivor. This is the only step
 * that can do it, and it is the honest division of labour. A mechanical filter
 * can remove English that HAS a shape; it cannot know that "boon" is English and
 * "bindu" is not. Only something that reads both languages can, and the corpus
 * is English with Sanskrit embedded — precisely the bilingual case.
 *
 * WHY tf >= 2 AND NOT tf >= 1
 *
 * A word in exactly one title is a proper noun far more often than it is a
 * concept — a person, a place, a journal. It cannot be measured, and a marker
 * list is for vocabulary that recurs. This is a product decision with a real
 * cost, stated rather than hidden: a term appearing once will not be in the
 * list. The curator's flagged "matanga" is unaffected — the glossary already
 * maps it, so rule 1 removes it before the threshold applies.
 *
 * WHAT THIS IS NOT
 *
 * It does not override the curator. The glossary is the authority; this is a
 * *supplement* for the gap the curator has not yet filled, and every entry it
 * produces carries the English gloss as a DRAFT for the curator to correct —
 * never an authority that replaces the curator's own column.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fold, skeleton } from '../functions/_shared/translit.mjs';
import { nvidiaKey } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);

const DRY = args.includes('--dry');
const LIMIT = args.includes('--limit') ? Number(args[args.indexOf('--limit') + 1]) : null;
const BATCH = args.includes('--batch') ? Number(args[args.indexOf('--batch') + 1]) : 40;

/** The model that reads both languages. Proven in this pipeline by regenerate-grounded.mjs. */
const CLASSIFY_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';

/** A word used across the corpus in prose is English. Absolute, not a ratio. */
const MIN_ABSTRACT_FREQ = 15;

/** A marker list is for vocabulary that recurs. */
const MIN_TITLE_FREQ = 2;

/**
 * Productive English derivational suffixes.
 *
 * Not a dictionary — a shape test. A word ending in one of these whose stem is
 * also in the corpus is an inflected English word, and the corpus supplies the
 * stems, so no lexicon is needed.
 */
const ENGLISH_SUFFIXES = [
  'ing', 'ed', 'ly', 'tion', 'sion', 'ment', 'ness', 'ity', 'ally', 'ous',
  'ive', 'er', 'est', 'al', 'ic', 'es', 's',
];

/** English word shapes, for the stage-1 pre-filter. Volume reduction only. */
function englishShape(word, vocab) {
  for (const s of ENGLISH_SUFFIXES) {
    if (!word.endsWith(s) || word.length <= s.length + 2) continue;
    const stem = word.slice(0, -s.length);
    if ([stem, stem + 'e', stem.slice(0, -1)].some((c) => vocab.has(c))) return s;
  }
  return null;
}

const mirror = path.join(ROOT, 'src/content/items/all-items.json');
if (!existsSync(mirror)) {
  console.error('No Zotero mirror. This script reads the corpus from it.');
  process.exit(1);
}
const items = JSON.parse(readFileSync(mirror, 'utf8'));

const glossary = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/glossary.json'), 'utf8')).entries || [];

/**
 * Everything the curator has already mapped, as folded words and as skeletons.
 *
 * The skeleton entry matters: GOAL-073 "Matanga Lila" covers the corpus spelling
 * "Matanaga" because both skeleton to "mtng". Without it the derivation would
 * propose a word the curator has already answered for.
 */
const mapped = new Set();
for (const e of glossary) {
  const forms = [e.term, ...(e.aliases || []), ...String(e.english_gloss || '').split(';').map((s) => s.trim())];
  for (const f of forms) {
    const fl = fold(f);
    if (!fl) continue;
    for (const w of fl.split(' ')) {
      mapped.add(w);
      const sk = skeleton(w);
      if (sk.length >= 3) mapped.add(`SK:${sk}`);
    }
  }
}

// ── stage 1 ──────────────────────────────────────────────────────────────────
const titleFreq = new Map();
const abstractFreq = new Map();
const titleRecords = new Map();
const vocab = new Set();

for (const item of items) {
  const tt = new Set(fold(String(item.title || '')).split(/\s+/).filter(Boolean));
  const aa = new Set(fold(String(item.abstract || '')).split(/\s+/).filter(Boolean));
  for (const t of tt) {
    titleFreq.set(t, (titleFreq.get(t) || 0) + 1);
    if (!titleRecords.has(t)) titleRecords.set(t, []);
    titleRecords.get(t).push(item.zoteroKey || item.key);
    vocab.add(t);
  }
  for (const a of aa) vocab.add(a);
  for (const a of aa) abstractFreq.set(a, (abstractFreq.get(a) || 0) + 1);
}

const candidates = [];
const stats = { tokens: titleFreq.size, mapped: 0, shape: 0, prose: 0, short: 0, rare: 0 };

for (const [word, tf] of titleFreq) {
  if (word.length < 3 || !/^[a-z]+$/.test(word)) {
    stats.short += 1;
    continue;
  }
  // Rule 1 — the curator has already mapped this.
  if (mapped.has(word)) {
    stats.mapped += 1;
    continue;
  }
  const sk = skeleton(word);
  if (sk.length >= 3 && mapped.has(`SK:${sk}`)) {
    stats.mapped += 1;
    continue;
  }
  // Rule 2 — English derivational shape.
  if (englishShape(word, vocab)) {
    stats.shape += 1;
    continue;
  }
  // Rule 3 — corpus prose.
  if ((abstractFreq.get(word) || 0) >= MIN_ABSTRACT_FREQ) {
    stats.prose += 1;
    continue;
  }
  if (tf < MIN_TITLE_FREQ) {
    stats.rare += 1;
    continue;
  }
  candidates.push({ word, tf, af: abstractFreq.get(word) || 0 });
}

candidates.sort((a, b) => b.tf - a.tf || a.word.localeCompare(b.word));

console.log(`\n${items.length} records scanned · ${stats.tokens} distinct title tokens\n`);
console.log('stage 1 — mechanical pre-filter (no model, no dictionary):');
console.log(`  ${String(stats.mapped).padStart(6)}  removed — the curator already maps it`);
console.log(`  ${String(stats.shape).padStart(6)}  removed — English derivational shape`);
console.log(`  ${String(stats.prose).padStart(6)}  removed — corpus prose (abstracts ≥ ${MIN_ABSTRACT_FREQ})`);
console.log(`  ${String(stats.short).padStart(6)}  removed — too short or not alphabetic`);
console.log(`  ${String(stats.rare).padStart(6)}  removed — appears in one title only (tf < ${MIN_TITLE_FREQ})`);
console.log(`  ${String(candidates.length).padStart(6)}  LEFT for the language model to judge\n`);

for (const c of candidates.slice(0, 60)) {
  console.log(`  ${String(c.tf).padStart(4)}  ${String(c.af).padStart(4)}  ${c.word}`);
}
if (candidates.length > 60) console.log(`  … and ${candidates.length - 60} more`);

const pool = LIMIT ? candidates.slice(0, LIMIT) : candidates;

if (DRY) {
  const out = path.join(ROOT, '.local-trial', `sanskrit-candidates-stage1-${Date.now()}.json`);
  writeFileSync(out, JSON.stringify({ stage1: candidates, stats, scanned: items.length }, null, 1));
  console.log(`\nstage 1 written to ${path.relative(ROOT, out)} (no model call, --dry)`);
  process.exit(0);
}

// ── stage 2 ──────────────────────────────────────────────────────────────────
/**
 * Classify a batch of words. JSON out, so the result is checkable rather than
 * prose: every word gets a class, and the Sanskrit ones get a gloss the curator
 * can correct.
 */
const SYSTEM = `You are classifying vocabulary from an Ayurveda research library.
The library's records are ENGLISH prose with SANSKRIT terms embedded in them.
For each word, decide what it is. Answer with JSON only — no prose, no markdown.

For each word return one of these classes:
  "sanskrit"   — a Sanskrit or Sanskrit-derived term (ayurvedic concept, disease,
                 drug, procedure, text, compound). Includes romanised forms
                 with spelling variance.
  "english"    — an ordinary English word, including medical and scientific English.
  "proper"     — a person's name, a place, an institution, a journal or publisher.
  "junk"       — an OCR/typo artefact, a truncated word, a code, or noise.

For every "sanskrit" word also give:
  "gloss"  — a short English reading of it, 2-6 words, as the curator's
             english_gloss column would state it. Lowercase, no trailing period.
  "root"   — the Sanskrit term in plain roman letters, if the word is a
             transliteration variant of a more standard spelling (else omit).

Judge the word as it appears. A Sanskrit term used inside an English title is
still a Sanskrit term. When a word could be either, prefer "sanskrit" only if it
is a term of the field.`;

/**
 * Parse the model's JSON array, tolerating a truncated tail.
 *
 * A 40-word batch of JSON objects ran into `max_completion_tokens` on batch 2
 * and returned `[{"word":"biography",...},{"word":"garden"` — cut mid-object.
 * `JSON.parse` threw, the run aborted, and 1,800 candidates went unclassified
 * over a well-formed partial answer. Recovery: keep every COMPLETE object and
 * drop the truncated last one. One lost verdict out of 40 is not worth
 * restarting the derivation.
 */
function parseVerdicts(raw) {
  const clean = raw.replace(/^```json\s*|\s*```$/g, '').trim();
  try {
    return JSON.parse(clean);
  } catch {
    const lastBrace = clean.lastIndexOf('}');
    if (lastBrace < 0) throw new Error(`no complete object in model output: ${clean.slice(0, 120)}`);
    try {
      return JSON.parse(`${clean.slice(0, lastBrace + 1)}]`);
    } catch {
      throw new Error(`unparseable model output: ${clean.slice(0, 120)}`);
    }
  }
}

async function classifyBatch(words) {
  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${nvidiaKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: CLASSIFY_MODEL,
      messages: [
        { role: 'system', content: SYSTEM },
        {
          role: 'user',
          content: `Classify these ${words.length} words. Reply with a JSON array only:\n[{"word":"...","class":"sanskrit|english|proper|junk","gloss":"...","root":"..."}]\n\n${words.join('\n')}`,
        },
      ],
      temperature: 0,
      top_p: 1,
      // Headroom above a 40-word batch so a long gloss list truncates instead of
      // the array structure. Measured: 4096 cut mid-object on batch 2.
      max_completion_tokens: 8192,
      frequency_penalty: 0,
      presence_penalty: 0,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const out = await res.json();
  return parseVerdicts(out.choices?.[0]?.message?.content || '');
}

const results = [];
const seen = new Set();
console.log(`\nstage 2 — the language model, ${CLASSIFY_MODEL}`);
console.log(`  ${Math.ceil(pool.length / BATCH)} batches of ${BATCH}\n`);

/**
 * Progress is written after every batch, not at the end.
 *
 * The first run lost 1,800 unclassified words when batch 2's JSON truncated and
 * the loop aborted: everything lived in memory until the final write. Writing
 * incrementally costs nothing at 48 batches and means a failure is a gap of one
 * batch rather than the whole run.
 */
const checkpoint = path.join(ROOT, '.local-trial', `sanskrit-markers-progress-${Date.now()}.json`);

const failedBatches = [];
for (let i = 0; i < pool.length; i += BATCH) {
  const slice = pool.slice(i, i + BATCH);
  const words = slice.map((c) => c.word);
  let verdicts;
  try {
    verdicts = await classifyBatch(words);
  } catch (err) {
    // One batch failing is a gap, not a stop. Record it and carry on: a partial
    // derivation is still a derivation, and the gap is visible in the output.
    console.error(`\n  batch ${i / BATCH + 1} failed: ${err.message}`);
    failedBatches.push({ batch: i / BATCH + 1, words, error: err.message });
    continue;
  }
  const byWord = new Map(verdicts.map((v) => [fold(v.word), v]));
  for (const c of slice) {
    const v = byWord.get(c.word);
    if (!v || seen.has(c.word)) continue;
    seen.add(c.word);
    results.push({
      word: c.word,
      class: v.class,
      gloss: v.gloss || null,
      root: v.root || null,
      titleFreq: c.tf,
      abstractFreq: c.af,
      examples: (titleRecords.get(c.word) || []).slice(0, 3),
    });
  }
  writeFileSync(checkpoint, JSON.stringify({ judged: results, failedBatches, scanned: items.length }, null, 1));
  const n = results.length;
  const sk = results.filter((r) => r.class === 'sanskrit').length;
  process.stdout.write(`  batch ${String(i / BATCH + 1).padStart(3)}  ${n} judged  ${sk} sanskrit\r`);
}

console.log(`\n\nstage 2 complete — ${results.length} judged`);
if (failedBatches.length) {
  console.log(`  ${failedBatches.length} batch(es) failed and left a gap:`);
  for (const b of failedBatches) console.log(`    batch ${b.batch}: ${b.error.slice(0, 80)}`);
  console.log('  re-run the same word list against those batches to fill the gap');
}
const tally = {};
for (const r of results) tally[r.class] = (tally[r.class] || 0) + 1;
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(6)}  ${k}`);
}

const sanskrit = results.filter((r) => r.class === 'sanskrit');
console.log(`\n${sanskrit.length} Sanskrit terms the curator's glossary does not yet carry.\n`);
for (const r of sanskrit.slice(0, 40)) {
  console.log(`  ${String(r.titleFreq).padStart(4)}  ${r.word}${r.root && r.root !== r.word ? `  (root ${r.root})` : ''}  — ${r.gloss || '(no gloss)'}`);
}
if (sanskrit.length > 40) console.log(`  … and ${sanskrit.length - 40} more`);

const out = path.join(ROOT, '.local-trial', `sanskrit-markers-${Date.now()}.json`);
writeFileSync(out, JSON.stringify({ judged: results, tally, failedBatches, scanned: items.length }, null, 1));
console.log(`\nall ${results.length} verdicts written to ${path.relative(ROOT, out)}`);
console.log(`progress checkpoints are in ${path.basename(checkpoint)}`);
console.log('\nThese are DRAFTS. The curator\'s glossary is the authority; this is the');
console.log('list of terms it does not yet cover, to hand to the curator — not a');
console.log('replacement for it.');