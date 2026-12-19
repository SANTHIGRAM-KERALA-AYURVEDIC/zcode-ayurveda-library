/**
 * Does step-5-preview work for answer generation, through this key?
 *
 *   node scripts/test-step5-chat.mjs
 *
 * The generation run failed on its first record with "fetch failed" to NVIDIA's
 * chat endpoint, while embedding to the same host worked minutes earlier. The
 * owner then supplied the model and parameters their own integration uses —
 * `stepfun-ai/step-5-preview` with `max_completion_tokens`, not `max_tokens`.
 *
 * This sends exactly that shape, minimally, so the two variables are separated:
 * the model, and the request body.
 *
 * It is also a reasoning model, so `reasoning_content` comes back alongside
 * `content`. functions/_shared/llm.ts already learned this lesson on Nemotron-550
 * — thinking arriving in the answer's place — so the same care applies here.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const KEY = readFileSync(path.resolve(ROOT, '../../Nvidia.env'), 'utf8').match(/nvapi-[A-Za-z0-9_-]+/)?.[0];
if (!KEY) throw new Error('no nvapi- key in ../../Nvidia.env');

const BODY = {
  model: 'stepfun-ai/step-5-preview',
  messages: [
    {
      role: 'user',
      content:
        'In one sentence, name the Indian text that is a foundational treatise of Ayurvedic surgery, and its author.',
    },
  ],
  temperature: 0.5,
  top_p: 1,
  max_completion_tokens: 4096,
  frequency_penalty: 0,
  presence_penalty: 0,
};

async function main() {
  const started = Date.now();
  let res;
  try {
    res = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
      signal: AbortSignal.timeout(120000),
    });
  } catch (err) {
    console.log(`fetch failed: ${err.message}  (after ${((Date.now() - started) / 1000).toFixed(1)}s)`);
    console.log('\nthe request never reached a response. Cause is unknown — do not guess.');
    return;
  }

  const text = await res.text();
  console.log(`HTTP ${res.status}  ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (!res.ok) {
    console.log(text.slice(0, 400));
    return;
  }

  const out = JSON.parse(text);
  const msg = out.choices?.[0]?.message || {};
  console.log(`\ncontent:\n  ${msg.content}`);
  if (msg.reasoning_content) console.log(`\nreasoning_content (${msg.reasoning_content.length} chars) — must NOT be used as the answer`);
  console.log(`\nusage: ${JSON.stringify(out.usage)}`);
  console.log(`finish_reason: ${out.choices?.[0]?.finish_reason}`);

  const cited = /\[\d+\]/.test(msg.content || '');
  console.log(`\ncitation markers present: ${cited}`);
}

main();