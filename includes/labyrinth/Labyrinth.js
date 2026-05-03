"use strict";

/**
 * Labyrinth v3 — Merged E2EE Engine
 * ====================================
 * Merges ZAO's Labyrinth (Signal X3DH + Double Ratchet, X25519/Ed25519)
 * with Liberty Protocol (PIN passive mode, dual-prefix, auto-encrypt).
 *
 * Wire formats supported (detect + decode both):
 *   🔐ZAO|<base64-JSON>   — Signal Protocol (X3DH + Double Ratchet) — primary
 *   🔒E2EE:<base64-JSON>  — Liberty/PIN format — passive fallback
 *
 * Modes:
 *   signal  — Full X3DH + Double Ratchet (forward-secret, break-in recovery)
 *   pin     — Shared PIN → PBKDF2 → AES-256-GCM (simpler, works in groups)
 *   passive — Decrypt-only, using global PIN; no active session
 *
 * Session fingerprint (safety number):
 *   HMAC-SHA256(IK_A_pub || IK_B_pub) → 12 groups of 5 digits
 *   Inspired by Signal's safety numbers for out-of-band verification.
 */

const crypto = require("crypto");
const DR     = require("./DoubleRatchet");
const X3DH   = require("./X3DH");

const SIGNAL_PREFIX  = "🔐ZAO|";
const LIBERTY_PREFIX = "🔒E2EE:";
const PBKDF2_ITERS   = 210_000;

