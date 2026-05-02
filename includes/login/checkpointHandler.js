"use strict";

/**
 * ZAO Checkpoint Handler
 * ======================
 * Detects and resolves Facebook's "We detected automated behaviour"
 * checkpoint (ID 601051028565049) automatically via HTTP.
 *
 * Flow:
 *  1. Detect a checkpoint redirect in a cookie-validation or login response.
 *  2. Classify the checkpoint — automated-behaviour (resolvable) vs.
 *     account suspension (not resolvable, must not attempt to dismiss).
 *  3. If resolvable, submit the dismissal form via mbasic.facebook.com
 *     (simpler HTML than the full site) using the account's cookies.
 *  4. After dismissal, immediately advance to the next tier so the
 *     now-flagged account gets a rest before being reused.
 *  5. If no further tier is available, stay on the current one.
 *
 * The XPath the user provided:
 *   //*[@id="scrollview"]/div[1]/div[1]/div[2]/div[1]/div[1]/div[1]/div[1]
 *   /div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[3]/div[1]
 * maps to the "This was me" / "Approve" action element on the checkpoint page.
 * On mbasic.facebook.com this element surfaces as a plain HTML form button,
 * so we match it by text content and form action rather than a structural
 * CSS path (which would differ between the desktop and mobile renderers).
 */

const axios   = require("axios");
const cheerio = require("cheerio");
const path    = require("path");
const fs      = require("fs-extra");

// ── Constants ─────────────────────────────────────────────────────────────
const CHECKPOINT_ID  = "601051028565049";
const CHECKPOINT_URL = `https://www.facebook.com/checkpoint/${CHECKPOINT_ID}/`;
const MBASIC_URL     = `https://mbasic.facebook.com/checkpoint/${CHECKPOINT_ID}/`;

// Keywords that confirm the checkpoint is "automated behaviour" (resolvable)
const AUTOMATED_SIGNALS = [
  "automated behavior",
  "automated behaviour",
  "unusual activity",
  "we noticed",
  "secure your account",
  "was this you",
  "this was me",
  "recognize this",
  "confirm your identity",
  "it was me",
  "approve",
  CHECKPOINT_ID,
];

// Keywords that indicate a permanent suspension — do NOT attempt to dismiss
const SUSPENSION_SIGNALS = [
  "disabled",
  "suspended",
  "violated",
  "permanently",
  "community standards",
  "authenticity",
  "fake",
  "impersonation",
];

// How long (ms) to cool down a tier that hit a checkpoint before trusting it again
const TIER_CHECKPOINT_COOLDOWN_MS = 45 * 60 * 1000;  // 45 minutes

// Per-tier checkpoint timestamps so we avoid re-trying a flagged account too soon
const _tierCheckpointTs = {};  // { 1: timestamp, 2: timestamp, 3: timestamp }

// History ring — keeps last 50 checkpoint events for the panel UI
const MAX_HISTORY = 50;
const _history = [];

function _recordEvent(tier, type, outcome, detail) {
  const entry = {
    id:      Date.now() + "_" + tier,
    tier,
    type,      // "automated" | "suspension" | "unknown"
    outcome,   // "resolved_switched" | "resolved_stayed" | "suspension" | "failed"
    detail:    detail || "",
    ts:        new Date().toISOString(),
    tsMs:      Date.now(),
  };
  _history.unshift(entry);
  if (_history.length > MAX_HISTORY) _history.pop();
  return entry;
}

const LOG_PREFIX = "[ CHECKPOINT ]: ";

function _log(msg) {
  try {
    const logger = global.loggeryuki;
    if (logger) {
      logger.log([
        { message: LOG_PREFIX, color: ["red", "yellow"] },
        { message: msg,        color: "white"            },
      ]);
      return;
    }
  } catch (_) {}
  console.log(LOG_PREFIX + msg);
}

