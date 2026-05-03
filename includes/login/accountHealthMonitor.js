"use strict";

/**
 * AccountHealthMonitor
 * =====================
 * Two independent health signals are watched simultaneously:
 *
 * @debugger Djamel — Enhanced messaging-block detection patterns,
 *   added periodic account status broadcast to admins,
 *   added messaging-restriction detection separate from full session death.
 *
 * 1. PERIODIC COOKIE SCAN — every CHECK_INTERVAL_MS, the live cookie is
 *    validated against Facebook.  A confirmed-dead response triggers
 *    autoRelogin() (which already handles tier advancement).
 *
 * 2. SEND-FAILURE WATCHDOG — every api.sendMessage call that returns an
 *    error is classified:
 *      • Auth / session errors → already handled by nkxfcaModernizer +
 *        _triggerAutoRelogin.  We ignore them here to avoid double-firing.
 *      • "Message couldn't be sent" / generic send errors → counted in a
 *        sliding window.  After SEND_FAIL_THRESHOLD failures within
 *        SEND_FAIL_WINDOW_MS the health monitor calls forceTierSwitch()
 *        to jump to the next account immediately.
 *
 * The module wraps api.sendMessage once (idempotent guard) so it is safe
 * to call start() multiple times or after a hot-reload.
 */

const checkLiveCookie   = require("./checkLiveCookie");
const autoRelogin       = require("./autoRelogin");
const checkpointHandler = require("./checkpointHandler");

// ── Tunables ──────────────────────────────────────────────────────────────
// [FIX Djamel] — cookie scan was every 5 min = 12/h = 36 page loads/h
// (mbasic + home + m fallbacks). Combined with the keepAlive ping every
// 8-18 min, the bot generated ~50 silent page loads per hour with no user
// activity — a clear automation fingerprint. Scan every 25-35 min instead
// (jittered) and skip entirely while a relogin is in flight.
const CHECK_INTERVAL_MS      = 30 * 60 * 1000;   // base cookie health scan period
const CHECK_JITTER_MS        = 10 * 60 * 1000;   // ± random spread on top
const SEND_FAIL_THRESHOLD    = 3;                 // failures before tier switch
const SEND_FAIL_WINDOW_MS    = 5  * 60 * 1000;   // sliding window for failures
const SWITCH_COOLDOWN_MS     = 8  * 60 * 1000;   // min time between switches (was 3 — too jumpy)
const HEALTH_LOG_PREFIX      = "[ HEALTH ]: ";

// ── Auth-error keywords (these are already handled by nkxfcaModernizer) ──
const AUTH_KEYWORDS = [
  "checkpoint", "login", "session expired", "not-authorized",
  "auth", "cookie", "invalid token", "account"
];

// ── Unknown error bucket ────────────────────────────────
// Track unexpected error strings to detect emerging FB restrictions
let _unknownErrorCounts = new Map();
const UNKNOWN_ERROR_WINDOW_MS = 10 * 60 * 1000; // 10 minutes sliding window
const UNKNOWN_ERROR_THRESHOLD = 3; // trigger if >= 3 unknown errors in window

// ── Send-error patterns that indicate the account can't send ─────────────
// Facebook error codes / messages that mean the account is restricted
// [ENHANCED Djamel] — Added more FB error codes and messaging-block patterns
const SEND_BLOCKED_PATTERNS = [
  "send message failed",
  "message couldn",         // "message couldn't be sent"
  "couldn't send",
  "not allowed to send",
  "blocked from sending",
  "temporarily blocked",
  "rate limited",
  "feature temporarily",
  "spam",
  "error 1545012",          // not in conversation — not an account issue per se
  '"error":200',            // FB API error 200 = permissions
  '"error":368',            // FB API blocked / messaging disabled
  '"error":190',            // OAuth token error
  '"error":1357004',        // messaging blocked
  '"error":1357031',        // can't send to this person right now
  '"error":506',            // duplicate post / flood
  '"error":100',            // invalid parameter / action not allowed
  '"error":613',            // rate limit for this endpoint
  '"error":2000',           // temporarily unavailable
  '"error":10',             // permission denied
  "action blocked",
  "you can't send",
  "you cannot send",
  "your account has been restricted",
  "messaging restricted",
  "you've been blocked",
  "unable to send",
  "message limit",
  "too many messages",
  "send limit",
  "you're temporarily blocked from sending",
];

// ── State ─────────────────────────────────────────────────────────────────
let _started          = false;
let _checkTimer       = null;
let _statusBroadcastTimer = null;   // [FIX] track so _stop() can clear it
let _lastSwitch       = 0;
let _sendFailTimes    = [];   // timestamps of recent send failures
let _lastCookieScan   = { result: "pending", ts: null };

function _log(msg) {
  try {
    const logger = global.loggeryuki;
    if (logger) {
      logger.log([
        { message: HEALTH_LOG_PREFIX, color: ["red", "cyan"] },
        { message: msg,               color: "white"          }
      ]);
      return;
    }
  } catch (_) {}
  console.log("[HEALTH]", msg);
}

function _isAuthError(errStr) {
  const s = errStr.toLowerCase();
  return AUTH_KEYWORDS.some(k => s.includes(k));
}

function _isSendBlockedError(errStr) {
  const s = errStr.toLowerCase();
  return SEND_BLOCKED_PATTERNS.some(p => s.includes(p));
}

