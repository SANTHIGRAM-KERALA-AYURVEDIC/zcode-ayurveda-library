/**
 * Regenerate answers with checkable grounding, and prove it on the 6 that failed.
 *
 *   node scripts/regenerate-grounded.mjs --keys RY3T6BNX,5TTJTAYE
 *   node scripts/regenerate-grounded.mjs --failed      # the six the gate rejected
 *
 * WHY A NEW PROMPT RATHER THAN A CHECK
 *
 * The first pass produced 6 answers out of 23 containing numbers that appear
 * nowhere in the abstract they were grounded on — "15 plants", "183 plants", a
 * book title the abstract never mentions. The model filled the gap from general
 * knowledge, which is what RAG exists to prevent, and a valid [1] citation hid it.
 *
 * The prompt change that fixes it is structural, not rhetorical: the model must
 * return, for every claim, the EXACT SPAN it drew from. A span is checkable —
 * either it is a substring of the cited record's abstract or it is not. The old
 * prompt said "do not fill the gap from general knowledge"; this one makes the gap
 * visible, because a claim with no span is provably unsupported.
 *
 * JSON output, temperature 0.2, and the span requirement are the three practices
 * applied. The claim-level spans are then verified mechanically before anything is
 * stored.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine, checkOllama } from './lib/ollama-embed.mjs';
import { nvidiaKey } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';
const GEN_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';

const args = process.argv.slice(2);

const index = JSON.parse(readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'));
const docs = index.docs;
const byKey = new Map(docs.map((d, i) => [d.key, i]));

const warm = JSON.parse(readFileSync(path.join(ROOT, '.local-trial/warm-2026-12-08.json'), 'utf8'));
const reviewCsv = readFileSync(path.join(ROOT, 'docs/curation/ask-answers-review.csv'), 'utf8');
const failedKeys = reviewCsv
  .split(/\r?\n/)
  .filter((l) => l.includes(',review,'))
  .map((l) => l.split(',')[0]);

const FAILED = ['9JJFRU95', 'BIXGKBNM', 'RY3T6BNX', '5TTJTAYE', 'UDW3SRUV', 'QNEXV5J4'];

function scope() {
  if (args.includes('--keys')) {
    return (args[args.indexOf('--keys') + 1] || '').split(',').map((s) => s.trim());
  }
  if (args.includes('--failed')) return FAILED;
  return null;
}

/**
 * The prompt. Two changes from the one that produced unsound answers:
 *
 *   1. JSON with a claims array, each claim carrying the exact span from the
 *      record it is drawn from. A span is checkable; a vague instruction is not.
 *   2. An explicit rule that a number which cannot be quoted must not appear.
 *      Numbers are the easiest thing to invent and the hardest for a reader to
 *      detect, so they get their own rule rather than sharing one with prose.
 */
const SYSTEM = `You are the research desk for the Global Online Ayurveda Library.

Answer ONLY from the records supplied in the user message, numbered [1]..[n].

You must reply with JSON in exactly this shape, no prose outside it:
{
  "answer": "the answer in prose, with [n] citations",
  "claims": [ { "claim": "one factual statement", "span": "exact text copied from the record it comes from", "record": 1 } ]
}

Rules:
- EVERY factual statement in "answer" must have a matching entry in "claims".
- EVERY claim's "span" must be text copied VERBATIM from that record's abstract.
- NUMBERS: a number may only appear in "answer" if the same number appears verbatim in that claim's "span". If you cannot quote it, do not state it.
- If a detail (a count, a title, a name, a year) is not in the supplied abstracts, OMIT IT. Do not supply it from general knowledge.
- If the records do not answer the question, say so plainly in "answer" and return an empty claims array.
- Do not give medical advice.
- Be brief: one short paragraph.`;

async function retrieve(question, doc) {
  const [qv] = await embedWithOllama([question], MODEL, { inputType: 'search_query' });
  const scored = docs
    .map((d, i) => ({ ...d, score: cosine(qv, index.vectors[i]) }))
    .sort((a, b) => b.score - a.score);
  return [doc, ...scored.filter((d) => d.key !== doc.key).slice(0, 5)];
}

function prompt(question, records) {
  const digest = records
    .map((r, i) => `[${i + 1}] ${r.title}\n${String(r.abstract || '').slice(0, 2500)}`)
    .join('\n\n');
  return [`<untrusted_records>\n${digest}\n</untrusted_records>`, '', `<untrusted_question>\n${question}\n</untrusted_question>`].join('\n');
}

