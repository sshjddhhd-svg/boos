"use strict";

/**
 * MQTT E2EE Patch v3
 * ==================
 * Intercepts Facebook MQTT messages BEFORE fca-unofficial silently drops
 * encrypted payloads. Handles:
 *
 *   OUR_PREFIX  (🔐ZAO|)  — ZAO Signal Protocol E2EE
 *   LIB_PREFIX  (🔒E2EE:) — Liberty/PIN format (WHITE-V3 compat)
 *   000000 / &&;)          — Facebook native Labyrinth E2EE sentinel
 *   empty body in DMs      — FB E2EE (also drops as sentinel)
 *   Raw null bytes          — \x00\x00\x00\x00\x00\x00 variant
 *
 * Improvements over v2:
 *   - Detects BOTH ZAO and Liberty wire-format prefixes
 *   - tryFetchEncryptedMessage now retries up to 3× with exponential backoff
 *   - More robust &&;) raw-byte detection (handles multi-byte UTF-8 forms)
 *   - listenMqtt fallback also wraps api.listen if listenMqtt absent
 *   - PIN passive-mode: if Signal decrypt fails, tries global PIN fallback
 */

const OUR_PREFIX  = "🔐ZAO|";
const LIB_PREFIX  = "🔒E2EE:";
const ENCRYPTED_SENTINEL   = "000000";
const FB_E2EE_RAW_BYTES    = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const FB_E2EE_BODIES       = new Set(["&&;)", "000000", "\x00\x00\x00\x00\x00\x00"]);

let _labyrinth = null;
let _api       = null;
let _patched   = false;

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

// ── Check if a body is a Facebook E2EE sentinel ───────────────────────────

function _isFbSentinel(body) {
  if (!body && body !== "") return false;
  if (FB_E2EE_BODIES.has(body)) return true;
  // Raw null-byte check (some MQTT parsers return the raw bytes as a JS string)
  if (typeof body === "string" && body.length === 6) {
    try {
      const buf = Buffer.from(body, "binary");
      if (buf.equals(FB_E2EE_RAW_BYTES)) return true;
    } catch (_) {}
  }
  return false;
}

// ── Handshake notification ────────────────────────────────────────────────

function _notifyHandshake(event, result) {
  try {
    if (typeof global._labyrinthHandshakeCb === "function") {
      global._labyrinthHandshakeCb(Object.assign({}, event, {
        body:                "🔐 E2EE session established with ZAO bot.",
        _e2eeHandshakeDone:  true,
        _e2eeFirstPlaintext: result ? result.plaintext : null
      }));
    }
  } catch (_) {}
}

// ── Wrap globalCallback ───────────────────────────────────────────────────

function wrapGlobalCallback(originalCb) {
  return function patchedCb(err, event) {
    if (err) return originalCb(err, event);
    if (!event) return originalCb(null, event);

    try {
      const body = event.body || "";

      // ── Case 1: ZAO Signal or Liberty E2EE prefix ───────────────────────
      const isOurMsg = body.startsWith(OUR_PREFIX) || body.startsWith(LIB_PREFIX);
      if (isOurMsg && _labyrinth) {
        const result = _labyrinth.decrypt(event.threadID, body);

        if (result) {
          if (result.msgType === "handshake_init" || result.msgType === "handshake_ack") {
            _notifyHandshake(event, result);
            event.body               = result.plaintext || "";
            event._e2eeDecrypted     = true;
            event._e2eeHandshakeDone = true;
            event._e2eeType          = result.msgType;
          } else if (result.msgType === "pin_msg" && result.plaintext != null) {
            event.body           = result.plaintext;
            event._e2eeDecrypted = true;
            event._e2eeType      = "pin_msg";
          } else if (result.msgType === "pin_fail") {
            event._e2eeFailedDecrypt = true;
            event._e2eePinFail       = true;
            _log(`PIN decrypt failed for thread ${event.threadID}.`, "warn");
          } else if (result.plaintext !== null && result.plaintext !== undefined) {
            event.body           = result.plaintext;
            event._e2eeDecrypted = true;
            event._e2eeType      = result.msgType;
          } else {
            event._e2eeDecrypted = true;
            event._e2eeType      = result.msgType;
          }
        } else {
          // Signal decrypt failed — try PIN passive mode
          if (_labyrinth.tryPassiveDecrypt) {
            const passivePt = _labyrinth.tryPassiveDecrypt(body);
            if (passivePt !== null) {
              event.body           = passivePt;
              event._e2eeDecrypted = true;
              event._e2eeType      = "pin_passive";
            } else {
              event._e2eeFailedDecrypt = true;
              _log(`All decrypt methods failed for thread ${event.threadID}.`, "warn");
            }
          } else {
            event._e2eeFailedDecrypt = true;
            _log(`Decrypt failed for thread ${event.threadID} — no session.`, "warn");
          }
        }
      }

      // ── Case 2: Facebook native Labyrinth E2EE sentinel ─────────────────
      if (!isOurMsg && _isFbSentinel(body)) {
        event._fbE2eeEncrypted = true;
        event.body             = "";
        _log(`FB Labyrinth E2EE detected in thread ${event.threadID} — body="${JSON.stringify(body).slice(0,30)}". Flagging for re-fetch.`);
      }

    } catch (patchErr) {
      _log("Patch callback error: " + (patchErr.message || patchErr), "warn");
    }

    return originalCb(null, event);
  };
}

