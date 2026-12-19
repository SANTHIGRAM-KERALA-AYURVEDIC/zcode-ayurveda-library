-- 011 — warm ASK AI answers
--
-- Generated answers, stored and served instead of calling the model. A hit is
-- ~50 ms and zero vendor calls; only a genuinely new question goes live.
--
-- SCOPE NOTE: this table is deliberately NOT filled for all 11,429 records.
-- Coverage grows in waves — curated + pinned first, then whatever hit counts
-- show is actually being asked. Generating everything is ~11,429 vendor calls
-- on a free tier and does not match how queries actually distribute.
--
-- There is no `draft` status. The owner ruled that the curator does not approve
-- every generated answer, so a draft state would either block the cache or never
-- be cleared. Quality is owned by the eval suite and by sampling, and an admin
-- can disable any row.

CREATE TABLE IF NOT EXISTS ask_answers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  zotero_key  TEXT,                          -- the record, when the question is about one
  question    TEXT NOT NULL,                 -- canonical question, normalised for lookup
  answer      TEXT NOT NULL,                 -- the generated answer, with [n] citations
  sources     TEXT NOT NULL,                 -- JSON: [{id,title,year,href}]
  kind        TEXT NOT NULL DEFAULT 'record',    -- record | topic
  strategy    TEXT NOT NULL DEFAULT 'evidence',  -- which retrieval path produced it
  origin      TEXT NOT NULL DEFAULT 'generated',  -- generated | curator-edited
  status      TEXT NOT NULL DEFAULT 'serving',   -- serving | disabled
  hits        INTEGER NOT NULL DEFAULT 0,        -- how often served — drives what gets generated next
  withheld    INTEGER NOT NULL DEFAULT 0,        -- records screened out of this answer
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ask_answers_question ON ask_answers(question);
CREATE INDEX IF NOT EXISTS ask_answers_key ON ask_answers(zotero_key);
CREATE INDEX IF NOT EXISTS ask_answers_status ON ask_answers(status);