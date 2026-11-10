// MindShield Terms-of-Service Clause Classifier
// Loaded by popup.html as a <script> tag, alongside classifier.js.
// Runs entirely in-browser — no server, no API key. Replaces the Groq
// /api/analyze-terms endpoint.
//
// Same architecture and JSON conventions as classifier.js: a single
// multiclass TF-IDF + logistic-regression model with softmax output. The
// classes are the CLAUDETTE unfair-clause categories plus a "Fair" class.
// A clause is flagged when the top class is not "Fair" and clears threshold.

"use strict";

let TERMS_MODEL = null;
// Chosen by sweeping the cutoff on the held-out CLAUDETTE split (3,063 clauses,
// see tune_threshold.py). At 0.65: precision 0.62, recall 0.77, flag rate 13%.
// This sits at the start of the F1 plateau (0.65-0.80 all ~0.69 F1) and favors
// precision enough to reduce noisy flags while still catching ~3 of 4 unfair
// clauses. Lower toward 0.60 to catch more; raise toward 0.70 for fewer, surer
// flags.
const TERMS_CONFIDENCE_THRESHOLD = 0.65;

// Plain-language explanations, keyed by class label. Shipped here rather than
// in the JSON so the model file stays a pure weights artifact.
const TERMS_EXPLANATIONS = {
  "Dispute Resolution":
    "Controls how and where you can raise a legal dispute — forced arbitration, a specific court, or a specific region's laws. These can limit your right to sue, join a class action, or be heard near where you live.",
  "Unilateral Change":
    "Lets the company change these terms at any time, often without notifying you.",
  "Content Removal":
    "Allows the company to remove your content or account at its discretion, sometimes without notice.",
  "Limitation of Liability":
    "Caps or removes the company's responsibility if something goes wrong — even harm caused by their service.",
  "Unilateral Termination":
    "Lets the company suspend or close your account at any time, potentially without cause or warning.",
  "Contract by Using":
    "Treats simply using the service as agreement to the terms, binding you without an explicit yes.",
  // kept for when MERGE_DISPUTE is off in the trainer:
  "Arbitration":
    "Forces disputes into private arbitration. You may be giving up your right to sue or join a class action.",
  "Jurisdiction":
    "Requires disputes to be handled in a specific court, often far from you, raising the cost of any claim.",
  "Choice of Law":
    "Specifies which region's laws govern the contract, which may not be the ones that best protect you."
};

// ── Severity ────────────────────────────────────────────────────────────────
// Model confidence measures how SURE the classifier is. Severity measures how
// much the clause actually COSTS the user. They're independent: a
// forced-arbitration clause matters more than a boilerplate liability
// disclaimer even when the model is less certain about it. We sort by severity
// first so the most consequential clauses surface at the top.
//   3 = strips a legal right   2 = unilateral company power   1 = broad but common

const TERMS_SEVERITY = {
  "Dispute Resolution":      3,
  "Arbitration":             3,
  "Jurisdiction":            3,
  "Choice of Law":           3,
  "Limitation of Liability": 2,
  "Unilateral Termination":  2,
  "Content Removal":         2,
  "Unilateral Change":       2,
  "Contract by Using":       1
};

const SEVERITY_LABEL = { 3: "High impact", 2: "Notable", 1: "Worth knowing" };

// One plain phrase describing what each category means FOR THE USER — the
// consequence, not the legal mechanism. Used to build the overall summary.
const TERMS_IMPACT = {
  "Dispute Resolution":
    "you may be giving up your right to sue in court or join a class action",
  "Arbitration":
    "you may be giving up your right to sue in court or join a class action",
  "Jurisdiction":
    "you would have to bring any claim in a court that may be far from you",
  "Choice of Law":
    "another region's laws govern this contract, which may protect you less",
  "Limitation of Liability":
    "the company limits what it owes you if their service causes you harm",
  "Unilateral Termination":
    "your account can be suspended or closed at any time, potentially without warning",
  "Content Removal":
    "anything you post can be edited or deleted at the company's discretion",
  "Unilateral Change":
    "these terms can change at any time, sometimes without notifying you",
  "Contract by Using":
    "simply using the service counts as agreeing, with no explicit opt-in"
};

// ── Load model ──────────────────────────────────────────────────────────────

async function loadTermsModel() {
  if (TERMS_MODEL) return true;
  try {
    const url = chrome.runtime.getURL("terms_model_data.json");
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    TERMS_MODEL = await res.json();
    console.log("[MindShield] Terms model loaded. Classes:", TERMS_MODEL.classes);
    return true;
  } catch (err) {
    console.error("[MindShield] Failed to load terms_model_data.json:", err);
    return false;
  }
}

// ── Split policy text into clauses ──────────────────────────────────────────
// SCRAPE_TERMS_TEXT joins blocks with "\n\n". We split on those boundaries and
// on sentence terminators, then keep clauses of a reasonable length.

// Structural fragments that are not real clauses: section headers, numbered
// list markers, table-of-contents lines. These were the most visible source of
// false positives ("(B) Changes to Terms of Use." was flagged at 73%).
// A real clause makes an assertion, so it needs a verb and some length.

