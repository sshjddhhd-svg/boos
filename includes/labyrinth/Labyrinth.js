"use strict";

/**
 * Labyrinth — Main E2EE Engine
 * ============================
 * Integrates X3DH + Double Ratchet + KeyStore + SessionStore.
 *
 * Message wire format (to bypass the MQTT &&;) / 000000 drop):
 *   🔐ZAO|<base64-encoded JSON>
 *
 * JSON payload:
 *   { v:1, type:"msg"|"handshake_init"|"handshake_ack", ... }
 *
 * Handshake flow (bot is always the RECEIVER / Bob):
 *   1. User requests bot's prekey bundle  →  bot sends it as a plain message
 *   2. User sends handshake_init          →  bot runs receiverX3DH, sends handshake_ack
 *   3. User sends first encrypted msg     →  bot decrypts with Double Ratchet
 */

const DR    = require("./DoubleRatchet");
const X3DH  = require("./X3DH");

const MSG_PREFIX = "🔐ZAO|";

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

class Labyrinth {
  constructor(keyStore, sessionStore) {
    this.keyStore     = keyStore;
    this.sessionStore = sessionStore;
    this._startTime   = Date.now();
    this._msgSent     = 0;
    this._msgRecv     = 0;
    this._handshakes  = 0;
  }

  // ── Bundle / Handshake ───────────────────────────────────────────────────

  buildBundleMessage() {
    const bundle = X3DH.buildPrekeyBundle(this.keyStore);
    const payload = { v: 1, type: "prekey_bundle", bundle };
    return MSG_PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64");
  }

  /**
   * Bot acts as Alice (initiator): sends X3DH handshake_init to peer.
   * Optionally bundles a first plaintext message.
   * @param {string} threadID
   * @param {Object} bobBundle   - from buildPrekeyBundle / parsed wire
   * @param {string} [firstPlaintext] - optional first message to bundle
   */
  initHandshake(threadID, bobBundle, firstPlaintext) {
    const tid = String(threadID);
    const { SK, EKpub, opkId } = X3DH.senderX3DH(this.keyStore.IK, bobBundle);
    const st = DR.initSender(SK, Buffer.from(bobBundle.spkPub, "base64"));
    this.sessionStore.set(tid, st);

    const initPayload = { v: 1, type: "handshake_init",
      ikAPub: Buffer.from(this.keyStore.IK.pub).toString("base64"),
      ekAPub: EKpub,
      opkId
    };

    // Optionally bundle first message
    if (firstPlaintext != null) {
      const { header, cipher } = DR.encrypt(st, String(firstPlaintext));
      initPayload.firstMsg = { header, cipher };
      this.sessionStore.set(tid, st);
      this._msgSent++;
    }

    const wireMsg = MSG_PREFIX + Buffer.from(JSON.stringify(initPayload)).toString("base64");
    _log(`Handshake initiated for thread ${tid}.`);
    this._handshakes++;
    return wireMsg;
  }

  /** Alias kept for compatibility */
  createHandshakeInit(threadID, bobBundle) {
    return this.initHandshake(threadID, bobBundle);
  }

  buildHandshakeAck(threadID, firstPlaintext) {
    const payload = {
      v: 1, type: "handshake_ack",
      threadID: String(threadID),
      firstPlaintext: firstPlaintext || null
    };
    return MSG_PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64");
  }

  // ── Encrypt ──────────────────────────────────────────────────────────────

  encrypt(threadID, plaintext) {
    const tid = String(threadID);
    const st = this.sessionStore.get(tid);
    if (!st) return null;
    try {
      const { header, cipher } = DR.encrypt(st, String(plaintext));
      this.sessionStore.set(tid, st);
      this._msgSent++;
      const payload = { v: 1, type: "msg", header, cipher };
      return MSG_PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64");
    } catch (e) {
      _log("Encrypt error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  /** Alias for WHITE-V3 compatibility */
  encryptOutgoing(threadID, plaintext) {
    return this.encrypt(threadID, plaintext);
  }

  // ── Decrypt ──────────────────────────────────────────────────────────────

  decrypt(threadID, body) {
    const tid = String(threadID);
    if (!this._isLabyrinthMessage(body)) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body.slice(MSG_PREFIX.length), "base64").toString("utf8"));
    } catch (_) { return null; }
    if (!payload || payload.v !== 1) return null;

    switch (payload.type) {
      case "handshake_init":  return this._handleHandshakeInit(tid, payload);
      case "handshake_ack":   return { msgType: "handshake_ack", plaintext: payload.firstPlaintext || null };
      case "prekey_bundle":   return null;
      case "msg":             return this._handleMsg(tid, payload);
      default:                return null;
    }
  }

