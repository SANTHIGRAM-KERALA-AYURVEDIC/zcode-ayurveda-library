#!/usr/bin/env node
/**
 * Build the browser search index for G.O.A.L.
 *
 * Emits a LEAN payload to public/data/search-index.json:
 *   - docs:      short-key records for every synced item (no embedding text)
 *   - inverted:  keyword index for instant client-side search
 *   - facets:    pillar / year / tag facets for the filter UI
 *
 * The full records (with embedding `content`) stay in
 * src/content/items/all-items.json, which is used at build time and is NOT
 * shipped to the browser.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'src', 'content', 'items');
const OUTPUT_DIR = path.join(ROOT, 'public', 'data');
const INDEX_FILE = path.join(OUTPUT_DIR, 'search-index.json');
// Full-library lean docs (built from the Zotero snapshot by
// scripts/build-library-lean.mjs). When present it is the whole library and
// already carries media class (mt) + collection keys (c); all-items.json is
// the 4-theme fallback used on a fresh clone.
const LIBRARY_LEAN_FILE = path.join(CONTENT_DIR, 'library-lean.json');
const COLLECTIONS_FILE = path.join(CONTENT_DIR, 'collections.json');

const ABSTRACT_MAX = 240; // chars kept in the lean payload

const STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'were', 'have', 'has', 'been',
  'using', 'based', 'among', 'their', 'which', 'when', 'where', 'while', 'also', 'into',
  'such', 'than', 'then', 'them', 'they', 'our', 'its', 'per', 'via', 'not', 'but', 'can',
  'may', 'these', 'those', 'after', 'before', 'between', 'during', 'both', 'each', 'more',
  'most', 'other', 'some', 'only', 'over', 'under', 'within', 'without', 'across',
]);

function tokenize(text) {
  if (!text) return [];
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/[\s-]+/)
    .filter((t) => t.length >= 2 && !STOP.has(t));
}

/** Lean record — short keys keep the payload small. */
function toLean(item) {
  return {
    i: item.zoteroKey || item.id,
    t: (item.title || '').slice(0, 300),
    a: (item.metadata?.authors || []).slice(0, 6),
    y: item.metadata?.year ?? null,
    // The publication date exactly as Zotero holds it ("2026-11-17", or a bare
    // "2026") — the console shows it read-only beside the year, so the curator
    // can check content against the source without opening Zotero.
    pd: (item.metadata?.publicationDate || '').slice(0, 40),
    j: (item.metadata?.publication || '').slice(0, 120),
    g: (item.metadata?.tags || []).slice(0, 12),
    p: item.pillar || null,
    d: item.metadata?.doi || '',
    u: item.metadata?.url || '',
    b: (item.abstract || '').slice(0, ABSTRACT_MAX),
  };
}

