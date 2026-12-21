/**
 * Verify the prompt that is ACTUALLY in functions/api/ask.ts.
 *
 *   node scripts/verify-ask-prompt.mjs
 *
 * WHY THIS EXISTS RATHER THAN TRUSTING THE MEASUREMENT
 *
 * `scripts/regenerate-grounded.mjs` measured the span-grounded prompt at 4 of 5
 * grounded on the answers the quality gate rejected. That measurement was of the
 * prompt IN THAT SCRIPT. When the prompt is copied into `functions/api/ask.ts`
 * — the endpoint that actually serves readers — two things can break silently and
 * neither shows up in a typecheck or a build: the copy can drift, and the
 * reviewer (a curator) reads what the endpoint returns, not what the script
 * returned.
 *
 * So this reads the SYSTEM string out of ask.ts at runtime and runs that text.
 * A drifted copy is a failing check, not a surprise in production.
 *
 * It also reads `extractJson`, `hasAnswerJson` and `isReasoningTurn` out of
 * `functions/_shared/llm.ts` and runs THOSE, because on 2026-12-09 the live
 * endpoint published the model's raw reply — its own reasoning, then a JSON
 * object cut off mid-sentence — as the answer paragraph. Three faults stacked:
 * the reply token cap was too small for a span-grounded answer, the guard meant
 * to catch a reasoning reply tested `[d+]` (a "d" anywhere, which every English
 * sentence contains) and then, corrected, `[1]` — which the leaked reasoning
 * itself contains — and the parse failure fell back to serving the raw text.
 * The prompt was never the broken part. A test that measures only the prompt
 * measures the one thing that was fine, which is why this one measures the parse
 * and the guard too — from the endpoint's own source, not a copy of it.
 *
 * The cases are the six the earlier quality gate rejected for numbers that appear
 * nowhere in their cited abstract, plus the two questions the operator reported
 * from the live site.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cosine } from './lib/ollama-embed.mjs';
import { nvidiaKey } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';
// Which model answers. The default is the endpoint's primary model; `--model <id>`
// runs a fallback against the same eight cases, so the order of the fallback list
// is measured by this verifier rather than by a one-question probe.
const ARGV = process.argv.slice(2);
const GEN_MODEL = ARGV.includes('--model') ? ARGV[ARGV.indexOf('--model') + 1] : 'nvidia/nemotron-3-ultra-550b-a55b';

// `--save <path>` also writes each case — the records the model was given and the
// answer the endpoint would serve — so a check this verifier does not make (are
// the answer's numbers in those records?) runs on exactly what was served,
// without a second script rebuilding the cases differently.
const SAVE = ARGV.includes('--save') ? ARGV[ARGV.indexOf('--save') + 1] : null;
const served = [];
const recordGiven = (r) => ({ key: r.key, title: r.title, year: r.year, abstract: String(r.abstract || '').slice(0, 2500) });

/** The six the quality gate rejected. */
const FAILED = ['9JJFRU95', 'BIXGKBNM', 'RY3T6BNX', '5TTJTAYE', 'UDW3SRUV', 'QNEXV5J4'];

/**
 * The two the operator reported from the live site on 2026-12-09.
 *
 * `pin` is the Zotero key a card's ASK AI button sends, so the record under
 * discussion is [1] rather than a semantic neighbour. The first is the question
 * whose answer was the model's own reasoning followed by a truncated JSON
 * object; the second is the one whose answer paragraph was a raw
 * `{ "answer": ...` cut off mid-sentence.
 */
const REPORTED = [
  {
    question: 'Tell me about "Chemogenomics approaches to rationalizing the mode-of-action of traditional Chinese and Ayurvedic medicines"',
    pin: '94H4QCDL',
  },
  { question: 'how does Agni relate to digestive fire?', pin: null },
];

