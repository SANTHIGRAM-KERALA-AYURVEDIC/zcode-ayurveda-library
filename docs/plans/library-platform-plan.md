# G.O.A.L. library — one plan for the data layer, search, answers and deploy

**Status:** PLAN — presented to the operator 2026-12-20, awaiting review. Nothing in it is built.
**Environment:** `prod` = goal-ayurveda-library, `test` = goal-ayurveda-test, `local` = this tree.
**Written after** six read-only research workstreams, `Parallel/ws-06`…`ws-11`.
**Relation to `ask-ai-answers-build-plan.md`:** that plan remains the design of the warm-answer
cache (rulings R1–R16, checks C1–C5, the admin tab). This plan covers the whole library and
states which of its storage and migration sections it replaces.

---

## Part A — Requirements (owner's words first, then what they mean in the build)

### A0. Why this plan exists

- Owner, 2026-12-20: *"currently, running on Cloudflare, and one of R1 limits keep hitting
  (May be issue is--your agents are Seeding every time entire R1 all the time) all the time, and
  this is not working out very well."*
- Owner pitched the library to Neon; Neon replied (Dylan): *"I've added a $500 credit to your
  Neon account (your "Nikhil" organization), good for 12 months. Credits apply to paid usage, so
  to start using it, upgrade the organization to the Launch plan… Launch has no monthly
  minimum… pgvector is supported… Postgres full-text search covers the lexical side, and
  computes scale to zero between nightly syncs."*
- Owner on the OPENCODE work: *"using local stack, I have prepared a very good semantic
  understanding, and embddings answer to create warm answers, and all of these are enhanced using
  NOMIC, Ayurveda trained model PARAM2 and Own created understanding of Hindi, sanskrit and
  english words and glossary."*
- Owner on the shape of the answer wanted: *"THIS is BIASED -- I am looking cleanest solution
  --your Brief has no mention of R2 functionality, Edit created by CURATOR they upload images
  -- launch agents read Neon docs, Plan everything and than present a plan to me"*; on the 11,709
  OPENCODE answers: *"research well"*.

**The measured premise (prod, Cloudflare GraphQL, 2026-12-20).** The 100,000 rows/day D1 write
cap was hit on Dec 7, 8 and 9 (90,248 · 94,005 · 115,872 rows) — every time by the test deploy
script re-seeding ~23,500 rows, never by readers. On Dec 19 production wrote 1,093 rows; on
other days 4–76. Production *reads* 3.6 M rows/day, 98% of them one query —
`SELECT COUNT(*) AS n FROM zotero_items` — run 308 times by `/api/status`. So the owner's
diagnosis is right (re-seeding is the cause) and the cap has not recurred since Dec 9, but the
seed still runs on every `npm run deploy:test` (`scripts/deploy-test.mjs:41-42`).

**Correction, measured later the same day (prod, 18:50 UTC Dec 19).** *Two* D1 limits are being
hit, not one, and the read cap is live right now. The account has read **5,841,547** rows today
(production 3,470,084 · test 2,371,463) against the Free allowance of 5,000,000 per day **per
account**, and production D1 answers:
`{"code":7500,"message":"Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC)"}`.
Effect: `/api/status` throws (`error code: 1101`) and every database-backed console function is
refused until 00:00 UTC. Readers are not affected (static pages, search and retrieval work).
Cause: the health endpoint's `COUNT(*)` over `zotero_items` on every poll (`status.ts:37`) —
rows read = rows scanned — in production and again on test, against one shared allowance.
The write cap (Dec 7–9) came from re-seeding; the read cap (Dec 19) comes from the health check.

**A second, independent live fault (prod, same hour).** NVIDIA answers the production generation
model with `HTTP 400 — "DEGRADED function cannot be invoked"`; `/api/ask` returns
`ok:false` ("The answer service is unavailable … The matched records are below") — retrieval
works (the right record is found at 0.78), generation does not. Measured on the same key, ten
models: three answer (`nemotron-3.5-super-vl-120b-a12b` 475 ms, `nemotron-3.5-lightning-30b-a3b`
672 ms, `nemotron-3-nano-omni-30b-a3b-reasoning`), two time out at 45 s (`stepfun-ai/step-5-preview`,
`nemotron-3.5-bolt-e4b`), two are end-of-life with 410 (`google/gemma-4-31b-it` 2026-11-24,
`meta/llama-3.1-8b-instruct` 2026-08-26), two return 404 (`Qwen3-235B-A22B`, `Qwen3-32B`).
The site has one generation model and no substitute.

### A1. Standing requirements — binding, from rulings already on file

