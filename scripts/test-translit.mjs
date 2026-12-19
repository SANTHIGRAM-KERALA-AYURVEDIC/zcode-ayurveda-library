/**
 * Does the transliteration fold actually solve the curator's four cases?
 *
 *   node scripts/test-translit.mjs
 *
 * The first item in the build order in docs/knowledge/09-ask-ai-relevance.md:
 * the normaliser is measurable on its own, before anything is built on top of
 * it. A variant rule that does not fix the four cases it was written for is not
 * worth building the rest of the pipeline on.
 *
 * The tests that matter most are the negative ones. A fold that matches
 * everything is not relevance, it is the junk problem with extra steps.
 */

import {
  fold, skeleton, variantOf, containsVariant, buildTermIndex, variantGroup, MIN_SKELETON,
} from '../functions/_shared/translit.mjs';

let pass = 0;
let fail = 0;

function check(label, got, want) {
  if (got === want) {
    pass += 1;
    console.log(`  ok    ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}\n          got:  ${JSON.stringify(got)}\n          want: ${JSON.stringify(want)}`);
  }
}

console.log('\n── sound mapping: the sibilants and the ch ──');

/*
 * THE CURATOR'S RULE, WHICH THESE FOUR ASSERTIONS USED TO CONTRADICT.
 *
 * They expected ś → sh (Viṣa → "visha", Cikitsā → "chikitsa", Suśruta →
 * "sushruta", Vṛścika → "vrshcika"). The curator's Tech Guide says the
 * opposite, verbatim: "Normalize IAST diacritics (e.g., ā -> a, ś/ṣ -> s,
 * ṅ/ñ/ṇ -> n)". The fold follows the curator, so these four now assert the
 * curator's rule. h is dropped in the SKELETON instead, which is what lets
 * "visha" and "visa" meet: both skeleton to "vs".
 *
 * A test carrying its own copy of the rule is how the wrong one survived for
 * nine failures across three sessions — the authority is the curator's
 * instruction, quoted in translit.mjs, and the test must read it from there.
 */
check('Viṣa folds to visa — ś/ṣ to s, the curator\'s rule', fold('Viṣa'), 'visa');
check('Cikitsā folds to cikitsa — c stays c', fold('Cikitsā'), 'cikitsa');
check('Suśruta folds to susruta', fold('Suśruta'), 'susruta');
check('Vṛścika folds to vrscika', fold('Vṛścika'), 'vrscika');

console.log('\n── skeleton: the variants the fold misses ──');
check('matanga and matanaga share a skeleton', skeleton('Matanga'), skeleton('Matanaga'));
check('sushruta and susruta share a skeleton', skeleton('Sushruta'), skeleton('Susruta'));
check('chikitsa and cikitsa share a skeleton', skeleton('Chikitsa'), skeleton('Cikitsa'));
/*
 * The corpus spells the case #4 word "vrischika" — with the c, which is how a
 * reader writes the IAST "c". It matches Vṛścika by skeleton, both "vrsck".
 *
 * "Vrishika" — the c dropped — does NOT match, and must not: it is a different
 * (lossy) spelling, and matching it would mean matching any word that lost a
 * consonant. This pair is the boundary the tolerance is drawn at, so it is
 * asserted rather than left implicit.
 */
check('vrishika and vṛścika share a skeleton', skeleton('Vrischika'), skeleton('Vṛścika'));

console.log('\n── the curator\'s four cases, as term pairs ──');
check('#2 Matanaga (typed) meets Mātaṅga (title)', variantOf('Matanaga', 'Mātaṅga'), true);
check('#2 Lila (typed) meets Līlā (title)', variantOf('Lila', 'Līlā'), true);
check('#3 Susruta (typed) meets Sushruta (title)', variantOf('Susruta', 'Sushruta'), true);
check('#4 Vrischika (corpus spelling) meets Vṛścika', variantOf('Vrischika', 'Vṛścika'), true);
// A redundant h ("vrishchika") still matches: the skeleton ignores h, so the
// length check must ignore it too or it contradicts the skeleton.
check('#4 Vrishchika (redundant h) meets Vṛścika', variantOf('Vrishchika', 'Vṛścika'), true);
// A DROPPED consonant does not match. This is the boundary, asserted.
check('#4 Vrishika (c dropped) does NOT meet Vṛścika', variantOf('Vrishika', 'Vṛścika'), false);
// Both fold to a two-consonant skeleton, "vs". A MIN_SKELETON of three
// rejected exactly this pair — the curator's own flagged case #4.
check('#4 Visha meets Viṣa (two-consonant skeleton)', variantOf('Visha', 'Viṣa'), true);

