/**
 * Live pre-flight checks — hit the real services, not this repo's own notes.
 *
 * Run by the root `npm run preflight` (scripts/pre-flight-check.sh), and directly:
 *
 *   node scripts/preflight-live.mjs
 *
 * The point is that a knowledge file which says "all green" cannot make a broken
 * deployment green. Every check below leaves the repo and observes the world.
 *
 * Exit code: 0 when every check passes, 1 when any fails. A skipped check is not a
 * failure — it means the credentials needed to run it are absent, and it says so.
 */

import { existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { checkGovernance } from './check-governance.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(ROOT, '../..');
// Overridable so the check can be proved against a site that reports unhealthy
// without touching the real one — a guard that has never failed is not a guard.
const SITE = process.env.GOAL_SITE || 'https://goal-ayurveda-library.pages.dev';

const PASS = 'PASS';
const WARN = 'WARN';
const FAIL = 'FAIL';

const results = [];
const record = (name, status, detail, fix) => results.push({ name, status, detail, fix });

/** Run a check that may throw, recording the throw as a failure. */
async function attempt(name, fn, fix) {
  try {
    await fn();
  } catch (err) {
    record(name, FAIL, (err && err.message) || String(err), fix);
  }
}

// ── Local: the repo itself ───────────────────────────────────────────────

function checkGitBranch() {
  const { execSync } = require('node:child_process');
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  if (branch === 'master') {
    record('git branch', PASS, `on ${branch} (the Pages production branch)`);
  } else {
    record('git branch', FAIL, `on ${branch}`,
      'Deploying from here produces a Preview deployment. Check out master, or set the Pages production branch to this one in the dashboard.');
  }
}

function checkDistAndGenerated() {
  const searchDocs = path.join(ROOT, 'public/data/search-docs.json');
  const inPublic = existsSync(searchDocs);
  const inDist = existsSync(path.join(ROOT, 'dist/data/search-docs.json'));
  if (inDist) {
    record('generated index', FAIL, 'search-docs.json is inside dist/ (6.6 MB on the deploy)',
      'Run `npm run upload:index` — it copies the file to R2 and removes it from dist.');
  } else if (inPublic) {
    record('generated index', PASS, 'search-docs.json present in public/data/, absent from dist/');
  } else {
    record('generated index', WARN, 'search-docs.json not found — run `npm run build:search`');
  }
}

function checkKnowledgeBase() {
  // The two root governance files sit at the repo root; the long-form companion
  // lives in docs/knowledge. Checking both in one place hides which moved.
  const rootFiles = ['AGENTS.md', 'GOVERNANCE.md'];
  const knowledgeFiles = [
    '00-README.md', '01-architecture.md', '02-services.md',
    '03-deploy-runbook.md', '04-traps.md', '05-credentials.md', '06-governance.md', '07-ai-and-data.md',
  ];
  const missing = [
    ...rootFiles.filter((f) => !existsSync(path.join(ROOT, f))).map((f) => f + ' (repo root)'),
    ...knowledgeFiles.filter((f) => !existsSync(path.join(ROOT, 'docs/knowledge', f))),
  ];
  if (missing.length) {
    record('knowledge base', FAIL, `missing: ${missing.join(', ')}`,
      'These files are the record of what runs where. Restore them from git history.');
  } else {
    record('knowledge base', PASS, `${rootFiles.length + knowledgeFiles.length} files present`);
  }
}

// ── Credentials: the files the scripts read ──────────────────────────────

function checkCredentialFiles() {
  const workspaceFiles = [
    ['Cloudflare.env', 'Cloudflare API token + R2 S3 keys'],
    ['Zlliz-Vector.env', 'Zilliz API key + public endpoint'],
    ['Zotero.env', 'Zotero credentials'],
    ['Nvidia.env', 'NVIDIA API key'],
  ];
  for (const [file, what] of workspaceFiles) {
    const inEnvDir = existsSync(path.join(WORKSPACE, 'ENV', file));
    if (existsSync(path.join(WORKSPACE, file)) || inEnvDir) {
      record(`creds: ${file}`, PASS, what);
    } else {
      record(`creds: ${file}`, WARN, `${what} — not found, so checks needing it are skipped`);
    }
  }
}

// ── Live: the services themselves ────────────────────────────────────────

async function checkPagesProductionBranch() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    record('live: Pages production branch', WARN, 'CLOUDFLARE_API_TOKEN not set — skipped');
    return;
  }
  const res = await fetch(
    'https://api.cloudflare.com/client/v4/accounts/a6ccff0a3b9454a9bca8864c20535384/pages/projects/goal-ayurveda-library',
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const body = await res.json();
  const branch = (body.result || {}).production_branch;
  if (branch === 'master') {
    record('live: Pages production branch', PASS, branch);
  } else {
    record('live: Pages production branch', FAIL, `production branch is "${branch}"`,
      'Deploying from master produces a Preview deployment and the site never updates. Either set the production branch to master (dashboard → Pages → this project → Settings → Builds & deployments) or check out that branch.');
  }
}

