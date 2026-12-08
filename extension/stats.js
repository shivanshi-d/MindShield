// MindShield Stats Manager
// Handles reading and writing scan statistics to chrome.storage.local.
// All data persists across browser sessions.

"use strict";

const STATS_KEY = "mindshield_stats";

// ── Default empty stats structure ──────────────────────────────────────────────

function emptyStats() {
  return {
    total_scans:    0,       // how many times user clicked "Analyze Page Elements"
    total_patterns: 0,       // total dark patterns ever detected
    by_category: {},         // { "Scarcity": 45, "Urgency": 32, ... }
    by_site: {},             // { "amazon.com": { patterns, time_spent, scans } }
    daily: {},               // { "2025-07-01": 12, ... } — patterns per day
    daily_categories: {},    // { "2025-07-01": { "Urgency": 3 } } — per day, per category.
                             // Used to pick the most severe category for a share.
    first_scan: null,        // ISO date string of very first scan
    last_scan:  null,        // ISO date string of most recent scan
  };
}

// ── Load stats from storage ────────────────────────────────────────────────────

async function loadStats() {
  return new Promise(resolve => {
    chrome.storage.local.get(STATS_KEY, result => {
      if (chrome.runtime.lastError || !result[STATS_KEY]) {
        resolve(emptyStats());
      } else {
        // Merge with emptyStats to handle missing keys from older versions
        resolve({ ...emptyStats(), ...result[STATS_KEY] });
      }
    });
  });
}

// ── Save stats to storage ──────────────────────────────────────────────────────

async function saveStats(stats) {
  return new Promise(resolve => {
    chrome.storage.local.set({ [STATS_KEY]: stats }, () => resolve());
  });
}

// ── Record results from a scan ─────────────────────────────────────────────────
// Called after every scan with the array of detected patterns and the current hostname.

async function recordScan(patterns, hostname) {
  const stats = await loadStats();
  const now   = new Date();
  const today = now.toISOString().split("T")[0]; // "2025-07-01"

  // Global counters
  stats.total_scans++;
  stats.total_patterns += patterns.length;
  stats.last_scan = now.toISOString();
  if (!stats.first_scan) stats.first_scan = now.toISOString();

  // Per-category breakdown
  patterns.forEach(p => {
    const cat = p.category || "Unknown";
    stats.by_category[cat] = (stats.by_category[cat] || 0) + 1;
  });

  // Per-site breakdown
  if (hostname) {
    if (!stats.by_site[hostname]) {
      stats.by_site[hostname] = { patterns: 0, time_spent: 0, scans: 0 };
    }
    stats.by_site[hostname].patterns += patterns.length;
    stats.by_site[hostname].scans++;
  }

  // Daily breakdown
  stats.daily[today] = (stats.daily[today] || 0) + patterns.length;

  // Per-day category breakdown (stays on this device; only the single most
  // severe category for a period is ever shared, and only after approval)
  if (!stats.daily_categories[today]) stats.daily_categories[today] = {};
  patterns.forEach(p => {
    const cat = p.category || "Unknown";
    stats.daily_categories[today][cat] = (stats.daily_categories[today][cat] || 0) + 1;
  });

  await saveStats(stats);
  return stats;
}

// ── Record time spent on a site ────────────────────────────────────────────────
// Called when the user closes the popup or navigates away.
// seconds: how many seconds were spent on this hostname since last check.

async function recordTimeSpent(hostname, seconds) {
  if (!hostname || seconds <= 0) return;
  const stats = await loadStats();

  if (!stats.by_site[hostname]) {
    stats.by_site[hostname] = { patterns: 0, time_spent: 0, scans: 0 };
  }
  stats.by_site[hostname].time_spent += seconds;

  await saveStats(stats);
}

// ── Clear all stats ────────────────────────────────────────────────────────────

async function clearStats() {
  await saveStats(emptyStats());
}

// ── Helpers ────────────────────────────────────────────────────────────────────

function formatTime(seconds) {
  if (seconds < 60)   return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

function formatDate(isoString) {
  if (!isoString) return "—";
  return new Date(isoString).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric"
  });
}

// Get last N days as array of date strings ["2025-06-25", ..., "2025-07-01"]
function lastNDays(n) {
  const days = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    days.push(d.toISOString().split("T")[0]);
  }
  return days;
}