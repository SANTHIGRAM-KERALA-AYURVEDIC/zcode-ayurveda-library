# ASK AI Answers — Build Plan

**Date:** 2026-12-20 · **Owner:** nikhil · **Status:** PLAN — awaiting operator review. Nothing
here is approved, and nothing is built beyond the items marked **DONE** in §2.

**What this document is.** Every point discussed about ASK AI answers — the cache, answers as
retrieval material, the quality checks, the curator's tab, the fallback, the free-tier limits —
turned into one buildable plan: the rulings that bind (verbatim), where the code stands today
(verified), the design, the data model, the files to change, the build order with an acceptance
test for each phase, the cost, and the decisions that are still the owner's.

**Labels.** **DONE** — built and verified; the evidence is in §2. **TO BUILD** — specified here,
not built. **DECISION** — the owner's call; all of them are collected in §9.

**Prior art (AGENTS.md §9.1a).** `node scripts/prior-art.mjs "answer cache"` returned
`knowledge-app 10-warm-answer-cache.md`, `resume RESUME.md`, `memory LOG.md` and
`memory MEMORY.md`, with the instruction that a ruling on file is binding. All four were read
before this was written. `"ASK AI answer quality gate"` and `"curator answers admin tab"`
returned no prior art. The Dec-8 plan in `docs/knowledge/10-warm-answer-cache.md` is superseded
by this file and now carries a banner saying so.

**A gap to close first.** The rulings in §1 exist only in the agent's memory. They are in
neither `docs/decisions/DECISIONS.md` nor `docs/sessions/SESSIONS.md`. Under GOAL-08 a decision
that is not logged is incomplete, so they must be appended to `DECISIONS.md` in the 8-field
format before a builder who cannot see that memory relies on them. §10 lists this as the first
governance step.

**Rulings appended while this was being written.** D-2026-020 and D-2026-021 (2026-12-20,
session `sess_e0693d10`) landed in `docs/decisions/DECISIONS.md` after this document's prior-art
run. D-2026-021 settles what the OPENCODE answers are, and this document's recommendation there
is withdrawn accordingly (§2.1, §6 Phase 4, §9). That session's
`docs/plans/library-platform-plan.md` (entries B6, B7, B8, C-7, C-10) governs the NIM model
chain and the warm store's first content; where the two plans overlap, its B- and C- entries
govern and this document covers the serving mechanics around them.

---

## 1. Rulings that bind

The owner's words, exactly as recorded. Dates are as dated in the agent memory
(`goal-ask-ai-answer-cache`, `goal-warm-answer-quality-gate`) and in `DECISIONS.md`.

| # | The owner, verbatim | What it settles |
|---|---|---|
| R1 | "if you understand what curator gave, exceptions and requirements and can generate answer that are good, we make Generated answer served as 'ASK AI' default answer (BUT IT HAS TO BE GoOd), Admin can change them --- it saves API calls and only Search and NEW queries through ASK AI query we send Generate new content." | A stored answer is the default. Only a genuinely new question reaches the model. An admin can change any stored answer. |
| R2 | "NO THATS WHY I SPENDING TIME TRAINING YOU - THE RESPONSE QUALITY IS GOOD -THATS your responsibility. I am not going to make my CURATOR red andapprove everything, they will audit few samples (may be) not approving everything --I never gave that" | There is no approval step and no draft state. Quality is the agent's job, measured; the curator samples. |
| R3 | "its a lot of cards so view has to be thought carefully" | The admin view needs search, filters and pagination from the first day. |
| R4 | "this serves as fallback to save embarassment" | A reader must get a real answer where a failed or empty one would be the alternative. |
| R5 | "You are in charge of quality, so you have to build that. The answer is your responsibility. You decide the criteria, you decide classification, you oversee generation, you check quality of answers, and make sure it is available to curator in case they want to edit it." | The quality criteria are built, not a review form. |
| R6 | "why not use it as a rag? It's my curation, my rules, my method. AI is just using to pull reference from my database. It's absolutely my content." | A stored answer is the owner's content, so retrieving it is legitimate. What keeps that true is traceability: every claim names the record it came from. |
| R7 | "we are looking at least all categorized answers to be prepared and saved and if not then nightly sync and generations are going to be there and whenever a new answer is generated that gets saved. That's the plan. So we are looking at least 12000 answers to be saved. So your estimates are absolutely very conservative and far from reality." | The scale is about 12,000 answers, not a few hundred. Every newly generated answer is saved. |
| R8 | "the answers generated are insert not Update. It's only insert one time… and then it is only read. From the cache, or only just read, it is not going to be saved again and again." | An answer is written once. Nothing on the serving path writes. |
| R9 | "We let this generate as, and when user will click, not force generate. So. If 12,000 users will click answers uh in. 10 days, it will be done in 10 days. It will not force generated in that case." | Nothing is generated in bulk. The cache fills as readers ask. |
| R10 | "It was already discussed that our curator will have this available in the admin panel and they can change the Ask AI answer." | The quality checks flag; they do not block. The curator decides from the admin panel. |
| R11 | "THIS OUTPUT IS NOT CLEAN AS IT WAS ORIGNALLY and structure is also different" (2026-12-09, recorded at `functions/api/ask.ts:124`) | The system prompt is the operator's wording and is not reworded. The reader sees a short paragraph or a few bullets. |
| R12 | "THE PROMPT IS LEAKING" (D-2026-017) | Raw model text is never the answer. |
| R13 | "Nvidia has option to control thinking level in the API, you could use it" (D-2026-018) | `thinking: false` on the live path. |
| R14 | "let me try later Answer writing get busy, Cloudflare also has AI, wire that as fallsafe may be." | Workers AI is the fallback when NVIDIA cannot answer. |
| R15 | "It doesn't has to exceed my free limit rate" · "All I care its not Taxing our INFRA" · "you get stuck and then you burn quotas" | The free tiers are a hard ceiling. |
| R16 | "OUTSIDE USER HAS NO INFORMATION OF ZOTERO (OUR SEARCH AND ASK AI COVERS ALL DATA AND WE DON't MENTION ZOTERO - THATS our backend)" | No answer shown to a reader names Zotero, or any other backend system. |