| # | Requirement | Source (verbatim where quoted) |
|---|---|---|
| S1 | Two instances, test and production, and neither may exceed a free allowance | *"We need two database... two instances because to test. But it doesn't have to exceed my free limit rate"* · *"this has to run smooth. It doesn't has to burn resources."* · *"All I care its not Taxing our INFRA."* · build plan R15 (free tiers are a hard ceiling) |
| S2 | Local → test → live, in that order; nothing reaches production without the owner's word | *"No-cloud is not correct - 1st local, Than CF TEST and CF MAIN/Live."* · *"you don't push anything unless it is approved."* |
| S3 | Backup before every state change | *"for any such changes, there should be a backup provision… you must back up, take dump of important things. Then make changes."* · GOAL-03 |
| S4 | Changes go through a reviewed pull request; process guarantees come last | *"if this is not followed and I don't have control it cannot happen and Rejected."* · *"Github is last"* |
| S5 | Several users with different capabilities; every write records who made it | roles admin / curator / viewer (`goal-user-management-cloudflare-pivot`) |
| S6 | The stored answer is the default; generated when a reader clicks, never bulk-generated; no approval step; checks flag, they do not block; no backend names in reader text | build plan R1, R2, R8, R9 (*"We let this generate as, and when user will click, not force generate"*), R10, R16 (*"OUTSIDE USER HAS NO INFORMATION OF ZOTERO"*) |
| S7 | Answer quality is the agent's responsibility and must be measured | *"You are in charge of quality, so you have to build that. The answer is your responsibility."* · checks C1–C5, span grounding |
| S8 | Honest empty states: strong match → grounded answer; weak → "nothing closely matches" + nearest topics; none → "not in the collection" | `goal-warm-answer-quality-gate`, `honest-empty-state-over-synonym-serving` |
| S9 | Warm answers become something the library retrieves from | *"this itself evolves into a rag For library to retrieve answers from"* |
| S10 | AI never authors a curated record; a curator edits, the system records | AGENTS.md §2 · *"It's absolutely my content"* (R6) |
| S11 | The vector index stays 384-dim; no second vector index | AGENTS.md §2 · build plan §11 |
| S12 | Each record's classified type is a column in the database, not a per-request heuristic | *"Then in database itself, basically mark that uh which a record uh falls into category…"* (migration 012 design) |
| S13 | Keys only in credential files or secret stores; never in a document, log or response | GOAL-05 |
| S14 | Public copy never names a backend system | AGENTS.md §2 · R16 |
| S15 | No external service is added without proving the stack cannot do it | owner is *"actively sceptical of added external services"* |

### A2. New requirements from today's instruction

| # | Requirement | Means in the build |
|---|---|---|
| N1 | **Cleanest solution.** One design, not a menu | the fewest stores that can do the job; each thing stored once; each fact has one home |
| N2 | **No routine re-seeding.** A deploy never writes the database | test data comes from a copy of the real thing, not from a script that rebuilds it |
| N3 | **Neon is used**, under its credit, and the design must still stand on Neon's free allowance when the credit ends | costed per month; nothing designed that only a paid plan can run |
| N4 | **R2 is planned, not assumed**: site imagery, and the images and video a curator uploads from the console | upload → store → serve documented end to end in the new design |
| N5 | **The OPENCODE semantic work reaches readers**: the trilingual glossary, the record classifications, the Nomic/Param2 embeddings, the 11,709 prepared answers | each layer is either wired in, transformed and wired in, or set aside with the measurement that says why |
| N6 | **Every open choice is the owner's**, listed with evidence and one recommendation each | Part C |

### A3. Prior art checked before proposing (AGENTS.md §9.1a)

`node scripts/prior-art.mjs` run 2026-12-20:

| Query | Hits | Binding content |
|---|---|---|
| Neon | RESUME.md 3 · memory LOG.md 4 | Neon Postgres proposed 2026-12-11 and **deferred**: *"Defer. Log it, build nothing yet."* Revisit when D1 writes are restored and the OPENCODE glossary is wired into `ask.ts`; open question was replace-or-alongside. **The owner reopened it on 2026-12-20.** |
| warm answer | knowledge 10 · TASKS · RESUME · LOG · MEMORY (12) | `ask-ai-answers-build-plan.md` R1–R16, checks C1–C5, five open owner decisions |
| vector store | knowledge 01/02/07/08 · RESUME · MEMORY (11) | 384-dim pinned (GOAL-04); Zilliz primary, Vectorize fail-over; a wider model is a re-index, *"let the trial decide"* |
| rate limit | 44 across knowledge, tasks, RESUME, memory | removed in the working tree; decision 3 of the build plan |
| full-text search · image upload · Hyperdrive | none | fresh design is safe |

### A4. What "done" must look like (acceptance, verified by effect — GOAL-02)

1. `npm run deploy:test` (or its GitHub workflow) completes and **writes zero rows** to any
   production database; shown by the write counter before and after.
2. A question typed in the console on `test` returns a stored answer on the second ask, with no
   generation call — shown by the server log line.
3. A curator uploads a picture on `test`; it is served from the private bucket through the
   Worker route; shown by the HTTP status and the byte size.
4. A Sanskrit or Hindi transliteration variant of a title finds the record — shown by the
   sibling-pair test (`Matanaga` / `Matangaliilaa`, `Susruta` / `Suśruta`).
5. Monthly cost printed from the vendors' own usage pages, against the free allowances.
6. Production switch-over is a reviewed pull request, with a restore rehearsed on `test` first.

