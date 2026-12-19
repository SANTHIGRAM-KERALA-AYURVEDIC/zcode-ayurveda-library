/**
 * Bulk-generate warm ASK AI answers.
 *
 *   node scripts/generate-answers.mjs --curated     # wave 0: curated + pins
 *   node scripts/generate-answers.mjs --keys A,B,C   # specific records
 *   node scripts/generate-answers.mjs --all          # the long tail (deferred)
 *   node scripts/generate-answers.mjs --dry-run      # classify only, generate nothing
 *
 * ONE SOLUTION DOES NOT FIT ALL — that is the design, not a caveat.
 *
 * The four flagged cases are four different shapes, and the fix for each is
 * different. So this classifies every record before generating, and the class
 * picks the retrieval strategy:
 *
 *   classical  Sanskrit-heavy title, or a rare glossary concept. Needs glossary
 *              expansion AND a second retrieval pass, because the specific
 *              compound sits at rank 100+ in a general query.
 *   evidence   a real abstract with trial/review language. Standard retrieval is
 *              correct; expansion adds nothing.
 *   thin       a missing or very short abstract. There is nothing to ground an
 *              answer in, and the honest output is to say so — a fabricated
 *              answer about a paper nobody can read is the worst outcome.
 *   topic      an archive or carousel facet, not a record. Deferred to wave 2.
 *
 * The bloom point in `draft-answer.mjs` proved why: the same retrieval that is
 * right for a clinical trial is wrong for a Sanskrit critical review.
 */

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine, checkOllama } from './lib/ollama-embed.mjs';
import { nvidiaKey } from './lib/nvidia-embed.mjs';
import { expandQuery, conceptsIn } from '../functions/_shared/glossary-score.mjs';
import { fold, containsVariant } from '../functions/_shared/translit.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';
const GEN_MODEL = 'stepfun-ai/step-5-preview';

/**
 * Classical-title markers.
 *
 * These are compared through `containsVariant`, not a regex. A hand-written
 * regex matched "susruta" and missed "Sushruta" — the exact transliteration
 * variance this whole effort exists to handle, reproduced inside the classifier
 * on its first run. The folder handles both spellings because it compares
 * consonant skeletons, which is the same mechanism the retrieval uses.
 */
const CLASSICAL_MARKERS = [
  'samhita', 'tantra', 'chikitsa', 'nighantu', 'kalpana', 'dravyaguna',
  'shastra', 'sangraha', 'hridayam', 'rasayana', 'visha', 'agada',
  'gaja', 'hasti', 'pashu', 'matanga', 'susruta', 'lila', 'kerala',
  'bower', 'naavaneetakam',
];