Two questions the owner raised are still open and are decisions in §9: whether the curator's
"GENERATE draft" follows the ASK AI answer format (DECISION 2), and why a rate limiter is needed
(DECISION 3). The third — what the 11,709 OPENCODE answers are — was settled the same day by
D-2026-021 and is no longer open.

---

## 2. Where it stands today

Verified on 2026-12-20 in the working tree by reading the files. Line numbers are
`functions/api/ask.ts` in the working tree.

| Piece | State | Evidence |
|---|---|---|
| Live answer path | **DONE** | Screen the question, embed, retrieve (the clicked record is pinned as [1], six neighbours follow), screen the records, generate on `nvidia/nemotron-3-ultra-550b-a55b` with `thinking:false`, a 6,000-token ceiling, a 60 s timeout and one retry, then parse and gate. Measured 2026-12-10 over 6 calls: 3.4 s minimum, 9.1 s median, 11.0 s maximum. |
| Prompt leak | **DONE** | D-2026-017, D-2026-018. A truncated or unparseable reply becomes a sentence saying so (`ask.ts:429`). The operator's prompt is at `ask.ts:136`. |
| Answer cache | **NOT BUILT** | `ask_answers` is referenced by exactly two files: `migrations/011-ask-answers.sql` and `scripts/write-warm-to-d1.mjs`. Nothing under `functions/` reads it. Every question is generated live. |
| Proving sample | **DONE, offline** | 23 answers generated through the test site on 2026-12-08. 17 passed the five checks; 6 were flagged, every one for a number or a name that is not in the cited abstract. File: `docs/curation/ask-answers-review.csv`. |
| Quality checks | **HALF BUILT** | `scripts/check-answer-quality.mjs` runs the five checks as a command over a local file and the local corpus. It cannot run inside the Worker, and the writer script never calls it, so a flagged answer can be stored today. |
| Writer script | **DEFECTIVE** | `scripts/write-warm-to-d1.mjs` uses a plain `INSERT` with no unique constraint, so a re-run duplicates rows. It reads the Cloudflare token from `../../Cloudflare.env`, which no longer holds it — the files are in `ENV/`. It targets the test database only. |
| Glossary query expansion | **BUILT, NOT WIRED** | `functions/_shared/glossary-score.mjs` exports `expandQuery`. Nothing in `functions/api/` imports it. |
| Workers AI fallback | **HALF BUILT** | It fires when NVIDIA returns unusable text. It does not fire when NVIDIA returns an HTTP error: `llm.ts:197` throws and the request lands in the catch at `ask.ts:468`. |
| D1 rate limiter | **REMOVED IN THE WORKING TREE, UNCOMMITTED** | `consume()` is gone from `/api/ask`, `/api/analytics`, `/api/curation/draft` and `/api/zotero/search`. No replacement is running. |
| Admin console | **NO ANSWERS TAB** | Sections today: audit, search, settings, status, users. |
| What a card sends | **DONE** | A card's ASK AI button types `Tell me about "<title>"` and sends the record's key (`src/components/AskAiLink.astro:27`). |
| Nightly sync | **RUNNING** | `workers/vector-sync` at 03:00 UTC, `workers/zotero-sync` at 03:30 UTC. |
| `npm run deploy:test` | **STILL RE-SEEDS** | `scripts/deploy-test.mjs` has no flag to skip the seed. One run writes about 23,500 rows into the test database, against the daily cap the whole account shares. Deploy through the `test` branch instead. |

**Not verified — check before relying on it:** whether `ask_answers` exists in the production
database; whether the 23 proving-sample rows are in the test database; whether Pages Functions
can bind a Cloudflare rate limiter.

