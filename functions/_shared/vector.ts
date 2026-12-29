/**
 * Vector store abstraction.
 *
 * The library holds ~11,400 records and rising. Cloudflare Vectorize's free tier
 * caps an index at 5 million dimensions; at 11,399 × 384 that is 4.4M — close
 * enough that the next Zotero sync would break it. Zilliz Cloud has no such
 * dimension ceiling on its free tier, so it is the preferred store and Vectorize
 * remains as a fail-over.
 *
 * The interface is deliberately small — upsert and query. Whether a key is
 * already indexed is NOT a question the store answers cheaply, so the nightly
 * worker keeps that bookkeeping in D1 (`vector_items`), which is one query.
 *
 *   VECTOR_PROVIDER=zilliz    → ZILLIZ_API_KEY + ZILLIZ_HOST + ZILLIZ_COLLECTION
 *   VECTOR_PROVIDER=vectorize → the Cloudflare binding (also the fall_back)
 *
 * Both stores must be seeded with the same embedding model, or scores are not
 * comparable. The model is EMBED_MODEL in _shared/embed.ts.
 */

export const EMBED_DIMENSION = 384;
export const METRIC = 'cosine' as const;

/** The Vectorize binding caps topK at 20 per query; Zilliz has no such limit. */
export const MAX_TOP_K_VECTORIZE = 20;

import { neonClient } from './neon';

export interface VectorRecord {
  /** The Zotero key — the stable id everything else joins on. */
  id: string;
  values: number[];
  metadata: Record<string, unknown>;
  model?: string;
}

