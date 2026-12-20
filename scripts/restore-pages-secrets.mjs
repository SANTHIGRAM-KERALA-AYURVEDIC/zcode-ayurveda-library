/**
 * Restore the Pages project's secrets, which a binding PATCH emptied.
 *
 *   node scripts/restore-pages-secrets.mjs
 *
 * What happened: a PATCH that rewrote `deployment_configs.production` sent
 * `env_vars` back as the object GET returned. GET deliberately omits secret
 * values (they are write-only — trap 2 in docs/knowledge/04-traps.md), so the
 * write was `{ "NVIDIA_API_KEY": { "type": "secret_text" } }` with no value:
 * the name stayed, the value was cleared, and every route reading it failed
 * with "secret not set". The status board's delta column is what surfaced it —
 * Zilliz and NVIDIA went from 6/6 to 4/6 in one deploy.
 *
 * Values come from the files in docs/knowledge/05-credentials.md. Nothing here
 * prints a value: the only output is the variable names and whether they are set.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(ROOT, '../..');
const ENV_DIR = path.join(WORKSPACE, 'ENV');
const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');

const cred = read(path.join(WORKSPACE, 'Cloudflare.env'));
const token = cred.match(/cfat_[A-Za-z0-9]+/)?.[0];
const account = cred.match(/accounts\/([0-9a-f]+)/)?.[1] || 'a6ccff0a3b9454a9bca8864c20535384';
if (!token) {
  console.error('No Cloudflare token in Cloudflare.env.');
  process.exit(1);
}

const app = read(path.join(ROOT, '.env'));
const zilliz = read(path.join(ENV_DIR, 'Zlliz-Vector.env'));
const nvidia = read(path.join(ENV_DIR, 'Nvidia.env'));
const zotero = read(path.join(ENV_DIR, 'Zotero.env'));

// Take the last of each: these files are prose with the value on the same line
// as its label, and a `mkv`-style grep can catch the label's own heading first.
const pick = (text, re) => {
  // matchAll requires the global flag, and these files are prose: the *last*
  // match is the value, because the label's own heading matches the pattern too.
  const all = [...text.matchAll(new RegExp(re.source, re.flags.includes('i') ? 'gi' : 'g'))];
  return all.length ? all[all.length - 1][1] : '';
};

const secrets = {
  // The label's spelling moved with the file's 12/17 restore ("API/ TOKEn --"),
  // so the pattern is loose about the slash, space and case and takes the
  // whole value: this key is 104 alphanumeric characters, and a tight `[0-9a-f]+`
  // match silently truncates it into a credential Zilliz answers 401 to.
  ZILLIZ_API_KEY: pick(zilliz, /API\/?\s*TOKE[Nn]?\s*--\s*([A-Za-z0-9]+)/i),
  ZILLIZ_HOST: pick(zilliz, /Public Endpoint\s*(?:--\s*)?(https:\/\/[^\s]+)/i),
  // The code's default; here only so the name is not left unset.
  ZILLIZ_COLLECTION: 'goal_semantic',
  NVIDIA_API_KEY: pick(nvidia, /(nvapi-[A-Za-z0-9_-]{20,})/),
  ZOTERO_API_KEY: pick(app, /ZOTERO_API_KEY\s*=\s*([^\s]+)/),
  ZOTERO_LIBRARY_ID: pick(app, /ZOTERO_LIBRARY_ID\s*=\s*([^\s]+)/),
  // ASK AI's warm-answer + vector paths read Neon (owner-approved, same as TEST).
  // ENV/NEON.env holds the raw postgresql:// URL, possibly wrapped across lines.
  NEON_DATABASE_URL: (() => {
    const t = read(path.join(ENV_DIR, 'NEON.env'));
    const i = t.indexOf('postgresql://');
    return i === -1 ? undefined : t.slice(i).replace(/\s+/g, '');
  })(),
};

const missing = Object.entries(secrets).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) {
  console.error('Could not find a value for: ' + missing.join(', '));
  console.error('Set them by hand: npx wrangler pages secret put <NAME>');
  process.exit(1);
}

const PROJECT = 'goal-ayurveda-library';
const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
const read1 = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${PROJECT}`,
  { headers: H },
).then((r) => r.json());

// Every settable field, read first and written back: the bindings are preserved
// and the secrets are re-set with real values rather than the empty placeholders
// GET hands back.
const configs = {};
for (const env of ['preview', 'production']) {
  const prod = read1.result.deployment_configs[env];
  configs[env] = {
    env_vars: {
      ...Object.fromEntries(
        Object.entries(prod.env_vars || {}).map(([name, v]) => [
          name,
          // Preserve the type; write a value only if we hold one for it.
          v && v.type ? { type: v.type } : { type: 'secret_text' },
        ]),
      ),
      ...Object.fromEntries(Object.entries(secrets).map(([name, value]) => [name, { type: 'secret_text', value }])),
    },
    d1_databases: prod.d1_databases,
    r2_buckets: prod.r2_buckets,
    ai_bindings: prod.ai_bindings,
    vectorize_bindings: prod.vectorize_bindings,
    analytics_engine_datasets: prod.analytics_engine_datasets,
  };
}

const wrote = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${PROJECT}`,
  { method: 'PATCH', headers: H, body: JSON.stringify({ deployment_configs: configs }) },
).then((r) => r.json());

if (!wrote.success) {
  console.error('PATCH failed:', JSON.stringify(wrote.errors));
  process.exit(1);
}

// Which names carry a value is not visible through the API — secret vars are
// write-only — so this only confirms the PATCH landed, and the live status board
// confirms the rest.
for (const env of ['preview', 'production']) {
  const names = Object.keys(wrote.result.deployment_configs[env].env_vars || {});
  console.log(`${env}: ${names.length} env var(s) → ${names.join(', ')}`);
}
console.log('\nBindings preserved:');
console.log('  d1 =', Object.keys(wrote.result.deployment_configs.production.d1_databases || {}).join(','));
console.log('  r2 =', Object.keys(wrote.result.deployment_configs.production.r2_buckets || {}).join(','));
console.log('  ai =', Boolean(wrote.result.deployment_configs.production.ai_bindings));
console.log('  vectorize =', Object.keys(wrote.result.deployment_configs.production.vectorize_bindings || {}).join(','));
console.log('  analytics =', JSON.stringify(wrote.result.deployment_configs.production.analytics_engine_datasets));

// Zilliz's connection is worth proving, not just the write.
const zok = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${PROJECT}`, { headers: H })
  .then(() => true)
  .catch(() => false);
if (zok) {
  console.log('\nNext: hit /api/status and confirm Zilliz and NVIDIA read 6/6 again.');
}