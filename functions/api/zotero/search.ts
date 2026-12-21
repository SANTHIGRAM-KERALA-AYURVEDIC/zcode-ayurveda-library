/**
 * GET /api/zotero/search?q=...&limit=... — search the WHOLE Zotero group library.
 *
 * The admin's own search covers the 11,399 records the nightly sync mirrors in.
 * That is only the four theme collections. The group library behind it holds
 * 49,900 items, and a record nobody has filed into a theme collection is invisible
 * to both the site and the console — so it could never be curated, which is the
 * gap this closes.
 *
 * Queries Zotero directly, so any item in the group can be found and pulled into
 * editorial work without first being re-filed.
 *
 * Requires ZOTERO_LIBRARY_ID and ZOTERO_API_KEY as Pages secrets.
 */

import type { Env } from '../../_shared/json';
import { currentUser, json, preflight } from '../../_shared/json';

const ZOTERO_BASE = 'https://api.zotero.org';
const MAX_LIMIT = 25;
/** Zotero's `q` searches title, creators and tags — which is what a console user
 *  expects when they type a phrase. */
interface ZoteroItem {
  key: string;
  version: number;
  data: {
    itemType: string;
    title?: string;
    creators?: { creatorType?: string; firstName?: string; lastName?: string; name?: string }[];
    date?: string;
    dateAdded?: string;
    publicationTitle?: string;
    DOI?: string;
    url?: string;
    collections?: string[];
  };
}

const EXCLUDED = new Set(['attachment', 'note']);

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  // Signed-in only: this reaches into the team's private Zotero library, and an
  // anonymous caller has no business searching it.
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign-in required.' }, 401);


  const url = new URL(request.url);
  const query = (url.searchParams.get('q') || '').trim().slice(0, 200);
  if (!query) return json({ error: 'A search query is required.' }, 400);

  const libId = env.ZOTERO_LIBRARY_ID;
  if (!libId || !env.ZOTERO_API_KEY) {
    return json({ ok: false, error: 'Zotero credentials are not set on this deployment.', results: [] }, 503);
  }

  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 20, 1), MAX_LIMIT);

  try {
    const res = await fetch(
      `${ZOTERO_BASE}/groups/${libId}/items?q=${encodeURIComponent(query)}&limit=${limit}&sort=dateModified&direction=desc`,
      { headers: { 'Zotero-API-Version': '3', 'Zotero-API-Key': env.ZOTERO_API_KEY }, signal: AbortSignal.timeout(20000) },
    );
    if (!res.ok) {
      return json({ ok: false, error: `Zotero returned HTTP ${res.status}.`, results: [] }, 200);
    }

    const items = (await res.json()) as ZoteroItem[];
    const total = Number(res.headers.get('Total-Results') || 0);

    const results = items
      .filter((it) => !EXCLUDED.has(it.data.itemType))
      .map((it) => ({
        i: it.key,
        t: it.data.title || 'Untitled record',
        a: (it.data.creators || [])
          .filter((c) => c.creatorType === 'author' || c.creatorType === 'contributor')
          .map((c) => c.name || [c.firstName, c.lastName].filter(Boolean).join(' '))
          .filter(Boolean)
          .slice(0, 6),
        y: (() => {
          const m = /(\d{4})/.exec(it.data.date || it.data.dateAdded || '');
          return m ? Number(m[1]) : undefined;
        })(),
        j: it.data.publicationTitle || '',
        d: it.data.DOI || '',
        u: it.data.url || '',
        // Which theme collections hold it — empty means uncategorised in Zotero,
        // which is exactly the case this endpoint exists for.
        c: (it.data.collections || []).length ? it.data.collections : undefined,
        b: '',
      }));

    return json({
      ok: true,
      query,
      count: results.length,
      total,
      // The caller uses this to say "these are outside the synced index" rather
      // than presenting them as if they were the same kind of thing.
      uncatalogued: true,
      results,
    });
  } catch (err) {
    return json({ ok: false, error: (err as Error).message, results: [] }, 200);
  }
};

export const onRequestOptions: PagesFunction<Env> = () => preflight();