  _handleHandshakeInit(tid, payload) {
    try {
      const SK = X3DH.receiverX3DH(this.keyStore, payload);
      const bobRatchetKP = { pub: this.keyStore.SPK.pub, priv: this.keyStore.SPK.priv };
      const st = DR.initReceiver(SK, bobRatchetKP);

      // ── FIX: consume OPK synchronously in memory, flush async in background ──
      // This prevents replay attacks within the same process run. Disk persistence
      // is async but the in-memory removal is immediate and atomic.
      if (payload.opkId !== null && payload.opkId !== undefined) {
        const before = this.keyStore.OPKs.length;
        this.keyStore.OPKs = this.keyStore.OPKs.filter(o => String(o.id) !== String(payload.opkId));
        if (this.keyStore.OPKs.length === before) {
          _log(`OPK ${payload.opkId} not found — may be already consumed or replayed.`, "warn");
        }
        // Replenish pool + flush in background
        this.keyStore._replenishOPKs()
          .then(() => this.keyStore._flush())
          .catch(e => _log("OPK flush error: " + (e.message || e), "warn"));
      }

      let firstPlaintext = null;
      if (payload.firstMsg) {
        [, firstPlaintext] = this._drDecrypt(tid, st, payload.firstMsg);
        this._msgRecv++;
      }
      this.sessionStore.set(tid, st);
      this._handshakes++;
      _log(`Handshake completed for thread ${tid}.`);
      return { msgType: "handshake_init", plaintext: firstPlaintext };
    } catch (e) {
      _log("Handshake init error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  _handleMsg(tid, payload) {
    const st = this.sessionStore.get(tid);
    if (!st) {
      _log("No session for thread " + tid + " — ignoring encrypted msg.", "warn");
      return null;
    }
    try {
      const [newSt, plaintext] = this._drDecrypt(tid, st, payload);
      this.sessionStore.set(tid, newSt);
      this._msgRecv++;
      return { msgType: "msg", plaintext };
    } catch (e) {
      _log("Decrypt error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  _drDecrypt(tid, st, payload) {
    const plaintext = DR.decrypt(st, payload);
    return [st, plaintext];
  }

  // ── Session management ───────────────────────────────────────────────────

  hasSession(threadID) {
    return this.sessionStore.has(String(threadID));
  }

  dropSession(threadID) {
    this.sessionStore.delete(String(threadID));
    _log(`Session dropped for thread ${threadID}.`);
  }

  /**
   * List all active session thread IDs.
   * @returns {string[]}
   */
  listSessions() {
    return Object.keys(this.sessionStore._sessions || {});
  }

  /**
   * Get session metadata for a threadID (for panel / command display).
   * @param {string} threadID
   * @returns {{ threadID, hasSession, msgSent, msgRecv } | null}
   */
  getSessionInfo(threadID) {
    const tid = String(threadID);
    if (!this.sessionStore.has(tid)) return null;
    const st = this.sessionStore.get(tid);
    return {
      threadID:  tid,
      hasSession: true,
      msgSent:   st ? st.Ns : 0,
      msgRecv:   st ? st.Nr : 0,
      mode:      "signal-x3dh"
    };
  }

  /**
   * Returns status object used by the security panel API.
   */
  getStatus() {
    const sessions = this.listSessions();
    return {
      active:         true,
      protocol:       "Signal Protocol (X3DH + Double Ratchet)",
      cipher:         "AES-256-GCM",
      curve:          "X25519 / Ed25519",
      sessions:       sessions.length,
      handshakes:     this._handshakes,
      msgSent:        this._msgSent,
      msgRecv:        this._msgRecv,
      opksAvailable:  this.keyStore.OPKs.length,
      hasPin:         !!(this.keyStore._pin),
      uptimeMs:       Date.now() - this._startTime,
      identityKey:    this.keyStore.IK
        ? Buffer.from(this.keyStore.IK.pub).toString("base64").slice(0, 20) + "…"
        : "unknown"
    };
  }

  // ── Wire format helpers ──────────────────────────────────────────────────

  isLabyrinthMessage(body) { return this._isLabyrinthMessage(body); }

  _isLabyrinthMessage(body) {
    if (typeof body !== "string") return false;
    return body.startsWith(MSG_PREFIX);
  }

  get PREFIX() { return MSG_PREFIX; }
}

module.exports = Labyrinth;
