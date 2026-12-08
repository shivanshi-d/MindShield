// MindShield Popup — v4.0
// Fully local. All classification runs in-browser (classifier.js,
// terms_classifier.js). No server, no network calls.


document.addEventListener("DOMContentLoaded", () => {
  initTabs();
  initActions();
  checkModelStatus();
});

// ── Model status ───────────────────────────────────────────────────────────────
// Confirms the in-browser model files are present and loadable.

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
    { btn: "nav-tab-scanner",       view: "tab-scanner-view"       },
    { btn: "nav-tab-terms",         view: "tab-terms-view"         },
    { btn: "nav-tab-terms-details", view: "tab-terms-details-view" },
    { btn: "nav-tab-stats",         view: "tab-stats-view"         },
    { btn: "nav-tab-share",         view: "tab-share-view"         }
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
      if (view === "tab-share-view") renderShareTab();
    });
  });
}

// ── Action bindings ────────────────────────────────────────────────────────────

function initActions() {
  document.getElementById("btn-run-scan")?.addEventListener("click", executeDOMScan);
  document.getElementById("btn-run-terms")?.addEventListener("click", () => executeTermsAudit("overview"));
  document.getElementById("btn-run-terms-details")?.addEventListener("click", () => executeTermsAudit("details"));
  document.getElementById("btn-clear-stats")?.addEventListener("click", async () => {
    if (confirm("Clear all MindShield stats? This cannot be undone.")) {
      await clearStats();
      renderStatsTab();
    }
  });
}

// ── Scanner ────────────────────────────────────────────────────────────────────
// Flow: scrape DOM via content.js -> send to background worker -> workerr classifies
// in-browser via classifier.js -> results back to popup -> highlight on page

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
    moreBtn.style.cssText = "width:100%;margin-top:8px;padding:8px;font-size:11px;font-weight:600;border-radius:8px;border:1px solid rgba(255,255,255,0.1);background:transparent;color:var(--ink-mute);cursor:pointer;";
    moreBtn.textContent = "Scroll & scan more";
    moreBtn.addEventListener("click", async () => {
      // Scroll the page down one viewport height, wait for new content, re-scan
      await chrome.tabs.sendMessage(tab.id, { action: "SCROLL_AND_WAIT" });
      executeDOMScan();
    });
    container.appendChild(moreBtn);

  } catch (err) {
    container.innerHTML = createEmptyState("!", "Scan failed.");
    showError(err.message);
  } finally {
    scanBtn.disabled = false;
  }
}

// ── Terms auditor ──────────────────────────────────────────────────────────────
// Fully in-browser. Splits the policy into clauses and classifies each with the
// local CLAUDETTE-trained model (terms_classifier.js). No server, no API key.

// Runs the audit and fills BOTH views, so it does not matter which tab the
// user started from. Either button lands the same results in both places.
async function executeTermsAudit(originTab) {
  const overview = document.getElementById("terms-overview-container");
  const details = document.getElementById("terms-feed-container");
  const buttons = [
    document.getElementById("btn-run-terms"),
    document.getElementById("btn-run-terms-details")
  ].filter(Boolean);

  // Show progress in whichever view the user is looking at.
  const active = originTab === "details" ? details : overview;
  active.innerHTML = createLoadingSpinner("Reading the policy…");
  buttons.forEach(b => b.disabled = true);
  hideError();

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) throw new Error("No active tab found.");
    assertNotInternalPage(tab.url);
    await ensureContentScript(tab.id);

    const scrapeRes = await chrome.tabs.sendMessage(tab.id, { action: "SCRAPE_TERMS_TEXT" });
    if (!scrapeRes?.text || scrapeRes.text.trim().length < 100) {
      const msg = "Not enough policy text on this page. Open a terms of service or privacy policy page, then try again.";
      overview.innerHTML = createEmptyState("§", msg);
      details.innerHTML = createEmptyState("§", msg);
      return;
    }

    active.innerHTML = createLoadingSpinner("Checking clauses…");

    const ready = await loadTermsModel();
    if (!ready) throw new Error("Could not load terms_model_data.json. Check that the file is in the extension folder.");

    const flagged = auditTermsText(scrapeRes.text);

    if (flagged.length === 0) {
      const msg = "No concerning clauses found in this policy.";
      overview.innerHTML = createEmptyState("+", msg);
      details.innerHTML = createEmptyState("+", msg);
      return;
    }

    // Fill both views from the single run.
    LAST_AUDIT = flagged;
    overview.innerHTML = renderAuditOverview(flagged);
    wireCategoryRows(flagged);
    details.innerHTML = flagged.map(renderTermsClauseCard).join("");

  } catch (err) {
    const msg = err.message || "The audit could not finish.";
    active.innerHTML = createEmptyState("!", msg);
    showError(msg);
  } finally {
    buttons.forEach(b => b.disabled = false);
  }
}

