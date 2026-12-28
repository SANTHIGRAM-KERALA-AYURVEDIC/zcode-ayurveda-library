/**
 * Zotero attachments — the layer that makes a record's attached file openable.
 *
 * WHY THIS EXISTS. Media records (quote images, slide decks, posters) often
 * carry their content as a Zotero attachment, not in the record's url/doi
 * fields — which are empty for most of them (5 of 349 media records have a
 * url, 32 a doi). Until this module the sync excluded attachments entirely
 * (`EXCLUDED_TYPES` in the worker), so a visitor could see the record in Ask
 * AI's "Other sources" but had no way to open what it points at. The
 * operator's rule: if a record exists and its file cannot be opened, it does
 * not make sense to show it.
 *
 * What an attachment can be (verified live, 2026-12-28):
 *   - `imported_url`  a page snapshot Zotero saved from a source URL. The
 *     original URL is on the attachment itself — a redirect there is the
 *     pragmatic "open" (the snapshot bytes come back as a zip container,
 *     which a browser cannot render).
 *   - `imported_file` an uploaded file (image/pdf/...). Streamed through from
 *     Zotero storage with the server-side key.
 *
 * Auth: the Zotero file endpoint rejects `Authorization: Bearer` ("Invalid
 * Authorization header format") while metadata endpoints accept it, so every
 * call here uses the `Zotero-API-Key` header — verified 200 on both.
 */

import type { Env } from './json';

export interface ZoteroAttachment {
  /** Zotero attachment key, present when the bytes live in Zotero storage. */
  attKey?: string;
  /** Original source URL, present for `imported_url` snapshots. */
  url?: string;
  contentType?: string;
  filename?: string;
  linkMode: string;
}

const ZOTERO_BASE = 'https://api.zotero.org';
const FETCH_TIMEOUT_MS = 15_000;

/** Attachments rarely change once created, so resolve once per isolate-day. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** A negative answer expires quickly: an attachment added today should appear. */
const NEGATIVE_TTL_MS = 10 * 60 * 1000;

const cache = new Map<string, { expires: number; value: ZoteroAttachment | null }>();

/**
 * The first attachment of a record that a visitor can actually open: a source
 * URL to redirect to, or stored bytes to stream. Null when the record has no
 * attachment worth linking (the caller then hides the entry).
 */
export async function firstOpenableAttachment(env: Env, key: string): Promise<ZoteroAttachment | null> {
  if (!env.ZOTERO_API_KEY || !env.ZOTERO_LIBRARY_ID) return null;
  // A Zotero key is always [A-Za-z0-9]{8}; anything else cannot be one.
  if (!/^[A-Za-z0-9]{8}$/.test(key)) return null;

  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  let value: ZoteroAttachment | null = null;
  try {
    const res = await fetch(
      `${ZOTERO_BASE}/groups/${env.ZOTERO_LIBRARY_ID}/items/${key}/children?format=json`,
      {
        headers: { 'Zotero-API-Key': env.ZOTERO_API_KEY },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const children = (await res.json()) as Array<{ data?: Record<string, unknown> }>;
    for (const child of children) {
      const d = (child.data || {}) as Record<string, string>;
      if (d.itemType !== 'attachment') continue;
      if (d.linkMode === 'imported_url' && d.url) {
        value = { linkMode: d.linkMode, url: d.url, contentType: d.contentType, filename: d.filename };
        break;
      }
      // Stored bytes: md5 is only written when the file actually uploaded.
      if ((d.linkMode === 'imported_file' || d.linkMode === 'imported_url') && d.md5) {
        value = { linkMode: d.linkMode, attKey: d.key, contentType: d.contentType, filename: d.filename };
        break;
      }
    }
  } catch {
    // Zotero unavailable: answer "no attachment" rather than throwing — the
    // ask route must not fail because a link check did. A short negative TTL
    // keeps the failure from sticking for a day.
    cache.set(key, { expires: Date.now() + NEGATIVE_TTL_MS, value: null });
    return null;
  }

  cache.set(key, { expires: Date.now() + (value ? CACHE_TTL_MS : NEGATIVE_TTL_MS), value });
  return value;
}