const HEADER_PATTERNS = [
  /^\(?[A-Za-z0-9]{1,4}[\).]\s*$/,          // "(B)", "1.", "iv."
  /^\(?[A-Za-z0-9]{1,4}[\).]\s+[A-Z][\w\s,&'-]{0,60}\.?$/,  // "(B) Changes to Terms of Use."
  /^(section|article|part|appendix|schedule|exhibit)\s+[A-Za-z0-9]/i,
  /^table of contents$/i,
  /^[A-Z][A-Z\s&'-]{2,60}$/                 // ALL-CAPS heading with no sentence
];

// Common verbs/auxiliaries that indicate an actual assertion is being made.
const VERB_HINT = /\b(is|are|was|were|be|been|being|shall|will|may|must|can|could|would|should|has|have|had|do|does|did|agree|agrees|reserve|reserves|grant|grants|provide|provides|use|uses|collect|collects|share|shares|terminate|remove|modify|change|limit|waive|indemnify|apply|applies|include|includes)\b/i;

function isStructuralFragment(clause) {
  const trimmed = clause.trim();

  // header-shaped lines
  for (const re of HEADER_PATTERNS) {
    if (re.test(trimmed)) return true;
  }

  // strip a leading enumerator, then require real sentence content
  const body = trimmed.replace(/^\(?[A-Za-z0-9]{1,4}[\).]\s*/, "");
  const words = body.split(/\s+/).filter(Boolean);

  // too short to be a substantive clause
  if (words.length < 8) return true;

  // no verb -> almost certainly a heading or fragment, not an assertion
  if (!VERB_HINT.test(body)) return true;

  return false;
}

function splitIntoClauses(text) {
  const rough = text.split(/\n\n+/);
  const clauses = [];
  for (const block of rough) {
    // further split long blocks into sentences
    const sentences = block
      .replace(/\s+/g, " ")
      .split(/(?<=[.;:])\s+(?=[A-Z0-9"'])/);
    for (const s of sentences) {
      const clause = s.trim();
      const wordCount = clause.split(/\s+/).length;
      if (wordCount >= 6 && clause.length <= 600 && !isStructuralFragment(clause)) {
        clauses.push(clause);
      }
    }
  }
  return clauses;
}

// ── Classify a full policy ──────────────────────────────────────────────────
// Returns an array of flagged clauses:
//   [{ text, category, confidence, explanation }, ...]
// Reuses the SAME tfidfVectorize / linearScores / softmax from classifier.js
// (both scripts share the global scope in popup.html).

function auditTermsText(fullText) {
  if (!TERMS_MODEL) throw new Error("Terms model not loaded.");

  const clauses = splitIntoClauses(fullText);
  const flagged = [];
  const seen = new Set();

  for (const clause of clauses) {
    const vec = tfidfVectorize(clause, TERMS_MODEL.vocab, TERMS_MODEL.idf);
    const probs = softmax(linearScores(vec, TERMS_MODEL.coef, TERMS_MODEL.intercept));

    let maxIdx = 0;
    for (let i = 1; i < probs.length; i++) {
      if (probs[i] > probs[maxIdx]) maxIdx = i;
    }

    const category = TERMS_MODEL.classes[maxIdx];
    const confidence = probs[maxIdx];

    if (category === "Fair") continue;
    if (confidence < TERMS_CONFIDENCE_THRESHOLD) continue;

    // de-duplicate near-identical clauses
    const key = clause.slice(0, 80).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const severity = TERMS_SEVERITY[category] || 1;

    flagged.push({
      text: clause,
      category,
      confidence: Math.round(confidence * 1000) / 10,
      explanation: TERMS_EXPLANATIONS[category] || `Flagged as ${category}.`,
      severity,
      severityLabel: SEVERITY_LABEL[severity] || "Worth knowing"
    });
  }

  // Most consequential first: severity outranks model confidence, because a
  // clause that strips a legal right matters more than one the model happens
  // to be surer about.
  flagged.sort((a, b) =>
    b.severity - a.severity || b.confidence - a.confidence
  );
  return flagged;
}

// ── Overall summary ─────────────────────────────────────────────────────────
// Turns the flag list into one plain-language statement of how this policy
// affects the reader. Deliberately no score or grade — a single number would
// imply a precision this model does not have. We name the consequences instead.

function summarizeTermsFindings(flagged) {
  if (!flagged || flagged.length === 0) return null;

  // unique categories, most severe first
  const seenCat = new Set();
  const cats = [];
  for (const f of flagged) {
    if (!seenCat.has(f.category)) {
      seenCat.add(f.category);
      cats.push(f.category);
    }
  }
  cats.sort((a, b) => (TERMS_SEVERITY[b] || 1) - (TERMS_SEVERITY[a] || 1));

  const impacts = cats
    .map(c => TERMS_IMPACT[c])
    .filter(Boolean);

  let sentence;
  if (impacts.length === 1) {
    sentence = `Under these terms, ${impacts[0]}.`;
  } else if (impacts.length === 2) {
    sentence = `Under these terms, ${impacts[0]}, and ${impacts[1]}.`;
  } else {
    const lead = impacts.slice(0, -1).join("; ");
    sentence = `Under these terms, ${lead}; and ${impacts[impacts.length - 1]}.`;
  }

  const highCount = flagged.filter(f => f.severity === 3).length;

  return {
    sentence,
    clauseCount: flagged.length,
    categoryCount: cats.length,
    highImpactCount: highCount
  };
}