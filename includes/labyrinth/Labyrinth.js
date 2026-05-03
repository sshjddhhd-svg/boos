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
  /**
   * @param {KeyStore}     keyStore
   * @param {SessionStore} sessionStore
   */
  constructor(keyStore, sessionStore) {
    this.keyStore     = keyStore;
    this.sessionStore = sessionStore;
  }

  // ── Outbound ───────────────────────────────────────────────────────────

  /**
   * Build and return the bot's public prekey bundle as a plain text message
   * the bot can send to any user who asks.
   */
  buildBundleMessage() {
    const bundle = X3DH.buildPrekeyBundle(this.keyStore);
    const payload = {
      v:      1,
      type:   "prekey_bundle",
      bundle
    };
    return MSG_PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64");
  }

  /**
   * Encrypt a plaintext message for a given threadID.
   * Returns the wire-format string or null if no session exists.
   */
  encrypt(threadID, plaintext) {
    const tid = String(threadID);
    const st  = this.sessionStore.get(tid);
    if (!st) return null;

    try {
      const { header, cipher } = DR.encrypt(st, String(plaintext));
      this.sessionStore.set(tid, st);
      const payload = { v: 1, type: "msg", header, cipher };
      return MSG_PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64");
    } catch (e) {
      _log("Encrypt error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  buildHandshakeAck(threadID, firstPlaintext) {
    const payload = {
      v: 1,
      type: "handshake_ack",
      threadID: String(threadID),
      firstPlaintext: firstPlaintext || null
    };
    return MSG_PREFIX + Buffer.from(JSON.stringify(payload)).toString("base64");
  }

  /**
   * Decrypt an incoming wire-format message for a given threadID.
   * Returns { plaintext, msgType } or null if the message is not for us.
   */
  decrypt(threadID, body) {
    const tid = String(threadID);
    if (!this._isLabyrinthMessage(body)) return null;

    let payload;
    try {
      payload = JSON.parse(Buffer.from(body.slice(MSG_PREFIX.length), "base64").toString("utf8"));
    } catch (_) {
      return null;
    }
    if (!payload || payload.v !== 1) return null;

    switch (payload.type) {
      case "handshake_init":
        return this._handleHandshakeInit(tid, payload);

      case "handshake_ack":
        return { msgType: "handshake_ack", plaintext: payload.firstPlaintext || null };

      case "prekey_bundle":
        // Someone sent us a bundle — ignore
        return null;

      case "msg":
        return this._handleMsg(tid, payload);

      default:
        return null;
    }
  }

  // ── Inbound handshake handling ─────────────────────────────────────────

  _handleHandshakeInit(tid, payload) {
    /*
     * payload: {
     *   v:1, type:"handshake_init",
     *   ikAPub, ekAPub, opkId,
     *   firstMsg: { header, cipher }  ← optional first DR message
     * }
     */
    try {
      const SK = X3DH.receiverX3DH(this.keyStore, payload);

      // Bob's ratchet key pair is the SPK used in X3DH
      const bobRatchetKP = { pub: this.keyStore.SPK.pub, priv: this.keyStore.SPK.priv };
      const st           = DR.initReceiver(SK, bobRatchetKP);

      if (payload.opkId !== null && payload.opkId !== undefined) {
        this.keyStore.consumeOPK(payload.opkId).catch(() => {});
      }

      // If a first message is bundled in, decrypt it now
      let firstPlaintext = null;
      if (payload.firstMsg) {
        [, firstPlaintext] = this._drDecrypt(tid, st, payload.firstMsg);
      }

      this.sessionStore.set(tid, st);
      _log(`Handshake completed for thread ${tid}.`);
      return { msgType: "handshake_init", plaintext: firstPlaintext };
    } catch (e) {
      _log("Handshake init error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  createHandshakeInit(threadID, bobBundle) {
    return this.initHandshake(threadID, bobBundle);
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

  // ── Sender-side handshake (bot initiates E2EE with a user) ────────────

  /**
   * Build a handshake_init message for the bot to send to a user.
   * Used when the bot (Alice) wants to start E2EE with a remote (Bob).
   * bobBundle must be a prekey_bundle payload received from the remote.
   *
   * Returns { wireMsg, sessionState }
   */
  initHandshake(threadID, bobBundle) {
    const tid = String(threadID);
    // Bot acts as Alice — we need Alice's IK
    const { SK, EKpub, opkId } = X3DH.senderX3DH(this.keyStore.IK, bobBundle);
    const st   = DR.initSender(SK, Buffer.from(bobBundle.spkPub, "base64"));
    this.sessionStore.set(tid, st);

    const initPayload = {
      v:      1,
      type:   "handshake_init",
      ikAPub: Buffer.from(this.keyStore.IK.pub).toString("base64"),
      ekAPub: EKpub,
      opkId
    };
    const wireMsg = MSG_PREFIX + Buffer.from(JSON.stringify(initPayload)).toString("base64");
    _log(`Handshake initiated for thread ${tid}.`);
    return wireMsg;
  }

  // ── Utility ───────────────────────────────────────────────────────────

  isLabyrinthMessage(body) {
    return this._isLabyrinthMessage(body);
  }

  _isLabyrinthMessage(body) {
    if (typeof body !== "string") return false;
    return body.startsWith(MSG_PREFIX);
  }

  hasSession(threadID) {
    return this.sessionStore.has(String(threadID));
  }

  dropSession(threadID) {
    this.sessionStore.delete(String(threadID));
    _log(`Session dropped for thread ${threadID}.`);
  }

  get PREFIX() { return MSG_PREFIX; }
}

module.exports = Labyrinth;
