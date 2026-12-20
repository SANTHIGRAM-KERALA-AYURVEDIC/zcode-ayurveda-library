/**
 * Phase 4 parity proof: Neon pgvector and Zilliz must rank the same corpus the
 * same way for the same query vector. Takes F6EZZAGI's vector from Zilliz,
 * runs a top-10 search in BOTH stores, and reports where Y2QX56TV lands.
 * Read-only.
 */
import { readNeonUrl } from './lib/read-neon-url.mjs';
import { zillizConfig } from './zilliz-credentials.mjs';
import { neon } from '@neondatabase/serverless';

const { apiKey, host, collection } = zillizConfig();

async function zilliz(endpoint, body) {
  const res = await fetch(`${host}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await res.json();
  if (!res.ok || (typeof payload.code === 'number' && payload.code !== 0)) {
    throw new Error(`${endpoint} → ${payload.message || 'failed'}`);
  }
  return payload;
}

// 1. F6EZZAGI's vector, as Zilliz stores it
const got = await zilliz('/v2/vectordb/entities/query', {
  collectionName: collection,
  filter: 'zkey == "F6EZZAGI"',
  outputFields: ['zkey', 'vector'],
  limit: 1,
});
const qvec = got.data[0].vector;
console.log('query vector from Zilliz, dims:', qvec.length);

// 2. Zilliz top-10 (COSINE — the runtime's metric)
const zs = await zilliz('/v2/vectordb/entities/search', {
  collectionName: collection,
  data: [qvec],
  annsField: 'vector',
  limit: 10,
  outputFields: ['zkey', 'title'],
  searchParams: { metricType: 'COSINE' },
});
console.log('\nZILLIZ top10:');
let zRank = 0;
for (const row of zs.data) {
  zRank++;
  console.log(`#${zRank} ${row.zkey} score=${Number(row.distance).toFixed(4)}${row.zkey === 'Y2QX56TV' ? '  <-- SIBLING' : ''}`);
}

// 3. Neon top-10 with the identical vector
const sql = neon(readNeonUrl());
const q = async (t, p) => { const r = await sql.query(t, p); return Array.isArray(r) ? r : r.rows; };
const vn = await q(
  `SELECT rv.zotero_key, rv.embedding <=> $1::vector(384) AS dist
   FROM record_vectors rv WHERE rv.zotero_key != 'F6EZZAGI'
   ORDER BY dist LIMIT 10`,
  ['[' + qvec.map((v) => Number(Number(v).toFixed(6))).join(',') + ']'],
);
console.log('\nNEON top10:');
let nRank = 0;
for (const row of vn) {
  nRank++;
  console.log(`#${nRank} ${row.zotero_key} dist=${Number(row.dist).toFixed(4)}${row.zotero_key === 'Y2QX56TV' ? '  <-- SIBLING' : ''}`);
}
process.exit(0);
