# Formulation Mapping Audit — AS IS

Date: 2026-12-23 · Issue: #23 · Read-only audit, no prompt or model change.

## Method

- Source: `FULL-LIBRARY-ANSWERS-CONSOLIDATED-DISTILLED-2026-12-22.csv` (the serving answer text).
- Sample: 34 records whose titles name a formulation (18 formulations: Triphala, Chyawanprash,
  Trikatu, Ashwagandhadi, Dashamula, Sitopaladi, Brahmi, Ksharasutra, Guggulu, Churna, Ghrita,
  Taila, Kashaya, Avaleha, Asava, Arishta, Vati, Bhasma), up to 2 per formulation.
- Signals per answer: formulation named, distinct glossary ingredient terms, ratio/parts
  pattern, dose units, citation anchors (Zotero/DOI/[n]), explicit gap language.
- Heuristic level (not a strict rubric): `mapped` = named + ≥2 ingredient terms + a
  ratio/dose/ingredient word; `partial` = at least one ingredient signal; `unmapped` = none.
- Reproduce: `python formulation_audit.py` (script kept with the working files; inputs are the
  CSV above and `functions/_shared/glossary.json`).

## Aggregate

| Signal | Result |
|---|---|
| Mapped / partial / unmapped | 15 (44%) / 19 (55%) / 0 (0%) |
| Average distinct ingredient terms | 6.9 |
| Ratio or parts stated | 2 / 34 |
| Dose units stated | 4 / 34 |
| Any citation anchor | 34 / 34 |
| Explicit gap language ("not stated", "no record", …) | 6 / 34 |

## Scorecard

| Key | Topic | Words | Named | Ing. terms | Ratio | Dose | Citations | Gap | Level |
|---|---|---|---|---|---|---|---|---|---|
| GIKJCV93 | Triphala | 471 | Y | 3 | - | - | 31 | - | mapped |
| IA7UFKGF | Triphala | 537 | Y | 3 | - | - | 26 | - | partial |
| K9I8EIVE | Chyawanprash | 626 | Y | 7 | - | - | 31 | - | mapped |
| IZGF3UFK | Chyawanprash | 417 | Y | 6 | - | - | 28 | - | mapped |
| 27IFAFX8 | Trikatu | 571 | Y | 5 | - | Y | 30 | Y | mapped |
| 5MY6J66J | Trikatu | 572 | Y | 10 | - | - | 27 | - | partial |
| F6P63KIQ | Ashwagandhadi | 588 | Y | 8 | - | - | 28 | - | partial |
| LJKAZR3W | Ashwagandhadi | 560 | Y | 12 | - | - | 27 | - | partial |
| 8ST3XWUQ | Dashamula | 439 | Y | 7 | - | - | 31 | Y | partial |
| I89LRL8K | Sitopaladi | 579 | Y | 4 | - | - | 31 | - | mapped |
| 9KMRM25A | Brahmi | 476 | Y | 7 | - | Y | 32 | Y | mapped |
| 8Q9VKWYT | Brahmi | 667 | Y | 10 | - | - | 33 | - | partial |
| 2KIRYXBD | Ksharasutra | 482 | Y | 9 | - | - | 30 | - | partial |
| QJGE7KW3 | Ksharasutra | 580 | Y | 9 | - | - | 30 | - | partial |
| Z3GM7J9Z | Guggulu | 385 | Y | 8 | - | - | 29 | - | partial |
| TGRPTVA4 | Guggulu | 607 | Y | 12 | - | - | 31 | - | mapped |
| XB4UHRX2 | Churna | 343 | Y | 2 | - | - | 26 | - | mapped |
| P4G4CCEH | Churna | 357 | Y | 5 | - | - | 26 | - | partial |
| UXVM954E | Ghrita | 454 | Y | 15 | - | - | 30 | - | partial |
| X63GAJQ3 | Ghrita | 575 | Y | 3 | - | - | 31 | Y | mapped |
| CI2967HQ | Taila | 436 | Y | 3 | - | - | 26 | - | partial |
| GINDKEDC | Taila | 368 | Y | 3 | - | - | 26 | - | partial |
| WTULUS92 | Kashaya | 375 | Y | 10 | - | - | 26 | - | partial |
| UQ9QSPAU | Kashaya | 621 | Y | 12 | - | Y | 31 | - | mapped |
| QQDE9KYP | Avaleha | 403 | Y | 10 | - | - | 27 | Y | mapped |
| FYJ2YY3Q | Avaleha | 762 | Y | 13 | - | - | 30 | - | partial |
| J3GNCU6M | Asava | 262 | Y | 2 | - | - | 26 | - | partial |
| 6M67KI2L | Asava | 540 | Y | 9 | - | - | 27 | - | mapped |
| NIUNQ7PK | Arishta | 454 | Y | 11 | Y | - | 26 | - | mapped |
| D48GWWTJ | Arishta | 428 | Y | 6 | - | - | 33 | Y | partial |
| F3DQWFS9 | Vati | 396 | Y | 1 | - | - | 28 | - | partial |
| 7U93G9B9 | Vati | 373 | Y | 1 | - | - | 25 | - | partial |
| G729X3ZE | Bhasma | 470 | Y | 2 | Y | - | 32 | - | mapped |
| 54GGK9S6 | Bhasma | 660 | Y | 7 | - | Y | 31 | - | mapped |

