"use strict";

/**
 * Double Ratchet Algorithm
 * ========================
 * Based on Signal Protocol spec (https://signal.org/docs/specifications/doubleratchet/)
 * Uses X25519 + HKDF-SHA256 + AES-256-GCM
 *
 * KDF chains:
 *   KDF_RK(rk, dh_out) → HKDF(salt=rk, ikm=dh_out, info="ZAOLabyrinth-RootKey") → [rk', ck]
 *   KDF_CK(ck)         → HMAC-SHA256 based KDF → [ck', mk]
 */

const crypto = require("crypto");

const ROOT_INFO    = Buffer.from("ZAOLabyrinth-RootKey-v1");
const CHAIN_CONST_CK = Buffer.from([0x02]);  // for next chain key
const CHAIN_CONST_MK = Buffer.from([0x01]);  // for message key
const MAX_SKIP      = 1000;                   // max skipped messages to cache

// ── Low-level crypto helpers ────────────────────────────────────────────────

function hkdf(ikm, salt, info, length) {
  return crypto.hkdfSync("sha256", ikm, salt, info, length);
}

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function dh(privKeyDer, pubKeyDer) {
  const priv = crypto.createPrivateKey({ key: Buffer.from(privKeyDer), format: "der", type: "pkcs8" });
  const pub  = crypto.createPublicKey({  key: Buffer.from(pubKeyDer),  format: "der", type: "spki" });
  return crypto.diffieHellman({ privateKey: priv, publicKey: pub });
}

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  return {
    pub:  publicKey.export({ type: "spki",  format: "der" }),
    priv: privateKey.export({ type: "pkcs8", format: "der" })
  };
}

// ── KDF chains ────────────────────────────────────────────────────────────

function KDF_RK(rk, dhOut) {
  // → [rootKey, chainKey]
  const derived = Buffer.from(hkdf(dhOut, rk, ROOT_INFO, 64));
  return [derived.slice(0, 32), derived.slice(32, 64)];
}

function KDF_CK(ck) {
  const ckBuf = Buffer.from(ck);
  // → [nextChainKey, messageKey]
  return [
    hmac(ckBuf, CHAIN_CONST_CK),
    hmac(ckBuf, CHAIN_CONST_MK)
  ];
}

// ── Message encrypt / decrypt ────────────────────────────────────────────

function encryptMessage(mk, plaintext, headerBytes) {
  const iv      = crypto.randomBytes(12);
  const cipher  = crypto.createCipheriv("aes-256-gcm", Buffer.from(mk), iv);
  cipher.setAAD(headerBytes);
  const ct  = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString("base64"), ct: ct.toString("base64"), tag: tag.toString("base64") };
}

function decryptMessage(mk, { iv, ct, tag }, headerBytes) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(mk), Buffer.from(iv, "base64"));
  decipher.setAAD(headerBytes);
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(ct, "base64")),
    decipher.final()
  ]).toString("utf8");
}

// ── Header ───────────────────────────────────────────────────────────────

function encodeHeader(dhPub, pn, n) {
  return Buffer.from(JSON.stringify({ dh: Buffer.from(dhPub).toString("base64"), pn, n }));
}

function decodeHeader(buf) {
  const obj = JSON.parse(Buffer.from(buf).toString("utf8"));
  return { dh: Buffer.from(obj.dh, "base64"), pn: obj.pn, n: obj.n };
}

// ── State helpers ─────────────────────────────────────────────────────────

function newState() {
  return {
    DHs:       null,   // { pub, priv }
    DHr:       null,   // Buffer (public key DER)
    RK:        null,   // Buffer 32
    CKs:       null,   // Buffer 32 (sending chain key)
    CKr:       null,   // Buffer 32 (receiving chain key)
    Ns:        0,
    Nr:        0,
    PN:        0,
    MKSKIPPED: {}      // key: "dhPub:n" → { mk, expires }
  };
}

function serializeState(st) {
  if (!st) return null;
  return {
    DHs:       st.DHs ? { pub: b64(st.DHs.pub), priv: b64(st.DHs.priv) } : null,
    DHr:       st.DHr ? b64(st.DHr) : null,
    RK:        st.RK  ? b64(st.RK)  : null,
    CKs:       st.CKs ? b64(st.CKs) : null,
    CKr:       st.CKr ? b64(st.CKr) : null,
    Ns: st.Ns, Nr: st.Nr, PN: st.PN,
    MKSKIPPED: (() => {
      const out = {};
      for (const [k, v] of Object.entries(st.MKSKIPPED || {})) {
        out[k] = { mk: b64(v.mk), expires: v.expires };
      }
      return out;
    })()
  };
}

