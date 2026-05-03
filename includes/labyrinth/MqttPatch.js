"use strict";

/**
 * MQTT E2EE Patch
 * ===============
 * The nkxfca MQTT parser drops Facebook Labyrinth E2EE messages —
 * the message body comes through as "000000" or an empty string
 * when the underlying delta contains an encrypted payload it can't decode.
 *
 * This module:
 *  1. Monkey-patches the mqttDeltaValue parseDelta function to intercept
 *     messages BEFORE the library silently swallows them as "000000".
 *  2. Wraps the bot's globalCallback so any message with our
 *     🔐ZAO| prefix is transparently decrypted before the command
 *     handlers ever see it.
 *  3. Detects "000000" bodies and marks the event so the listen.js
 *     handler can attempt re-fetching the actual encrypted payload
 *     via the HTTP getMessage API.
 *
 * BUG FIXES (v2):
 *  - Handshake notification now fires correctly in ALL cases:
 *    • When firstMsg is present:   body was replaced → _notifyHandshake + originalCb called
 *    • When firstMsg is absent:    result.plaintext is null → still notifies + calls originalCb
 *  - Removed the `return` after _notifyHandshake so originalCb is always reached.
 */

const path = require("path");

const ENCRYPTED_SENTINEL = "000000";
const OUR_PREFIX         = "🔐ZAO|";
const FB_E2EE_MARKERS    = ["&&;)", "\x00\x00\x00\x00\x00\x00"];

let _labyrinth = null;   // set by install()
let _api       = null;