// Holds the most recent audit so category rows can expand without re-scanning.
let LAST_AUDIT = [];

// Moves to a tab programmatically, so the overview can link into Details.
function switchToTab(btnId) {
  document.getElementById(btnId)?.click();
}

// ── Audit overview ───────────────────────────────────────────────────────────
// Answers two questions fast: how bad is this, and what kinds of problems does
// it have. The meaning of each kind stays folded away until the user asks.

function renderAuditOverview(flagged) {
  const high = flagged.filter(f => f.severity === 3).length;
  const mid  = flagged.filter(f => f.severity === 2).length;
  const low  = flagged.filter(f => f.severity === 1).length;

  const headline = high > 0
    ? "Affects your legal rights"
    : mid > 0
      ? "Gives the company broad control"
      : "Standard terms, worth knowing";

  // Group flags by category, keeping each group's strongest example.
  const groups = {};
  for (const f of flagged) {
    if (!groups[f.category]) groups[f.category] = [];
    groups[f.category].push(f);
  }
  const ordered = Object.entries(groups).sort((a, b) => {
    const sevA = a[1][0].severity, sevB = b[1][0].severity;
    return sevB - sevA || b[1].length - a[1].length;
  });
  const maxCount = Math.max(...ordered.map(([, items]) => items.length));

  const rows = ordered.map(([category, items], i) => {
    const sev = items[0].severity;
    const pct = maxCount > 0 ? (items.length / maxCount) * 100 : 0;
    return `
      <button class="cat-row" data-cat="${esc(category)}" aria-expanded="false" aria-controls="cat-detail-${i}">
        <span class="cat-chip sev-${sev}"></span>
        <span class="cat-name">${esc(category)}</span>
        <span class="cat-track"><span class="cat-fill sev-${sev}" style="width:${pct}%"></span></span>
        <span class="cat-count">${items.length}</span>
        <span class="cat-caret">+</span>
      </button>
      <div class="cat-detail" id="cat-detail-${i}" hidden></div>
    `;
  }).join("");

  return `
    <div class="verdict-band">
      <p class="verdict-label">Verdict</p>
      <p class="verdict-headline">${esc(headline)}</p>
    </div>

    <div class="ledger">
      <div class="ledger-cell high">
        <p class="ledger-num">${high}</p>
        <p class="ledger-cap">High impact</p>
      </div>
      <div class="ledger-cell mid">
        <p class="ledger-num">${mid}</p>
        <p class="ledger-cap">Notable</p>
      </div>
      <div class="ledger-cell">
        <p class="ledger-num">${low}</p>
        <p class="ledger-cap">Worth knowing</p>
      </div>
    </div>

    <div class="chart-card">
      <p class="chart-title">What was found · tap a bar to read more</p>
      ${rows}
      <button id="btn-goto-details" class="btn-ghost" style="margin-top:10px;">
        See all ${flagged.length} clause${flagged.length === 1 ? "" : "s"}
      </button>
    </div>
  `;
}

// Expand or collapse a category to show what it means and a real example.
function wireCategoryRows(flagged) {
  // Link straight into Details without going via the sidebar.
  document.getElementById("btn-goto-details")
    ?.addEventListener("click", () => switchToTab("nav-tab-terms-details"));

  document.querySelectorAll(".cat-row").forEach(row => {
    row.addEventListener("click", () => {
      const category = row.dataset.cat;
      const panel = document.getElementById(row.getAttribute("aria-controls"));
      const isOpen = row.getAttribute("aria-expanded") === "true";

      if (isOpen) {
        row.setAttribute("aria-expanded", "false");
        row.querySelector(".cat-caret").textContent = "+";
        panel.hidden = true;
        return;
      }

      const items = flagged.filter(f => f.category === category);
      const top = items[0];
      const extra = items.length - 1;

      panel.innerHTML = `
        <p class="cat-detail-label">What this means</p>
        <p class="cat-detail-text">${esc(top.explanation)}</p>
        <p class="cat-detail-label">From this policy</p>
        <p class="cat-detail-quote">${esc(top.text)}</p>
        ${extra > 0 ? `<p class="cat-detail-more">${extra} more clause${extra === 1 ? "" : "s"} like this in Details</p>` : ""}
      `;
      row.setAttribute("aria-expanded", "true");
      row.querySelector(".cat-caret").textContent = "−";
      panel.hidden = false;
    });
  });
}

