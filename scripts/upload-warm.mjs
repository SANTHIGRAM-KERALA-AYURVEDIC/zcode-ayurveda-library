/**
 * Upload all warm answers from XLSX to R2 as individual JSON files.
 *   node scripts/upload-warm.mjs [--concurrency N] [--limit N]
 *
 * Reads:  ENV/Cloudflare.env (R2 S3 keys)
 *   OPENCODE/Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.xlsx
 * Writes: goal-assets/answers/<zotero_key>.json  (one per record)
 * Never prints credentials.
 */
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const XLSX_PATH = path.join(ROOT, 'OPENCODE', 'Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.xlsx');
const BUCKET = 'goal-assets';
const PREFIX = 'answers/';

const args = process.argv.slice(2);
const at = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) || def : def;
};
const CONC = at('--concurrency', 8);
const LIMIT = at('--limit', 0);

function pick(pattern, envVar) {
  for (const f of [path.resolve(ROOT, 'ENV/Cloudflare.env'), path.resolve(ROOT, 'Cloudflare.env')]) {
    try {
      const m = pattern.exec(readFileSync(f, 'utf8'));
      if (m) return m[1];
    } catch {}
  }
  return process.env[envVar];
}

const creds = (() => {
  const apiKeyId = pick(/Access Key ID\s+([A-Za-z0-9]+)/, 'R2_ACCESS_KEY_ID');
  const secretKey = pick(/Secret Access Key\s+([A-Za-z0-9]+)/, 'R2_SECRET_ACCESS_KEY');
  const account = pick(/accounts\/([0-9a-f]+)/, 'CLOUDFLARE_ACCOUNT_ID');
  if (!apiKeyId || !secretKey || !account) {
    console.error('R2 credentials not found in ENV/Cloudflare.env');
    process.exit(1);
  }
  return { apiKeyId, secretKey, endpoint: `https://${account}.r2.cloudflarestorage.com` };
})();

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, msg) => createHmac('sha256', key).update(msg).digest();

function sign(method, key, payload = '') {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const host = creds.endpoint.replace(/^https:\/\//, '');
  const payloadHash = sha256(payload);
  const canonicalUri = `/${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${creds.secretKey}`, dateStamp), 'auto'), 's3'), 'aws4_request');
  const sig = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    Authorization: `AWS4-HMAC-SHA256 Credential=${creds.apiKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    'Content-Type': 'application/json',
  };
}

async function request(method, key, payload = '') {
  let res;
  try {
    res = await fetch(`${creds.endpoint}/${BUCKET}/${key}`, { method, headers: sign(method, key, payload), body: method === 'PUT' ? payload : undefined });
  } catch (err) {
    const cause = err.cause ? ` (${err.cause.code || err.cause.message || err.cause})` : '';
    throw new Error(`${method} ${key} → fetch failed${cause}`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`${method} ${key} → HTTP ${res.status} ${detail.slice(0, 200)}`);
  }
  if (method !== 'GET') await res.arrayBuffer().catch(() => {});
  return res;
}

async function uploadOne(key, payload) {
  try {
    await request('PUT', key, payload);
    return { ok: true, key };
  } catch (err) {
    return { ok: false, key, error: err.message };
  }
}

async function main() {
  console.log(`Uploading answers to ${BUCKET}/${PREFIX}`);
  console.log(`Concurrency: ${CONC}, Limit: ${LIMIT || 'unlimited'}`);

  const XLSX = await import('xlsx');
  const wb = XLSX.readFileSync(XLSX_PATH);
  const wsName = wb.SheetNames[0];
  const ws = wb.Sheets[wsName];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });

  console.log(`Sheet: ${wsName}, rows: ${rows.length}`);

  let done = 0, success = 0, failed = 0;
  const failedKeys = [];
  const queue = [];

  for (const row of rows) {
    if (LIMIT && done >= LIMIT) break;

    const key = row[0];
    const title = row[1] || '';
    const pillar = row[4] || '';
    const answer = row[30] || '';

    if (!key) continue;

    const payload = JSON.stringify({
      key,
      title: title || '',
      pillar: pillar || '',
      categories: categories || '',
      terms: '',
      question: title || '',
      answer: answer || '',
    }, null, 2);

    const rkey = `${PREFIX}${key}.json`;
    queue.push(uploadOne(rkey, payload));
    done++;

    if (queue.length >= CONC) {
      const results = await Promise.all(queue.splice(0, CONC));
      for (const r of results) {
        if (r.ok) success++;
        else { failed++; failures.push(r.error); console.error(`FAIL ${r.key}: ${r.error}`); }
      }
      process.stdout.write(`\rProcessed: ${done} | Success: ${success} | Failed: ${failed}`);
    }
  }

  if (queue.length > 0) {
    const results = await Promise.all(queue);
    for (const r of results) {
      if (r.ok) success++;
      else { failed++; failures.push(r.error); console.error(`FAIL ${r.key}: ${r.error}`); }
    }
  }

  console.log(`\n\nComplete: ${done} total | ${success} success | ${failed} failed`);
  if (failures.length > 0) {
    console.log(`\nFirst 10 failures:`);
    failures.slice(0, 10).forEach(f => console.log(`  ${f}`));
  }
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});