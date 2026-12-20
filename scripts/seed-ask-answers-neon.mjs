/**
 * Create Neon's ask_answers store (the migration-011 shape, Postgres dialect)
 * and fill it from records.ask_ai_answer — OPENCODE's 11,709 composed answers,
 * the store's first content per the owner's ruling (D-2026-021, served as-is).
 *
 *   node scripts/seed-ask-answers-neon.mjs
 *
 * Idempotent: ON CONFLICT (zotero_key) DO NOTHING. Writes one new table only.
 */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { neon } from '@neondatabase/serverless';

const sql = neon(readNeonUrl());
const q = async (t) => { const r = await sql.query(t); return Array.isArray(r) ? r : r.rows; };

await q(`
  CREATE TABLE IF NOT EXISTS ask_answers (
    id         BIGSERIAL PRIMARY KEY,
    zotero_key TEXT UNIQUE REFERENCES records(zotero_key) ON DELETE CASCADE,
    question   TEXT NOT NULL,
    answer     TEXT NOT NULL,
    sources    TEXT NOT NULL DEFAULT '[]',
    kind       TEXT NOT NULL DEFAULT 'record',
    strategy   TEXT NOT NULL DEFAULT 'opencode-final',
    origin     TEXT NOT NULL DEFAULT 'generated',
    status     TEXT NOT NULL DEFAULT 'serving',
    hits       INTEGER NOT NULL DEFAULT 0,
    withheld   INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )
`);
await q('CREATE INDEX IF NOT EXISTS ask_answers_key ON ask_answers(zotero_key)');
await q("CREATE INDEX IF NOT EXISTS ask_answers_status ON ask_answers(status)");

const before = await q('SELECT COUNT(*)::int AS n FROM ask_answers');
const ins = await q(`
  INSERT INTO ask_answers (zotero_key, question, answer)
  SELECT r.zotero_key, r.title, r.ask_ai_answer
  FROM records r
  WHERE r.ask_ai_answer IS NOT NULL AND r.ask_ai_answer <> ''
  ON CONFLICT (zotero_key) DO NOTHING
`);
const after = await q('SELECT COUNT(*)::int AS n FROM ask_answers');
console.log('ask_answers before:', before[0].n, '→ after:', after[0].n);
process.exit(0);