async function buildSearchIndex() {
  console.log('=== Building search index ===\n');

  let items = [];
  let fullLibraryDocs = null;
  try {
    fullLibraryDocs = JSON.parse(await fs.readFile(LIBRARY_LEAN_FILE, 'utf-8'));
    if (!Array.isArray(fullLibraryDocs) || !fullLibraryDocs.length) fullLibraryDocs = null;
  } catch {
    // No full-library source: fall back to the 4 theme collections.
  }
  try {
    if (!fullLibraryDocs) {
      items = JSON.parse(await fs.readFile(path.join(CONTENT_DIR, 'all-items.json'), 'utf-8'));
    }
  } catch {
    console.error('No items found. Run `npm run sync:zotero` first.');
    process.exit(1);
  }
  console.log(fullLibraryDocs
    ? `Loaded ${fullLibraryDocs.length} full-library lean docs (Zotero snapshot)`
    : `Loaded ${items.length} items (4 theme collections)`);

  // The Zotero sync can return the same item from more than one collection — the
  // four theme collections overlap, and an item pinned in two of them arrives
  // twice. A duplicate would appear twice in search results and generate a
  // second, identical detail page, so keep the first occurrence of each key.
  // (2,489 synced → 2,362 unique is the real ratio for this library.)
  const seen = new Set();
  const docs = [];
  let duplicates = 0;
  if (fullLibraryDocs) {
    for (const lean of fullLibraryDocs) {
      if (!lean.i) continue;
      if (seen.has(lean.i)) {
        duplicates++;
        continue;
      }
      seen.add(lean.i);
      docs.push(lean);
    }
  } else {
    for (const item of items) {
      const lean = toLean(item);
      if (!lean.i) continue;
      if (seen.has(lean.i)) {
        duplicates++;
        continue;
      }
      seen.add(lean.i);
      docs.push(lean);
    }
  }
  if (duplicates) console.log(`Skipped ${duplicates} duplicate Zotero key(s)`);

  const inverted = {};

  const add = (token, docIdx, weight) => {
    if (!inverted[token]) inverted[token] = [];
    inverted[token].push(docIdx);
  };

  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    for (const tok of tokenize(d.t)) add(tok, i, 3); // title — highest weight
    for (const a of d.a) for (const tok of tokenize(a)) add(tok, i, 2); // authors
    for (const g of d.g) for (const tok of tokenize(g)) add(tok, i, 2); // tags
    for (const tok of tokenize(d.b).slice(0, 60)) add(tok, i, 1); // abstract
    for (const tok of tokenize(d.j).slice(0, 20)) add(tok, i, 1); // journal
  }

  // Facets
  const pillarCounts = {};
  const yearCounts = {};
  const tagCounts = {};
  const collectionCounts = {};
  const mediaCounts = {};
  for (const d of docs) {
    if (d.p) pillarCounts[d.p] = (pillarCounts[d.p] || 0) + 1;
    if (d.y) yearCounts[d.y] = (yearCounts[d.y] || 0) + 1;
    for (const g of d.g) tagCounts[g] = (tagCounts[g] || 0) + 1;
    for (const k of d.c || []) collectionCounts[k] = (collectionCounts[k] || 0) + 1;
    if (d.mt) mediaCounts[d.mt] = (mediaCounts[d.mt] || 0) + 1;
  }

  // Collection names come from scripts/sync-collections.mjs; keys without a
  // name still appear (labelled by key) rather than being dropped.
  let collectionNames = {};
  try {
    const list = JSON.parse(await fs.readFile(COLLECTIONS_FILE, 'utf-8'));
    collectionNames = Object.fromEntries(list.map((c) => [c.key, c.name]));
  } catch {
    // Names are optional.
  }

  const payload = {
    meta: {
      generatedAt: new Date().toISOString(),
      total: docs.length,
      media: mediaCounts,
      model: process.env.EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2',
    },
    facets: {
      pillars: Object.entries(pillarCounts).map(([k, v]) => ({ k, v })).sort((a, b) => b.v - a.v),
      years: Object.entries(yearCounts).map(([k, v]) => ({ k: Number(k), v })).sort((a, b) => b.k - a.k),
      tags: Object.entries(tagCounts).map(([k, v]) => ({ k, v })).sort((a, b) => b.v - a.v).slice(0, 120),
      collections: Object.entries(collectionCounts)
        .map(([k, v]) => ({ k, n: collectionNames[k] || k, v }))
        .sort((a, b) => b.v - a.v),
      media: Object.entries(mediaCounts).map(([k, v]) => ({ k, v })).sort((a, b) => b.v - a.v),
    },
    docs,
    inverted,
  };

  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  // The combined payload is no longer written: with the whole library synced it
  // is ~10 MB, and nothing reads it now that the page uses search-meta.json and
  // /api/search-index. Keeping it would put 10 MB in public/ and on the deploy.
  // Only the two split files emitted below are real outputs — so the size
  // report below reads the docs payload it just wrote, not search-index.json.

  // Split what ships to the browser from what the build consumes.
  //   search-index.json  — full payload, kept for the other build scripts
  //   search-meta.json   — meta + facets only (~5 KB), rendered into the page
  //   search-docs.json   — document records (~1 MB today, ~12 MB at full size),
  //                       uploaded to R2 by scripts/upload-index.mjs and served
  //                       from /api/search-index so no visitor downloads it
  //                       with the page.
  await fs.writeFile(
    path.join(OUTPUT_DIR, 'search-meta.json'),
    JSON.stringify({ meta: payload.meta, facets: payload.facets }),
  );
  await fs.writeFile(path.join(OUTPUT_DIR, 'search-docs.json'), JSON.stringify({ docs: payload.docs }));

  const docsFile = path.join(OUTPUT_DIR, 'search-docs.json');
  const bytes = (await fs.stat(docsFile)).size;
  console.log(`\nIndex built: ${docs.length} docs, ${Object.keys(inverted).length} terms`);
  console.log(`Docs payload: ${(bytes / 1024 / 1024).toFixed(2)} MB → ${docsFile}`);
  {
  // The full payload is intentionally ~10 MB for the whole library, and it is
  // NOT what ships to the browser: search-meta.json (meta + facets) is rendered
  // into the page and the documents go to R2 via scripts/upload-index.mjs. Warn
  // only if the meta side grows too heavy to inline.
  const META_MAX = 64 * 1024;
  const metaSize = JSON.stringify({ meta: payload.meta, facets: payload.facets }).length;
  if (metaSize > META_MAX) {
    console.warn(`WARNING: search-meta.json is ${Math.round(metaSize / 1024)} KB — over the ${META_MAX / 1024} KB inline budget; trim facets.`);
  }
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  buildSearchIndex().catch((err) => {
    console.error('Index build failed:', err);
    process.exit(1);
  });
}

export { buildSearchIndex };