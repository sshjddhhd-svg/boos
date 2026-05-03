module.exports.config = {
  name: "e2eeAutoHandler",
  version: "1.1.0",
  credits: "ZAO Labyrinth / Liberty Protocol port",
  description: "Auto-handles Labyrinth E2EE handshakes and logs encrypted session activity",
  eventType: ["message"]
};

module.exports.run = async function ({ api, event }) {
  try {
    const body     = event.body || "";
    const lab      = global._labyrinth || null;
    const threadID = event.threadID;
    const senderID = event.senderID || event.userID;

    // ── Handle completed handshake (flagged by MqttPatch) ──────────────────
    if (event._e2eeHandshakeDone) {
      // MqttPatch already fired global._labyrinthHandshakeCb (confirmation msg).
      // Here we just log it so the panel can see it.
      try {
        if (global.loggeryuki) {
          global.loggeryuki.log([
            { message: "[ E2EE ]: ", color: ["red", "cyan"] },
            { message: `Handshake completed — thread ${threadID} is now E2EE protected.`, color: "green" }
          ]);
        }
      } catch (_) {}
      return;
    }

    // ── Handle incoming 🔐ZAO| prefix that wasn't already handled ──────────
    // This only fires if MqttPatch is NOT installed (fallback path).
    if (body.startsWith("🔐ZAO|") && !event._e2eeDecrypted) {
      if (!lab) return;

      const result = lab.decrypt(threadID, body);
      if (!result) {
        // Unknown session — prompt the user
        return api.sendMessage(
          "🔒 Received an encrypted message but no E2EE session exists for this thread.\n" +
          "Use `.e2ee bundle` to start a session.",
          threadID
        ).catch(() => {});
      }

      if (result.msgType === "handshake_init") {
        // Session established — reply with confirmation
        return api.sendMessage(
          "🔐 E2EE Session Established!\n" +
          "This thread is now protected by Signal Protocol (X3DH + Double Ratchet).\n" +
          (result.plaintext ? "\n📩 First message: " + result.plaintext : ""),
          threadID
        ).catch(() => {});
      }

      // For regular decrypted messages — the message is already injected by MqttPatch.
      // If we're here it means MqttPatch wasn't active — the body is still wire format.
      // Replace event.body so downstream command handlers see the plaintext.
      if (result.plaintext != null) {
        event.body = result.plaintext;
        event._e2eeDecrypted = true;
      }
      return;
    }

    // ── FB-native Labyrinth E2EE (000000 body) ──────────────────────────────
    if (event._fbE2eeEncrypted) {
      // MqttPatch.tryFetchEncryptedMessage is called from listen.js.
      // This handler just silently acknowledges — no action needed here.
      return;
    }

  } catch (err) {
    // E2EE handler must never crash the bot
    try {
      if (global.loggeryuki) {
        global.loggeryuki.log([
          { message: "[ E2EE-EVT ]: ", color: ["red", "cyan"] },
          { message: "Event handler error: " + (err.message || err), color: "yellow" }
        ]);
      }
    } catch (_) {}
  }
};
