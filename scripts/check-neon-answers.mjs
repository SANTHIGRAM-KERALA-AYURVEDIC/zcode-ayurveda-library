/** Count filled ask_ai_answer rows on Neon records and sample one (truncated). Read-only. */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { neon } from '@neondatabase/serverless';

const sql = neon(readNeonUrl());
const q = async (t) => { const r = await sql.query(t); return Array.isArray(r) ? r : r.rows; };

const n = await q("SELECT COUNT(*)::int AS n FROM records WHERE ask_ai_answer IS NOT NULL AND ask_ai_answer <> ''");
console.log('records with ask_ai_answer:', n[0].n);

const s = await q("SELECT zotero_key, title, LEFT(ask_ai_answer, 220) AS a FROM records WHERE ask_ai_answer IS NOT NULL AND ask_ai_answer <> '' LIMIT 1");
if (s[0]) {
  console.log('sample', s[0].zotero_key, '|', String(s[0].title).slice(0, 50));
  console.log('  ', String(s[0].a).replace(/\n/g, ' '));
}
process.exit(0);
