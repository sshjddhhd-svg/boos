module.exports.config = {
  name: "e2ee",
  version: "2.2.0",
  hasPermssion: 0,
  credits: "SAIM / ZAO Labyrinth",
  description: "Signal Protocol E2EE — X3DH handshake + Double Ratchet encrypted messaging",
  commandCategory: "Security",
  usages: "bundle | handshake <msg> | send <msg> | selftest | status | drop | list",
  cooldowns: 3
};

const MSG_PREFIX = "🔐ZAO|";

function _parseWire(raw) {
  try {
    const b64 = raw.startsWith(MSG_PREFIX) ? raw.slice(MSG_PREFIX.length) : raw;
    return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch (_) { return null; }
}

// ── Admin check helper ───────────────────────────────────────────────────────
// FIX: check both camelCase and UPPERCASE variants used across ZAO config
function _isAdmin(senderID) {
  try {
    const cfg = global.config || {};
    const admins = [
      ...(cfg.adminBot      || []),
      ...(cfg.ADMINBOT      || []),
      ...(cfg.admin         || []),
      ...(cfg.superAdmin    || []),
      ...(cfg.superAdminBot || [])
    ].map(String);
    return admins.includes(String(senderID));
  } catch (_) {
    return false;
  }
}

module.exports.run = async function ({ api, event, args }) {
  const { threadID, messageID, senderID } = event;

  const lab = (() => { try { return global._labyrinth || null; } catch (_) { return null; } })();

  const action = (args[0] || "status").toLowerCase().trim();

  // ── status ────────────────────────────────────────────────────────────────
  if (action === "status") {
    const lines = ["🔐 Labyrinth E2EE — Signal Protocol", ""];
    if (!lab) {
      lines.push("⚠️  Labyrinth E2EE is disabled.");
      lines.push("Set labyrinth.enabled = true in ZAO-SETTINGS.json.");
    } else {
      const hasSession = lab.hasSession(threadID);
      const cfg = (global.config && global.config.labyrinth) || {};
      const st  = lab.getStatus ? lab.getStatus() : {};
      lines.push(`• Engine:     ✅ Active`);
      lines.push(`• Protocol:   ${st.protocol || "Signal Protocol (X3DH + Double Ratchet)"}`);
      lines.push(`• Cipher:     ${st.cipher    || "AES-256-GCM"}`);
      lines.push(`• Session:    ${hasSession ? "🔒 Established" : "🔓 None"}`);
      lines.push(`• PIN:        ${cfg.pin ? "🔑 Set" : "⚠️ Not set (keys unencrypted)"}`);
      lines.push(`• OPKs left:  ${st.opksAvailable ?? (lab.keyStore ? lab.keyStore.OPKs.length : "?")}`);
      lines.push(`• Handshakes: ${st.handshakes ?? "?"}`);
      lines.push(`• Msgs sent:  ${st.msgSent ?? "?"}`);
      lines.push(`• Msgs recv:  ${st.msgRecv ?? "?"}`);
      lines.push("");
      lines.push("Commands:");
      lines.push("  .e2ee bundle          — get bot's prekey bundle");
      lines.push("  .e2ee handshake <msg> — complete handshake (both directions)");
      lines.push("  .e2ee send <message>  — send encrypted message");
      lines.push("  .e2ee selftest        — full round-trip test");
      lines.push("  .e2ee drop            — destroy this thread's session");
      lines.push("  .e2ee list            — list sessions (admin)");
    }
    return api.sendMessage(lines.join("\n"), threadID, messageID);
  }

  if (!lab) {
    return api.sendMessage(
      "⚠️ Labyrinth E2EE is not active.\nSet labyrinth.enabled = true in ZAO-SETTINGS.json and restart.",
      threadID, messageID
    );
  }

  function sendBundlePrompt() {
    return api.sendMessage(
      "🔑 Send a bundle or handshake payload.\n" +
      "Use `.e2ee bundle` first, then share the output with the peer.",
      threadID, messageID
    );
  }

  // ── bundle — publish bot's prekey bundle ──────────────────────────────────
  if (action === "bundle") {
    try {
      const bundleMsg = lab.buildBundleMessage();
      return api.sendMessage(
        "🔑 ZAO Prekey Bundle (Signal X3DH)\n\n" +
        "Two ways to use this:\n" +
        "1. Send it to a peer → they do .e2ee handshake <this>\n" +
        "2. Get the peer's bundle → you do .e2ee handshake <peer bundle>\n\n" +
        bundleMsg,
        threadID, messageID
      );
    } catch (e) {
      return api.sendMessage("❌ Failed to build bundle: " + (e.message || e), threadID, messageID);
    }
  }

  // ── handshake — handles BOTH directions ───────────────────────────────────
  //   • prekey_bundle  → bot acts as Alice (initiator): performs senderX3DH,
  //                      establishes sender session, sends handshake_init to thread
  //   • handshake_init → bot acts as Bob  (receiver):  performs receiverX3DH,
  //                      establishes receiver session, confirms
  if (action === "handshake") {
    const raw = args.slice(1).join("").trim();
    if (!raw) return sendBundlePrompt();

    const wireRaw = raw.startsWith(MSG_PREFIX) ? raw : (MSG_PREFIX + raw);
    const payload = _parseWire(wireRaw);

    if (!payload || !payload.type) {
      return api.sendMessage(
        "❌ Could not parse message. Make sure you paste the full 🔐ZAO|... string.",
        threadID, messageID
      );
    }

    // ── Case 1: received a prekey_bundle — bot acts as Alice (sender) ───
    if (payload.type === "prekey_bundle") {
      try {
        const bundle = payload.bundle;
        if (!bundle || !bundle.ikPub || !bundle.spkPub) {
          throw new Error("Malformed bundle — missing required fields");
        }
        const initWire = lab.initHandshake(threadID, bundle);
        await api.sendMessage(
          "🔐 E2EE Initiated (X3DH sender role)\n\n" +
          "Session established on bot side ✓\n" +
          "Share the message below with the peer — they must process it to complete the handshake:\n\n" +
          initWire,
          threadID, messageID
        );
        return;
      } catch (e) {
        return api.sendMessage(
          "❌ Handshake (sender) error: " + (e.message || e),
          threadID, messageID
        );
      }
    }

    // ── Case 2: received a handshake_init — bot acts as Bob (receiver) ──
    if (payload.type === "handshake_init") {
      try {
        const result = lab.decrypt(threadID, wireRaw);
        if (!result) {
          return api.sendMessage(
            "❌ Could not complete handshake. The handshake_init may be invalid or use a consumed OPK.\n" +
            "Try generating a fresh bundle with .e2ee bundle and share it with the peer.",
            threadID, messageID
          );
        }
        const lines = [
          "✅ E2EE Session Established! (receiver role)",
          "",
          "🔒 This thread is now protected by Signal Protocol.",
          "  • Key Exchange:    X3DH (Extended Triple Diffie-Hellman)",
          "  • Cipher:          AES-256-GCM",
          "  • Forward secrecy: Double Ratchet ✓",
        ];
        if (result.plaintext) lines.push("", "📩 First message: " + result.plaintext);
        return api.sendMessage(lines.join("\n"), threadID, messageID);
      } catch (e) {
        return api.sendMessage(
          "❌ Handshake (receiver) error: " + (e.message || e),
          threadID, messageID
        );
      }
    }

    return sendBundlePrompt();
  }

  // ── selftest — complete round-trip test in this thread ────────────────────
  if (action === "selftest") {
    try {
      const DR   = require("../../includes/labyrinth/DoubleRatchet");
      const X3DH = require("../../includes/labyrinth/X3DH");

      // Step 1: build bot's bundle (Bob)
      const bobBundleMsg = lab.buildBundleMessage();
      const bobPayload   = _parseWire(bobBundleMsg);
      const bobBundle    = bobPayload.bundle;

      // Step 2: simulate Alice — ephemeral IK + senderX3DH
      const aliceIK  = X3DH.generateKeyPair();
      const senderR  = X3DH.senderX3DH(aliceIK, bobBundle);
      const aliceSt  = DR.initSender(senderR.SK, Buffer.from(bobBundle.spkPub, "base64"));

      // Step 3: Alice encrypts a test message
      const testMsg  = "🔐 ZAO E2EE self-test message";
      const aliceEnc = DR.encrypt(aliceSt, testMsg);

      // Step 4: build handshake_init with bundled first message
      const initPayload = {
        v: 1, type: "handshake_init",
        ikAPub:   Buffer.from(aliceIK.pub).toString("base64"),
        ekAPub:   senderR.EKpub,
        opkId:    senderR.opkId,
        firstMsg: aliceEnc
      };
      const initWire = MSG_PREFIX + Buffer.from(JSON.stringify(initPayload)).toString("base64");

      // Step 5: bot (Bob) receives handshake_init — use isolated scratch threadID
      const _testTID = "_selftest_" + threadID;
      lab.dropSession(_testTID);
      const result = lab.decrypt(_testTID, initWire);
      if (!result) throw new Error("Bot failed to process handshake_init");

      // Step 6: verify first message decrypted correctly
      const firstMsgOk = result.plaintext === testMsg;

      // Step 7: bot (Bob) sends a reply → Alice decrypts
      if (!lab.hasSession(_testTID)) throw new Error("Session not established after handshake");
      const bobEnc   = lab.encrypt(_testTID, "✅ Reply from Bob (bot)");
      const bobPayl  = _parseWire(bobEnc);
      const aliceReply = DR.decrypt(aliceSt, bobPayl);
      const replyOk  = aliceReply === "✅ Reply from Bob (bot)";

      // Cleanup — only the scratch session; real session preserved
      lab.dropSession(_testTID);

      const lines = [
        "🔐 Labyrinth E2EE — Self-Test Results",
        "",
        `X3DH key agreement:    ${firstMsgOk  ? "✅ PASS" : "❌ FAIL"}`,
        `First message decrypt: ${firstMsgOk  ? "✅ PASS" : "❌ FAIL"}`,
        `Double Ratchet reply:  ${replyOk     ? "✅ PASS" : "❌ FAIL"}`,
        "",
        firstMsgOk && replyOk
          ? "All tests passed — Labyrinth E2EE is working correctly."
          : "⚠️ Some tests failed — check bot logs for details."
      ];
      return api.sendMessage(lines.join("\n"), threadID, messageID);
    } catch (e) {
      return api.sendMessage(
        "❌ Self-test error: " + (e.message || e) + "\n\nCheck bot logs for stack trace.",
        threadID, messageID
      );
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
        "• To initiate: get peer's bundle → .e2ee handshake <bundle>\n" +
        "• To accept:   share .e2ee bundle with peer → peer sends handshake_init → .e2ee handshake <init>",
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
    // FIX: check all admin config variants (was only checking ADMINBOT uppercase)
    if (!_isAdmin(senderID)) {
      return api.sendMessage("⛔ Admin only.", threadID, messageID);
    }
    try {
      const sessions = typeof lab.listSessions === "function"
        ? lab.listSessions()
        : Object.keys((lab.sessionStore && lab.sessionStore._sessions) || {});
      if (sessions.length === 0) {
        return api.sendMessage("📋 No active E2EE sessions.", threadID, messageID);
      }
      let msg = `🔒 Active E2EE sessions (${sessions.length}):\n`;
      sessions.forEach((tid, i) => {
        const info = lab.getSessionInfo ? lab.getSessionInfo(tid) : null;
        const detail = info
          ? ` [↑${info.msgSent} ↓${info.msgRecv}]`
          : "";
        msg += `${i + 1}. Thread: ${tid}${detail}\n`;
      });
      return api.sendMessage(msg.trim(), threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ Error: " + (e.message || e), threadID, messageID);
    }
  }

  return api.sendMessage(
    "❓ Unknown action.\nUsage: bundle | handshake <msg> | send <msg> | selftest | status | drop | list",
    threadID, messageID
  );
};
