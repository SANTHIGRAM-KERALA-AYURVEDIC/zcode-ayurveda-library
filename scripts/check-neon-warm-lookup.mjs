/** Simulate ask.ts's warm-answer lookup for a pinned key. Read-only. */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { neon } from '@neondatabase/serverless';

const key = process.argv[2] || '26F955S6';
const sql = neon(readNeonUrl());
const rows = await sql.query('SELECT answer FROM ask_answers WHERE zotero_key = $1', [key]);
const r = Array.isArray(rows) ? rows : rows.rows;
if (r.length === 0) {
  console.log('no warm answer for', key);
} else {
  console.log('warm hit for', key, '| answer chars:', r[0].answer.length, '| head:', String(r[0].answer).slice(0, 90).replace(/\n/g, ' '));
}
process.exit(0);
