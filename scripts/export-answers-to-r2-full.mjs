/**
 * Upload ALL warm answers from XLSX to R2 as individual JSON files.
 * Replaces existing records and inserts new ones.
 *
 *   node scripts/export-answers-to-r2-full.mjs [--concurrency N] [--limit N]
 *
 * Reads:  ENV/Cloudflare.env (R2 S3 keys)
 *   OPENCODE/Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.xlsx (the XLSX)
 * Writes: goal-assets/answers/<zotero_key>.json  (one per record)
 *
 * Never prints credentials.
 */

import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUCKET = 'goal-assets';
const PREFIX = 'answers/';
const XLSX_PATH = path.join(ROOT, '..', '..', '..', 'OPENCODE', 'Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.xlsx');

const args = process.argv.slice(2);
const at = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) || dflt : dflt;
};
const CONCURRENCY = at('--concurrency', 8);
const LIMIT = at('--limit', 0); // 0 = no limit

function pick(pattern, envVar) {
  for (const file of [path.resolve(ROOT, '../../Cloudflare.env'), path.resolve(ROOT, '../Cloudflare.env'), path.resolve(ROOT, '../../ENV/Cloudflare.env'), path.resolve(ROOT, '../ENV/Cloudflare.env')]) {
    try {
      const m = pattern.exec(readFileSync(file, 'utf8'));
      if (m) return m[1];
    } catch {
      /* try the next */
    }
  }
  return process.env[envVar];
}

const creds = (() => {
  const accessKeyId = pick(/Access Key ID\s+([A-Za-z0-9]+)/, 'R2_ACCESS_KEY_ID');
  const secretAccessKey = pick(/Secret Access Key\s+([A-Za-z0-9]+)/, 'R2_SECRET_ACCESS_KEY');
  const account = pick(/accounts\/([0-9a-f]+)/, 'CLOUDFLARE_ACCOUNT_ID');
  if (!accessKeyId || !secretAccessKey || !account) {
    console.error('R2 credentials not found in Cloudflare.env.');
    process.exit(1);
  }
  return { accessKeyId, secretAccessKey, endpoint: `https://${account}.r2.cloudflarestorage.com` };
})();

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, msg) => createHmac('sha256', key).update(msg).digest();

function sign(method, key, payload = '') {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const host = creds.endpoint.replace(/^https:\/\//, '');
  const payloadHash = sha256Hex(payload);
  const canonicalUri = `/${BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${creds.secretAccessKey}`, dateStamp), 'auto'), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    Authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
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
  console.log(`Concurrency: ${CONCURRENCY}, Limit: ${LIMIT || 'unlimited'}`);

  const XLSX = await import('xlsx');
  const wb = XLSX.readFileSync(XLSX_PATH);
  const wsName = wb.SheetNames[0];
  const ws = wb.Sheets[wsName];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });

  console.log(`Sheet: ${wsName}, rows: ${rows.length}`);

  let count = 0;
  let success = 0;
  let failed = 0;
  const failures = [];

  const queue = [];
  const CONC = CONCURRENCY;

  for (const row of rows) {
    if (LIMIT && count >= LIMIT) break;

    const zoteroKey = row[0];
    const title = row[1] || '';
    const pillar = row[4] || '';
    const categories = row[9] || ''; // Authors column
    const answer = row[30] || ''; // ASK_AI_Answer column

    if (!zoteroKey) continue;

    const payload = JSON.stringify({
      key: zoteroKey,
      title: title || '',
      pillar: pillar || '',
      categories: categories || '',
      terms: '',
      question: title || '',
      answer: answer || '',
    }, null, 2);

    const key = `${PREFIX}${zoteroKey}.json`;
    queue.push(uploadOne(key, payload));
    count++;

    if (queue.length >= CONC) {
      const results = await Promise.all(queue.splice(0, CONC));
      for (const r of results) {
        if (r.ok) success++;
        else { failed++; failures.push(r.error); console.error(`FAIL ${r.key}: ${r.error}`); }
      }
      process.stdout.write(`\rProcessed: ${count} | Success: ${success} | Failed: ${failed}`);
    }
  }

  if (queue.length > 0) {
    const results = await Promise.all(queue);
    for (const r of results) {
      if (r.ok) success++;
      else { failed++; failures.push(r.error); console.error(`FAIL ${r.key}: ${r.error}`); }
    }
  }

  console.log(`\n\nComplete: ${count} total | ${success} success | ${failed} failed`);
  if (failures.length > 0) {
    console.log(`\nFirst 10 failures:`);
    failures.slice(0, 10).forEach(f => console.log(`  ${f}`));
  }
}

main().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});