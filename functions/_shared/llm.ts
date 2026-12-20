/**
 * The generation layer: NVIDIA NIM.
 *
 * Embeddings and semantic search live on Cloudflare (Workers AI + Zilliz), seeded
 * with bge-small-en-v1.5 at 384 dims. The language model lives on NVIDIA.
 *
 * Verified live 2026-12-04, on a grounded RAG prompt over four real records:
 *
 *   nvidia/nemotron-3-ultra-550b-a55b   200 in 6.1 s, 259 tokens, correct [1] citation ✓
 *   z-ai/glm-5.3-flash                  200 in 14.1 s, 287 tokens, more hedged
 *   mistralai/mistral-large-4-1t-a52b   200 but 51 s for 72 tokens — the 1T reasoning
 *                                        model burns its budget on reasoning_tokens
 *                                        and is unusable at query time
 *
 * Not usable on this key: meta/llama-3.1-8b-instruct (410, retired), nvidia/nv-embed-v1
 * (410, retired), google/gemma-3-4b-it / nv-embedqa-mistral-7b-v2 / snowflake-arctic-embed-l
 * (404, not provisioned), moonshotai/kimi-k3.1-pro (503 queue, transient).
 *
 * NVIDIA embeddings DO work here — nemotron-3.5-embed-1b is 2048-dim in 1.2 s and
 * -8b is 4096-dim in 0.8 s. They are a genuine quality upgrade over bge-small, but
 * adopting them means re-indexing the whole collection, so that is a deliberate
 * decision rather than a swap made in passing.
 */

/**
 * Ordered list of models on the NVIDIA key, tried in order.
 *
 * `nemotron-3-ultra-550b-a55b` stays first: it is down today on NVIDIA's side
 * (a temporary outage, verbatim from the operator), not retired — so it is
 * retried when it recovers. Every `400 DEGRADED`, `410`, `404` or timeout moves
 * to the next. Measured live 2026-12-20 on the endpoint's own eight real cases:
 * nemotron-3.5-super-vl-120b-a12b 8/8 grounded (89 s),
 * nemotron-3.5-lightning-30b-a3b 8/8 (149 s), z-ai/glm-5.3-flash 8/8 (65 s),
 * qwen/qwen4-35b-a3b 8/8 (175 s) — nothing served raw, every number in each
 * answer in the record it cited.
 *
 * The non-Nemotron models stay after the Nemotron ones; whether they remain is
 * one line of configuration for the operator (D-2026-020; plan C-10 withdrawn).
 */
export const NVIDIA_MODELS: string[] = [
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'z-ai/glm-5.3-flash',
  'qwen/qwen4-35b-a3b',
];

const ENDPOINT = 'https://integrate.api.nvidia.com/v1/chat/completions';

export interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface NvidiaOptions {
  apiKey: string;
  model?: string;
  messages: Message[];
  temperature?: number;
  maxTokens?: number;
  /**
   * Send the model's thinking control through to the chat template.
   *
   * Default false, and it is the single biggest lever on this endpoint's cost. A
   * reasoning pass is spent before the JSON arrives and billed against the same
   * completion budget the answer needs: measured on 2026-12-09 against
   * nemotron-3-ultra-550b, `{ thinking: true }` returned 1,559 completion tokens
   * of which 922 were reasoning and took 35.3s; `{ thinking: false }` returned
   * 418 tokens, 0 reasoning, in 8.4s — and both produced a grounded JSON answer
   * with a verbatim span per claim. The default left it on: 878 tokens, 228 of
   * them reasoning, 27.9s.
   *
   * So the default is off. A caller that wants the reasoning can ask for it, and
   * the parse path neither needs nor reads it.
   */
  thinking?: boolean;
  /** Abort so a hung generation cannot hold a request open indefinitely. */
  timeoutMs?: number;
}

export class LlmUnavailable extends Error {}