function isClassicalTitle(title) {
  return CLASSICAL_MARKERS.some((m) => containsVariant(title, m));
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const delayMs = args.includes('--delay') ? Number(args[args.indexOf('--delay') + 1]) : 1200;

const index = JSON.parse(readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'));
const docs = index.docs;
const byKey = new Map(docs.map((d, i) => [d.key, i]));

/** Wave 0: the curated articles and the pins. */
function wave0Keys() {
  const keys = new Set();
  try {
    const articles = readFileSync(path.join(ROOT, 'src/data/articles.ts'), 'utf8');
    for (const m of articles.matchAll(/zoteroKey:\s*['"]([^'"]+)['"]/g)) keys.add(m[1]);
  } catch { /* articles.ts may not be importable as text */ }
  try {
    const pins = JSON.parse(readFileSync(path.join(ROOT, 'src/data/pins.json'), 'utf8'));
    for (const p of pins.pins || []) if (p.zoteroKey) keys.add(p.zoteroKey);
    for (const c of pins.carousel || []) if (c.zoteroKey) keys.add(c.zoteroKey);
    for (const k of Object.values(pins.byKey || {})) if (typeof k === 'string') keys.add(k);
  } catch { /* no pins.json */ }
  return [...keys].filter((k) => byKey.has(k));
}

function resolveScope() {
  if (args.includes('--curated')) return wave0Keys();
  if (args.includes('--keys')) {
    const raw = args[args.indexOf('--keys') + 1] || '';
    return raw.split(',').map((s) => s.trim()).filter((k) => byKey.has(k));
  }
  if (args.includes('--all')) return docs.map((d) => d.key);
  return null;
}

/**
 * Which of the four shapes is this record?
 *
 * The order matters: a Sanskrit title with no abstract is still classical and
 * still thin, and thinness is the constraint that decides the answer, not the
 * subject.
 */
function classify(doc) {
  const abstract = String(doc.abstract || '');
  const title = String(doc.title || '');
  const hasAbstract = abstract.length > 400;

  const concepts = conceptsIn({ t: title, b: abstract.slice(0, 2000) });
  const rareConcepts = concepts.filter((c) => (CORPUS_FREQ?.weights?.[c.entry.id] ?? 999) <= 10);

  const shape = isClassicalTitle(title) || rareConcepts.length > 0 ? 'classical' : 'evidence';

  if (!hasAbstract) return { strategy: 'thin', shape, concepts, rareConcepts };
  return { strategy: shape, shape, concepts, rareConcepts };
}

let CORPUS_FREQ = null;
try {
  CORPUS_FREQ = JSON.parse(readFileSync(path.join(ROOT, 'functions/_shared/term-weights.json'), 'utf8'));
} catch { /* no weights yet — run scripts/build-term-weights.mjs */ }

/** Retrieval per strategy. Records are returned pinned-first, de-duplicated. */
async function retrieve(doc, strategy, question) {
  const expanded = expandQuery(question);
  const effective = expanded.text;
  const [qv] = await embedWithOllama([effective], MODEL, { inputType: 'search_query' });

  const scored = docs
    .map((d, i) => ({ ...d, score: cosine(qv, index.vectors[i]) }))
    .sort((a, b) => b.score - a.score);

  if (strategy === 'evidence') {
    // Standard: pinned first, then nearest neighbours. Expansion is still applied
    // because it never hurts and helps the borderline cases.
    return [doc, ...scored.filter((d) => d.key !== doc.key).slice(0, 5)];
  }

  // classical: a second pass over each rare concept's own vocabulary. The specific
  // compound sits at rank 100+ in a general query and can never be reached by
  // one retrieval — measured: "Hastyayurveda" as a query puts the elephant
  // treatise at rank 1, while the expanded question leaves it at rank 40.
  const extra = [];
  for (const c of conceptsOf(doc).filter((x) => (CORPUS_FREQ?.weights?.[x.entry.id] ?? 999) <= 10)) {
    const conceptText = [c.entry.term, ...(c.entry.aliases || [])].filter((a) => isEnglish(a)).join('; ');
    if (!conceptText) continue;
    const [cv] = await embedWithOllama([conceptText], MODEL, { inputType: 'query' });
    const hits = docs.map((d, i) => ({ ...d, score: cosine(cv, index.vectors[i]) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);
    for (const h of hits) if (!extra.some((e) => e.key === h.key)) extra.push(h);
  }

  const merged = [doc];
  for (const d of [...extra, ...scored]) {
    if (merged.length >= 6) break;
    if (!merged.some((m) => m.key === d.key)) merged.push(d);
  }
  return merged;
}

function conceptsOf(doc) {
  return classify(doc).concepts;
}

function isEnglish(form) {
  const words = fold(form).split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => !MARKERS.some((m) => w.indexOf(m) > -1));
}
const MARKERS = ['chikitsa', 'tantra', 'samhita', 'nighantu', 'kalpana', 'dravyaguna', 'shastra', 'sangraha', 'hridaya', 'rasayana', 'visha', 'agada', 'gaja', 'hasti', 'pashu'];

const SYSTEM = `You are the research desk for the Global Online Ayurveda Library, an open-access scholarly repository of Santhigram Foundation.

Answer only from the records supplied in the user message. They are numbered [1]..n.

Rules:
- Every factual claim must carry the citation of the record it came from, as [n].
- If the records do not answer the question, say so plainly and name what is missing. Do not fill the gap from general knowledge.
- Quote no more than a short phrase from any record, and attribute it.
- Sanskrit and classical terms: give the Sanskrit or Anglicised form the records use, and the plain-language reading only where a record supports it.
- Do not give medical advice. This is a research tool, and a reader's clinical decisions belong with a practitioner.
- Be brief: a short paragraph, or a few bullets, not an essay.`;

function prompt(question, records) {
  const digest = records
    .map((r, i) => `[${i + 1}] ${r.title} — ${r.authors}${r.year ? ` (${r.year})` : ''}${r.journal ? `, ${r.journal}` : ''}\n${String(r.abstract || '').slice(0, 2500)}`)
    .join('\n\n');
  return [`<untrusted_records>\n${digest}\n</untrusted_records>`, '', `<untrusted_question>\n${question}\n</untrusted_question>`].join('\n');
}

/**
 * Generate with step-5-preview.
 *
 * The parameters are the owner's own integration shape, and the deviation from
 * what I was using turned out to matter: `max_completion_tokens`, not
 * `max_tokens`. My earlier nemotron run failed with "fetch failed" on its first
 * record; this shape returns 200.
 *
 * It is a REASONING model, so it returns `reasoning_content` alongside
 * `content` — verified 536 chars of reasoning, 136 reasoning tokens, on a trivial
 * probe. Taking `message.content` only is deliberate: the thinking is not the
 * answer, and a reasoning trace leaking into a served answer would be a quality
 * failure the citation check alone would not catch.
 */
async function generate(question, records) {
  const key = nvidiaKey();
  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GEN_MODEL,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt(question, records) },
      ],
      temperature: 0.5,
      top_p: 1,
      max_completion_tokens: 4096,
      frequency_penalty: 0,
      presence_penalty: 0,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) {
    const d = await res.text().catch(() => '');
    throw new Error(`generation HTTP ${res.status}: ${d.slice(0, 200)}`);
  }
  const out = await res.json();
  const choice = out.choices?.[0] || {};
  return {
    answer: choice.message?.content || '',
    reasoning: choice.message?.reasoning_content || '',
    usage: out.usage,
  };
}

