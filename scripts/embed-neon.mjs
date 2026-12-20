/**
 * Embed all records in Neon's record_vectors table using Workers AI bge-small-en-v1.5.
 *
 *   node scripts/embed-neon.mjs [--batch-size 50] [--delay-ms 100]
 *
 * Reads:
 *   ENV/Cloudflare.env — Cloudflare API token + account ID
 *   NEON_DATABASE_URL environment variable — Neon connection string
 *
 * Writes:
 *   Neon record_vectors table — one row per record with its 384-dim embedding
 *
 * Reads all records from Neon's records table, embeds each abstract using
 * Workers AI @cf/baai/bge-small-en-v1.5 (the same model that seeded the
 * original Zilliz index), and inserts the vector into Neon.
 *
 * Nothing is written to production. TEST only.
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';

const PROTO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WS_ROOT = path.join(PROTO_ROOT, '..', '..');

function readCredFile() {
  const candidates = [
    process.env.CLOUDFLARE_ENV_FILE,
    path.resolve(WS_ROOT, 'ENV/Cloudflare.env'),
    path.resolve(WS_ROOT, 'Cloudflare.env'),
  ];
  for (const f of candidates) {
    if (existsSync(f)) {
      return readFileSync(f, 'utf-8');
    }
  }
  return null;
}

const credText = readCredFile();
if (!credText) {
  console.error('Cloudflare.env not found — cannot get API token or account ID.');
  process.exit(1);
}

const tokenMatch = credText.match(/cfat_[A-Za-z0-9]+/);
const accountMatch = credText.match(/accounts\/([0-9a-f]+)/);

if (!tokenMatch || !accountMatch) {
  console.error('Cloudflare API token or account ID not found in Cloudflare.env.');
  process.exit(1);
}

const apiToken = tokenMatch[0];
const accountId = accountMatch[1];

const EMBED_MODEL = '@cf/baai/bge-small-en-v1.5';
const EMBED_URL = 'https://api.cloudflare.com/client/v4/accounts/' + accountId + '/ai/run/' + EMBED_MODEL;

/**
 * Embed multiple texts in one API call. Workers AI supports batch embedding.
 */
async function embedTexts(texts) {
  const res = await fetch(EMBED_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ text: texts }),
  });
  const payload = await res.json();
  if (!res.ok || !payload.success) {
    throw new Error('Workers AI embed failed: HTTP ' + (res.ok ? res.status : 'error') + ' ' + JSON.stringify(payload).slice(0, 200));
  }
  const data = payload.result;
  if (Array.isArray(data)) {
    return data.map(function (d) { return d; });
  }
  if (data.vector) return [data.vector];
  if (data.data) return data.data;
  throw new Error('Unexpected Workers AI response shape: ' + JSON.stringify(payload).slice(0, 200));
}

async function main() {
  // Parse --batch-size N and --delay-ms N arguments
  const args = process.argv.slice(2);
  let batchSize = 50;
  let delayMs = 100;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--batch-size') batchSize = Number(args[i + 1]);
    if (args[i] === '--delay-ms') delayMs = Number(args[i + 1]);
  }

  if (!process.env.NEON_DATABASE_URL) {
    // Fall back to ENV/NEON.env (raw connection string, never printed)
    const { readNeonUrl } = await import('./lib/read-neon-url.mjs');
    const url = readNeonUrl();
    if (!url) {
      console.error('NEON_DATABASE_URL not set and ENV/NEON.env not found.');
      process.exit(1);
    }
    process.env.NEON_DATABASE_URL = url;
  }

  // Import dynamically so we don't need @neondatabase/serverless as a dependency
  const { neon } = await import('@neondatabase/serverless');
  const sql = neon(process.env.NEON_DATABASE_URL);

  // Ensure table exists
  await sql`
    CREATE TABLE IF NOT EXISTS record_vectors (
      zotero_key TEXT PRIMARY KEY REFERENCES records(zotero_key) ON DELETE CASCADE,
      embedding vector(384) NOT NULL,
      model TEXT DEFAULT 'bge-small-en-v1.5',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // Get all records with abstracts that do not already have a vector.
  // Idempotent resume: a previous run's records are skipped, not re-embedded,
  // so a Workers AI daily-limit interruption wastes no neurons on the next run.
  const records = await sql`
    SELECT r.zotero_key, r.abstract
    FROM records r
    LEFT JOIN record_vectors rv ON rv.zotero_key = r.zotero_key
    WHERE r.abstract IS NOT NULL AND r.abstract != ''
      AND rv.zotero_key IS NULL
    ORDER BY r.zotero_key
  `;

  console.log('Found ' + records.length + ' records still needing embeddings.');

  let done = 0;
  let failed = 0;

  for (let i = 0; i < records.length; i += batchSize) {
    const batch = records.slice(i, i + batchSize);
    const texts = batch.map(function (r) { return String(r.abstract || '').slice(0, 8000); });

    try {
      const vectors = await embedTexts(texts);
      for (let j = 0; j < batch.length; j++) {
        const r = batch[j];
        const vector = vectors[j];
        const vecStr = '[' + vector.map(function (v) { return Number(v.toFixed(6)); }).join(',') + ']';
        await sql`
          INSERT INTO record_vectors (zotero_key, embedding, model, updated_at)
          VALUES (${r.zotero_key}, ${vecStr}::vector(384), 'bge-small-en-v1.5', NOW())
          ON CONFLICT (zotero_key) DO UPDATE SET
            embedding = excluded.embedding,
            model = excluded.model,
            updated_at = NOW()
        `;
        done++;
      }
    } catch (err) {
      failed += batch.length;
      console.warn('  Batch failed: ' + err.message);
    }

    console.log(
      '  Processed ' + Math.min(i + batchSize, records.length) + '/' + records.length + ' records (' + done + ' done, ' + failed + ' failed)'
    );

    // Small delay between batches to avoid rate limiting
    if (i + batchSize < records.length) {
      await new Promise(function (resolve) { setTimeout(resolve, delayMs); });
    }
  }

  console.log('\nEmbedding complete: ' + done + ' success, ' + failed + ' failed out of ' + records.length + ' records.');

  // Verify
  const countResult = await sql`SELECT COUNT(*) as count FROM record_vectors`;
  console.log('Vectors in Neon: ' + countResult[0].count);
}

main().catch((err) => {
  console.error('embed-neon failed:', err);
  process.exit(1);
});