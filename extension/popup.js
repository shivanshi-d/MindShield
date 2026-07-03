// MindShield Popup — v3.2 serverless edition
// All classification now happens in-browser via classifier.js (loaded in background worker).
// The Flask server is only needed for the Terms & Privacy auditor tab (Claude API).

const API_BASE = "http://127.0.0.1:5000";

document.addEventListener("DOMContentLoaded", () => {
  initTabs();
  initActions();
  checkModelStatus();
});

// ── Model status (replaces backend health check) ───────────────────────────────
// Instead of pinging Flask, we ask the background worker if the model is loaded.

async function checkModelStatus() {
  const pulse = document.getElementById("status-pulse");
  const label = document.getElementById("status-text");
  const scanBtn = document.getElementById("btn-run-scan");

  const loaded = await loadModel();
  if (loaded) {
    pulse.className = "status-dot active";
    label.textContent = "ML ENGINE READY";
    label.style.color = "#10B981";
    hideError();
    if (scanBtn) scanBtn.disabled = false;
  } else {
    pulse.className = "status-dot";
    label.textContent = "ENGINE ERROR";
    label.style.color = "#F43F5E";
    showError("Failed to load model_data.json. Check that it exists in the extension folder.");
  }
}

// ── Tab routing ────────────────────────────────────────────────────────────────

function initTabs() {
  const tabs = [
    { btn: "nav-tab-scanner", view: "tab-scanner-view" },
    { btn: "nav-tab-terms",   view: "tab-terms-view"   },
    { btn: "nav-tab-retrain", view: "tab-retrain-view" },
    { btn: "nav-tab-stats",   view: "tab-stats-view"   }
  ];
  tabs.forEach(({ btn, view }) => {
    const trigger = document.getElementById(btn);
    if (!trigger) return;
    trigger.addEventListener("click", () => {
      tabs.forEach(t => {
        document.getElementById(t.btn)?.classList.remove("active");
        document.getElementById(t.view)?.classList.remove("active");
      });
      trigger.classList.add("active");
      document.getElementById(view)?.classList.add("active");
      if (view === "tab-stats-view") renderStatsTab();
    });
  });
}

// ── Action bindings ────────────────────────────────────────────────────────────

function initActions() {
  document.getElementById("btn-run-scan")?.addEventListener("click", executeDOMScan);
  document.getElementById("btn-run-terms")?.addEventListener("click", executeTermsAudit);
  document.getElementById("btn-run-retrain")?.addEventListener("click", executeModelRetrain);
  document.getElementById("btn-clear-stats")?.addEventListener("click", async () => {
    if (confirm("Clear all MindShield stats? This cannot be undone.")) {
      await clearStats();
      renderStatsTab();
    }
  });
}

// ── Scanner ────────────────────────────────────────────────────────────────────
// Flow: scrape DOM via content.js → send to background worker → worker classifies
// in-browser via classifier.js → results back to popup → highlight on page

