/**
 * Print Neon row counts (record_vectors vs records needing embeddings, ask_answers).
 * Read-only probe. Never prints the connection string.
 */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { neon } from '@neondatabase/serverless';

const sql = neon(readNeonUrl());
const rows = async (q) => {
  const r = await sql.query(q);
  return Array.isArray(r) ? r : r.rows;
};

try {
  const tables = await rows("SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name");
  console.log('tables:', tables.map((t) => t.table_name).join(', '));
} catch (e) { console.error('tables ERR:', e.message); }

for (const [label, q] of [
  ['record_vectors', 'SELECT COUNT(*)::int AS n FROM record_vectors'],
  ["records with abstract", "SELECT COUNT(*)::int AS n FROM records WHERE abstract IS NOT NULL AND abstract <> ''"],
]) {
  try {
    const r = await rows(q);
    console.log(label + ':', r[0].n);
  } catch (e) { console.error(label, 'ERR:', e.message); }
}
process.exit(0);