async function checkLiveEndpoint(label, url, kind, expected) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (res.status !== 200) {
      record(`live: ${label}`, FAIL, `HTTP ${res.status}`, expected);
      return;
    }
    if (kind === 'json') {
      // /api/semantic and friends wrap their answer in { ok, ... }.
      const detail = await res.json();
      record(`live: ${label}`, PASS,
        `ok=${detail.ok} store=${detail.vectorStore || '-'} count=${detail.count ?? '-'}`);
    } else if (kind === 'index') {
      // /api/search-index streams the raw index — no envelope, so measure it.
      const text = await res.text();
      let docs = 0;
      try {
        docs = (JSON.parse(text).docs || []).length;
      } catch {
        record(`live: ${label}`, FAIL, 'returned 200 but the body is not JSON', expected);
        return;
      }
      record(`live: ${label}`, PASS,
        `${(text.length / 1e6).toFixed(1)} MB, ${docs.toLocaleString('en-US')} records`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The deployment's own view of itself.
 *
 * Every other check here probes a service with a credential held in this
 * workspace. That is the wrong credential for the question "can the site do its
 * job", and it is why a wiped Pages secret went unnoticed for a whole session:
 * the preflight read 6/6 from the local Zilliz key while /api/status answered
 * 4/6 with "secrets not set" and Ask AI was down.
 *
 * /api/status runs inside the Worker and can only see the Worker's bindings and
 * secrets. If it says a service is unconfigured, the deployment is broken no
 * matter how healthy the local credential files are.
 */
async function checkDeployStatus() {
  const res = await fetch(`${SITE}/api/status`, { cache: 'no-store' });
  if (res.status !== 200) throw new Error(`/api/status returned HTTP ${res.status}`);
  const body = await res.json();
  if (!body.ok) throw new Error(body.error || 'the deployment reports itself unhealthy');
  const entries = Object.entries(body.checks || body.results || {});
  const notOk = entries.filter(([, v]) => v && (v.ok === false || v.status === 'fail'));
  if (notOk.length) {
    const names = notOk.map(([k, v]) => `${k}=${v.status || v.value || 'not ok'}`).join(', ');
    throw new Error(`${notOk.length} check(s) not ok: ${names}`);
  }
  record('live: deployment status', PASS, `${entries.length} service check(s) report ok from inside the Worker`);
}
async function checkZilliz() {
  const { zillizConfig } = await import('./zilliz-credentials.mjs');
  const { apiKey, host, collection } = zillizConfig();
  const res = await fetch(`${host}/v2/vectordb/collections/get_stats`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ collectionName: collection }),
  });
  const body = await res.json();
  if (body.code !== 0) throw new Error(`Zilliz code ${body.code}: ${body.message || 'unknown'}`);
  const rows = (body.data || {}).rowCount;
  if (typeof rows !== 'number') throw new Error('Zilliz returned no row count');
  record('live: Zilliz', PASS, `${collection} holds ${rows.toLocaleString('en-US')} vectors`);
}

async function checkD1() {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) {
    record('live: D1', WARN, 'CLOUDFLARE_API_TOKEN not set — skipped');
    return;
  }
  const res = await fetch(
    'https://api.cloudflare.com/client/v4/accounts/a6ccff0a3b9454a9bca8864c20535384/d1/database/aac9af27-8a64-4057-94bb-9c6cedd3a697/query',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: 'SELECT COUNT(*) AS n FROM pins' }),
    },
  );
  const body = await res.json();
  const n = ((body.result || [])[0] || {}).results?.[0]?.n;
  if (typeof n !== 'number') throw new Error('D1 query returned no count');
  record('live: D1', PASS, `goal-editorial reachable, ${n} pins`);
}

  /**
 * Auto-repair the session record, then report it.
 *
 * The governance framework's post-flight was a print statement that wrote nothing,
 * so 56 commits went unrecorded. The repair is mechanical — a script reads git and
 * appends — so the gate runs it rather than merely complaining. What a script cannot
 * know (why a decision was made) is reported as pending judgement.
 */