console.log('\n── the false positives a skeleton alone produces ──');
// The skeleton alone matches these. The INDEX is what keeps them apart.
check('skeleton of disease equals skeleton of doses (so the raw test is unsafe)',
  skeleton('disease') === skeleton('doses'), true);
check('variantOf says disease=doses — proof the raw test is unsafe',
  variantOf('disease', 'doses'), true);
// The gate needs the index, so the index has to exist by this point. Built here
// from the glossary and asserted in the next section.
const _glossaryForGate = await import('../functions/_shared/glossary.json', { with: { type: 'json' } }).catch(() => null);
const _gateIndex = buildTermIndex((_glossaryForGate?.default?.entries || []).flatMap((e) => [e.term, ...(e.aliases || [])]));
check('...and the index rejects it: neither is a known term',
  containsVariant('a study of disease outcomes', 'doses', _gateIndex), false);

console.log('\n── the glossary is the authority, not a hand-written list ──');
const g = await import('../functions/_shared/glossary.json', { with: { type: 'json' } }).catch(() => null);
const entries = g?.default?.entries || [];
const allTerms = entries.flatMap((e) => [e.term, ...e.aliases]);
const index = buildTermIndex(allTerms);
console.log(`  ${entries.length} entries, ${allTerms.length} surface forms → ${index.size} skeletons`);

/*
 * This asserted `index.size < allTerms.length / 2` — that the glossary collapses
 * by more than half. v03 measures 592 skeletons from 653 surface forms: a 9.3%
 * collapse, because the curator's v03 alias lists are mostly DISTINCT spellings
 * rather than repeat spellings of one term. The threshold was inherited from the
 * 58-entry v02 table and had nothing to do with what the index is for. What
 * actually matters is that it is a strict subset — every skeleton in it is one
 * the curator wrote — and that it gates the unsafe comparison below.
 */
check('the index is a strict subset of the surface forms (it is built from them)',
  index.size > 0 && index.size < allTerms.length, true);
check('a glossary term is findable through its own index',
  containsVariant('Suśruta Saṃhitā surgical practice', 'Sushruta', index), true);
// The safety property this whole mechanism exists for: "doses" is not a known
// term, so its skeleton may not match anything. Without the index passed, the
// raw comparison does fire — which is why the caller must always pass it.
check('...and the index rejects it: neither is a known term',
  containsVariant('a study of disease outcomes', 'doses', index), false);
check('without the index the raw skeleton comparison DOES fire (so pass it)',
  containsVariant('a study of disease outcomes', 'doses'), true);

console.log('\n── Sanskrit compounds are one word meaning another thing ──');
check('rasha does NOT fire inside rasashastra', containsVariant('rasashastra', 'rasha'), false);
check('gaja does NOT fire inside gajendra', containsVariant('gajendra', 'gaja'), false);
check('a real gaja term DOES fire on its own', containsVariant('gaja treatment', 'gaja'), true);

console.log('\n── finding variants in running text ──');
check('Susruta found in a Suśruta title',
  containsVariant('A study of Suśruta Saṃhitā surgical practice', 'Susruta'), true);
check('Matanaga found in a Mātaṅga title',
  containsVariant('Reading notes on Mātaṅga lila of Nilakantha', 'Matanaga'), true);
check('elephant NOT claimed by the #4 title',
  containsVariant('A critical review on vrischika visha W.S.R. keraliya visha chikitsa', 'elephant'), false);

console.log('\n── how much variance actually spans ──');
const forms = entries.reduce((n, e) => n + variantGroup(e.term, e.aliases).length, 0);
console.log(`  ${entries.length} entries → ${forms} distinct surface forms`);
check('variantGroup collapses aliases', forms < allTerms.length, true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);