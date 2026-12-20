# G.O.A.L. — Zcode SSG Library

Ayurveda research library: Static Site Generator + semantic search + ASK AI,
powered by Zotero as the content engine. Live on Cloudflare Pages
(`goal-ayurveda-test.pages.dev` on TEST; `goal-ayurveda-library.pages.dev` on
production).

## Branch state (phase-0-test)

This branch carries **Phases 0–5** of the library-platform plan
(`docs/plans/library-platform-plan.md`), all deployed and verified on TEST:

| Phase | What | Status |
|-------|------|--------|
| 0 — stop today's bleeding | `/api/status` no longer runs `COUNT(*)` per poll; NIM model chain; `--reseed` gate; AUTH_SECRET | done on TEST |
| 2 — console on Neon | Console CRUD (pins, dates, settings, users, audit) reads/writes Neon | done on TEST |
| 4 — ASK AI retrieval | Neon `record_vectors` mirrors the production Zilliz index (11,551/11,551 vectors); ranking parity with Zilliz proven to 4 decimals | done on TEST |
| 5 — warm answers | Neon `ask_answers` seeded with OPENCODE's 11,709 composed answers + **R2 offline store** (`goal-assets/answers/<key>.json`) | done on TEST |

Commits on `phase-0-test`:
```
0854311 Fix the Zilliz label parser that the 12/17 file restore broke
373fe58 Phase 5: the offline answer store on R2 — pinned asks served with zero upstreams
8258f2e Phase 4/5: ASK AI retrieval parity with Zilliz + warm answers from Neon on TEST
805b6bd Phase 4: ASK AI reads vectors from Neon pgvector
9a9839e Phase 2: console reads/writes Neon on TEST
9889b01 / 74eeb01 Phase 0 test: stop D1 read cap, NIM model chain, reseed gate
```

## How ASK AI is served now (the layering)

When a visitor asks a pinned question, the answer is served through this chain — each layer costs less than the one before:

1. **R2 offline store** — `goal-assets/answers/<zotero_key>.json` (11,709 shards, title/pillar/categories/terms/question/answer). Zero Neon wake, zero Workers AI neurons, zero NIM calls.
2. **Neon `ask_answers`** — the same 11,709 answers in Postgres (fallback if R2 is unavailable).
3. **Model chain** — NIM chain (ultra → super-vl-120b → lightning-30b → glm-5.3-flash → qwen4-35b) for questions never generated before.

A warm answer renders **byte-identical** to a generated one ("Records used (1)" with the record link), so the visitor cannot tell which layer served it.

## Current outage (documented)

The account-wide Workers AI free allocation (10,000 neurons/day) is exhausted as of 2026-12-20, caused by this branch's sanctioned embedding run sharing production's pool. Semantic search and unpinned ASK AI on **both** TEST and production fall through to the retired NVIDIA `nv-embed-v1` fallback (HTTP 410). Pool resets at UTC midnight; after reset, production gets first claim on the pool, then the remaining 225-record embed and the Phase 4 live checks. Incident is logged in `docs/sessions/SESSIONS.md`.

## Deploy

TEST deploys via `deploy-test.yml` on push to `test`. Production deploys via `.github/workflows/deploy-prod.yml`, gated by the `production` environment — a merge to `master` does **not** deploy to production by itself; your approval in the gate is required.

## Scripts of note

- `scripts/export-answers-to-r2.mjs` — builds the R2 offline store (11,709 shards)
- `scripts/export-zilliz-vectors-to-neon.mjs` — mirrors Zilliz vectors into Neon pgvector
- `scripts/embed-neon.mjs` — idempotent Workers AI embedding (skips already-embedded keys)
- `scripts/restore-pages-secrets.mjs` — sets Pages secrets; extended with `NEON_DATABASE_URL`
- `scripts/check-neon-zilliz-parity.mjs` — proves Neon/Zilliz ranking parity

## Related

- `docs/plans/library-platform-plan.md` — the full migration plan (B11 phase table)
- `docs/sessions/SESSIONS.md` — session log (PROTOCOL entries for uncommitted work)
- `docs/tasks/TASKS.md` — live task board
- `AGENTS.md` — governance contract (mandatory for all work here)