### 2.1 The OPENCODE corpus, measured today

`OPENCODE/Corpus-Classification-enriched-semantic-WITH-ANSWERS-FINAL.csv`: 11,709 records, 38
columns, one pre-written `ASK_AI_Answer` per record. Nothing in the site reads it.

| Measured | Value |
|---|---|
| Answers present | 11,709 of 11,709, each carrying a `[n]` marker |
| Length | 173 words minimum, **563 median**, 9,072 maximum |
| Over 220 words (the length check's ceiling) | 11,673 — 99.7% |
| Answers containing a `zotero.org` link | **11,709 of 11,709** |
| `Curator_Status` | "Needs review" on 11,709 of 11,709 |
| Expert columns filled | 50 rows each: 8 of 50 rated "Good" for summary fit; at least 6 of 50 carry a "Drift" verdict |
| Pillar | evidence 6,572 · explore 2,854 · integration 1,319 · innovation 964 (972 flagged as a conflict) |
| Categories (a record has several) | Clinical Concept 7,801 · Branch 5,668 · Classical Text 5,425 · Plant Science 5,299 · Veterinary Ayurveda 5,274 · Formulation 2,256 · Medicinal Plant 924 · Classical Samhita 600 · Rasashastra Text 242 · Philosophical Concept 98 |
| Records whose abstract is under 50 words | 3,062 |

The format is a dossier: `**Authors:** … **Journal:** … **Year:** … **DOI:** … **Zotero URL:**
https://www.zotero.org/… **Primary Paper:** … **Source URL:** https://www.zotero.org/…
**Description:** …`.

**What this means for the plan.** As written, the corpus cannot go to a reader: every answer
names the backend (R16) and carries links whose group id returns 404, and nearly all run far
past the length the operator tuned by hand (R11). **D-2026-021 then settled the question by the
operator's direction:** the operator will supply a final list whose structure will change, and
its ASK AI answers will be served as they are — the store's first content, loaded once, with no
transform. The session that recorded the ruling also measured, read-only, that a
verbatim-from-abstract transform yields 7,335 ready texts (median 72 words); that stands as
record. This document's earlier recommendation to hold the corpus back as reference-only is
withdrawn. The pillar and category columns need no decision: they are the cache's axes, and
Phase 4 tags every stored answer with them.

---

## 3. The design

### 3.1 One request, in order

```
question in
  1. screen it            an instruction is refused; nothing is paid for
  2. look up the stored answer by normalised question
        hit   → confirm the cited records have not changed → serve it
        miss  → 3. embed, retrieve, screen the records
               4. generate (NVIDIA, thinking off) or fall back (Workers AI)
               5. gate: parse, check every span, run checks C1–C5
               6. answer the reader
               7. store it once — only a complete, cited, NVIDIA answer
```

A hit is one indexed database read plus one read of the cited records. It calls no model.

### 3.2 What is stored, and what never is

**Stored once:** a complete answer that cites at least one record, produced by NVIDIA on the
live path, for a question that has no row yet.

**Never stored:**

- A refusal — "The answer service could not produce a verified answer…".
- A "No records in the collection match this question" reply.
- A Workers AI fallback answer. An answer is written once and read forever (R8), so a degraded
  answer would be served forever.
- A reply the API cut off at the token ceiling.

**The checks flag, they do not block** (R10). Checks C1–C5 run on every answer before it is
stored, in a few milliseconds, and the result is saved with it. A flagged answer is still
stored and still served; it appears in the curator's queue.

**Fail soft** (R4). If the lookup fails, the request continues to the live path. If the store
fails, the reader already has the answer. A support dependency never costs a reader an answer.

### 3.3 How a question finds its answer

Exact match on the normalised question.

- **Normalise** with the project's existing normaliser in `functions/_shared/translit.mjs` —
  the curator's transliteration rule (D-2026-016). Lowercase, punctuation to single spaces,
  whitespace collapsed. No second copy of the rule is written.
- **No alias expansion** in the key (D-2026-015).
- **Why exact is enough.** A card's question is deterministic — `Tell me about "<title>"` — so
  every click on that card is the same key. A reader who types the same thing a different way
  has asked a new question: it is generated once and stored under its own key. That is how the
  cache grows to 12,000 (R9).
- **A disabled row keeps its key.** Disabling an answer means "always answer this live": the
  lookup skips it, the live path runs, and the new answer is not stored because the key is
  taken.

### 3.4 When a cited record changes

Each stored answer carries, for every record it cites, a hash of the exact text the model was
shown. On a hit, the cited records are read back and hashed again with the same function. If
any differ, the hit is treated as a miss: the answer is regenerated and the row is overwritten.
An edit by a curator is overwritten the same way; the previous text is recorded in the audit
log first.

This costs one vector-store read per hit and writes nothing unless a record really changed.
It needs no change to the nightly sync and it holds even if the sync has not run. On a
deployment with no vector store configured, the hit is served without this confirmation. The
alternative — marking rows in the nightly sync — costs nothing per hit but needs a change to a
second Worker and misses deletions. This is the recommended choice; it is listed in §10 so it
can be overturned.

### 3.5 Quality

| ID | Check | Catches |
|---|---|---|
| C1 | every `[n]` points at a record that was returned | a dangling citation |
| C2 | every number in the answer appears in the cited abstract | an invented count, date or measure |
| C3 | proper nouns and Sanskrit terms appear in the cited abstract, tolerating romanisation | an invented name |
| C4 | no clinical instruction | medical advice |
| C5 | 220 words or fewer | an essay where a paragraph was asked for |

C2 is the one that matters: all six flags in the proving sample were C2 or C3. Two known
defects are fixed when the checks move into the Worker:

- "69" in an answer is flagged when the abstract says "Sixty-nine". Number words are accepted.
- The checks use only the first cited abstract today. They use every cited record.

The span check stays as it is (`ask.ts:168`): when the model supplies claims, each span must be
a substring of the record it cites.

### 3.6 The admin tab — "Ask answers"

A new section in `/admin/`, for curators and admins. Shipped **with** the cache, not after
it: flags nobody can act on are the same as no flags.

- **Opening view: the queue.** Flagged answers first, newest first.
- **A count line that names its scope:** "Ask answers (test database): 412 serving · 9 flagged ·
  2 disabled".
- **Search, and filters** for flag, status, pillar, category and origin. Pages of 50. No flat
  list (R3).
- **Row actions:** edit, disable, re-enable, regenerate.
- **The editor** shows the answer, each flag with the offending number or name highlighted, and
  the cited abstracts beside it with the matching spans marked, so a curator can settle a flag
  in seconds.
- **Save** sets `origin` to `curator-edited` and clears the flags. It writes an audit row.
- **Sample view:** five random serving answers, for a curator who is sampling (R2).
- **No popularity column.** Nothing is counted per serve (R8). What readers ask about comes from
  Analytics Engine, which the site already has.

### 3.7 The curator writes answers

- **In the record editor, a new "ASK AI answer" block.** It shows the record's stored answer if
  there is one, a **Generate draft** button, the flags, and **Save**.
- **Generate draft** uses the same generator as `/api/ask` — the operator's prompt, the span
  check, checks C1–C5 — and stores nothing until Save. A reasoning pass is allowed here
  (D-2026-018 allows it for the curator draft).
- **Save** is a curator write: `origin = curator-edited`, flags cleared, audit row.
- **Whether a pin's "GENERATE draft" keeps its own format is DECISION 2.** Today
  `/api/curation/draft` writes a three-to-five-sentence editorial note from its own prompt, with
  no span check and no parse check.

### 3.8 Answers as retrieval material

"Use it as a RAG" (R6) means two things here, and only the first is in the main build:

1. **A stored answer is retrieved and served** when the question matches it (§3.3). It is
   legitimate to serve because every claim names its record (R6).
2. **A stored answer is offered to the generator as reference** when a reader asks something
   else about the same record. This is Phase 5 and it is gated on a measurement, because its
   benefit has never been measured: it is adopted only if it improves the evaluation set without
   adding latency.

There is no second vector index. A second, parallel index is on the session's DO-NOT list, and
`EMBED_DIMENSION` stays 384.

### 3.9 What a reader sees

A stored answer is shown exactly as a live one. The "Editor reviewed" tag appears only when
`origin` is `curator-edited`. No answer shown to a reader names Zotero, Zilliz, Cloudflare or
NVIDIA (R16).

---

## 4. Data model — migration 014

`ask_answers` (migration 011) is kept and extended. Three steps, because SQLite cannot combine
adding a column with filling it.

**014a — add columns**

```sql
ALTER TABLE ask_answers ADD COLUMN lookup_key     TEXT;                      -- 'q:' + normalised question
ALTER TABLE ask_answers ADD COLUMN flags          TEXT NOT NULL DEFAULT '[]'; -- JSON [{check, detail}]
ALTER TABLE ask_answers ADD COLUMN claims         TEXT;                      -- JSON: the checked claims, with spans
ALTER TABLE ask_answers ADD COLUMN pillar         TEXT;                      -- evidence | explore | integration | innovation
ALTER TABLE ask_answers ADD COLUMN categories     TEXT;                      -- OPENCODE category names, ';' separated
ALTER TABLE ask_answers ADD COLUMN model          TEXT;                      -- model id, or 'curator'
ALTER TABLE ask_answers ADD COLUMN prompt_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE ask_answers ADD COLUMN canonical      INTEGER NOT NULL DEFAULT 0; -- 1 = answers the record's own card question
```

**Backfill** — `scripts/backfill-answer-keys.mjs` sets `lookup_key` for existing rows with the
same normaliser the Worker uses. Where two rows normalise to one key, the lowest `id` is kept
and the others are set to `disabled`.

**014b — one lookup key, two indexes**

```sql
CREATE UNIQUE INDEX IF NOT EXISTS ask_answers_lookup ON ask_answers(lookup_key) WHERE lookup_key IS NOT NULL;
DROP INDEX IF EXISTS ask_answers_question;
DROP INDEX IF EXISTS ask_answers_status;
```

`ask_answers_key` stays: it answers "every answer about this record" for the admin tab.

**Why these indexes.** A written row counts as the row plus each index entry on it. With two
indexes an answer costs 3 rows written, down from 4. The status filter in the admin tab scans a
table of at most about 12,000 rows, which SQLite does in milliseconds.

**The insert is idempotent:**

```sql
INSERT INTO ask_answers (…) VALUES (…)
ON CONFLICT(lookup_key) WHERE lookup_key IS NOT NULL DO NOTHING;
```

Two readers asking the same new question at the same moment produce one row.

**`sources` holds no abstracts.** An entry is `{ id, cited, title, authors, year, journal, href,
hash, abstractKind }` — about 1 KB. With abstracts a row would run to tens of KB, and 12,000 of
them to hundreds of MB. Budget: 8 KB per row, with the median measured in the Phase 1 PR.

**Column semantics that do not change:** `status` is `serving` or `disabled`. `origin` is
`generated` or `curator-edited`. `hits` exists and is never incremented.

---

## 5. Files

| File | Change | Phase |
|---|---|---|
| `functions/_shared/answers.ts` | **New.** `normaliseQuestion`, `lookupKey`, `recordText`, `hashText`, `lookupAnswer`, `sourcesUnchanged`, `storeAnswer`. | 1 |
| `functions/_shared/answer-quality.mjs` | **New.** `checkAnswer(answer, records)` returning the flags. The five checks move here; `scripts/check-answer-quality.mjs` becomes a thin command over it, so there is one copy of the rules. | 1 |
| `functions/api/ask.ts` | **Targeted patches, never a rewrite.** The lookup before the NVIDIA check; `served` and `cached` in the response; the store after a verified answer; `recordText` extracted so the live path and the staleness check share one definition. | 0, 1 |
| `functions/_shared/generate.ts` | **New, Phase 3.** The generation block moved out of `ask.ts` unchanged, so `/api/ask` and the curator's draft call one function. | 3 |
| `functions/api/answers/index.ts` | **New.** `GET` — list with search, filters, pages; curator and above. | 2 |
| `functions/api/answers/[id].ts` | **New.** `PATCH` — edit text, disable, re-enable; audit row. | 2 |
| `functions/api/answers/draft.ts` | **New.** `POST` — generate a draft for a question or a record; stores nothing. | 3 |
| `functions/api/answers/regenerate.ts` | **New.** `POST` — regenerate one answer; overwrites; audit row. | 2 |
| `functions/api/answers/sample.ts` | **New.** `GET` — five random serving answers. | 2 |
| `src/pages/admin.astro` | A new section, `answers`, and the "ASK AI answer" block in the record editor. | 2, 3 |
| `migrations/014a-ask-answers-columns.sql`, `014b-ask-answers-lookup.sql` | §4. | 1 |
| `scripts/apply-migration-014.mjs` | Runs 014a, the backfill and 014b against the **test** database only, on the pattern of `scripts/apply-migration-test.mjs`: hardcoded test id, the production id present only as a tripwire. Reads its token from `ENV/`. | 1 |
| `scripts/test-answers.mjs` | Plain Node assertions in the style of `scripts/test-translit.mjs`; added to `ci.yml`. | 1, 2 |
| `scripts/write-warm-to-d1.mjs` | Retired — replaced by the store in the Worker. | 1 |
| `scripts/import-opencode-axes.mjs` | **New.** Writes `functions/_shared/record-axes.json`: record key to pillar and categories. | 4 |
| `scripts/guard-d1-writes.mjs` | **New.** A script that would write more than 10,000 rows to D1 refuses without `--allow-rows N`. | 6 |
| `scripts/deploy-test.mjs` | The seed moves behind `--reseed`. | 6 |

Every new route follows the rule already written at `ask.ts:221`: an exception in the route is a
JSON response, always. Every write route checks `can(session.role, 'curator')` and calls
`audit(env, actor, action, target, detail)`.

**Response additions from `/api/ask`:**

```json
{ "served": "live", "cached": "inserted", "origin": "generated" }
```

`served` is `live` or `warm`. `cached` appears only on a live answer: `inserted`, `duplicate`,
`skipped` (nothing storable, or the key is taken by a disabled row) or `failed` (the write
failed; the reader still has the answer). A warm answer returns `provider: "cache"` and its
stored `sources` in the shape the panel already renders.

---

## 6. Build order

Rules that apply to every phase:

1. Branch, PR, `ci.yml` green, merge to `test`, `deploy-test.yml` holds for approval, verify on
   `goal-ayurveda-test`, PR `test` to `master`, `deploy-prod.yml` holds for approval, verify on
   production (D-2026-019).
2. `npm run backup` before anything that writes to D1.
3. A migration runs on the test database first.
4. One PR and one decision-log entry per phase. `SESSIONS.md` and `session-log.json` are updated.
5. Never `npm run deploy:test` by hand.

### Phase 0 — Close the retrieval gap · TO BUILD

An answer is written once and read forever, so an answer built on weak retrieval is served
forever. Retrieval is fixed first.

1. Import `expandQuery` from `functions/_shared/glossary-score.mjs` and run it on the screened
   question before the embedding (`ask.ts:282`). It follows D-2026-012, 013, 015 and 016.
2. Add the rare-concept second pass: when a glossary concept in the question occurs in ten
   records or fewer, run a second query built from that concept's own vocabulary and merge its
   hits. Measured: the elephant record moves from rank 40 to rank 1 or 2, and one query cannot
   reach it because the store caps results at 20.
3. The glossary re-rank stays off. It was measured harmful: a 0.667 match placed above a 0.786
   exact-title match.
4. Make the Workers AI fallback fire on an NVIDIA HTTP error as well as on unusable text: catch
   the throw from `completeEx` and try the fallback before answering `ok: false`.

**Done when:**

- `node scripts/eval-retrieval.mjs` — at least the current 3 of the curator's 4 flagged cases,
  with case #4's neighbours on-topic and case #3 not regressed.
- `node scripts/verify-ask-prompt.mjs` — 13 of 13.
- On the test site, `node scripts/eval-goal-chat.mjs` — citations present on every answered
  case, every refusal case still refusing.
- A request that meets an NVIDIA error returns `provider: "workers-ai"`, not `ok: false`.
- `npm run typecheck`, `npm run build` (1,500 pages or more) and `npm run check:panels` pass.

### Phase 1 — The cache · TO BUILD

1. `functions/_shared/answer-quality.mjs`: move the five checks; fix number words and
   multi-record lookup; add both cases to `test-answers.mjs`.
2. `functions/_shared/answers.ts`: the lookup, the hash, the store.
3. Migration 014 on the test database. First confirm whether 011 was ever applied there and in
   production; apply 011 where it was not.
4. `ask.ts`: the lookup after the question screen (`ask.ts:257`) and **before** the NVIDIA check
   (`ask.ts:258`), so a stored answer is served even while NVIDIA is down; the store before the
   response is built (`ask.ts:437`).
5. Retire `scripts/write-warm-to-d1.mjs`.

**Done when — each line is real output pasted into the PR:**

- The same card question sent twice to the test site: the first answers `served: "live"` with
  `cached: "inserted"`; the second answers `served: "warm"` with an identical answer.
  `SELECT COUNT(*) FROM ask_answers` on the test database returns 1.
- Warm latency: target a median under 0.5 s, measured over 20 calls, against 3.4–11.0 s live.
- The same question sent five more times: `updated_at` and `hits` are unchanged. Nothing is
  written per serve.
- A question nothing matches: the count is still 1. A refusal is not stored.
- A forced NVIDIA error: the fallback answers, `provider: "workers-ai"`, the count is still 1.
- Two simultaneous requests for one new question: one row.
- A changed cited record: the row is overwritten, an audit row exists, the answer reflects the
  change.
- A write that throws, in a unit test with a failing `env.DB`: the response is still `ok: true`
  with `cached: "failed"`.
- **The control can fail:** with the lookup removed, the second call returns `served: "live"`.
  Both outputs are in the PR.
- The "Sources" list rendered warm is identical to the one rendered live.

### Phase 2 — Flags and the admin tab · TO BUILD, ships with Phase 1

**Done when:**

- `/admin/` shows "Ask answers" with a count line that names the test database.
- The queue lists the 6 known flagged answers from the proving sample, each with its number or
  name highlighted.
- Editing one sets `origin` to `curator-edited`, clears its flags and writes an audit row.
- Disabling one makes the next ask answer live with `cached: "skipped"`.
- A viewer role receives 403 on every write route.
- The page loads in under 2 s with 12,000 rows in the table. Seed the test database with
  throwaway rows to get there: 12,000 stored answers cost about 36,000 rows written, so it goes
  in three daily chunks of 4,000 against the account-wide cap.

### Phase 3 — The curator writes answers · TO BUILD, needs DECISION 2

1. Move the generation block from `ask.ts` into `functions/_shared/generate.ts` without
   changing a byte of behaviour. Prove it: the evaluation set returns identical responses before
   and after.
2. `/api/answers/draft` and the "ASK AI answer" block in the record editor.
3. `/api/curation/draft` goes through the same generator, so the editor is never handed the
   model's raw text — the defect class of D-2026-017.

**Done when:**

- Generate draft on a record returns an answer in the operator's format with its flags, and
  `ask_answers` is unchanged.
- Save stores it with `origin = curator-edited`; the next reader's ask returns that text as
  `served: "warm"`.
- The 23 proving-sample answers and the operator's two leaked questions return identical
  responses before and after the move.

### Phase 4 — OPENCODE · TO BUILD, needs DECISION 1

**Not gated — the axes.** `scripts/import-opencode-axes.mjs` writes
`functions/_shared/record-axes.json` from the corpus: key to pillar and categories. A category
is stored as one of ten ids, not as text, to keep the file small; the bundle size is measured
in the PR. Every answer stored from then on is tagged with the pillar and categories of its
first cited record, which is what the admin tab filters on.

**Gated on the operator's final list (D-2026-021).** The store's first content is the final
list the operator will supply; its ASK AI answers are served as they are, loaded once, with no
transform from this plan. The mechanics below stay; the source file and the table's shape are
retargeted to the final list's structure when it arrives.

- `migrations/015-opencode-answers.sql`:
  `opencode_answers (zotero_key TEXT PRIMARY KEY, answer TEXT NOT NULL, pillar TEXT, categories TEXT, imported_at TEXT NOT NULL)`.
- `scripts/import-opencode-answers.mjs`: at most 4,000 rows per run, test database first, the
  write guard applied, `npm run backup` first.
- The "Adopt into editor" panel this plan previously specified is dropped: under D-2026-021 the
  answers are served as loaded, not held for a curator to adopt.

**Done when:**

- The admin tab filters by each of the 10 categories and 4 pillars, and the counts match the
  corpus table in §2.1.
- A serving row that names a backend or carries a dead link is flagged by the checks rather
  than blocked (R10), and the flag count is visible in the admin tab. With the final list
  served as loaded (D-2026-021), flags are the mechanism — not a gate in front of the reader.

### Phase 5 — Measured extensions · OPTIONAL

Each is adopted only if its measurement says so.

| Extension | Measurement that decides it |
|---|---|
| Stored answers offered to the generator as reference (§3.8) | The evaluation set with and without: adopted only if the grounded rate or an editor's judgement of quality improves, with latency up by no more than 20%. |
| Near-duplicate questions ("what is abhyanga" and "abhyanga meaning") | A keyword index over stored questions in SQLite FTS5. Adopted only if it redirects a measured share of live asks to a stored answer without serving an answer to a different question. |
| One answer per category ("What does the library hold on Veterinary Ayurveda?") | Needs category pages on the site, which do not exist. Not an ASK AI task alone. |

### Phase 6 — Protecting the free tier · needs DECISION 3

1. **The D1 limiter stays out.** Its removal is in the working tree and is committed here.
2. **What a limiter is for.** `/api/ask` is public and unauthenticated. A question that is new
   spends NVIDIA free-tier quota and about 8 s of a 550-billion-parameter model. A script asking
   distinct questions in a loop can spend a day's quota and take ASK AI down for readers. With
   the cache, repeated questions cost nothing, so the limiter's job narrows to floods of new
   questions. Whether that risk is worth a mechanism is the owner's call (DECISION 3).
3. **If yes, the mechanism.** A Cloudflare rate-limiting rule needs a hostname in a zone the
   account owns; `*.pages.dev` is not one, so a rule needs a custom domain on the Pages project.
   A Worker rate-limiting binding has **not** been verified to work in Pages Functions. The
   first task is a 15-minute spike to find out.
4. **A write-budget guard.** `scripts/guard-d1-writes.mjs`, on the pattern of
   `scripts/guard-blocked.mjs`: a script that would write more than 10,000 rows to D1 refuses
   unless given `--allow-rows N`. Applied to `deploy-test.mjs`, `apply-migration-014.mjs`,
   `import-opencode-answers.mjs` and `backfill-answer-keys.mjs`. Prove it by making it refuse.
5. **`deploy-test.mjs`** seeds only with `--reseed`.

---

## 7. Cost against the free tiers

D1 free tier: 100,000 rows written per day, shared by every database in the account; 5,000,000
rows read per day. A written row counts as the row plus each index entry on it.

| Event | D1 rows written | Other calls |
|---|---|---|
| A stored answer is served, cited records unchanged | 0 | 1 row read · 1 vector-store read |
| A new question is answered and stored | 3 | 1 embedding · 1 vector query · 1 NVIDIA call |
| A new question gets a fallback answer or a refusal | 0 | as above, nothing stored |
| A stale answer is regenerated | about 4 | one live generation |
| The admin tab lists, filters, samples | 0 | reads only |
| A curator edits or disables one answer | 3 or 4, plus 1 audit row | — |
| OPENCODE imported as the reference layer | about 23,400, once | — |

At the owner's scale, 1,000 new questions in a day cost 3,000 rows — 3% of the daily cap. There
is no bulk load and no recurring write (R8, R9).

**Outside this plan, and still costing:** the nightly sync's own writes to D1, and the test
deploy's seed. Both are on the task board.

---

## 8. Working in parallel

Two agents can build this at once if each owns its files and touches nothing else.

| Agent | May write | Starts |
|---|---|---|
| A | `functions/api/ask.ts`, `functions/_shared/answers.ts`, `functions/_shared/answer-quality.mjs`, `functions/_shared/generate.ts`, `scripts/check-answer-quality.mjs`, `scripts/test-answers.mjs`, `migrations/014*`, `scripts/apply-migration-014.mjs` | now |
| B | `functions/api/answers/*`, `src/pages/admin.astro` (the answers section and the record-editor block only), `scripts/import-opencode-*.mjs`, `functions/_shared/record-axes.json` | when 014 is applied to the test database |

Phases 0 and 1 both edit `ask.ts`, so they are one agent's work in that order.

---

## 9. Decisions needed from the owner

| # | Decision | Options | Recommended | Blocks |
|---|---|---|---|---|
| 1 | **What the 11,709 OPENCODE answers are** | **SETTLED — D-2026-021 (2026-12-20).** The operator: "I will give final list this one is for the idea -- structure will Change the ASK -AI (This will be served As is)". The store's first content is the operator's final list, loaded once, served as loaded, with no transform from this plan. This plan's earlier "reference layer" recommendation is withdrawn. | — | Phase 4's import, once the final list arrives. The axes are not blocked. |
| 2 | **Does a pin's "GENERATE draft" follow the ASK AI answer format?** | **a.** Keep its own format — a three-to-five-sentence editorial note — while sharing the generator, the span check and the parse check. **b.** Switch it to the ASK AI answer format. | **a.** The findings block and the ASK AI answer are two artifacts a curator reads side by side; one format would make them identical. | Phase 3's prompt for `/api/curation/draft`. |
| 3 | **Rate limiting on the AI routes** | **a.** An edge limiter, by whichever mechanism the spike confirms. **b.** None: the cache already makes repeated questions free. | Decide after Phase 1 has run a week, with the count of new questions per day in hand. | Phase 6, items 2 and 3. |
| 4 | **Migration 014 on production** | Approve, or hold. | Approve after it has run on the test database. | Phase 1 on production. |
| 5 | **Two curator data decisions carried from the board** | Case #1: is "youth" a bridging synonym under GOAL-107 *Rasayana Tantra*? And record `YKSDC64J` has no abstract — what should retrieval do with it? | A curator's call, not a code change. | Retrieval reaching 4 of 4. Does not block the cache. |

---

## 10. Choices made here that can be overturned

1. Fallback answers are never stored.
2. Refusals and "nothing matches" replies are never stored.
3. A changed cited record is detected when the answer is served, not by the nightly sync.
4. A stale answer is overwritten and its previous text goes to the audit log.
5. Migration 014 drops two redundant indexes.
6. The lookup is an exact match on the normalised question; near-duplicates are Phase 5.
7. Retrieval is wired before the cache is switched on in production.

**Governance steps, in order:**

1. Append R1–R10 to `docs/decisions/DECISIONS.md` in the 8-field format, with the owner's words
   verbatim. They are in no log today.
2. Log the owner's ruling on each item in §9 the same way.
3. Record this plan on the task board in `docs/tasks/TASKS.md`.

---

## 11. DO-NOT list for whoever builds this

- **Never serve raw model text**, and never restore the raw-text fallback (D-2026-017).
- **Do not reword the system prompt** in `ask.ts`. It is the operator's wording (R11).
- **`thinking: false` stays on the live path** (D-2026-018).
- **Nothing writes to D1 when an answer is served.** No hit counter.
- **No draft state and no approval step** on stored answers (R2, R10).
- **No bulk generation.** The cache fills as readers ask (R9).
- **No second vector index, and `EMBED_DIMENSION` stays 384.**
- **No backend name in anything a reader sees** — Zotero, Zilliz, Cloudflare, NVIDIA (R16).
- **Fail soft.** A lookup or a write that fails never costs a reader an answer.
- **Prove each control by breaking it.** A check that has never failed is indistinguishable from
  one that is not installed.
- **Every count names its scope** — which table, which environment.
- **Verify by effect.** A config read is not verification; the response is.
- **Never run `npm run deploy:test` by hand** until Phase 6 has moved the seed behind
  `--reseed`.

---

## 12. What "done" looks like

Ask a card's question twice on production. The first answer takes a few seconds; the second is
instant and identical. The admin tab shows the answer, flags it if a number or a name is not in
its source, and lets a curator fix it in seconds. The counts on that tab say what they count.
Nothing on the path wrote to the database to serve it. And no reader has been shown the model's
raw text, a backend's name, or an answer to a question they did not ask.
