-- G.O.A.L. library — Neon schema (Phase 1, TEST only)
-- Compatible with pgvector 0.8.7 (Neon Free tier)
-- Columns match the D1 backup tables exactly.
-- Run locally against PostgreSQL, then pg_dump / pg_restore to Neon via NEON.env.
--
-- Production is not touched. All of this runs against TEST.

\set ON_ERROR_STOP on

-- The main record store, imported from the D1 mirror (zotero_items)
CREATE TABLE IF NOT EXISTS records (
  zotero_key    TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  year          INTEGER,
  journal       TEXT,
  pillar        TEXT,
  pillar_all    TEXT,
  pillar_conflict TEXT,
  abstract      TEXT,
  abstract_kind TEXT DEFAULT 'full' CHECK (abstract_kind IN ('full', 'fragment')),
  abstract_words INTEGER,
  authors       TEXT,
  first_author  TEXT,
  doi           TEXT,
  url           TEXT,
  tags          TEXT,
  collections   TEXT,
  related_items TEXT,
  item_type     TEXT,
  language      TEXT,
  publication_title TEXT,
  date_field    TEXT,
  issn_isbn     TEXT,
  extracted_non_english_terms TEXT,
  extracted_terms_sources TEXT,
  normalized_terms TEXT,
  goal_ids_suggested TEXT,
  primary_terms_suggested TEXT,
  categories_suggested TEXT,
  mapping_notes TEXT,
  curator_status TEXT,
  semantic_goal_ids_top5 TEXT,
  semantic_goal_terms_top5 TEXT,
  semantic_scores_top5 TEXT,
  semantic_top1_gloss TEXT,
  semantic_match_source TEXT,
  semantic_embedding_text_chars INTEGER,
  ask_ai_answer TEXT,
  drift_evaluation_expert TEXT,
  summary_fit_expert TEXT,
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

-- 384-dim vectors for semantic search (@cf/baai/bge-small-en-v1.5 via Workers AI)
-- EMBED_DIMENSION = 384 is pinned; no other width is stored here.
-- Created on Neon where pgvector 0.8.7 is available. Skipped locally.
-- CREATE TABLE IF NOT EXISTS record_vectors (
--   zotero_key  TEXT PRIMARY KEY REFERENCES records(zotero_key) ON DELETE CASCADE,
--   embedding   vector(384) NOT NULL,
--   model       TEXT DEFAULT '@cf/baai/bge-small-en-v1.5',
--   updated_at  TIMESTAMPTZ DEFAULT NOW()
-- );

-- Neighbours from OpenCode semantic layer (top-5 per record)
-- neighbour_key uses OpenCode's GOAL-XXX ID space, not Zotero keys — no FK.
-- zotero_key may reference keys not in the D1 mirror — no FK.
CREATE TABLE IF NOT EXISTS record_neighbours (
  zotero_key    TEXT NOT NULL,
  neighbour_key TEXT NOT NULL,
  score         DOUBLE PRECISION NOT NULL,
  rank          INTEGER NOT NULL CHECK (rank BETWEEN 1 AND 5),
  PRIMARY KEY (zotero_key, rank)
);

-- Glossary from OpenCode semantic layer (Sanskrit/Hindi/English equivalents)
CREATE TABLE IF NOT EXISTS glossary (
  id               SERIAL PRIMARY KEY,
  concept          TEXT NOT NULL,
  english          TEXT,
  source           TEXT DEFAULT 'opencode',
  created_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_glossary_concept ON glossary(concept);

-- Pins from D1 mirror
CREATE TABLE IF NOT EXISTS pins (
  zotero_key      TEXT PRIMARY KEY REFERENCES records(zotero_key) ON DELETE CASCADE,
  headline        TEXT,
  impact          TEXT,
  pillar          TEXT,
  note            TEXT,
  source_category TEXT,
  added_by        TEXT,
  added_at        TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ,
  findings        TEXT,
  reviewed        INTEGER DEFAULT 0,
  reviewed_by     TEXT,
  reviewed_at     TIMESTAMPTZ,
  slot            TEXT
);

-- Post dates from D1 mirror
CREATE TABLE IF NOT EXISTS post_dates (
  zotero_key TEXT PRIMARY KEY REFERENCES records(zotero_key) ON DELETE CASCADE,
  year       INTEGER,
  updated_at TIMESTAMPTZ
);

-- Users from D1 mirror
CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  display_name  TEXT,
  role          TEXT DEFAULT 'reader',
  active        BOOLEAN DEFAULT TRUE,
  created_at    TIMESTAMPTZ,
  created_by    TEXT,
  password_hash TEXT,
  password_salt TEXT,
  last_login_at TIMESTAMPTZ
);

-- Login attempts from D1 mirror
CREATE TABLE IF NOT EXISTS login_attempts (
  email         TEXT NOT NULL,
  failed_at     TIMESTAMPTZ,
  locked_until  TIMESTAMPTZ
);

-- Status checks from D1 mirror
CREATE TABLE IF NOT EXISTS status_checks (
  id            SERIAL PRIMARY KEY,
  run_at        TIMESTAMPTZ,
  results       JSONB DEFAULT '{}',
  ok_count      INTEGER DEFAULT 0,
  fail_count    INTEGER DEFAULT 0,
  duration_ms   INTEGER DEFAULT 0
);

-- Sync cursor from D1 mirror
CREATE TABLE IF NOT EXISTS sync_cursor (
  id                INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_library_version TEXT,
  last_run_at       TIMESTAMPTZ,
  last_status       TEXT
);

-- Carousel settings from D1 mirror
CREATE TABLE IF NOT EXISTS carousel_settings (
  slot        TEXT PRIMARY KEY,
  per_year    INTEGER,
  updated_at  TIMESTAMPTZ
);

-- Audit log from D1 mirror
CREATE TABLE IF NOT EXISTS audit_log (
  id        BIGSERIAL PRIMARY KEY,
  actor     TEXT,
  action    TEXT NOT NULL,
  target    TEXT,
  detail    JSONB DEFAULT '{}',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Rate limits from D1 mirror
CREATE TABLE IF NOT EXISTS rate_limits (
  id         SERIAL PRIMARY KEY,
  route      TEXT NOT NULL,
  identity   TEXT NOT NULL,
  created_at TIMESTAMPTZ
);

-- Vector items from D1 mirror (legacy Zilliz reference table)
CREATE TABLE IF NOT EXISTS vector_items (
  zotero_key   TEXT REFERENCES records(zotero_key) ON DELETE CASCADE,
  indexed_at   TIMESTAMPTZ,
  index_name   TEXT,
  model        TEXT
);

-- Editorial collections (empty in D1 backup — created for completeness)
CREATE TABLE IF NOT EXISTS collections (
  id   SERIAL PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collection_items (
  id          SERIAL PRIMARY KEY,
  collection  INTEGER REFERENCES collections(id) ON DELETE CASCADE,
  zotero_key  TEXT REFERENCES records(zotero_key) ON DELETE CASCADE
);

-- Record terms (empty in D1 backup)
CREATE TABLE IF NOT EXISTS record_terms (
  id          SERIAL PRIMARY KEY,
  zotero_key  TEXT REFERENCES records(zotero_key) ON DELETE CASCADE,
  term        TEXT NOT NULL
);

COMMENT ON TABLE records IS 'Imported from D1 mirror (zotero_items) — 11,551 records, includes OpenCode ASK_AI_Answer served as-is';
COMMENT ON TABLE glossary IS 'OpenCode semantic layer — Sanskrit/Hindi/English glossary';

-- 384-dim embeddings for semantic search (@cf/baai/bge-small-en-v1.5 via Workers AI)
-- EMBED_DIMENSION = 384 is pinned; no other width is stored here.
CREATE TABLE IF NOT EXISTS record_vectors (
  zotero_key  TEXT PRIMARY KEY REFERENCES records(zotero_key) ON DELETE CASCADE,
  embedding   vector(384) NOT NULL,
  model       TEXT DEFAULT 'bge-small-en-v1.5',
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);
