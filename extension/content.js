// MindShield Content Script
// Injected on demand by the popup (not auto-run on every page).
// Responsibilities: DOM scraping, element highlighting, element hiding,
//                  T&C extraction, and structural dark pattern analysis.

"use strict";

// Idempotency guard: the popup may inject this script more than once in a
// session. Without this, re-running would redeclare consts and stack duplicate
// message listeners. Bail if we're already present.
if (window.__mindshieldContentLoaded) {
  console.log("[MindShield] content script already active, skipping re-init");
} else {
  window.__mindshieldContentLoaded = true;

const MINDSHIELD_HIGHLIGHT_CLASS = "mindshield-flagged";
const MINDSHIELD_STRUCT_CLASS    = "mindshield-structural";
const MINDSHIELD_STYLE_ID        = "mindshield-injected-styles";

// ── Style injection ────────────────────────────────────────────────────────────

function injectStyles() {
  if (document.getElementById(MINDSHIELD_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MINDSHIELD_STYLE_ID;
  style.textContent = `
    .${MINDSHIELD_HIGHLIGHT_CLASS} {
      outline: 2px solid #F43F5E !important;
      outline-offset: 2px;
      background-color: rgba(244, 63, 94, 0.08) !important;
      position: relative;
      transition: outline-color 0.3s ease;
    }
    .${MINDSHIELD_HIGHLIGHT_CLASS}::after {
      content: attr(data-mindshield-label);
      position: absolute;
      top: -22px;
      left: 0;
      background: #F43F5E;
      color: #fff;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 4px;
      white-space: nowrap;
      z-index: 999999;
      font-family: system-ui, sans-serif;
      pointer-events: none;
    }
    .${MINDSHIELD_STRUCT_CLASS} {
      outline: 2px solid #F97316 !important;
      outline-offset: 2px;
      background-color: rgba(249, 115, 22, 0.08) !important;
      position: relative;
    }
    .${MINDSHIELD_STRUCT_CLASS}::after {
      content: attr(data-mindshield-label);
      position: absolute;
      top: -22px;
      left: 0;
      background: #F97316;
      color: #fff;
      font-size: 10px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 4px;
      white-space: nowrap;
      z-index: 999999;
      font-family: system-ui, sans-serif;
      pointer-events: none;
    }
  `;
  document.head.appendChild(style);
}

// ── DOM stability detection ────────────────────────────────────────────────────
//
// Most modern sites (React, Vue, Angular, Instagram, Twitter, etc.) render
// content dynamically after document_idle fires. We watch the DOM for changes
// and only scrape once it has been stable for a set period.
//
// How it works:
//   1. A MutationObserver watches for any DOM additions or changes
//   2. Every time a change fires, we reset a timer
//   3. Once the timer completes without any new changes, the DOM is "stable"
//   4. We then proceed to scrape

function waitForDOMStable(timeoutMs = 3000, stableMs = 600) {
  return new Promise(resolve => {
    // Track how many mutations have fired
    let mutationCount = 0;
    let lastMutationCount = 0;
    let checkInterval = null;
    let totalTimer = null;

    const observer = new MutationObserver(() => {
      mutationCount++;
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: false,
      characterData: false
    });

    // Check every stableMs whether mutations have stopped
    // If count hasn't changed since last check, DOM is stable enough
    // This avoids the reset-timer problem on continuously-updating pages
    checkInterval = setInterval(() => {
      if (mutationCount === lastMutationCount) {
        // No new mutations — stable enough to proceed
        cleanup();
        resolve();
      }
      lastMutationCount = mutationCount;
    }, stableMs);

    // Hard timeout — always proceed eventually
    totalTimer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);

    function cleanup() {
      observer.disconnect();
      clearInterval(checkInterval);
      clearTimeout(totalTimer);
    }
  });
}

// ── Text DOM scraping ──────────────────────────────────────────────────────────

async function scrapeInteractiveDOM() {
  console.log("[MindShield] scrapeInteractiveDOM called");

  // Strategy 1: viewport-aware scraping
  // Instead of traversing the full DOM tree (which fails on React/Vue/Instagram
  // because elements have obfuscated class names and empty wrappers),
  // we extract only text from elements that are VISIBLE on screen right now.
  // getBoundingClientRect() tells us exactly where each element is on screen —
  // if it's within the viewport bounds, the user can actually see it,
  // which means it's real rendered content regardless of how it was built.

  const viewportWidth  = window.innerWidth;
  const viewportHeight = window.innerHeight;

  const SELECTORS = "p, span, div, button, h1, h2, h3, h4, a, label, li, " +
                    "td, th, figcaption, blockquote, summary, article, section, " +
                    "[role='button'], [role='article'], [role='text'], " +
                    "header, footer, aside, nav";

  const elements = [];
  const seen     = new Set();
  let   idx      = 0;

  // We also do a second pass using TreeWalker to catch text nodes
  // inside deeply nested custom elements that querySelectorAll might miss
  function isInViewport(el) {
    const r = el.getBoundingClientRect();
    return (
      r.width  > 0 &&
      r.height > 0 &&
      r.top    < viewportHeight &&
      r.bottom > 0 &&
      r.left   < viewportWidth &&
      r.right  > 0
    );
  }

  function tryAdd(el) {
    // Skip elements with too many direct children — pure layout wrappers
    if (el.children.length > 5) return;

    const text = (el.innerText || el.textContent || "").trim();
    if (!text || text.length < 8 || text.length > 600) return;
    if (seen.has(text)) return;

    // Only include elements visible on screen
    if (!isInViewport(el)) return;

    seen.add(text);

    let selectorPath = "";
    try { selectorPath = buildSelectorPath(el); } catch (_) {}

    elements.push({
      id: `ms_${idx++}`,
      text,
      tag: el.tagName.toLowerCase(),
      selector: selectorPath
    });
  }

  // Pass 1: standard selector sweep
  document.querySelectorAll(SELECTORS).forEach(tryAdd);

  // Pass 2: TreeWalker catches text inside shadow-like nested structures
  // that querySelector can miss on heavily JS-rendered pages
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_ELEMENT,
    {
      acceptNode(node) {
        // Skip script/style/svg/hidden elements
        const tag = node.tagName?.toLowerCase();
        if (["script","style","svg","path","meta","link","head"].includes(tag)) {
          return NodeFilter.FILTER_REJECT;
        }
        const style = window.getComputedStyle(node);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      }
    }
  );

  while (walker.nextNode()) {
    tryAdd(walker.currentNode);
  }

  console.log("[MindShield] scraped", elements.length, "visible elements");
  return elements;
}

function buildSelectorPath(el) {
  if (el.id) return `#${CSS.escape(el.id)}`;
  const parts = [];
  let current = el;
  while (current && current !== document.body && parts.length < 5) {
    let seg = current.tagName.toLowerCase();
    if (current.id) { parts.unshift(`#${CSS.escape(current.id)}`); break; }
    if (current.className && typeof current.className === "string") {
      const cls = current.className.trim().split(/\s+/).find(c => !c.startsWith("mindshield"));
      if (cls) seg += `.${CSS.escape(cls)}`;
    }
    const parent = current.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter(c => c.tagName === current.tagName);
      if (siblings.length > 1) seg += `:nth-of-type(${siblings.indexOf(current) + 1})`;
    }
    parts.unshift(seg);
    current = current.parentElement;
  }
  return parts.join(" > ");
}

