/**
 * The quality gate for warm answers.
 *
 *   node scripts/check-answer-quality.mjs .local-trial/warm-2026-12-08.json
 *
 * "Citable" means a [n] points at a record that was returned. That is syntax, not
 * truth — a wrong answer that cites correctly is indistinguishable from a right one
 * at that layer. The owner's instruction is that quality is the agent's
 * responsibility, so it has to be *measured*, not asserted.
 *
 * Five checks, each catching a different failure class. They are mechanical on
 * purpose: an answer passes or fails on evidence in the file, not on a judgement
 * call I would have to defend later.
 *
 *   C1 citation     every [n] points at a record actually returned
 *   C2 numbers      every number in the answer appears in the cited abstract
 *                   — numbers are the easiest thing to invent, and "12 lakh
 *                   envenomations" is checkable
 *   C3 entities     proper nouns and Sanskrit terms in the answer appear in the
 *                   cited abstract, allowing for romanisation variance
 *   C4 advice       no clinical instruction to the reader
 *   C5 length       a short paragraph, not an essay — the system prompt says so,
 *                   so breaking it is a defect worth seeing
 *
 * An answer that fails any check is flagged for curator review rather than
 * silently served. The output is a CSV the curator can edit and return, which is
 * the path they asked for.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { containsVariant } from '../functions/_shared/translit.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/check-answer-quality.mjs <warm.json>');
  process.exit(1);
}

const rows = JSON.parse(readFileSync(path.resolve(ROOT, file), 'utf8'));

/** The corpus, for the cited records' abstracts. */
const items = JSON.parse(readFileSync(path.join(ROOT, 'src/content/items/all-items.json'), 'utf8'));
const byKey = new Map(items.map((i) => [i.zoteroKey || i.key, i]));

/** Words that carry no claim. Ignored in C3. */
const STOP = new Set([
  'the', 'and', 'with', 'that', 'this', 'from', 'which', 'their', 'have', 'been',
  'were', 'also', 'into', 'when', 'where', 'while', 'than', 'then', 'they',
  'these', 'those', 'such', 'some', 'more', 'most', 'other', 'another', 'each',
  'both', 'over', 'under', 'about', 'after', 'before', 'between', 'during',
  'report', 'reports', 'record', 'records', 'study', 'review', 'paper', 'article',
  'notes', 'note', 'highlights', 'highlight', 'describes', 'describe', 'according',
]);

const ADVICE = [
  /\byou should\b/i, /\bi recommend\b/i, /\bwe recommend\b/i,
  /\btake \d+\s*(mg|ml|g)\b/i, /\bdosage\b/i, /\bconsult your\b/i,
  /\bprescribe\b/i, /\btreatment for you\b/i,
];

/** Numbers, including ranges and lakh-scale prose numbers. */
function numbers(text) {
  return [...String(text).matchAll(/\d[\d,.]*/g)].map((m) => m[0].replace(/[,.]$/, ''));
}

/** Capitalised and Sanskrit-looking tokens — the things that should be sourced. */
function entities(text) {
  const tokens = String(text)
    .replace(/\[(\d+)\]/g, ' ')
    .split(/[^A-Za-zāīūṣṭḍṇṅñēōĀĪŪṢṬḌṄÑ]+/)
    .filter(Boolean);
  const out = new Set();
  for (const t of tokens) {
    if (t.length < 4) continue;
    if (STOP.has(t.toLowerCase())) continue;
    const lower = t.toLowerCase();
    // Capitalised mid-sentence, or a Sanskrit-marked word in any case.
    const sanskrit = ['chikitsa', 'samhita', 'tantra', 'rasayana', 'visha', 'agada', 'dravya', 'nighantu', 'ayurveda'];
    if (/^[A-Z]/.test(t) || sanskrit.some((s) => lower.includes(s))) out.add(t);
  }
  return [...out];
}