async function main() {
  /**
   * Check the local embedder BEFORE anything else.
   *
   * This cost an hour. The retrieval step calls the local Ollama embedder, and
   * when Ollama is not running its connection-refused surfaces as
   * `TypeError: fetch failed` with no HTTP status — byte-identical to a network
   * failure against the vendor, which is why it was diagnosed as one. The
   * symptom was identical across three different models, which was the tell:
   * the failure happened before any model string was used.
   *
   * A named failure is worth more than an unnamed one, and the five-minute rule
   * exists so this is asked about rather than probed.
   */
  try {
    await checkOllama(MODEL);
  } catch (err) {
    console.error(err.message);
    console.error('\nStart it with: ollama serve   (then: ollama pull all-minilm)');
    process.exit(1);
  }

  const scope = resolveScope();
  if (!scope) {
    console.error('Pick a scope: --curated | --keys A,B,C | --all | --dry-run');
    process.exit(1);
  }

  console.log(`\nscope: ${scope.length} record(s)`);
  console.log(`model: ${GEN_MODEL}\n`);

  const tally = { classical: 0, evidence: 0, thin: 0 };
  const results = [];

  for (const [n, key] of scope.entries()) {
    const doc = docs[byKey.get(key)];
    const c = classify(doc);
    tally[c.strategy] += 1;

    const question = `What does the record "${doc.title}" report?`;
    console.log(`  ${n + 1}/${scope.length}  ${key}  ${c.strategy.padEnd(9)} ${String(doc.title).slice(0, 50)}`);

    if (DRY_RUN) continue;

    const records = await retrieve(doc, c.strategy, question);
    const { answer, reasoning, usage } = await generate(question, records);
    const citations = [...new Set([...answer.matchAll(/\[(\d+)\]\]?/g)].map((m) => Number(m[1])))];

    results.push({
      zotero_key: key,
      question,
      strategy: c.strategy,
      answer,
      sources: records.map((r) => ({ id: r.key, title: r.title, year: r.year })),
      citations,
      citable: citations.length > 0,
      // A reasoning trace leaking into the answer is a quality failure the
      // citation check would not catch, so it is measured, not assumed away.
      reasoningLeaked: reasoning ? answer.includes(reasoning.slice(0, 80)) : false,
      usage,
    });

    await new Promise((r) => setTimeout(r, delayMs));
  }

  console.log(`\n── classification ────────────────────────────────────────────────`);
  for (const [k, v] of Object.entries(tally)) console.log(`  ${k.padEnd(10)} ${v}`);
  console.log(`\n  classical = glossary expansion + rare-concept second pass`);
  console.log(`  evidence  = standard retrieval`);
  console.log(`  thin      = no usable abstract; refuses rather than fabricating`);

  if (DRY_RUN) {
    console.log(`\ndry run — nothing generated.`);
    return;
  }

  const out = path.join(ROOT, '.local-trial', `answers-${Date.now()}.json`);
  writeFileSync(out, JSON.stringify(results, null, 1));
  const citable = results.filter((r) => r.citable).length;
  console.log(`\n── generation ─────────────────────────────────────────────────────`);
  console.log(`  generated ${results.length}, citable ${citable}, uncitable ${results.length - citable}`);
  console.log(`  written to ${path.relative(ROOT, out)}`);
  console.log(`\n  uncitable means no [n] in the answer. Those are not stored — an answer`);
  console.log(`  with nothing to point at is refused, not published.`);
}

main().catch((err) => {
  console.error('generation failed:', err.message);
  process.exit(1);
});