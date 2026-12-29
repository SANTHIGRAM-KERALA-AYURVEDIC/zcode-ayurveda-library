/**
 * GET /api/search-all-index — serve the "Search All" pool (works + attachment
 * rows + notes) from R2.
 *
 * TEST-only data path: objects live under `search/test-v1/pool-<libraryVersion>.json`.
 * The key is versioned, so objects are immutable; this endpoint resolves the
 * LATEST pool under the prefix, so a data refresh never needs a code change.
 * Production's `search/docs.json` (served by /api/search-index) is never read
 * or written here.
 *
 * The payload is one JSON file: { meta, facets, docs } — meta.total counts every
 * non-trash Zotero row (~50k), and facets carry pillars/years/tags/collections/media
 * computed over the whole group.
 */

import type { Env } from '../_shared/json';
import { json, preflight } from '../_shared/json';

const POOL_PREFIX = 'search/test-v1/pool-';

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.BUCKET) {
    return json({ configured: false, error: 'Object storage is not bound to this deployment.' }, 503);
  }

  try {
    const url = new URL(request.url);
    // Resolve the newest pool object under the versioned prefix. Only the
    // canonical JSON key qualifies: the compressed siblings
    // (pool-<v>.json.br / .json.gz) sort after their JSON twin and are served
    // exclusively through the negotiation below.
    const listed = await env.BUCKET.list({ prefix: POOL_PREFIX, limit: 1000 });
    const keys = (listed.objects || []).map((o) => o.key).filter((k) => /pool-\d+\.json$/.test(k)).sort();
    const latest = keys[keys.length - 1];
    if (!latest) {
      return json(
        {
          configured: false,
          error: 'The Search All pool has not been uploaded yet.',
          diag: { wantedPrefix: POOL_PREFIX, bucketBound: Boolean(env.BUCKET) },
        },
        503,
      );
    }

    const object = await env.BUCKET.get(latest);
    if (!object) {
      return json({ configured: false, error: 'The resolved pool object is missing.', diag: { latest } }, 503);
    }

    // Serve a pre-compressed sibling (pool-<v>.json.br / .json.gz — plain
    // compressed bytes in R2) when the page signals which format it can
    // decode (?decode=br / ?decode=gz). The bytes are announced via
    // X-Content-Encoding (NOT Content-Encoding): the runtime must not see
    // this response as already-encoded, and the page decompresses it with
    // DecompressionStream. That keeps the transfer at ~9.7-13 MB instead of
    // ~39 MB with no server-side compression cost.
    const decode = url.searchParams.get('decode');
    const siblingExt = decode === 'br' && (request.headers.get('accept-encoding') || '').includes('br')
      ? '.br'
      : decode === 'gz' && (request.headers.get('accept-encoding') || '').includes('gzip')
        ? '.gz'
        : '';
    if (siblingExt) {
      const cmpObject = await env.BUCKET.get(latest + siblingExt);
      if (cmpObject) {
        const cmpBody = await cmpObject.arrayBuffer();
        return new Response(cmpBody, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Content-Encoding': siblingExt.slice(1),
            Vary: 'Accept-Encoding',
            'Cache-Control': 'public, max-age=300, s-maxage=86400',
            'Access-Control-Allow-Origin': '*',
            'X-Pool-Key': latest + siblingExt,
          },
        });
      }
    }

    const body = await object.text();
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        // The key is versioned (immutable content), so a long cache is safe;
        // the endpoint itself resolves "latest" on cache miss.
        'Cache-Control': 'public, max-age=300, s-maxage=86400',
        'Access-Control-Allow-Origin': '*',
        'X-Pool-Key': latest,
      },
    });
  } catch (err) {
    return json({ configured: false, error: 'Failed to read the Search All pool.', diag: { message: (err as Error).message } }, 503);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
