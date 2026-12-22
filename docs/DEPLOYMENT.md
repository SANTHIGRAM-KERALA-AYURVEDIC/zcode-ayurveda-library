# Deployment

Verified against `.github/workflows/deploy-test.yml`, `.github/workflows/deploy-prod.yml`
and `package.json` on 2026-12-23.

## What triggers a deploy

| Branch pushed | Site | Workflow | Gate |
|---|---|---|---|
| `test` | goal-ayurveda-test.pages.dev | `deploy-test.yml` | `environment: test` → a reviewer must approve |
| `master` | goal-ayurveda-library.pages.dev (production) | `deploy-prod.yml` | `environment: production` → a reviewer must approve |

Nothing deploys from other branches (e.g. `phase-0-test`): the push alone is not
permission to publish, and the workflow only watches the two branches above.

## What the workflow does

For both environments, in order:

1. `npm ci`
2. `npm run sync:zotero` (with the Zotero secrets)
3. `npm run build:search` (regenerates `public/data/search-meta.json` and
   `search-docs.json` from the current library)
4. `npm run build` (Astro)
5. Page-count check: refuses to deploy if fewer than 1,500 HTML pages were built
6. `npx wrangler pages deploy dist --project-name <explicit project>`
7. A live check (`scripts/check-live-ask.mjs`) that asks the deployed site a real
   question and fails the job if it gets HTML back instead of JSON

## What is NOT automated

- **The search index in R2.** The workflows do not run `upload:index`. The
  `/api/search-index` endpoint serves `search/docs.json` from R2, so after the
  index changes it must be uploaded deliberately:
  `npm run upload:index` (needs R2 credentials).
- **Database seeding.** The test workflow is code-only by design: re-seeding D1
  writes ~23,500 rows per run and would exhaust the free-tier daily row cap
  after a few merges. Seeding stays a manual step.
- **`search-meta.json`.** It is a generated file, regenerated in step 3 on every
  deploy, so it does not need to be committed.

## Manual deploy

`package.json` also keeps the local path:

```
npm run deploy        # build:all + wrangler pages deploy dist (test project)
npm run deploy:test   # node scripts/deploy-test.mjs
```

`build:all` is the full local pipeline: `sync:zotero → pull:promoted →
check:index → sync:curation → build:search → upload:index → copy:pins → build →
check:panels → security:audit → check:index`.
