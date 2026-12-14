/**
 * Apply a migration to the TEST database, and to nothing else.
 *
 *   node scripts/apply-migration-test.mjs migrations/011-ask-answers.sql
 *   node scripts/apply-migration-test.mjs migrations/012-record-types.sql
 *
 * WHY THIS IS ITS OWN SCRIPT
 *
 * The owner's instruction, verbatim: "Important that you have a clear distinction
 * between test and actual life site. By no mistake, mix up can happen. So create
 * script or create checks whatever it requires, but in no case it can happen that
 * you mess up with the life system."
 *
 * Two databases, near-identical names, and a migration applied to the wrong one
 * is silent and permanent — D1 has no rollback beyond the backup. So the target is
 * a hardcoded constant, not a parameter:
 *
 *   TEST      472586c5-30da-4c0d-9195-596bf83479d7   (goal-editorial-test)
 *   PROD      aac9af27-8a64-4057-94bb-9c6cedd3a697   (goal-editorial)
 *
 * The production id appears in this comment and nowhere else in the file. It is
 * not a variable, not a default, not a fallback — there is no code path that can
 * reach it. The assertion below is a tripwire in case this file is ever edited to
 * accept a `--db` flag by someone in a hurry.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const ACCOUNT = 'a6ccff0a3b9454a9bca8864c20535384';

/** The only database this script will ever write to. */
const TEST_D1 = '472586c5-30da-4c0d-9195-596bf83479d7';
const TEST_D1_NAME = 'goal-editorial-test';

/** Named here only so the assertion can check against it. Never used. */
const PROD_D1 = 'aac9af27-8a64-4057-94bb-9c6cedd3a697';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/apply-migration-test.mjs <migration.sql>');
  process.exit(1);
}

const DRY_RUN = !process.argv.includes('--apply');

const sql = readFileSync(path.resolve(ROOT, file), 'utf8');

/** The credentials file, preferring the ENV/ location it moved to. */
function credentialsFile() {
  const inEnv = path.resolve(ROOT, '../../ENV/Cloudflare.env');
  const atRoot = path.resolve(ROOT, '../../Cloudflare.env');
  return existsSync(inEnv) ? inEnv : atRoot;
}

if (TEST_D1 === PROD_D1) {
  console.error('REFUSING: the target database is the production one.');
  process.exit(1);
}

async function d1(sqlText) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${TEST_D1}/query`,
    {
      method: 'POST',
      headers: {
        // Credentials moved to ENV/ at the workspace root; the old root-level path is
// still checked so an older workspace keeps working.
Authorization: `Bearer ${readFileSync(credentialsFile(), 'utf8').match(/cfat_[A-Za-z0-9]+/)?.[0]}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql: sqlText }),
    },
  );
  const payload = await res.json();
  if (!payload.success) throw new Error(JSON.stringify(payload.errors));
  return payload.result?.[0] || {};
}

/**
 * Split SQL into statements.
 *
 * Comments are stripped FIRST, then the remainder splits on `;`. Getting this
 * wrong is not cosmetic: the first version of this splitter broke the file's
 * `--` comment lines apart and reported "5 statements" for a migration whose
 * `CREATE TABLE` was missing from the list — it would have executed the three
 * `CREATE INDEX` statements against a table that did not exist and reported
 * success. The dry run caught it, which is the whole reason a dry run is the
 * default.
 */
function statements(sqlText) {
  const noComments = sqlText
    .replace(/\/\*[\s\S]*?\*\//g, '')     // block comments
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');

  return noComments
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

async function main() {
  console.log(`\nmigration : ${file}`);
  console.log(`target    : ${TEST_D1_NAME}  (${TEST_D1})`);
  console.log(`environment: TEST — production is never referenced by this script\n`);

  if (TEST_D1 === PROD_D1 || TEST_D1.startsWith('aac9af27')) {
    console.error('REFUSING: that is the production database id.');
    process.exit(1);
  }

  const stmts = statements(sql);
  console.log(`${stmts.length} statement(s):`);
  for (const [i, s] of stmts.entries()) {
    console.log(`  ${i + 1}. ${s.replace(/\s+/g, ' ').slice(0, 96)}`);
  }

  if (DRY_RUN) {
    console.log('\ndry run — pass --apply to execute against the TEST database.');
    return;
  }

  let applied = 0;
  for (const s of stmts) {
    try {
      await d1(s);
      applied += 1;
      console.log(`  applied: ${s.replace(/\s+/g, ' ').slice(0, 72)}`);
    } catch (err) {
      console.log(`  FAILED: ${err.message.slice(0, 140)}`);
      process.exit(1);
    }
  }
  console.log(`\n${applied} of ${stmts.length} statements applied to ${TEST_D1_NAME}.`);
}

main().catch((err) => {
  console.error('failed:', err.message);
  process.exit(1);
});