---

## Part B — The solution

Research behind every number below: six read-only workstreams, 2026-12-20, reports in
`Parallel/ws-06`…`ws-11` (see *Evidence* at the end). Labels: **measured** = read from a live
system today · **verified** = read on the vendor's own page or in this repository · **inferred**.

**Terms used below.** *R1–R16* and *C1–C5* are the warm-answer plan's rulings and checks
(`ask-ai-answers-build-plan.md`; C5 = "a short paragraph, not an essay"; R16 = no backend names
in reader text). *Neurons* are Workers AI's free-tier unit — 10,000 a day. *`.22`* is your
second machine on the local network (192.168.1.22), which serves Param2. *Promoted items* are
records a curator adds by hand from the console. *The 0-of-42 failure* is the GitHub deploy
pipeline: 42 runs, none succeeded, all at the step that fetches Zotero during the build.
**Counts, so the numbers reconcile:** 12,505 Zotero items · 11,551 records in the live index
(Zilliz's own count, 19 Dec) · 11,399 distinct keys in the local build mirror · 11,709 rows in
OPENCODE's corpus, of which 11,390 are in the live set and 11,262 have five resolvable
neighbours.

### B1. The principle

**Everything is written to and stored in Neon. The public site is served from copies published
ahead of time, with one deliberate exception: ASK AI's vector lookup reads Neon directly.**

Why not "the site just reads Neon": Neon's Free plan gives 100 CU-hours a month and cannot keep
the compute on; every isolated query holds it on for five minutes; past the allowance Neon
refuses every connection — *including `pg_dump`* — until the next billing period (verified,
ws-06). So each public path was tested against that rule:

| Public path | Can it be a published copy? | Decision |
|---|---|---|
| Pages, archive, record lists | yes — built ahead | static, from Neon at build |
| Keyword search | yes — already a bundle in R2 | static bundle, built from Neon |
| Warm answers | yes — written once, read forever | R2, published on write |
| Images | yes — files | deploy and R2 |
| **Vector lookup for a new question** | **no** — the question is not known ahead | **reads Neon** |

The exception is the one metered read in the design. Each isolated question holds the compute
for five minutes, so one question a day costs 0.625 CU-hours a month; B12 gives the totals by
traffic. A switch already in the code (`VECTOR_PROVIDER`) moves lookup to Zilliz in one config
change if traffic outgrows it.

**The alternative, stated as fairly as I can.** Keep the public lookup on Zilliz, exactly as it
runs today, and let Neon be the master copy only. For it: $0 with no metering and no wake risk;
it works now; nothing on the reader's path changes during the migration. Against it: a third
store stays; one vendor more than the design needs; it holds a second copy of every record's
metadata that nothing keeps in step; its free limits are not documented anywhere I could find;
and the cluster disappeared once this month (19 Dec) with no cause recorded. It is the better
choice if ASK AI traffic turns out to be far above 100 questions a day and the credit has run
out — which is why it stays behind the switch for 90 days rather than being retired at once.

The other free candidates for that lookup — measured and verified (ws-09, ws-10):
- **Vectorize**: the free tier stores 5 M vector dimensions and allows 30 M "queried" a month.
  At 384 dimensions that is a ceiling of **13,020 records** (the live index holds 11,551) and
  about **52 questions a day** at a top-50 lookup. Cloudflare's page says in one sentence that
  Vectorize is paid-only and lists a Free column in the next.
- **A second, wider (Nomic) index**: 9.0 M dimensions — over Vectorize's 5 M — and no hosted
  model to embed a visitor's question in that space (ws-09, ws-10).

### B2. Where everything lives, before and after

| What | Today (prod, measured / read in source) | After |
|---|---|---|
| Records — the Zotero mirror | D1 `zotero_items`, plus copies in R2 `search/docs.json`, in Zilliz's metadata and in the 43 MB build file | **Neon `records`** — the one copy; everything else is published from it |
| Keyword search | browser-side search over an R2 bundle built by **two producers with different shapes** | same browser-side search, one producer, plus one shared normaliser for transliteration |
| Vectors | Zilliz (primary), Vectorize (fail-over), a D1 ledger of which records were embedded | **Neon `record_vectors`** (pgvector, 384, same model) — one index; Zilliz kept only as the fallback behind the switch |
| Editorial — pins, post dates, carousel settings | D1 | Neon |
| Users, login attempts, audit, sync cursor, status runs | D1 | Neon |
| Rate limits | D1 table, wired to `/api/analytics` only | in-memory per Worker instance on the AI routes — no store writes (see B5) |
| Logo, carousel and card images | R2, served through `/api/assets/goal/…` — **one Function invocation per image view** | **back inside the deploy** (`public/`): Pages serves static files free, unlimited, cached |
| A curator's uploaded image | R2; saved on the record; **never shown to a reader** | stays in R2; content-hashed key; cached at the edge; **shown on the record card** |
| Keyword bundle, warm answers | R2 `search/docs.json`; answers table on test only, read by nothing | R2 `search/docs.json`, `answers/index.json`, `answers/<hash>.json` |
| Glossary | `functions/_shared/glossary.json`, 157 concepts | **Neon `glossary`**, versioned and curator-editable; exported at build |
| Record type, pillar | type columns in D1; pillar only in OPENCODE's CSV | columns on Neon `records` |
| Neighbours of a record | computed live on every request | **Neon `record_neighbours`** (precomputed, Nomic) plus the live lookup |
| OPENCODE's 11,709 prepared texts | CSV in `OPENCODE\` | **not imported** (B7) |
| Pageviews | Analytics Engine | unchanged |

Stores: six (D1, R2, Zilliz, Vectorize, Analytics Engine, loose JSON) → **three**: Neon, R2,
Analytics Engine — R2 and Analytics Engine are already paid for at $0. Retired: D1, Vectorize,
and Zilliz once the switch has not been needed for 90 days.

### B3. R2 and the curator's image — end to end

**What exists and works** (read in source, ws-08): in the console the curator picks a file
(`admin.astro:300`); the browser re-encodes it to WebP at quality 0.85 and keeps whichever is
smaller (`:1871`); `POST /api/assets/upload` checks the session, the curator role, the type and
a 45 MiB cap and stores the bytes unmodified at R2 key `goal/<record>.webp` with the uploader
recorded (`upload.ts:52-101`); "Apply to record" saves the reference on the record
(`save.ts:94-119`). Video uses `/api/assets/multipart` because a request body caps at 100 MB.

**What is broken — four things, none of them the upload:**
1. **The reader never sees it.** The home card takes its picture from the pillar
   (`LivePicks.astro:199`) and the build export leaves the image field out
   (`sync-curation.js:104-108`).
2. **A replacement is cached as the old picture for a year.** Same key, `immutable`
   (`[[path]].ts:43`) — the file's own comment warns of it.
3. **Every image on the site costs a Function invocation.** The static art was moved to R2 and
   is referenced as `/api/assets/goal/…` in five source files; nothing caches in front; the 34
   originals still sit unused in `public/img/goal/`. Twenty images on a page is twenty of the
   free 100,000 invocations a day, per view.
4. **Two loose ends in the multipart route (as the code stands today):** the part-upload takes
   any object key from the query string without the safety check the single-upload has
   (`multipart.ts:119`), so a curator could overwrite the search bundle; and no route deletes a
   replaced object — the design below adds that deletion.

**After:**
- Static art returns to the deploy: `/api/assets/goal/x` → `/img/goal/x`. R2 keeps only what a
  deploy cannot hold — files a curator uploads.
- The console side does not change. The route stores at `record-images/<record>-<hash8>.<ext>`
  (content-hashed, so a new picture is a new key and caching is safe); the record stores the
  **key**, not a URL; the old object is deleted.
- Serving: the proxy puts Cloudflare's cache in front (`caches.default`), so a repeat view costs
  no bucket read. Measured: neither Pages project has a custom domain, so a public bucket on a
  subdomain is not available today; if a domain is ever attached, that removes the Function too.
- Rendering: the record card shows the curator's image when there is one, the pillar image
  otherwise; the build export carries image, findings, slot and reviewed (it omits all four today).
- Backup: `npm run backup` downloads every `record-images/*` object — irreplaceable curator
  work; today only the search bundle is backed up.
- Cost: R2 free is 10 GB storage, 1 M writes and 10 M reads a month, no egress charge. Uploads
  are a rounding error. Cloudflare's image transformation is not used (5,000 free a month; the
  browser already compresses).