/**
 * The prompt, read out of the endpoint's source.
 *
 * Extracted by text, not by importing: ask.ts is a Pages Function whose imports
 * are extensionless paths Node will not resolve. The extraction is exact — it
 * takes the template literal that follows `const SYSTEM =` up to the closing
 * backtick, then appends the same UNTRUSTED_RULE the file appends. If the file
 * stops matching that shape the script fails loudly, which is the point: a prompt
 * that cannot be read is a prompt that is not being verified.
 */
function readSystemPrompt() {
  const src = readFileSync(path.join(ROOT, 'functions/api/ask.ts'), 'utf8');
  const m = src.match(/const SYSTEM = `([\s\S]*?)` \+ UNTRUSTED_RULE;/);
  if (!m) throw new Error('could not read SYSTEM from functions/api/ask.ts — the shape changed');
  const guard = readFileSync(path.join(ROOT, 'functions/_shared/prompt-guard.ts'), 'utf8');
  const g = guard.match(/UNTRUSTED_RULE = `([\s\S]*?)`;/);
  if (!g) throw new Error('could not read UNTRUSTED_RULE from functions/_shared/prompt-guard.ts');
  return `${m[1]}${g[1]}`;
}

const SYSTEM = readSystemPrompt();

/**
 * Read functions out of `functions/_shared/llm.ts` and run them.
 *
 * Same reason the prompt is read rather than copied: a helper in this script that
 * resembles the one in the Worker is a different helper, and the difference is
 * invisible until it is the difference that shipped. Extraction is by text —
 * `.ts` has extensionless imports Node will not resolve — and it takes each
 * function from `export function <name>` to the next line-start `}`, which is the
 * only place these functions close. They are evaluated together because
 * `isReasoningTurn` calls `hasAnswerJson`, so extracting one alone would leave
 * the sibling undefined.
 *
 * If the shape changes the script throws, which is correct: a parser that cannot
 * be read is not being verified.
 */
function readSharedFns(names) {
  const src = readFileSync(path.join(ROOT, 'functions/_shared/llm.ts'), 'utf8');
  const bodies = names.map((name) => {
    const m = src.match(new RegExp(`export function ${name}\\b[\\s\\S]*?\\n}`));
    if (!m) throw new Error(`could not read ${name} from functions/_shared/llm.ts — the shape changed`);
    return m[0].replace('export ', '');
  });
  return new Function(`${bodies.join('\n\n')}\nreturn { ${names.join(', ')} };`)();
}

