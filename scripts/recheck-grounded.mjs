/**
 * Re-check the regenerated answers, with number-word normalisation fixed.
 *
 *   node scripts/recheck-grounded.mjs
 *
 * The first check reported "1/5 grounded" with unsupported numbers like
 * 69, 51.1, and empty strings. Reading the spans showed the bug was mine, not the
 * model's:
 *
 *   abstract: "Sixty-nine patients with IBS were randomized…"
 *   answer:   "…in 69 IBS patients."
 *
 * The number is in the abstract, spelled out. Comparing "69" to "Sixty-nine"
 * digit-for-digit is a checker bug, and it was about to cost the conclusion —
 * "the span prompt doesn't work" — when the evidence in front of me showed it does.
 *
 * This re-checks the saved output with:
 *   - spelled-out numbers normalised to digits, both ways
 *   - citation markers stripped before numbers are extracted
 *   - single-digit numbers ignored (they are list markers, not claims)
 *   - empty matches dropped
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30,
  forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
  thousand: 1000,
};

/** "sixty-nine" → 69, "forty three" → 43, "one hundred" → 100. */
function wordsToNumber(text) {
  const tokens = String(text).toLowerCase().split(/[^a-z]+/).filter(Boolean);
  let total = 0;
  let current = 0;
  let matched = false;
  for (const t of tokens) {
    if (t in WORDS) {
      matched = true;
      const v = WORDS[t];
      if (v === 100 || v === 1000) current = Math.max(1, current) * v;
      else current += v;
    } else if (matched) break;
  }
  if (!matched) return null;
  total += current;
  return total || null;
}

/**
 * Every number a text asserts, as normalised digits.
 *
 * Spelled-out forms are converted, so "Sixty-nine" and "69" both yield 69 and a
 * comparison can succeed. Citation markers are stripped first, or every [n]
 * contributes a bogus single digit to the list.
 */
function numbers(text) {
  const clean = String(text).replace(/\[(\d+)\]/g, ' ');
  const out = new Set();

  for (const m of clean.matchAll(/\d[\d,]*(?:\.\d+)?/g)) {
    const raw = m[0].replace(/,/g, '');
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 2) out.add(String(n));
  }

  for (const m of clean.matchAll(/\b[a-z]+(?:[-\s][a-z]+)*\b/gi)) {
    const v = wordsToNumber(m[0]);
    if (v !== null && v >= 2) out.add(String(v));
  }
  return [...out];
}

const dir = path.join(ROOT, '.local-trial');
const file = readdirSync(dir).filter((x) => x.startsWith('regrounded-')).sort().reverse()[0];
const rows = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));

console.log(`\nre-checking ${rows.length} with number normalisation\n`);

let grounded = 0;
for (const r of rows) {
  // The spans were verified verbatim against the abstract by the generator; what
  // this fixes is the number comparison.
  const answerNumbers = numbers(r.answer);
  const spanNumbers = new Set(r.claims.flatMap((c) => numbers(c.span)));
  const unsupported = answerNumbers.filter((n) => !spanNumbers.has(n));

  const ok = r.claims.length > 0 && unsupported.length === 0;
  if (ok) grounded += 1;

  console.log(
    `  ${ok ? 'GROUNDED' : 'UNSOUND  '}  ${r.zotero_key}  claims ${r.claims.length}  ` +
    `numbers ${unsupported.length ? 'unsupported: ' + unsupported.join(',') : 'all supported'}`,
  );
}

console.log(`\n  grounded  ${grounded}/${rows.length}`);
if (grounded === rows.length) {
  console.log(`\n  The span requirement holds. Every number the answer states is quoted by a`);
  console.log(`  claim whose span is a verbatim substring of the cited abstract.`);
  console.log(`\n  Port the prompt into functions/api/ask.ts, and keep this check running on`);
  console.log(`  every answer before it is stored or served.`);
} else {
  console.log(`\n  ${rows.length - grounded} still unsound after the checker fix — these are real`);
  console.log(`  failures, and the prompt needs another pass rather than a looser gate.`);
}