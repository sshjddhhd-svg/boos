"use strict";

/**
 * Labyrinth Boot Module
 * =====================
 * Entry point — initialises the full E2EE stack:
 *   1. KeyStore  (load / generate identity keys, unlock with PIN)
 *   2. SessionStore (load persisted Double Ratchet sessions)
 *   3. Labyrinth engine
 *   4. MQTT patch
 *
 * Usage in ZAO.js (after login):
 *   const labyrinthBoot = require('./includes/labyrinth');
 *   global._labyrinth = await labyrinthBoot.init(api);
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
    enabled:      cfg.enabled !== false,
    pin:          cfg.pin          || "",
    keyFile:      cfg.keyFile      || "data/labyrinth-keys.json",
    sessionFile:  cfg.sessionFile  || "data/labyrinth-sessions.json",
    messagePrefix: cfg.messagePrefix || "🔐ZAO|",
    autoHandshake: cfg.autoHandshake !== false,
    announceReady: cfg.announceReady !== false
  };
}

let _instance = null;

async function init(api) {
  const cfg = getConfig();

  if (!cfg.enabled) {
    _log("Labyrinth E2EE disabled in config (set labyrinth.enabled=true to activate).", "warn");
    return null;
  }

  _log("Initialising Labyrinth Signal-Protocol E2EE…");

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

  // 4. MQTT patch
  MqttPatch.install(labyrinth, api);

  // 5. Periodic session prune (every 2 hours)
  setInterval(() => {
    try { sessionStore.pruneAll(); } catch (_) {}
  }, 2 * 3600 * 1000).unref();

  // 6. Register handshake callback for listen.js
  global._labyrinthHandshakeCb = (event) => {
    try {
      if (!api) return;
      const confirmMsg = [
        "🔐 *E2EE Session Established*",
        "Your messages are now end-to-end encrypted using the Signal Double Ratchet protocol.",
        "",
        "Use `🔐ZAO|<message>` format or the `.e2ee send <msg>` command to send encrypted messages."
      ].join("\n");
      api.sendMessage(confirmMsg, event.threadID).catch(() => {});
    } catch (_) {}
  };

  _instance = labyrinth;
  global._labyrinth = labyrinth;

  _log("Labyrinth E2EE ready — Signal Protocol (X3DH + Double Ratchet) active.");
  _log(`Identity key: ${Buffer.from(keyStore.IK.pub).toString("base64").slice(0, 16)}… (${keyStore.OPKs.length} OPKs available)`);

  if (cfg.pin === "") {
    _log("⚠ No PIN set — identity keys are stored unencrypted. Set labyrinth.pin in ZAO-SETTINGS.json.", "warn");
  }

  return labyrinth;
}

function getInstance() {
  return _instance;
}

module.exports = { init, getInstance };
