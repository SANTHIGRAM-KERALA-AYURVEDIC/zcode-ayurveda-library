/**
 * POST /api/curation/draft — draft the "what this record found" block.
 *
 *   { "key": "CEF8DEWC" }
 *
 * Same retrieval and grounding as /api/ask, so the draft is evidence-bound and
 * carries its citations. What differs is the destination: the answer goes back
 * to the editor, who reviews it and saves it as a pin's `findings`. Nothing is
 * published by calling this — a draft is not a post.
 *
 * Curators and admins only. The draft records nothing until an editor saves it
 * through /api/curation/save, which is also where review is recorded.
 */

import type { Env } from '../../_shared/json';
import { can, currentUser, json, preflight } from '../../_shared/json';
import { embed } from '../../_shared/embed';
import { vectorStore } from '../../_shared/vector';
import { complete } from '../../_shared/llm';
import { MAX_RECORD_CHARS, UNTRUSTED_RULE, screenPromptText, stripControlChars, untrusted } from '../../_shared/prompt-guard';

const MAX_ABSTRACT_CHARS = 4000;

const SYSTEM = `You are drafting an editorial note for a research library.

Write what the record actually reports — its design, population, and finding. Three
to five sentences. Cite the record as [1].

Rules:
- Only what the record contains. If it does not report an outcome, say so.
- No medical advice, no prescription, no dosage.
- No preamble, no "this record examines". Start with the finding.
- Plain language, but keep the technical term where it matters: "Rasna Saptaka
  Kashaya", "PAC-QOL", "double-dummy".` + UNTRUSTED_RULE;

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const session = await currentUser(request, env);
  if (!session) return json({ error: 'Sign in required.' }, 401);
  if (!can(session.role, 'curator')) {
    return json({ error: 'Curators and admins only.' }, 403);
  }
  if (!env.NVIDIA_API_KEY) {
    return json({ error: 'Drafting is not configured on this deployment.' }, 503);
  }

    if (!env.ZILLIZ_API_KEY && !env.VECTOR_INDEX) {
    return json({ error: 'Retrieval is not configured on this deployment.' }, 503);
  }

  const body = (await request.json().catch(() => null)) as { key?: string } | null;
  const key = (body?.key || '').trim().slice(0, 64);
  if (!key) return json({ error: 'A Zotero item key is required.' }, 400);

  try {
    // Fetch the target record itself. It embeds its own title and takes the top
    // match, which is whatever ELSE is similar — so a draft could be written from
    // the wrong paper, and the failure message named the requested key.
    const target = await env.DB.prepare(
      `SELECT title, authors, year, publication, abstract
         FROM zotero_items WHERE zotero_key = ?`,
    )
      .bind(key)
      .first<{
        title: string | null;
        authors: string | null;
        year: number | null;
        publication: string | null;
        abstract: string | null;
      }>();

    if (!target || !target.title) {
      return json({ error: `No record ${key} in the collection.`, key });
    }
    if (!target.abstract || !target.abstract.trim()) {
      return json({
        error: `${key} has no abstract in the collection, so there is nothing to draft from.`,
        key,
      });
    }

    // The abstract is third-party text, and it is the whole input here. One that
    // reads as an instruction is refused rather than drafted from: an editor
    // would otherwise be handed a note written by whoever deposited the record.
    const screened = screenPromptText(target.abstract);
    if (!screened.ok) {
      return json(
        {
          error: `This record was withheld from drafting: its text reads as an attempt to instruct the model (${screened.reason}).`,
          key,
        },
        400,
      );
    }

    const abstract = stripControlChars(target.abstract).slice(0, Math.min(MAX_ABSTRACT_CHARS, MAX_RECORD_CHARS));

    // Neighbouring records are supporting context, never the subject: the draft
    // describes THIS record, and the sources list shows what was nearby so the
    // editor can check the retrieval was sane.
    const store = vectorStore(env);
    const { vectors } = await embed(env, [target.title]);
    const matches = await store.query(vectors[0], Math.min(4, store.maxTopK));
    const others = matches.filter((m) => m.id !== key);

    const title = target.title;
    const authors = (target.authors || '').split(', ').filter(Boolean).slice(0, 6).join(', ');

    const draft = await complete({
      apiKey: env.NVIDIA_API_KEY,
      messages: [
        { role: 'system', content: SYSTEM },
        {
          role: 'user',
          // One untrusted block: title, authors, journal and abstract together,
          // because the record is one piece of third-party text and splitting it
          // would only invent boundaries inside it.
          content: untrusted(
            'untrusted_text',
            `Title: ${title}\n` +
            `Authors: ${authors}\n` +
            `Journal: ${target.publication || ''} ${target.year ? `(${target.year})` : ''}\n\n` +
            `Abstract:\n${abstract}`,
          ),
        },
      ],
      maxTokens: 900,
      temperature: 0.2,
    });

    return json({
      key,
      draft,
      title,
      grounded: target.abstract.length > 400 ? 'full' : 'fragment',
      // What the retrieval found nearby, so the editor can see the draft sits in
      // the right neighbourhood — these are not what it was written from.
      sources: [key, ...others.map((m) => m.id)].map((id) => ({
        id,
        title: id === key ? title : matches.find((m) => m.id === id)?.metadata?.t,
        score: id === key ? 1 : matches.find((m) => m.id === id)?.score,
      })),
      draftedFor: session.email,
    });
  } catch (err) {
    return json({ error: (err as Error).message, key }, 200);
  }
};

export const onRequestOptions: PagesFunction<Env> = async () => preflight();