// ── Structural dark pattern analysis ──────────────────────────────────────────
//
// Detects manipulation that has no text signal — purely visual/structural tricks.
// Each check returns an array of findings: { element, category, explanation }.

async function runStructuralAnalysis() {
  console.log("[MindShield] runStructuralAnalysis called");
  const findings = [];

  findings.push(...detectPreCheckedBoxes());
  findings.push(...detectVisualAsymmetry());
  findings.push(...detectAutoplayMedia());
  findings.push(...detectInfiniteScroll());
  findings.push(...detectCookieBannerMisdirection());

  return findings;
}

// ── Check 1: Pre-checked opt-in checkboxes ─────────────────────────────────────
//
// A checkbox that is checked by default and whose label mentions
// marketing, offers, newsletters, or third-party sharing.
// The user has to actively uncheck it to opt out — classic preselection.

function detectPreCheckedBoxes() {
  const findings = [];
  const OPT_IN_KEYWORDS = [
    "newsletter", "marketing", "offers", "promotions", "updates",
    "third party", "third-party", "partners", "special deals",
    "news", "subscribe", "opt in", "opt-in", "commercial"
  ];

  document.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    if (!cb.checked) return;

    // Find associated label text
    let labelText = "";
    if (cb.id) {
      const label = document.querySelector(`label[for="${CSS.escape(cb.id)}"]`);
      if (label) labelText = label.innerText || label.textContent || "";
    }
    if (!labelText && cb.closest("label")) {
      labelText = cb.closest("label").innerText || "";
    }
    if (!labelText) {
      // Check sibling text nodes
      const parent = cb.parentElement;
      if (parent) labelText = parent.innerText || parent.textContent || "";
    }

    const lower = labelText.toLowerCase();
    const isOptIn = OPT_IN_KEYWORDS.some(kw => lower.includes(kw));
    if (!isOptIn) return;

    findings.push({
      element: cb,
      category: "Preselection",
      explanation: `Pre-checked opt-in: "${labelText.trim().slice(0, 80)}"`
    });
  });

  return findings;
}

