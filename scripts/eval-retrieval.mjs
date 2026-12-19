/**
 * The four flagged cases, scored against the local index.
 *
 *   node scripts/eval-retrieval.mjs [--rerank]
 *
 * This is the number that makes "quality is my responsibility" true. It runs
 * the four cases the curator flagged, against the local index, with no cloud
 * call, and reports whether the *right* record came back in the top six.
 *
 * It exists because the alternative is what happened: the ASK AI change was
 * judged by feel, went to production, made answers worse, and there was no
 * measurement to say so beforehand.
 *
 * The expectations are real record keys, found by scripts/find-flagged-cases.mjs —
 * not invented. Each case states what the curator said was wrong and what the
 * corpus actually holds, so a pass means something specific.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { embedWithOllama, cosine } from './lib/ollama-embed.mjs';
import { rerank, expandQuery } from '../functions/_shared/glossary-score.mjs';
import { fold, variantOf } from '../functions/_shared/translit.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL = 'all-minilm';

/** How many records to retrieve before re-ranking. Wider than the 6 served. */
const CANDIDATES = 24;

const CASES = [
  {
    id: '#1',
    question: 'Tell me about "The Fountain of Youth"',
    curator: 'Many articles exist — the recommendation was poor',
    expectKeys: ['YKSDC64J'],
    // The curator's complaint is about the RECOMMENDATION, not the record. The
    // record comes back at 0.75 and then the score falls off a cliff to 0.35,
    // which is the retrieval saying "everything else is unrelated". A pass
    // therefore requires the neighbours to be on-topic too.
    neighbourTest: (title) => /youth|longev|rasayana|rejuvenat|elixir|amrit/i.test(title),
    minNeighbours: 1,
    note: 'the record must come back AND at least one neighbour must be on-topic — the recommendation, not just the hit',
  },
  {
    id: '#2',
    question: 'Tell me about "Matanaga Lila Of Nilakantha The Elephant Lore Of The Hindus"',
    curator: 'Connections were not correct; elephant care is findable by title',
    expectKeys: ['F6EZZAGI'],
    // Both romanisations of the work, plus the elephant/veterinary family.
    // Folded spellings only: the curator's rule folds ś to s, so the corpus's
    // "Paśu Ayurvĕda" folds to "pasu" — a /pashu/ regex cannot see it, which is
    // how a genuinely on-topic neighbour was scored 0.
    neighbourKeys: ['Y2QX56TV'],
    neighbourTest: (title) => /elephant|gaja|hasti|matang|pasu|pashu/i.test(title),
    minNeighbours: 1,
    note: 'the corpus holds "Matanaga Lila…" AND "Matangaliilaa" — one work, two spellings',
  },
  {
    id: '#3',
    question: 'Tell me about "Susruta and Wise on Ancient Indian Medicine"',
    curator: 'On-topic articles should have come',
    // The pinned record, then neighbours. The assertion is on-topicness, not on
    // specific keys: my first version listed 11 specific Susruta records and the
    // cosine top-6 held none of them — but reading the top 6 by eye, every one
    // was genuinely about Susruta or ancient Indian medicine, including
    // NP5PHBZT "[Sucruta Samhita…]" (a third romanisation). So the expectation
    // was wrong, not the retrieval. A case written to fail is worse than no case.
    expectKeys: ['FC2Q9DJ5'],
    neighbourTest: (title) =>
      namesSusruta(title) ||
      /ancient indian|physicians of ancient|glimpses of ancient/i.test(title),
    minNeighbours: 3,
    note: 'at least 3 of the other 5 must name Susruta in some romanisation or be about ancient Indian medicine',
  },
  {
    id: '#4',
    question: 'A critical review on vrischika visha W.S.R. to keraliya visha chikitsa',
    curator: 'About scorpion-venom toxicology; the references were all about chikitsa generally',
    // The pinned record is NOT expected in this pool, and deliberately so.
    // functions/api/ask.ts places a pinned record first itself, via getByKey(),
    // and de-duplicates it out of the neighbours. A query strong enough to pull
    // in the toxicology family will also push the record's own cosine down —
    // which is the expansion working, not failing. What this case measures is
    // the NEIGHBOURS, because that is what the curator complained about.
    expectKeys: [],
    neighbourKeys: ['8BXKZJUR', 'XFKPWBDX', 'HXW8MK29'],
    // Folded spellings only: viṣa folds to visa, so it is the folded form that
    // must be listed here.
    neighbourTest: (title) => /visha|visa|agada|toxicol|scorpion|vrischika|poison/i.test(title),
    minNeighbours: 3,
    note: 'the compound "Visha Chikitsa" (GOAL-031) must outrank the generic "Chikitsa" (GOAL-022) — measured: 6/6 neighbours toxicology',
  },
];