/**
 * Enough for a grounded answer WITH its claim spans.
 *
 * This was 700 on the assumption that the model answers directly, so the budget
 * was the answer length. The span-grounded reply shape broke that assumption:
 * every claim quotes a verbatim span from its record, so a six-record answer
 * runs 1,500–2,500 tokens. At 700 the reply was cut off mid-sentence, the JSON
 * did not parse, and the caller published the fragment. Measured on the live
 * endpoint 2026-12-09: a seven-record answer stopped at ~700 tokens inside the
 * third claim's span.
 *
 * A cap is not a charge — the reply is only as long as the answer it carries.
 */
const DEFAULT_MAX_TOKENS = 2000;

/**
 * Does the reply carry the answer object a JSON prompt asked for?
 *
 * This is the criterion that decides "usable turn", and it is deliberately not
 * a citation marker. The operator's leaked reply on 2026-12-09 opens with "This
 * is record [1] in the provided records" — a reasoning turn that itself names a
 * bracketed number — so a marker test reads its own preamble as an answer.
 * What settles it is a parsed object with text in its `answer` field, which a
 * thinking block never has.
 */
export function hasAnswerJson(text = '') {
  const parsed = extractJson(text);
  if (!parsed || typeof parsed !== 'object') return false;
  const answer = parsed.answer;
  return typeof answer === 'string' && answer.trim().length > 0;
}

/**
 * Is this the model's own reasoning rather than an answer?
 *
 * Nemotron-550 intermittently returns its thinking ("The user is asking
 * about…") in `content` instead of the answer. For a caller that expects prose —
 * the curator draft — reasoning phrasing with no answer object is reliably the
 * wrong turn, so this is the retry signal.
 *
 * TWO VERSIONS OF THIS GUARD BOTH SHIPPED AND BOTH WERE WRONG. It read
 * `/[d+]/` — the letter "d" or a plus sign anywhere — and every English sentence
 * contains a "d", so a leaked reasoning block passed as "it cited something".
 * Corrected to `/\[\d+\]/`, it was then defeated by the reasoning's own "record
 * [1]". A guard that tests for the presence of something the failure also
 * contains is not a guard. Callers that need certainty use `hasAnswerJson`.
 */
export function isReasoningTurn(text = '') {
  if (!text.trim()) return true;
  if (hasAnswerJson(text)) return false;
  return /^(the user|i need|i should|let me|to answer|i\b|to answer)/i.test(text.trim());
}

/**
 * What one completion returned.
 *
 * `finishReason` is the API's own account of how the reply ended. A reply that
 * ran out of buffer is reported as "length", and a reply cut off mid-sentence is
 * not an answer — it is a fragment that will not parse. Surfacing the reason is
 * what lets a caller refuse to serve a fragment instead of publishing it.
 */
export interface Completion {
  text: string;
  finishReason: string;
}

/**
 * Pull the JSON object out of a model reply.
 *
 * WHY THIS IS NOT `JSON.parse(raw)`. The model is asked for JSON with no prose
 * outside it, and it complies most of the time. When it does not — when it
 * emits its own thinking first, or wraps the object in a markdown fence — a
 * strict parse throws, and the caller's fallback decides what the reader sees.
 * So the object is located rather than assumed: fences are unwrapped, and the
 * span from the first "{" to the last "}" is parsed.
 *
 * Returns null when there is no object or it does not parse. Null is the honest
 * answer for a reply cut off mid-sentence, and it is the caller's job to say
 * so to the reader rather than to serve the raw text.
 *
 * Typed by a default value rather than a TS annotation so
 * `scripts/verify-ask-prompt.mjs` can read this function out of the file and run
 * the endpoint's own parser — a test that carries its own copy of a parser
 * guards nothing.
 *
 * @param raw everything the model sent
 * @returns the parsed object, or null when there is no object or it will not parse
 */
