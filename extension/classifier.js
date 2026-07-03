// MindShield In-Browser Classifier
// Loaded directly by popup.html as a <script> tag.
// Implements TF-IDF + logistic regression in plain JavaScript. No dependencies.

"use strict";

let MODEL = null;
const CONFIDENCE_THRESHOLD = 0.42;

// ── Load model from model_data.json ───────────────────────────────────────────

async function loadModel() {
  if (MODEL) return true;
  try {
    const url = chrome.runtime.getURL("model_data.json");
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    MODEL = await res.json();
    console.log("[MindShield] Model loaded. Vocab:", Object.keys(MODEL.vocab).length, "Classes:", MODEL.classes);
    return true;
  } catch (err) {
    console.error("[MindShield] Failed to load model_data.json:", err);
    return false;
  }
}

// ── Classify a list of elements ────────────────────────────────────────────────

function classifyElements(elements) {
  if (!MODEL) throw new Error("Model not loaded.");
  const results = [];

  for (const el of elements) {
    const text = (el.text || "").trim();
    if (!text || text.length < 8) continue;

    const vec   = tfidfVectorize(text, MODEL.vocab, MODEL.idf);
    const probs = softmax(linearScores(vec, MODEL.coef, MODEL.intercept));

    let maxIdx = 0;
    for (let i = 1; i < probs.length; i++) {
      if (probs[i] > probs[maxIdx]) maxIdx = i;
    }

    const predictedClass = MODEL.classes[maxIdx];
    const confidence     = probs[maxIdx];

    if (predictedClass === "Not Dark Pattern") continue;
    if (confidence < CONFIDENCE_THRESHOLD) continue;

    results.push({
      id: el.id || "unknown",
      text,
      selector: el.selector || "",
      is_dark_pattern: true,
      category: predictedClass,
      confidence: Math.round(confidence * 1000) / 10,
      explanation: `Classified as '${predictedClass}' (${Math.round(confidence * 100)}% confidence)`
    });
  }

  return results;
}

// ── TF-IDF vectorization ───────────────────────────────────────────────────────

function tfidfVectorize(text, vocab, idf) {
  const vocabSize = idf.length;
  const vec       = new Float64Array(vocabSize);
  const tokens    = tokenize(text);
  const counts    = {};

  for (let i = 0; i < tokens.length; i++) {
    const u = tokens[i];
    if (u in vocab) counts[u] = (counts[u] || 0) + 1;
    if (i + 1 < tokens.length) {
      const b = u + " " + tokens[i + 1];
      if (b in vocab) counts[b] = (counts[b] || 0) + 1;
    }
  }

  let sumSq = 0;
  for (const [token, count] of Object.entries(counts)) {
    const idx = vocab[token];
    const val = (1.0 + Math.log(count)) * idf[idx];
    vec[idx]  = val;
    sumSq    += val * val;
  }

  if (sumSq > 0) {
    const norm = Math.sqrt(sumSq);
    for (let i = 0; i < vocabSize; i++) if (vec[i]) vec[i] /= norm;
  }

  return vec;
}

// ── Logistic regression ────────────────────────────────────────────────────────

function linearScores(vec, coef, intercept) {
  const scores = new Float64Array(coef.length);
  for (let c = 0; c < coef.length; c++) {
    let dot = intercept[c];
    const row = coef[c];
    for (let j = 0; j < vec.length; j++) if (vec[j]) dot += row[j] * vec[j];
    scores[c] = dot;
  }
  return scores;
}

function softmax(scores) {
  let mx = scores[0];
  for (let i = 1; i < scores.length; i++) if (scores[i] > mx) mx = scores[i];
  const exps = new Float64Array(scores.length);
  let sum = 0;
  for (let i = 0; i < scores.length; i++) { exps[i] = Math.exp(scores[i] - mx); sum += exps[i]; }
  for (let i = 0; i < exps.length; i++) exps[i] /= sum;
  return exps;
}

// ── Tokenizer ──────────────────────────────────────────────────────────────────

const STOP_WORDS = new Set([
  "a","about","above","across","after","afterwards","again","against","all","almost",
  "alone","along","already","also","although","always","am","among","amongst","amoungst",
  "amount","an","and","another","any","anyhow","anyone","anything","anyway","anywhere",
  "are","around","as","at","back","be","became","because","become","becomes","becoming",
  "been","before","beforehand","behind","being","below","beside","besides","between",
  "beyond","bill","both","bottom","but","by","call","can","cannot","cant","co","con",
  "could","cry","de","describe","detail","do","done","down","due","during","each","eg",
  "eight","either","eleven","else","elsewhere","empty","enough","etc","even","ever",
  "every","everyone","everything","everywhere","except","few","fifteen","fify","fill",
  "find","fire","first","five","for","former","formerly","forty","found","four","from",
  "front","full","further","get","give","go","had","has","have","he","hence","her",
  "here","hereafter","hereby","herein","hereupon","hers","herself","him","himself",
  "his","how","however","hundred","i","ie","if","in","inc","indeed","interest","into",
  "is","it","its","itself","keep","last","latter","latterly","least","less","ltd",
  "made","many","may","me","meanwhile","might","mill","mine","more","moreover","most",
  "mostly","move","much","must","my","myself","name","namely","neither","never",
  "nevertheless","next","nine","no","nobody","none","noone","nor","not","nothing",
  "now","nowhere","of","off","often","on","once","one","only","onto","or","other",
  "others","otherwise","our","ours","ourselves","out","over","own","part","per",
  "perhaps","please","put","rather","re","same","see","seem","seemed","seeming",
  "seems","serious","several","she","should","show","side","since","six","sixty",
  "so","some","somehow","someone","something","sometime","sometimes","somewhere",
  "still","such","take","ten","than","that","the","their","them","themselves","then",
  "thence","there","thereafter","thereby","therefore","therein","thereupon","these",
  "they","thick","thin","third","this","those","though","three","through","throughout",
  "thru","thus","to","together","too","top","toward","towards","twelve","twenty","two",
  "un","under","until","up","upon","us","very","via","was","we","well","were","what",
  "whatever","when","whence","whenever","where","whereafter","whereas","whereby",
  "wherein","whereupon","wherever","whether","which","while","whither","who","whoever",
  "whole","whom","whose","why","will","with","within","without","would","yet","you",
  "your","yours","yourself","yourselves"
]);

function tokenize(text) {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length >= 2 && !STOP_WORDS.has(t));
}
