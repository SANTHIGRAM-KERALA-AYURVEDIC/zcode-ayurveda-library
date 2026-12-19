/**
 * Seeding a database from a backup: one implementation, called by the scripts
 * that need it.
 *
 * It lives here because it was written twice — once in seed-test-schema.mjs and
 * once inside deploy-test.mjs — and two copies drifted apart, so the test
 * database seeded while the test deploy did not. A routine in two places is a
 * routine that is fixed in one place.
 *
 * Three things about the D1 HTTP API that this encodes:
 *   1. Bound values go in the request body as `params`. A statement holding `?`
 *      marks with no params fails with "Wrong number of parameter bindings", not
 *      with a clearer error about the missing list.
 *   2. A statement may bind at most 90 values, so the number of rows per
 *      statement is the column count divided into 90 — not a fixed row count.
 *   3. The database id is a uuid. Passing the parameter array where the uuid
 *      belongs produces "Invalid property: databaseId => Invalid uuid", which
 *      names a problem elsewhere than the one it is.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ACCOUNT = 'a6ccff0a3b9454a9bca8864c20535384';

export const PROD_D1 = 'aac9af27-8a64-4057-94bb-9c6cedd3a697';
export const TEST_D1 = '472586c5-30da-4c0d-9195-596bf83479d7';

/** One statement against one database. */
export async function d1(sql, databaseId, params, token) {
  const body = params && params.length ? { sql, params } : { sql };
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${databaseId}/query`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  const payload = await res.json();
  if (!payload.success) throw new Error(JSON.stringify(payload.errors));
  return payload.result?.[0] || {};
}

/** Rows per statement, from the column count, under the 90-binding cap. */
function chunkFor(rows) {
  return Math.max(1, Math.floor(90 / Math.max(1, Object.keys(rows[0]).length)));
}

/**
 * Copy the schema of production's own catalogue into `databaseId`. The DDL is
 * read from production rather than re-typed here, and CREATE TABLE is made
 * idempotent so a re-run is not an error.
 */
export async function copySchema(databaseId, token) {
  const cat = await d1(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    PROD_D1,
    [],
    token,
  );
  const ddls = (cat.results || []).map((r) => r.sql).filter(Boolean);
  let ok = 0;
  for (const ddl of ddls) {
    const safe = ddl.replace(/^CREATE TABLE\b/i, 'CREATE TABLE IF NOT EXISTS');
    try {
      await d1(safe, databaseId, [], token);
      ok += 1;
    } catch (err) {
      console.log('  skipped:', String(err.message).slice(0, 90));
    }
  }
  console.log(`schema: ${ok} of ${ddls.length} statements present in the test database`);
  return ddls.length;
}

/**
 * Fill `databaseId` from the newest backups/<timestamp>/d1/ directory.
 * Returns the number of rows written, or 0 when there is no backup.
 */
export async function seedFromBackup(databaseId, backupsDir, token) {
  if (!existsSync(backupsDir)) {
    console.log('no backups directory — the database starts empty');
    return 0;
  }
  const dirs = readdirSync(backupsDir).sort().reverse();
  if (!dirs.length) return 0;
  const d1dir = path.join(backupsDir, dirs[0], 'd1');
  if (!existsSync(d1dir)) return 0;
  console.log(`seeding from ${dirs[0]}`);

  let written = 0;
  for (const f of readdirSync(d1dir).filter((x) => x.endsWith('.json'))) {
    const table = f.replace(/\.json$/, '');
    const rows = JSON.parse(readFileSync(path.join(d1dir, f), 'utf8'));
    if (!rows.length) {
      console.log(`  ${table.padEnd(20)} empty`);
      continue;
    }
    const size = chunkFor(rows);
    for (let i = 0; i < rows.length; i += size) {
      const part = rows.slice(i, i + size);
      const cols = Object.keys(part[0]);
      const marks = part.map(() => `(${cols.map(() => '?').join(',')})`).join(', ');
      const params = part.flatMap((r) => cols.map((c) => (r[c] === undefined ? null : r[c])));
      await d1(
        `INSERT OR REPLACE INTO ${table} (${cols.join(',')}) VALUES ${marks}`,
        databaseId,
        params,
        token,
      );
      written += part.length;
    }
    console.log(`  ${table.padEnd(20)} ${rows.length} rows`);
  }
  return written;
}