export interface VectorMatch {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface VectorStore {
  readonly provider: 'zilliz' | 'vectorize' | 'neon';
  /** Highest topK a single query may request. */
  readonly maxTopK: number;
  /** Most keys one getByKey call may fetch — Vectorize caps it at 20. */
  readonly maxByIds: number;
  upsert(records: VectorRecord[]): Promise<void>;
  query(vector: number[], topK: number, filter?: Record<string, string>): Promise<VectorMatch[]>;
  /**
   * Fetch records by exact Zotero key, with no embedding involved.
   *
   * This exists because a card's ASK AI button must answer about *that* card:
   * semantic search on a title retrieves papers about the same subject — a query
   * for "A glimpse of Ayurveda – The forgotten history…" returns six other
   * history-of-Ayurveda papers and not that paper itself. The clicked record has
   * to be fetched by key and pinned as the first source.
   *
   * Scores are 1: these are exact matches, not similarity estimates.
   */
  getByKey(keys: string[]): Promise<VectorMatch[]>;
}

export class VectorStoreUnavailable extends Error {}

/** Zilliz's Int64 primary key cannot hold a Zotero key directly, so derive one. */
export function zillizId(zoteroKey: string) {
  // FNV-1a, 32-bit: stable across runs, well inside Int64 range, and collisions
  // across ~11k keys are vanishingly unlikely. The original key is always stored
  // as a dynamic field (`zkey`) and returned in search results, so the numeric id
  // is an implementation detail rather than the join key.
  let h = 0x811c9dc5;
  for (let i = 0; i < zoteroKey.length; i++) {
    h ^= zoteroKey.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

interface ZillizEnv {
  ZILLIZ_API_KEY?: string;
  ZILLIZ_HOST?: string;
  ZILLIZ_COLLECTION?: string;
}

function zillizRequest(env: ZillizEnv, path: string, body: unknown) {
  if (!env.ZILLIZ_API_KEY) throw new VectorStoreUnavailable('ZILLIZ_API_KEY is not set.');
  if (!env.ZILLIZ_HOST) throw new VectorStoreUnavailable('ZILLIZ_HOST is not set.');
  return fetch(`${env.ZILLIZ_HOST.replace(/\/$/, '')}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.ZILLIZ_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async (res) => {
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new VectorStoreUnavailable(`Zilliz ${path} → HTTP ${res.status} ${text.slice(0, 160)}`);
    }
    // Milvus-style code 0 means success; a 200 body can still carry an error code.
    if (!res.ok || (typeof payload.code === 'number' && payload.code !== 0)) {
      throw new VectorStoreUnavailable(
        `Zilliz ${path} → ${payload.message || `HTTP ${res.status}`}${payload.code ? ` (code ${payload.code})` : ''}`,
      );
    }
    return payload;
  });
}

/** A Zotero key is always [A-Za-z0-9]{8}; anything else is a malformed request. */
export function isValidZoteroKey(key: string): boolean {
  return /^[A-Za-z0-9]{8}$/.test(key);
}

function zillizStore(env: ZillizEnv): VectorStore {
  const collection = env.ZILLIZ_COLLECTION || 'goal_semantic';
  return {
    provider: 'zilliz',
    maxTopK: 16384,
    maxByIds: 16384,
    async upsert(records) {
      // Milvus accepts up to 1000 rows per upsert call.
      for (let i = 0; i < records.length; i += 1000) {
        const rows = records.slice(i, i + 1000).map((r) => ({
          id: zillizId(r.id),
          vector: r.values,
          // Everything else rides as a dynamic field; `zkey` is the join key.
          zkey: r.id,
          ...r.metadata,
        }));
        await zillizRequest(env, '/v2/vectordb/entities/upsert', { collectionName: collection, data: rows });
      }
    },
    async query(vector, topK, filter) {
      const body: Record<string, unknown> = {
        collectionName: collection,
        // search takes an array of query vectors, and parallel results per vector.
        data: [vector],
        limit: topK,
        outputFields: ['*'],
        // Cosine distance in Milvus is 1 - cosine similarity, so invert to score.
      };
      if (filter) body.filter = filter;
      const payload = await zillizRequest(env, '/v2/vectordb/entities/search', body);
      return zillizRowsToMatches(payload.data || []);
    },
    async getByKey(keys) {
      // Only well-formed keys reach the filter: a Zotero key is [A-Za-z0-9]{8},
      // so the filter expression cannot be broken out of.
      const safe = keys.filter(isValidZoteroKey);
      if (!safe.length) return [];
      const payload = await zillizRequest(env, '/v2/vectordb/entities/query', {
        collectionName: collection,
        filter: `zkey in [${safe.map((k) => `"${k}"`).join(', ')}]`,
        outputFields: ['*'],
        limit: safe.length,
      });
      return zillizRowsToMatches(payload.data || []);
    },
  };
}

/** Map a Zilliz row (search hit or query hit) to the shared VectorMatch shape. */
function zillizRowsToMatches(rows: Record<string, unknown>[]) {
  return rows.map((row) => {
    const { id, distance, vector, ...meta } = row || {};
    return {
      id: String(meta.zkey ?? id ?? ''),
      // Zilliz's COSINE `distance` is the similarity itself, not 1 minus it:
      // verified by upserting a vector and searching for it, which returns
      // distance 1.0. Pass it through unchanged. An exact key lookup has no
      // distance at all, so those are pinned at 1 by the caller.
      score: typeof distance === 'number' ? distance : 1,
      metadata: meta,
    };
  });
}

function vectorizeStore(env: { VECTOR_INDEX?: VectorizeIndex }): VectorStore {
  if (!env.VECTOR_INDEX) throw new VectorStoreUnavailable('The Vectorize binding is not available.');
  return {
    provider: 'vectorize',
    maxTopK: MAX_TOP_K_VECTORIZE,
    maxByIds: MAX_TOP_K_VECTORIZE,
    async upsert(records) {
      await env.VECTOR_INDEX!.upsert(records as { id: string; values: number[] }[]);
    },
    async query(vector, topK, filter) {
      const results = await env.VECTOR_INDEX!.query(vector, {
        topK,
        returnValues: false,
        returnMetadata: true,
        filter: filter && Object.keys(filter).length ? (filter as Record<string, string>) : undefined,
      });
      return (results.matches || []).map((m) => ({
        id: m.id,
        score: m.score,
        metadata: (m.metadata as Record<string, unknown>) || undefined,
      }));
    },
    async getByKey(keys) {
      // getByIds is the binding's exact-fetch path; it caps at 20 ids, so chunk.
      const safe = keys.filter(isValidZoteroKey);
      const out: VectorMatch[] = [];
      for (let i = 0; i < safe.length; i += MAX_TOP_K_VECTORIZE) {
        const batch = safe.slice(i, i + MAX_TOP_K_VECTORIZE);
        const rows = (await env.VECTOR_INDEX!.getByIds(batch)) || [];
        out.push(
          ...rows.map((m) => ({
            id: m.id,
            score: 1,
            metadata: (m.metadata as Record<string, unknown>) || undefined,
          })),
        );
      }
      return out;
    },
  };
}

/**
 * Neon vector store — pgvector with vector(384) columns.
 *
 * Cosine similarity via the <=> operator; pgvector stores distance = 1 - similarity,
 * so scores are inverted to match the 0-1 similarity range other stores return.
 */
function neonVectorStore(env: { NEON_DATABASE_URL?: string }): VectorStore {
  if (!env.NEON_DATABASE_URL) throw new VectorStoreUnavailable('NEON_DATABASE_URL is not set.');
  const neonUrl = env.NEON_DATABASE_URL;
  const sql: any = neonClient(neonUrl);

  // Ensure the vector table exists on first use (idempotent).
  void sql`
    CREATE TABLE IF NOT EXISTS record_vectors (
      zotero_key TEXT PRIMARY KEY,
      embedding vector(384) NOT NULL,
      model TEXT DEFAULT 'bge-small-en-v1.5',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  return {
    provider: 'neon',
    maxTopK: 1000,
    maxByIds: 1000,
    async upsert(records: VectorRecord[]): Promise<void> {
      for (let i = 0; i < records.length; i += 100) {
        const batch = records.slice(i, i + 100);
        for (const r of batch) {
          await sql`
            INSERT INTO record_vectors (zotero_key, embedding, model, updated_at)
            VALUES (${r.id}, ${r.values}::vector(384), ${r.model ?? 'bge-small-en-v1.5'}, NOW())
            ON CONFLICT (zotero_key) DO UPDATE SET
              embedding = excluded.embedding,
              model = excluded.model,
              updated_at = NOW()
          `;
        }
      }
    },
    async query(vector: number[], topK: number): Promise<VectorMatch[]> {
      const vecStr = `[${vector.map((v) => Number(v.toFixed(6))).join(',')}]`;
      const result: any = await sql`
        SELECT rv.zotero_key,
               1 - (embedding <=> ${vecStr}::vector(384)) as score,
             r.title, r.authors, r.journal, r.year, r.abstract, r.url, r.doi
        FROM record_vectors rv
        JOIN records r ON r.zotero_key = rv.zotero_key
        ORDER BY embedding <=> ${vecStr}::vector(384)
        LIMIT ${topK}
      `;
      const rows: any[] = result as any[];
      return rows.map((r) => ({
        id: r.zotero_key,
        score: typeof r.score === 'number' ? r.score : Number(r.score),
        metadata: {
          t: r.title,
          a: r.authors,
          y: r.year,
          j: r.journal,
          abstract: r.abstract,
          b: r.abstract,
          u: r.url || '',
          d: r.doi || '',
        },
      }));
    },
    async getByKey(keys: string[]): Promise<VectorMatch[]> {
      const safe = keys.filter(isValidZoteroKey);
      if (!safe.length) return [];
      const results: VectorMatch[] = [];
      for (const key of safe) {
        const rows: any[] = await sql`
          SELECT rv.zotero_key, 1 as score,
                 r.title, r.authors, r.journal, r.year, r.abstract, r.url, r.doi
          FROM record_vectors rv
          JOIN records r ON r.zotero_key = rv.zotero_key
          WHERE rv.zotero_key = ${key}
        `;
        if (rows.length > 0) {
          const r = rows[0];
          results.push({
            id: r.zotero_key,
            score: 1,
            metadata: {
              t: r.title,
              a: r.authors,
              y: r.year,
              j: r.journal,
              abstract: r.abstract,
              b: r.abstract,
              u: r.url || '',
              d: r.doi || '',
            },
          });
        }
      }
      return results;
    },
  };
}

/**
 * Pick the store. Neon when configured, Zilliz when configured, Vectorize otherwise —
 * so a deployment fails over by removing the env vars rather than by redeploying code.
 */
export function vectorStore(
  env: ZillizEnv & { VECTOR_INDEX?: VectorizeIndex; VECTOR_PROVIDER?: string; NEON_DATABASE_URL?: string },
): VectorStore {
  if (env.NEON_DATABASE_URL) return neonVectorStore(env);
  const wantsZilliz =
    env.VECTOR_PROVIDER === 'zilliz' || (env.VECTOR_PROVIDER === undefined && Boolean(env.ZILLIZ_API_KEY));
  if (wantsZilliz) return zillizStore(env);
  return vectorizeStore(env);
}
