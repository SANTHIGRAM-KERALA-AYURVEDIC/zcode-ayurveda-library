/** Check a single key's presence in Neon records / record_vectors. Read-only. */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { neon } from '@neondatabase/serverless';

const key = process.argv[2] || 'DECJLKKU';
const sql = neon(readNeonUrl());
const q = async (t, p) => { const r = await sql.query(t, p); return Array.isArray(r) ? r : r.rows; };

const rec = await q(
  "SELECT zotero_key, (abstract IS NOT NULL AND abstract <> '') AS has_abs FROM records WHERE zotero_key = $1",
  [key],
);
console.log('records row:', JSON.stringify(rec));
const vec = await q('SELECT zotero_key FROM record_vectors WHERE zotero_key = $1', [key]);
console.log('vector row:', JSON.stringify(vec));
const all = await q('SELECT COUNT(*)::int AS n FROM records');
console.log('records total:', all[0].n);
process.exit(0);
