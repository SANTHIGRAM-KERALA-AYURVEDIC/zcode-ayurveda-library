/**
 * Sample the generation candidates on the SAME real prompt.
 *
 *   node scripts/compare-generators.mjs [zoteroKey]
 *
 * The owner's ask: sample both step-5-preview and nemotron-550, and check whether
 * a smaller nemotron can do the work. It also settles a fault the last run hit —
 *
 *   step-5-preview 200 OK on a 33-token probe, 41.5 s
 *   step-5-preview "fetch failed" on the real 6-record generation prompt
 *
 * A model that works on a trivial prompt and fails on a real one is a prompt-size
 * or connection fault, not a model fault, and guessing between them is how three
 * wrong conclusions got drawn earlier this session. Same prompt, three models,
 * and the one that fails here fails for the same reason the batch did.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';
import { nvidiaKey } from './lib/nvidia-embed.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';
const KEY = process.argv[2] || 'CTFJ8MHT';

const CANDIDATES = [
  { id: 'step-5-preview', model: 'stepfun-ai/step-5-preview', note: 'reasoning model, user-supplied shape' },
  { id: 'nemotron-550', model: 'nvidia/nemotron-3-ultra-550b-a55b', note: 'llm.ts records 200 OK in 6.1s' },
  { id: 'nemotron-super-120b', model: 'nvidia/nemotron-3-super-120b', note: 'smaller; governance doc says re-probe weekly' },
];

const index = JSON.parse(readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'));
const docs = index.docs;
const byKey = new Map(docs.map((d, i) => [d.key, i]));

if (!byKey.has(KEY)) {
  console.error(`${KEY} not in the local index`);
  process.exit(1);
}
const pinned = docs[byKey.get(KEY)];
const question = `What does the record "${pinned.title}" report?`;

const SYSTEM = `You are the research desk for the Global Online Ayurveda Library, an open-access scholarly repository of Santhigram Foundation.

Answer only from the records supplied in the user message. They are numbered [1]..n.

Rules:
- Every factual claim must carry the citation of the record it came from, as [n].
- If the records do not answer the question, say so plainly and name what is missing. Do not fill the gap from general knowledge.
- Quote no more than a short phrase from any record, and attribute it.
- Sanskrit and classical terms: give the Sanskrit or Anglicised form the records use, and the plain-language reading only where a record supports it.
- Do not give medical advice. This is a research tool, and a reader's clinical decisions belong with a practitioner.
- Be brief: a short paragraph, or a few bullets, not an essay.`;

/** Retrieve the pinned record plus five nearest neighbours — standard strategy. */
async function retrieve() {
  const [qv] = await embedWithOllama([question], MODEL, { inputType: 'search_query' });
  const scored = docs
    .map((d, i) => ({ ...d, score: cosine(qv, index.vectors[i]) }))
    .sort((a, b) => b.score - a.score);
  return [pinned, ...scored.filter((d) => d.key !== pinned.key).slice(0, 5)];
}

function prompt(records) {
  const digest = records
    .map((r, i) => `[${i + 1}] ${r.title} — ${r.authors}${r.year ? ` (${r.year})` : ''}${r.journal ? `, ${r.journal}` : ''}\n${String(r.abstract || '').slice(0, 2500)}`)
    .join('\n\n');
  return [`<untrusted_records>\n${digest}\n</untrusted_records>`, '', `<untrusted_question>\n${question}\n</untrusted_question>`].join('\n');
}

async function main() {
  const records = await retrieve();
  const body = prompt(records);
  console.log(`\nrecord:  ${pinned.key} — ${pinned.title}`);
  console.log(`prompt:  ${body.length} chars, ${records.length} records\n`);

  const key = nvidiaKey();
  const rows = [];

  for (const c of CANDIDATES) {
    const started = Date.now();
    let status = '';
    let content = '';
    let usage = null;
    let error = '';

    try {
      const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: c.model,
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
        const out = JSON.parse(text);
        content = out.choices?.[0]?.message?.content || '';
        usage = out.usage;
      } else {
        error = text.slice(0, 140);
      }
    } catch (err) {
      status = 'FAIL';
      error = err.message;
    }

    const ms = Date.now() - started;
    const citations = [...new Set([...content.matchAll(/\[(\d+)\]\]?/g)].map((m) => Number(m[1])))];
    rows.push({ c, status, ms, content, citations, usage, error });

    console.log(`  ${c.id.padEnd(20)} HTTP ${status.padEnd(5)} ${(ms / 1000).toFixed(1).padStart(6)}s  citations ${citations.length}  tokens ${usage?.total_tokens ?? '—'}`);
    if (error) console.log(`      ${error}`);
  }

  console.log('\n── the answers ─────────────────────────────────────────────────────');
  for (const r of rows) {
    console.log(`\n${r.c.id}:`);
    console.log(r.content ? r.content : '(no content)');
  }

  const ok = rows.filter((r) => r.status === '200');
  console.log(`\n── verdict ────────────────────────────────────────────────────────`);
  console.log(`  ${ok.length} of ${rows.length} answered on the real prompt.`);
  if (ok.length === 1 && ok[0].c.id === 'step-5-preview') {
    console.log('  step-5-preview is the only one that took the full prompt.');
    console.log('  The "fetch failed" in the batch run was therefore NOT this model.');
  }
  if (ok.length === 0) {
    console.log('  NONE answered. The fault is the request or the connection,');
    console.log('  not any of these models — do not conclude anything about them.');
  }
}

main().catch((err) => {
  console.error('compare failed:', err.message);
  process.exit(1);
});