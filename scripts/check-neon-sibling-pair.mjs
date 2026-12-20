/**
 * Phase 4 proof: the sibling pair (Matanaga / Matangaliilaa) ranks in Neon pgvector.
 * Takes F6EZZAGI's stored vector, runs nearest-neighbor (cosine distance), and
 * reports where Y2QX56TV lands. Read-only.
 */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { neon } from '@neondatabase/serverless';

const sql = neon(readNeonUrl());
const q = async (t, p) => { const r = await sql.query(t, p); return Array.isArray(r) ? r : r.rows; };

const pair = await q("SELECT zotero_key FROM record_vectors WHERE zotero_key IN ('F6EZZAGI','Y2QX56TV')");
console.log('pair vectors present:', pair.map((p) => p.zotero_key).join(', '));

const nn = await q(`
  SELECT rv.zotero_key, r.title, rv.embedding <=> (SELECT embedding FROM record_vectors WHERE zotero_key = 'F6EZZAGI') AS dist
  FROM record_vectors rv JOIN records r ON r.zotero_key = rv.zotero_key
  WHERE rv.zotero_key != 'F6EZZAGI'
  ORDER BY dist
  LIMIT 10
`);
let rank = 0;
for (const row of nn) {
  rank++;
  const mark = row.zotero_key === 'Y2QX56TV' ? '  <-- SIBLING' : '';
  console.log(`#${rank} ${row.zotero_key} dist=${Number(row.dist).toFixed(4)} ${String(row.title).slice(0, 50)}${mark}`);
}
process.exit(0);