### B4. Neon — schema, connection, two instances, backup

**Tables.** `records` (with a full-text column and a `goal_norm()` normaliser function, GIN
indexes, `pg_trgm` for near spellings) · `record_vectors` (`vector(384)` and no other width — your 384 rule) · `record_neighbours` · `glossary` · `pins` ·
`post_dates` · `carousel_settings` · `users` · `login_attempts` · `audit_log` · `sync_cursor` ·
`status_checks` · `ask_answers`. Dropped: `collections` and `collection_items` (empty, no writer
anywhere), `vector_items` (a ledger), `rate_limits` (B5). Neon ships pgvector 0.8.7; core
full-text search, `pg_trgm` and `unaccent` are available; `pg_search`/BM25 is not (verified,
ws-07). At 12k rows × 384 an exact scan is a few milliseconds — no vector index is needed yet.

**Connection.** `neon()` over HTTP from `@neondatabase/serverless` — already in `package.json`
and imported nowhere. It is Neon's documented default for Workers, needs no pooler and has no
daily statement counter. Hyperdrive is the documented alternative (on the Workers Free plan,
100,000 statements a day, a 60 s cache that is never invalidated on writes — a curator would see
a stale page after saving). One measurement decides it in Phase 1: the driver must fit the Free
plan's 10 ms of CPU per request. If it does not, Hyperdrive with caching off on read-after-write.

