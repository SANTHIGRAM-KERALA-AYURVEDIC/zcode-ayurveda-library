/**
 * goal-zotero-sync — keeps the library in step with Zotero, unattended.
 *
 * Until this existed, every downstream artefact depended on someone running
 * `npm run sync:zotero` by hand: the record index in R2, the Zilliz vectors, and
 * the site itself. A nightly job that only re-embeds cannot fix that — it needs
 * to pull the source too.
 *
 * Nightly (03:30 UTC, after the re-indexer at 03:00):
 *
 *   1. Fetch Zotero's delta since the last recorded library version
 *   2. Mirror the changed records into D1 (zotero_items)
 *   3. Rebuild the record index and PUT it to R2 (same object the API serves)
 *   4. Re-embed only the changed records into Zilliz
 *   5. Trigger a Cloudflare Pages rebuild so the site picks up the change
 *   6. Record the run in the audit log
 *
 * Each step is independently skippable, and a failure in one leaves the others
 * done rather than half-applied: the cursor only advances past what was fetched,
 * and the rebuild only runs on what was mirrored.
 */

export interface Env {
  AI: Ai;
  DB: D1Database;
  BUCKET: R2Bucket;
  ZILLIZ_API_KEY?: string;
  ZILLIZ_HOST?: string;
  ZILLIZ_COLLECTION?: string;
  ZOTERO_API_KEY?: string;
  ZOTERO_LIBRARY_ID?: string;
  /** Cloudflare Pages deploy hook — triggers the rebuild. Optional. */
  PAGES_DEPLOY_HOOK?: string;
  EMBED_MODEL?: string;
}

const PRIMARY_MODEL = '@cf/baai/bge-small-en-v1.5';
const EMBED_DIMENSION = 384;
const INDEX_KEY = 'search/docs.json';
const ZOTERO_BASE = 'https://api.zotero.org';
const EMBED_BATCH = 100;
const MAX_ITEMS_PER_RUN = 500;

const THEME_COLLECTIONS: { key: string; pillar: string }[] = [
  { key: 'PPPYGQCH', pillar: 'explore' },
  { key: '4KWSNPIW', pillar: 'evidence' },
  { key: 'D5G69V4B', pillar: 'innovation' },
  { key: '7C4IELLF', pillar: 'integration' },
];

const EXCLUDED_TYPES = new Set(['attachment', 'note']);

interface ZoteroItem {
  key: string;
  version: number;
  /**
   * The theme collection this item was fetched from, as a pillar slug.
   *
   * This used to be lost: fetchDelta collected items into a Map keyed by item
   * key, discarding the collection it arrived from, so the mirror write hardcoded
   * `null` on the claim that the pillar "is derived at build time". Nothing
   * derives it — and the R2 index is rebuilt from this mirror, so a null pillar
   * reaches the search index and the site. See docs/knowledge/04-traps.md.
   */
  pillar?: string;
  data: {
    itemType: string;
    title?: string;
    creators?: { creatorType?: string; firstName?: string; lastName?: string; name?: string }[];
    date?: string;
    dateAdded?: string;
    dateModified?: string;
    publicationTitle?: string;
    DOI?: string;
    url?: string;
    abstractNote?: string;
    tags?: { tag: string }[];
  };
  meta?: { createdAt?: string; updatedAt?: string };
}

