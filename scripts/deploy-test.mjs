/**
 * Deploy to TEST, not production.
 *
 *   node scripts/deploy-test.mjs
 *
 * The rule this encodes, from 2026-12-08: a change is backed up, verified on
 * local, then deployed to test — and only on an explicit approval does it reach
 * production. The disaster that produced the rule was a change to ASK AI that
 * went straight to production, made answers slower and worse, and took two hours
 * of one-file-at-a-time editing to undo, because there was nothing to go back to.
 *
 * Test has its own D1 database (`goal-editorial-test`) and its own Pages project
 * (`goal-ayurveda-test`), seeded from the latest backup, so what runs there is
 * the real thing without being the real thing. Production is untouched: this
 * script never names it.
 */

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_PROJECT = 'goal-ayurveda-test';

// `--reseed` opts in to re-seeding the test D1 from the newest backup.
// Without it, the test deploy leaves the existing test database alone —
// no full re-seed, no D1 write-spike from the deploy itself.
const reseed = process.argv.includes('--reseed');

const cred = readFileSync(path.resolve(ROOT, '../../Cloudflare.env'), 'utf8');
const token = cred.match(/cfat_[A-Za-z0-9]+/)?.[0];
if (!token) {
  console.error('No Cloudflare token in the workspace credentials.');
  process.exit(1);
}

const { copySchema, seedFromBackup, TEST_D1 } = await import('./lib/d1-seed.mjs');

async function main() {
  // 1. Local build, verified by the checks the pre-commit hook already runs.
  console.log('== building locally');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });

  // 2. Test D1 — seeded only when `--reseed` is passed. Normal deploys leave the
  // existing test database alone (no full re-seed, no D1 write-spike from deploy).
  if (reseed) {
    await copySchema(TEST_D1, token);
    await seedFromBackup(TEST_D1, path.join(ROOT, 'backups'), token);
  } else {
    console.log('--reseed not passed — test database left as-is');
  }

  // 3. Deploy to the test project only.
  console.log('== deploying to', TEST_PROJECT);
  execSync(
    `npx wrangler pages deploy dist --project-name ${TEST_PROJECT} --commit-dirty=true`,
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, CLOUDFLARE_API_TOKEN: token } },
  );
  console.log(`\ntest site: https://${TEST_PROJECT}.pages.dev`);
  console.log('When this is approved, production is a separate, deliberate step.');
}

main().catch((err) => {
  console.error('deploy-test failed:', err.message);
  process.exit(1);
});