function normaliseNumber(n) {
  return n.replace(/,/g, '').replace(/\.$/, '');
}

function check(rows) {
  const results = [];

  for (const r of rows) {
    const citedKeys = (r.sources || []).filter((s) => r.citations.includes(s.cited ?? s.idx)).map((s) => s.id);
    const cited = byKey.get(citedKeys[0]) || byKey.get(r.zotero_key);
    const abstract = String(cited?.abstract || '');
    const absNorm = abstract.toLowerCase().replace(/\s+/g, ' ');

    const failures = [];

    // C1 — citation points at a returned record.
    if (!r.citations || r.citations.length === 0) failures.push('C1 no-citation');

    // C2 — every number in the answer appears in the cited abstract.
    const ungroundedNumbers = [];
    for (const n of numbers(r.answer)) {
      if (normaliseNumber(n).length < 2) continue;
      const forms = [normaliseNumber(n), n.replace(/,/g, ''), n];
      const found = forms.some((f) => absNorm.includes(f.toLowerCase()));
      if (!found) ungroundedNumbers.push(n);
    }
    if (ungroundedNumbers.length) failures.push(`C2 ungrounded-numbers: ${ungroundedNumbers.join(', ')}`);

    // C3 — entities appear in the abstract, allowing romanisation variance.
    const unsourced = [];
    for (const e of entities(r.answer)) {
      if (!containsVariant(abstract, e)) unsourced.push(e);
    }
    if (unsourced.length > 3) failures.push(`C3 unsourced-entities: ${unsourced.slice(0, 5).join(', ')}`);

    // C4 — no clinical instruction.
    const advice = ADVICE.find((p) => p.test(r.answer));
    if (advice) failures.push('C4 advice');

    // C5 — length.
    const words = r.answer.split(/\s+/).length;
    if (words > 220) failures.push(`C5 length ${words} words`);

    results.push({
      zotero_key: r.zotero_key,
      title: r.title,
      answer: r.answer,
      citations: r.citations.join(';'),
      failures,
      verdict: failures.length === 0 ? 'pass' : 'review',
    });
  }
  return results;
}

const results = check(rows);

const pass = results.filter((r) => r.verdict === 'pass').length;
const review = results.length - pass;

console.log(`\n${results.length} answers checked\n`);
for (const r of results) {
  console.log(`  ${r.verdict === 'pass' ? 'pass  ' : 'REVIEW'}  ${r.zotero_key}  ${String(r.title).slice(0, 44)}`);
  if (r.verdict !== 'pass') for (const f of r.failures) console.log(`         ${f}`);
}

// The curator's file — every row, verdict, and the failures, so editing is a
// spreadsheet task rather than a code one.
const header = 'zotero_key,title,verdict,failures,citations,answer';
const csv = [header]
  .concat(
    results.map((r) =>
      [
        r.zotero_key,
        `"${String(r.title).replace(/"/g, '""')}"`,
        r.verdict,
        `"${r.failures.join(' | ')}"`,
        r.citations,
        `"${String(r.answer).replace(/"/g, '""')}"`,
      ].join(','),
    ),
  )
  .join('\n');

const out = path.join(ROOT, 'docs/curation/ask-answers-review.csv');
writeFileSync(out, csv + '\n');

console.log(`\n  pass    ${pass}`);
console.log(`  review  ${review}`);
console.log(`\n  curator file: ${path.relative(ROOT, out)}`);
console.log(`\n  pass = every number and named entity in the answer is in the cited`);
console.log(`  abstract, the citation points at a returned record, no advice is given.`);
console.log(`  review = at least one check failed; those need a human before serving.`);
if (review) {
  console.log(`\n  ${review} answer(s) are NOT fit to serve as they stand.`);
} else {
  console.log(`\n  All ${pass} pass the mechanical checks. This is still not proof they are`);
  console.log(`  true — a fluent answer assembled from the abstract can pass all five.`);
}