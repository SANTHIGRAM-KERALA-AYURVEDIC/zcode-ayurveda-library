# Relevance, Neighbours and Semantic Search

A plain-language guide for the team, with the exact formulas used by the code at the end.
No maths is needed to read Part 1.

---

## Part 1 — What the search does, in plain words

### The library

Every record (a paper, a book, a video, a webpage) has words attached to it: a title,
authors, tags and an abstract. Search answers one question: *given what the visitor typed,
which records are relevant, and in what order?* The word "relevant" is measured two ways.

### Keyword relevance: counting matching words

The search box is split into words. Each word earns points where it appears:

| Where the word appears | Points |
|---|---|
| Title | 6 |
| Authors | 3 |
| Tags | 3 |
| Abstract | 1 |

The points are added up and the highest total comes first. This is fast, transparent and
exact, but it is blind to meaning: searching *"digestive fire"* will not find a paper titled
*"Agni in Ayurveda"* because the words are different.

### Semantic relevance: comparing meaning

To fix that, every text is turned into a list of **384 numbers** (a *vector*) by an
embedding model. Think of every record as a point on a huge map: texts that mean similar
things land near each other, even when they share no words. *"Agni"* and *"digestive fire"*
end up in the same neighbourhood.

How close two points are is measured with the **cosine** — how closely two arrows point in
the same direction:

- **1.0** = same direction (almost identical meaning)
- **~0.7** = clearly related, worded differently
- **0.0** = unrelated

### Neighbours

The records nearest to a given point are its **neighbours**.

- When answering a question, the 6 nearest records to the question are the ones handed to
  the AI model as evidence.
- When the corpus was built, each record's neighbours were computed twice with two
  different embedding models, and the two lists were merged.

### Merging two rankings

Two models rank the same records differently. Their scores cannot be averaged (they live on
different scales), but their *positions* can be merged: a record that is #2 on both lists
beats a record that is #1 on only one list. This is called Reciprocal Rank Fusion (formula
in Part 2).

### Ask AI: four doors

1. **You clicked a specific record** → return that record's saved answer.
2. **Your question is very close to an already-answered one** (similarity ≥ 0.72) → return
   that saved answer.
3. **Otherwise** → take the 6 nearest records, let the AI model write an answer that cites
   them, and check every cited span against the record it points at.
4. The answer is saved once, so next time it opens door 2.

### Media and collections

- Every record can carry a **media label** (video, audio, image, slides). Media results are
  optional in search (off by default) and are listed after text records in Ask AI. A media
  item with no transcript or abstract is never used as evidence.
- Every record can belong to Zotero **collections** (Turmeric, Ashwagandha, Yoga, Books, …).
  A question naming one of those topics gives records in that collection a small bonus in
  ranking. It is a bonus, not a filter: if the collection has nothing to say, the rest of the
  library still answers.

### What the numbers mean

| Number | Meaning |
|---|---|
| **0.72** | "Close enough to reuse an existing answer." Deliberately conservative: a wrong saved answer is worse than a fresh one. |
| **6** | How many records are handed to the model as evidence. |
| **60** | How many results the *instant* search shows. A display cap, not the library size. "Search all" shows every match, paged. |

### Reading the score next to a result

- A semantic result showing `score 5.6` means **0.56 similarity** for *that record* — the UI
  multiplies the cosine by 10 for display. It is **not** a match count out of 10 and **not** a
  share of the corpus: `10` would mean identical meaning, `0` unrelated.
- Semantic mode compares the query against **every indexed record**; the list is only the top
  matches. The count line (`edge · N of M items`) is coverage, not the score.
- Keyword scores use a different scale (weighted word hits: title 6, authors 3, tags 3,
  abstract 1 per term), so a keyword `5.6` and a semantic `5.6` mean different things and must
  not be compared.

### Glossary

| Term | Meaning |
|---|---|
| Vector / embedding | A list of numbers representing meaning |
| Cosine | Angle-based similarity between two vectors |
| Neighbour | A record nearest to a given point on the meaning map |
| Facet | A filter: pillar, collection, year, tag, media |
| Warm answer | A saved answer served without generating a new one |
| RRF | Reciprocal Rank Fusion — merging two ranked lists |

---

## Part 2 — The formulas, as implemented

Verified against the code on 2026-12-23 (`SearchComponent.astro`,
`functions/api/ask.ts`, `scripts/build-search-index.js`).

### Keyword scoring

For query terms `t` and a document `d`:

```
score(d) = Σ_t [ 6·1(t ∈ title) + 3·1(t ∈ authors) + 3·1(t ∈ tags) + 1·1(t ∈ abstract) ]
```

Then facet filters (pillar, collection, year, tag, media), sort descending, cap at 60 for
instant results.

### Semantic search (search page)

```
sim(q, d) = cos(embed(q), embed(d)) = (e_q · e_d) / (‖e_q‖·‖e_d‖)
```

`embed` = BGE-small, 384 dimensions. The UI multiplies the cosine by 10 for display only
(a displayed "5.6" is a cosine of 0.56), so semantic and keyword numbers are **not**
comparable to each other.

### Ask AI

```
sim = 1 − cosine_distance          (pgvector: distance = 1 − cos)
```

- Warm rung: serve a stored answer only if `sim ≥ 0.72` **and** the record is not media.
- Otherwise retrieve the top 6, generate, and gate each claim: a cited span counts as
  supported only if it is a verbatim substring of the record it cites.

### Collection boost

```
boost(id)      = min(0.08 · m, 0.16)     m = matched collections containing id
warm_boost(id) = min(0.05 · m, 0.10)
rank           = score + boost           (before the top-6 cut)
warm_rank      = sim + warm_boost        (ordering only; the 0.72 gate uses raw sim)
```

Trigger terms per collection come from `functions/_shared/collection-boost.json`.

### Reciprocal Rank Fusion (corpus building, offline)

```
RRF(d) = Σ_lists 1 / (k + rank_list(d))
```

`k` is a damping constant that stops the very top of one list from dominating; the standard
formulation uses `k = 60`. The exact constant of the offline fusion script is not recorded
in this repository, so only the formula shape is asserted here.

### Media

```
media_class(itemType) = video | audio | image | slides | (none = text)
```

Media is excluded from warm answers, sorted after text in Ask AI grounding, and optional in
search.