const { extractJson, hasAnswerJson, isReasoningTurn } = readSharedFns([
  'extractJson',
  'hasAnswerJson',
  'isReasoningTurn',
]);
const index = JSON.parse(readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'));
const byKey = new Map(index.docs.map((d) => [d.key, d]));

function prompt(question, records) {
  const digest = records
    .map((r, i) => `[${i + 1}] ${r.title} — ${r.authors || ''}${r.year ? ` (${r.year})` : ''}\n${String(r.abstract || '').slice(0, 2500)}`)
    .join('\n\n');
  return [`<untrusted_records>\n${digest}\n</untrusted_records>`, '', `<untrusted_question>\n${question}\n</untrusted_question>`].join('\n');
}

/**
 * The parse the endpoint performs, and the one the reader's answer depends on.
 *
 * These run before any network call: they are checks on strings, and a defect
 * here is what put a raw model reply on the live site — so it is checked where
 * it fails fast, not only where it is expensive.
 */
const LEAKED_REPLY =
  'The user is asking about a specific paper: "Chemogenomics approaches to rationalizing the ' +
  'mode-of-action of traditional Chinese and Ayurvedic medicines". This is record [1] in the ' +
  'provided records. I need to answer based on the information in that record. I should provide ' +
  'a brief answer summarizing the paper\'s content, with citations from the record.';
const TRUNCATED_REPLY = '{ "answer": "The article presents Ayurveda as one of the oldest", "claims": [ { "claim": "x", "span": "The ancient wisdom in';

const PARSER_CHECKS = [
  ['the leaked reply is recognised as a reasoning turn', isReasoningTurn(LEAKED_REPLY) === true],
  ['the leaked reply has no answer object', hasAnswerJson(LEAKED_REPLY) === false],
  ['a cited prose answer is not flagged as reasoning', isReasoningTurn('Ayurveda is one of the oldest systems and it cites [1].') === false],
  ['a JSON answer is recognised', hasAnswerJson('{"answer":"Ayurveda [1]."}') === true],
  ['an answer object with no text is not an answer', hasAnswerJson('{"answer":"  "}') === false],
  ['an object with no answer field is not an answer', hasAnswerJson('{"claims":[]}') === false],
  ['a truncated reply parses to nothing', extractJson(TRUNCATED_REPLY) === null],
  ['a truncated reply is not an answer', hasAnswerJson(TRUNCATED_REPLY) === false],
  ['no object parses to nothing', extractJson('plain prose, no braces') === null],
  ['an empty reply parses to nothing', extractJson('') === null],
  ['a fenced reply is unwrapped', JSON.stringify(extractJson('Here:\n```json\n{"answer":"x"}\n```')) === '{"answer":"x"}'],
  ['prose around the object is ignored', JSON.stringify(extractJson('I will answer. {"answer":"y"} trailing')) === '{"answer":"y"}'],
  ['reasoning before a real object is ignored', hasAnswerJson(`${LEAKED_REPLY}\n{"answer":"real [1]."}`) === true],
];

async function ask(question, records, maxTokens) {
  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${nvidiaKey()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: GEN_MODEL,
      messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt(question, records) }],
      temperature: 0.2,
      top_p: 1,
      // The endpoint's own budget. A reply that runs out of buffer is reported as
      // finish_reason "length", and the endpoint refuses to serve it — so the
      // measurement has to carry the same cap, or it measures a different reply.
      max_completion_tokens: maxTokens,
      frequency_penalty: 0,
      presence_penalty: 0,
    }),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const out = await res.json();
  const choice = out.choices?.[0] || {};
  return { text: choice.message?.content || '', finishReason: choice.finish_reason || '' };
}

/** The endpoint's own check: is the span a substring of the record it cites? */
function isSupported(claim, records) {
  const i = (claim.record || 0) - 1;
  if (i < 0 || i >= records.length) return false;
  const hay = String(records[i].abstract || '').replace(/\s+/g, ' ').toLowerCase();
  const needle = String(claim.span || '').replace(/\s+/g, ' ').toLowerCase();
  return hay.includes(needle);
}

let grounded = 0;
let verified = 0;
let leakedRaw = 0;
const warm = readFileSync(path.join(ROOT, '.local-trial/warm-2026-12-08.json'), 'utf8');
const warmRows = JSON.parse(warm);

/** The endpoint's own budget, read out of its source by the same rule. */
const ANSWER_MAX_TOKENS = Number(
  readFileSync(path.join(ROOT, 'functions/api/ask.ts'), 'utf8').match(/const ANSWER_MAX_TOKENS = (\d+)/)?.[1] || 700,
);

/** What the endpoint serves for a question: the records, and the parse decision. */
/**
 * The endpoint's serve-or-refuse decision, reproduced from ask.ts.
 *
 * THIS DRIFTED ONCE ALREADY, and it is the whole reason this function exists
 * rather than being inlined: after the operator's prose prompt was restored, the
 * endpoint accepted prose replies while this script still demanded a JSON claims
 * object, so it reported 0 of 8 answering — a perfect prose answer, measured as a
 * failure. Two copies of a decision are two decisions. Keep this in step with
 * `ask.ts` and re-read it whenever ask.ts changes.
 */
