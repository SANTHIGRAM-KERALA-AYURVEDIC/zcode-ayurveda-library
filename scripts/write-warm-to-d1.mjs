/**
 * Write the generated warm answers into the TEST database.
 *
 *   node scripts/write-warm-to-d1.mjs .local-trial/warm-2026-12-08.json
 *
 * Same safety rule as apply-migration-test.mjs: the target is a hardcoded
 * constant, the production id appears only in a comment as a tripwire, and there
 * is no code path that can reach it.
 *
 * The 23 answers were generated through the test site's /api/ask, so this is the
 * last step of "generate and store" — the schema (011) is applied, this fills it,
 * and the serving change in ask.ts reads it.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const ACCOUNT = 'a6ccff0a3b9454a9bca8864c20535384';
const TEST_D1 = '472586c5-30da-4c0d-9195-596bf83479d7';
const TEST_D1_NAME = 'goal-editorial-test';
const PROD_D1 = 'aac9af27-8a64-4057-94bb-9c6cedd3a697';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/write-warm-to-d1.mjs <warm.json>');
  process.exit(1);
}

const token = readFileSync(path.resolve(ROOT, '../../Cloudflare.env'), 'utf8').match(/cfat_[A-Za-z0-9]+/)?.[0];
if (!token) throw new Error('no Cloudflare token at ../../Cloudflare.env');

if (TEST_D1 === PROD_D1) {
  console.error('REFUSING: the target is the production database.');
  process.exit(1);
}

async function d1(sql, params) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${TEST_D1}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(params?.length ? { sql, params } : { sql }),
    },
  );
  const payload = await res.json();
  if (!payload.success) throw new Error(JSON.stringify(payload.errors));
  return payload.result?.[0] || {};
}

async function main() {
  const rows = JSON.parse(readFileSync(path.resolve(ROOT, file), 'utf8'));
  console.log(`\ntarget: ${TEST_D1_NAME}`);
  console.log(`rows:  ${rows.length}`);

  // Only citable rows. An answer with no [n] is refused rather than stored —
  // an answer with nothing to point at is not an answer.
  const keep = rows.filter((r) => r.ok && r.citable);
  const drop = rows.length - keep.length;
  console.log(`storing ${keep.length}, refusing ${drop}\n`);

  let written = 0;
  for (const r of keep) {
    await d1(
      `INSERT INTO ask_answers
        (zotero_key, question, answer, sources, kind, strategy, origin, status, withheld, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
      [
        r.zotero_key,
        r.question,
        r.answer,
        JSON.stringify(r.sources),
        'record',
        'evidence',
        'generated',
        'serving',
        0,
      ],
    );
    written += 1;
    console.log(`  ${String(written).padStart(2)}  ${r.zotero_key}  ${String(r.title).slice(0, 48)}`);
  }

  const count = await d1('SELECT COUNT(*) c FROM ask_answers');
  console.log(`\n${written} written. ask_answers now holds ${count.results?.[0]?.c} rows in ${TEST_D1_NAME}.`);
}

main().catch((err) => {
  console.error('write failed:', err.message);
  process.exit(1);
});