// One flagged clause. The left rail weight encodes severity; the clause text
// itself is the largest type on the card.
function renderTermsClauseCard(clause) {
  const safeText = esc(clause.text);
  const safeCat = esc(clause.category);
  const safeExp = esc(clause.explanation);
  const sev = clause.severity || 1;
  const sevLabel = esc(clause.severityLabel || "");
  return `
    <div class="pattern-card sev-${sev}">
      <div class="card-meta">
        <span class="badge-danger">${safeCat}</span>
        <span class="confidence-text"><span class="sev-tag">${sevLabel}</span> / ${clause.confidence}%</span>
      </div>
      <p class="card-body-text">${safeExp}</p>
      <p class="clause-quote">${safeText}</p>
    </div>
  `;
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
    catContainer.innerHTML = `<p style="font-size:11px;color:var(--ink-mute);text-align:center;padding:8px 0;">No data yet — run a scan first.</p>`;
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

  // ── Daily chart (last 7 days) ───────────────────────────────────────────────
  const days    = lastNDays(7);
  const counts  = days.map(d => stats.daily[d] || 0);
  const maxDay  = Math.max(...counts, 1);
  const canvas  = document.getElementById("chart-daily");
  const ctx     = canvas.getContext("2d");

  // Render at device pixel ratio so bars and text stay crisp on high-DPI
  // screens. The canvas bitmap is sized in real pixels; we scale the drawing
  // context back down so all coordinates below are in CSS pixels.
  const dpr     = window.devicePixelRatio || 1;
  const cssW    = canvas.offsetWidth || 330;
  const cssH    = 96;                         // taller: room for top labels
  canvas.width  = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  canvas.style.height = cssH + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  // Vertical layout: reserve space top (count label) and bottom (day label)
  // so neither can clip regardless of bar height.
  const padTop    = 16;                       // count sits here
  const padBottom = 18;                       // day label sits here
  const plotH     = cssH - padTop - padBottom;
  const baseline  = cssH - padBottom;

  // Horizontal layout: 7 slots that exactly fill the width, bar centered in each.
  const n        = 7;
  const slotW    = cssW / n;
  const barW     = Math.min(34, slotW * 0.6);

  counts.forEach((count, i) => {
    const cx    = i * slotW + slotW / 2;       // slot center
    const x     = cx - barW / 2;
    const barH  = count > 0 ? Math.max(3, Math.round((count / maxDay) * plotH)) : 2;
    const y     = baseline - barH;

    ctx.fillStyle = count > 0 ? "#7B2E42" : "rgba(43,33,24,0.08)";
    ctx.fillRect(x, y, barW, barH);

    if (count > 0) {
      ctx.fillStyle = "#6B5F55";
      ctx.font = "10px 'Roboto Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(count, cx, y - 5);
    }

    const label = new Date(days[i] + "T12:00:00").toLocaleDateString("en-US", { weekday: "short" });
    ctx.fillStyle = "#9A8F85";
    ctx.font = "10px 'Roboto Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText(label, cx, cssH - 5);
  });

  // ── Top sites table ─────────────────────────────────────────────────────────
  const sitesContainer = document.getElementById("chart-sites");
  sitesContainer.innerHTML = "";

  const sites = Object.entries(stats.by_site)
    .sort((a, b) => b[1].patterns - a[1].patterns)
    .slice(0, 6);

  if (sites.length === 0) {
    sitesContainer.innerHTML = `<p style="font-size:11px;color:var(--ink-mute);text-align:center;padding:8px 0;">No site data yet.</p>`;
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

// ── Share with Parent tab ─────────────────────────────────────────────────────
// Step 1: no code yet -> offer to create one.
// Step 2: code exists -> show it, show EXACTLY what would be sent, and send
//         only when the student presses "Approve and send".

async function renderShareTab(message) {
  const box  = document.getElementById("share-container");
  const code = await getPairingCode();

  if (!code) {
    box.innerHTML = `
      <div class="stat-card">
        <p class="card-body-text">To share with a parent, create a pairing code and give it to them.
        The code links your extension to their page. It contains no name or email.</p>
      </div>
      <button id="btn-create-pairing" class="btn-primary">Create a pairing code</button>
      ${message ? `<p class="card-body-text">${esc(message)}</p>` : ""}
    `;
    document.getElementById("btn-create-pairing").addEventListener("click", async e => {
      e.target.disabled = true;
      const res = await createPairing();
      renderShareTab(res.ok ? "" : res.error);
    });
    return;
  }

  const stats = await loadStats();
  const pick  = mostSevereCategory(stats);

  let shareSection;
  if (!pick) {
    shareSection = createEmptyState("◇",
      `No dark patterns recorded in the last ${SHARE_PERIOD_DAYS} days. Nothing to share.`);
  } else {
    const payload = buildSharePayload(code, pick);
    shareSection = `
      <div class="pattern-card sev-2">
        <p class="stat-label">This is exactly what will be sent</p>
        <div class="site-row"><span class="site-name">Pairing code</span><span class="site-meta">${esc(payload.code)}</span></div>
        <div class="site-row"><span class="site-name">Category</span><span class="site-meta">${esc(payload.category)}</span></div>
        <div class="site-row"><span class="site-name">Dates</span><span class="site-meta">${esc(formatDate(payload.period_start + "T12:00:00"))} – ${esc(formatDate(payload.period_end + "T12:00:00"))}</span></div>
        <p class="card-body-text" style="margin-top:8px;">Not sent: which sites, what was on them, how many times, or when during the day.</p>
      </div>
      <button id="btn-send-share" class="btn-primary">Approve and send</button>
    `;
  }

  box.innerHTML = `
    <div class="stat-card">
      <p class="stat-label">Your pairing code</p>
      <p class="stat-value" style="letter-spacing:0.12em;">${esc(code)}</p>
    </div>
    ${shareSection}
    ${message ? `<p class="card-body-text">${esc(message)}</p>` : ""}
    <button id="btn-unpair" class="btn-ghost">Remove pairing code from this browser</button>
  `;

  document.getElementById("btn-send-share")?.addEventListener("click", async e => {
    e.target.disabled = true;
    const res = await sendShare(buildSharePayload(code, pick));
    renderShareTab(res.ok ? "Sent." : (res.body.error || "Sending failed."));
  });

  document.getElementById("btn-unpair").addEventListener("click", async () => {
    if (confirm("Remove the pairing code from this browser? Your parent's page will stop getting new shares.")) {
      await forgetPairingCode();
      renderShareTab();
    }
  });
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
  card.className = "pattern-card sev-2";
  card.innerHTML = `
    <div class="card-meta">
      <span class="badge-danger" style="color:#B4703A;">${esc(item.category)}</span>
      <span class="confidence-text">structural</span>
    </div>
    <p class="card-body-text">${esc(item.text)}</p>
  `;
  return card;
}

function createSectionHeader(label) {
  const div = document.createElement("div");
  div.style.cssText = "font-size:10px;font-weight:700;color:var(--ink-mute);text-transform:uppercase;letter-spacing:0.06em;padding:4px 2px 2px;";
  div.textContent = label;
  return div;
}

function createLoadingSpinner(msg) {
  return `<div class="empty-state">
    <div class="loader" style="margin-bottom:12px;width:22px;height:22px;border-color:rgba(123,46,66,0.25);border-top-color:#7B2E42;"></div>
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
    <span class="empty-icon" style="opacity:1;">◇</span>
    <p class="empty-text" style="font-weight:600;color:#fff;">Page Clear</p>
    <p class="empty-text" style="color:var(--ink-mute);margin-top:2px;">${esc(msg)}</p>
  </div>`;
}

// ── Utilities ──────────────────────────────────────────────────────────────────

function esc(str) {
  const d = document.createElement("div");
  d.textContent = str || "";
  return d.innerHTML;
}

function showError(msg) {
  const banner = document.getElementById("global-error-banner");
  if (banner) { banner.textContent = msg; banner.style.display = "block"; }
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
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  } catch (_) {
    throw new Error("This page does not allow scanning. Some sites block extensions for security. Try another page.");
  }
  await new Promise(r => setTimeout(r, 300));
}