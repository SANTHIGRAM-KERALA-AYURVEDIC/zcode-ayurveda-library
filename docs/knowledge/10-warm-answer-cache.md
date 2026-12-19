# The Warm Answer Cache — plan

**Date:** 2026-12-08 · **Owner:** nikhil · **Status:** SUPERSEDED 2026-12-20 — do not build from this file

> **The build plan is now `docs/plans/ask-ai-answers-build-plan.md`.** It carries the operator's
> rulings verbatim. Three things in this file were overruled after it was written: the wave
> table driven by `hits` (generation is lazy, on click, and a per-serve hit count is a write on
> the hot path, so it must not happen), the "store as a draft" step in §1 (there is no draft
> state), and the bulk sequence in §9 (nothing is generated in bulk). §2 and §3 are still true.
> §7 is true except for the hit counts.
**Why this file exists:** pre-generated answers have been discussed for a full
session without a single concrete artefact. This is the plan and the one real
draft that should have existed sooner.

---

## 1. What we are building, in one paragraph

Answers to the questions people actually ask are generated **once**, stored in D1,
and served instantly. A question that matches a stored answer never touches the
model. Only a genuinely new question goes live to NVIDIA. The owner's target:
~95% of queries served warm.

```
question in
   ↓
normalise → look up D1 ask_answers
   ↓ hit                          ↓ miss
serve stored answer           embed → retrieve → ground (NVIDIA)
(~50 ms, 0 model calls)       (45–90 s, 3 vendor calls)
                                   ↓
                             store as a draft for the next pass
```

## 2. The one thing that makes this safe rather than reckless

Retrieval quality is **upstream** of this cache, not parallel to it. The stored
answers are generated *from* retrieval. If retrieval pulls junk, the warm 95% is
95% junk — served instantly, confidently, and with no live check to catch it.

So the order is fixed and non-negotiable: **fix retrieval first, then generate.**
A cache built on today's retrieval would be a fast way to distribute the defect.

## 3. Schema — migration 011

```sql
CREATE TABLE IF NOT EXISTS ask_answers (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  zotero_key    TEXT,                        -- the record, when the question is about one
  question      TEXT NOT NULL,               -- the canonical question, normalised for lookup
  answer        TEXT NOT NULL,               -- the generated answer, with [n] citations
  sources       TEXT NOT NULL,               -- JSON: [{id,title,year,href}]
  kind          TEXT NOT NULL DEFAULT 'record',   -- record | topic
  origin        TEXT NOT NULL DEFAULT 'generated',-- generated | curator-edited
  status        TEXT NOT NULL DEFAULT 'serving',  -- serving | disabled
  hits          INTEGER NOT NULL DEFAULT 0,       -- how often served — drives what gets generated next
  withheld      INTEGER NOT NULL DEFAULT 0,       -- records screened out of this answer
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ask_answers_question ON ask_answers(question);
CREATE INDEX IF NOT EXISTS ask_answers_key ON ask_answers(zotero_key);
```

`status` is `serving` or `disabled`. There is deliberately **no `draft` state**:
the owner ruled that the curator does not approve every generated answer, so a
draft state would either block the cache or never be cleared. Quality is owned by
the eval suite and by sampling, and an admin can disable any individual row.

## 4. What gets generated, and in what order — the cost answer

Generating all 11,429 records is ~11,429 NVIDIA calls. That is a real cost on a
free tier and it is not what "95% of queries" means — 95% of *queries* concentrate
on a small, findable subset. So the coverage grows by measurement, not by bulk:

| Wave | What | Why these | Cost |
|---|---|---|---|
| **0** | The 23 curated + the 14 pins | these are what the site promotes | ~37 generations |
| **1** | Whatever `hits` shows is being asked | measured demand, not guessed | grows on evidence |
| **2** | Archive/month/topic-level answers | one per archive facet, not per record | ~hundreds |
| **3** | The long tail, only if waves 0–2 prove it | only with evidence it is wanted | deferred |

Wave 0 is one evening of generation and is enough to prove the whole design.

## 5. How a question is matched to a stored answer

Normalise (lowercase, strip punctuation, collapse whitespace) and match:

1. **Exact** on the normalised question — the pre-fill path, where the question is
   deterministic because the card sent it
2. **By `zotero_key`** — when a card's ASK AI button was clicked, the record is
   known, so the record's canonical answer is served regardless of phrasing
3. **Topic** — archive and carousel contexts carry a `kind='topic'` question

Phrasings that match none of these are new questions and go live. That is the
"only new information requires additional checks" rule, and it is what keeps the
warm path honest.

## 6. Serving change in `ask.ts`

Before the embed, after the screen:

```ts
const warm = await lookupWarmAnswer(env, { question, key: pinnedKey });
if (warm) return json({ ok: true, ...warm, served: 'warm', ms: Date.now() - started });
```

A live miss still returns a correct answer *and* writes a row, so the next pass
turns it warm. Nothing is lost on a miss.

## 7. What the admin gets

One new console tab, `Ask answers`:
- the serving rows with hit counts — which answers are actually earning their keep
- text edit on any answer, with origin flipping to `curator-edited`
- disable/re-enable a row
- "regenerate" for a changed record
- a **sample view** — 5 random serving answers, so a curator auditing a sample has
  something to look at without reading 11,000 rows

The tab is a table with pillar filter, search and pagination from the start,
because the row count grows to thousands and a flat list is unusable — the same
lesson as the Carousel counts panel.

## 8. Open questions for the owner

1. **Staleness.** A record's abstract changes on the next Zotero sync. Does a warm
   answer go stale silently, or does the nightly sync bump `updated_at` and mark
   the row for regeneration? I'd do the latter — a wrong stored answer is worse
   than a slow live one.
2. **Wave 0 scope** — 23 curated + 14 pins, or wider?
3. **Does a warm answer carry the "Editor reviewed" tag?** It is generated, not
   editor-approved, so under the existing rule it must not.

## 9. Sequence

1. Fix retrieval (expansion + rare-concept second pass) — **gates the rest**
2. `eval-retrieval.mjs` ≥2/4, #4 neighbours on-topic, #3 not regressed
3. Deploy to `goal-ayurveda-test`, 12-case live suite
4. Migration 011 + generator for wave 0
5. One real draft, reviewed by eye — this file's §10
6. Serving change + admin tab
7. Only then: waves 1+, and GitHub Actions last