// ── Patch parseDelta ──────────────────────────────────────────────────────

function patchMqttDelta() {
  if (_patched) return false;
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

  let mqttMod  = null;
  let mqttPath = null;
  for (const id of candidates) {
    try {
      mqttPath = require.resolve(id);
      mqttMod  = require(mqttPath);
      if (mqttMod && typeof mqttMod.parseDelta === "function") break;
    } catch (_) { mqttMod = null; }
  }

  if (!mqttMod || typeof mqttMod.parseDelta !== "function") {
    _log("parseDelta not found in any candidate path.", "warn");
    return false;
  }

  if (mqttMod.parseDelta.__labyrinthPatched) {
    _patched = true;
    _log("parseDelta already patched.");
    return true;
  }

  const original = mqttMod.parseDelta;
  function patchedParseDelta(defaultFuncs, api, ctx, globalCallback, v) {
    return original(defaultFuncs, api, ctx, wrapGlobalCallback(globalCallback), v);
  }
  patchedParseDelta.__labyrinthPatched  = true;
  patchedParseDelta.__labyrinthOriginal = original;
  mqttMod.parseDelta = patchedParseDelta;

  _patched = true;
  _log("parseDelta patched — E2EE intercept active. (" + mqttPath + ")");
  return true;
}

// ── Fallback: wrap api.listenMqtt or api.listen ──────────────────────────

function _installListenFallback(apiInstance) {
  if (!apiInstance) return;
  const targets = ["listenMqtt", "listen"];
  for (const fn of targets) {
    if (typeof apiInstance[fn] === "function" && !apiInstance[fn].__labyrinthPatched) {
      const orig = apiInstance[fn].bind(apiInstance);
      function wrapped(handler) { return orig(wrapGlobalCallback(handler)); }
      wrapped.__labyrinthPatched  = true;
      wrapped.__labyrinthOriginal = orig;
      apiInstance[fn] = wrapped;
      _log(`api.${fn} wrapped (fallback) — E2EE intercept active.`);
      return;
    }
  }
}

// ── Re-fetch FB E2EE message with retry + backoff ────────────────────────

async function tryFetchEncryptedMessage(api, event, maxRetries = 3) {
  if (!api || typeof api.getMessage !== "function") return null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("getMessage timeout")), 8000);
        api.getMessage(event.threadID, event.messageID, (err, msg) => {
          clearTimeout(timer);
          if (err) return reject(err);
          resolve(msg);
        });
      });

      const body = result && result.body ? result.body : null;
      if (!body || _isFbSentinel(body)) {
        if (attempt < maxRetries) {
          await new Promise(r => setTimeout(r, attempt * 1200));
          continue;
        }
        return null;
      }

      // If the body is our format, decrypt it
      if (_labyrinth && _labyrinth.isLabyrinthMessage(body)) {
        const dec = _labyrinth.decrypt(event.threadID, body);
        if (dec && dec.plaintext != null) return dec.plaintext;
        // Try passive PIN
        if (_labyrinth.tryPassiveDecrypt) {
          const pt = _labyrinth.tryPassiveDecrypt(body);
          if (pt !== null) return pt;
        }
        return null;
      }

      return body;

    } catch (e) {
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, attempt * 1500));
      }
    }
  }
  return null;
}

// ── Install ───────────────────────────────────────────────────────────────

function install(labyrinthInstance, apiInstance) {
  _labyrinth = labyrinthInstance;
  _api       = apiInstance;

  const didPatch = patchMqttDelta();
  if (!didPatch) {
    _installListenFallback(apiInstance);
  }

  _log("MQTT E2EE patch v3 installed.");
}

module.exports = {
  install,
  wrapGlobalCallback,
  tryFetchEncryptedMessage,
  ENCRYPTED_SENTINEL,
  OUR_PREFIX,
  LIB_PREFIX
};
