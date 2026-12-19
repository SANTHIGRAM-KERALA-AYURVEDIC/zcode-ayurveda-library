-- 012 — the record's type, stored rather than recomputed
--
--   node scripts/backfill-record-types.mjs
--
-- WHY THIS EXISTS
--
-- The four flagged cases are four shapes, and each shape wants a different
-- retrieval strategy. The classifier in scripts/generate-answers.mjs computes
-- that shape on every request and throws it away — so it is both wasted work and
-- unauditable: a curator who disagrees with a call cannot see it, let alone
-- change it.
--
-- Stored, the same column serves everything:
--
--   generation    filters by record_type and routes the strategy, no re-classifying
--   live ASK AI   a card's ASK AI read is one lookup on the record's type
--   the curator   a wrong type is a one-cell fix in the console, not a bug report
--
-- The backfill is free — classification is local computation over the corpus, no
-- vendor calls — so all 11,429 records are typed in seconds.
--
--   record_type     classical | evidence | thin | topic
--   type_confidence how sure the classifier was, 0..1
--   type_source     auto (script) | curator (edited by hand)
--
-- `topic` is for an archive or carousel facet rather than a record; wave 2 uses
-- it. Rows are NULL until backfilled, and a NULL reads as 'unclassified' rather
-- than defaulting to 'evidence' — a silent default would re-introduce the junk
-- this whole mechanism exists to avoid.

ALTER TABLE zotero_items ADD COLUMN record_type TEXT;
ALTER TABLE zotero_items ADD COLUMN type_confidence REAL;
ALTER TABLE zotero_items ADD COLUMN type_source TEXT DEFAULT 'auto';

CREATE INDEX IF NOT EXISTS zotero_items_type ON zotero_items(record_type);