async function executeDOMScan() {
  const container = document.getElementById("scan-feed-container");
  const scanBtn = document.getElementById("btn-run-scan");
  container.innerHTML = createLoadingSpinner("Waiting for page to finish loading…");
  scanBtn.disabled = true;
  hideError();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error("No active tab found.");
    assertNotInternalPage(tab.url);
    await ensureContentScript(tab.id);

    // Step 1: run both analyses in parallel
    function sendMsg(tabId, message) {
      return new Promise(resolve => {
        chrome.tabs.sendMessage(tabId, message, response => {
          if (chrome.runtime.lastError) { resolve(null); return; }
          resolve(response);
        });
      });
    }

    container.innerHTML = createLoadingSpinner("Scanning visible page content…");

    const [scrapeRes, structRes] = await Promise.all([
      sendMsg(tab.id, { action: "SCRAPE_INTERACTIVE_DOM" }),
      sendMsg(tab.id, { action: "RUN_STRUCTURAL_ANALYSIS" })
    ]);

    // Step 2: debug — log everything we got back
    console.log("[MindShield] scrapeRes:", scrapeRes);
    console.log("[MindShield] structRes:", structRes);
    console.log("[MindShield] elements count:", scrapeRes?.elements?.length ?? "null");
    console.log("[MindShield] structural findings:", structRes?.findings?.length ?? "null");

    // Step 3: text classification (in-browser via classifier.js)
    let textResults = [];
    if (scrapeRes?.elements?.length) {
      container.innerHTML = createLoadingSpinner(`Classifying ${scrapeRes.elements.length} elements…`);
      textResults = classifyElements(scrapeRes.elements);
      console.log("[MindShield] text results:", textResults.length, textResults);

      if (textResults.length > 0) {
        chrome.tabs.sendMessage(tab.id, {
          action: "HIGHLIGHT_ANOMALOUS_TARGETS",
          targets: textResults
        }).catch(() => {});
      }
    } else {
      console.log("[MindShield] No elements scraped — scrapeRes was:", scrapeRes);
    }

    // Step 4: structural findings
    const structResults = (structRes?.findings || []).map(f => ({
      text: f.explanation,
      category: f.category,
      confidence: null,
      isStructural: true
    }));
    console.log("[MindShield] struct results:", structResults.length, structResults);

    // Step 5: merge and render
    const allResults = [...textResults, ...structResults];
    console.log("[MindShield] total results:", allResults.length);

    // Record this scan in persistent stats
    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab?.url) {
        const hostname = new URL(activeTab.url).hostname.replace("www.", "");
        await recordScan(allResults, hostname);
      }
    } catch (_) {}

    if (allResults.length === 0) {
      container.innerHTML = createSuccessState("No dark patterns detected on this page.");
      return;
    }

    container.innerHTML = "";

    // Section header if we have both types
    if (textResults.length > 0 && structResults.length > 0) {
      container.appendChild(createSectionHeader(`${textResults.length} text-based pattern${textResults.length !== 1 ? "s" : ""}`));
    }
    textResults.forEach(item => container.appendChild(createPatternCard(item)));

    if (structResults.length > 0) {
      if (textResults.length > 0) {
        container.appendChild(createSectionHeader(`${structResults.length} structural pattern${structResults.length !== 1 ? "s" : ""}`));
      }
      structResults.forEach(item => container.appendChild(createStructuralCard(item)));
    }

    // Add "Scan More" button — scrolls page down and re-scans
    // Useful for infinite scroll feeds where content loads as you scroll
    const moreBtn = document.createElement("button");
    moreBtn.style.cssText = "width:100%;margin-top:8px;padding:8px;font-size:11px;font-weight:600;border-radius:8px;border:1px solid rgba(255,255,255,0.1);background:transparent;color:var(--text-muted);cursor:pointer;";
    moreBtn.textContent = "↓ Scroll & Scan More";
    moreBtn.addEventListener("click", async () => {
      // Scroll the page down one viewport height, wait for new content, re-scan
      await chrome.tabs.sendMessage(tab.id, { action: "SCROLL_AND_WAIT" });
      executeDOMScan();
    });
    container.appendChild(moreBtn);

  } catch (err) {
    container.innerHTML = createEmptyState("❌", "Scan failed.");
    showError(err.message);
  } finally {
    scanBtn.disabled = false;
  }
}

// ── Terms auditor ──────────────────────────────────────────────────────────────
// This tab still uses Flask + Claude API — summarizing legal text requires
// a large language model, which can't reasonably be bundled in the extension.

async function executeTermsAudit() {
  const container = document.getElementById("terms-feed-container");
  const btn = document.getElementById("btn-run-terms");
  container.innerHTML = createLoadingSpinner("Extracting policy text…");
  btn.disabled = true;
  hideError();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error("No active tab found.");
    assertNotInternalPage(tab.url);
    await ensureContentScript(tab.id);

    const scrapeRes = await chrome.tabs.sendMessage(tab.id, { action: "SCRAPE_TERMS_TEXT" });
    if (!scrapeRes?.text || scrapeRes.text.trim().length < 100) {
      container.innerHTML = createEmptyState("📄", "Not enough policy text found. Navigate to a Terms or Privacy page and try again.");
      return;
    }

    container.innerHTML = createLoadingSpinner("Summarizing with Claude…");

    const auditRes = await fetch(`${API_BASE}/api/analyze-terms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: scrapeRes.text })
    });

    if (!auditRes.ok) {
      const errBody = await auditRes.json().catch(() => ({}));
      throw new Error(errBody.error || "Terms analysis failed.");
    }

    const { summary, error } = await auditRes.json();
    if (error) throw new Error(error);

    container.innerHTML = `<div class="summary-scrollfield">${parseMarkdownToHTML(summary)}</div>`;

  } catch (err) {
    // Friendly message if Flask isn't running
    const msg = err.message.includes("fetch")
      ? "Terms auditor requires the Flask server. Run app.py and try again."
      : err.message;
    container.innerHTML = createEmptyState("❌", msg);
    showError(msg);
  } finally {
    btn.disabled = false;
  }
}

// ── Model retraining ───────────────────────────────────────────────────────────
// Still requires Flask — retraining updates the .pkl files on disk,
// which then need to be re-exported to model_data.json.

async function executeModelRetrain() {
  const textField = document.getElementById("field-raw-pattern");
  const categoryField = document.getElementById("field-target-category");
  const btn = document.getElementById("btn-run-retrain");

  const text = textField?.value.trim();
  const category = categoryField?.value;

  if (!text) {
    showError("Enter a text snippet before submitting.");
    return;
  }

  const originalHTML = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<div class="loader"></div><span>Aligning model…</span>`;
  hideError();

  try {
    const res = await fetch(`${API_BASE}/api/report-pattern`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, category })
    });
    if (!res.ok) throw new Error("Submission failed.");
    textField.value = "";
    alert("Pattern reported. Model retrained — re-export model_data.json to apply changes.");
  } catch (err) {
    const msg = err.message.includes("fetch")
      ? "Retraining requires the Flask server. Run app.py first."
      : err.message;
    showError(msg);
  } finally {
    btn.disabled = false;
    btn.innerHTML = originalHTML;
  }
}

