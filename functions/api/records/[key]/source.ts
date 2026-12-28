/**
 * GET /api/records/<key>/source — open a record's source.
 *
 * The one "open this record" link for the whole site. Ask AI's "Other
 * sources" and the warm-answer source list both point here. Resolution order,
 * first hit wins:
 *
 *   1. the record's own `url`            (Neon, one cheap query)
 *   2. the record's `doi`                → https://doi.org/<doi>
 *   3. a Zotero attachment:
 *        `imported_url` (page snapshot)  → 302 to the original source URL.
 *          The snapshot bytes download as a zip container no browser renders,
 *          so the source page is the openable thing.
 *        `imported_file` (uploaded file) → the bytes are streamed through,
 *          so the visitor never sees a credential and never hits Zotero's
 *          login wall (the group is private — its item pages serve a Login
 *          page to the public; verified 2026-12-28).
 *   4. nothing openable                  → a readable "Link not available"
 *                                          page (HTTP 404), never raw JSON —
 *                                          this endpoint is clicked by people.
 *
 * Why this exists: most media records (312 of 349) carry neither url nor doi —
 * their content lives only as a Zotero attachment, which the sync excluded
 * entirely, so until this route a visitor could see the record but could
 * never open it.
 */

import type { Env } from '../../../_shared/json';
import { preflight } from '../../../_shared/json';
import { neonClient } from '../../../_shared/neon';
import { firstOpenableAttachment } from '../../../_shared/zotero-attachments';

/** This endpoint is clicked by humans; errors are pages, not JSON. */
function messagePage(status: number, title: string, detail: string): Response {
  const safe = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${safe(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:Georgia,serif;background:#faf7f2;color:#2b2b2b;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}main{max-width:32rem;padding:2.5rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .75rem}p{font-size:.95rem;line-height:1.5;color:#5a5a5a;margin:0}</style>
</head><body><main><h1>${safe(title)}</h1><p>${safe(detail)}</p></main></body></html>`;
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export const onRequestGet: PagesFunction<Env> = async ({ params, env }) => {
  const key = String(params.key || '');
  if (!/^[A-Za-z0-9]{8}$/.test(key)) {
    return messagePage(400, 'Bad record link', 'The record link is malformed — a record key looks like ABCD1234.');
  }

  // 1 + 2. The record's own url, then its doi. Either may be empty or null.
  if (env.NEON_DATABASE_URL) {
    try {
      const sql: any = neonClient(env.NEON_DATABASE_URL);
      const rows: any[] = await sql`
        SELECT NULLIF(url, '') AS url, NULLIF(doi, '') AS doi FROM records WHERE zotero_key = ${key}
      `;
      if (rows.length > 0) {
        if (rows[0].url) {
          return new Response(null, {
            status: 302,
            headers: { Location: String(rows[0].url), 'Cache-Control': 'public, max-age=3600' },
          });
        }
        if (rows[0].doi) {
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://doi.org/' + String(rows[0].doi), 'Cache-Control': 'public, max-age=3600' },
          });
        }
      }
    } catch {
      // Neon unavailable: fall through to the Zotero attachment. The click
      // must not die because one lookup failed.
    }
  }

  // 3. The Zotero attachment — source page or streamed file.
  if (env.ZOTERO_API_KEY && env.ZOTERO_LIBRARY_ID) {
    const att = await firstOpenableAttachment(env, key);
    if (att?.url) {
      return new Response(null, {
        status: 302,
        headers: { Location: att.url, 'Cache-Control': 'public, max-age=3600' },
      });
    }
    if (att?.attKey) {
      const fileRes = await fetch(
        `https://api.zotero.org/groups/${env.ZOTERO_LIBRARY_ID}/items/${att.attKey}/file`,
        { headers: { 'Zotero-API-Key': env.ZOTERO_API_KEY }, signal: AbortSignal.timeout(60_000) },
      );
      if (fileRes.ok && fileRes.body) {
        const headers = new Headers();
        headers.set('Content-Type', att.contentType || fileRes.headers.get('content-type') || 'application/octet-stream');
        if (att.filename) headers.set('Content-Disposition', `inline; filename="${att.filename.replace(/"/g, '')}"`);
        headers.set('Cache-Control', 'public, max-age=3600');
        return new Response(fileRes.body, { status: 200, headers });
      }
    }
  }

  // 4. Genuinely nothing to open. Said plainly, on the record.
  return messagePage(404, 'Link not available', 'This record has no source link or attached file that can be opened yet.');
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();
