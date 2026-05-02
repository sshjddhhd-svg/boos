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
 * The &&;) guard mentioned by the user:
 *   Some versions of fca-unofficial / nkxfca have a check in their
 *   MQTT binary parser:
 *       if (body === "&&;)") return "000000";
 *   We intercept the formatted message object AFTER that stage so
 *   by the time we see "000000" we know the original was E2EE-tagged.
 *   We flag it and the listen pipeline handles the fallback fetch.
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

// ── Wrap globalCallback ───────────────────────────────────────────────────

/**
 * Wraps the MQTT callback passed to parseDelta.
 * Any message matching our wire format is decrypted inline;
 * any "000000" body is flagged for higher-level handling.
 */
function wrapGlobalCallback(originalCb, threadID) {
  return function patchedCb(err, event) {
    if (err) return originalCb(err, event);
    if (!event) return originalCb(null, event);

    try {
      const body = event.body || "";

      // ── Case 1: Our custom E2EE message ──────────────────────────────
      if (body.startsWith(OUR_PREFIX) && _labyrinth) {
        const result = _labyrinth.decrypt(event.threadID, body);
        if (result && result.plaintext !== null && result.plaintext !== undefined) {
          event.body          = result.plaintext;
          event._e2eeDecrypted = true;
          event._e2eeType      = result.msgType;

          // If this was a handshake, swallow the raw event — listen.js
          // will emit a synthetic "handshake_complete" notification.
          if (result.msgType === "handshake_init") {
            _notifyHandshake(event, result);
            return;
          }
        } else if (result === null) {
          // Could not decrypt — pass through as-is with marker
          event._e2eeFailedDecrypt = true;
        }
      }

      // ── Case 2: Suspected Facebook Labyrinth E2EE (000000 / &&;)) ───
      if (body === ENCRYPTED_SENTINEL || FB_E2EE_MARKERS.includes(body)) {
        event._fbE2eeEncrypted = true;
        event.body             = "";   // clear junk
        _log(`FB Labyrinth E2EE message detected in thread ${event.threadID} — body was "${body}". Flagging for re-fetch.`);
      }

    } catch (patchErr) {
      _log("Patch callback error: " + (patchErr.message || patchErr), "warn");
    }

    return originalCb(null, event);
  };
}

// ── Handshake notification ────────────────────────────────────────────────

function _notifyHandshake(event, result) {
  // Synthesise a system message so listen.js can send the user a confirmation
  const syntheticEvent = Object.assign({}, event, {
    body:             "🔐 E2EE session established with ZAO bot.",
    _e2eeHandshakeDone: true,
    _e2eeFirstPlaintext: result.plaintext
  });
  // Fire through the listen pipeline via global callback if available
  try {
    if (typeof global._labyrinthHandshakeCb === "function") {
      global._labyrinthHandshakeCb(syntheticEvent);
    }
  } catch (_) {}
}

// ── Patch parseDelta ──────────────────────────────────────────────────────

let _patched = false;

function patchMqttDelta() {
  if (_patched) return;
  try {
    const mqttDeltaPath = require.resolve("@neoaz07/nkxfca/src/apis/mqttDeltaValue");
    const mqttDeltaMod  = require(mqttDeltaPath);
    const originalParse = mqttDeltaMod.parseDelta;

    mqttDeltaMod.parseDelta = function patchedParseDelta(defaultFuncs, api, ctx, globalCallback, v) {
      // Wrap the callback so our decryption logic runs on every formatted event
      const tid = (v && v.delta && v.delta.messageMetadata)
        ? (v.delta.messageMetadata.threadKey.threadFbId || v.delta.messageMetadata.threadKey.otherUserFbId || "")
        : "";
      return originalParse(defaultFuncs, api, ctx, wrapGlobalCallback(globalCallback, String(tid)), v);
    };

    _patched = true;
    _log("parseDelta patched — E2EE intercept active.");
  } catch (e) {
    _log("Could not patch parseDelta: " + (e.message || e), "warn");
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
  _log("MQTT E2EE patch installed.");
}

module.exports = {
  install,
  wrapGlobalCallback,
  tryFetchEncryptedMessage,
  ENCRYPTED_SENTINEL,
  OUR_PREFIX
};
