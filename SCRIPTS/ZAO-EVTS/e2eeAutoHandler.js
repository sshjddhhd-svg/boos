module.exports.config = {
  name:        "e2eeAutoHandler",
  version:     "3.0.0",
  credits:     "ZAO Labyrinth v3 / merged Signal + Liberty Protocol",
  description: "Auto-handles incoming E2EE messages — both ZAO Signal and Liberty PIN formats",
  eventType:   ["message"]
};

const SIGNAL_PFX  = "🔐ZAO|";
const LIBERTY_PFX = "🔒E2EE:";

module.exports.run = async function ({ api, event }) {
  try {
    // Guard against the E2EE init race — if labyrinth hasn't finished
    // initialising yet (global._e2eeReady=false) there is nothing we can do.
    if (global._e2eeReady === false) return;

    const body     = event.body || "";
    const lab      = global._labyrinth || null;
    const threadID = event.threadID;
    const senderID = String(event.senderID || event.userID || "");

    // ── Already handled by MqttPatch (normal path) ──────────────────────────
    if (event._e2eeHandshakeDone) {
      // MqttPatch fired the confirmation. Just log.
      _log(`Handshake done — thread ${threadID} is E2EE protected.`, "green");
      return;
    }

    if (event._e2eeDecrypted) {
      // Already decrypted by MqttPatch — body is plaintext; nothing to do.
      _log(`Message decrypted by patch — thread ${threadID}.`, "white");
      return;
    }

    if (event._e2eePinFail) {
      // MqttPatch tried all PINs and failed — let user know
      if (lab) {
        await _safeReply(api, threadID,
          "🔒 PIN-encrypted message received but no matching PIN found.\n" +
          "Set the shared PIN: .e2ee pin set <pin>"
        );
      }
      return;
    }

    if (event._e2eeFailedDecrypt) {
      // Signal decrypt failed — prompt to re-handshake
      if (lab) {
        await _safeReply(api, threadID,
          "🔒 Encrypted message received but decryption failed.\n" +
          "The session may have expired. To re-establish:\n" +
          "  .e2ee bundle  →  share with peer  →  .e2ee handshake <their init>"
        );
      }
      return;
    }

    // ── Fallback path: MqttPatch not installed / missed ─────────────────────

    const isZAO     = body.startsWith(SIGNAL_PFX);
    const isLiberty = body.startsWith(LIBERTY_PFX);

    if (!isZAO && !isLiberty) {
      // FB native E2EE sentinel handled elsewhere; or not an E2EE message
      return;
    }

    if (!lab) return;

    const result = lab.decrypt(threadID, body);

    if (!result) {
      await _safeReply(api, threadID,
        "🔒 Encrypted message received — no active session for this thread.\n" +
        "Use `.e2ee bundle` to start a new session."
      );
      return;
    }

    // ── Handshake completed ───────────────────────────────────────────────
    if (result.msgType === "handshake_init" || result.msgType === "handshake_ack") {
      event._e2eeHandshakeDone = true;
      event._e2eeDecrypted     = true;

      const sn    = lab.getSafetyNumber ? lab.getSafetyNumber(threadID) : null;
      const lines = [
        "🔐 E2EE Session Established!",
        "Signal Protocol (X3DH + Double Ratchet, AES-256-GCM) is active.",
        result.plaintext ? "\n📩 First message: " + result.plaintext : null,
        sn ? "\n🔑 Safety Number:\n" + sn : null,
        "\nUse .e2ee send <msg> or .e2ee autoencrypt on"
      ].filter(l => l !== null);

      await _safeReply(api, threadID, lines.join("\n"));
      _log(`Handshake (fallback) — thread ${threadID}.`, "green");
      return;
    }

    // ── PIN message ───────────────────────────────────────────────────────
    if (result.msgType === "pin_msg") {
      if (result.plaintext != null) {
        event.body           = result.plaintext;
        event._e2eeDecrypted = true;
        event._e2eeType      = "pin_msg";
        _log(`PIN msg decrypted (fallback) — thread ${threadID}.`);
      }
      return;
    }

    if (result.msgType === "pin_fail") {
      await _safeReply(api, threadID,
        "🔒 PIN-encrypted message received but PIN did not match.\n" +
        "Set the correct PIN: .e2ee pin set <pin>"
      );
      return;
    }

    // ── Normal decrypted message ───────────────────────────────────────────
    if (result.plaintext != null) {
      event.body           = result.plaintext;
      event._e2eeDecrypted = true;
      event._e2eeType      = result.msgType;
      _log(`E2EE msg decrypted (fallback) — thread ${threadID}.`);
      return;
    }

  } catch (err) {
    _log("Event handler error: " + (err.message || err), "warn");
  }
};

// ── Helpers ──────────────────────────────────────────────────────────────────

function _log(msg, color) {
  try {
    if (global.loggeryuki) {
      global.loggeryuki.log([
        { message: "[ E2EE-EVT ]: ", color: ["red", "cyan"] },
        { message: msg, color: color || "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log("[E2EE-EVT]", msg);
}

async function _safeReply(api, threadID, msg) {
  try {
    if (api && typeof api.sendMessage === "function") {
      await api.sendMessage(msg, threadID).catch(() => {});
    }
  } catch (_) {}
}