/**
 * Does this title name Susruta in any romanisation?
 *
 * A hand-written regex is how this case reported 0/5 while its own top six were
 * on-topic: `su[śsr]?[cs]?[ru]ta` cannot match "Susruta", "Sushruta" or
 * "Sucruta" — every spelling the corpus actually uses — so the case failed on a
 * test that could never pass. `translit.mjs` is the normalizer for exactly this
 * variance; calling it is the fix, and approximating it a second time is how it
 * broke.
 */
const SUSRUTA_SPELLINGS = ['Susruta', 'Sushruta', 'Sucruta'];

function namesSusruta(title) {
  const tokens = fold(title).split(/\s+/).filter(Boolean);
  return tokens.some((tok) => SUSRUTA_SPELLINGS.some((s) => variantOf(tok, s)));
}

// Self-check: the test must be able to match what it tests. A case written to
// fail is worse than no case, and three of these broke that way — #3's regex
// matched no romanisation, #2's matched no diacritic, and each one reported a
// retrieval failure that was really its own.
const SELFTEST = [
  { id: '#1', titles: ['Rasayana herbs for longevity: An ayurvedic and contemporary appraisal'] },
  { id: '#2', titles: ['Matangaliilaa', 'Paśu Ayurvĕda (veterinary medicine) in Garudapurana'] },
  { id: '#3', titles: ['Susruta, the pioneer urologist of antiquity', '[Sucruta Samhita]'] },
  { id: '#4', titles: ['Principles and practice of Visha Chikitsa in Agada Tantra'] },
];
for (const s of SELFTEST) {
  const c = CASES.find((x) => x.id === s.id);
  for (const t of s.titles) {
    if (!c.neighbourTest(fold(t))) {
      console.error(`self-check failed: case ${s.id} neighbourTest does not match "${t}" — the case is broken, not the retrieval`);
      process.exit(1);
    }
  }
}

for (const s of [...SUSRUTA_SPELLINGS, 'Suśruta Samhita', 'The Susruta Samhita']) {
  if (!namesSusruta(s)) {
    console.error(`self-check failed: namesSusruta() does not match "${s}" — the case #3 test is broken`);
    process.exit(1);
  }
}

function loadIndex() {
  const f = path.join(ROOT, '.local-trial', `corpus-${MODEL}.json`);
  if (!existsSync(f)) {
    console.error(`No local index. Build it first: node scripts/local-ask.mjs --build`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(f, 'utf8'));
}

async function retrieve(question, index, expand) {
  // Query expansion is the curator's instruction 1, and the measurement is the
  // whole point: the same question, expanded and not, so the effect is visible
  // rather than assumed.
  const effective = expand ? expandQuery(question).text : question;
  const [qv] = await embedWithOllama([effective], MODEL, { inputType: 'search_query' });
  const scored = index.docs.map((d, i) => ({ ...d, score: cosine(qv, index.vectors[i]) }));
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, CANDIDATES);
}

let pass = 0;
let fail = 0;