// ── Check 2: Visual asymmetry between accept and decline ──────────────────────
//
// When a page presents two choices (accept/decline, yes/no, agree/cancel),
// it sometimes makes one significantly larger, more colorful, or more prominent.
// We compare button pairs and flag when the size ratio exceeds 3:1
// or when one button has no visible border/background (styled as plain text).

function detectVisualAsymmetry() {
  const findings = [];

  const ACCEPT_WORDS  = ["accept", "agree", "allow", "enable", "yes", "ok", "confirm", "continue", "subscribe", "sign up"];
  const DECLINE_WORDS = ["decline", "reject", "deny", "no", "cancel", "refuse", "skip", "not now", "maybe later", "no thanks"];

  // Collect all clickable elements with text
  const clickables = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"]'));

  const accepts  = clickables.filter(el => {
    const t = (el.innerText || el.value || el.textContent || "").toLowerCase().trim();
    return ACCEPT_WORDS.some(w => t.includes(w));
  });

  const declines = clickables.filter(el => {
    const t = (el.innerText || el.value || el.textContent || "").toLowerCase().trim();
    return DECLINE_WORDS.some(w => t.includes(w));
  });

  // Only analyse when both sides are present on the page
  if (accepts.length === 0 || declines.length === 0) return findings;

  accepts.forEach(acceptEl => {
    const acceptRect = acceptEl.getBoundingClientRect();
    if (acceptRect.width === 0) return; // not visible

    // Find the closest decline element (by DOM proximity)
    let closestDecline = null;
    let closestDist = Infinity;
    declines.forEach(decEl => {
      const decRect = decEl.getBoundingClientRect();
      if (decRect.width === 0) return;
      const dist = Math.abs(acceptRect.top - decRect.top) + Math.abs(acceptRect.left - decRect.left);
      if (dist < closestDist) { closestDist = dist; closestDecline = decEl; }
    });

    if (!closestDecline || closestDist > 600) return; // too far apart to be a pair

    const acceptArea  = acceptRect.width * acceptRect.height;
    const declineRect = closestDecline.getBoundingClientRect();
    const declineArea = declineRect.width * declineRect.height;

    if (declineArea === 0) return;
    const ratio = acceptArea / declineArea;

    // Flag if accept button is more than 3x larger than decline
    if (ratio >= 3) {
      findings.push({
        element: closestDecline,
        category: "Misdirection",
        explanation: `Visual asymmetry: accept button is ${ratio.toFixed(1)}x larger than decline option`
      });
    }

    // Flag if decline has no background and no border (invisible styling)
    const decStyle = window.getComputedStyle(closestDecline);
    const hasBg = decStyle.backgroundColor !== "rgba(0, 0, 0, 0)" && decStyle.backgroundColor !== "transparent";
    const hasBorder = decStyle.borderWidth !== "0px" && decStyle.borderColor !== "transparent";
    const hasUnderline = decStyle.textDecoration.includes("underline");

    if (!hasBg && !hasBorder && !hasUnderline) {
      findings.push({
        element: closestDecline,
        category: "Misdirection",
        explanation: `Hidden decline: reject option has no background, border, or underline — styled to be invisible`
      });
    }
  });

  return findings;
}

// ── Check 3: Autoplaying media ─────────────────────────────────────────────────
//
// Videos or audio that play automatically without user interaction
// hijack attention and can be used to pressure users.
// We only flag autoplay WITHOUT muted — muted autoplay is less manipulative.

function detectAutoplayMedia() {
  const findings = [];

  document.querySelectorAll("video[autoplay], audio[autoplay]").forEach(media => {
    const isMuted = media.muted || media.volume === 0;
    if (isMuted) return; // muted autoplay is annoying but not manipulative

    findings.push({
      element: media,
      category: "Forced Action",
      explanation: `Autoplaying ${media.tagName.toLowerCase()} with sound — plays without user consent`
    });
  });

  return findings;
}