export function extractJson(raw = '') {
  if (!raw || typeof raw !== 'string') return null;
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function requestOnce(opts: NvidiaOptions): Promise<Completion> {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: opts.model || NVIDIA_MODELS[0],
      messages: opts.messages,
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
      // Off by default: see NvidiaOptions.thinking. The reasoning pass is the
      // most expensive thing this endpoint does and the answer never reads it.
      chat_template_kwargs: { thinking: opts.thinking ?? false },
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    let reason = `HTTP ${res.status}`;
    try {
      const body = JSON.parse(detail);
      reason = body.detail || body.message || reason;
    } catch {
      if (detail) reason = `${reason} ${detail.slice(0, 160)}`;
    }
    throw new LlmUnavailable(`NVIDIA ${res.status}: ${reason}`);
  }

  const payload = (await res.json()) as {
    choices?: {
      message?: { content?: string | null; reasoning_content?: string | null };
      finish_reason?: string;
    }[];
  };
  const choice = payload.choices?.[0];
  const message = choice?.message;
  return {
    text: message?.content || message?.reasoning_content || '',
    // "stop" means the reply is whole. "length" means it was cut off — NVIDIA's
    // own signal that what arrived is a fragment, not an answer.
    finishReason: String(choice?.finish_reason || ''),
  };
}

/**
 * Send a chat completion and return the answer text. Throws LlmUnavailable.
 *
 * The text is everything the model sent, which is only the answer when it
 * complied with the prompt. A caller that needs to know whether the reply is
 * whole uses `completeEx`, which also reports how the model finished.
 *
 * `isComplete` decides what counts as the answer for this caller; a reply that
 * fails it is retried once, pinned, with an instruction to answer directly. The
 * default suits a prose-returning prompt. A JSON prompt passes `hasAnswerJson`,
 * because for one of those the answer is an object and nothing else counts.
 */
export async function complete(
  opts: NvidiaOptions,
  isComplete: (text: string) => boolean = isReasoningTurn,
): Promise<string> {
  return (await completeEx(opts, isComplete)).text;
}

/** `complete`, with the finish reason the API reported for the reply. */
export async function completeEx(
  opts: NvidiaOptions,
  isComplete: (text: string) => boolean = isReasoningTurn,
): Promise<Completion> {
  const result = await requestOnce(opts);

  // Nemotron-550 intermittently returns its own reasoning ("The user is asking
  // about...") in `content` instead of the answer. When the reply does not
  // satisfy what this caller counts as an answer, retry once, pinned.
  if (!isComplete(result.text)) {
    const retry = await requestOnce({
      ...opts,
      temperature: 0,
      messages: [
        {
          role: 'system',
          content:
            'Answer directly. Do not explain your reasoning, restate the question, or describe ' +
            'what you are about to do. Your first sentence must be the answer.',
        },
        ...opts.messages,
      ],
    });
    if (isComplete(retry.text)) return retry;
    console.warn('nemotron returned a reply that is not the answer, on both attempts');
  }

  return result;
}

/**
 * Try every NVIDIA model in order until one answers.
 *
 * `400 DEGRADED`, `410`, `404` or a timeout on one model moves to the next — the
 * reader never waits on a dead one. A model that recovers is still first, because
 * `NVIDIA_MODELS` is fixed in source rather than remembered at runtime; the weekly
 * status gate re-probes each model and the order can be re-checked there.
 */
export async function completeWithNvidia(
  apiKey: string,
  messages: Message[],
  isComplete: (text: string) => boolean,
  maxTokens?: number,
): Promise<Completion> {
  const lastErrors: string[] = [];
  for (const model of NVIDIA_MODELS) {
    try {
      const result = await completeEx(
        { apiKey, model, messages, maxTokens },
        isComplete,
      );
      if (result.text.trim()) return result;
    } catch (err) {
      lastErrors.push(`${model}: ${(err as Error).message}`);
    }
  }
  throw new LlmUnavailable(`NVIDIA: no model answered (${lastErrors.join('; ')})`);
}

export async function available(apiKey?: string): Promise<boolean> {
  if (!apiKey) return false;
  try {
    await complete({ apiKey, messages: [{ role: 'user', content: 'OK' }], maxTokens: 1, timeoutMs: 15000 });
    return true;
  } catch {
    return false;
  }
}