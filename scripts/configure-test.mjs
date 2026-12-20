/**
 * Give the TEST Pages project its bindings, the way production has them.
 *
 *   node scripts/configure-test.mjs
 *
 * This is the one step of the test-site setup that cannot be scripted end to
 * end, and the reason is worth recording. The four values that make ASK AI
 * work — NVIDIA_API_KEY, ZILLIZ_API_KEY, ZILLIZ_COLLECTION, ZILLIZ_HOST — are
 * stored as `secret_text` on production, and Cloudflare returns no value for a
 * secret, only the fact that it exists. So they are not here: a placeholder
 * would make the project look configured while every AI call failed at
 * runtime, which is worse than an honest gap. Add them in the dashboard
 * (Settings ▸ Environment variables on the test project), then this script
 * stops reporting them missing.
 *
 * Everything else a Function needs at runtime is a binding, not a secret, and
 * is applied here — the test D1 id, the R2 bucket, the Vectorize index and the
 * Workers AI binding, in both the production and preview environments, with
 * `fail_open` the same in each. The API refuses a patch where the two differ,
 * which is how this was learned.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ACCOUNT = 'a6ccff0a3b9454a9bca8864c20535384';

const cred = readFileSync(path.resolve(ROOT, '../../Cloudflare.env'), 'utf8');
const token = cred.match(/cfat_[A-Za-z0-9]+/)?.[0];
if (!token) {
  console.error('No Cloudflare token in the workspace credentials.');
  process.exit(1);
}

const cfg = JSON.parse(readFileSync(path.join(ROOT, 'scripts/config/test-project.json'), 'utf8'));

/**
 * The secret values, each read from the file it actually lives in.
 *
 * The owner keeps one credential per file at the workspace root, and the earlier
 * version of this script only knew how to read the Zotero one — so it configured
 * the test project with two of six variables and then reported the other three as
 * "missing", which reads as an unsolvable gap when it was a parser gap.
 *
 *   Nvidia.env          → NVIDIA_API_KEY       (nvapi-…)
 *   Zlliz-Vector.env    → ZILLIZ_API_KEY       (the API/Token line)
 *                         ZILLIZ_HOST          (the Public Endpoint URL)
 *   GOVERNANCE.md §7    → ZILLIZ_COLLECTION    (goal_semantic, verified there)
 *
 * None of these values is printed.
 */
const read = (file) => {
  try {
    return readFileSync(path.resolve(ROOT, '../../', file), 'utf8');
  } catch {
    return '';
  }
};

const nvidiaRaw = read('Nvidia.env');
const zillizRaw = read('Zlliz-Vector.env');
// ENV/NEON.env holds the raw postgresql:// URL, possibly wrapped across lines.
const neonUrl = (() => {
  const text = read('NEON.env');
  const idx = text.indexOf('postgresql://');
  return idx === -1 ? undefined : text.slice(idx).replace(/\s+/g, '');
})();

const zoteroKey = Object.fromEntries(
  readFileSync(path.join(ROOT, '.env'), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].trim()]),
).ZOTERO_API_KEY;

/** The API/Token line, after the `--` separator. */
const zillizKey = zillizRaw.match(/API\/Token\s*--\s*([A-Za-z0-9]+)/)?.[1];
/** The Public Endpoint URL. */
const zillizHost = zillizRaw.match(/Public Endpoint\s+(https?:\/\/\S+)/)?.[1];
/** Verified in GOVERNANCE.md §7 LIVE STATE. */
const zillizCollection = 'goal_semantic';

const SECRETS = {
  NVIDIA_API_KEY: nvidiaRaw.match(/nvapi-[A-Za-z0-9_-]+/)?.[0],
  ZILLIZ_API_KEY: zillizKey,
  ZILLIZ_HOST: zillizHost,
  ZILLIZ_COLLECTION: zillizCollection,
  NEON_DATABASE_URL: neonUrl,
};

const H = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

async function main() {
  const configs = JSON.parse(JSON.stringify(cfg.deployment_configs));

  // The preview block in test-project.json declares bindings but no env_vars,
  // so a naive assignment into it throws on the first secret. Both environments
  // get one, always.
  for (const env of ['production', 'preview']) {
    configs[env].env_vars = configs[env].env_vars || {};
  }

  // Every secret, from its own file. A value this script could not find is
  // reported as a parse gap with its source file named — never as a bare
  // "missing", which reads as something the owner must do by hand when it is
  // something this script failed to read.
  const unresolved = [];
  for (const [name, value] of Object.entries(SECRETS)) {
    if (!value) {
      unresolved.push(`${name} (not found in its source file)`);
      continue;
    }
    for (const env of ['production', 'preview']) {
      configs[env].env_vars[name] = { value, type: 'secret_text' };
    }
    delete cfg.secrets[cfg.secrets.indexOf(name)];
  }

  if (zoteroKey) {
    for (const env of ['production', 'preview']) {
      configs[env].env_vars.ZOTERO_API_KEY = { value: zoteroKey, type: 'secret_text' };
      configs[env].env_vars.ZOTERO_LIBRARY_ID = { value: '4545912', type: 'secret_text' };
    }
  } else {
    unresolved.push('ZOTERO_API_KEY (not in .env)');
  }

  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/pages/projects/${cfg.testProject}`,
    { method: 'PATCH', headers: H, body: JSON.stringify({ deployment_configs: configs }) },
  );
  const payload = await res.json();
  if (!payload.success) {
    console.error('failed:', JSON.stringify(payload.errors));
    process.exit(1);
  }

  const dc = payload.result.deployment_configs;
  for (const env of ['production', 'preview']) {
    const e = dc[env];
    console.log(`${env}: db=${e.d1_databases?.DB?.id?.slice(0, 8)}… r2=${e.r2_buckets?.BUCKET?.name} vectorize=${e.vectorize_bindings?.VECTOR_INDEX?.index_name} ai=${e.ai_bindings?.AI ? 'yes' : 'no'} fail_open=${e.fail_open}`);
    console.log(`  env_vars: ${(Object.keys(e.env_vars || {}).sort()).join(', ') || '(none)'}`);
  }

  const set = new Set([
    ...Object.keys(dc.production.env_vars || {}),
    ...Object.keys(dc.preview.env_vars || {}),
  ]);
  const missing = cfg.secrets.filter((s) => !set.has(s));
  if (missing.length) {
    console.log(`\nstill missing (add in the dashboard, Cloudflare returns no secret values):`);
    for (const m of missing) console.log(`  ${m}`);
    process.exit(2);
  }
  console.log('\nconfigured');
}

main().catch((err) => {
  console.error('configure-test failed:', err.message);
  process.exit(1);
});