/**
 * Give the test database the same schema and contents as production.
 *
 *   node scripts/seed-test-schema.mjs
 *
 * The work lives in scripts/lib/d1-seed.mjs so the deploy path and this path
 * cannot drift; see that file for the D1 details it encodes.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const token = readFileSync(path.resolve(ROOT, '../../Cloudflare.env'), 'utf8')
  .match(/cfat_[A-Za-z0-9]+/)?.[0];
if (!token) {
  console.error('No Cloudflare token in the workspace credentials.');
  process.exit(1);
}

const { copySchema, seedFromBackup, TEST_D1 } = await import('./lib/d1-seed.mjs');

async function main() {
  await copySchema(TEST_D1, token);
  await seedFromBackup(TEST_D1, path.join(ROOT, 'backups'), token);
  console.log('test database ready');
}

main().catch((err) => {
  console.error('seed failed:', err.message);
  process.exit(1);
});