**Two instances, no seeding (S1, N2).** One Neon project; branch `main` is production; branch
`test` is a copy-on-write clone with its own compute and connection string. "Refresh test" is
`neon branches reset test --parent main` — seconds, no data copied over the network. Ten branches
are included on both plans. Every seed script is deleted. On Cloudflare: the two existing Pages
projects, each with its own Neon connection string, R2 prefix and `AUTH_SECRET`.

**Backup (S3).** Nightly `pg_dump -Fc` to `backups/<date>/neon/` by a GitHub Action (Neon
publishes the guide) plus the R2 objects and a git tag. Free keeps only 6 hours of restore
history, so the dump is the real backup. Protected branches are a paid feature — the plan is on
Launch while the credit lasts.

### B5. A question, in order (after)

1. Normalise the question. Look it up in the published warm-answer index (R2, held in memory).
   Found → serve the stored answer. No model call. (R1, R8)
2. Classify: a pinned record is the classification; otherwise a deterministic check first
   (title match, glossary hit), a small NIM model only if that is silent.
3. Embed the question — Workers AI `bge-small`, 384, unchanged (GOAL-04).
4. Retrieve from Neon in one statement: nearest 50 by vector, merged with the glossary expansion
   (`expandQuery` — written, never called today) and the pinned record's precomputed neighbours.
   Rank by the OPENCODE formula: similarity + 0.1 × pillar agreement + 0.2 × title overlap.
5. Three outcomes (S8): strong match → answer; weak → "nothing closely matches" plus nearest
   topics; none → "not in the collection" plus browse suggestions.
6. Generate with the NIM chain (B6): JSON with verbatim spans, the operator's prompt unchanged.
7. Verify spans mechanically; checks C1–C5 flag (S7, R10).
8. Store the answer in Neon and publish it to R2. The store is fire-and-forget: if Neon is slow
   or down, the reader still gets the answer and it is simply not cached yet.

Rate limiting: the in-app limiter exists and is not blocked by the `pages.dev` hostname (ws-10);
it is simply not wired to the AI routes. It moves to memory per Worker instance on `/api/ask`,
`/api/curation/draft` and `/api/zotero/search` — approximate by design, zero writes. Zone rules
need a domain; none exists.

### B6. NVIDIA NIM as the agent layer — a setting, not a decision

You said NIM models can be the agents. On 2026-12-20 you then said, verbatim: *"Lets keep it
limited to Nemotron models - that should be more reliable as they are from NVIDIA"*, and, on
seeing the catalogue: *"I'm not sure that this is a decision to go for… There are so many nvidia
models that I see, in str- control, safety, and so many types. So, why not check on that?"* So
this section is a setting the build uses, not something you are asked to rule on.

**Checked, with the real request shape — a grounded answer with verbatim spans, 40 s limit —
against every answer model on the key**
(`Parallel/ws-11-nim-agent-layer/nemotron-probe.mjs`, `general-probe.mjs`):

| Answers today | Time | Eight-case grounding check |
|---|---|---|
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | 3.0 s probe · 89 s for eight real cases | 8/8 grounded, every number in the record it cited |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 4.8 s probe · 149 s for eight real cases | 8/8 grounded, every number in the record it cited |
| `z-ai/glm-5.3-flash` | 7.3 s probe · 65 s for eight real cases | 8/8 grounded, every number in the record it cited |
| `qwen/qwen4-35b-a3b` | 35 s probe · 175 s for eight real cases | 8/8 grounded, every number in the record it cited |

The check runs `scripts/verify-ask-prompt.mjs` — the endpoint's own prompt, parser, guard and 6000-token budget — against eight real cases (the six the quality gate rejected and the two you reported), and `Parallel/ws-11-nim-agent-layer/numbers-check.mjs` counts each answer's numbers against the records it was given.

**Decided order (a setting; nothing here asks you to rule):** `nemotron-3-ultra-550b-a55b` first, because you said Nemotron first and confirmed today — verbatim — *"Ultra 550 is temporary down as Outage on Nvidia side"* — so it is down, not retired; then `nemotron-3.5-super-vl-120b-a12b`, then `nemotron-3.5-lightning-30b-a3b`, then `z-ai/glm-5.3-flash`, then `qwen/qwen4-35b-a3b`. `400 DEGRADED`, `410`, `404` or a timeout moves to the next; the instance remembers the last one that answered and tries it first, so readers do not wait on a dead one for every question; the status gate calls each one weekly.

| Does not answer today | Why |
|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b` — the production model | `HTTP 400 DEGRADED` today on NVIDIA's side, per your note |
| `nemotron-3.5-bolt-e4b`, `stepfun-ai/step-5-preview`, `moonshotai/kimi-k3.1-pro`, `minimaxai/minimax-m3.1-flash`, `thinkingmachines/inkling-2-small` | no reply within 40 s |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`, `thinkingmachines/inkling-2-mini` | a reply, but not the requested JSON, or reasoning only |
| `google/gemma-3-12b-it`, `google/gemma-3-4b-it` | listed for the key, `404 Not found` when called |

Whether the two non-Nemotron models stay in the list after the Nemotron ones
is one line of configuration, and it is yours to set or to leave. Nothing in the prompt is
reworded.