/**
 * Prune send-fail timestamps outside the sliding window,
 * then record the new one and return the current count.
 */
function _recordSendFailure(err) {
  const now    = Date.now();
  const cutoff = now - SEND_FAIL_WINDOW_MS;
  _sendFailTimes = _sendFailTimes.filter(t => t > cutoff);
  _sendFailTimes.push(now);

  // Track unknown errors
  const msg = String(err.message || err || '');
  if (!_isSendBlockedError(msg) && !_isAuthError(msg)) {
    const key = msg.toLowerCase().slice(0, 40);
    const cnt = (_unknownErrorCounts.get(key) || 0) + 1;
    _unknownErrorCounts.set(key, cnt);
    const recent = [..._unknownErrorCounts.entries()].filter(([, c]) => c >= UNKNOWN_ERROR_THRESHOLD).length;
    if (recent >= UNKNOWN_ERROR_THRESHOLD) {
      _log(`Unknown error threshold reached (${recent} types). Consider manual review.`);
    }
  }

  return _sendFailTimes.length;
}

function _resetSendFailures() {
  _sendFailTimes = [];
}

/**
 * Trigger a tier switch, respecting a cooldown to prevent rapid looping.
 */
async function _triggerSwitch(api, reason) {
  const now = Date.now();
  if (now - _lastSwitch < SWITCH_COOLDOWN_MS) {
    _log(`Switch cooldown active — suppressing duplicate switch. Reason: ${reason}`);
    return;
  }
  _lastSwitch = now;
  _resetSendFailures();
  _log(`Triggering tier switch — ${reason}`);
  try {
    await autoRelogin.forceTierSwitch(api, reason);
    return;
  } catch (_) {}
}

/**
 * Start the health monitor — idempotent, safe to call multiple times.
 */
function start(api) {
  if (_started) return;
  _started = true;

  // ── Wrap api.sendMessage to track send failures ────────────────────────
  if (api && typeof api.sendMessage === "function" && !api.__healthPatched) {
    api.__healthPatched = true;
    const _orig = api.sendMessage.bind(api);
    api.sendMessage = function (msg, threadID, cb, msgID) {
      const wrapped = typeof cb === "function" ? function (err, info) {
        if (err) {
          const errStr = String(err.message || err || "");
          if (!_isAuthError(errStr)) {
            const count = _recordSendFailure(err);
            if (_isSendBlockedError(errStr) && count >= SEND_FAIL_THRESHOLD) {
              _triggerSwitch(api, `Send-blocked (${count} failures): ${errStr.slice(0, 60)}`);
            }
          }
        }
        cb(err, info);
      } : cb;
      return _orig(msg, threadID, wrapped, msgID);
    };
  }

  // ── Schedule periodic cookie health scans ─────────────────────────────
  function _scheduleScan() {
    const jitter = Math.floor(Math.random() * CHECK_JITTER_MS * 2) - CHECK_JITTER_MS;
    const delay  = Math.max(5 * 60 * 1000, CHECK_INTERVAL_MS + jitter);
    _checkTimer  = setTimeout(async () => {
      try {
        if (autoRelogin._isReloginInFlight && autoRelogin._isReloginInFlight()) {
          _log("Relogin in flight — skipping cookie scan.");
        } else {
          const appState  = api.getAppState ? api.getAppState() : null;
          const cookieStr = Array.isArray(appState)
            ? appState.map(c => `${c.key}=${c.value}`).join('; ')
            : null;
          const ua = global.config?.FCAOption?.userAgent;
          const result = cookieStr ? await checkLiveCookie(cookieStr, ua) : null;
          _lastCookieScan = { result: result ? "alive" : (result === false ? "dead" : "uncertain"), ts: Date.now() };
          if (result === false) {
            _log("Cookie scan: DEAD — triggering auto-relogin.");
            await autoRelogin(api).catch(() => {});
          }
        }
      } catch (scanErr) {
        _lastCookieScan = { result: "error", ts: Date.now() };
        _log(`Cookie scan error: ${scanErr.message || scanErr}`);
      }
      _scheduleScan();
    }, delay);
    if (_checkTimer && typeof _checkTimer.unref === "function") _checkTimer.unref();
  }
  _scheduleScan();

  process.once("SIGTERM", _stop);
}

function _stop() {
  // [FIX Djamel] — clear both interval & timeout (the scheduler now uses
  // setTimeout for jitter, but older codepaths still set an interval).
  if (_checkTimer) {
    try { clearTimeout(_checkTimer); } catch (_) {}
    try { clearInterval(_checkTimer); } catch (_) {}
    _checkTimer = null;
  }
  // [FIX] Also clear the periodic status broadcast — without this it
  // kept ticking after stop() and held the event loop open.
  if (_statusBroadcastTimer) {
    try { clearInterval(_statusBroadcastTimer); } catch (_) {}
    _statusBroadcastTimer = null;
  }
  _started = false;
}

/**
 * Return a snapshot of the health monitor's current state.
 * Used by the /bot/health panel API endpoint.
 */
function getStatus() {
  const now    = Date.now();
  const cutoff = now - SEND_FAIL_WINDOW_MS;
  const windowFailures = _sendFailTimes.filter(t => t > cutoff).length;
  return {
    sendFailCount:  windowFailures,
    sendFailWindow: SEND_FAIL_WINDOW_MS,
    lastCookieScan: _lastCookieScan
  };
}

module.exports = { start, getStatus };