## Findings

**F1 — Composition is mentioned, rarely enumerated.**
The formulation is always named, and ingredient terms appear in every sample, but the actual
ingredients are usually not listed as a set. Example: GIKJCV93 explains *tri* = three,
*phala* = fruits, but never names the three fruits. The strongest composition coverage comes
from review papers (K9I8EIVE: ~50 herbs, Amla as prime ingredient, decoction → honey →
aromatic powders).

**F2 — Ratios and doses are almost absent, and their absence is usually silent.**
Only 2/34 answers state a ratio and 4/34 a dose; only 6/34 use gap language. When the records
do not carry a number, the answer normally omits the topic instead of saying "the records do
not give the ratio". The good cases show what is possible: 27IFAFX8 gives "Trikatu Cūrṇa 3 g
twice daily … Brahmi Ghṛta 5 mL twice daily" because the source states it.

**F3 — Citation coverage is strong.**
34/34 carry citation anchors (avg ~29 per answer). Whatever an answer does assert about a
formula is traceable to a record. This is the healthiest signal.

**F4 — Structural and metadata noise around the mapping.**
- IA7UFKGF: the heading "What the Records Do Not Provide" is followed by nothing.
- IA7UFKGF: `Unknown ()` authors and `nan` DOI fields rendered as text.
- K9I8EIVE: a Chyawanprash review is labelled *Elife* 2026 with an Elife DOI and an unrelated
  plant-genetics author list, while the source URL is MDPI Biomolecules. That is a record
  metadata defect, not an answer defect.

**F5 — The cause is split between source data and prompting.**
- Source side: the retrieved records are often *papers about* a formulation (reviews,
  clinical trials) rather than the classical formula text; composition and ratios live in
  classical texts that the top-6 retrieval does not always reach.
- Prompt side: the system prompt says nothing about formulations, so the model has no
  instruction to enumerate ingredients or to name missing ratios. It answers like any other
  question.

## Recommendations (proposed, for separate approval)

1. **Prompt line (smallest change, largest effect):** when the question is about a
   formulation, name it, list the ingredients the records support with one citation each,
   give ratios/doses only where a record states them, and end with what the records do not
   provide. This directly targets F1, F2, F5-prompt.
2. **Metadata cleanup:** `nan` DOI, `Unknown` authors, and mismatched journal/DOI/authors on
   records such as K9I8EIVE (F4).
3. **Retrieval:** formulation questions could boost classical-text records (e.g. the
   Sahasrayogam / Bhaishajya Ratnavali collection members) through the new collection boost
   terms (F5-source).
4. **Re-run this audit after 1–3** with the same script; the target is gap line in 34/34 and
   "ratio: stated or explicitly absent" in every formulation answer.

## Limits

The heuristic levels measure *signals*, not correctness: a high ingredient count can come
from neighbouring records rather than the formulation itself. The qualitative findings above
come from reading the first five sampled answers in full.