**Tried on 2026-12-20, on your word — all three answer `404`:** the safety model
(`nvidia/llama-3.1-nemotron-safety-guard-8b-v3`), the control model
(`nvidia/llama-3.1-nemoguard-8b-topic-control`) and the classifier
(`nvidia/nemotron-3.5-decision-8b`) are listed for the key but not provisioned on it, like the
two Gemma models (`Parallel/ws-11-nim-agent-layer/guard-models-probe.mjs`). They would have been
the right shape for check C4 and for keeping an answer inside the collection. Until they are
made available, both stay with the mechanical checks.

Three facts stay true whatever the list is:
- **The catalogue cannot tell availability.** `/v1/models` lists 33 models for the key,
  including the degraded one and two that return 404. Availability is learned by trying.
- **NVIDIA publishes no allowance** — no credit amount, rate limit or status page could be
  found. NIM is the site's provider today, not a new service; the first month's usage is the
  measurement.
- **You are right that the store should carry most of the load** — see B7 and B8. Generation is
  needed only for a question the store has no answer for. Today the site reads no store, so
  every question is a live call; with your composed answers loaded, a question about a
  record is not.

A Nemotron model ran the ws-11 research as an agent in this harness; it worked once it was on a
healthy model.

### B7. What comes in from OPENCODE — each layer, decided by measurement (N5)

| Layer | Verdict | How it reaches a reader |
|---|---|---|
| Neighbour lists (Nomic; five neighbours for 11,262 records, median cosine 0.885, every key resolvable) | **in** | `record_neighbours`; boosts retrieval; "related records" without a vector call |
| Content-hash rule (re-embed only when text changes; reproduced 40 of 40) | **in** | the nightly job's rule |
| Embedding-text recipe (glosses, normalised terms and Sanskrit terms added to the record text) | **trial first** | same model, same 384 — but it is a re-embed, so your word: run it on the four flagged cases and the sibling pair locally; re-embed only if it fixes them |
| Pillar (evidence / explore / integration / innovation; conflict flag on 972) | **in, as a hint** | a column; not shown as a facet — 44.5% of top concepts have no support in the record's own text |
| Glossary structure (18 fields, query expansions on 359 of 359) | **in** | the `glossary` table's shape |
| Glossary content, 359 concepts | **partly** | the 157 glosses live today are the curator's own; in the 359-concept file a NIM model rewrote every one of them, and human notes cover only 50 concepts — so the 157 stay as they are, and the 202 new concepts come in only after a curator reads them |
| 18-12-26 glossary (259 concepts) | **hold** | its own sheet's option C until the client answers its four questions |
| The 11,709 prepared texts | **your final list is the store's first content, served as is** | the file in `OPENCODE\` now is the demonstration of the idea. You said, 2026-12-20, verbatim: *"I will give final list this one is for the idea -- structure will Change the ASK -AI (This will be served As is)"*. So the plan loads the final list you supply and serves it as it is — no transform from this plan. For the record only: a mechanical transform was measured on the idea file before your direction — 7,335 answers contain a passage copied verbatim from the record's abstract, median 72 words (`Parallel/ws-09-opencode-corpus/warm_transform.py`); it is not used |
| Nomic 768 vectors | **out of Neon by default** | a second width of vector on a system pinned at 384 — your rule, so the default is no. They stay in OPENCODE's files. If you want them in the database so the weekly local pass is incremental, that is an exception you grant (C-7), in a separate schema the site never reads |
| Param2 (2048) | **stays local** | better Sanskrit recall (0.50 vs 0.37 at top-5), 10.6× the CPU time, served only on `.22` |

The larger change: the local pipeline and the site finally share one database. The OPENCODE pass
writes its neighbours, pillars and glossary into Neon directly — no CSV hand-off, no file index
of 163 artefacts.

### B8. Warm answers

As `ask-ai-answers-build-plan.md` designs it — R1–R16, checks C1–C5, the admin tab — with three
changes: the table lives in Neon (no write cap); the public read is the R2 copy; and nothing is
generated in bulk (R9), so the 11,709 texts are not a shortcut. That plan's §4, the migration rows
in §5 and the D1 items in §6 are replaced by this section.

**You said, 2026-12-20, verbatim:** *"After warm answers are basically used in database, I don't
think so this will be a problem, because your warm answers are going to fill most of it, and AI
generation is only going to be required when there is a new query or something that never
generated before."* That is this design: the stored answer is the default (R1) and generation is
the exception. **The store does not start empty.** Its first content is your
final list of composed answers, loaded once and served as they are (B7). After that, a question the store has no answer for — one that
is not about a single record — is generated on its first ask and joins the store. What is true
today: the site reads no store at all, so every question is a live call. The plan loads the
store in Phase 5, after the move to Neon. It could be loaded first, on today's stack; that
order is yours to set.

### B9. Nightly jobs and publishing