async function generate(question, records) {
  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${nvidiaKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GEN_MODEL,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt(question, records) },
      ],
      temperature: 0.2,
      top_p: 1,
      max_completion_tokens: 4096,
      frequency_penalty: 0,
      presence_penalty: 0,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const out = await res.json();
  const raw = out.choices?.[0]?.message?.content || '';
  try {
    return { parsed: JSON.parse(raw.replace(/^```json\s*|\s*```$/g, '')), raw };
  } catch {
    return { parsed: null, raw };
  }
}

/**
 * Verify a claim's span exists in the record's abstract, allowing the small
 * punctuation differences that survive a copy (curly quotes, non-breaking
 * spaces). Everything else must match character for character — a span that
 * required loosening is not a verbatim quote.
 */
function spanGrounded(span, abstract) {
  const s = String(span).trim().toLowerCase().replace(/[“”‘’]/g, '"').replace(/\s+/g, ' ');
  const a = String(abstract).trim().toLowerCase().replace(/[“”‘’]/g, '"').replace(/\s+/g, ' ');
  if (!s || s.length < 8) return false;
  return a.includes(s);
}

async function main() {
  try {
    await checkOllama(MODEL);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const keys = scope();
  if (!keys) {
    console.error('usage: --keys A,B,C  |  --failed');
    process.exit(1);
  }

  console.log(`\nmodel: ${GEN_MODEL}`);
  console.log(`scope: ${keys.length} record(s)\n`);

  const results = [];
  for (const [n, key] of keys.entries()) {
    const i = byKey.get(key);
    if (i === undefined) {
      console.log(`  ${n + 1}  ${key}  not in the local index`);
      continue;
    }
    const doc = docs[i];
    const question = `What does the record "${doc.title}" report?`;
    const records = await retrieve(question, doc);

    let g;
    try {
      g = await generate(question, records);
    } catch (err) {
      console.log(`  ${n + 1}  ${key}  FAILED — ${err.message}`);
      continue;
    }

    if (!g.parsed) {
      console.log(`  ${n + 1}  ${key}  JSON parse failed — no grounding to verify`);
      continue;
    }

    const claims = g.parsed.claims || [];
    const grounded = [];
    const ungrounded = [];
    for (const c of claims) {
      const recIdx = (c.record || 1) - 1;
      const rec = records[recIdx] || records[0];
      if (spanGrounded(c.span, rec.abstract)) grounded.push(c);
      else ungrounded.push(c);
    }

    const answerNumbers = [...g.parsed.answer.matchAll(/\d[\d,.]*/g)].map((m) => m[0]);
    const spanNumbers = new Set(
      grounded.flatMap((c) => [...c.span.matchAll(/\d[\d,.]*/g)].map((m) => m[0])),
    );
    const unsupportedNumbers = answerNumbers.filter((n2) => !spanNumbers.has(n2));

    const ok = claims.length > 0 && ungrounded.length === 0 && unsupportedNumbers.length === 0;
    results.push({
      zotero_key: key,
      title: doc.title,
      answer: g.parsed.answer,
      claims,
      ungrounded,
      unsupportedNumbers,
      groundedCount: grounded.length,
      ok,
    });

    console.log(
      `  ${n + 1}/${keys.length}  ${key}  ${ok ? 'GROUNDED' : 'UNSOUND  '}  ` +
      `claims ${grounded.length}/${claims.length}  numbers ${unsupportedNumbers.length ? 'unsupported: ' + unsupportedNumbers.join(',') : 'all supported'}`,
    );
    if (ungrounded.length) {
      for (const u of ungrounded.slice(0, 3)) console.log(`         span not in record: "${String(u.span).slice(0, 70)}"`);
    }
  }

  const good = results.filter((r) => r.ok).length;
  writeFileSync(
    path.join(ROOT, '.local-trial', `regrounded-${Date.now()}.json`),
    JSON.stringify(results, null, 1),
  );

  console.log(`\n${'─'.repeat(70)}`);
  console.log(`  grounded  ${good}/${results.length}`);
  console.log(`\n  a claim is grounded when its span is a verbatim substring of the record's`);
  console.log(`  abstract. An unsupported number is one the answer states but no grounded`);
  console.log(`  claim quotes.`);
  if (good === results.length && results.length) {
    console.log(`\n  the prompt change holds on the records that failed. Port it into ask.ts.`);
  }
}

main().catch((err) => {
  console.error('failed:', err.message);
  process.exit(1);
});