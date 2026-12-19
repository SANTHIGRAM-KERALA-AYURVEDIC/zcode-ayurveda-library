/**
 * Generate ONE warm answer, for real, to show what the output looks like.
 *
 *   node scripts/draft-answer.mjs [zoteroKey]
 *
 * This is the missing artefact: the plan describes pre-generated answers, and the
 * owner has never seen one. So this makes one — real retrieval from the local
 * index (free), real NVIDIA generation (one call), real output to judge by eye.
 *
 * Retrieval uses the glossary expansion, because that is the fix this session
 * measured: it took case #4's neighbours from "all about chikitsa" to 5/6
 * toxicology. A draft built on unfixed retrieval would distribute the defect.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';
import { embedWithNvidia, nvidiaKey } from './lib/nvidia-embed.mjs';
import { expandQuery, conceptsIn } from '../functions/_shared/glossary-score.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';

const KEY = process.argv[2] || 'CTFJ8MHT';

const index = JSON.parse(readFileSync(path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`), 'utf8'));
const docs = index.docs;
const byKey = new Map(docs.map((d, i) => [d.key, i]));

if (!byKey.has(KEY)) {
  console.error(`${KEY} is not in the local index. Try: F6EZZAGI, CTFJ8MHT, YKSDC64J, FC2Q9DJ5`);
  process.exit(1);
}

const pinned = docs[byKey.get(KEY)];

/** The canonical question a card's ASK AI button would send. */
function canonicalQuestion(doc) {
  return `What does the record "${doc.title}" report?`;
}

/**
 * Retrieve: the pinned record first, then its neighbours, with the question
 * expanded by the glossary before it is embedded — the measured fix.
 */
async function retrieve(question, doc) {
  const expanded = expandQuery(question);
  const effective = expanded.text;
  const [qv] = await embedWithOllama([effective], MODEL, { inputType: 'search_query' });

  const scored = docs
    .map((d, i) => ({ ...d, score: cosine(qv, index.vectors[i]) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  // Pinned first, de-duplicated out of the neighbours.
  const neighbours = scored.filter((d) => d.key !== doc.key).slice(0, 5);
  return { records: [doc, ...neighbours], expansion: expanded.added || [], cosine: qv };
}

/** The system prompt is the one in functions/api/ask.ts, verbatim. */
const SYSTEM = `You are the research desk for the Global Online Ayurveda Library, an open-access scholarly repository of Santhigram Foundation.

Answer only from the records supplied in the user message. They are numbered [1]..n.

Rules:
- Every factual claim must carry the citation of the record it came from, as [n].
- If the records do not answer the question, say so plainly and name what is missing. Do not fill the gap from general knowledge.
- Quote no more than a short phrase from any record, and attribute it.
- Sanskrit and classical terms: give the Sanskrit or Anglicised form the records use, and the plain-language reading only where a record supports it.
- Do not give medical advice. This is a research tool, and a reader's clinical decisions belong with a practitioner.
- Be brief: a short paragraph, or a few bullets, not an essay.`;

function buildUserPrompt(question, records) {
  const digest = records
    .map(
      (r, i) =>
        `[${i + 1}] ${r.title} — ${r.authors}${r.year ? ` (${r.year})` : ''}${r.journal ? `, ${r.journal}` : ''}\n${String(r.abstract || '').slice(0, 2500)}`,
    )
    .join('\n\n');
  return [`<untrusted_records>\n${digest}\n</untrusted_records>`, '', `<untrusted_question>\n${question}\n</untrusted_question>`].join('\n');
}

async function main() {
  const question = canonicalQuestion(pinned);
  console.log(`\nrecord:  ${pinned.key} — ${pinned.title}`);
  console.log(`year:    ${pinned.year || '—'}   authors: ${pinned.authors || '—'}`);
  console.log(`journal: ${pinned.journal || '—'}`);
  console.log(`\nquestion (what a card would send):\n  ${question}`);

  const { records, expansion } = await retrieve(question, pinned);
  console.log(`\nretrieval — glossary expansion: ${expansion.join('; ') || '(none)'}`);
  records.forEach((r, i) => {
    const mark = i === 0 ? 'PINNED' : '      ';
    console.log(`  ${i + 1}. ${mark} ${r.score?.toFixed(4) ?? '     —'}  ${r.key}  ${String(r.title).slice(0, 56)}`);
  });

  console.log('\nconcepts found in the question:');
  for (const c of conceptsIn({ t: question, b: question })) {
    console.log(`  ${c.entry.id}  ${c.entry.term}  (${c.category})`);
  }

  const key = nvidiaKey();
  console.log('\ngenerating with nvidia/nemotron-3-ultra-550b-a55b …\n');

  const res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'nvidia/nemotron-3-ultra-550b-a55b',
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: buildUserPrompt(question, records) },
      ],
      temperature: 0.2,
      max_tokens: 700,
    }),
    signal: AbortSignal.timeout(120000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    console.error(`generation failed: HTTP ${res.status} ${detail.slice(0, 300)}`);
    process.exit(1);
  }

  const out = await res.json();
  const answer = out.choices?.[0]?.message?.content || '(no content)';
  const citations = [...answer.matchAll(/\[(\d+)\]\]?/g)].map((m) => Number(m[1]));

  console.log('─'.repeat(74));
  console.log(answer);
  console.log('─'.repeat(74));
  console.log(`\ncitations used: ${[...new Set(citations)].join(', ') || '(NONE — this is a quality failure)'}`);
  console.log(`sentences: ${answer.split(/[.!?]+/).filter((s) => s.trim().length > 20).length}`);
  console.log(`latency reported by vendor: ${out.usage ? JSON.stringify(out.usage) : 'n/a'}`);

  if (!citations.length) {
    console.log('\nVERDICT: not citable — do not store this one. The rule is that an answer');
    console.log('without a citation is refused, not stored.');
  } else {
    console.log('\nVERDICT: citable. This is the shape of a warm answer.');
  }
}

main().catch((err) => {
  console.error('draft failed:', err.message);
  process.exit(1);
});