function _log(msg, level) {
  try {
    if (global.loggeryuki) {
      global.loggeryuki.log([
        { message: "[ LABYRINTH ]: ", color: ["red", "cyan"] },
        { message: msg, color: level === "warn" ? "yellow" : level === "error" ? "red" : "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log("[LABYRINTH]", msg);
}

// ── PIN crypto helpers ───────────────────────────────────────────────────────

function _pinDeriveKey(pin, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : crypto.randomBytes(32);
  const key  = crypto.pbkdf2Sync(
    Buffer.from(String(pin), "utf8"),
    salt, PBKDF2_ITERS, 32, "sha256"
  );
  return { key, saltHex: salt.toString("hex") };
}

function _pinEncryptPayload(plaintext, pin, saltHex) {
  const { key, saltHex: usedSalt } = _pinDeriveKey(pin, saltHex);
  const iv     = crypto.randomBytes(12);
  const c      = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct     = Buffer.concat([c.update(Buffer.from(plaintext, "utf8")), c.final()]);
  const tag    = c.getAuthTag();
  return { v: 1, type: "pin", salt: usedSalt, iv: iv.toString("hex"), ct: ct.toString("hex"), tag: tag.toString("hex") };
}

function _pinDecryptPayload(payload, pin) {
  const { key } = _pinDeriveKey(pin, payload.salt);
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(payload.iv, "hex"));
  d.setAuthTag(Buffer.from(payload.tag, "hex"));
  return Buffer.concat([d.update(Buffer.from(payload.ct, "hex")), d.final()]).toString("utf8");
}

// ── Wire format helpers ──────────────────────────────────────────────────────

function _encode(prefix, obj) {
  return prefix + Buffer.from(JSON.stringify(obj)).toString("base64");
}

function _decode(raw) {
  let payload = null;
  let prefix  = null;
  try {
    if (raw.startsWith(SIGNAL_PREFIX)) {
      prefix  = "signal";
      payload = JSON.parse(Buffer.from(raw.slice(SIGNAL_PREFIX.length), "base64").toString("utf8"));
    } else if (raw.startsWith(LIBERTY_PREFIX)) {
      prefix  = "liberty";
      payload = JSON.parse(Buffer.from(raw.slice(LIBERTY_PREFIX.length), "base64").toString("utf8"));
    }
  } catch (_) { return null; }
  if (!payload) return null;
  return { prefix, payload };
}

// ── Safety number (session fingerprint) ──────────────────────────────────────

function _safetyNumber(pubA, pubB) {
  // Deterministically order so both sides get same number
  const a = Buffer.from(pubA);
  const b = Buffer.from(pubB);
  const [first, second] = a.compare(b) <= 0 ? [a, b] : [b, a];
  const digest = crypto.createHmac("sha256", Buffer.alloc(32))
    .update(first).update(second).digest();
  // 12 groups of 5 decimal digits
  const groups = [];
  for (let i = 0; i < 6; i++) {
    const num = digest.readUInt32BE(i * 4) % 100000;
    groups.push(String(num).padStart(5, "0"));
  }
  return groups.slice(0, 3).join(" ") + "\n" + groups.slice(3).join(" ");
}

// ── Main Labyrinth class ─────────────────────────────────────────────────────

class Labyrinth {
  constructor(keyStore, sessionStore) {
    this.keyStore     = keyStore;
    this.sessionStore = sessionStore;
    this._startTime   = Date.now();
    this._msgSent     = 0;
    this._msgRecv     = 0;
    this._handshakes  = 0;

    // PIN mode state
    this._globalPin     = null;   // set by setGlobalPin()
    this._pinSessions   = {};     // threadID → { pin, saltHex }
    this._autoEncrypt   = {};     // threadID → bool (auto-encrypt outgoing)
    this._peerIKpubs    = {};     // threadID → peer's IK pub (base64) for fingerprint

    // Liberty-compat: accept both prefixes on decrypt
    this._decodeAny = _decode;
  }

  // ── PIN API ──────────────────────────────────────────────────────────────

  setGlobalPin(pin) {
    this._globalPin = pin ? String(pin).trim() : null;
    _log(this._globalPin ? "Global PIN set." : "Global PIN cleared.");
  }

  getGlobalPin() { return this._globalPin; }

  setPinSession(threadID, pin) {
    const tid = String(threadID);
    const { saltHex } = _pinDeriveKey(pin);
    this._pinSessions[tid] = { pin: String(pin), saltHex };
    _log(`PIN session set for thread ${tid}.`);
  }

  clearPinSession(threadID) {
    delete this._pinSessions[String(threadID)];
  }

  hasPinSession(threadID) {
    return !!this._pinSessions[String(threadID)];
  }

  // ── Auto-encrypt toggle ──────────────────────────────────────────────────

  setAutoEncrypt(threadID, enabled) {
    const tid = String(threadID);
    this._autoEncrypt[tid] = !!enabled;
    _log(`Auto-encrypt ${enabled ? "ON" : "OFF"} for thread ${tid}.`);
  }

  isAutoEncrypt(threadID) {
    return !!this._autoEncrypt[String(threadID)];
  }

  // ── Safety number ────────────────────────────────────────────────────────

  getSafetyNumber(threadID) {
    const tid     = String(threadID);
    const myPub   = this.keyStore.IK ? this.keyStore.IK.pub : null;
    const peerPub = this._peerIKpubs[tid]
      ? Buffer.from(this._peerIKpubs[tid], "base64")
      : null;
    if (!myPub || !peerPub) return null;
    try { return _safetyNumber(myPub, peerPub); } catch (_) { return null; }
  }

  // ── Bundle / Signal Handshake ────────────────────────────────────────────

  buildBundleMessage() {
    const bundle  = X3DH.buildPrekeyBundle(this.keyStore);
    return _encode(SIGNAL_PREFIX, { v: 1, type: "prekey_bundle", bundle });
  }

  initHandshake(threadID, bobBundle, firstPlaintext) {
    const tid = String(threadID);
    const { SK, EKpub, opkId } = X3DH.senderX3DH(this.keyStore.IK, bobBundle);
    const st = DR.initSender(SK, Buffer.from(bobBundle.spkPub, "base64"));
    this.sessionStore.set(tid, st);

    const initPayload = {
      v: 1, type: "handshake_init",
      ikAPub: Buffer.from(this.keyStore.IK.pub).toString("base64"),
      ekAPub: EKpub,
      opkId
    };
    if (firstPlaintext != null) {
      const { header, cipher } = DR.encrypt(st, String(firstPlaintext));
      initPayload.firstMsg = { header, cipher };
      this.sessionStore.set(tid, st);
      this._msgSent++;
    }

    this._handshakes++;
    _log(`Handshake initiated for thread ${tid}.`);
    return _encode(SIGNAL_PREFIX, initPayload);
  }

  createHandshakeInit(threadID, bobBundle) {
    return this.initHandshake(threadID, bobBundle);
  }

  buildHandshakeAck(threadID, firstPlaintext) {
    return _encode(SIGNAL_PREFIX, {
      v: 1, type: "handshake_ack",
      threadID: String(threadID),
      firstPlaintext: firstPlaintext || null
    });
  }

  // ── Encrypt ──────────────────────────────────────────────────────────────

  encrypt(threadID, plaintext) {
    const tid = String(threadID);
    const st  = this.sessionStore.get(tid);
    if (!st) return null;
    try {
      const { header, cipher } = DR.encrypt(st, String(plaintext));
      this.sessionStore.set(tid, st);
      this._msgSent++;
      return _encode(SIGNAL_PREFIX, { v: 1, type: "msg", header, cipher });
    } catch (e) {
      _log("Encrypt error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  encryptOutgoing(threadID, plaintext) {
    return this.encrypt(threadID, plaintext);
  }

  // ── PIN Encrypt ──────────────────────────────────────────────────────────

  pinEncrypt(threadID, plaintext) {
    const tid   = String(threadID);
    const psess = this._pinSessions[tid];
    const pin   = (psess && psess.pin) || this._globalPin;
    if (!pin) return null;
    try {
      const payload = _pinEncryptPayload(plaintext, pin, psess ? psess.saltHex : undefined);
      return _encode(SIGNAL_PREFIX, payload);
    } catch (e) {
      _log("PIN encrypt error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  // ── Smart outgoing encrypt ───────────────────────────────────────────────
  // Tries Signal session first, then PIN mode, returns null if neither available.

  encryptSmart(threadID, plaintext) {
    const tid = String(threadID);
    if (this.sessionStore.has(tid)) return this.encrypt(tid, plaintext);
    if (this._pinSessions[tid] || this._globalPin) return this.pinEncrypt(tid, plaintext);
    return null;
  }

  // ── Decrypt (unified — handles both prefixes, all payload types) ─────────

  decrypt(threadID, body) {
    const tid = String(threadID);

    const parsed = _decode(body);
    if (!parsed) return null;
    const { payload } = parsed;
    if (!payload || !payload.v) return null;

    // ── PIN message (from either prefix) ────────────────────────────────
    if (payload.type === "pin") {
      return this._handlePin(tid, payload);
    }

    // ── Signal Protocol messages ─────────────────────────────────────────
    switch (payload.type) {
      case "handshake_init": return this._handleHandshakeInit(tid, payload);
      case "handshake_ack":  return { msgType: "handshake_ack", plaintext: payload.firstPlaintext || null };
      case "prekey_bundle":  return null;
      case "msg":            return this._handleMsg(tid, payload);
      // Liberty compat types
      case "x3dh_init":      return null; // not used in this engine (different curve)
      case "handshake":      return null; // Liberty handshake — bundle-only, no session
      default:               return null;
    }
  }

  _handlePin(tid, payload) {
    // Try thread PIN first, then global PIN
    const tryPins = [];
    const psess = this._pinSessions[tid];
    if (psess && psess.pin) tryPins.push(psess.pin);
    if (this._globalPin && !(psess && psess.pin === this._globalPin)) {
      tryPins.push(this._globalPin);
    }

    for (const pin of tryPins) {
      try {
        const plaintext = _pinDecryptPayload(payload, pin);
        this._msgRecv++;
        // Auto-establish pin session if global PIN worked
        if (!this._pinSessions[tid] && pin === this._globalPin) {
          this.setPinSession(tid, pin);
        }
        return { msgType: "pin_msg", plaintext };
      } catch (_) { /* wrong pin, try next */ }
    }

    _log(`PIN decrypt failed for thread ${tid} — wrong PIN or no PIN set.`, "warn");
    return { msgType: "pin_fail", plaintext: null };
  }

  _handleHandshakeInit(tid, payload) {
    try {
      const SK = X3DH.receiverX3DH(this.keyStore, payload);
      const bobRatchetKP = { pub: this.keyStore.SPK.pub, priv: this.keyStore.SPK.priv };
      const st = DR.initReceiver(SK, bobRatchetKP);

      // Store peer IK for safety number
      if (payload.ikAPub) {
        this._peerIKpubs[tid] = payload.ikAPub;
      }

      // Consume OPK synchronously (replay protection)
      if (payload.opkId !== null && payload.opkId !== undefined) {
        const before = this.keyStore.OPKs.length;
        this.keyStore.OPKs = this.keyStore.OPKs.filter(o => String(o.id) !== String(payload.opkId));
        if (this.keyStore.OPKs.length === before) {
          _log(`OPK ${payload.opkId} not found — may be replayed.`, "warn");
        }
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
      _log(`Signal handshake completed for thread ${tid}.`);
      return { msgType: "handshake_init", plaintext: firstPlaintext };
    } catch (e) {
      _log("Handshake init error for " + tid + ": " + (e.message || e), "warn");
      return null;
    }
  }

  _handleMsg(tid, payload) {
    const st = this.sessionStore.get(tid);
    if (!st) {
      _log("No Signal session for thread " + tid + ".", "warn");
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

  // ── Passive decrypt (Liberty compat) — try body against global PIN ────────

  tryPassiveDecrypt(body) {
    const parsed = _decode(body);
    if (!parsed) return null;
    const { payload } = parsed;
    if (!payload || payload.type !== "pin") return null;
    if (!this._globalPin) return null;
    try {
      return _pinDecryptPayload(payload, this._globalPin);
    } catch (_) {
      return null;
    }
  }

  // ── Session management ───────────────────────────────────────────────────

  hasSession(threadID) {
    return this.sessionStore.has(String(threadID));
  }

  hasAnySession(threadID) {
    const tid = String(threadID);
    return this.sessionStore.has(tid) || !!this._pinSessions[tid] || !!this._globalPin;
  }

  dropSession(threadID) {
    const tid = String(threadID);
    this.sessionStore.delete(tid);
    delete this._pinSessions[tid];
    delete this._autoEncrypt[tid];
    delete this._peerIKpubs[tid];
    _log(`All sessions dropped for thread ${threadID}.`);
  }

  listSessions() {
    const signal = Object.keys(this.sessionStore._sessions || {});
    const pin    = Object.keys(this._pinSessions);
    const all    = new Set([...signal, ...pin]);
    return [...all];
  }

  getSessionInfo(threadID) {
    const tid = String(threadID);
    const sig = this.sessionStore.has(tid);
    const pin = !!this._pinSessions[tid];
    if (!sig && !pin) return null;
    const st = sig ? this.sessionStore.get(tid) : null;
    return {
      threadID,
      hasSession:    sig || pin,
      mode:          sig ? "signal-x3dh" : "pin",
      msgSent:       st ? st.Ns : 0,
      msgRecv:       st ? st.Nr : 0,
      autoEncrypt:   !!this._autoEncrypt[tid],
      hasSafetyNum:  !!(sig && this._peerIKpubs[tid])
    };
  }

  // ── Wire format helpers ──────────────────────────────────────────────────

  isLabyrinthMessage(body) {
    return typeof body === "string" && (
      body.startsWith(SIGNAL_PREFIX) || body.startsWith(LIBERTY_PREFIX)
    );
  }

  get PREFIX() { return SIGNAL_PREFIX; }
  get LIBERTY_PREFIX() { return LIBERTY_PREFIX; }

  // ── Status ───────────────────────────────────────────────────────────────

  getStatus() {
    const sessions = this.listSessions();
    const pinSess  = Object.keys(this._pinSessions).length;
    const autoEnc  = Object.values(this._autoEncrypt).filter(Boolean).length;
    return {
      active:         true,
      protocol:       "Signal Protocol v3 (X3DH + Double Ratchet) + PIN passive mode",
      cipher:         "AES-256-GCM",
      curve:          "X25519 / Ed25519",
      sessions:       sessions.length,
      signalSessions: sessions.length - pinSess,
      pinSessions:    pinSess,
      autoEncThreads: autoEnc,
      handshakes:     this._handshakes,
      msgSent:        this._msgSent,
      msgRecv:        this._msgRecv,
      opksAvailable:  this.keyStore.OPKs.length,
      hasPin:         !!(this.keyStore._pin),
      hasGlobalPin:   !!this._globalPin,
      uptimeMs:       Date.now() - this._startTime,
      identityKey:    this.keyStore.IK
        ? Buffer.from(this.keyStore.IK.pub).toString("base64").slice(0, 20) + "…"
        : "unknown"
    };
  }
}

module.exports = Labyrinth;
module.exports.SIGNAL_PREFIX  = SIGNAL_PREFIX;
module.exports.LIBERTY_PREFIX = LIBERTY_PREFIX;