function _notifyAdmins(api, message) {
  if (!api) return;
  try {
    const admins = global.config?.ADMINBOT || [];
    for (const adminID of admins) {
      const id = String(adminID).trim();
      if (!id) continue;
      const p = api.sendMessage(message, id);
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
  } catch (_) {}
}

/**
 * Build a cookie string from an AppState array.
 */
function _appStateToCookieStr(appState) {
  if (!Array.isArray(appState)) return "";
  return appState
    .filter(c => c && c.key && c.value)
    .map(c => `${c.key}=${c.value}`)
    .join("; ");
}

/**
 * Build the standard Facebook browser headers with the given cookies.
 */
function _buildHeaders(cookieStr, userAgent, referer) {
  const UA = userAgent
    || (global.config?.FCAOption?.userAgent)
    || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
  return {
    "cookie":                  cookieStr,
    "user-agent":              UA,
    "accept":                  "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "accept-language":         "en-US,en;q=0.9",
    "upgrade-insecure-requests": "1",
    "sec-fetch-dest":          "document",
    "sec-fetch-mode":          "navigate",
    "sec-fetch-site":          referer ? "same-origin" : "none",
    ...(referer ? { referer } : {}),
  };
}

/**
 * Detect whether a URL or HTML body represents any Facebook checkpoint.
 * Returns the checkpoint ID string if detected, otherwise null.
 */
function detectCheckpointInUrl(url) {
  if (!url) return null;
  const m = url.match(/facebook\.com\/checkpoint\/(\d+)/);
  return m ? m[1] : null;
}

/**
 * Detect a checkpoint in any FCA error message, including:
 *   • URLs containing /checkpoint/
 *   • XPath strings (e.g. //*[@id="scrollview"]/div[1]/...)
 *     which FCA returns when it receives a checkpoint page instead of a
 *     login response and scrapes an element selector out of the page.
 *   • Any string containing the checkpoint ID or the word "checkpoint"
 *
 * Returns the checkpoint ID string if detected, otherwise null.
 */
function detectCheckpointInError(errMsg) {
  if (!errMsg) return null;
  const s = String(errMsg);

  // 1. Standard URL match
  const urlMatch = s.match(/facebook\.com\/checkpoint\/(\d+)/);
  if (urlMatch) return urlMatch[1];

  // 2. Explicit checkpoint ID in error text
  if (s.includes(CHECKPOINT_ID)) return CHECKPOINT_ID;

  // 3. Word "checkpoint" anywhere (FCA may throw CheckpointError)
  if (/checkpoint/i.test(s)) return CHECKPOINT_ID;

  // 4. XPath pattern — FCA scrapes the checkpoint page and returns a
  //    structural selector like //*[@id="scrollview"]/div[1]/...
  //    This is the clearest sign that Facebook returned a checkpoint page
  //    instead of a login response.
  if (/\/\/\*\[@id=/.test(s) || /@id="scrollview"/.test(s)) return CHECKPOINT_ID;

  // 5. Broad: any string that starts with an XPath expression
  if (/^\/\/\*\[/.test(s.trim())) return CHECKPOINT_ID;

  // 6. "Error retrieving userID" — FCA throws this when cookie login succeeds
  //    at the API level but Facebook's page is a checkpoint / location block.
  if (/Error retrieving userID/i.test(s)) return CHECKPOINT_ID;

  // 7. FCA "blocked the login" or "unknown location" messages that indicate
  //    Facebook's security system is blocking the session without a
  //    standalone checkpoint URL.
  if (/blocked.*login|unknown location|security check|verification required/i.test(s)) return CHECKPOINT_ID;

  return null;
}

/**
 * Classify the checkpoint HTML.
 * Returns "automated" | "suspension" | "unknown".
 */
function classifyCheckpoint(html) {
  const lower = html.toLowerCase();
  if (SUSPENSION_SIGNALS.some(s => lower.includes(s))) return "suspension";
  if (AUTOMATED_SIGNALS.some(s => lower.includes(s))) return "automated";
  return "unknown";
}

/**
 * Check if the specific XPath element exists in the HTML, translated to
 * a structural CSS selector on the full-site page.
 *
 * XPath: //*[@id="scrollview"]/div[1]/div[1]/div[2]/div[1]/div[1]/div[1]
 *        /div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[1]/div[1]
 *        /div[1]/div[3]/div[1]
 *
 * We look for the scrollview container first; if it doesn't exist we fall
 * back to content-based detection (mbasic doesn't use scrollview IDs).
 */
function xpathElementExists($) {
  // Structural CSS equivalent of the user's XPath
  const cssPath =
    "#scrollview > div:nth-child(1) > div:nth-child(1) > div:nth-child(2) > " +
    "div:nth-child(1) > div:nth-child(1) > div:nth-child(1) > div:nth-child(1) > " +
    "div:nth-child(1) > div:nth-child(1) > div:nth-child(1) > div:nth-child(1) > " +
    "div:nth-child(1) > div:nth-child(1) > div:nth-child(1) > div:nth-child(1) > " +
    "div:nth-child(1) > div:nth-child(3) > div:nth-child(1)";

  if ($(cssPath).length > 0) return true;

  // Fallback: any element with text matching "this was me" / "approve" / "it was me"
  const actionTexts = ["this was me", "it was me", "approve", "recognize", "confirm"];
  let found = false;
  $("button, input[type=submit], a").each(function () {
    const txt = $(this).text().toLowerCase().trim();
    if (actionTexts.some(t => txt.includes(t))) {
      found = true;
      return false; // break
    }
  });
  return found;
}

/**
 * Extract all form fields from the first form on the page that contains
 * a "this was me" / "approve" action button.
 * Returns { action, fields } or null.
 */
function extractDismissForm($, baseUrl) {
  let targetForm = null;
  let targetAction = null;

  // Look for a form containing an "approve" / "this was me" submit button
  $("form").each(function () {
    const $form = $(this);
    let hasApproveBtn = false;
    $form.find("button, input[type=submit]").each(function () {
      const txt = $(this).text().toLowerCase().trim();
      const val = ($(this).attr("value") || "").toLowerCase();
      if (
        txt.includes("this was me") ||
        txt.includes("it was me") ||
        txt.includes("approve") ||
        txt.includes("recognize") ||
        txt.includes("confirm") ||
        val.includes("approve") ||
        val.includes("this_was_me") ||
        val.includes("submit")
      ) {
        hasApproveBtn = true;
        return false;
      }
    });

    // Also check hidden inputs — Facebook forms for checkpoint resolution
    // often have `name="submit[This was me]"` style fields
    $form.find('input[name*="submit"]').each(function () {
      const n = ($(this).attr("name") || "").toLowerCase();
      const v = ($(this).attr("value") || "").toLowerCase();
      if (n.includes("this") || n.includes("approve") || v.includes("this") || v.includes("approve")) {
        hasApproveBtn = true;
        return false;
      }
    });

    if (hasApproveBtn) {
      targetForm   = $form;
      targetAction = $form.attr("action");
      return false;
    }
  });

  // If no specific approve form found, take the first form (mbasic-style single-form pages)
  if (!targetForm) {
    const $first = $("form").first();
    if ($first.length === 0) return null;
    targetForm   = $first;
    targetAction = $first.attr("action");
  }

  if (!targetForm) return null;

  const fields = {};
  targetForm.find("input, select, textarea").each(function () {
    const name  = $(this).attr("name");
    const value = $(this).attr("value") || $(this).text() || "";
    if (!name) return;
    // Prefer the "this was me" value on radio inputs
    const type = ($(this).attr("type") || "").toLowerCase();
    if (type === "radio") {
      const v = (value || "").toLowerCase();
      if (v.includes("this") || v.includes("approve") || v.includes("me")) {
        fields[name] = value;
      } else if (!(name in fields)) {
        fields[name] = value; // default to first option
      }
    } else {
      fields[name] = value;
    }
  });

  // Resolve relative action URL
  let action = targetAction || MBASIC_URL;
  if (action.startsWith("/")) {
    const base = new URL(baseUrl);
    action = `${base.protocol}//${base.host}${action}`;
  } else if (!action.startsWith("http")) {
    action = baseUrl;
  }

  return { action, fields };
}

/**
 * Attempt to resolve the checkpoint via mbasic.facebook.com.
 *
 * @param {string} cookieStr   Cookie header string for the affected account
 * @param {string} [userAgent]
 * @returns {Promise<"resolved"|"suspension"|"failed">}
 */
async function resolveCheckpoint(cookieStr, userAgent) {
  _log(`Fetching checkpoint page (mbasic) to classify and resolve...`);

  let html = "";
  let finalUrl = MBASIC_URL;

  // ── Step 1: GET the mbasic checkpoint page ────────────────────────────
  try {
    const resp = await axios({
      url:            MBASIC_URL,
      method:         "GET",
      maxRedirects:   5,
      timeout:        20000,
      headers:        _buildHeaders(cookieStr, userAgent),
      validateStatus: () => true,
    });
    html     = String(resp.data || "");
    finalUrl = String(resp.request?.res?.responseUrl || resp.config?.url || MBASIC_URL);
  } catch (e) {
    _log(`GET checkpoint page failed: ${e.message}`);
    return "failed";
  }

  // ── Step 2: Classify ──────────────────────────────────────────────────
  const type = classifyCheckpoint(html);
  _log(`Checkpoint classification: ${type} (URL: ${finalUrl})`);

  if (type === "suspension") {
    _log("Account appears suspended — will NOT attempt to dismiss. Skipping tier.");
    return "suspension";
  }

  if (type === "unknown") {
    _log("Checkpoint type unknown — attempting dismissal anyway (safe-mode POST).");
  }

  // ── Step 3: Verify XPath element exists ───────────────────────────────
  const $ = cheerio.load(html);
  const hasActionElement = xpathElementExists($);
  _log(`XPath / action element present: ${hasActionElement}`);

  if (!hasActionElement) {
    _log("Action element not found — this checkpoint may require manual attention.");
    return "failed";
  }

  // ── Step 4: Extract and submit the dismissal form ─────────────────────
  const form = extractDismissForm($, finalUrl);
  if (!form) {
    _log("Could not extract dismissal form from checkpoint page.");
    return "failed";
  }

  _log(`Submitting dismissal form → ${form.action}`);
  _log(`Form fields: ${Object.keys(form.fields).join(", ")}`);

  try {
    const params = new URLSearchParams(form.fields).toString();
    const postResp = await axios({
      url:    form.action,
      method: "POST",
      data:   params,
      maxRedirects: 5,
      timeout:      20000,
      headers: {
        ..._buildHeaders(cookieStr, userAgent, finalUrl),
        "content-type": "application/x-www-form-urlencoded",
      },
      validateStatus: () => true,
    });

    const postHtml    = String(postResp.data || "");
    const postFinalUrl = String(postResp.request?.res?.responseUrl || postResp.config?.url || form.action);

    _log(`POST response URL: ${postFinalUrl} | status: ${postResp.status}`);

    // A redirect away from checkpoint path = likely resolved
    const stillCheckpoint = detectCheckpointInUrl(postFinalUrl);
    const hasLoginRedirect = /\/login[/?]/.test(postFinalUrl);

    if (!stillCheckpoint && !hasLoginRedirect && postResp.status < 400) {
      _log("Checkpoint dismissal appears SUCCESSFUL ✓");
      return "resolved";
    }

    // Still on checkpoint page — check if it's a "step 2" or a success page
    const postLower = postHtml.toLowerCase();
    if (
      postLower.includes("thank you") ||
      postLower.includes("account is secure") ||
      postLower.includes("you're all set") ||
      postLower.includes("all set")
    ) {
      _log("Checkpoint dismissal confirmed via success text ✓");
      return "resolved";
    }

    _log("POST response still looks like checkpoint — dismissal may have failed.");
    return "failed";

  } catch (e) {
    _log(`POST to dismissal form failed: ${e.message}`);
    return "failed";
  }
}

/**
 * Main entry point called by the login / health-monitor layer.
 *
 * @param {object} opts
 * @param {Array}   opts.appState    Current tier's AppState cookie array
 * @param {number}  opts.tier        Current tier number (1/2/3)
 * @param {object}  [opts.api]       Live FCA api (for admin notifications)
 * @param {string}  [opts.userAgent]
 * @param {Function} [opts.onSwitchTier] Callback invoked when we want to switch tiers.
 *                                       Receives no args; caller decides next tier.
 * @returns {Promise<"resolved_switched"|"resolved_stayed"|"suspension"|"failed">}
 */
async function handleCheckpoint({ appState, tier, api, userAgent, onSwitchTier } = {}) {
  const cookieStr = _appStateToCookieStr(appState);
  if (!cookieStr) {
    _log("No cookie string available — cannot resolve checkpoint.");
    return "failed";
  }

  _log(`Handling checkpoint for Tier ${tier}...`);

  // Notify admins
  _notifyAdmins(api,
    `⚠️ CHECKPOINT DETECTED — Tier ${tier}\n\n` +
    `Facebook flagged this account for automated behaviour.\n` +
    `Attempting automatic resolution...`
  );

  // Mark this tier as checkpointed
  _tierCheckpointTs[tier] = Date.now();

  const result = await resolveCheckpoint(cookieStr, userAgent);

  if (result === "suspension") {
    _recordEvent(tier, "suspension", "suspension", "Account appears disabled by Facebook.");
    _notifyAdmins(api,
      `🚫 Tier ${tier} — ACCOUNT SUSPENDED\n\n` +
      `This account has been disabled by Facebook.\n` +
      `Please upload fresh cookies for Tier ${tier} via the panel.`
    );
    // Try to switch away from this dead tier
    if (typeof onSwitchTier === "function") {
      _log("Triggering tier switch away from suspended account...");
      await onSwitchTier();
    }
    return "suspension";
  }

  if (result === "resolved") {
    _log("Checkpoint resolved ✓ — switching tier to let the affected account rest.");
    _notifyAdmins(api,
      `✅ Checkpoint RESOLVED — Tier ${tier}\n\n` +
      `The automated-behaviour checkpoint was dismissed successfully.\n` +
      `Switching to the next tier to give Tier ${tier} a rest (${TIER_CHECKPOINT_COOLDOWN_MS / 60000} min cooldown).`
    );

    // Switch tier even on success — let the flagged account cool down
    if (typeof onSwitchTier === "function") {
      _log("Switching tier after successful checkpoint resolution...");
      const switched = await onSwitchTier();
      const outcome = switched ? "resolved_switched" : "resolved_stayed";
      _recordEvent(tier, "automated", outcome, "Checkpoint dismissed via HTTP form submission.");
      return outcome;
    }
    _recordEvent(tier, "automated", "resolved_stayed", "Checkpoint dismissed; no tier switch available.");
    return "resolved_stayed";
  }

  // result === "failed"
  _recordEvent(tier, "unknown", "failed", "Checkpoint page found but could not be auto-dismissed.");
  _log("Checkpoint resolution failed — checkpoint may require manual login.");
  _notifyAdmins(api,
    `❌ Checkpoint could NOT be auto-resolved — Tier ${tier}\n\n` +
    `Please log in manually to https://facebook.com and complete the checkpoint,\n` +
    `then re-upload the cookies via the panel.\n` +
    `Bot will try the next tier.`
  );
  if (typeof onSwitchTier === "function") {
    await onSwitchTier();
  }
  return "failed";
}

/**
 * Returns true if the given tier is in checkpoint cooldown
 * (i.e., we should skip it on login to avoid re-triggering the checkpoint).
 */
function isTierInCooldown(tier) {
  const ts = _tierCheckpointTs[tier];
  if (!ts) return false;
  return Date.now() - ts < TIER_CHECKPOINT_COOLDOWN_MS;
}

/**
 * Clear the cooldown for a tier (e.g., after uploading fresh cookies).
 */
function clearTierCooldown(tier) {
  delete _tierCheckpointTs[tier];
}

/**
 * Returns the full checkpoint event history (newest first).
 */
function getHistory() {
  return _history.slice();
}

/**
 * Clears the checkpoint history.
 */
function clearHistory() {
  _history.length = 0;
}

/**
 * Returns a summary of cooldown status for each tier.
 * { 1: { inCooldown: bool, remainingMs: number, since: isoStr|null }, ... }
 */
function getCooldownStatus() {
  const now = Date.now();
  const result = {};
  for (let t = 1; t <= 3; t++) {
    const ts = _tierCheckpointTs[t] || null;
    const elapsed = ts ? now - ts : null;
    const remaining = ts ? Math.max(0, TIER_CHECKPOINT_COOLDOWN_MS - elapsed) : 0;
    result[t] = {
      inCooldown: isTierInCooldown(t),
      remainingMs: remaining,
      since: ts ? new Date(ts).toISOString() : null,
      cooldownMs: TIER_CHECKPOINT_COOLDOWN_MS,
    };
  }
  return result;
}

module.exports = {
  handleCheckpoint,
  resolveCheckpoint,
  detectCheckpointInUrl,
  detectCheckpointInError,
  classifyCheckpoint,
  isTierInCooldown,
  clearTierCooldown,
  getHistory,
  clearHistory,
  getCooldownStatus,
  CHECKPOINT_ID,
  CHECKPOINT_URL,
  TIER_CHECKPOINT_COOLDOWN_MS,
};
