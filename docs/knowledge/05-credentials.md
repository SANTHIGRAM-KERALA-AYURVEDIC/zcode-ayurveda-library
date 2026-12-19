# Credential map

Where each credential lives. **No secret values appear in this file** — only the
variable names and the files that hold them, so a session knows where to look.

## Workspace root — `ENV/` subdirectory (MOVED 2026-12-10)

> **These files used to sit directly at the workspace root. They now live in a
> subdirectory named `ENV/`**, alongside the move to GitHub Actions repository secrets.
> Anything still reading `../../<file>` finds nothing and reports a credential as *missing*
> when it is only moved. `scripts/credentials.mjs` resolves this once (`ENV/<name>`
> first, root second) — use it rather than another readFileSync.

### The files themselves

| File | Holds | Used by |
|---|---|---|
| `Cloudflare.env` | `cfat_…` API token, R2 S3 Access Key ID + Secret, account id, S3 endpoint | `scripts/upload-index.mjs`, all wrangler calls |
| `Zlliz-Vector.env` | Zilliz `API/Token`, `Public Endpoint`, Cluster ID, Region | `scripts/zilliz-credentials.mjs` and everything that seeds or probes Zilliz |
| `Zotero.env` | Zotero API key, base URL, library/user id | `scripts/sync-zotero.js` |
| `Nvidia.env` | NVIDIA API key | LLM calls |
| `admin-login.env` | admin sign-in credentials | the /admin portal |
| `zilliz-cloud-Dedicated-01-username-password.env` | `User` / `Password` | **nothing** — a Zilliz console username/password, not the REST API key. See [04-traps](04-traps.md#4-credential-parsing-drifts-between-scripts) |

Note the spelling: the file is `Zlliz-Vector.env` (two L's, no I). A search for
`*illiz*` will not find it.

## This repo — `prototype/zcode-library/`

| File | Holds |
|---|---|
| `.env` | `ZOTERO_API_KEY`, `ZOTERO_BASE_URL`, `ZOTERO_LIBRARY_ID`, `ZOTERO_LIBRARY_TYPE`, `ZOTERO_USER_ID` |
| `.env.local` | `VERCEL_OIDC_TOKEN` |
| `.env.example` | the template to copy for a fresh clone |

## Live (Cloudflare Pages secrets)

Set with `npx wrangler pages secret put <NAME>`; **never** visible via a pull
(see [04-traps](04-traps.md#2-secret-type-env-vars-are-invisible-to-a-pull)).

| Secret | Consumed by |
|---|---|
| `ZILLIZ_API_KEY`, `ZILLIZ_HOST`, `ZILLIZ_COLLECTION` | `/api/semantic`, `/api/ask` |
| `NVIDIA_API_KEY` | `/api/ask` |

## Reading them without exposing them

```bash
# confirm a Zilliz credential file parses, without printing the key
node scripts/check-zilliz.mjs UU9LIXAL

# export the Cloudflare token for a wrangler call
export CLOUDFLARE_API_TOKEN="$(grep -o 'cfat_[A-Za-z0-9]*' ../../Cloudflare.env | head -1)"
```

The `grep -o 'cfat_…'` idiom is deliberate: it pulls the token out of a file whose
other contents are multi-line prose, so a naive `source` or `KEY=VALUE` parse does
not work.