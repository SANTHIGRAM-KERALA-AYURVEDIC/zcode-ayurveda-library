/**
 * Export the warm answer store (Neon ask_answers, OPENCODE's 11,709 composed
 * answers) to R2 as one small categorized JSON object per record:
 *
 *   answers/<zotero_key>.json  → { key, title, pillar, categories, terms,
 *                                  question, answer }
 *
 * Why: a pinned ask served from R2 costs zero Neon compute-wake, zero Workers AI
 * neurons and zero NIM calls — the store survives every upstream outage. This is
 * the plan's Phase 5 publication ("store the answer in Neon and publish it to
 * R2"), owner-approved 2026-12-20.
 *
 *   node scripts/export-answers-to-r2.mjs [--concurrency 8] [--limit N]
 *
 * Reads:  ENV/NEON.env, ENV/Cloudflare.env (R2 S3 keys — never printed)
 * Writes: goal-assets/answers/*.json (additive; overwrites its own prefix only)
 * No hidden retries: failures are collected and reported, never swallowed.
 */

import { createHash, createHmac } from 'node:crypto';
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { readCred } from './credentials.mjs';
import { neon } from '@neondatabase/serverless';

const BUCKET = 'goal-assets';
const PREFIX = 'answers/';

const args = process.argv.slice(2);
const at = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) || dflt : dflt;
};
const CONCURRENCY = at('--concurrency', 8);
const LIMIT = at('--limit', 0);

// The shared lookup (ENV/ first) — upload-index.mjs's root-only paths predate the move.
const cfText = readCred('Cloudflare.env') || '';

const creds = (() => {
  const accessKeyId = (/Access Key ID\s+([A-Za-z0-9]+)/.exec(cfText) || [])[1];
  const secretAccessKey = (/Secret Access Key\s+([A-Za-z0-9]+)/.exec(cfText) || [])[1];
  const account = (/accounts\/([0-9a-f]+)/.exec(cfText) || [])[1];
  if (!accessKeyId || !secretAccessKey || !account) {
    console.error('R2 credentials not found in Cloudflare.env.');
    process.exit(1);
  }
  return { accessKeyId, secretAccessKey, endpoint: `https://${account}.r2.cloudflarestorage.com` };
})();

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, msg) => createHmac('sha256', key).update(msg).digest();

/** SigV4 headers for any method; R2 uses region "auto" and service "s3". */
function sign(method, key, payload) {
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
  const headers = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    'Content-Type': 'application/json',
  };
  // No hand-set Content-Length: JS string length counts UTF-16 code units while
  // the body goes out UTF-8 — the Sanskrit diacritics made it a mismatch, and a
  // short Content-Length kills the socket mid-body (UND_ERR_SOCKET). undici
  // computes the correct byte length itself.
  return headers;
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
  // Consume the body so undici releases the socket — an unconsumed response
  // poisons the pooled connection and the next fetch dies with UND_ERR_SOCKET.
  if (method !== 'GET') await res.arrayBuffer().catch(() => {});
  return res;
}

// 1. The store, joined back to the record for its categories
const sql = neon(readNeonUrl());
const q = async (t) => { const r = await sql.query(t); return Array.isArray(r) ? r : r.rows; };
// paged: the full answer set (~75 MB) exceeds Neon's 64 MB HTTP response limit
const rows = [];
const PAGE = 1500;
for (let off = 0; ; off += PAGE) {
  const page = await q(`
    SELECT a.zotero_key, a.question, a.answer,
           r.title, r.pillar, r.categories_suggested, r.semantic_goal_terms_top5
    FROM ask_answers a
    LEFT JOIN records r ON r.zotero_key = a.zotero_key
    WHERE a.status = 'serving'
    ORDER BY a.zotero_key
    LIMIT ${PAGE} OFFSET ${off}
  `);
  rows.push(...page);
  if (page.length < PAGE) break;
}
const all = LIMIT ? rows.slice(0, LIMIT) : rows;
console.log(`Exporting ${all.length} categorized answer shards to ${BUCKET}/${PREFIX}`);

// 2. Upload, CONCURRENCY at a time; failures collected, never retried silently
let done = 0;
const failed = [];
for (let i = 0; i < all.length; i += CONCURRENCY) {
  const slice = all.slice(i, i + CONCURRENCY);
  await Promise.all(slice.map(async (row) => {
    const key = `${PREFIX}${row.zotero_key}.json`;
    const payload = JSON.stringify({
      key: row.zotero_key,
      title: row.title || '',
      pillar: row.pillar || '',
      categories: row.categories_suggested || '',
      terms: row.semantic_goal_terms_top5 || '',
      question: row.question || '',
      answer: row.answer,
    });
    try {
      await request('PUT', key, payload);
      done++;
    } catch (err) {
      failed.push(err.message);
    }
  }));
  if ((i / CONCURRENCY) % 25 === 0) process.stdout.write(`  ${Math.min(i + CONCURRENCY, all.length)}/${all.length}\r`);
}
console.log(`\nUploaded: ${done}/${all.length}. Failed: ${failed.length}`);
if (failed.length) failed.slice(0, 5).forEach((f) => console.error('  ' + f));

// 3. Verify three random shards by reading them back
const samples = all.filter((_, idx) => idx % Math.max(1, Math.floor(all.length / 3)) === 0).slice(0, 3);
for (const row of samples) {
  const key = `${PREFIX}${row.zotero_key}.json`;
  try {
    const res = await request('GET', key);
    const body = JSON.parse(await res.text());
    console.log(`verified ${key} — pillar=${body.pillar || '—'}, answer ${body.answer.length} chars`);
  } catch (err) {
    console.error(`VERIFY FAILED ${key}: ${err.message}`);
    process.exitCode = 1;
  }
}
process.exit(process.exitCode || 0);
