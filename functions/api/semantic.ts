/**
 * GET /api/semantic?q=...&pillar=...&limit=10 — semantic search over the whole
 * collection, served from Cloudflare Vectorize.
 *
 *   browser ──text──▶ this Worker ──embed──▶ Workers AI ──vector──▶ Vectorize
 *                                                       ◀── Zotero keys ──┘
 *
 * The query is embedded server-side by the same model that seeded the index
 * (bge-small-en-v1.5, 384d), so scores are directly comparable. Nothing is
 * downloaded to the visitor: no 4.7 MB model, no client-side inference. That is
 * what makes the whole 2,489-item collection searchable rather than the 800 that
 * fit in a browser bundle.
 *
 * Falls back to nothing when AI or Vectorize is unavailable — the caller is
 * expected to fall back to the local keyword index, which still works offline.
 */

import type { Env } from '../_shared/json';
import { json, preflight } from '../_shared/json';
import { embed } from '../_shared/embed';
import { vectorStore } from '../_shared/vector';

const PILLARS = ['explore', 'evidence', 'innovation', 'integration'];

/**
 * The Vectorize binding caps topK at 20 per query; the REST API allows more,
 * but this endpoint runs on the binding. Requesting a larger value fails with
 * VECTOR_QUERY_ERROR 4006 rather than being clamped, so clamp it here.
 */
const MAX_TOP_K = 100;

/** A store exists when a vector backend is configured — Neon (primary),
 *  Zilliz, or the Vectorize binding. Matches vectorStore()'s pick order. */
function hasStore(env: Env): boolean {
  return Boolean(env.NEON_DATABASE_URL || env.ZILLIZ_API_KEY || env.VECTOR_INDEX);
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const url = new URL(request.url);
  const query = (url.searchParams.get('q') || '').trim().slice(0, 500);
  const pillar = url.searchParams.get('pillar') || '';
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 10, 1), MAX_TOP_K);

if (!query) return json({ ok: false, error: 'A search query is required.' }, 400);
  if (pillar && !PILLARS.includes(pillar)) {
    return json({ ok: false, error: `Unknown pillar "${pillar}".` }, 400);
  }
  if (!hasStore(env)) {
    return json({ ok: false, error: 'Semantic search is not configured on this deployment.' }, 503);
  }

  try {
    // Provider resolution (Workers AI, then NVIDIA when configured) lives in
    // _shared/embed so the nightly worker and this endpoint stay identical.
    const { vectors, provider, model } = await embed(env, [query]);
    const vector = vectors[0];

    const store = vectorStore(env);
    const results = await store.query(vector, Math.min(limit, store.maxTopK), pillar ? { p: pillar } : undefined);

    return json({
      ok: true,
      query,
      pillar: pillar || null,
      count: results.length,
      matches: results,
      embeddedBy: { provider, model },
      vectorStore: store.provider,
    });
  } catch (err) {
    // Deliberately a 200 body with ok:false — the browser treats this as "fall
    // back to local search" rather than showing an error page.
    return json({ ok: false, error: (err as Error).message, matches: [] }, 200);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();