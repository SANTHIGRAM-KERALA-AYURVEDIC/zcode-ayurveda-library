#!/usr/bin/env node
/**
 * Build the lean search docs for the FULL library from the Zotero snapshot.
 *
 * Input:  .local-trial/items_snapshot_full.jsonl  (items + collections + itemType)
 *         src/content/items/collections.json     (collection names, optional)
 * Output: src/content/items/library-lean.json    (lean docs: i,t,a,y,pd,j,g,p,d,u,b,mt,c)
 *
 * The snapshot is the same top-level record set the answer corpus covers
 * (~21.4k items). Nothing is written to Zotero or the database; this is a
 * local build input. build-search-index.js uses this file when it exists and
 * falls back to all-items.json (the 4 theme collections) otherwise.
 */

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CONTENT_DIR = path.join(ROOT, 'src', 'content', 'items');
const SNAPSHOT = process.env.SNAPSHOT_FILE || path.join(ROOT, '.local-trial', 'items_snapshot_full.jsonl');
const COLLECTIONS_FILE = path.join(CONTENT_DIR, 'collections.json');
const OUT_FILE = path.join(CONTENT_DIR, 'library-lean.json');

const ABSTRACT_MAX = 240;

/** Zotero collection key -> pillar, same mapping sync-zotero.js uses. */
const THEME_COLLECTIONS = [
  { key: 'PPPYGQCH', pillar: 'explore' },
  { key: '4KWSNPIW', pillar: 'evidence' },
  { key: 'D5G69V4B', pillar: 'innovation' },
  { key: '7C4IELLF', pillar: 'integration' },
];

/**
 * Media class from the Zotero item type. Absent = text.
 * Keep in step with src/components/SearchComponent.astro (MEDIA_LABELS).
 */
export function mediaClass(itemType) {
  switch (itemType) {
    case 'videoRecording':
    case 'film':
    case 'tvBroadcast':
      return 'video';
    case 'podcast':
    case 'audioRecording':
    case 'radioBroadcast':
      return 'audio';
    case 'artwork':
    case 'image':
      return 'image';
    case 'presentation':
      return 'slides';
    default:
      return '';
  }
}