function deserializeState(obj) {
  if (!obj) return null;
  const st = newState();
  if (obj.DHs) st.DHs = { pub: db64(obj.DHs.pub), priv: db64(obj.DHs.priv) };
  if (obj.DHr) st.DHr = db64(obj.DHr);
  if (obj.RK)  st.RK  = db64(obj.RK);
  if (obj.CKs) st.CKs = db64(obj.CKs);
  if (obj.CKr) st.CKr = db64(obj.CKr);
  st.Ns = obj.Ns || 0;
  st.Nr = obj.Nr || 0;
  st.PN = obj.PN || 0;
  for (const [k, v] of Object.entries(obj.MKSKIPPED || {})) {
    st.MKSKIPPED[k] = { mk: db64(v.mk), expires: v.expires };
  }
  return st;
}

function b64(buf) { return Buffer.from(buf).toString("base64"); }
function db64(s)  { return Buffer.from(s, "base64"); }

// ── Initialise state (sender side — after X3DH) ──────────────────────────

/**
 * initSender: Alice initialises after X3DH
 * @param {Buffer} SK        - shared secret from X3DH
 * @param {Buffer} bobDHPub  - Bob's ratchet public key (DER)
 */
function initSender(SK, bobDHPub) {
  const st    = newState();
  st.DHs      = generateKeyPair();
  st.DHr      = Buffer.from(bobDHPub);
  const dhOut = dh(st.DHs.priv, st.DHr);
  [st.RK, st.CKs] = KDF_RK(SK, dhOut);
  return st;
}

/**
 * initReceiver: Bob initialises after X3DH
 * @param {Buffer} SK        - shared secret from X3DH
 * @param {Object} bobKP     - Bob's ratchet key pair { pub, priv }
 */
function initReceiver(SK, bobKP) {
  const st = newState();
  st.DHs   = { pub: Buffer.from(bobKP.pub), priv: Buffer.from(bobKP.priv) };
  st.RK    = Buffer.from(SK);
  return st;
}

// ── Encrypt ───────────────────────────────────────────────────────────────

function encrypt(state, plaintext) {
  let mk;
  [state.CKs, mk] = KDF_CK(state.CKs);
  const header      = encodeHeader(state.DHs.pub, state.PN, state.Ns);
  state.Ns++;
  const cipherData  = encryptMessage(mk, plaintext, header);
  return {
    header:  header.toString("base64"),
    cipher:  cipherData
  };
}

// ── Decrypt ───────────────────────────────────────────────────────────────

function _skipMsgKeys(state, until) {
  if (until - state.Nr > MAX_SKIP) throw new Error("DR: too many skipped messages");
  if (state.CKr) {
    while (state.Nr < until) {
      let mk;
      [state.CKr, mk] = KDF_CK(state.CKr);
      const key = b64(state.DHr) + ":" + state.Nr;
      state.MKSKIPPED[key] = { mk: Buffer.from(mk), expires: Date.now() + 7 * 24 * 3600 * 1000 };
      state.Nr++;
    }
  }
}

function _trySkippedKeys(state, headerBuf, cipherData) {
  const { dh: dhPub, n } = decodeHeader(headerBuf);
  const key = b64(dhPub) + ":" + n;
  if (state.MKSKIPPED[key]) {
    const mk = state.MKSKIPPED[key].mk;
    delete state.MKSKIPPED[key];
    return decryptMessage(mk, cipherData, headerBuf);
  }
  return null;
}

function decrypt(state, { header, cipher }) {
  const headerBuf = Buffer.from(header, "base64");
  const { dh: dhPub, pn, n } = decodeHeader(headerBuf);

  // 1. Try skipped message keys
  const fromSkipped = _trySkippedKeys(state, headerBuf, cipher);
  if (fromSkipped !== null) return fromSkipped;

  // 2. New DH ratchet step if needed
  const isNewDH = !state.DHr || b64(state.DHr) !== b64(dhPub);
  if (isNewDH) {
    _skipMsgKeys(state, pn);
    state.PN  = state.Ns;
    state.Ns  = 0;
    state.Nr  = 0;
    state.DHr = Buffer.from(dhPub);
    const dhOut1 = dh(state.DHs.priv, state.DHr);
    [state.RK, state.CKr] = KDF_RK(state.RK, dhOut1);
    state.DHs = generateKeyPair();
    const dhOut2 = dh(state.DHs.priv, state.DHr);
    [state.RK, state.CKs] = KDF_RK(state.RK, dhOut2);
  }

  // 3. Skip up to n
  _skipMsgKeys(state, n);

  // 4. Decrypt
  let mk;
  [state.CKr, mk] = KDF_CK(state.CKr);
  state.Nr++;

  return decryptMessage(mk, cipher, headerBuf);
}

// ── Prune expired skipped keys ────────────────────────────────────────────

function pruneSkipped(state) {
  const now = Date.now();
  for (const k of Object.keys(state.MKSKIPPED)) {
    if (state.MKSKIPPED[k].expires < now) delete state.MKSKIPPED[k];
  }
}

module.exports = {
  generateKeyPair,
  initSender,
  initReceiver,
  encrypt,
  decrypt,
  serializeState,
  deserializeState,
  pruneSkipped,
  KDF_RK,
  dh,
  newState
};
