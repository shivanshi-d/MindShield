// MindShield Companion — sharing with a parent
// Loaded by popup.html after stats.js. Builds the one thing that can leave the
// browser: { code, category, period_start, period_end }. It is sent only when
// the student presses "Approve and send" after seeing exactly those values.

"use strict";

// Your Render URL, with no slash at the end. It must match host_permissions
// in manifest.json. For a local backup, use "http://127.0.0.1:5001".
const COMPANION_URL = "https://mindshield-companion.onrender.com";
const PAIRING_KEY = "mindshield_pairing_code";
const SHARE_PERIOD_DAYS = 7;

// DRAFT ORDER — decide this yourself before the capstone review.
// Higher number = more severe. The share picks the highest-severity category
// seen in the period; if two tie, the one seen more often wins.
// Names must match CATEGORIES in companion/app.py exactly.
const DARK_PATTERN_SEVERITY = {
  "Sneaking":      8,  // hides costs or adds things without asking
  "Forced Action": 7,  // makes you do something to continue
  "Obstruction":   6,  // makes cancelling or leaving hard
  "Preselection":  5,  // opts you in by default
  "Misdirection":  4,  // steers you toward one choice visually
  "Urgency":       3,  // countdowns and deadlines
  "Scarcity":      2,  // "only 2 left"
  "Social Proof":  1   // "243 people bought this"
};

// No 0/O or 1/I, so the code is easy to read aloud and type.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generatePairingCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  // 256 is a multiple of 32 (the alphabet length), so every character is
  // equally likely.
  return Array.from(bytes, b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

function getPairingCode() {
  return new Promise(resolve => {
    chrome.storage.local.get(PAIRING_KEY, r => resolve(r[PAIRING_KEY] || null));
  });
}

function savePairingCode(code) {
  return new Promise(resolve => {
    chrome.storage.local.set({ [PAIRING_KEY]: code }, () => resolve());
  });
}

function forgetPairingCode() {
  return new Promise(resolve => chrome.storage.local.remove(PAIRING_KEY, () => resolve()));
}

// Sends JSON to the companion server. Returns { ok, status, body }.
async function postToCompanion(path, payload) {
  let res;
  try {
    res = await fetch(COMPANION_URL + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (_) {
    return { ok: false, status: 0, body: { error: "Couldn't reach the companion server." } };
  }
  let body = {};
  try { body = await res.json(); } catch (_) {}
  return { ok: res.ok, status: res.status, body };
}

// Makes a code, registers it with the server, and saves it on this device.
// Retries with a new code if the server says the code is taken.
async function createPairing() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = generatePairingCode();
    const res = await postToCompanion("/api/pairings", { code });
    if (res.ok) {
      await savePairingCode(code);
      return { ok: true, code };
    }
    if (res.status !== 409) return { ok: false, error: res.body.error || "Pairing failed." };
  }
  return { ok: false, error: "Pairing failed. Try again." };
}

// Picks the most severe category seen in the last `days` days.
// Returns { category, count, period_start, period_end } or null if nothing.
function mostSevereCategory(stats, days = SHARE_PERIOD_DAYS) {
  const range = lastNDays(days);          // from stats.js, same date keys
  const totals = {};
  for (const day of range) {
    const cats = (stats.daily_categories || {})[day] || {};
    for (const [cat, n] of Object.entries(cats)) {
      if (!(cat in DARK_PATTERN_SEVERITY)) continue;   // skips "Unknown" etc.
      totals[cat] = (totals[cat] || 0) + n;
    }
  }
  const found = Object.entries(totals);
  if (found.length === 0) return null;

  found.sort((a, b) =>
    DARK_PATTERN_SEVERITY[b[0]] - DARK_PATTERN_SEVERITY[a[0]] || b[1] - a[1]
  );
  const [category, count] = found[0];
  return { category, count, period_start: range[0], period_end: range[range.length - 1] };
}

// The exact object that will be sent. Shown to the student before sending.
function buildSharePayload(code, pick) {
  return {
    code,
    category: pick.category,
    period_start: pick.period_start,
    period_end: pick.period_end
  };
}

function sendShare(payload) {
  return postToCompanion("/api/shares", payload);
}