/**
 * NVIDIA NIM embeddings, for the local model trial.
 *
 *   node scripts/eval-nvidia.mjs
 *
 * The live family is nemotron-3.5 (verified 200 OK on 2026-12-08):
 *
 *   nvidia/nemotron-3.5-embed-1b   2048-dim   1.2 s
 *   nvidia/nemotron-3.5-embed-8b   4096-dim   0.3 s
 *
 * Written beside scripts/lib/ollama-embed.mjs rather than inside it, so the
 * working ollama harness is not disturbed by a second provider being trialled —
 * a trial that breaks the working comparison is not a trial.
 *
 * The key is read through scripts/credentials.mjs and never printed.
 */

import { credMatch } from '../credentials.mjs';

export const NVIDIA_MODELS = {
  'nemotron-3.5-embed-1b': { dim: 2048 },
  'nemotron-3.5-embed-8b': { dim: 4096 },
};

/**
 * The key, through the one lookup that knows where credential files live
 * (scripts/credentials.mjs: ENV/ first, the workspace root second). Until
 * 2026-12-20 this read `../../Nvidia.env` directly, and every script calling it
 * failed with ENOENT once the files moved into ENV/.
 */
export function nvidiaKey() {
  const key = credMatch('Nvidia.env', /nvapi-[A-Za-z0-9_-]+/);
  if (!key) throw new Error('No nvapi- key in Nvidia.env (ENV/ or the workspace root)');
  return key;
}

/**
 * Embed texts. Batched, because the free tier is 40 requests/minute and one
 * text per request would need 11,429 requests for the corpus.
 *
 * `inputType` matters: these models are asymmetric, so a document and a query
 * are embedded differently. Passing a document where a query belongs loses real
 * ranking quality.
 */
export async function embedWithNvidia(texts, model, { inputType = 'passage', key } = {}) {
  const apiKey = key || nvidiaKey();
  const res = await fetch('https://integrate.api.nvidia.com/v1/embeddings', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: texts,
      input_type: inputType,
      encoding_format: 'float',
    }),
    signal: AbortSignal.timeout(120000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`NVIDIA ${model} returned HTTP ${res.status}: ${detail.slice(0, 200)}`);
  }

  const body = await res.json();
  const vectors = (body.data || [])
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    .map((d) => d.embedding);

  if (vectors.length !== texts.length) {
    throw new Error(`NVIDIA returned ${vectors.length} vectors for ${texts.length} texts`);
  }
  const expected = NVIDIA_MODELS[model]?.dim;
  if (expected && vectors[0]?.length !== expected) {
    throw new Error(
      `${model} returned ${vectors[0]?.length}-dim vectors, expected ${expected}. ` +
        `A different width cannot be compared against this index.`,
    );
  }
  return vectors;
}

/** Cosine over arrays of any length. */
export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Matryoshka truncation: keep the first N dimensions and renormalise.
 *
 * These models are trained for it — the leading dimensions carry the most
 * signal, so slicing is safe where slicing an arbitrary model would not be. It
 * is the only way to compare a 2048-dim embedder against a 384-dim index without
 * changing the index, and 2048→384 keeps most of the quality per the original
 * Matryoshka results.
 */
export function truncate(vector, dim) {
  if (vector.length <= dim) return vector;
  const out = vector.slice(0, dim);
  let mag = 0;
  for (const x of out) mag += x * x;
  const scale = mag ? 1 / Math.sqrt(mag) : 0;
  return out.map((x) => x * scale);
}