/**
 * Embedding through Ollama, for local trials.
 *
 *   node scripts/local-ask.mjs "your question"
 *
 * WHY THIS EXISTS
 *
 * A retrieval change used to be judged by deploying it: ASK AI went to
 * production, answers got slower and worse, and there was nothing to roll back
 * to. The rule that followed was that a change is verified locally before it is
 * deployed anywhere. This is the "locally" for retrieval — the question is
 * embedded on this machine and ranked against the local corpus, so a ranking
 * change can be judged without spending a single Workers AI, Zilliz or NVIDIA
 * call.
 *
 * THE MODEL IS all-minilm, NOT nomic-embed-text.
 *
 * This is the one decision in this file that is not a preference. The index is
 * 384 dimensions wide and was seeded with bge-small-en-v1.5; a vector from a
 * model of a different width cannot be compared in cosine space, and padding or
 * truncating one produces scores that look plausible and mean nothing (the same
 * rule functions/_shared/embed.ts enforces against cloud providers).
 *
 *   all-minilm          384-dim  the same width and family as bge-small → usable
 *   nomic-embed-text    768-dim  a different space → NOT usable against this index
 *   hs-embed-1          768-dim  ditto
 *
 * nomic-embed-text is still available, but only as an explicitly different
 * space to compare against (--model nomic-embed-text, which forces --local-only
 * ranking and refuses to write to the index). If you want to trial nomic as the
 * production embedding model, that is a re-index, not a swap.
 */

/**
 * The Ollama host. The default moved from 127.0.0.1 to the LAN box on 2026-12-09
 * because local Ollama stopped serving on this machine mid-session — every
 * script that embeds failed with ECONNREFUSED until the reachable host was
 * pointed at. `OLLAMA_HOST` still overrides it, so a machine with its own Ollama
 * can set the variable rather than edit this line.
 */
const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://192.168.1.22:11434';

/** The models this file will embed with, and what each one is good for. */
export const MODELS = {
  'all-minilm': {
    dim: 384,
    why: 'Same width and architecture family as the index model (bge-small-en-v1.5). Default for local trials.',
  },
  'all-minilm:latest': {
    dim: 384,
    why: 'Same width and architecture family as the index model (bge-small-en-v1.5). Default for local trials.',
  },
  'nomic-embed-text': {
    dim: 768,
    why: 'A different vector space. Usable only to compare ranking against, never to write to the index.',
  },
  'nomic-embed-text:latest': {
    dim: 768,
    why: 'A different vector space. Usable only to compare ranking against, never to write to the index.',
  },
};

export class LocalEmbeddingUnavailable extends Error {}

/** Is Ollama reachable, and is the model pulled? */
export async function checkOllama(model) {
  let tags;
  try {
    const res = await fetch(`${OLLAMA_HOST}/api/tags`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    tags = (await res.json()).models || [];
  } catch (err) {
    throw new LocalEmbeddingUnavailable(
      `Ollama is not reachable at ${OLLAMA_HOST} (${err.message}). Start it, then try again.`,
    );
  }
  const names = tags.map((t) => t.name);
  if (!names.some((n) => n === model || n.startsWith(`${model}:`) || n === `${model}:latest`)) {
    throw new LocalEmbeddingUnavailable(
      `Model "${model}" is not pulled. Available: ${names.join(', ') || '(none)'}. ` +
        `Pull it with: ollama pull ${model}`,
    );
  }
  return names;
}

/**
 * Embed texts with Ollama. `input_type` matters for the asymmetric models:
 * nomic-embed-text separates document from query with a task hint, and using
 * "search_query" for a document (or vice versa) costs real ranking quality.
 *
 * Ollama's /api/embed returns one vector per input, in order.
 */
export async function embedWithOllama(texts, model, { inputType } = {}) {
  const body = { model, input: texts };
  if (inputType) body.input_type = inputType;

  const res = await fetch(`${OLLAMA_HOST}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new LocalEmbeddingUnavailable(
      `Ollama returned HTTP ${res.status} for ${model}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
    );
  }

  const out = await res.json();
  const vectors = out.embeddings || [];
  if (vectors.length !== texts.length) {
    throw new LocalEmbeddingUnavailable(
      `Ollama returned ${vectors.length} vectors for ${texts.length} texts.`,
    );
  }

  const expected = MODELS[model]?.dim;
  if (expected && vectors[0] && vectors[0].length !== expected) {
    throw new LocalEmbeddingUnavailable(
      `${model} returned ${vectors[0].length}-dimension vectors, expected ${expected}. ` +
        `A different width cannot be compared against this index.`,
    );
  }
  return vectors;
}

/** Cosine similarity, the same metric the cloud stores use. */
export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}