// ── Check 4: Infinite scroll detection ────────────────────────────────────────
//
// A page with no pagination, no "load more" button, a very long scrollable
// body, and a feed-like structure is likely using infinite scroll.
// We flag the main content area, not a specific element.

function detectInfiniteScroll() {
  const findings = [];

  // Only flag if the page is very long (4x the viewport height)
  const pageHeight = document.documentElement.scrollHeight;
  const viewHeight = window.innerHeight;
  if (pageHeight < viewHeight * 4) return findings;

  // Check for pagination signals — if any exist, it's not infinite scroll
  const PAGINATION_SELECTORS = [
    '[aria-label*="pagination"]', '[class*="pagination"]', '[class*="pager"]',
    'a[href*="page="]', 'a[href*="/page/"]', '[rel="next"]',
    'button[aria-label*="next"]', '.next-page', '#next-page',
    '[class*="load-more"]', '[class*="loadmore"]', 'button[class*="more"]'
  ].join(", ");

  const hasPagination = document.querySelector(PAGINATION_SELECTORS);
  if (hasPagination) return findings;

  // Check for a repeating feed-like structure (many sibling elements of same type)
  const FEED_SELECTORS = [
    'article', '[role="article"]', '[class*="feed-item"]',
    '[class*="post-item"]', '[class*="card"]', '[class*="tweet"]',
    '[data-testid*="tweet"]', '[class*="story"]'
  ];

  for (const sel of FEED_SELECTORS) {
    const items = document.querySelectorAll(sel);
    if (items.length >= 10) {
      // Flag the body/main element, not a specific item
      const main = document.querySelector("main, [role='main'], #main, .main") || document.body;
      findings.push({
        element: main,
        category: "Obstruction",
        explanation: `Infinite scroll detected — no pagination found, ${items.length} feed items present with no stopping point`
      });
      break;
    }
  }

  return findings;
}

// ── Check 5: Cookie banner misdirection ───────────────────────────────────────
//
// Cookie banners that make "Accept All" visually prominent and
// "Reject" or "Manage" options hard to find or visually suppressed.

function detectCookieBannerMisdirection() {
  const findings = [];

  // Find likely cookie banner containers
  const COOKIE_SELECTORS = [
    '[id*="cookie"]', '[class*="cookie"]', '[id*="consent"]',
    '[class*="consent"]', '[id*="gdpr"]', '[class*="gdpr"]',
    '[aria-label*="cookie"]', '[role="dialog"]'
  ].join(", ");

  const banners = document.querySelectorAll(COOKIE_SELECTORS);
  if (banners.length === 0) return findings;

  banners.forEach(banner => {
    const buttons = Array.from(banner.querySelectorAll('button, a, [role="button"]'));
    if (buttons.length < 2) return;

    const ACCEPT_WORDS  = ["accept", "agree", "allow", "ok", "yes"];
    const REJECT_WORDS  = ["reject", "decline", "refuse", "necessary only", "manage", "settings", "no"];

    const acceptBtns  = buttons.filter(b => ACCEPT_WORDS.some(w => (b.innerText || "").toLowerCase().includes(w)));
    const rejectBtns  = buttons.filter(b => REJECT_WORDS.some(w => (b.innerText || "").toLowerCase().includes(w)));

    if (acceptBtns.length === 0 || rejectBtns.length === 0) return;

    acceptBtns.forEach(acceptBtn => {
      const acceptRect = acceptBtn.getBoundingClientRect();
      if (acceptRect.width === 0) return;

      rejectBtns.forEach(rejectBtn => {
        const rejectRect = rejectBtn.getBoundingClientRect();
        if (rejectRect.width === 0) return;

        const acceptArea = acceptRect.width * acceptRect.height;
        const rejectArea = rejectRect.width * rejectRect.height;

        if (rejectArea === 0) return;
        const ratio = acceptArea / rejectArea;

        if (ratio >= 2) {
          findings.push({
            element: rejectBtn,
            category: "Misdirection",
            explanation: `Cookie banner misdirection: "Accept" button is ${ratio.toFixed(1)}x larger than reject option`
          });
        }

        // Check colour contrast difference — accept is colourful, reject is grey
        const acceptStyle = window.getComputedStyle(acceptBtn);
        const rejectStyle = window.getComputedStyle(rejectBtn);

        const acceptHasBg = acceptStyle.backgroundColor !== "rgba(0, 0, 0, 0)";
        const rejectHasBg = rejectStyle.backgroundColor !== "rgba(0, 0, 0, 0)";

        if (acceptHasBg && !rejectHasBg) {
          findings.push({
            element: rejectBtn,
            category: "Misdirection",
            explanation: `Cookie banner misdirection: accept button has colored background, reject does not`
          });
        }
      });
    });
  });

  return findings;
}

