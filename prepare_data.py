"""
prepare_data.py — Convert the CLAUDETTE corpus into a clean multi-label CSV
for training MindShield's in-browser Terms-of-Service clause classifier.

CLAUDETTE (Lippi et al., 2019) ships in a few forms depending on where you
download it. The two you're most likely to have are:

  1. The clause-level CSV/TSV (CLAUDETTE-ToS): one row per clause, with a
     label column. Some releases label only fair/unfair; the fuller release
     includes the 8 category tags.

  2. The original XML-tagged contracts: 50 .xml files where unfair clauses
     are wrapped in tags like <a>, <ltd>, <ch>, etc. (one tag per category),
     with a trailing digit 1/2/3 for fair / potentially-unfair / clearly-unfair.

This script handles BOTH. Point INPUT_PATH at either a CSV/TSV file or a
folder of XML files, and it produces `terms_clauses.csv` with columns:

    text, <one 0/1 column per category>

The 8 CLAUDETTE categories and their XML tags:

    a    -> arbitration
    ch   -> unilateral_change
    cr   -> content_removal
    ltd  -> limitation_of_liability
    ter  -> unilateral_termination
    use  -> contract_by_using
    pinc -> privacy_included (some releases)
    j    -> jurisdiction
    law  -> choice_of_law

We treat a clause as a positive example for a category if it is tagged
potentially-unfair (2) or clearly-unfair (3). Fair (1) instances are treated
as negatives for that category. A clause with no unfair tag is a fully-benign
row (all category columns 0), which is exactly what we want the model to
learn to leave alone.
"""

import csv
import os
import re
import sys
import glob
from xml.etree import ElementTree as ET

# ----------------------------------------------------------------------
# CONFIG — run this from the repo root (same place as train_model.py).
#
# INPUT_PATH: point at your CLAUDETTE data. Recommended layout:
#   dataset/claudette/        <- a folder of .xml contracts, OR
#   dataset/claudette.csv     <- the clause-level CSV/TSV (rename INPUT_PATH to match)
# OUTPUT_CSV lands in dataset/ next to dark-patterns-v2.csv.
# ----------------------------------------------------------------------
INPUT_PATH = os.path.join("dataset", "claudette.csv")            # file OR folder
OUTPUT_CSV = os.path.join("dataset", "terms_clauses.csv")
# ----------------------------------------------------------------------

# XML tag -> human-readable category name
TAG_TO_CATEGORY = {
    "a":    "arbitration",
    "ch":   "unilateral_change",
    "cr":   "content_removal",
    "ltd":  "limitation_of_liability",
    "ter":  "unilateral_termination",
    "use":  "contract_by_using",
    "j":    "jurisdiction",
    "law":  "choice_of_law",
    "pinc": "privacy_included",
}

CATEGORIES = [
    "arbitration",
    "unilateral_change",
    "content_removal",
    "limitation_of_liability",
    "unilateral_termination",
    "contract_by_using",
    "jurisdiction",
    "choice_of_law",
]

MIN_WORDS = 5   # CLAUDETTE convention: discard clauses shorter than 5 words


def clean_text(text):
    text = re.sub(r"\s+", " ", text).strip()
    return text


def unfairness_level(tag_text):
    """Trailing digit on a tag's content marks fairness: 1 fair, 2 potentially, 3 clearly."""
    m = re.search(r"([123])\s*$", tag_text.strip())
    return int(m.group(1)) if m else None


# ----------------------------------------------------------------------
# Path 1: parse XML contracts
# ----------------------------------------------------------------------
def parse_xml_folder(folder):
    rows = []
    files = glob.glob(os.path.join(folder, "*.xml"))
    if not files:
        print(f"No .xml files found in {folder}", file=sys.stderr)
    for path in files:
        try:
            raw = open(path, encoding="utf-8", errors="ignore").read()
        except Exception as e:
            print(f"Skipping {path}: {e}", file=sys.stderr)
            continue

        # Split into <s>...</s> sentence units if present, else fall back to
        # splitting on newlines. CLAUDETTE XML typically wraps sentences in <s>.
        sentences = re.findall(r"<s>(.*?)</s>", raw, flags=re.DOTALL)
        if not sentences:
            sentences = [ln for ln in raw.splitlines() if ln.strip()]

        for sent in sentences:
            labels = {c: 0 for c in CATEGORIES}
            # find each category tag inside this sentence
            for tag, category in TAG_TO_CATEGORY.items():
                if category not in CATEGORIES:
                    continue
                for m in re.finditer(rf"<{tag}[^>]*>(.*?)</{tag}>", sent, flags=re.DOTALL):
                    lvl = unfairness_level(m.group(1))
                    # positive only if potentially- or clearly-unfair
                    if lvl in (2, 3):
                        labels[category] = 1
            # strip all remaining tags to get plain clause text
            plain = clean_text(re.sub(r"<[^>]+>", " ", sent))
            if len(plain.split()) < MIN_WORDS:
                continue
            rows.append((plain, labels))
    return rows