async function askEndpoint(question, records) {
  const { text, finishReason } = await ask(question, records, ANSWER_MAX_TOKENS);
  const truncated = finishReason === 'length' || finishReason === 'max_tokens';
  const prose = String(text).trim();
  const parsed = extractJson(text);

  if (!truncated && parsed && typeof parsed.answer === 'string' && parsed.answer.trim()) {
    return { answer: parsed.answer.trim(), claims: Array.isArray(parsed.claims) ? parsed.claims : [], refused: false };
  }
  // The operator's prompt shape: prose with [n] citations. This IS the answer.
  if (!truncated && prose && !isReasoningTurn(prose)) {
    return { answer: prose, claims: [], refused: false, prose: true };
  }
  return {
    answer: truncated
      ? 'The answer service did not finish writing it — the reply was cut off before it was complete. The matched records are below.'
      : 'The answer service could not produce a verified answer for this question this time. The matched records are below.',
    claims: [],
    refused: true,
  };
}

/** Fail loudly and fast on the parse and the guard, before any network call. */
function runParserChecks() {
  let bad = 0;
  console.log('\n  parser and guard, read from functions/_shared/llm.ts:');
  for (const [label, ok] of PARSER_CHECKS) {
    if (!ok) bad += 1;
    console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${label}`);
  }
  console.log(`  ${PARSER_CHECKS.length - bad}/${PARSER_CHECKS.length} passed`);
  if (bad > 0) {
    console.log('  The endpoint\'s parse or guard is broken — every answer below is unaudited, so this stops here.');
    process.exit(1);
  }
}
runParserChecks();
console.log(`\n  model: ${GEN_MODEL}`);

/**
 * The neighbours the endpoint would retrieve, derived without a query embedding.
 *
 * The local box has no 384-dim model this session (`all-minilm` is gone, and the
 * only embeddings on it are 768-dim, which cannot be compared against a 384-dim
 * index), so `embedWithOllama` cannot supply a query vector. It is not needed:
 * the corpus already holds every record's vector, so the records nearest a seed
 * record ARE the records semantic search retrieves for a question about that
 * record. That is the same set the endpoint assembles for a card's ASK AI click,
 * and it is deterministic — which a live query is not.
 *
 * This measures the parse and the guard, which is what broke. Retrieval quality
 * is `scripts/eval-retrieval.mjs`, and it is measured there.
 */
function neighboursOf(key, count = 5) {
  const i = index.docs.findIndex((d) => d.key === key);
  if (i < 0) return [];
  const seed = index.vectors[i];
  return index.docs
    .map((d, j) => ({ d, s: j === i ? -1 : cosine(seed, index.vectors[j]) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, count)
    .map((x) => x.d);
}

/** The closest records to a question, when there is no pinned record. */
function nearestRecords(question, count = 6) {
  // Without an embedding the best deterministic proxy for "what this question is
  // about" is the keyword overlap against each record's title and abstract: the
  // same signal semantic search is reaching for, without needing the model.
  const words = question
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 3);
  return index.docs
    .map((d) => {
      const hay = `${d.title || ''} ${d.b || ''} ${d.abstract || ''}`.toLowerCase();
      const hits = words.filter((w) => hay.includes(w)).length;
      return { d, hits };
    })
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, count)
    .map((x) => x.d);
}

/** One case: retrieve, generate, and check the endpoint's whole decision. */
async function runCase(key, question, label) {
  const doc = byKey.get(key);
  if (!question || !doc) {
    console.log(`\n  SKIP ${label} — no question or record in the local index`);
    return;
  }
  const records = [doc, ...neighboursOf(key)];

  const out = await askEndpoint(question, records);
  if (SAVE) served.push({ label, question, answer: out.answer, prose: !!out.prose, refused: out.refused, records: records.map(recordGiven) });
  // THE CHECK THAT WAS MISSING. An answer that is not the model's own answer is
  // still an answer: a sentence saying the generation did not complete. What must
  // never appear is the raw reply — braces, "claims", or the model's reasoning.
  const looksRaw =
    /^\s*\{/.test(out.answer) || /"claims"\s*:/.test(out.answer) || isReasoningTurn(out.answer);
  // An answer is either a claims reply with at least one span-checked claim, or
  // the operator's prose shape carrying at least one [n] citation. Requiring
  // claims here would measure the JSON prompt, not the one that ships.
  const cites = /\[\d+\]/.test(out.answer);
  const ok = !out.refused && (out.claims.length > 0 || (out.prose && cites)) && !looksRaw;
  if (ok) grounded += 1;
  if (!out.refused) verified += 1;

  console.log(`\n  ${ok ? 'GROUNDED' : out.refused ? 'REFUSED ' : 'UNSOUND  '}  ${label}`);
  console.log(`    ${ANSWER_MAX_TOKENS} tokens · ${out.prose ? 'prose shape' : `claims ${out.claims.length}`}`);
  if (out.refused) console.log(`    was refused, not served raw: ${out.answer.slice(0, 70)}…`);
  if (looksRaw) {
    leakedRaw += 1;
    console.log('    THE RAW MODEL REPLY WAS SERVED AS THE ANSWER — that is the live defect.');
  }
  console.log(`    answer: ${out.answer.slice(0, 120).replace(/\s+/g, ' ')}…`);
}

for (const key of FAILED) {
  await runCase(key, (warmRows.find((r) => r.zotero_key === key) || {}).question, key);
}
for (const c of REPORTED) {
  // A card's ASK AI button pins its own record, so the pinned record is [1] and
  // its neighbours fill the rest — the shape the endpoint builds for the same
  // click, measured here.
  const doc = c.pin ? byKey.get(c.pin) : null;
  const key = doc ? c.pin : null;
  const question = c.question;
  if (!key) {
    // No pin: the endpoint embeds the question and uses the top neighbours. The
    // embedding is unavailable this session, so the nearest records are chosen by
    // keyword overlap — a proxy, and labelled as one below.
    const top = nearestRecords(question);
    const out = await askEndpoint(question, top);
    if (SAVE) served.push({ label: `operator-reported: ${question.slice(0, 58)}`, question, answer: out.answer, prose: !!out.prose, refused: out.refused, records: top.map(recordGiven) });
    const looksRaw = /^\s*\{/.test(out.answer) || /"claims"\s*:/.test(out.answer) || isReasoningTurn(out.answer);
    const cites = /\[\d+\]/.test(out.answer);
    const ok = !out.refused && (out.claims.length > 0 || (out.prose && cites)) && !looksRaw;
    if (ok) grounded += 1;
    if (!out.refused) verified += 1;
    console.log(`\n  ${ok ? 'GROUNDED' : out.refused ? 'REFUSED ' : 'UNSOUND  '}  operator-reported: ${question.slice(0, 58)}`);
    console.log(`    ${ANSWER_MAX_TOKENS} tokens · ${out.prose ? 'prose shape' : `claims ${out.claims.length}`}`);
    if (out.refused) console.log(`    was refused, not served raw: ${out.answer.slice(0, 70)}…`);
    if (looksRaw) {
      leakedRaw += 1;
      console.log('    THE RAW MODEL REPLY WAS SERVED AS THE ANSWER — that is the live defect.');
    }
    continue;
  }
  await runCase(key, question, `operator-reported: ${question.slice(0, 58)}`);
}

const total = FAILED.length + REPORTED.length;
console.log(`\n  ${grounded}/${total} grounded, ${verified}/${total} produced an answer, ${leakedRaw} served raw`);
console.log(`  Using the prompt, the parser, the guard and the ${ANSWER_MAX_TOKENS}-token budget read out of the endpoint's own source.`);
console.log(leakedRaw > 0
  ? '  A RAW MODEL REPLY WAS SERVED AS AN ANSWER — the live defect is still present. Do not deploy.'
  : grounded === total
    ? '  Every case holds, in the shape the prompt asks for, with no raw text served.'
    : '  No raw text was served. Not every case grounded — check the cases above.');
if (SAVE) writeFileSync(SAVE, JSON.stringify({ model: GEN_MODEL, savedAt: new Date().toISOString(), served }, null, 1));
process.exit(leakedRaw > 0 ? 1 : 0);