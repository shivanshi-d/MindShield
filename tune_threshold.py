"""
tune_threshold.py — Pick MindShield's Terms confidence threshold on evidence.

The extension flags a clause when the model's top class is not "Fair" and its
softmax probability clears TERMS_CONFIDENCE_THRESHOLD (currently 0.55 in
terms_classifier.js). This script sweeps that cutoff across its range and, on
the held-out CLAUDETTE split, measures at each value:

  - precision: of the clauses we flag, how many are genuinely unfair
  - recall:    of the genuinely unfair clauses, how many we catch
  - flag rate: what fraction of all clauses get flagged

It replicates the shipped inference exactly (softmax multiclass, "Fair" vs the
unfair categories, MERGE_DISPUTE grouping) so the numbers describe what users
actually get, not an idealized model.

Run from repo root:  python tune_threshold.py
Needs: pandas, scikit-learn, numpy
"""

import os
import numpy as np
import pandas as pd
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import train_test_split

INPUT_CSV = os.path.join("dataset", "terms_clauses.csv")

# Mirror train_terms_model.py exactly.
MERGE_DISPUTE = True
DISPUTE_COLUMNS = {"arbitration", "jurisdiction", "choice_of_law"}
DISPUTE_LABEL = "Dispute Resolution"
COLUMN_TO_LABEL = {
    "arbitration": "Arbitration", "unilateral_change": "Unilateral Change",
    "content_removal": "Content Removal", "limitation_of_liability": "Limitation of Liability",
    "unilateral_termination": "Unilateral Termination", "contract_by_using": "Contract by Using",
    "jurisdiction": "Jurisdiction", "choice_of_law": "Choice of Law",
}
if MERGE_DISPUTE:
    for c in DISPUTE_COLUMNS:
        COLUMN_TO_LABEL[c] = DISPUTE_LABEL
CATEGORY_COLUMNS = list(COLUMN_TO_LABEL.keys())
FAIR_LABEL = "Fair"


def collapse(row):
    for col in CATEGORY_COLUMNS:
        if int(row.get(col, 0)) == 1:
            return COLUMN_TO_LABEL[col]
    return FAIR_LABEL


def main():
    df = pd.read_csv(INPUT_CSV)
    df["text"] = df["text"].fillna("").astype(str)
    df = df[df["text"].str.strip() != ""]
    df["label"] = df.apply(collapse, axis=1)

    X = df["text"].values
    y = df["label"].values
    Xtr, Xte, ytr, yte = train_test_split(X, y, test_size=0.15, random_state=42, stratify=y)

    vec = TfidfVectorizer(max_features=10000, ngram_range=(1, 2),
                          stop_words="english", sublinear_tf=True, min_df=2)
    Xtr_v = vec.fit_transform(Xtr)
    Xte_v = vec.transform(Xte)

    clf = LogisticRegression(class_weight="balanced", max_iter=3000,
                             random_state=42, C=1.2, solver="lbfgs")
    clf.fit(Xtr_v, ytr)

    classes = list(clf.classes_)
    fair_idx = classes.index(FAIR_LABEL)

    probs = clf.predict_proba(Xte_v)
    top_idx = probs.argmax(axis=1)
    top_prob = probs.max(axis=1)
    top_label = np.array([classes[i] for i in top_idx])

    # ground truth: is this clause actually unfair?
    truth_unfair = (yte != FAIR_LABEL)

    print(f"Held-out clauses: {len(yte)}  |  actually unfair: {truth_unfair.sum()} "
          f"({100*truth_unfair.mean():.1f}%)\n")
    print(f"{'thresh':>7} {'precision':>10} {'recall':>8} {'F1':>6} {'flag rate':>10}")
    print("-" * 46)

    best = None
    for t in [round(x, 2) for x in np.arange(0.40, 0.91, 0.05)]:
        # extension flags when top class != Fair AND prob >= t
        flagged = (top_label != FAIR_LABEL) & (top_prob >= t)
        tp = (flagged & truth_unfair).sum()
        fp = (flagged & ~truth_unfair).sum()
        fn = (~flagged & truth_unfair).sum()
        precision = tp / (tp + fp) if (tp + fp) else 0.0
        recall = tp / (tp + fn) if (tp + fn) else 0.0
        f1 = 2 * precision * recall / (precision + recall) if (precision + recall) else 0.0
        flag_rate = flagged.mean()
        marker = ""
        # target: a consumer-warning tool wants high recall while keeping
        # precision respectable. Track the best F1 as a neutral reference.
        if best is None or f1 > best[1]:
            best = (t, f1)
        print(f"{t:>7.2f} {precision:>10.2f} {recall:>8.2f} {f1:>6.2f} {flag_rate:>9.1%}")

    print("-" * 46)
    print(f"Best F1 at threshold {best[0]:.2f} (F1={best[1]:.2f}).")
    print("\nNote: F1 balances precision and recall equally. A consumer-warning")
    print("tool may prefer higher recall (catch more) even at some precision")
    print("cost, so consider a threshold slightly below the F1-optimal point.")


if __name__ == "__main__":
    main()