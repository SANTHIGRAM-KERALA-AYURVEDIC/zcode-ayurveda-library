/**
 * Merge promoted records from Neon into the mirror the archive is built from.
 *
 *   node scripts/pull-promoted.mjs [--dry-run]
 *
 * Why this exists: the archive pages read src/content/items/all-items.json, which
 * `npm run sync:zotero` writes fresh from the four theme collections in Zotero. A
 * record a curator promoted was in Zotero *outside* those collections, so the sync
 * never fetches it — and a record that exists in Neon but not in the mirror is
 * invisible to every archive page, the home carousel, and the site-wide search
 * index all at once. That is the promotion half-finished, which is worse than not
 * promoting at all.
 *
 * This is the last step of promotion: read the records Neon holds that the mirror
 * does not, and add them in the mirror's own shape. Idempotent — a re-run after a
 * crash must not duplicate anything, and this runs on every build. Read-only
 * towards Neon; it never writes back.
 *
 * The mirror's shape is its own, and it is not Zotero's: rows carry `zoteroKey`,
 * `metadata.{authors, publication, year, publicationDate, doi, url}` and
 * `createdAt`, because that is what src/data/archive.ts and the search-index
 * builder read. Writing a Zotero-shaped row here would produce a record that
 * parses to nothing.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { neon } from '@neondatabase/serverless';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');
const MIRROR = path.join(ROOT, 'src', 'content', 'items', 'all-items.json');

const yearOf = (y) => (Number.isFinite(y) && y > 1000 ? y : null);

async function main() {
  const mirror = JSON.parse(readFileSync(MIRROR, 'utf8'));
  if (!Array.isArray(mirror)) throw new Error(`${MIRROR} is not an array of records.`);
  const have = new Set(mirror.map((m) => String(m.zoteroKey || m.id || '')));

  if (!process.env.NEON_DATABASE_URL) {
    console.error('NEON_DATABASE_URL not set — cannot read promoted records from Neon.');
    process.exit(1);
  }

  const sql = neon(process.env.NEON_DATABASE_URL);

  // Only records the mirror does not already carry: a re-run after a crash must
  // not duplicate anything, and this runs on every build.
  const rows = await sql`
    SELECT zotero_key, title, authors, year, publication, tags, pillar, doi, url, abstract
      FROM records
  `;

  const added = rows
    .filter((r) => r.zotero_key && !have.has(r.zotero_key))
    .map((r) => {
      const year = yearOf(r.year);
      return {
        id: r.zotero_key,
        zoteroKey: r.zotero_key,
        // A promoted record has no theme until an editor files one; the archive
        // derives its pillar from this and shows null as "no theme yet".
        pillar: r.pillar || null,
        title: r.title || 'Untitled record',
        abstract: r.abstract || '',
        content: '',
        // The shape src/data/archive.ts and the search-index builder both read.
        metadata: {
          authors: String(r.authors || '')
            .split(', ')
            .filter(Boolean),
          publication: r.publication || '',
          year: year,
          // A bare year is all Zotero's date gave us: no month is claimed.
          publicationDate: year ? String(year) : '',
          doi: r.doi || '',
          url: r.url || '',
          tags: String(r.tags || '')
            .split(', ')
            .filter(Boolean),
        },
        // The post date axis: dateAdded in Zotero, absent here, so a promoted
        // record's "posted" date is today unless an editor sets one. The mirror
        // reader falls back to createdAt, so provide it rather than nothing.
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        _promoted: true,
      };
    });

  if (!added.length) {
    console.log(`No promoted records to add — all ${rows.length} Neon row(s) are in the mirror.`);
    return;
  }

  if (DRY) {
    console.log(`Would add ${added.length} promoted record(s):`);
    added.forEach((a) => console.log('  ', a.zoteroKey, '|', a.title.slice(0, 64)));
    return;
  }

  writeFileSync(MIRROR, JSON.stringify([...mirror, ...added], null, 2));
  console.log(`Added ${added.length} promoted record(s) to the mirror (now ${mirror.length + added.length}).`);
}

main().catch((err) => {
  console.error('pull-promoted failed:', err.message);
  process.exit(1);
});