// ── Highlighting ───────────────────────────────────────────────────────────────

function highlightElements(targets) {
  injectStyles();
  targets.forEach(target => {
    const text = target.text?.trim();
    if (!text) return;

    if (target.selector) {
      try {
        const el = document.querySelector(target.selector);
        if (el) {
          el.classList.add(MINDSHIELD_HIGHLIGHT_CLASS);
          el.setAttribute("data-mindshield-label", target.category || "Dark Pattern");
          return;
        }
      } catch (_) {}
    }

    const candidates = document.querySelectorAll("p, span, div, button, h1, h2, h3, h4, a, label, li");
    for (const el of candidates) {
      const elText = (el.innerText || el.textContent || "").trim();
      if (elText === text || elText.includes(text) || text.includes(elText)) {
        el.classList.add(MINDSHIELD_HIGHLIGHT_CLASS);
        el.setAttribute("data-mindshield-label", target.category || "Dark Pattern");
        break;
      }
    }
  });
}

function highlightStructural(findings) {
  injectStyles();
  findings.forEach(({ element, category, explanation }) => {
    if (!element) return;
    element.classList.add(MINDSHIELD_STRUCT_CLASS);
    element.setAttribute("data-mindshield-label", category);
    element.setAttribute("data-mindshield-explanation", explanation);
  });
}

function purgeHighlightedElements() {
  document.querySelectorAll(`.${MINDSHIELD_HIGHLIGHT_CLASS}, .${MINDSHIELD_STRUCT_CLASS}`).forEach(el => {
    el.style.display = "none";
  });
}

// ── Terms / Privacy text extraction ───────────────────────────────────────────

function scrapeTermsText() {
  const SELECTORS = "p, li, h1, h2, h3, h4, section, article, td, blockquote";
  const BOILERPLATE = [
    "click to agree", "by clicking accept", "agree and continue",
    "accept all cookies", "continue without accepting", "use of cookies",
    "cookie settings", "click here", "this website uses cookies"
  ];

  const blocks = [];
  document.querySelectorAll(SELECTORS).forEach(el => {
    if (el.closest("nav, footer, header, button")) return;
    const txt = el.innerText?.trim();
    if (!txt || txt.length < 25) return;
    if (BOILERPLATE.some(p => txt.toLowerCase().includes(p))) return;
    blocks.push(txt);
  });

  let joined = blocks.join("\n\n");
  if (joined.length < 150) joined = document.body.innerText || "";
  return joined.substring(0, 25000);
}

// ── Message router ─────────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  try {
    switch (message.action) {
      case "PING":
        console.log("[MindShield] PING received");
        sendResponse({ status: "ready" });
        break;

      case "SCRAPE_INTERACTIVE_DOM":
        console.log("[MindShield] SCRAPE_INTERACTIVE_DOM received");
        scrapeInteractiveDOM().then(elements => {
          console.log("[MindShield] scraped elements:", elements.length);
          sendResponse({ elements });
        });
        return true;

      case "RUN_STRUCTURAL_ANALYSIS":
        console.log("[MindShield] RUN_STRUCTURAL_ANALYSIS received");
        runStructuralAnalysis().then(findings => {
          highlightStructural(findings);
          const summary = findings.map(f => ({
            category: f.category,
            explanation: f.explanation,
            tag: f.element?.tagName?.toLowerCase() || "unknown"
          }));
          sendResponse({ findings: summary });
        });
        return true;

      case "HIGHLIGHT_ANOMALOUS_TARGETS":
        highlightElements(message.targets || []);
        sendResponse({ success: true });
        break;

      case "EXECUTE_DOM_PURGE":
        purgeHighlightedElements();
        sendResponse({ success: true });
        break;

      case "SCRAPE_TERMS_TEXT":
        sendResponse({ text: scrapeTermsText() });
        break;

      case "SCROLL_AND_WAIT":
        // Scroll down one viewport height to trigger lazy loading,
        // then wait 1.5s for new content to render before resolving
        window.scrollBy({ top: window.innerHeight, behavior: "smooth" });
        setTimeout(() => sendResponse({ done: true }), 1500);
        return true;

      default:
        sendResponse({ error: "Unknown action" });
    }
  } catch (err) {
    sendResponse({ error: err.message });
  }
  return true;
});

} // end __mindshieldContentLoaded guard