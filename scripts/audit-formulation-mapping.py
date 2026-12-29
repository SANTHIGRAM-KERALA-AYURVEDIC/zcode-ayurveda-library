"""AS-IS audit: how well do formulation answers map the formula?

Read-only. Streams the distilled consolidated CSV, samples formulation-titled
records, measures ingredient/ratio/citation/gap signals against the glossary,
and writes a markdown scorecard plus a few full answers for qualitative review.
"""
import csv, json, re, sys
from collections import defaultdict

CSV_PATH = r"D:\Kimi\Zcode-SSG-library\OPENCODE\FULL-LIBRARY-ANSWERS-CONSOLIDATED-DISTILLED-2026-12-22.csv"
GLOSS = r"D:\Kimi\Zcode-SSG-library\prototype\zcode-library\functions\_shared\glossary.json"
OUT_MD = r"C:\Users\nikT2\AppData\Local\Temp\opencode\formulation-audit-table.md"
OUT_FULL = r"C:\Users\nikT2\AppData\Local\Temp\opencode\formulation-audit-samples.txt"

FORMULAS = ["Triphala", "Chyawanprash", "Trikatu", "Ashwagandhadi", "Nisha Amalaki",
            "Dashamula", "Sitopaladi", "Brahmi", "Ksharasutra", "Guggulu",
            "Churna", "Ghrita", "Taila", "Kashaya", "Avaleha", "Asava", "Arishta",
            "Vati", "Bhasma", "Rasayana"]

gloss = json.load(open(GLOSS, encoding="utf-8"))["entries"]
terms = set()
for g in gloss:
    for t in [g.get("term") or ""] + (g.get("aliases") or []) + (g.get("forms") or []):
        t = str(t).strip().lower()
        if len(t) >= 4:
            terms.add(t)
# Longest first so "ashwagandha" matches before "ashwa" style fragments.
TERM_LIST = sorted(terms, key=len, reverse=True)

INGREDIENT_WORDS = re.compile(r"\b(ingredient|ingredients|composition|contains|consists of|preparation)\b", re.I)
RATIO = re.compile(r"\b\d+\s*[:：]\s*\d+\b|\b\d+\s*parts?\b", re.I)
DOSE = re.compile(r"\b\d+(\.\d+)?\s*(mg|g|gm|gram|grams|ml|kg)\b", re.I)
CITE_ZOTERO = re.compile(r"zotero\.org", re.I)
CITE_DOI = re.compile(r"doi\.org|doi:", re.I)
CITE_BRACKET = re.compile(r"\[\d+\]")
GAP = re.compile(r"\b(not stated|not found|no record|no evidence|missing|does not|cannot find|not available|no data)\b", re.I)


def sample():
    by_topic = defaultdict(list)
    with open(CSV_PATH, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f):
            title = (row.get("Title") or "")
            ans = (row.get("Answer") or "").strip()
            if not ans:
                continue
            low = title.lower()
            for formula in FORMULAS:
                if formula.lower() in low:
                    by_topic[formula].append(row)
                    break
    picked, seen = [], set()
    for formula in FORMULAS:
        for row in by_topic[formula][:2]:
            if row["Zotero_Key"] in seen:
                continue
            seen.add(row["Zotero_Key"])
            row["_matched_formula"] = formula
            picked.append(row)
        if len(picked) >= 34:
            break
    return picked


def metrics(row):
    ans = row["Answer"]
    low = ans.lower()
    found = [t for t in TERM_LIST if t in low]
    return {
        "key": row["Zotero_Key"],
        "topic": row["_matched_formula"],
        "title": (row["Title"] or "")[:110],
        "words": len(ans.split()),
        "named": row["_matched_formula"].lower() in low,
        "ing_terms": len(found),
        "ing_sample": ", ".join(found[:6]),
        "ingredient_word": bool(INGREDIENT_WORDS.search(ans)),
        "ratio": bool(RATIO.search(ans)),
        "dose": bool(DOSE.search(ans)),
        "cite_zotero": len(CITE_ZOTERO.findall(ans)),
        "cite_doi": len(CITE_DOI.findall(ans)),
        "cite_bracket": len(CITE_BRACKET.findall(ans)),
        "gap": bool(GAP.search(ans)),
        "answer": ans,
    }


rows = [metrics(r) for r in sample()]

def level(m):
    if m["named"] and m["ing_terms"] >= 2 and (m["ratio"] or m["dose"] or m["ingredient_word"]):
        return "mapped"
    if m["ing_terms"] >= 1 or m["ingredient_word"]:
        return "partial"
    return "unmapped"

for r in rows:
    r["level"] = level(r)

tot = len(rows)
counts = defaultdict(int)
for r in rows:
    counts[r["level"]] += 1
with_ratio = sum(1 for r in rows if r["ratio"])
with_dose = sum(1 for r in rows if r["dose"])
with_cite = sum(1 for r in rows if r["cite_zotero"] or r["cite_doi"] or r["cite_bracket"])
with_gap = sum(1 for r in rows if r["gap"])
avg_terms = sum(r["ing_terms"] for r in rows) / tot if tot else 0

lines = []
lines.append(f"Sampled: {tot} formulation-titled records across {len(set(r['topic'] for r in rows))} formulations\n")
lines.append(f"- mapped: {counts['mapped']} ({100*counts['mapped']//tot}%)")
lines.append(f"- partial: {counts['partial']} ({100*counts['partial']//tot}%)")
lines.append(f"- unmapped: {counts['unmapped']} ({100*counts['unmapped']//tot}%)")
lines.append(f"- ingredient terms found (avg distinct): {avg_terms:.1f}")
lines.append(f"- ratio/parts present: {with_ratio} | dose units present: {with_dose}")
lines.append(f"- any citation anchor: {with_cite} | gap language: {with_gap}\n")
lines.append("| Key | Topic | Words | Named | Ing. terms | Ratio | Dose | Citations | Gap | Level |")
lines.append("|---|---|---|---|---|---|---|---|---|---|")
for r in rows:
    cites = r["cite_zotero"] + r["cite_doi"] + r["cite_bracket"]
    lines.append(f"| {r['key']} | {r['topic']} | {r['words']} | {'Y' if r['named'] else '-'} | {r['ing_terms']} | {'Y' if r['ratio'] else '-'} | {'Y' if r['dose'] else '-'} | {cites} | {'Y' if r['gap'] else '-'} | {r['level']} |")
open(OUT_MD, "w", encoding="utf-8").write("\n".join(lines))

with open(OUT_FULL, "w", encoding="utf-8") as f:
    for r in rows[:5]:
        f.write(f"=== {r['key']} | {r['topic']} | {r['title']}\n")
        f.write(r["answer"] + "\n\n")

print("\n".join(lines[:14]))
print("table ->", OUT_MD)
print("samples ->", OUT_FULL)