One job, in the right order (today vector-sync runs at 03:00 and zotero-sync at 03:30 — inverted):
Zotero delta → `records` upsert → records whose content hash changed → embed (Workers AI) →
`record_vectors` → publish: search bundle to R2, site rebuild by deploy hook. About 20 minutes a
day; each run idempotent. `login_attempts` is swept here too (its migration says so; nothing does).

### B10. Deploy

`ci.yml`: typecheck, build. `deploy-test.yml`: on push to `test`, gated by the `test`
environment. `deploy-prod.yml`: on merge to `master`, gated by `production`. Each build reads
records, pins, post dates and promoted items **from Neon** — so the 0-of-42 failure at
`sync:zotero` disappears (no Zotero credentials in CI), and pins, dates and promoted records are
no longer stale in every CI build (they are today — measured, ws-08). No step writes a database.
Secrets: the Neon connection string, `NVIDIA_API_KEY`, `AUTH_SECRET` — in GitHub environments.

### B11. Migration order — each step proven before the next (S2, S3)

| Phase | What | Proof it is done |
|---|---|---|
| **0 — stop today's bleeding** (Cloudflare only; no Neon yet) | health endpoint stops counting the mirror per poll and reports a refusal instead of throwing · test deploy seeds only with `--reseed` · the model chain (B6) · `AUTH_SECRET` set on prod and test · `set-secrets.sh` removed from the public repo's tree and its key rotated · multipart key check | D1 reads under 100,000 the next day (GraphQL) · `/api/ask` returns `ok:true` while ultra is degraded · `/api/status` 200 with every check reported |
| **1 — Neon foundation** | project in `ap-southeast-1`; schema; import from the newest D1 backup; vectors exported from Zilliz or re-run with the same model (~6,400 of the day's free 10,000 neurons); driver measured; **a dump taken and restored from the file** | per-table counts and checksums equal production (records 11,551 · pins 14 · users · audit) · the file-restore into the test branch reproduces those counts · CPU per request under 10 ms on test · a first reading of real CU-hours |
| **2 — console on Neon** | one pull request per group: read; write; users and audit; status | on test: sign in, edit a pin, upload an image, apply, see it in the audit log |
| **3 — publishing** | search bundle, static images, build export, neighbours, pillar, glossary from Neon | a build on test contains the test pins and dates; home page images come from `/img/` |
| **4 — ASK AI** | glossary expansion wired; three outcomes; span grounding ported; NIM chain; retrieval from Neon; switch tested | the sibling pair (`Matanaga` / `Matangaliilaa`) ranks; `/api/ask` `ok:true`; switch to Zilliz and back |
| **5 — warm answers** | build plan phases 1–2 on Neon + R2 | second ask of a new question serves from store with no model call |
| **6 — switch-over** | test for 7 days → production by approved pull request → D1 read-only for 14 days → retire | production counts equal Phase 1; restore rehearsed on the test branch; the gate green |

Every phase: backup first; verified by effect; logged in `SESSIONS.md`.

### B12. Cost per month

**Neon compute.** Every branch's compute counts against the same 100 CU-hours (verified, ws-06).
The base load, before any question: console open 2 h a day (15) · nightly jobs (2.5) · builds
(1.3) · the test branch, about ten wakes a day (6) ≈ **25 CU-hours a month**. Each isolated
question a day adds 0.625. So the honest margin depends on traffic nobody has measured yet:

| Isolated questions a day | Neon compute a month | Share of the free 100 | On Launch, with storage |
|---|---|---|---|
| 25 | ≈ 41 CU-h | 41% | ≈ $4.4 |
| 50 | ≈ 56 CU-h | 56% | ≈ $6.0 |
| 100 | ≈ 87 CU-h | **87% — tight** | ≈ $9.3 |
| 120 | ≈ 100 CU-h | the limit | ≈ $11 |
| 160 | ≈ 125 CU-h | over — the lookup moves behind the switch | ≈ $13 |

At 100 a day the design fits the free allowance with little room; the alert at 70% sounds at
about 72 questions a day. During the credit, $9.3 a month at 100 a day is ≈ $112 of the $500.

| Service | Free allowance | This design uses | After the credit |
|---|---|---|---|
| Neon compute | 100 CU-h | see the table above | $0 up to about 120 isolated questions a day |
| Neon storage | 1 GB | ≈ 0.2 GB | $0 |
| Cloudflare — Pages, Functions, R2, Workers AI, Analytics Engine, cron | free | a few percent of each | $0 |
| NVIDIA NIM | unpublished | ≈ 100 questions a day; nightly only for changed records | unknown — the first month measures it |

One billing fact: paid Neon plans on an India billing address **cannot auto-pay**; invoices are
paid by hand (verified, ws-06).

### B13. Risks

| Risk | Answer in this plan |
|---|---|
| Neon suspends the compute if the month's CU-hours run out | the public path is published copies except the one lookup; alert at 70%; `VECTOR_PROVIDER` switch |
| Driver costs more than 10 ms CPU on Workers Free | measured in Phase 1 before anything depends on it; Hyperdrive is the fallback |
| First console click after idle waits 0.5–3 s | a visible loading state (your standing preference), nothing hidden |
| No India region; Singapore is fixed at creation | console and nightly only; latency measured in Phase 1 |
| Neon is a Databricks company | plain `pg_dump` restores anywhere — the least lock-in of any store here |
| NIM models degrade or retire without notice | the chain, the weekly gate call |
| The collection outgrows a store | Neon has no row or dimension ceiling at this scale |
| OPENCODE's classifications are noisier than they look | pillar imported as a hint, not a facet; glossary content kept human |
| A public repository one `git add` from a committed key | Phase 0 |

---

## Part C — Decisions that are yours

You asked for the cleanest solution, so each row carries the answer I would choose and the
evidence for it — that is a recommendation, not the only answer. What each "yes" costs you is
listed under the table. Your rule of 11 Dec applies here: an item you decline is declined, and
I will not bring it back in a new wording.

| # | Decision | Recommendation | Because |
|---|---|---|---|
| C-1 | Make Neon the one database (replacing the 11 Dec "Defer") | **yes** | the read cap is exhausted in production today; 23,000 of 23,491 D1 rows duplicate other stores; D1 meters every row scanned |
| C-2 | **Phase 0 today** — the five Cloudflare fixes, before any Neon work | **yes, first** | two faults are live now; none needs Neon; a few hours |
| C-3 | One vector index in Neon; Vectorize retired; Zilliz kept 90 days as the fallback behind the switch | **yes** | the free alternatives' ceilings (B1) |
| C-4 | Neon region | **Singapore** | nearest to India; cannot be changed later |
| C-5 | Static art back inside the deploy; R2 only for curator uploads | **yes** | stops an invocation per image view |
| C-6 | Search stays browser-side, one producer, with the shared normaliser | **yes** | instant, offline, no wake; server search serves the console |
| C-7 | OPENCODE: your final list of composed answers is the store's first content, served as is; neighbours, hash rule, pillar-as-hint and glossary shape in; Param2 local | **yes** | your direction of 2026-12-20; measured (B7) |
| C-8 | Glossary content | **keep the 157 glosses the curator wrote**; the 202 new concepts only after a curator reads them; the 18-12-26 set on hold | in the 359 file a NIM model rewrote all 157 of the curator's glosses; that sheet's own option C |
| C-9 | Re-embed once with the OPENCODE text recipe (same model, same 384) | **trial first**; re-embed only if the flagged cases are fixed | it is a re-index; "let the trial decide" is your ruling |
| C-10 | **Withdrawn as a decision** — which NVIDIA model answers is a setting, not a ruling (B6) | — | you said so, 2026-12-20 |
| C-11 | Rate limiting: in-memory on the AI routes; the zone-rule script deleted | **yes** | no domain exists for zone rules |
| C-12 | Retire D1 14 days after switch-over; backups never deleted | **yes** | rollback stays available |
| C-13 | An exception to the 384 rule: Nomic's 768-dim vectors into Neon, in a schema the site never reads, to speed the weekly local pass | **no, for now** | it is your rule; the gain is convenience for a weekly job, and the vectors stay available in OPENCODE's files |

**What each "yes" costs you**

- **C-1** — fourteen tables and about a dozen code paths move. D1's one real advantage, no cold
  start, is lost for the console: the first click after an idle period waits.
- **C-3** — one metered read stays on the public path. Above about 120 isolated questions a day it
  is no longer free, and the lookup goes back to Zilliz.
- **C-4** — no India region; latency to Singapore is unmeasured until Phase 1.
- **C-5** — image paths change in five source files, and R2 stops being the home of the static art.
- **C-7** — the store waits for your final list. The file in the repository is the idea, not
  the content.
- **C-10** — withdrawn; there is nothing to approve there.
- **C-12** — after 14 days, going back to D1 means restoring a backup, not flipping a switch.

---

## Part D — Not settled by this plan

- **After the credit.** At today's traffic the design stays inside Neon's Free plan; if questions
  grow past ~120 isolated a day, either the lookup moves behind the switch to Zilliz or Neon costs
  about $9 a month. That choice is better made with a month of real numbers than now.
- **NVIDIA's allowance** is unpublished; the first month's usage is the measurement.
- **The 15th table on the test database** and Zilliz's exact schema are not recorded anywhere.
- **`ask-ai-answers-build-plan.md` decisions 2 and 5** (the draft format; the two curator data
  calls) are untouched by this plan and still open.

## Evidence

All read-only, 2026-12-20, in `D:\Kimi\Zcode-SSG-library\Parallel\`:
`ws-06-neon-core/FINDINGS.md` · `ws-07-neon-data-features/FINDINGS.md` ·
`ws-08-store-inventory/FINDINGS.md` · `ws-09-opencode-corpus/FINDINGS.md` ·
`ws-10-cloudflare-platform/FINDINGS.md` · `ws-11-nim-agent-layer/FINDINGS.md` (written by a
Nemotron model as the agent). Live measurements by the coordinating session: Cloudflare GraphQL
and D1 API (read-only), NVIDIA chat endpoint (24-token probes), both Pages projects' domains.
