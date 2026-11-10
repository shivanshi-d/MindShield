"""
train_terms_model.py — Train MindShield's in-browser Terms-of-Service clause
classifier and export it to terms_model_data.json.

IMPORTANT: this mirrors train_model.py exactly in structure and export format,
so terms_classifier.js can reuse the SAME tfidfVectorize / linearScores /
softmax functions from classifier.js. The exported JSON has identical keys:

    { "vocab": {token: idx}, "idf": [...], "coef": [[...], ...],
      "intercept": [...], "classes": [...] }

This is a MULTICLASS softmax model (one head, mutually exclusive classes),
NOT one-vs-rest — matching your dark-pattern model. The classes are the
CLAUDETTE unfair-clause categories plus a "Fair" class for benign clauses.

Input: a CSV produced by prepare_data.py with columns:
    text, arbitration, unilateral_change, content_removal,
    limitation_of_liability, unilateral_termination, contract_by_using,
    jurisdiction, choice_of_law   (each 0/1)

Because softmax needs ONE label per row, we collapse the multi-label CInput
to a single label: if a clause has any unfair tag, we assign it the category
of its strongest/first tag; if it has none, it's "Fair". Clauses that
genuinely carry two categories are rare; picking the primary one keeps the
model consistent with the single-label softmax design you already ship.

Run:  python train_terms_model.py
Needs: pip install scikit-learn pandas numpy
"""

import os
import json
import numpy as np
import pandas as pd
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import train_test_split
from sklearn.metrics import classification_report

INPUT_CSV = os.path.join("dataset", "terms_clauses.csv")
OUTPUT_JSON = os.path.join("extension", "terms_model_data.json")

# Set True to merge the three data-starved, closely-related categories
# (arbitration, jurisdiction, choice of law) into one "Dispute Resolution"
# class. Pooling ~390 examples trains a far stronger head than three thin ones,
# fixing the very low arbitration precision. Set False to keep all 8 separate.
MERGE_DISPUTE = True

DISPUTE_COLUMNS = {"arbitration", "jurisdiction", "choice_of_law"}
DISPUTE_LABEL = "Dispute Resolution"

# CSV column -> display class label used in the extension
COLUMN_TO_LABEL = {
    "arbitration": "Arbitration",
    "unilateral_change": "Unilateral Change",
    "content_removal": "Content Removal",
    "limitation_of_liability": "Limitation of Liability",
    "unilateral_termination": "Unilateral Termination",
    "contract_by_using": "Contract by Using",
    "jurisdiction": "Jurisdiction",
    "choice_of_law": "Choice of Law",
}
if MERGE_DISPUTE:
    for col in DISPUTE_COLUMNS:
        COLUMN_TO_LABEL[col] = DISPUTE_LABEL

CATEGORY_COLUMNS = list(COLUMN_TO_LABEL.keys())
FAIR_LABEL = "Fair"

MIN_CLASS_SIZE = 10   # same rare-class handling philosophy as train_model.py


def collapse_to_single_label(row):
    """Pick the primary category for a clause, or Fair if untagged."""
    for col in CATEGORY_COLUMNS:      # priority = column order
        if int(row.get(col, 0)) == 1:
            return COLUMN_TO_LABEL[col]
    return FAIR_LABEL


def main():
    if not os.path.exists(INPUT_CSV):
        raise SystemExit(f"[-] {INPUT_CSV} not found. Run prepare_data.py first.")

    df = pd.read_csv(INPUT_CSV)
    df["text"] = df["text"].fillna("").astype(str)
    df = df[df["text"].str.strip() != ""]

    df["label"] = df.apply(collapse_to_single_label, axis=1)

    # Merge rare unfair classes into "Other Unfair" rather than shipping a head
    # with near-zero support (same logic as train_model.py, never merges Fair).
    counts = df["label"].value_counts()
    tiny = [c for c in counts[counts < MIN_CLASS_SIZE].index if c != FAIR_LABEL]
    if tiny:
        print(f"[*] Merging rare classes (< {MIN_CLASS_SIZE}): {tiny}")
        df.loc[df["label"].isin(tiny), "label"] = "Other Unfair"
        if df["label"].value_counts().get("Other Unfair", 0) < MIN_CLASS_SIZE:
            df = df[df["label"] != "Other Unfair"]

    print(f"[*] Total training clauses: {len(df)}")
    print(df["label"].value_counts())

    X = df["text"]
    y = df["label"]

    # Same vectorizer knobs as train_model.py
    vectorizer = TfidfVectorizer(
        max_features=10000,
        ngram_range=(1, 2),
        stop_words="english",
        sublinear_tf=True,
        min_df=2,
    )

    can_stratify = y.value_counts().min() >= 2
    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.15, random_state=42,
        stratify=y if can_stratify else None,
    )
    X_train_vec = vectorizer.fit_transform(X_train)
    X_test_vec = vectorizer.transform(X_test)

    model = LogisticRegression(
        class_weight="balanced",
        max_iter=3000,
        random_state=42,
        C=1.2,
        solver="lbfgs",
    )
    model.fit(X_train_vec, y_train)

    print("\n=== Evaluation (held-out 15%) ===")
    print(classification_report(y_test, model.predict(X_test_vec), zero_division=0))

    # Retrain on the full dataset for the shipped model
    print("[*] Training final model on full dataset...")
    X_full_vec = vectorizer.fit_transform(X)
    model_final = LogisticRegression(
        class_weight="balanced",
        max_iter=3000,
        random_state=42,
        C=1.2,
        solver="lbfgs",
    )
    model_final.fit(X_full_vec, y)

    # ── Export in the EXACT format classifier.js/terms_classifier.js expect ──
    # scikit-learn gives coef_ shape (n_classes, n_features) for multiclass.
    # For a 2-class edge case it gives (1, n_features); expand to 2 rows so the
    # JS softmax always sees one row per class.
    classes = model_final.classes_.tolist()
    coef = model_final.coef_
    intercept = model_final.intercept_
    if coef.shape[0] == 1:  # binary fallback
        coef = np.vstack([-coef[0], coef[0]])
        intercept = np.array([-intercept[0], intercept[0]])

    vocab = {tok: int(idx) for tok, idx in vectorizer.vocabulary_.items()}
    export = {
        "vocab": vocab,
        "idf": [round(float(v), 6) for v in vectorizer.idf_],
        "coef": [[round(float(w), 6) for w in row] for row in coef],
        "intercept": [round(float(b), 6) for b in intercept],
        "classes": classes,
    }

    with open(OUTPUT_JSON, "w", encoding="utf-8") as f:
        json.dump(export, f)

    size_kb = os.path.getsize(OUTPUT_JSON) / 1024
    print(f"\n[+] Wrote {OUTPUT_JSON} ({size_kb:.0f} KB)")
    print(f"[+] Classes: {classes}")
    if "Fair" not in classes:
        print("[!] WARNING: no 'Fair' class present — every clause will be flagged. "
              "Make sure your dataset includes benign clauses.")


if __name__ == "__main__":
    main()