/**
 * Where does step-5-preview stop accepting a prompt?
 *
 *   node scripts/bisect-prompt.mjs
 *
 * The trivial probe (33 tokens) returns 200 in 7.2s. The full generation prompt
 * (~15 KB of six records) returns "fetch failed" with no HTTP status at all. Those
 * are not the same failure, and guessing which one it is has already cost three
 * wrong conclusions this session.
 *
 * A clean bisect: the same question, the same records, at decreasing truncation,
 * and the size at which it starts working is the constraint to design against.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';
import { nvidiaKey } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';
const KEY = 'CTFJ8MHT';

/** The model under test, from the owner. */
const GEN_MODEL = process.env.GEN_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';

/**
 * Ascending, smallest first.
 *
 * The first run went largest-first and failed on the first size, so it never
 * reached a size that could succeed — I had a hypothesis, not a boundary. Three
 * models then failed identically, which rules the model out. Ascending means the
 * first 200 found is the working ceiling, and it is the configuration the
 * generator should use.
 */
const SIZES = [
  { label: '400c × 2', chars: 400, records: 2 },
  { label: '800c × 3', chars: 800, records: 3 },
  { label: '1500c × 4', chars: 1500, records: 4 },
  { label: '2500c × 6', chars: 2500, records: 6 },
];

const index = JSON.parse(readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'));
const docs = index.docs;
const byKey = new Map(docs.map((d, i) => [d.key, i]));

if (!byKey.has(KEY)) {
  console.error(`${KEY} not in the index`);
  process.exit(1);
}
const pinned = docs[byKey.get(KEY)];
const question = `What does the record "${pinned.title}" report?`;

const SYSTEM = `You are the research desk for the Global Online Ayurveda Library.

Answer only from the records supplied in the user message. They are numbered [1]..n. Every factual claim must carry the citation of the record it came from, as [n]. Do not give medical advice. Be brief.`;

async function retrieve(n) {
  const [qv] = await embedWithOllama([question], MODEL, { inputType: 'search_query' });
  const scored = docs
    .map((d, i) => ({ ...d, score: cosine(qv, index.vectors[i]) }))
    .sort((a, b) => b.score - a.score);
  return [pinned, ...scored.filter((d) => d.key !== pinned.key).slice(0, n - 1)];
}

function prompt(records, chars) {
  const digest = records
    .map((r, i) => `[${i + 1}] ${r.title}\n${String(r.abstract || '').slice(0, chars)}`)
    .join('\n\n');
  return [`<untrusted_records>\n${digest}\n</untrusted_records>`, '', `<untrusted_question>\n${question}\n</untrusted_question>`].join('\n');
}

async function main() {
  const key = nvidiaKey();
  console.log(`\nquestion: ${question.slice(0, 70)}…\n`);

  for (const s of SIZES) {
    const records = await retrieve(s.records);
    const body = prompt(records, s.chars);
    const started = Date.now();
    let status = '';
    let error = '';
    let content = '';

    try {
      const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: GEN_MODEL,
          messages: [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: body },
          ],
          temperature: 0.5,
          top_p: 1,
          max_completion_tokens: 4096,
          frequency_penalty: 0,
          presence_penalty: 0,
        }),
        signal: AbortSignal.timeout(180000),
      });
      status = String(res.status);
      const text = await res.text();
      if (res.ok) {
        content = JSON.parse(text).choices?.[0]?.message?.content || '';
      } else {
        error = text.slice(0, 120);
      }
    } catch (err) {
      status = 'FAIL';
      error = err.message;
    }

    const ms = ((Date.now() - started) / 1000).toFixed(1);
    const cited = /\[\d+\]/.test(content);
    console.log(
      `  ${s.label.padEnd(13)} body ${String(body.length).padStart(6)}  HTTP ${status.padEnd(5)} ${ms.padStart(6)}s  cited ${cited ? 'yes' : 'no '}`,
    );
    if (error) console.log(`      ${error}`);
  }

  console.log('\n  the largest size that returns 200 is the design constraint.');
}

main().catch((err) => {
  console.error('bisect failed:', err.message);
  process.exit(1);
});