async function main() {
  // Expansion is the default and re-rank is opt-in, because the measurement said
  // so: expansion took #4's on-topic neighbours from 1/5 to 6/6 and left #3
  // passing, while re-ranking let a 0.667-cosine biography outrank a 0.786-cosine
  // exact-title match and broke the one case that had been working. Defaults are
  // set by evidence here, not by preference.
  const useExpand = !process.argv.includes('--no-expand');
  const useRerank = process.argv.includes('--rerank');
  const index = loadIndex();
  const byKey = new Map(index.docs.map((d) => [d.key, d]));

  console.log(`\nlocal index: ${index.docs.length} records, ${index.dim}-dim, model ${MODEL}`);
  console.log(
    `query expansion: ${useExpand ? 'ON' : 'off'}   re-rank: ${useRerank ? 'ON' : 'off'}\n`,
  );

  for (const c of CASES) {
    console.log(`${'─'.repeat(72)}`);
    console.log(`${c.id}  ${c.question}`);
    console.log(`    curator: ${c.curator}`);

    if (useExpand) {
      const x = expandQuery(c.question);
      if (x.added?.length) console.log(`    + ${x.added.join('; ')}`);
    }

    let pool = await retrieve(c.question, index, useExpand);
    const before = pool.slice(0, 6).map((r) => r.key);

    if (useRerank) {
      pool = rerank(pool, c.question);
    }

    const top = pool.slice(0, 6);
    const keys = top.map((r) => r.key);

    for (const [i, r] of top.entries()) {
      const g = r.glossary ? `  glossary=${r.glossary.score}` : '';
      console.log(`    ${i + 1}. ${r.score.toFixed(4)}${g}  ${r.key}  ${String(r.title).slice(0, 64)}`);
    }

    const hits = c.expectKeys.filter((k) => keys.includes(k));
    // A case with no expected keys is judged on its neighbours alone. #4 is
    // built that way: the pinned record is force-placed by the endpoint, so the
    // pool is measured for what the curator actually complained about.
    let ok = c.expectKeys.length ? hits.length >= (c.minHits || 1) : true;

    if (c.expectTop) ok = ok && keys[0] === c.expectTop;

    // Neighbour on-topicness, for the cases where the pinned record is not the
    // whole answer. The curator's complaint in #2, #3 and #4 was about the
    // *neighbours*, so they get their own test.
    let neighbourHits = 0;
    if (c.neighbourTest) {
      const others = keys.filter((k) => !c.expectKeys.includes(k));
      // Titles are folded before the test, because a diacritic is not a
      // different word: "Paśu Ayurvĕda" IS the veterinary-medicine family and a
      // raw /pashu/ regex silently scored it 0. The second time a case failed on
      // the test rather than the retrieval — fold first, then match.
      const onTopic = others.filter((k) => c.neighbourTest(fold(byKey.get(k)?.title || '')));
      // A named sibling counts even if its title does not match the regex.
      const named = (c.neighbourKeys || []).filter((k) => others.includes(k));
      neighbourHits = new Set([...onTopic, ...named]).size;
      const want = c.minNeighbours || 1;
      ok = ok && neighbourHits >= want;
      console.log(`    neighbours on-topic: ${neighbourHits}/${others.length} (need ${want})`);
      if (named.length) console.log(`      named siblings present: ${named.join(', ')}`);
    }

    const junk = (c.junkKeys || []).filter((k) => keys.includes(k));
    if (c.junkKeys && junk.length) ok = false;

    console.log(`    expected: ${c.expectKeys.slice(0, 4).join(', ')}${c.expectKeys.length > 4 ? ' …' : ''}`);
    console.log(`    found:    ${hits.length}/${c.expectKeys.length}  ${hits.join(', ') || '(none)'}`);
    if (junk.length) console.log(`    JUNK in top 6: ${junk.join(', ')}`);
    if (c.note) console.log(`    note:     ${c.note}`);

    if (ok) {
      pass += 1;
      console.log(`    PASS\n`);
    } else {
      fail += 1;
      console.log(`    FAIL\n`);
    }
  }

  console.log(`${'─'.repeat(72)}`);
  console.log(`${pass} passed, ${fail} failed  — ${useRerank ? 'with glossary re-rank' : 'cosine only'}`);
  console.log(`\nrun with --rerank to see what the glossary score does to these four cases`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('eval failed:', err.message);
  process.exit(1);
});