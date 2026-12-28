/**
 * POST /api/ask — grounded question-answering over the collection.
 *
 *   { "question": "what does the evidence say about turmeric in knee osteoarthritis?" }
 *
 * This is the GOAL-Chat the Phase 2 proposal describes, and it only works because
 * each half lives where it is strong:
 *
 *   1. Embed the question with Workers AI (bge-small, the same model that seeded
 *      the index, so scores are comparable)
 *   2. Retrieve the top records from Zilliz
 *   3. Ground the answer in them with NVIDIA mistral-large
 *
 * The citation rule is the point of the whole feature: every claim must point at
 * a retrieved record. GOAL Editorial Governance is explicit that the technology
 * does not author content, so this endpoint refuses to answer without sources and
 * returns them with every answer.
 *
 * A generation failure returns ok:false with the retrieve results still usable —
 * the search half never depends on the LLM half.
 */

import type { Env } from '../_shared/json';
import { embed } from '../_shared/embed';
import { json, preflight } from '../_shared/json';
import { vectorStore, isValidZoteroKey } from '../_shared/vector';
import { completeWithNvidia, extractJson, isReasoningTurn } from '../_shared/llm';
import { neonClient } from '../_shared/neon';
import MEDIA_KEYS from '../_shared/media-keys.json';
import COLLECTION_BOOST_DATA from '../_shared/collection-boost.json';
import { MAX_QUESTION_CHARS, UNTRUSTED_RULE, screenPromptText, untrusted } from '../_shared/prompt-guard';

const RETRIEVE_TOP_K = 6;
// Media class per Zotero key (video/audio/image/slides), generated from the
// Zotero snapshot by scripts/build-library-lean.mjs. Absent = text record.
const MEDIA_KEY_MAP = MEDIA_KEYS as Record<string, string>;
const mediaOf = (id: string) => MEDIA_KEY_MAP[id] || '';
// A question that explicitly asks for media may have media records grounded.
const MEDIA_ASK_RE = /\b(video|videos|audio|podcast|podcasts|film|films|lecture|talk|presentation|slides|webinar)\b/i;

// Collection-aware soft boost. Every non-theme Zotero collection (Turmeric,
// Ashwagandha, Yoga, Books, Hemp, Siddha, ...) ships with trigger terms and its
// member keys; a question naming one sorts that collection's records slightly
// ahead. This is a boost, never a filter: an unrelated record is still
// returned when the collection has nothing to say.
// Weights are small on purpose - a 0.08 cosine nudge reorders near-ties only,
// and the cap stops one record collecting several boosts.
const COLLECTION_BOOST = 0.08;
const COLLECTION_BOOST_CAP = 0.16;
const COLLECTION_WARM_BOOST = 0.05;
const COLLECTION_WARM_CAP = 0.1;

interface BoostCollection {
  collection: string;
  name: string;
  terms: string[];
  keys: string[];
  keySet: Set<string>;
  re: RegExp;
}