function cleanText(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function yearOf(date) {
  const m = String(date || '').match(/(1[5-9]\d{2}|20\d{2})/);
  return m ? Number(m[1]) : null;
}

function authorsOf(creators) {
  return (creators || [])
    .map((c) => c.lastName || c.name || c.firstName || '')
    .filter(Boolean)
    .slice(0, 6);
}

function pillarOf(collections) {
  for (const t of THEME_COLLECTIONS) if (collections.includes(t.key)) return t.pillar;
  return null;
}

function toLean(x) {
  const collections = Array.isArray(x.collections) ? x.collections : [];
  const mt = mediaClass(x.itemType);
  const doc = {
    i: x.key,
    t: cleanText(x.title || 'Untitled').slice(0, 300),
    a: authorsOf(x.creators),
    y: yearOf(x.date),
    pd: String(x.date || '').slice(0, 40),
    j: cleanText(x.publicationTitle || x.websiteTitle || x.publisher || '').slice(0, 120),
    g: (x.tags || []).map((t) => t.tag).filter(Boolean).slice(0, 12),
    p: pillarOf(collections),
    d: x.DOI || '',
    u: x.url || '',
    b: cleanText(x.abstractNote || '').slice(0, ABSTRACT_MAX),
  };
  if (mt) doc.mt = mt;
  if (collections.length) doc.c = collections;
  return doc;
}

async function main() {
  await fs.access(SNAPSHOT).catch(() => {
    console.error(`Snapshot not found: ${SNAPSHOT}`);
    console.error('Copy it from the Zotero sync host or set SNAPSHOT_FILE.');
    process.exit(1);
  });

  let collectionNames = {};
  let collectionList = [];
  try {
    collectionList = JSON.parse(await fs.readFile(COLLECTIONS_FILE, 'utf8'));
    collectionNames = Object.fromEntries(collectionList.map((c) => [c.key, c.name]));
  } catch {
    console.warn('collections.json not found - collection names unavailable (keys still kept).');
  }

  const seen = new Set();
  const docs = [];
  let skippedChildren = 0;
  let duplicates = 0;

  // Split on \n manually: the snapshot has valid one-object-per-line JSON, and
  // readline can break a line at a bare \r inside a value.
  const raw = await fs.readFile(SNAPSHOT, 'utf8');
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line);
    const x = entry.data || entry;
    if (!x || !x.key) continue;
    if (x.parentItem || ['attachment', 'note', 'annotation'].includes(x.itemType)) {
      skippedChildren++;
      continue;
    }
    if (seen.has(x.key)) {
      duplicates++;
      continue;
    }
    seen.add(x.key);
    docs.push(toLean(x));
  }

  await fs.mkdir(CONTENT_DIR, { recursive: true });
  await fs.writeFile(OUT_FILE, JSON.stringify(docs));

  // The serving worker needs to know which records are media without a DB
  // round-trip. Only media keys are stored (text records are absent = text).
  const mediaMap = {};
  for (const d of docs) if (d.mt) mediaMap[d.i] = d.mt;
  await fs.writeFile(path.join(ROOT, 'functions', '_shared', 'media-keys.json'), JSON.stringify(mediaMap) + '\n');

  // Collection-aware soft boost for Ask AI.
  //
  // Every non-theme collection ships with a few trigger terms and its member
  // keys, so a question about yoga/hurmeric/books can favour that collection.
  // The four theme collections are excluded on purpose: they are the pillar
  // filter, not a topic, and boosting them would just duplicate the pillar.
  const THEME_KEYS = new Set(THEME_COLLECTIONS.map((t) => t.key));
  const COLLECTION_TERMS = [
    { re: /Books/i, terms: ['book', 'books', 'textbook', 'monograph'] },
    { re: /YogaJournals/i, terms: ['yoga journal', 'yoga journals'] },
    { re: /ResCenters/i, terms: ['research centre', 'research center', 'research centres', 'research centers'] },
    { re: /DigitalLibrary/i, terms: ['digital library'] },
    { re: /PrakritiApps|Quiz/i, terms: ['quiz', 'prakriti app'] },
    { re: /Prakriti/i, terms: ['prakriti', 'constitution', 'vikriti'] },
    { re: /MarketTrends/i, terms: ['market', 'markets', 'industry', 'commercial'] },
    { re: /Ashwagandha/i, terms: ['ashwagandha', 'withania', 'ashvagandha', 'asgandh'] },
    { re: /Turmeric/i, terms: ['turmeric', 'haridra', 'curcuma', 'curcumin', 'haldi'] },
    { re: /Hemp/i, terms: ['hemp', 'cannabis', 'cbd', 'cannabidiol'] },
    { re: /Yoga/i, terms: ['yoga', 'asana', 'pranayama'] },
    { re: /Wellness/i, terms: ['wellness', 'lifestyle', 'dinacharya', 'preventive'] },
    { re: /Siddha/i, terms: ['siddha'] },
    { re: /TrainingManuals/i, terms: ['training manual', 'certification'] },
    { re: /WebResources/i, terms: ['web resource'] },
    { re: /NCCIH/i, terms: ['nccih', 'complementary health'] },
  ];
  // Words too generic to be a topic on their own when a collection name is
  // used as the fallback term source.
  const GENERIC_NAME_WORDS = new Set([
    'ayur', 'ayurveda', 'online', 'app', 'apps', 'links', 'resources', 'digital',
    'library', 'centre', 'centres', 'center', 'centers', 'manual', 'manuals',
    'journals', 'web', 'theme', 'exploreayurveda', 'integration', 'innovation', 'evidence',
  ]);
  function termsFor(name) {
    const hit = COLLECTION_TERMS.find((c) => c.re.test(name));
    if (hit) return hit.terms;
    const cleaned = name
      .replace(/^\d+-/, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[^A-Za-z]+/g, ' ')
      .toLowerCase();
    return [...new Set(cleaned.split(' ').filter((w) => w.length > 2 && !GENERIC_NAME_WORDS.has(w)))];
  }
  const membersByCollection = {};
  for (const d of docs) for (const k of d.c || []) (membersByCollection[k] = membersByCollection[k] || []).push(d.i);
  const boostCollections = [];
  for (const col of collectionList) {
    if (THEME_KEYS.has(col.key)) continue;
    const keys = membersByCollection[col.key] || [];
    const terms = termsFor(col.name);
    if (!keys.length || !terms.length) continue;
    boostCollections.push({ collection: col.key, name: col.name, terms, keys });
  }
  await fs.writeFile(
    path.join(ROOT, 'functions', '_shared', 'collection-boost.json'),
    JSON.stringify({ collections: boostCollections }) + '\n',
  );
  console.log(
    'Collection boost:',
    boostCollections.map((c) => `${c.name}(${c.terms.length}t,${c.keys.length}k)`).join(', '),
  );

  const media = {};
  const perCollection = {};
  const pillars = {};
  for (const d of docs) {
    if (d.mt) media[d.mt] = (media[d.mt] || 0) + 1;
    for (const k of d.c || []) perCollection[k] = (perCollection[k] || 0) + 1;
    if (d.p) pillars[d.p] = (pillars[d.p] || 0) + 1;
  }
  const bytes = (await fs.stat(OUT_FILE)).size;
  console.log(`Lean docs: ${docs.length} (skipped ${skippedChildren} children, ${duplicates} duplicates) -> ${(bytes / 1e6).toFixed(1)} MB`);
  console.log('Media:', JSON.stringify(media));
  console.log('Pillars:', JSON.stringify(pillars));
  const top = Object.entries(perCollection).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([k, v]) => `${collectionNames[k] || k}:${v}`);
  console.log('Top collections:', top.join(', '));
}

main().catch((err) => {
  console.error('Lean build failed:', err.message);
  process.exit(1);
});
