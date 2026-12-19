/**
 * Does the NVIDIA key embed at all, and with which model?
 *
 *   node scripts/test-nvidia-embeddings.mjs
 *
 * The repo records a 2026-12-04 finding that this key returns 404 for every
 * embedding model, tested against `nvidia/nv-embed-v1` — a model that has since
 * been retired. The question is not settled for the newer names, and it decides
 * whether an NVIDIA-hosted embedder is available to GOAL at all before any
 * re-index is planned around one.
 *
 * Never prints the key.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const KEY = readFileSync(path.resolve(ROOT, '../../Nvidia.env'), 'utf8')
  .match(/nvapi-[A-Za-z0-9_-]+/)?.[0];

if (!KEY) {
  console.error('No nvapi- key found in ../../Nvidia.env');
  process.exit(1);
}

const TEXT = 'Vata dosha consists of air and space elements';

/**
 * The models that work, from llm.ts:19-22 — recorded from a live probe on
 * 2026-12-04, and confirmed again by effect below rather than trusted.
 *
 *   nvidia/nemotron-3.5-embed-1b   2048-dim, 1.2 s
 *   nvidia/nemotron-3.5-embed-8b   4096-dim, 0.8 s
 *
 * The retired names are probed too, because the wrong ones are instructive:
 * everything on the old nv-embed* family returns 410 Gone, which is why
 * functions/_shared/embed.ts's comment ("the functions are not provisioned on
 * that account") misdiagnoses it. The endpoint and the key are fine; the models
 * reached end of life.
 */
const LIVE_MODELS = ['nvidia/nemotron-3.5-embed-1b', 'nvidia/nemotron-3.5-embed-8b'];

const MODELS = [...LIVE_MODELS, 'nvidia/nemotron-3-embed-1b', 'nvidia/nv-embed-v1'];

async function probe(model) {
  const started = Date.now();
  let res;
  try {
    res = await fetch('https://integrate.api.nvidia.com/v1/embeddings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: [TEXT], input_type: 'passage', encoding_format: 'float' }),
      signal: AbortSignal.timeout(45000),
    });
  } catch (err) {
    return { model, status: `network: ${err.message}`, dims: null, ms: Date.now() - started };
  }

  const ms = Date.now() - started;
  let body = '';
  try {
    body = await res.text();
  } catch {
    return { model, status: res.status, dims: null, ms };
  }

  let dims = null;
  try {
    const j = JSON.parse(body);
    dims = j.data?.[0]?.embedding?.length ?? null;
  } catch { /* not JSON */ }

  return { model, status: res.status, dims, ms, hint: body.slice(0, 160) };
}

const rows = [];
for (const m of MODELS) rows.push(await probe(m));

console.log(`\nNVIDIA embeddings endpoint — probe of ${MODELS.length} model names\n`);
for (const r of rows) {
  const dim = r.dims ? `${r.dims}-dim` : 'no vector';
  const ok = r.status === 200 ? 'OK  ' : 'FAIL';
  console.log(`  ${ok} ${String(r.status).padEnd(6)} ${dim.padEnd(9)} ${String(r.ms).padStart(6)}ms  ${r.model}`);
  if (r.status !== 200 && r.hint) console.log(`       ${r.hint}`);
}

const good = rows.filter((r) => r.status === 200);
console.log(`\n${good.length} of ${MODELS.length} model names embed successfully.`);
if (good.length) {
  console.log('The key DOES have embeddings on at least one model — the 2026-12-04 finding is superseded.');
  console.log('Widest available dimension:', Math.max(...good.map((r) => r.dims || 0)));
} else {
  console.log('No model embeds — the 2026-12-04 finding still stands.');
}