/** FNV-1a 32-bit — must match zillizId() in functions/_shared/vector.ts. */
function zillizId(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function authorsOf(data: ZoteroItem['data']): string {
  return (data.creators || [])
    .filter((c) => c.creatorType === 'author' || c.creatorType === 'contributor')
    .map((c) => c.name || [c.firstName, c.lastName].filter(Boolean).join(' '))
    .filter(Boolean)
    .join(', ');
}

function yearOf(data: ZoteroItem['data']): number | null {
  const source = data.date || data.dateAdded || '';
  const m = /(\d{4})/.exec(source);
  return m ? Number(m[1]) : null;
}

async function zoteroRequest(env: Env, path: string) {
  const headers: Record<string, string> = {
    'Zotero-API-Version': '3',
    Accept: 'application/json',
    'User-Agent': 'goal-zotero-sync/1.0 (contact: info@ayurvedalibrary.org)',
  };
  if (env.ZOTERO_API_KEY) headers['Zotero-API-Key'] = env.ZOTERO_API_KEY;
  return fetch(`${ZOTERO_BASE}${path}`, { headers, signal: AbortSignal.timeout(25000) });
}

/**
 * Fetch the items changed since `since`, across the four theme collections.
 *
 * Zotero's `since` filter takes a library version, which is exactly what
 * sync_cursor records — so a run only pulls what actually changed.
 */
async function fetchDelta(env: Env, since: number): Promise<ZoteroItem[]> {
  // Keyed by item key so an item in two collections is mirrored once, but each
  // entry keeps the pillar of the collection it came from.
  const out = new Map<string, ZoteroItem>();
  let highVersion = since;

  for (const { key, pillar } of THEME_COLLECTIONS) {
    let start = 0;
    for (;;) {
      const res = await zoteroRequest(
        env,
        `/groups/${env.ZOTERO_LIBRARY_ID}/collections/${key}/items?limit=100&start=${start}` +
          `&sort=dateModified&direction=desc&since=${since}`,
      );
      if (!res.ok) throw new Error(`Zotero ${key} → HTTP ${res.status}`);
      const version = Number(res.headers.get('Last-Modified-Version') || 0);
      if (version > highVersion) highVersion = version;
      const batch = (await res.json()) as ZoteroItem[];
      if (!Array.isArray(batch) || !batch.length) break;
      for (const item of batch) {
        // Later collections win an item that appears in more than one, matching
        // scripts/sync-zotero.js, which writes one record per collection hit and
        // lets the last conflict win.
        out.set(item.key, { ...item, pillar });
      }
      if (batch.length < 100) break;
      start += 100;
    }
  }
  return [...out.values()];
}

async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const model = env.EMBED_MODEL || PRIMARY_MODEL;
  const out = (await env.AI.run(model, { text: texts })) as { data?: number[][] };
  const vectors = out?.data || [];
  for (const v of vectors) {
    if (v.length !== EMBED_DIMENSION) {
      throw new Error(`Model ${model} produced ${v.length}-dim vectors; ${EMBED_DIMENSION} required.`);
    }
  }
  return vectors;
}

