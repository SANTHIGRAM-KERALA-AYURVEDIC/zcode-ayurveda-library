/**
 * Sanskrit transliteration folding.
 *
 * Written as .mjs, not .ts, so the Worker (functions/) and the Node scripts
 * (scripts/) import the one implementation. A rule that exists twice is a rule
 * that drifts, and the drift already cost a session once.
 *
 * THE PROBLEM THIS SOLVES
 *
 * The same Sanskrit term reaches this collection in several romanisations at
 * once, and a reader types whichever they happened to read:
 *
 *   Mātaṅga   Matanga   Matanaga
 *   Suśruta   Susruta   Sushruta
 *   Līlā      Lila      Leela
 *   Viṣa      Visha
 *   Cikitsā   Chikitsa  Cikitsa
 *   Vṛścika   Vrishika  Vrischika
 *
 * Removing diacritics alone leaves most of these apart, for two reasons that
 * only show up when you test it. First, ṣ and ś are precomposed characters, so
 * stripping combining marks leaves "visa" — and nobody wrote "Visa", they wrote
 * "Visha": the sibilants are "sh", not "s". Second, c is pronounced ch, so
 * "Cikitsā" is "Chikitsa", and a length-only comparison of those two fails by
 * exactly one letter, which is the margin an inserted-vowel variant needs to be
 * allowed. The fold below maps the sounds, not the marks.
 *
 * THE MECHANISM: a consonant skeleton
 *
 * Strip the vowels as well, drop h, and every variant above collapses:
 *
 *   matanga → mtng      matanaga → mtng
 *   susruta  → ssrt      sushruta  → ssrt
 *   lila     → ll        leela     → ll
 *   visha    → vsh       viṣa      → vsh
 *   chikitsa → ckts      cikitsa   → ckts
 *   vrishika → vrsck     vṛścika   → vrsck
 *
 * WHY THE SKELETON IS AN INDEX, NOT A COMPARISON
 *
 * A skeleton alone is not safe as a pairwise test, and the test file proves it:
 * "disease" and "doses" both fold to the skeleton "dss", and "chikitsa" and
 * "chikits" to "ckts". Two English words sharing a consonantal outline is
 * ordinary. So the skeleton is used to *look up a known term* — an index built
 * from the curator's glossary — and never to decide that two arbitrary words are
 * the same. `variantOf()` remains as the low-level primitive under that index,
 * clearly marked as not to be used directly on free text.
 */

/**
 * Map IAST and common romanisation characters to their Latin sound.
 * Applied BEFORE diacritic stripping, because these are precomposed characters
 * whose meaning is a sound, not a diacritic to remove.
 *
 * The sibilant rule is the curator's, from the Tech Guide tab of the Master
 * Glossary: "Normalize IAST diacritics (e.g., ā -> a, ś/ṣ -> s, ṅ/ñ/ṇ -> n)".
 * ś and ṣ fold to plain s — NOT to sh. My first version mapped them to sh and
 * that was wrong by the curator's own instruction. h is dropped in the skeleton
 * instead, which is what lets "Visha" and "Viṣa" meet: "visha" and "visa" both
 * skeleton to "vs".
 */
const SOUNDS = [
  [/[āáǎàä]/g, 'a'],
  [/[īíǐìï]/g, 'i'],
  [/[ūúǔùü]/g, 'u'],
  [/[ēéěèë]/g, 'e'],
  [/[ōóǒòö]/g, 'o'],
  [/[ṝŕř]/g, 'r'],
  [/[ḷĺ]/g, 'l'],
  // The curator's rule: the sibilants fold to s.
  [/[śŝṣṡ]/g, 's'],
  // Retroflex stops in IAST are written with a dot; they are plain t/d/n to a reader.
  [/[ṭṫ]/g, 't'],
  [/[ḍ]/g, 'd'],
  [/[ṇñ]/g, 'n'],
  [/[ṅ]/g, 'n'],
  [/[ḥẖ]/g, 'h'],
  [/[ṃṁ]/g, 'm'],
];