function _log(msg, level) {
  try {
    if (global.loggeryuki) {
      global.loggeryuki.log([
        { message: "[ MQTT-E2EE-PATCH ]: ", color: ["red", "cyan"] },
        { message: msg, color: level === "warn" ? "yellow" : "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log("[MQTT-E2EE-PATCH]", msg);
}

// ── Handshake notification ────────────────────────────────────────────────

function _notifyHandshake(event, result) {
  try {
    if (typeof global._labyrinthHandshakeCb === "function") {
      const syntheticEvent = Object.assign({}, event, {
        body:                "🔐 E2EE session established with ZAO bot.",
        _e2eeHandshakeDone:  true,
        _e2eeFirstPlaintext: result ? result.plaintext : null
      });
      global._labyrinthHandshakeCb(syntheticEvent);
    }
  } catch (_) {}
}

// ── Wrap globalCallback ───────────────────────────────────────────────────

/**
 * Wraps the MQTT callback passed to parseDelta.
 *
 * FIXED logic:
 *   1. If body starts with OUR_PREFIX and labyrinth is active → decrypt
 *      a) result is a handshake_init (any plaintext, incl. null):
 *         - _notifyHandshake fires the confirmation callback
 *         - event.body set to firstPlaintext or "" so listen.js doesn't see raw wire
 *         - event._e2eeHandshakeDone = true
 *         - originalCb IS called (was previously missing for null-plaintext handshakes)
 *      b) result is a normal msg with plaintext:
 *         - event.body replaced with plaintext
 *         - event._e2eeDecrypted = true
 *         - originalCb called
 *      c) result is null (decrypt failed):
 *         - event._e2eeFailedDecrypt = true
 *         - originalCb called (bot can respond with error)
 *   2. If body is "000000" / FB E2EE sentinel → flag for re-fetch, originalCb called
 */
function wrapGlobalCallback(originalCb) {
  return function patchedCb(err, event) {
    if (err) return originalCb(err, event);
    if (!event) return originalCb(null, event);

    try {
      const body = event.body || "";

      // ── Case 1: Our custom E2EE message ──────────────────────────────
      if (body.startsWith(OUR_PREFIX) && _labyrinth) {
        const result = _labyrinth.decrypt(event.threadID, body);

        if (result) {
          if (result.msgType === "handshake_init" || result.msgType === "handshake_ack") {
            // ── FIX: notify handshake in ALL cases (plaintext null or not) ──
            _notifyHandshake(event, result);
            event.body              = result.plaintext || "";
            event._e2eeDecrypted    = true;
            event._e2eeHandshakeDone = true;
            event._e2eeType         = result.msgType;
            // fall through to originalCb — do NOT return early
          } else if (result.plaintext !== null && result.plaintext !== undefined) {
            // Normal decrypted message
            event.body           = result.plaintext;
            event._e2eeDecrypted = true;
            event._e2eeType      = result.msgType;
            // fall through to originalCb
          } else {
            // Result exists but plaintext is null (e.g., handshake_ack without msg)
            event._e2eeDecrypted = true;
            event._e2eeType      = result.msgType;
          }
        } else {
          // Decrypt returned null — unknown session or malformed payload
          event._e2eeFailedDecrypt = true;
          _log(`Decrypt failed for thread ${event.threadID} — unknown session or malformed payload.`, "warn");
        }
      }

      // ── Case 2: Suspected Facebook Labyrinth E2EE (000000 / &&;)) ───
      if (body === ENCRYPTED_SENTINEL || FB_E2EE_MARKERS.includes(body)) {
        event._fbE2eeEncrypted = true;
        event.body             = "";   // clear junk body
        _log(`FB Labyrinth E2EE detected in thread ${event.threadID} — body was "${body}". Flagging for re-fetch.`);
      }

    } catch (patchErr) {
      _log("Patch callback error: " + (patchErr.message || patchErr), "warn");
    }

    // Always reach originalCb so listen.js gets every event
    return originalCb(null, event);
  };
}

// ── Patch parseDelta ──────────────────────────────────────────────────────

let _patched = false;

function patchMqttDelta() {
  if (_patched) return;
  try {
    const candidates = [
      "@neoaz07/nkxfca/src/apis/mqttDeltaValue",
      "@neoaz07/nkxfca/src/apis/mqttDelta",
      "facebook-chat-api/src/apis/mqttDeltaValue",
      "facebook-chat-api/src/apis/mqttDelta",
      "fca-unofficial/src/apis/mqttDeltaValue",
      "fca-unofficial/src/apis/mqttDelta",
      "fca-unofficial-main/src/apis/mqttDeltaValue",
      "fca-unofficial-main/src/apis/mqttDelta"
    ];

    let mqttDeltaPath = null;
    let mqttDeltaMod  = null;
    let lastErr = null;
    for (const id of candidates) {
      try {
        mqttDeltaPath = require.resolve(id);
        mqttDeltaMod  = require(mqttDeltaPath);
        if (mqttDeltaMod && typeof mqttDeltaMod.parseDelta === "function") break;
      } catch (e) {
        lastErr = e;
        mqttDeltaPath = null;
        mqttDeltaMod  = null;
      }
    }

    if (!mqttDeltaMod || typeof mqttDeltaMod.parseDelta !== "function") {
      throw (lastErr || new Error("parseDelta module not found"));
    }

    // Avoid double wrapping
    if (mqttDeltaMod.parseDelta && mqttDeltaMod.parseDelta.__labyrinthPatched) {
      _patched = true;
      _log("parseDelta already patched — skipping.");
      return;
    }

    const originalParse = mqttDeltaMod.parseDelta;
    function patchedParseDelta(defaultFuncs, api, ctx, globalCallback, v) {
      return originalParse(defaultFuncs, api, ctx, wrapGlobalCallback(globalCallback), v);
    }
    patchedParseDelta.__labyrinthPatched   = true;
    patchedParseDelta.__labyrinthOriginal  = originalParse;
    mqttDeltaMod.parseDelta = patchedParseDelta;

    _patched = true;
    _log("parseDelta patched — E2EE intercept active. (" + mqttDeltaPath + ")");
  } catch (e) {
    _log("Could not patch parseDelta: " + (e.message || e), "warn");
  }
}

// ── Fallback: wrap api.listenMqtt directly ───────────────────────────────

function _installListenMqttFallback(apiInstance) {
  try {
    if (!apiInstance || typeof apiInstance.listenMqtt !== "function") return;
    if (apiInstance.listenMqtt.__labyrinthPatched) return;

    const orig = apiInstance.listenMqtt.bind(apiInstance);
    function patchedListenMqtt(handler) {
      return orig(wrapGlobalCallback(handler));
    }
    patchedListenMqtt.__labyrinthPatched  = true;
    patchedListenMqtt.__labyrinthOriginal = orig;
    apiInstance.listenMqtt = patchedListenMqtt;
    _log("listenMqtt wrapped (fallback) — E2EE intercept active.");
  } catch (e) {
    _log("Could not wrap listenMqtt fallback: " + (e.message || e), "warn");
  }
}

// ── Re-fetch encrypted message via HTTP getMessage API ───────────────────

/**
 * Attempt to retrieve and decrypt the real content of an FB E2EE message.
 * Called from listen.js when event._fbE2eeEncrypted === true.
 * Returns plaintext string or null.
 */
async function tryFetchEncryptedMessage(api, event) {
  try {
    if (!api || typeof api.getMessage !== "function") return null;
    const result = await new Promise((resolve, reject) => {
      api.getMessage(event.threadID, event.messageID, (err, msg) => {
        if (err) return reject(err);
        resolve(msg);
      });
    });
    const body = (result && result.body) ? result.body : null;
    if (!body || body === ENCRYPTED_SENTINEL) return null;

    // If the fetched body is our format, decrypt it
    if (_labyrinth && body.startsWith(OUR_PREFIX)) {
      const dec = _labyrinth.decrypt(event.threadID, body);
      return dec ? dec.plaintext : null;
    }
    return body;
  } catch (_) {
    return null;
  }
}

// ── Install ───────────────────────────────────────────────────────────────

function install(labyrinthInstance, apiInstance) {
  _labyrinth = labyrinthInstance;
  _api       = apiInstance;
  patchMqttDelta();
  if (!_patched) {
    // If we couldn't patch library internals (path mismatch), wrap listenMqtt.
    _installListenMqttFallback(apiInstance);
  }
  _log("MQTT E2EE patch installed.");
}

module.exports = {
  install,
  wrapGlobalCallback,
  tryFetchEncryptedMessage,
  ENCRYPTED_SENTINEL,
  OUR_PREFIX
};