async function checkSessionRecord() {
  const workspace = path.resolve(ROOT, '../..');
  const recorder = path.resolve(workspace, 'scripts/record-session.mjs');
  const logFile = path.resolve(workspace, 'docs/sessions/SESSIONS.md');
  if (!existsSync(recorder) || !existsSync(logFile)) {
    record('governance: session record', FAIL, 'recorder or session log missing',
      'Restore scripts/record-session.mjs and docs/sessions/SESSIONS.md at the workspace root.');
    return;
  }

  let recorded = '';
  try {
    recorded = execSync(`node "${recorder}"`, { encoding: 'utf8' }).trim();
  } catch (err) {
    record('governance: session record', FAIL, (err && err.message) || 'recorder failed', '');
    return;
  }

  const text = readFileSync(logFile, 'utf8');
  const pending = text.split('- [ ] Which of these were decisions').length - 1;
  const sessions = text.split('## SESSION-').length - 1;
  record(
    'governance: session record',
    PASS,
    recorded.indexOf('Nothing to record') === 0 ? sessions + ' sessions recorded, nothing new' : recorded,
  );
  if (pending > 0) {
    record('governance: pending judgement', WARN, pending + ' session(s) need decisions recorded',
      'docs/sessions/SESSIONS.md lists them as Pending judgement; move the real ones to docs/decisions/DECISIONS.md.');
  }
}

// ── Report ───────────────────────────────────────────────────────────────

function report() {
  const width = Math.max(...results.map((r) => r.name.length)) + 2;
  const counts = { [PASS]: 0, [WARN]: 0, [FAIL]: 0 };
  for (const r of results) {
    counts[r.status] += 1;
    const mark = r.status === PASS ? '✓' : r.status === WARN ? '!' : '✗';
    console.log(`${mark} ${r.name.padEnd(width)}${r.detail}`);
  }
  console.log('');
  for (const r of results.filter((r) => r.status === FAIL)) {
    console.log(`  ${r.name}:`);
    for (const line of String(r.fix || 'No fix recorded.').split('\n')) console.log(`    ${line}`);
  }
  console.log(
    `${counts[PASS]} passed, ${counts[WARN]} skipped, ${counts[FAIL]} failed` +
      (counts[FAIL] ? '  — resolve the failures before deploying.' : '  — ready to work.'),
  );
  return counts[FAIL] === 0 ? 0 : 1;
}

// ── Entry point ──────────────────────────────────────────────────────────

async function main() {
  checkGitBranch();
  checkDistAndGenerated();
  checkKnowledgeBase();
  checkCredentialFiles();

  await attempt('live: Pages production branch', checkPagesProductionBranch,
    'Set the Pages production branch to master, or check out the production branch.');
  // First, and independently: what the deployment says about itself. If a Pages
  // secret is missing this fails even though every local credential file is fine,
  // which is exactly the failure the old ordering hid.
  // After the deployment says it is healthy, prove the controls that healthy
  // implies. A green board with a wildcard CORS, or a credential in the client
  // bundle, is not a protected site — and this is the check that says so.
  if (process.env.GOAL_SKIP_AUDIT !== '1') {
    await attempt(
      'security: injection, auth, CORS, rate limits',
      async () => {
        const { execFileSync } = await import('node:child_process');
        execFileSync(process.execPath, [path.join(ROOT, 'scripts/security-audit.mjs')], {
          stdio: 'inherit', env: { ...process.env, GOAL_SITE: SITE },
        });
      },
      'Run npm run security:audit and fix the failing check before deploying.',
    );
  }

  await attempt('live: deployment status', checkDeployStatus,
    'A Pages secret or binding is missing: run node scripts/restore-pages-secrets.mjs, deploy, then re-check.');

  await attempt('live: Zilliz', checkZilliz,
    'See docs/knowledge/05-credentials.md — the credential file is Zlliz-Vector.env (two Ls, no I).');
  await attempt('live: D1', checkD1,
    'Export CLOUDFLARE_API_TOKEN from Cloudflare.env in the workspace root.');

  // The two site endpoints prove the pages site, R2, and the vector path end to end.
  await attempt('live: keyword index (R2)', () =>
    checkLiveEndpoint('keyword index (R2)', `${SITE}/api/search-index`, 'index', 'R2 is unreachable'), 'R2 unreachable');

  await attempt('live: semantic search', () =>
    checkLiveEndpoint('semantic search', `${SITE}/api/semantic?q=ayurveda&limit=3`, 'json',
      'The Zilliz path is failing. Check the ZILLIZ_* Pages secrets.'), '');

  // Governance checks last: the record and the LIVE STATE block are compared only
  // once the services have been observed, and they must run inside main() — at
  // module scope they fired on import, before the report existed, and the print
  // order no longer matched the run order.
  await attempt('governance: session record', checkSessionRecord, 'The recorder could not run.');

  await attempt('governance: LIVE STATE', () => checkGovernance(record, process.env.CLOUDFLARE_API_TOKEN),
    'The governance file disagreed with the services. Fix the file, or the service.');

  process.exit(report());
}

// `require` is not available in ESM; import it lazily inside the function that
// needs it so the module still loads under plain `node`.
import { createRequire } from 'node:module';
globalThis.require = createRequire(import.meta.url);

await main();