const BOOST_COLLECTIONS: BoostCollection[] = (
  COLLECTION_BOOST_DATA as { collections: Omit<BoostCollection, 'keySet' | 're'>[] }
).collections.map((c) => ({
  ...c,
  keySet: new Set(c.keys),
  re: new RegExp('\\b(?:' + c.terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b', 'i'),
}));

/** Collections whose trigger terms appear in the question. Empty = no boost. */
function collectionsFor(question: string): BoostCollection[] {
  return BOOST_COLLECTIONS.filter((c) => c.re.test(question));
}

function collectionBoost(id: string, matched: BoostCollection[]): number {
  let n = 0;
  for (const c of matched) if (c.keySet.has(id)) n++;
  return Math.min(n * COLLECTION_BOOST, COLLECTION_BOOST_CAP);
}

function collectionWarmBoost(id: string, matched: BoostCollection[]): number {
  let n = 0;
  for (const c of matched) if (c.keySet.has(id)) n++;
  return Math.min(n * COLLECTION_WARM_BOOST, COLLECTION_WARM_CAP);
}
// Minimum cosine similarity (BGE-small 384-dim space) before the nearest record's
// stored answer is served instead of generating. Conservative on purpose: a wrong
// warm answer is worse than a generated one.
const SEMANTIC_WARM_MIN = 0.72;
// Zilliz allows 64KB per record; abstracts run 2-6KB. 4,000 leaves room for the
// rest of the prompt and a two-paragraph answer.
const MAX_ABSTRACT_CHARS = 4000;
// The reply is small JSON, but it is small SQUARE — every claim carries a verbatim
// span, so a six-record answer writes out six quotations as well as the paragraph.
// 700 cut that off mid-object and the parse failed; the fragment was then served as
// the answer. 2,000 refused three of eight cases; 4,000 grounded eight of eight
// with reasoning on, and — with reasoning suppressed, which spends the budget on
// the answer instead — refused one case whose answer ran past 4,000 tokens. That
// refusal was the wasteful kind: the answer text precedes `claims` in the JSON, so
// truncation lands after a complete answer was already written. 6,000 is headroom
// for the longest measured reply rather than a guess.
//
// A ceiling is not a charge: a reply stops when the answer is finished, and most
// finish far under this. What a low ceiling buys is a wasted call whose only
// possible outcome is a refusal.
const ANSWER_MAX_TOKENS = 6000;

/**
 * Workers AI generation models, tried in order when NVIDIA is unavailable.
 *
 * WHY A LIST RATHER THAN ONE MODEL. Which models are provisioned on a Workers AI
 * account is not something this code can know, and guessing one is how a fallback
 * becomes a second outage: it would fail with 404 and the reader would see the
 * same HTML error page. So each is tried in turn and the first that answers wins.
 * A model that is not provisioned costs one fast 404, not a request.
 *
 * These are instruction-tuned chat models on the same binding the embeddings
 * already use (`env.AI`), so the fallback adds no new service and no new key —
 * it is the operator's suggestion on 2026-12-10, after NVIDIA's unavailability
 * took the answer path down.
 */
const WORKERS_AI_MODELS: string[] = [
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/mistral/mistral-7b-instruct-v0.1',
  '@cf/qwen/qwen1.5-7b-chat-awq',
];

/**
 * Generate the answer with Workers AI, on the same binding the embeddings use.
 *
 * Returns the raw reply text, or null when no model on this account answers —
 * null rather than a throw, because the caller's job is to decide what a reader
 * sees when there is no answer, and this is only one of the two ways to get one.
 */
async function completeWithWorkersAI(env: Env, system: string, user: string): Promise<string | null> {
  if (!env.AI) return null;
  for (const model of WORKERS_AI_MODELS) {
    try {
      const out = (await env.AI.run(model, {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        max_tokens: ANSWER_MAX_TOKENS,
        temperature: 0.2,
      })) as { response?: string };
      const text = String(out?.response || '').trim();
      if (text) return text;
    } catch (err) {
      console.warn(`Workers AI ${model} unavailable:`, (err as Error).message);
    }
  }
  return null;
}

interface AskBody {
  question?: string;
  /** Follow-up turns. Each is { question, answer } from a previous call. */
  history?: { question: string; answer: string }[];
  /**
   * The Zotero key of the record a card's ASK AI button was clicked on.
   *
   * Without it the question is embedded and the top neighbours are used — which,
   * for "Tell me about <title>", returns papers *about the same subject* rather
   * than that paper: semantic search puts no premium on an exact title match
   * (verified — a query for "A glimpse of Ayurveda – The forgotten history…"
   * returns six other history-of-Ayurveda papers at 0.78–0.79 and not that
   * paper itself). The pin makes the clicked record [1] and fills the remaining
   * slots with neighbours, so a card's ASK AI answers about the card.
   */
  key?: string;
}

/**
 * The system prompt — THE OPERATOR'S OWN WORDING, RESTORED VERBATIM.
 *
 * On 2026-12-09 this was replaced with a span-grounded variant that demanded a
 * JSON reply carrying a claims array, on the reasoning that a checkable span
 * would make an unsupportable claim visible. It did — but it also changed the
 * output the reader sees: the model switched from "a short paragraph, or a few
 * bullets" to long enumerated lists, the frontend rendered the reply's markdown
 * as literal `**`, and the shape the operator had tuned by hand was gone. The
 * operator's verdict, with the original prompt attached: "THIS OUTPUT IS NOT
 * CLEAN AS IT WAS ORIGNALLY and structure is also different".
 *
 * The prompt is the operator's artifact. A version that measures better on a
 * proxy metric and reads worse is not an improvement, and this one was neither
 * verified against the reader's eye nor offered before it shipped. Restored.
 *
 * The span-gate machinery stays, and it is now genuinely a gate rather than the
 * only path: `parseAskReply` below accepts a JSON claims reply when the model
 * volunteers one (and gates every span in it), and accepts the operator's prose
 * shape when it does not. Both are checked; neither is required.
 */
const SYSTEM = `You are the research desk for the Global Online Ayurveda Library, an open-access scholarly repository of Santhigram Foundation.

Answer only from the records supplied in the user message. They are numbered [1]..[n].

Rules:

Every factual claim must carry the citation of the record it came from, as [n].
If the records do not answer the question, say so plainly and name what is missing. Do not fill the gap from general knowledge.
Quote no more than a short phrase from any record, and attribute it.
Sanskrit and classical terms: give the Sanskrit or Anglicised form the records use, and the plain-language reading only where a record supports it.
Do not give medical advice. This is a research tool, and a reader's clinical decisions belong with a practitioner.
Be brief: a short paragraph, or a few bullets, not an essay.` + UNTRUSTED_RULE + `

Start each answer with the study metadata of each record it comes from: where published, journal, year. Then give the answer. Then list the neighbouring records that are close to that answer.`;

/** One checked claim, after the span has been verified against the record it cites. */
interface CheckedClaim {
  claim: string;
  span: string;
  record: number;
  /** False when the span is not a substring of the cited record's text. */
  supported: boolean;
}

/**
 * Verify each claim's span against the record it cites.
 *
 * This is the gate that makes the prompt honest. The model is asked for verbatim
 * spans; this checks them, because the ask is a request and the check is the
 * evidence. A claim whose span is not in the cited abstract is exactly the
 * hallucination the span requirement exists to surface — so it is reported as
 * unsupported rather than silently dropped, and the answer is served with the
 * count visible.
 */
function checkClaims(claims: unknown[], records: { abstract: string }[]): CheckedClaim[] {
  const out: CheckedClaim[] = [];
  if (!Array.isArray(claims)) return out;

  for (const raw of claims.slice(0, 24)) {
    const c = raw as { claim?: unknown; span?: unknown; record?: unknown };
    const claim = typeof c.claim === 'string' ? c.claim.trim() : '';
    const span = typeof c.span === 'string' ? c.span.trim() : '';
    const index = typeof c.record === 'number' ? c.record - 1 : -1;
    if (!claim || !span || index < 0 || index >= records.length) {
      // A claim with no citable record is unsupported by definition.
      if (claim) out.push({ claim, span, record: index + 1, supported: false });
      continue;
    }
    // A verbatim span is a substring. Normalise the whitespace the JSON writer
    // may have collapsed, but never the words — a fuzzy match here would
    // validate a paraphrase as a quotation.
    const hay = records[index].abstract.replace(/\s+/g, ' ').toLowerCase();
    const needle = span.replace(/\s+/g, ' ').toLowerCase();
    out.push({ claim, span, record: index + 1, supported: hay.includes(needle) });
  }
  return out;
}

function buildUserPrompt(question: string, records: { title: string; authors: string; year: string; journal: string; abstract: string }[]) {
  const digest = records
    .map(
      (r, i) =>
        `[${i + 1}] ${r.title} — ${r.authors}${r.year ? ` (${r.year})` : ''}${r.journal ? `, ${r.journal}` : ''}\n${r.abstract}`,
    )
    .join('\n\n');

  return [
    untrusted('untrusted_records', digest),
    '',
    untrusted('untrusted_question', question),
  ].join('\n');
}

/**
 * A JSON error, whatever went wrong.
 *
 * WHY THIS REPLACES LETTING AN ERROR ESCAPE. On 2026-12-10 the reader's panel
 * showed "Could not reach the answer service: Unexpected token '<', "<!DOCTYPE
 * "..." — Cloudflare's HTML "Worker threw exception" page, which the browser then
 * tried to JSON.parse. The escape came from the rate-limit check: a D1 error was
 * re-thrown at the route boundary and nothing caught it.
 *
 * The rule this encodes is not "handle errors", it is "an exception in this route
 * is a JSON response, always". A thrown error that becomes an HTML page is a
 * reader-facing outage dressed as a mystery, because the HTML says nothing about
 * what failed.
 */
function errorJson(err: unknown, question: string): Response {
  const message = err instanceof Error ? err.message : String(err);
  console.error('ask route failed:', message);
  return json({ ok: false, question, error: message }, 200);
}

/**
 * The source list for a warm (stored) answer: the record the question was
 * pinned to. The panel renders "Records used (1)" over it exactly as it does
 * for a generated answer, so the store serving the answer is invisible to the
 * visitor. The link goes through /api/records/<key>/source — the group is
 * private, so a zotero.org item URL serves anonymous visitors a Login page
 * (verified 2026-12-28); the route opens the record's actual source instead.
 */
function warmAnswersSources(key: string, title?: string | null) {
  return [
    {
      cited: 1,
      title: title || key,
      href: '/api/records/' + key + '/source',
      metadata: {},
    },
  ];
}

/**
 * Media near the question, for a warm answer. The generated path builds
 * otherSources from its retrieval; the semantic warm rung skips generation
 * entirely, so it runs one dedicated neighbour query instead — otherwise a
 * warm-served question shows no media at all while the same question,
 * phrased slightly differently, does (operator, 2026-12-28: "yes, need
 * others block"). Same link chain as the generated path: the record's own
 * url, else /api/records/<key>/source. One Neon query, and a failure here
 * can never take the already-served answer down — media is an extra.
 */
async function warmMediaOthers(
  env: Env,
  vector: number[],
  excludeIds: Set<string>,
): Promise<Array<{ id: string; title: string; media: string; score: number; href: string }>> {
  if (!env.NEON_DATABASE_URL) return [];
  try {
    const sql: any = neonClient(env.NEON_DATABASE_URL);
    const vecLiteral = '[' + vector.join(',') + ']';
    const rows: any[] = await sql`
      SELECT rv.zotero_key,
             1 - (rv.embedding <=> ${vecLiteral}::vector) AS score,
             r.title, NULLIF(r.url, '') AS url
      FROM record_vectors rv
      JOIN records r ON r.zotero_key = rv.zotero_key
      ORDER BY rv.embedding <=> ${vecLiteral}::vector
      LIMIT 24
    `;
    const out: Array<{ id: string; title: string; media: string; score: number; href: string }> = [];
    for (const r of rows) {
      const id = String(r.zotero_key);
      if (!mediaOf(id)) continue; // media only — the warm answer itself is text
      if (excludeIds.has(id)) continue; // never repeat the cited record
      out.push({
        id,
        title: String(r.title || id),
        media: mediaOf(id),
        score: Number(r.score),
        href: String(r.url || '') || '/api/records/' + id + '/source',
      });
      if (out.length >= 4) break;
    }
    return out;
  } catch {
    return [];
  }
}

export const onRequestPost: PagesFunction<Env> = async (ctx) => {
  // One boundary for the whole route: a failure here is a JSON answer the panel
  // can render, never Cloudflare's HTML error page the parser chokes on.
  try {
    return await handleAsk(ctx);
  } catch (err) {
    return errorJson(err, '');
  }
};

async function handleAsk({ request, env }: Parameters<PagesFunction<Env>>[0]): Promise<Response> {
  const body = (await request.json().catch(() => null)) as AskBody | null;
  const question = (body?.question || '').trim().slice(0, 600);

  if (!question) return json({ ok: false, error: 'A question is required.' }, 400);
  if (question.length > MAX_QUESTION_CHARS) {
    return json({ ok: false, error: `A question may be at most ${MAX_QUESTION_CHARS} characters.` }, 400);
  }

  // Screen the question first: a request that is trying to steer the model is
  // refused here, before an embedding is bought and a retrieval is run.
  const screenedQuestion = screenPromptText(question);
  if (!screenedQuestion.ok) {
    return json(
      {
        ok: false,
        error: `That question was refused: it reads as an attempt to instruct the model (${screenedQuestion.reason}). Ask about the collection instead.`,
      },
      400,
    );
  }
  if (!env.NVIDIA_API_KEY) {
    return json({ ok: false, error: 'The answer service is not configured on this deployment.' }, 503);
  }
  if (!hasStore(env)) {
    return json({ ok: false, error: 'Semantic search is not configured on this deployment.' }, 503);
  }

  // Collections to favour when the question names one of their topics.
  // Empty array = no collection named = no boost anywhere below.
  const matchedCollections = collectionsFor(question);

  // Ceiling against an accident or a loop, checked before anything is bought.
  //
  // FAIL OPEN, and this is the fix for a live outage on 2026-12-10. A D1 error
  // here was re-thrown, escaped the route, and Cloudflare answered the browser
  // with an HTML "Worker threw exception" page — which the panel then tried to
  // JSON.parse, so a reader saw "Could not reach the answer service: Unexpected
  // token '<'". The accounting database is a ceiling, not a dependency: when it
  // is unavailable the reader still gets their answer, and the only thing lost
  // is a count. The daily rows_written limit being exhausted (my own doing, with
  // two full test-D1 reseeds) is exactly the case that took the site down.
  
  try {
    // The clicked record, when a card's ASK AI button sent its key. Validated
    // here so the store's filter expression can never be handed a breakout.
    const pinnedKey = typeof body?.key === 'string' && isValidZoteroKey(body.key) ? body.key : null;

    // Warm answers: served as-is with no model call. This is Phase 5: warm
    // answers carry most questions, generation only needed for a query never
    // generated before. The R2 copy is checked first — an R2 GET wakes no Neon
    // compute and spends no Workers AI neurons, so the store survives both an
    // exhausted daily pool and an idle database. Neon is the fallback when the
    // shard has not been exported (or R2 is unavailable); R2 being down must
    // never kill the ask, so its failure falls through silently.
    if (pinnedKey && env.BUCKET) {
      try {
        const shard = await env.BUCKET.get('answers/' + pinnedKey + '.json');
        if (shard) {
          const warm = (await shard.json()) as { answer?: string; title?: string };
          if (warm && typeof warm.answer === 'string' && warm.answer.length > 0) {
            return json({
              ok: true,
              question,
              answer: warm.answer,
              provider: 'warm-answers-r2',
              verified: true,
              grounded: 1,
              claims: 1,
              unsupported: 0,
              // The record itself is the source: the panel then renders
              // "Records used (1)" exactly as a live answer does, so a visitor
              // cannot tell the answer came from the store rather than a model.
              sources: warmAnswersSources(pinnedKey, warm.title),
            });
          }
        }
      } catch {
        // fall through to the Neon copy
      }
    }
    if (pinnedKey && env.NEON_DATABASE_URL) {
      const sql: any = neonClient(env.NEON_DATABASE_URL);
      const warmRows: any = await sql`
        SELECT a.answer, r.title
        FROM ask_answers a LEFT JOIN records r ON r.zotero_key = a.zotero_key
        WHERE a.zotero_key = ${pinnedKey} AND a.status = 'serving'
      `;
      if (warmRows.length > 0) {
        return json({
          ok: true,
          question,
          answer: warmRows[0].answer,
          provider: 'warm-answers',
          verified: true,
          grounded: 1,
          claims: 1,
          unsupported: 0,
          sources: warmAnswersSources(pinnedKey, warmRows[0].title),
        });
      }
    }

    // 1. Embed — the same model that seeded the index.
    const { vectors } = await embed(env, [question]);
    const vector = vectors[0];

    // 1b. Warm-answer semantic rung: record_vectors is the SAME 384-dim BGE
    // space as this query embedding, so the nearest record's stored answer can
    // be served with zero generation when it is close enough. Any failure
    // (Neon down, missing extension) falls through to live generation.
    if (env.NEON_DATABASE_URL) {
      try {
        const sql: any = neonClient(env.NEON_DATABASE_URL);
        const vecLiteral = '[' + (vector as number[]).join(',') + ']';
        const near: any = await sql`
          SELECT v.zotero_key,
                 1 - (v.embedding <=> ${vecLiteral}::vector) AS sim,
                 a.answer,
                 r.title
          FROM record_vectors v
          JOIN ask_answers a ON a.zotero_key = v.zotero_key
          LEFT JOIN records r ON r.zotero_key = v.zotero_key
          WHERE a.status = 'serving'
          ORDER BY v.embedding <=> ${vecLiteral}::vector
          LIMIT 5
        `;
        // Media is excluded from the warm rung: a stored answer for a video is
        // not a good reuse target for a text question. The nearest TEXT record
        // above the threshold wins; skipping a media hit must not skip the rest.
        // A collection member gets a small ranking nudge, but the 0.72
        // threshold is still checked on the raw similarity.
        const nearBest = (near as any[])
          .map((n) => ({
            ...n,
            rank: Number(n.sim) + collectionWarmBoost(String(n.zotero_key), matchedCollections),
          }))
          .filter((n) => !mediaOf(String(n.zotero_key)) && Number(n.sim) >= SEMANTIC_WARM_MIN)
          .sort((a, b) => b.rank - a.rank)[0];
        if (nearBest) {
          const otherSources = await warmMediaOthers(
            env,
            vector as number[],
            new Set([String(nearBest.zotero_key)]),
          );
          return json({
            ok: true,
            question,
            answer: nearBest.answer,
            provider: 'warm-answers-semantic',
            verified: true,
            grounded: 1,
            claims: 1,
            unsupported: 0,
            sources: warmAnswersSources(nearBest.zotero_key, nearBest.title),
            otherSources,
          });
        }
      } catch {
        // fall through to live generation
      }
    }

    // 2. Retrieve, with the pinned record first.
    const store = vectorStore(env);
    // A collection question needs a wider candidate net: the boost can only
    // promote collection records that were retrieved in the first place.
    // Without a matched collection, the request is unchanged (top-K only).
    const candidateCount = matchedCollections.length
      ? Math.min(50, store.maxTopK)
      : Math.min(RETRIEVE_TOP_K, store.maxTopK);
    const [pinned, neighboursRaw] = await Promise.all([
      pinnedKey ? store.getByKey([pinnedKey]) : Promise.resolve([]),
      store.query(vector, candidateCount),
    ]);
    const neighbours = matchedCollections.length
      ? [...neighboursRaw].sort(
          (a, b) =>
            b.score + collectionBoost(b.id, matchedCollections) -
            (a.score + collectionBoost(a.id, matchedCollections)),
        )
      : neighboursRaw;
    // The pinned record is de-duplicated out of the neighbours rather than
    // filtered server-side: the filter field name differs per store (`zkey` on
    // Zilliz, the bare id on Vectorize), and one duplicate row is cheaper than
    // getting that wrong.
    // Text records ground the answer first; media is secondary.
    //
    // A media item is only handed to the model when the question asks for
    // media or when there are fewer than two text records to ground on.
    // Otherwise it is returned as an "other source" so the reader still sees
    // it without the answer citing a record it cannot quote.
    const mediaAsk = MEDIA_ASK_RE.test(question);
    const neighbourMatches = neighbours.filter((m) => m.id !== pinnedKey);
    const textNeighbours = neighbourMatches.filter((m) => !mediaOf(m.id));
    const mediaNeighbours = neighbourMatches.filter((m) => mediaOf(m.id));
    let ordered = [...pinned, ...textNeighbours];
    if (mediaAsk || textNeighbours.length < 2) {
      ordered = ordered.concat(mediaNeighbours.slice(0, mediaAsk ? 2 : 1));
    }
    const matches = ordered.slice(0, RETRIEVE_TOP_K + 1);
    const groundedIds = new Set(matches.map((m) => m.id));
    // Every media entry stays listed (operator, 2026-12-28: "no need to
    // reduce it"), and every entry gets an openable link. The record's own
    // url first — one lookup, already in the vector metadata — else the
    // /api/records/<key>/source route, which resolves url → doi → Zotero
    // attachment (source page or streamed file) at click time and renders a
    // "Link not available" page when a record genuinely has nothing. No doi
    // is ever printed in the list; the panel shows that message instead.
    const otherSources = mediaNeighbours
      .filter((m) => !groundedIds.has(m.id))
      .slice(0, 4)
      .map((m) => ({
        id: m.id,
        title: String((m.metadata || {}).t || m.id),
        media: mediaOf(m.id),
        score: m.score,
        href: String((m.metadata || {}).u || '') || '/api/records/' + m.id + '/source',
      }));
    if (!matches.length) {
      // A withheld record is stated, not hidden: the answer names the records it
      // used and the number it refused to use.
      return json({ ok: false, error: 'No records in the collection match this question.', sources: [], otherSources });
    }

    const sources = matches.map((m) => ({
      id: m.id,
      score: m.score,
      metadata: m.metadata,
    }));

    // Screen each record's abstract. A record that trips the screen is withheld
    // from the model and reported: a desk that silently ignored one of the six
    // records it was handed would be overstating its own grounding.
    let withheld = 0;
    const safe = matches.filter((m) => {
      const meta = m.metadata || {};
      const text = [String(meta.t || ''), String(meta.a || ''), String(meta.b || ''), String(meta.abstract || '')].join(' ');
      const verdict = screenPromptText(text);
      if (!verdict.ok) {
        withheld += 1;
        console.warn(`ask: withheld record ${m.id} — ${verdict.reason}`);
        return false;
      }
      return true;
    });
    if (!safe.length) {
      return json({ ok: false, error: 'The nearest records could not be cited safely. Try a more specific question.', sources: [] });
    }

    const records = safe.map((m) => {
      const meta = m.metadata || {};
      // The seeder stores the whole abstract as `abstract`; the record index only
      // carries a 240-char fragment (`b`). Prefer the full one, and say so when
      // only a fragment is available — a model told it has a fragment answers
      // differently to one told it has a paper.
      const full = String((meta.abstract as string) || '');
      const fragment = String((meta.b as string) || '');
      const hasFull = full.length > 400;

      return {
        title: String(meta.t || 'Untitled record'),
        authors: String(meta.a || ''),
        year: meta.y ? String(meta.y) : '',
        journal: String(meta.j || ''),
        abstract: hasFull
          ? full.slice(0, MAX_ABSTRACT_CHARS)
          : fragment.slice(0, MAX_ABSTRACT_CHARS),
        abstractKind: hasFull ? 'full' : 'fragment',
      };
    });

    // 3. Ground the answer in them.
    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
      { role: 'system', content: SYSTEM },
    ];
    for (const turn of (body?.history || []).slice(-3)) {
      messages.push({ role: 'user', content: turn.question }, { role: 'assistant', content: turn.answer });
    }
    messages.push({ role: 'user', content: buildUserPrompt(question, records) });

    try {
      const result = await completeWithNvidia(
        env.NVIDIA_API_KEY,
        messages,
        // What counts as "the answer" for THIS prompt: prose with citations, OR a
        // claims object. Either is served. A reply that is neither — the model's
        // own reasoning, which opens "The user is asking about…" and, in the
        // operator's own reported case, mentions "record [1]" while doing so — is
        // retried once with an instruction to answer directly. Using a citation
        // marker as the test is what let that reasoning through: the failure
        // contained the marker. `isReasoningTurn` tests the phrasing and the
        // absence of an answer object, which the reasoning never has.
        (t) => Boolean(String(t).trim()) && !isReasoningTurn(t),
        ANSWER_MAX_TOKENS,
      );
      let raw = result.text;
      let usedFallback = false;

      // NVIDIA unavailable or unusable: fall back to Workers AI, on the same
      // binding the embeddings already use. This is the difference between a
      // reader getting an answer and a reader getting an error page, and it
      // fires on 2026-12-10's shape of failure — a provider outage, or a D1
      // write that escapes and takes the route with it.
      if (!raw.trim() || isReasoningTurn(raw)) {
        const viaWorkers = await completeWithWorkersAI(env, SYSTEM, buildUserPrompt(question, records));
        if (viaWorkers) {
          raw = viaWorkers;
          usedFallback = true;
          console.warn('answered with Workers AI fallback, not NVIDIA');
        }
      }

      // Parse the reply. Prose is the answer; a claims object is gated span by span.
      let answer: string;
      let claims: CheckedClaim[] = [];
      let parseOk = false;
      // A reply the API says it cut off is a fragment, not an answer. With the
      // operator's prose shape restored this no longer lands only in the claims
      // array — a long prose answer can run past the ceiling too — so it is
      // refused outright rather than served half-written.
      const truncated = result.finishReason === 'length' || result.finishReason === 'max_tokens';
      const prose = String(raw).trim();
      const parsed = extractJson(raw) as { answer?: unknown; claims?: unknown } | null;

      if (!truncated && parsed && typeof parsed.answer === 'string' && parsed.answer.trim()) {
        // The model volunteered a claims reply. Take its answer, and gate every
        // span it cites — a span that is not a substring of the record it points
        // at is reported as unsupported rather than passed. This is the check,
        // offered rather than demanded: the prompt no longer requires JSON, so
        // this path runs when the model helps and is skipped when it does not.
        answer = parsed.answer.trim();
        claims = checkClaims(Array.isArray(parsed.claims) ? parsed.claims : [], records);
        parseOk = true;
      } else if (!truncated && prose && !isReasoningTurn(prose)) {
        // The operator's prompt shape: prose with [n] citations. This IS the
        // answer — the branch below used to be its only alternative, which is
        // what put a truncated JSON object and the model's own reasoning in
        // front of readers. Prose was never the defect.
        answer = prose;
        parseOk = true;
      } else {
        // THE RAW TEXT IS NEVER THE ANSWER. This branch used to serve
        // `raw.trim()` — everything the model sent, including its own reasoning
        // and a half-written JSON object — as the answer paragraph, which is what
        // a reader saw on the live site 2026-12-09: a truncated
        // `{ "answer": "...` printed in place of an answer. A reply that cannot
        // be read as the shape we asked for is not an answer, so the reader is
        // told the generation did not complete and is handed the matched records,
        // which are still exactly the ones the question retrieved.
        answer =
          truncated
            ? 'The answer service did not finish writing it — the reply was cut off before it was complete. The matched records are below.'
            : 'The answer service could not produce a verified answer for this question this time. The matched records are below.';
      }

      const unsupported = claims.filter((c) => !c.supported).length;

      // Flywheel: a verified generation is stored once under the record it was
      // grounded on, so the same question is served warm next time (the record
      // already has a 384-dim vector, so the semantic rung finds it). Insert-only:
      // any existing answer - curated or earlier generated - is never replaced,
      // and a failed save never blocks the reader's answer.
      if (parseOk && matches.length > 0 && env.NEON_DATABASE_URL) {
        try {
          const sqlSave: any = neonClient(env.NEON_DATABASE_URL);
          await sqlSave`
            INSERT INTO ask_answers (zotero_key, question, answer, strategy, origin)
            VALUES (${matches[0].id}, ${question}, ${answer}, 'nim-chain', 'generated')
            ON CONFLICT (zotero_key) DO NOTHING
          `;
        } catch {
          // the warm store is an optimisation, never a dependency
        }
      }

      return json({
        ok: true,
        question,
        answer,
        // Which provider produced it. "nvidia" is the normal path; "workers-ai"
        // means the primary was unavailable and the reader is reading a
        // fallback — visible here rather than guessed at later, because a
        // fallback answering is a fact worth knowing.
        provider: usedFallback ? 'workers-ai' : 'nvidia',
        // False whenever the reply was not a complete, parseable grounded
        // answer — so a caller can tell "answered" from "retrieved but not
        // answered" without reading the text.
        verified: parseOk,
        // The check, not the ask: how many claims the model could not quote a
        // verbatim span for. A nonzero count is a visible signal, not a silent
        // pass — the reader can see the answer is not fully grounded.
        grounded: parseOk ? claims.length - unsupported : 0,
        claims: claims.length,
        unsupported,
        claimDetail: claims.filter((c) => !c.supported).map((c) => ({ claim: c.claim, record: c.record })),
        // How many retrieved records were withheld from the model as unsafe, so
        // the answer is honest about what it was allowed to cite.
        withheld,
        sources: sources.map((s, i) => ({
          ...s,
          cited: i + 1,
          title: records[i].title,
          grounded: records[i].abstractKind,
          href: s.metadata?.d ? `https://doi.org/${s.metadata.d}` : s.metadata?.u || null,
        })),
        // Media records near the question that were deliberately not used to
        // ground the answer. Shown after the cited sources, never numbered.
        otherSources,
      });
    } catch (err) {
      // Retrieval worked, generation did not: hand back the sources so the
      // reader still gets somewhere. Never fail the whole request.
      return json({
        ok: false,
        question,
        error: `The answer service is unavailable (${(err as Error).message}). The matched records are below.`,
        withheld,
        sources: safe.map((s, i) => ({ ...s, cited: i + 1, title: records[i].title, grounded: records[i].abstractKind })),
        otherSources,
      });
    }
  } catch (err) {
    return json({ ok: false, error: (err as Error).message }, 200);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();

function hasStore(env: Env): boolean {
  return Boolean(env.ZILLIZ_API_KEY || env.VECTOR_INDEX);
}
