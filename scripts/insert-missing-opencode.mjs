/**
 * Generate INSERT SQL for OpenCode records missing from D1 mirror.
 *
 *   node scripts/insert-missing-opencode.mjs
 *
 * Reads:
 *   .local-trial/d1_keys.txt           — D1 zotero keys
 *   OPENCODE/Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.csv — OpenCode final list
 *
 * Writes:
 *   .local-trial/insert-missing-opencode.sql — INSERT statements for missing records
 *
 * Nothing is written to Neon here. Run the SQL locally, then pg_dump to Neon.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

const PROTO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const WS_ROOT = path.join(PROTO_ROOT, '..', '..');
const D1_KEYS_FILE = path.join(PROTO_ROOT, '.local-trial', 'd1_keys.txt');
const OPCODE_CSV = path.join(WS_ROOT, 'OPENCODE', 'Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.csv');
const OUT_DIR = path.join(PROTO_ROOT, '.local-trial');
const OUT_SQL = path.join(OUT_DIR, 'insert-missing-opencode.sql');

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
  return fields.map((f) => f.replace(/^"|"$/g, ''));
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });

  // D1 keys
  const d1Keys = new Set();
  const d1Content = readFileSync(D1_KEYS_FILE, 'utf8');
  for (const line of d1Content.split('\n')) {
    const k = line.trim();
    if (k) d1Keys.add(k);
  }
  console.log('D1 keys:', d1Keys.size);

  // OpenCode keys
  const opencodeRows = {};
  const opencodeKeys = new Set();

  if (!existsSync(OPCODE_CSV)) {
    console.log('OpenCode final list not found at', OPCODE_CSV);
    process.exit(1);
  }

  const rl = createInterface({
    input: createReadStream(OPCODE_CSV, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let colMap = null;
  let pendingLine = '';
  let pendingInQuotes = false;

  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;

    if (pendingInQuotes) {
      pendingLine += '\n' + line;
    } else {
      pendingLine = line;
    }

    // Simple quote balance check
    const quoteCount = (pendingLine.match(/"/g) || []).length;
    if (quoteCount % 2 !== 0) {
      pendingInQuotes = true;
      continue;
    }
    pendingInQuotes = false;

    if (!colMap) {
      const header = parseCsvLine(pendingLine);
      colMap = {};
      for (let i = 0; i < header.length; i++) colMap[header[i]] = i;
      continue;
    }

    const fields = parseCsvLine(pendingLine);
    const ciMap = {};
    for (const k of Object.keys(colMap)) ciMap[k.toLowerCase()] = colMap[k];
    const get = (name) => {
      const i = ciMap[name.toLowerCase()];
      return i !== undefined && i < fields.length ? fields[i] : '';
    };

    const zkey = get('Zotero_Key');
    if (zkey) {
      opencodeKeys.add(zkey);
      opencodeRows[zkey] = fields;
    }
  }

  console.log('OpenCode keys:', opencodeKeys.size);

  const missingKeys = [...opencodeKeys].filter((k) => !d1Keys.has(k));
  console.log('OpenCode keys NOT in D1:', missingKeys.size);

  const lines = [];
  lines.push('-- Insert OpenCode records missing from D1 mirror');
  lines.push('-- Generated from OpenCode final list vs D1 zotero_keys');
  lines.push('');

  let inserted = 0;
  for (const zkey of missingKeys.sort()) {
    const f = opencodeRows[zkey];
    const get = (name) => {
      const i = colMap[name];
      return i !== undefined && i < f.length ? f[i] : '';
    };

    const abstract = get('Abstract') || '';
    const hasFull = abstract.length > 400;

    lines.push(insert('records', [
      'zotero_key', 'title', 'authors', 'year', 'journal',
      'tags', 'pillar', 'doi', 'abstract', 'abstract_kind',
      'ask_ai_answer', 'curator_status',
    ], [
      zkey,
      get('Title') || '',
      get('Authors') || '',
      get('Year') ? Number(get('Year')) : null,
      get('PublicationTitle') || '',
      get('Tags') || '',
      get('Pillar') || '',
      get('DOI') || '',
      hasFull ? abstract.slice(0, 4000) : '',
      hasFull ? 'full' : 'fragment',
      get('ASK_AI_Answer') || '',
      get('Curator_Status') || 'Needs review',
    ]));
    inserted++;
  }

  writeFileSync(OUT_SQL, lines.join('\n') + '\n', 'utf8');

  console.log('Missing records to insert:', inserted);
  console.log('SQL written:', OUT_SQL);
}

main().catch((err) => {
  console.error('insert-missing-opencode failed:', err);
  process.exit(1);
});
