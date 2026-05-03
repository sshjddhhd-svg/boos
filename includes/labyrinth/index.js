"use strict";

/**
 * Labyrinth Boot Module v3
 * ========================
 * Initialises the full merged E2EE stack:
 *   1. KeyStore   (load / generate identity keys, unlock with PIN)
 *   2. SessionStore (load persisted Double Ratchet sessions)
 *   3. Labyrinth v3 engine (Signal + PIN passive + Liberty compat)
 *   4. MQTT patch v3 (dual-prefix, retry, passive fallback)
 *   5. sendMessage wrapper (auto-encrypt outgoing when session active)
 *   6. Periodic housekeeping (session prune, OPK replenish)
 */

const path         = require("path");
const KeyStore     = require("./KeyStore");
const SessionStore = require("./SessionStore");
const Labyrinth    = require("./Labyrinth");
const MqttPatch    = require("./MqttPatch");

function _log(msg, level) {
  try {
    if (global.loggeryuki) {
      global.loggeryuki.log([
        { message: "[ LABYRINTH ]: ", color: ["red", "cyan"] },
        { message: msg, color: level === "warn" ? "yellow" : "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log("[LABYRINTH]", msg);
}

function getConfig() {
  const cfg = (global.config && global.config.labyrinth) || {};
  return {
    enabled:       cfg.enabled !== false,
    pin:           cfg.pin           || "",
    globalPin:     cfg.globalPin     || cfg.pinPassive || "",
    keyFile:       cfg.keyFile       || "data/labyrinth-keys.json",
    sessionFile:   cfg.sessionFile   || "data/labyrinth-sessions.json",
    autoHandshake: cfg.autoHandshake !== false,
    announceReady: cfg.announceReady !== false,
    wrapSendMsg:   cfg.wrapSendMsg   !== false
  };
}

// ── sendMessage auto-encrypt wrapper ─────────────────────────────────────────
// Mirrors Liberty Protocol's middleware.wrapApiForE2EE but works with Labyrinth v3.

function _wrapSendMessage(api, labyrinth) {
  if (!api || typeof api.sendMessage !== "function") return;
  if (api.__labyrinthWrapped) return;

  const orig = api.sendMessage.bind(api);

  api.sendMessage = function (message, threadID, callback, messageID) {
    try {
      if (!labyrinth) return orig(message, threadID, callback, messageID);
      const tid = String(threadID || "");

      // Only auto-encrypt if the thread has autoEncrypt enabled AND a session exists
      if (labyrinth.isAutoEncrypt(tid) && labyrinth.hasAnySession(tid)) {
        let plaintext = null;
        if (typeof message === "string") {
          plaintext = message;
        } else if (message && typeof message === "object" && typeof message.body === "string") {
          plaintext = message.body;
        }

        if (plaintext) {
          const encrypted = labyrinth.encryptSmart(tid, plaintext);
          if (encrypted) {
            const outMsg = typeof message === "string"
              ? encrypted
              : { ...message, body: encrypted };
            return orig(outMsg, threadID, callback, messageID);
          }
        }
      }
    } catch (_) { /* never break sending */ }

    return orig(message, threadID, callback, messageID);
  };

  api.__labyrinthWrapped = true;
  _log("api.sendMessage wrapped for auto-encrypt.");
}

// ─────────────────────────────────────────────────────────────────────────────

let _instance = null;

async function init(api) {
  const cfg = getConfig();

  if (!cfg.enabled) {
    _log("Labyrinth E2EE disabled (set labyrinth.enabled=true to activate).", "warn");
    return null;
  }

  _log("Initialising Labyrinth v3 — Signal Protocol + PIN passive mode…");

  // 1. KeyStore
  const keyStore = new KeyStore(
    path.join(process.cwd(), cfg.keyFile),
    cfg.pin
  );
  await keyStore.init();

  // 2. SessionStore
  const sessionStore = new SessionStore(
    path.join(process.cwd(), cfg.sessionFile)
  );
  await sessionStore.init();

  // 3. Engine
  const labyrinth = new Labyrinth(keyStore, sessionStore);

  // 4. Set global PIN for passive mode (Liberty compat)
  if (cfg.globalPin) {
    labyrinth.setGlobalPin(cfg.globalPin);
    _log("Global PIN set — passive PIN decrypt enabled.");
  } else if (!cfg.pin) {
    _log("⚠ No PIN set — keys stored unencrypted, no passive mode. Set labyrinth.pin in ZAO-SETTINGS.json.", "warn");
  }

  // 5. MQTT patch
  MqttPatch.install(labyrinth, api);

  // 6. sendMessage auto-encrypt wrapper
  if (cfg.wrapSendMsg && api) {
    _wrapSendMessage(api, labyrinth);
  }

  // 7. Handshake callback — fires on session established
  global._labyrinthHandshakeCb = (event) => {
    try {
      if (!api) return;
      const sn  = labyrinth.getSafetyNumber(event.threadID);
      const msg = [
        "🔐 *E2EE Session Established*",
        "Messages are now protected by Signal Protocol (X3DH + Double Ratchet, AES-256-GCM).",
        "",
        "Use `.e2ee send <message>` or enable auto-encrypt with `.e2ee autoencrypt on`.",
        "",
        sn ? "🔑 *Safety Number* (verify out-of-band):\n" + sn : null,
        "",
        "Type `.e2ee status` for session details."
      ].filter(l => l !== null).join("\n");

      if (typeof api.sendMessage === "function") {
        api.sendMessage(msg, event.threadID).catch(() => {});
      }
    } catch (_) {}
  };

  // 8. Periodic housekeeping
  setInterval(() => {
    try { sessionStore.pruneAll(); } catch (_) {}
    try { keyStore._replenishOPKs().catch(() => {}); } catch (_) {}
  }, 2 * 3600 * 1000).unref();

  _instance = labyrinth;
  global._labyrinth = labyrinth;

  _log("Labyrinth v3 ready — Signal (X3DH + Double Ratchet) + PIN passive mode active.");
  _log(`Identity key: ${Buffer.from(keyStore.IK.pub).toString("base64").slice(0, 16)}… | OPKs: ${keyStore.OPKs.length} | Global PIN: ${cfg.globalPin ? "✓" : "✗"}`);

  return labyrinth;
}

function getInstance() { return _instance; }

module.exports = { init, getInstance };