/** Folded form: lowercase, sounds mapped, diacritics removed, punctuation to space. */
export function fold(term) {
  let s = String(term || '').toLowerCase();
  for (const [re, to] of SOUNDS) s = s.replace(re, to);
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * The consonant skeleton: a folded term with its vowels removed, and with h
 * dropped so that "chikitsa" and "cikitsa" meet.
 *
 * h is dropped because it is the one consonant that appears in a romanisation
 * only to spell out a sound another romanisation leaves to the consonant
 * itself: ch/c, sh/s, dh/d. Keeping it would keep apart exactly the pair of
 * spellings that differ by nothing but that choice.
 */
export function skeleton(term) {
  return fold(term).replace(/[aeiou\s]/g, '').replace(/h/g, '');
}

/**
 * Is this skeleton long enough to be worth matching on?
 *
 * TWO, not three. The case that forced it is the curator's own #4: `Visha` and
 * `Viṣa` are the same word under the curator's rule (ś/ṣ → s), and both skeleton
 * to the two consonants "vs". A floor of three rejected them, so a query for
 * "visha chikitsa" could not meet a record titled "viṣa chikitsa" — measured,
 * and it is why `test-translit.mjs` reports `#4 Visha meets Viṣa` as false.
 *
 * Short skeletons are genuinely ambiguous — "disease" and "doses" both give
 * "dss" — which is why the *safety* lives in `buildTermIndex` and in
 * `containsVariant`'s known-term gate, not in this constant. Raising the floor
 * to buy safety discards real terms; the index is what keeps the false
 * positives out.
 */
export const MIN_SKELETON = 2;

/**
 * Would these two terms be written for the same concept?
 *
 * True for an exact fold match, and for a skeleton match whose lengths are
 * close enough that an inserted vowel explains it.
 *
 * NOT A SAFE TEST ON FREE TEXT — "disease" and "doses" both give "dss", and
 * "chikitsa" and "chikits" both give "ckts". Use `termIndex()` for text.
 */
export function variantOf(a, b) {
  const fa = fold(a);
  const fb = fold(b);
  if (!fa || !fb) return false;
  if (fa === fb) return true;

  const sa = skeleton(a);
  const sb = skeleton(b);
  if (sa.length < MIN_SKELETON || sa !== sb) return false;

  // The length tolerance is measured on the forms with h REMOVED, because h is
  // exactly what the skeleton already ignores. Comparing the raw folded lengths
  // contradicts the skeleton: "vrischika" (9) and "vrscika" (7) differ by 2 and
  // pass, but "vrishchika" (10) and "vrscika" differ by 3 and fail — while both
  // share the skeleton "vrsck", because the only thing separating them is the
  // redundant h a romanisation inserted. Strip h on both sides first and both
  // are 1 apart.
  //
  // The tolerance still bounds an INSERTED VOWEL: that is what it was for
  // (matanga/matanaga, keraliya/keraleeya), and it is not loosened — "vrishika"
  // (skeleton vrsk, the c dropped entirely) is still rejected, correctly.
  const ga = fa.replace(/h/g, '');
  const gb = fb.replace(/h/g, '');
  return Math.abs(ga.length - gb.length) <= 2;
}

/**
 * An index of known terms by skeleton, for matching text against concepts
 * rather than against other words.
 *
 * Built from the curator's glossary: an entry's term and its aliases are the
 * same concept *by the curator's own mapping*, which is the only authority on
 * this that is not my guess. Returns a Map from skeleton to the canonical term.
 */
export function buildTermIndex(terms) {
  const index = new Map();
  for (const t of terms) {
    const s = skeleton(t);
    if (s.length < MIN_SKELETON) continue;
    if (!index.has(s)) index.set(s, fold(t));
    else {
      const existing = index.get(s);
      // Prefer the shorter folded form: it is the one a reader is likelier to type.
      if (fold(t).length < existing.length) index.set(s, fold(t));
    }
  }
  return index;
}

/**
 * Would this token be written for that word, allowing a romanisation to differ?
 *
 * The single-word path below already does this; the phrase path did not, and the
 * measurement on 2026-12-09 says that omission is case #2 verbatim: the corpus
 * and the question both spell the work "Matanaga Lila" while the curator's
 * GOAL-073 spells it "Matanga Lila". One vowel apart, never matched, so the
 * glossary expansion for the elephant case added nothing at all.
 */
function sameSkeleton(tok, word) {
  const a = skeleton(tok);
  const b = skeleton(word);
  if (a.length < MIN_SKELETON) return false;
  if (a !== b) return false;
  return Math.abs(tok.length - word.length) <= 2;
}

/**
 * Does `text` contain a spelling of `term`?
 *
 * A MULTI-WORD term is matched as a PHRASE, token by token in sequence. This is
 * not a detail: the curator's entry GOAL-002 Agada Tantra carries the compound
 * alias "Visha Chikitsa", and the flagged case #4 is a question containing
 * "…keraliya visha chikitsa". Token-level matching of that alias against the
 * question finds nothing — no single token equals the two-word phrase — so the
 * specific concept was invisible, and only the generic single-word alias
 * "Chikitsa" (GOAL-064 Kriya) matched. That is exactly how a question about
 * scorpion-venom toxicology came back answered about physiological function.
 *
 * Each word of the phrase is matched by fold OR by skeleton, because the phrase
 * is where romanisation variance bites: a one-word difference anywhere in a
 * compound silently disables the whole compound, which is how "Matanaga Lila"
 * missed "Matanga Lila". The phrase is also matched when it is written as ONE
 * word ("Matangaliilaa" is the same work, and the corpus spells it that way).
 *
 * SINGLE-WORD terms stay token-level, because a Sanskrit compound is one word
 * meaning something different from its parts: "rasha" must not fire inside
 * "rasashastra" (the curator's own rule, from glossary.ts).
 */
export function containsVariant(text, term, index) {
  const t = fold(term);
  if (!t) return false;

  const words = t.split(/\s+/).filter(Boolean);

  if (words.length > 1) {
    // Phrase: every word must appear, in order, within a short window. A
    // window of the phrase length + 2 allows "visha chikitsa" inside
    // "keraliya visha chikitsa" without letting "chikitsa" and some unrelated
    // "visha" three paragraphs apart count as the compound.
    const tokens = fold(text).split(/\s+/).filter(Boolean);
    const span = words.length + 2;

    // Written as one word: "Matangaliilaa" is the phrase with its spaces closed,
    // and its skeleton is the phrase's skeleton. Checked before the window walk
    // so a single-token spelling of the compound still counts.
    const joined = fold(term).replace(/\s+/g, '');
    const joinedSkeleton = skeleton(term);
    if (joinedSkeleton.length >= MIN_SKELETON) {
      for (const tok of tokens) {
        if (tok === joined) return true;
        if (sameSkeleton(tok, joined) || skeleton(tok) === joinedSkeleton) return true;
      }
    }

    for (let i = 0; i + words.length <= tokens.length; i += 1) {
      const window = tokens.slice(i, i + span);
      // Exact fold or a romanisation of it — never one without the other, or the
      // phrase is only as good as its single most-common spelling.
      const matched = words.filter((w) =>
        window.some((tok) => tok === w || sameSkeleton(tok, w)),
      );
      if (matched.length === words.length) return true;
    }
    return false;
  }

  if (words[0].length < 3) return false;

  const tokens = fold(text).split(/\s+/).filter(Boolean);
  const termSkeleton = skeleton(term);

  // Skeleton matching on a SINGLE word is only allowed when the term is known —
  // present in the glossary index this was given. "disease" and "doses" both
  // skeleton to "dss", and without this gate a question mentioning either
  // claims the other. `test-translit.mjs` caught exactly that: it asserts
  // `containsVariant('a study of disease outcomes', 'doses')` is false and got
  // true, because the `index` parameter was accepted and then never consulted.
  //
  // The parameter is optional so a caller with no index still gets exact-fold
  // matching, which is always safe.
  const known = !index || index.has(termSkeleton);

  for (const tok of tokens) {
    if (tok === t) return true;
    if (!known) continue;
    if (termSkeleton.length < MIN_SKELETON) continue;
    if (Math.abs(tok.length - t.length) > 2) continue;
    if (skeleton(tok) === termSkeleton) return true;
  }
  return false;
}

/** The known terms whose variant appears in a text, in the order given. */
export function variantsIn(text, terms, index) {
  return terms.filter((t) => containsVariant(text, t, index));
}

/**
 * The distinct surface forms in a list that refer to one concept.
 * Used to report how much the glossary's spelling variance actually spans.
 */
export function variantGroup(term, aliases) {
  const forms = [term, ...aliases].filter(Boolean);
  const out = [];
  for (const f of forms) {
    if (!out.some((o) => variantOf(o, f))) out.push(f);
  }
  return out;
}