# ----------------------------------------------------------------------
# Path 2: parse a flat CSV/TSV
# ----------------------------------------------------------------------
def parse_flat_table(path):
    """
    Handles a delimited file. Auto-detects delimiter. Expects a text column
    and either (a) one label column with category names / fair-unfair, or
    (b) already-split 0/1 category columns. We try to be forgiving.
    """
    rows = []
    delim = "\t" if path.endswith(".tsv") else ","
    with open(path, encoding="utf-8", errors="ignore") as f:
        # sniff header
        sample = f.readline()
        f.seek(0)
        reader = csv.reader(f, delimiter=delim)
        header = next(reader)
        header_lower = [h.strip().lower() for h in header]

        # locate the text column
        text_idx = None
        for cand in ("text", "clause", "sentence", "content"):
            if cand in header_lower:
                text_idx = header_lower.index(cand)
                break
        if text_idx is None:
            text_idx = 0  # assume first column is text

        # locate category columns if present
        cat_idx = {c: header_lower.index(c) for c in CATEGORIES if c in header_lower}

        # locate a single label column if per-category columns absent
        label_idx = None
        if not cat_idx:
            for cand in ("label", "category", "tag", "unfair"):
                if cand in header_lower:
                    label_idx = header_lower.index(cand)
                    break

        for row in reader:
            if not row or text_idx >= len(row):
                continue
            plain = clean_text(row[text_idx])
            if len(plain.split()) < MIN_WORDS:
                continue
            labels = {c: 0 for c in CATEGORIES}

            if cat_idx:
                for c, i in cat_idx.items():
                    if i < len(row):
                        val = row[i].strip().lower()
                        labels[c] = 1 if val in ("1", "true", "yes", "unfair") else 0
            elif label_idx is not None and label_idx < len(row):
                raw_label = row[label_idx].strip().lower()
                # map a category-name label to its column
                for c in CATEGORIES:
                    if c in raw_label:
                        labels[c] = 1
                # some releases only say "unfair" without a category; those
                # can't be assigned to one of the 8 heads, so we skip them for
                # multi-category training (they'd be noise). Comment reminds you.

            rows.append((plain, labels))
    return rows


# Abbreviated CLAUDETTE column names (as in the Ruggeri 2022 clause CSV) ->
# our category names. This is the format with columns:
#   A, CH, CR, J, LAW, LTD, PINC, TER, USE, document, label, text, ...
ABBREV_TO_CATEGORY = {
    "A":    "arbitration",
    "CH":   "unilateral_change",
    "CR":   "content_removal",
    "LTD":  "limitation_of_liability",
    "TER":  "unilateral_termination",
    "USE":  "contract_by_using",
    "J":    "jurisdiction",
    "LAW":  "choice_of_law",
    # PINC (privacy-included) is intentionally NOT in CATEGORIES; ignored.
}


def parse_claudette_csv(path):
    """
    Native reader for the CLAUDETTE clause-level CSV (Ruggeri 2022 / Lippi 2019
    HF export). Detects the abbreviated category columns (A, CH, CR, ...) and
    reads their 0/1 flags directly. Requires pandas.
    """
    import pandas as pd

    df = pd.read_csv(path)
    if "text" not in df.columns:
        return None  # not this format; let caller fall back

    present_abbrev = [c for c in ABBREV_TO_CATEGORY if c in df.columns]
    if not present_abbrev:
        return None  # no category columns -> not the CLAUDETTE clause CSV

    rows = []
    for _, r in df.iterrows():
        plain = clean_text(str(r["text"]))
        if len(plain.split()) < MIN_WORDS:
            continue
        labels = {c: 0 for c in CATEGORIES}
        for abbrev in present_abbrev:
            category = ABBREV_TO_CATEGORY[abbrev]
            if category in CATEGORIES:
                try:
                    labels[category] = 1 if int(r[abbrev]) != 0 else 0
                except (ValueError, TypeError):
                    labels[category] = 0
        rows.append((plain, labels))
    return rows


def main():
    rows = None
    if os.path.isdir(INPUT_PATH):
        rows = parse_xml_folder(INPUT_PATH)
    elif os.path.isfile(INPUT_PATH):
        # Try the native CLAUDETTE-CSV reader first (abbreviated A/CH/CR/... cols).
        # Falls back to the generic flat-table parser if the columns don't match.
        rows = parse_claudette_csv(INPUT_PATH)
        if rows is None:
            rows = parse_flat_table(INPUT_PATH)
    else:
        print(f"INPUT_PATH '{INPUT_PATH}' not found. Edit the CONFIG block "
              f"at the top of prepare_data.py to point at your CLAUDETTE data.",
              file=sys.stderr)
        sys.exit(1)

    if not rows:
        print("No usable rows produced. Check the input format.", file=sys.stderr)
        sys.exit(1)

    with open(OUTPUT_CSV, "w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["text"] + CATEGORIES)
        for text, labels in rows:
            writer.writerow([text] + [labels[c] for c in CATEGORIES])

    # summary stats so you can see the imbalance immediately
    total = len(rows)
    print(f"Wrote {total} clauses to {OUTPUT_CSV}\n")
    print(f"{'category':28} {'positives':>10} {'% of total':>12}")
    print("-" * 52)
    for c in CATEGORIES:
        pos = sum(1 for _, labels in rows if labels[c])
        print(f"{c:28} {pos:>10} {100*pos/total:>11.1f}%")
    benign = sum(1 for _, labels in rows if not any(labels.values()))
    print("-" * 52)
    print(f"{'fully benign (no tags)':28} {benign:>10} {100*benign/total:>11.1f}%")


if __name__ == "__main__":
    main()