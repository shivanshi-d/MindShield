// MindShield Background Service Worker
// Tracks time spent on sites using tab events.

importScripts("stats.js");

// ── Time tracking state ────────────────────────────────────────────────────────
// We track when the user became active on a tab and record time when they leave.

const tabStartTimes = {}; // { tabId: { hostname, startTime } }

function getHostname(url) {
  try { return new URL(url).hostname.replace("www.", ""); }
  catch { return null; }
}

function recordTabTime(tabId) {
  const entry = tabStartTimes[tabId];
  if (!entry) return;
  const seconds = (Date.now() - entry.startTime) / 1000;
  if (seconds > 1) recordTimeSpent(entry.hostname, seconds);
  delete tabStartTimes[tabId];
}

// ── Tab event listeners ────────────────────────────────────────────────────────

// User switches to a tab — start timing
chrome.tabs.onActivated.addListener(({ tabId }) => {
  chrome.tabs.get(tabId, tab => {
    if (chrome.runtime.lastError) return;
    const hostname = getHostname(tab.url);
    if (hostname) tabStartTimes[tabId] = { hostname, startTime: Date.now() };
  });
});

// Tab URL changes (navigation) — record previous time, start new
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  recordTabTime(tabId);
  const hostname = getHostname(tab.url);
  if (hostname) tabStartTimes[tabId] = { hostname, startTime: Date.now() };
});

// Tab closed — record time
chrome.tabs.onRemoved.addListener(tabId => {
  recordTabTime(tabId);
});

// Window focus lost — record time for all active tabs
chrome.windows.onFocusChanged.addListener(windowId => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    Object.keys(tabStartTimes).forEach(tabId => recordTabTime(parseInt(tabId)));
  }
});

// ── Extension lifecycle ────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  console.log("[MindShield] Extension installed.");
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "GET_RUNTIME_METRICS") {
    sendResponse({ status: "healthy", modelLoaded: true });
  }
  return true;
});
