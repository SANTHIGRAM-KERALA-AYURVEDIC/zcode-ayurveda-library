/**
 * Seed a local PostgreSQL from the D1 backup + OpenCode final list.
 *
 *   node scripts/seed-pg-local.mjs
 *
 * Reads:
 *   backups/2026-12-20T04-26-48/d1/*.json        — D1 mirror tables
 *   OPENCODE/Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.csv — OpenCode final list
 *
 * Writes:
 *   .local-trial/pg-seed.sql                    — complete seed SQL for local PostgreSQL
 *
 * Run the SQL locally:  psql -h localhost -U <user> -d <db> -f .local-trial/pg-seed.sql
 * Then import to Neon: pg_dump ... | psql "<NEON connection string>"
 *
 * Nothing is written to Neon here. Production is not touched.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const PROTO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WS_ROOT = path.join(PROTO_ROOT, '..', '..');
const BACKUP_DIR = path.join(PROTO_ROOT, 'backups', '2026-12-20T04-26-48', 'd1');
const OPCODE_CSV = path.join(WS_ROOT, 'OPENCODE', 'Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.csv');
const OUT_DIR = path.join(PROTO_ROOT, '.local-trial');
const OUT_SQL = path.join(OUT_DIR, 'pg-seed.sql');

const TABLES = [
  // zotero_items first — other tables reference records(zotero_key)
  'zotero_items',
  'audit_log', 'carousel_settings', 'collection_items', 'collections',
  'login_attempts', 'pins', 'post_dates', 'record_terms',
  'status_checks', 'sync_cursor', 'users', 'vector_items',
  // 'rate_limits' excluded — repopulated by setup-cloudflare-rate-limiting.mjs
];

// Column mapping from D1 zotero_items to records schema
const RECORD_COLUMNS = [
  'zotero_key', 'title', 'authors', 'year', 'journal',
  'tags', 'pillar', 'doi', 'abstract', 'abstract_kind',
];

function sqlValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  const s = String(v);
  return "'" + s.replace(/'/g, "''") + "'";
}

function insert(table, columns, values) {
  const cols = columns.map((c) => '"' + c + '"').join(', ');
  const vals = values.map((v) => sqlValue(v)).join(', ');
  return 'INSERT INTO ' + table + ' (' + cols + ') VALUES (' + vals + ');\n';
}

function readTable(table) {
  const file = path.join(BACKUP_DIR, table + '.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8'));
}

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && i + 1 < line.length && line[i + 1] === '"') { cur += '"'; i++; continue; }
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      fields.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return { fields: fields.map((f) => f.replace(/^"|"$/g, '')), inQuotes };
}

function mapRecord(row) {
  const abstract = row.abstract || row.abstractNote || '';
  const hasFull = abstract.length > 400;
  return {
    zotero_key: row.zotero_key || row.key || '',
    title: row.title || '',
    authors: row.authors || row.creatorSummary || '',
    year: row.year ? Number(row.year) : null,
    journal: row.publication || row.journal || '',
    tags: row.tags || '',
    pillar: row.pillar || '',
    doi: row.doi || '',
    abstract: hasFull ? abstract.slice(0, 4000) : '',
    abstract_kind: hasFull ? 'full' : 'fragment',
  };
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });

  const lines = [];
  lines.push('-- G.O.A.L. library — PostgreSQL seed (Phase 1, TEST only)');
  lines.push('-- Generated from D1 backup 2026-12-20T04-26-48 + OpenCode final list');
  lines.push('-- Run: psql -h localhost -U <user> -d <db> -f .local-trial/pg-seed.sql');
  lines.push('-- Then: pg_dump <db> | psql "<NEON connection string>"');
  lines.push('');

  // ---- D1 tables ----
  let zoteroCount = 0;
  for (const table of TABLES) {
    const rows = readTable(table);
    if (rows.length === 0) continue;

    if (table === 'zotero_items') {
      // Map to records schema
      for (const row of rows) {
        const r = mapRecord(row);
        lines.push(insert('records', RECORD_COLUMNS, RECORD_COLUMNS.map((c) => r[c])));
        zoteroCount++;
      }
      continue;
    }
  }

  // ---- OpenCode final list → update records with ASK_AI_Answer, fill neighbours & glossary ----
  let answerCount = 0;
  let neighbourCount = 0;
  let glossaryCount = 0;
  let colMap = null;

  if (existsSync(OPCODE_CSV)) {
    const rl = createInterface({
      input: createReadStream(OPCODE_CSV, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });

    let pendingLine = '';
    let pendingInQuotes = false;

    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) continue;

      // Accumulate lines until all quotes are balanced (CSV fields can span lines)
      if (pendingInQuotes) {
        pendingLine += '\n' + line;
      } else {
        pendingLine = line;
      }

      const { fields, inQuotes } = parseCsvLine(pendingLine);
      if (inQuotes) {
        pendingInQuotes = true;
        continue;
      }
      pendingInQuotes = false;

      if (!colMap) {
        colMap = {};
        for (let i = 0; i < fields.length; i++) colMap[fields[i]] = i;
        const needed = ['Zotero_Key', 'ASK_AI_Answer'];
        const missing = needed.filter((n) => colMap[n] === undefined);
        if (missing.length > 0) {
          console.log('Warning: OpenCode CSV missing columns: ' + missing.join(', '));
        }
        continue;
      }

      const ciMap = {};
      for (const k of Object.keys(colMap)) ciMap[k.toLowerCase()] = colMap[k];
      const get = (name) => {
        const i = ciMap[name.toLowerCase()];
        return i !== undefined && i < fields.length ? fields[i] : '';
      };

      const zkey = get('Zotero_Key');
      const answer = get('ASK_AI_Answer');
      if (zkey && answer) {
        // Update the records table with the composed answer (served as-is)
        lines.push(`UPDATE records SET ask_ai_answer = ${sqlValue(answer)} WHERE zotero_key = ${sqlValue(zkey)};\n`);
        answerCount++;

        // Neighbours: Semantic_GOAL_IDs_Top5 | Semantic_GOAL_Terms_Top5 | Semantic_Scores_Top5
        const idList = get('Semantic_GOAL_IDs_Top5');
        const termList = get('Semantic_GOAL_Terms_Top5');
        const scoreList = get('Semantic_Scores_Top5');
        if (idList) {
          const ids = idList.split('|').map((s) => s.trim()).filter(Boolean);
          const scores = scoreList.split('|').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
          for (let r = 0; r < Math.min(ids.length, 5); r++) {
            lines.push(insert('record_neighbours', ['zotero_key', 'neighbour_key', 'score', 'rank'], [
              zkey, ids[r], scores[r] || 0, r + 1,
            ]));
            neighbourCount++;
          }
        }

        // Glossary: Semantic_Top1_Gloss + Semantic_Match_Source
        const gloss = get('Semantic_Top1_Gloss');
        const src = get('Semantic_Match_Source');
        if (gloss) {
          lines.push(insert('glossary', ['concept', 'english', 'source'], [
            gloss, gloss, src || 'opencode',
          ]));
          glossaryCount++;
        }
      }
    }
  } else {
    console.log('OpenCode final list not found at', OPCODE_CSV);
  }

  writeFileSync(OUT_SQL, lines.join('\n') + '\n', 'utf8');

  console.log('Seed SQL written:', OUT_SQL);
  console.log('  records:       ', zoteroCount);
  console.log('  ask_answers:   ', answerCount, '(updates to records table)');
  console.log('  record_neighbours: ', neighbourCount);
  console.log('  glossary:      ', glossaryCount);
  console.log('  D1 tables:     ', TABLES.length);
  console.log('');
  console.log('Next:');
  console.log('  1. psql -f scripts/lib/pg-schema.sql   (create schema)');
  console.log('  2. psql -f .local-trial/pg-seed.sql    (load data)');
  console.log('  3. pg_dump <db> | psql "<NEON connection string>"  (import to Neon)');
  console.log('  4. Production untouched — TEST only.');
}

main().catch((err) => {
  console.error('seed-pg-local failed:', err);
  process.exit(1);
});
