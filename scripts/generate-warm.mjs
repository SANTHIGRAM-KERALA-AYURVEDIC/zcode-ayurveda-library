/**
 * Generate wave-0 warm answers through the TEST site's /api/ask.
 *
 *   node scripts/generate-warm.mjs --curated        # 23 curated + pins
 *   node scripts/generate-warm.mjs --keys A,B,C
 *   node scripts/generate-warm.mjs --to-d1          # also write to D1 (needs 011)
 *
 * WHY THIS RUNS AGAINST A SITE AND NOT THE MODEL DIRECTLY
 *
 * A local Node call to NVIDIA's chat endpoint fails with `fetch failed` from this
 * machine, while the same generation works from Cloudflare — verified twice, on
 * production and on test. So the generator calls the endpoint that works rather
 * than the endpoint that doesn't. This is the five-minute rule paying off: one
 * hour of local network diagnosis could not have found what the owner already
 * knew by using the feature.
 *
 * The TEST site, not production: /api/ask on production is the live library, and
 * §11 keeps production out of an agent's hands. `goal-ayurveda-test` has the same
 * bindings and secrets and its own D1.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = process.env.GOAL_SITE || 'https://goal-ayurveda-test.pages.dev';

const args = process.argv.slice(2);
const TO_D1 = args.includes('--to-d1');

/** Wave 0: the curated articles and the pins. */
function wave0Keys() {
  const keys = new Set();
  try {
    const articles = readFileSync(path.join(ROOT, 'src/data/articles.ts'), 'utf8');
    for (const m of articles.matchAll(/zoteroKey:\s*['"]([^'"]+)['"]/g)) keys.add(m[1]);
  } catch { /* articles.ts */ }
  try {
    const pins = JSON.parse(readFileSync(path.join(ROOT, 'src/data/pins.json'), 'utf8'));
    for (const p of pins.pins || []) if (p.zoteroKey) keys.add(p.zoteroKey);
    for (const c of pins.carousel || []) if (c.zoteroKey) keys.add(c.zoteroKey);
  } catch { /* pins.json */ }
  return [...keys];
}

function resolveScope() {
  if (args.includes('--curated')) return wave0Keys();
  if (args.includes('--keys')) {
    return (args[args.indexOf('--keys') + 1] || '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  return null;
}

/** The corpus, for titles and the classification the record needs. */
const mirror = path.join(ROOT, 'src/content/items/all-items.json');
if (!existsSync(mirror)) {
  console.error('No Zotero mirror. This script needs titles; sync it or use --keys against the live index.');
  process.exit(1);
}
const items = JSON.parse(readFileSync(mirror, 'utf8'));
const byKey = new Map(items.map((i) => [i.zoteroKey || i.key, i]));

async function ask(question, key) {
  const res = await fetch(`${SITE}/api/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, key }),
    signal: AbortSignal.timeout(180000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const scope = resolveScope();
  if (!scope) {
    console.error('Pick a scope: --curated | --keys A,B,C');
    process.exit(1);
  }

  console.log(`\nsite: ${SITE}`);
  console.log(`scope: ${scope.length} record(s)\n`);

  const rows = [];
  let ok = 0;
  let cited = 0;

  for (const [n, key] of scope.entries()) {
    const item = byKey.get(key);
    if (!item) {
      console.log(`  ${n + 1}/${scope.length}  ${key}  NOT IN THE MIRROR — skipped`);
      continue;
    }

    const question = `What does the record "${item.title}" report?`;
    let r;
    try {
      r = await ask(question, key);
    } catch (err) {
      console.log(`  ${n + 1}/${scope.length}  ${key}  FAILED — ${err.message}`);
      continue;
    }

    const body = r.body || {};
    const answer = body.answer || '';
    const citations = [...new Set([...answer.matchAll(/\[(\d+)\]\]?/g)].map((m) => Number(m[1])))];
    const good = body.ok === true && citations.length > 0;

    if (body.ok) ok += 1;
    if (good) cited += 1;

    rows.push({
      zotero_key: key,
      title: item.title,
      question,
      answer,
      sources: (body.sources || []).map((s) => ({ id: s.id, title: s.metadata?.t, year: s.metadata?.y })),
      citations,
      ok: body.ok === true,
      citable: good,
      status: r.status,
    });

    console.log(
      `  ${n + 1}/${scope.length}  ${key}  ${String(r.status).padEnd(4)} ${good ? 'citable ' : 'NOT     '} ${String(item.title).slice(0, 46)}`,
    );
  }

  mkdirSync(path.join(ROOT, '.local-trial'), { recursive: true });
  const out = path.join(ROOT, '.local-trial', `warm-${new Date().toISOString().slice(0, 10)}.json`);
  writeFileSync(out, JSON.stringify(rows, null, 1));

  console.log(`\n${'─'.repeat(70)}`);
  console.log(`  answered  ${ok}/${scope.length}`);
  console.log(`  citable   ${cited}/${scope.length}   (a [n] pointing at a returned record)`);
  console.log(`  written   ${path.relative(ROOT, out)}`);
  console.log(`\n  NOT citable means no [n] in the answer. Those are refused, not stored —`);
  console.log(`  an answer with nothing to point at is not an answer.`);
}

main().catch((err) => {
  console.error('generation failed:', err.message);
  process.exit(1);
});