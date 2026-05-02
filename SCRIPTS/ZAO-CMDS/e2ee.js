module.exports.config = {
  name: "e2ee",
  version: "2.0.0",
  hasPermssion: 0,
  credits: "SAIM / ZAO Labyrinth",
  description: "Signal Protocol E2EE — X3DH handshake + Double Ratchet encrypted messaging",
  commandCategory: "Security",
  usages: "bundle | handshake <bundle_b64> | send <msg> | status | drop | list",
  cooldowns: 3
};

module.exports.run = async function ({ api, event, args }) {
  const { threadID, messageID, senderID } = event;

  const lab = (() => { try { return global._labyrinth || null; } catch (_) { return null; } })();

  const action = (args[0] || "status").toLowerCase().trim();

  // ── status ────────────────────────────────────────────────────────────────
  if (action === "status") {
    const lines = ["🔐 *Labyrinth E2EE — Signal Protocol*", ""];

    if (!lab) {
      lines.push("⚠️  Labyrinth E2EE is disabled.");
      lines.push("Enable it by setting `labyrinth.enabled = true` in ZAO-SETTINGS.json.");
    } else {
      const hasSession = lab.hasSession(threadID);
      const cfg        = (global.config && global.config.labyrinth) || {};
      lines.push(`• Engine:       ✅ Active`);
      lines.push(`• Session:      ${hasSession ? "🔒 Established" : "🔓 None"}`);
      lines.push(`• PIN:          ${cfg.pin ? "🔑 Set" : "⚠️ Not set (keys unencrypted)"}`);
      lines.push("");
      lines.push("📌 Commands:");
      lines.push("  .e2ee bundle          — send your prekey bundle to a peer");
      lines.push("  .e2ee handshake <b64> — process a peer's handshake_init");
      lines.push("  .e2ee send <message>  — send encrypted message to this thread");
      lines.push("  .e2ee drop            — destroy this thread's session");
      lines.push("  .e2ee list            — list all active sessions (admin)");
    }
    return api.sendMessage(lines.join("\n"), threadID, messageID);
  }

  if (!lab) {
    return api.sendMessage(
      "⚠️ Labyrinth E2EE is not active.\nSet `labyrinth.enabled = true` in ZAO-SETTINGS.json and restart.",
      threadID, messageID
    );
  }

  // ── bundle — publish bot's prekey bundle ──────────────────────────────────
  if (action === "bundle") {
    try {
      const bundleMsg = lab.buildBundleMessage();
      return api.sendMessage(
        "🔑 *ZAO Prekey Bundle* (Signal X3DH)\n\n" +
        "Send this to the peer who wants to initiate E2EE with the bot.\n" +
        "They should use `.e2ee handshake <bundle>` after receiving their bundle from you.\n\n" +
        bundleMsg,
        threadID, messageID
      );
    } catch (e) {
      return api.sendMessage("❌ Failed to build bundle: " + (e.message || e), threadID, messageID);
    }
  }

  // ── handshake — process peer's handshake_init message ────────────────────
  if (action === "handshake") {
    const raw = args.slice(1).join("").trim();
    if (!raw) {
      return api.sendMessage(
        "⚠️ Provide the peer's handshake message.\nUsage: .e2ee handshake <🔐ZAO|...>",
        threadID, messageID
      );
    }
    try {
      const result = lab.decrypt(threadID, raw.startsWith("🔐ZAO|") ? raw : "🔐ZAO|" + raw);
      if (!result) {
        return api.sendMessage(
          "❌ Could not process handshake. Make sure the message is a valid 🔐ZAO| handshake_init.",
          threadID, messageID
        );
      }
      const lines = [
        "✅ *E2EE Session Established!*",
        "",
        "🔒 This thread is now protected by Signal Protocol.",
        "  • Key Exchange: X3DH (Extended Triple Diffie-Hellman)",
        "  • Cipher:       AES-256-GCM",
        "  • Forward secrecy: Double Ratchet ✓",
        ""
      ];
      if (result.plaintext) lines.push("📩 First encrypted message: " + result.plaintext);
      return api.sendMessage(lines.join("\n"), threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ Handshake error: " + (e.message || e), threadID, messageID);
    }
  }

  // ── send — encrypt and send a message ────────────────────────────────────
  if (action === "send") {
    const plaintext = args.slice(1).join(" ").trim();
    if (!plaintext) {
      return api.sendMessage("⚠️ Usage: .e2ee send <your message>", threadID, messageID);
    }
    if (!lab.hasSession(threadID)) {
      return api.sendMessage(
        "🔓 No E2EE session for this thread.\n" +
        "Ask the peer to initiate a handshake first, or use `.e2ee bundle` to share your bundle.",
        threadID, messageID
      );
    }
    try {
      const encrypted = lab.encrypt(threadID, plaintext);
      if (!encrypted) throw new Error("Encryption returned null");
      return api.sendMessage(encrypted, threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ Encrypt error: " + (e.message || e), threadID, messageID);
    }
  }

  // ── drop — destroy session for this thread ────────────────────────────────
  if (action === "drop") {
    if (!lab.hasSession(threadID)) {
      return api.sendMessage("⚠️ No active session for this thread.", threadID, messageID);
    }
    lab.dropSession(threadID);
    return api.sendMessage("🔓 E2EE session destroyed for this thread.", threadID, messageID);
  }

  // ── list — show all sessions (admin only) ─────────────────────────────────
  if (action === "list") {
    const isAdmin = (global.config.ADMINBOT || []).map(String).includes(String(senderID));
    if (!isAdmin) {
      return api.sendMessage("⛔ Admin only.", threadID, messageID);
    }
    try {
      const store    = lab.sessionStore;
      const sessions = Object.keys(store._sessions || {});
      if (sessions.length === 0) {
        return api.sendMessage("📋 No active E2EE sessions.", threadID, messageID);
      }
      let msg = `🔒 Active E2EE sessions (${sessions.length}):\n`;
      sessions.forEach((tid, i) => { msg += `${i + 1}. Thread: ${tid}\n`; });
      return api.sendMessage(msg.trim(), threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ Error: " + (e.message || e), threadID, messageID);
    }
  }

  return api.sendMessage(
    "❓ Unknown action.\nUsage: bundle | handshake <b64> | send <msg> | status | drop | list",
    threadID, messageID
  );
};