// ── Stats tab renderer ────────────────────────────────────────────────────────

async function renderStatsTab() {
  const stats = await loadStats();

  // ── Summary cards ──────────────────────────────────────────────────────────
  document.getElementById("stat-total-patterns").textContent = stats.total_patterns.toLocaleString();
  document.getElementById("stat-total-scans").textContent    = stats.total_scans.toLocaleString();

  const cats = Object.entries(stats.by_category).sort((a, b) => b[1] - a[1]);
  document.getElementById("stat-top-category").textContent   = cats.length ? cats[0][0] : "—";
  document.getElementById("stat-since").textContent          = formatDate(stats.first_scan);

  // ── Category bar chart ──────────────────────────────────────────────────────
  const catContainer = document.getElementById("chart-categories");
  catContainer.innerHTML = "";

  if (cats.length === 0) {
    catContainer.innerHTML = `<p style="font-size:11px;color:var(--text-muted);text-align:center;padding:8px 0;">No data yet — run a scan first.</p>`;
  } else {
    const maxCount = cats[0][1];
    cats.slice(0, 7).forEach(([cat, count]) => {
      const pct = maxCount > 0 ? (count / maxCount) * 100 : 0;
      const row = document.createElement("div");
      row.className = "bar-row";
      row.innerHTML = `
        <span class="bar-label" title="${esc(cat)}">${esc(cat)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
        <span class="bar-count">${count}</span>
      `;
      catContainer.appendChild(row);
    });
  }

  // ── Daily sparkline (last 7 days) ───────────────────────────────────────────
  const days    = lastNDays(7);
  const counts  = days.map(d => stats.daily[d] || 0);
  const maxDay  = Math.max(...counts, 1);
  const canvas  = document.getElementById("chart-daily");
  const ctx     = canvas.getContext("2d");
  const W       = canvas.offsetWidth || 330;
  const H       = 80;
  canvas.width  = W;
  canvas.height = H;
  ctx.clearRect(0, 0, W, H);

  const barW   = Math.floor((W - 24) / 7);
  const gap    = 4;

  counts.forEach((count, i) => {
    const barH  = count > 0 ? Math.max(4, Math.round((count / maxDay) * (H - 24))) : 2;
    const x     = i * (barW + gap) + 2;
    const y     = H - barH - 16;

    // Bar
    const grad = ctx.createLinearGradient(0, y, 0, H - 16);
    grad.addColorStop(0, "#6366f1");
    grad.addColorStop(1, "#a855f7");
    ctx.fillStyle = count > 0 ? grad : "rgba(255,255,255,0.05)";
    ctx.beginPath();
    ctx.roundRect(x, y, barW, barH, 3);
    ctx.fill();

    // Count label above bar
    if (count > 0) {
      ctx.fillStyle = "#94a3b8";
      ctx.font = "9px system-ui";
      ctx.textAlign = "center";
      ctx.fillText(count, x + barW / 2, y - 3);
    }

    // Day label below
    const label = new Date(days[i] + "T12:00:00").toLocaleDateString("en-US", { weekday: "short" });
    ctx.fillStyle = "#64748b";
    ctx.font = "9px system-ui";
    ctx.textAlign = "center";
    ctx.fillText(label, x + barW / 2, H - 2);
  });

  // ── Top sites table ─────────────────────────────────────────────────────────
  const sitesContainer = document.getElementById("chart-sites");
  sitesContainer.innerHTML = "";

  const sites = Object.entries(stats.by_site)
    .sort((a, b) => b[1].patterns - a[1].patterns)
    .slice(0, 6);

  if (sites.length === 0) {
    sitesContainer.innerHTML = `<p style="font-size:11px;color:var(--text-muted);text-align:center;padding:8px 0;">No site data yet.</p>`;
  } else {
    sites.forEach(([hostname, data]) => {
      const row = document.createElement("div");
      row.className = "site-row";
      row.innerHTML = `
        <span class="site-name">${esc(hostname)}</span>
        <span class="site-meta">
          ${data.patterns} pattern${data.patterns !== 1 ? "s" : ""}
          &nbsp;·&nbsp;
          ${formatTime(data.time_spent || 0)}
        </span>
      `;
      sitesContainer.appendChild(row);
    });
  }
}