async function zillizRequest(env: Env, endpoint: string, body: unknown) {
  if (!env.ZILLIZ_API_KEY || !env.ZILLIZ_HOST) throw new Error('Zilliz is not configured.');
  const res = await fetch(`${env.ZILLIZ_HOST.replace(/\/$/, '')}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ZILLIZ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await res.json()) as { code?: number; message?: string };
  if (!res.ok || (typeof payload.code === 'number' && payload.code !== 0)) {
    throw new Error(`Zilliz ${endpoint} → ${payload.message || res.status}`);
  }
  return payload;
}

/** SigV4 for one R2 PUT — the S3 API needs signing inside a Worker too. */
async function r2Put(host: string, accessKeyId: string, secretAccessKey: string, key: string, body: string) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const payloadHash = await sha256Hex(body);
  const canonicalUri = `/${'goal-assets'}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  const signingKey = await hmacChain(secretAccessKey, dateStamp);
  const signature = await hmacHex(signingKey, stringToSign);

  const res = await fetch(`https://${host}/goal-assets/${key}`, {
    method: 'PUT',
    headers: {
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      'Content-Type': 'application/json',
    },
    body,
  });
  if (!res.ok) throw new Error(`R2 PUT ${key} → HTTP ${res.status}`);
}

const enc = new TextEncoder();

/** Copy into a fresh ArrayBuffer: workers-types requires BufferSource, and a
 *  Uint8Array view over a shared buffer is not assignable to it. */
function bytes(input: string | Uint8Array): ArrayBuffer {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  const buf = new ArrayBuffer(data.byteLength);
  new Uint8Array(buf).set(data);
  return buf;
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', bytes(input));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(key: ArrayBuffer, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, bytes(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function hmacChain(secret: string, dateStamp: string): Promise<ArrayBuffer> {
  let key = await hmacRaw(`AWS4${secret}`, dateStamp);
  for (const part of ['auto', 's3', 'aws4_request']) key = await hmacRawBytes(key, part);
  return key;
}
async function hmacRaw(key: string, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const data = enc.encode(msg);
  // Copy into a fresh ArrayBuffer: workers-types requires BufferSource, and a
  // Uint8Array view is not assignable to it.
  const buf = new ArrayBuffer(data.byteLength);
  new Uint8Array(buf).set(data);
  return crypto.subtle.sign('HMAC', k, buf);
}
async function hmacRawBytes(key: ArrayBuffer, msg: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', k, enc.encode(msg));
}

async function run(env: Env): Promise<Record<string, unknown>> {
  const started = Date.now();
  if (!env.ZOTERO_API_KEY || !env.ZOTERO_LIBRARY_ID) {
    return { status: 'skipped', reason: 'Zotero credentials are not configured.' };
  }

  const cursor = await env.DB.prepare(
    `SELECT last_library_version FROM sync_cursor WHERE id = 1`,
  ).first<{ last_library_version: number }>();
  const since = cursor?.last_library_version ?? 0;

  const delta = await fetchDelta(env, since);
  if (!delta.length) {
    // Heartbeat: a no-op run is still a successful run, and the status board
    // reads last_run_at to decide whether the cron is alive. Without this, a
    // quiet week with no Zotero changes looked like a dead nightly job.
    await env.DB.prepare(
      `INSERT INTO sync_cursor (id, last_library_version, last_run_at, last_status)
       VALUES (1, ?, datetime('now'), 'ok')
       ON CONFLICT(id) DO UPDATE SET last_run_at=excluded.last_run_at, last_status='ok'`,
    ).bind(since).run();
    return { status: 'ok', reason: 'no Zotero changes since the last run', since, docs: 0 };
  }

  const changed = delta.filter((i) => !EXCLUDED_TYPES.has(i.data.itemType)).slice(0, MAX_ITEMS_PER_RUN);
  let highVersion = since;

  // 1 + 2. Mirror into D1.
  for (let i = 0; i < changed.length; i += 9) {
    const batch = changed.slice(i, i + 9);
    const placeholders = batch.map(() => '(?,?,?,?,?,?,?,?,?,?)').join(', ');
    const params = batch.flatMap((item) => {
      const d = item.data;
      return [
        item.key,
        d.title || '',
        authorsOf(d),
        yearOf(d),
        d.publicationTitle || '',
        (d.tags || []).map((t) => t.tag).join(', '),
        item.pillar ?? null, // the theme collection it was fetched from
        d.DOI || '',
        d.url || '',
        d.abstractNote || '',
      ];
    });
    await env.DB.prepare(
      `INSERT INTO zotero_items (zotero_key, title, authors, year, publication, tags, pillar, doi, url, abstract)
       VALUES ${placeholders}
       ON CONFLICT(zotero_key) DO UPDATE SET
         title=excluded.title, authors=excluded.authors, year=excluded.year,
         publication=excluded.publication, tags=excluded.tags, doi=excluded.doi,
         url=excluded.url, abstract=excluded.abstract, updated_at=datetime('now'),
         pillar=CASE WHEN excluded.pillar IS NOT NULL THEN excluded.pillar
                     ELSE zotero_items.pillar END`,
    ).bind(...params).run();
    for (const item of batch) if (item.version > highVersion) highVersion = item.version;
  }

  // 3. Rebuild the record index from the mirror and PUT it to R2.
  const rows = await env.DB.prepare(
    `SELECT zotero_key, title, authors, year, publication, tags, pillar, doi, url, abstract
       FROM zotero_items`,
  ).all<Record<string, unknown>>();
  const docs = (rows.results || []).map((r) => ({
    i: r.zotero_key as string,
    t: r.title as string,
    a: String(r.authors || '').split(', ').filter(Boolean),
    y: r.year as number | undefined,
    j: r.publication as string | undefined,
    p: r.pillar as string | undefined,
    g: String(r.tags || '').split(', ').filter(Boolean),
    d: r.doi as string | undefined,
    u: r.url as string | undefined,
    b: String(r.abstract || '').slice(0, 240),
    // The full abstract, so the rebuilt index is no poorer than the one before.
    abstract: String(r.abstract || ''),
  }));

  const indexBody = JSON.stringify({ docs });
  const account = (env as unknown as { CF_ACCOUNT_ID?: string }).CF_ACCOUNT_ID;
  const accessKeyId = (env as unknown as { R2_ACCESS_KEY_ID?: string }).R2_ACCESS_KEY_ID;
  const secretAccessKey = (env as unknown as { R2_SECRET_ACCESS_KEY?: string }).R2_SECRET_ACCESS_KEY;
  if (account && accessKeyId && secretAccessKey) {
    await r2Put(`${account}.r2.cloudflarestorage.com`, accessKeyId, secretAccessKey, INDEX_KEY, indexBody);
  }

  // 4. Re-embed the changed records into Zilliz. Best effort: the semantic
  // vector store is not in use, and a dead endpoint or an exhausted Workers AI
  // quota must not stop the library sync (it did, nightly, from 2026-12-18).
  let embedded = 0;
  let vectorNote = 'skipped';
  if (env.ZILLIZ_API_KEY && env.ZILLIZ_HOST) {
    try {
      const collection = env.ZILLIZ_COLLECTION || 'goal_semantic';
      const byKey = new Map(docs.map((d) => [d.i, d]));
      for (let i = 0; i < changed.length; i += EMBED_BATCH) {
        const batch = changed.slice(i, i + EMBED_BATCH);
        const texts = batch.map((item) => {
          const d = byKey.get(item.key);
          return [d?.t, (d?.a || []).join(', '), d?.j, (d?.b || '').slice(0, 1200)].filter(Boolean).join('\n');
        });
        const vectors = await embed(env, texts);
        const rowsOut = batch.map((item, k) => ({
          id: zillizId(item.key),
          vector: vectors[k],
          zkey: item.key,
          // Same shape as scripts/seed-zilliz.mjs. A thinner shape here would strip
          // the full abstracts that GOAL-Chat grounds its answers in.
          t: byKey.get(item.key)?.t || '',
          a: byKey.get(item.key)?.a || '',
          y: byKey.get(item.key)?.y || null,
          j: byKey.get(item.key)?.j || null,
          p: byKey.get(item.key)?.p || null,
          g: (byKey.get(item.key)?.g || []).slice(0, 8),
          b: String(byKey.get(item.key)?.b || '').slice(0, 240),
          abstract: String(byKey.get(item.key)?.abstract || ''),
        }));
        await zillizRequest(env, '/v2/vectordb/entities/upsert', { collectionName: collection, data: rowsOut });
        embedded += batch.length;
      }
      vectorNote = `${embedded} embedded`;
    } catch (err) {
      vectorNote = `failed: ${(err as Error).message}`.slice(0, 160);
    }
  }

  // 5. Advance the cursor only past what was actually fetched.
  await env.DB.prepare(
    `INSERT INTO sync_cursor (id, last_library_version, last_run_at, last_status)
     VALUES (1, ?, datetime('now'), 'ok')
     ON CONFLICT(id) DO UPDATE SET last_library_version=excluded.last_library_version,
       last_run_at=datetime('now'), last_status=excluded.last_status`,
  ).bind(highVersion).run();

  // 6. Trigger a rebuild so the site picks up the change.
  let rebuild = 'not configured';
  if (env.PAGES_DEPLOY_HOOK) {
    const res = await fetch(env.PAGES_DEPLOY_HOOK, { method: 'POST' });
    rebuild = res.ok ? 'triggered' : `HTTP ${res.status}`;
  }

  await env.DB.prepare(
    `INSERT INTO audit_log (actor, action, target, detail) VALUES ('system', 'zotero.sync', ?, ?)`,
  ).bind(INDEX_KEY, JSON.stringify({ mirrored: changed.length, embedded, vectors: vectorNote, docs: docs.length, by: 'cron' })).run();

  return {
    status: 'ok',
    since,
    libraryVersion: highVersion,
    mirrored: changed.length,
    totalDocs: docs.length,
    embedded,
    vectors: vectorNote,
    rebuild,
    ms: Date.now() - started,
  };
}

/**
 * Leave a heartbeat in the shared R2 bucket. The status board can run on a
 * different deployment with a different D1 binding than this worker, so the
 * cursor alone cannot prove the cron is alive; the bucket is shared.
 */
async function recordHeartbeat(env: Env, result: Record<string, unknown>) {
  try {
    await env.BUCKET.put(
      'status/zotero-sync.json',
      JSON.stringify({
        at: new Date().toISOString(),
        status: result.status || 'unknown',
        reason: result.reason || null,
        mirrored: result.mirrored ?? 0,
        docs: result.docs ?? 0,
      }),
      { httpMetadata: { contentType: 'application/json' } },
    );
  } catch {
    /* a heartbeat must never break the sync */
  }
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        let result: Record<string, unknown> = { status: 'failed' };
        try {
          result = await run(env);
        } catch (err) {
          result = { status: 'failed', reason: (err as Error).message };
          await env.DB.prepare(
            `INSERT INTO audit_log (actor, action, target, detail) VALUES ('system', 'zotero.sync', 'failed', ?)`,
          )
            .bind(JSON.stringify({ error: (err as Error).message }))
            .run()
            .catch(() => {});
        } finally {
          await recordHeartbeat(env, result);
        }
      })(),
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, worker: 'goal-zotero-sync' }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.pathname !== '/sync') return new Response('Not found', { status: 404 });
    if (request.method !== 'POST') return new Response('POST only', { status: 405 });

    try {
      const result = await run(env);
      await recordHeartbeat(env, result);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (err) {
      await recordHeartbeat(env, { status: 'failed', reason: (err as Error).message });
      return new Response(JSON.stringify({ status: 'failed', error: (err as Error).message }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  },
};