// ── Component factories ────────────────────────────────────────────────────────

function createPatternCard(item) {
  const card = document.createElement("div");
  card.className = "pattern-card";
  card.innerHTML = `
    <div class="card-meta">
      <span class="badge-danger">${esc(item.category)}</span>
      <span class="confidence-text">${item.confidence}% match</span>
    </div>
    <p class="card-body-text">"${esc(item.text)}"</p>
  `;
  return card;
}

function createStructuralCard(item) {
  const card = document.createElement("div");
  card.className = "pattern-card";
  card.style.borderColor = "rgba(249, 115, 22, 0.3)";
  card.style.background  = "rgba(249, 115, 22, 0.03)";
  card.innerHTML = `
    <div class="card-meta">
      <span class="badge-danger" style="background:rgba(249,115,22,0.15);color:#fdba74;">${esc(item.category)}</span>
      <span class="confidence-text">structural</span>
    </div>
    <p class="card-body-text">${esc(item.text)}</p>
  `;
  return card;
}

function createSectionHeader(label) {
  const div = document.createElement("div");
  div.style.cssText = "font-size:10px;font-weight:700;color:var(--text-muted);text-transform:uppercase;letter-spacing:0.06em;padding:4px 2px 2px;";
  div.textContent = label;
  return div;
}

function createLoadingSpinner(msg) {
  return `<div class="empty-state">
    <div class="loader" style="margin-bottom:12px;width:24px;height:24px;"></div>
    <p class="empty-text">${esc(msg)}</p>
  </div>`;
}

function createEmptyState(icon, msg) {
  return `<div class="empty-state">
    <span class="empty-icon">${icon}</span>
    <p class="empty-text">${esc(msg)}</p>
  </div>`;
}

function createSuccessState(msg) {
  return `<div class="empty-state">
    <span class="empty-icon" style="opacity:1;">🛡️</span>
    <p class="empty-text" style="font-weight:600;color:#fff;">Page Clear</p>
    <p class="empty-text" style="color:var(--text-muted);margin-top:2px;">${esc(msg)}</p>
  </div>`;
}

// ── Markdown renderer ──────────────────────────────────────────────────────────

function parseMarkdownToHTML(md) {
  if (!md) return "";
  return md
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .split("\n")
    .map(line => {
      const l = line.trim();
      if (l.startsWith("### ")) return `<h3>${l.slice(4)}</h3>`;
      if (l.startsWith("## "))  return `<h3 style="color:var(--accent-purple)">${l.slice(3)}</h3>`;
      if (l.startsWith("* ") || l.startsWith("- ")) {
        const body = l.slice(2).replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
        return `<div style="display:flex;gap:6px;padding-left:4px;margin-bottom:3px;"><span>•</span><span>${body}</span></div>`;
      }
      if (l === "") return `<div style="height:4px;"></div>`;
      return `<p style="margin-bottom:4px;">${l.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")}</p>`;
    })
    .join("");
}

// ── Utilities ──────────────────────────────────────────────────────────────────

function esc(str) {
  const d = document.createElement("div");
  d.textContent = str || "";
  return d.innerHTML;
}

function showError(msg) {
  const banner = document.getElementById("global-error-banner");
  if (banner) { banner.textContent = `⚠️ ${msg}`; banner.style.display = "block"; }
}

function hideError() {
  const banner = document.getElementById("global-error-banner");
  if (banner) banner.style.display = "none";
}

function assertNotInternalPage(url) {
  if (url?.startsWith("chrome://") || url?.startsWith("about:") || url?.startsWith("chrome-extension://")) {
    throw new Error("Cannot scan browser internal pages. Navigate to a website first.");
  }
}

async function ensureContentScript(tabId) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, { action: "PING" });
    if (res?.status === "ready") return;
  } catch (_) {}
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  await new Promise(r => setTimeout(r, 300));
}
