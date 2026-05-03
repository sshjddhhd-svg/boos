module.exports.config = {
  name:            "e2ee",
  version:         "3.0.0",
  hasPermssion:    0,
  credits:         "SAIM / ZAO Labyrinth v3 (merged Signal + Liberty Protocol)",
  description:     "Unified E2EE — Signal Protocol (X3DH + Double Ratchet) + PIN passive mode",
  commandCategory: "Security",
  usages:          "status | bundle | handshake <msg> | send <msg> | pinmsg <msg> | pin <set|clear> [pin] | autoencrypt <on|off> | verify | selftest | drop | list | import <bundle>",
  cooldowns:       3
};

const SIGNAL_PFX  = "🔐ZAO|";
const LIBERTY_PFX = "🔒E2EE:";

function _parseWire(raw) {
  try {
    const stripped = raw.startsWith(SIGNAL_PFX)
      ? raw.slice(SIGNAL_PFX.length)
      : raw.startsWith(LIBERTY_PFX)
        ? raw.slice(LIBERTY_PFX.length)
        : raw;
    return JSON.parse(Buffer.from(stripped, "base64").toString("utf8"));
  } catch (_) { return null; }
}

function _isAdmin(senderID) {
  try {
    const cfg     = global.config || {};
    const admins  = [
      ...(cfg.adminBot      || []),
      ...(cfg.ADMINBOT      || []),
      ...(cfg.admin         || []),
      ...(cfg.superAdmin    || []),
      ...(cfg.superAdminBot || [])
    ].map(String);
    return admins.includes(String(senderID));
  } catch (_) { return false; }
}

function _getLab() {
  try { return global._labyrinth || null; } catch (_) { return null; }
}

// ── HELP TEXT ─────────────────────────────────────────────────────────────────
const HELP = [
  "🔐 ZAO E2EE v3 — Commands",
  "",
  "  .e2ee status              — show engine + session status",
  "  .e2ee bundle              — publish bot's Signal prekey bundle",
  "  .e2ee handshake <msg>     — complete X3DH handshake (both roles)",
  "  .e2ee send <message>      — send Signal-encrypted message",
  "  .e2ee pinmsg <message>    — send PIN-encrypted message",
  "  .e2ee pin set <pin>       — start PIN session for this thread",
  "  .e2ee pin clear           — remove PIN session for this thread",
  "  .e2ee autoencrypt on/off  — auto-encrypt all outgoing (this thread)",
  "  .e2ee verify              — show safety number for this session",
  "  .e2ee selftest            — full round-trip encryption test",
  "  .e2ee drop                — destroy all sessions for this thread",
  "  .e2ee list                — list all sessions (admin only)",
  "  .e2ee import <bundle>     — import Liberty-format bundle and respond"
].join("\n");

// ─────────────────────────────────────────────────────────────────────────────

module.exports.run = async function ({ api, event, args }) {
  const { threadID, messageID, senderID } = event;
  const lab    = _getLab();
  const action = (args[0] || "status").toLowerCase().trim();

  // ── status ─────────────────────────────────────────────────────────────────
  if (action === "status") {
    const lines = ["🔐 ZAO E2EE v3 — Status", ""];
    if (!lab) {
      lines.push("⚠️  Labyrinth not active. Set labyrinth.enabled=true and restart.");
    } else {
      const st      = lab.getStatus ? lab.getStatus() : {};
      const info    = lab.getSessionInfo ? lab.getSessionInfo(threadID) : null;
      const hasSignal = lab.hasSession(threadID);
      const hasPin    = lab.hasPinSession(threadID);
      const anyPin    = !!st.hasGlobalPin;

      lines.push(`  Engine:          ✅ Active`);
      lines.push(`  Protocol:        Signal X3DH + Double Ratchet`);
      lines.push(`  Cipher:          AES-256-GCM | Curve: X25519/Ed25519`);
      lines.push(`  PIN passive:     ${anyPin ? "🔑 Enabled" : "⚫ Off"}`);
      lines.push(`  Keystore PIN:    ${st.hasPin ? "🔑 Set (keys encrypted)" : "⚠️ Not set (keys unencrypted)"}`);
      lines.push("");
      lines.push(`  This thread:`);
      lines.push(`    Signal session: ${hasSignal ? "🔒 Active" : "🔓 None"}`);
      lines.push(`    PIN session:    ${hasPin ? "🔑 Active" : "⚫ None"}`);
      lines.push(`    Auto-encrypt:   ${lab.isAutoEncrypt(threadID) ? "✅ ON" : "⚫ OFF"}`);
      if (info) {
        lines.push(`    Msgs sent:      ${info.msgSent || 0}`);
        lines.push(`    Msgs received:  ${info.msgRecv || 0}`);
        if (info.hasSafetyNum) {
          lines.push("    Safety number:  ✅ (use .e2ee verify)");
        }
      }
      lines.push("");
      lines.push(`  Global:`);
      lines.push(`    Total sessions: ${st.sessions || 0}`);
      lines.push(`    Signal:         ${st.signalSessions || 0}`);
      lines.push(`    PIN:            ${st.pinSessions || 0}`);
      lines.push(`    OPKs left:      ${st.opksAvailable ?? "?"}`);
      lines.push(`    Handshakes:     ${st.handshakes ?? "?"}`);
      lines.push(`    Msgs sent:      ${st.msgSent ?? "?"}`);
      lines.push(`    Msgs received:  ${st.msgRecv ?? "?"}`);
      lines.push("");
      lines.push(HELP);
    }
    return api.sendMessage(lines.join("\n"), threadID, messageID);
  }

  // ── help ───────────────────────────────────────────────────────────────────
  if (action === "help") {
    return api.sendMessage(HELP, threadID, messageID);
  }

  // require lab for everything below
  if (!lab) {
    return api.sendMessage(
      "⚠️ Labyrinth E2EE is not active.\nSet labyrinth.enabled=true in ZAO-SETTINGS.json and restart.",
      threadID, messageID
    );
  }

  // ── bundle — publish Signal prekey bundle ─────────────────────────────────
  if (action === "bundle") {
    try {
      const bundleMsg = lab.buildBundleMessage();
      return api.sendMessage(
        "🔑 ZAO Prekey Bundle (Signal X3DH)\n\n" +
        "Share this with the peer. They do:\n" +
        "  .e2ee handshake <this bundle>\n\n" +
        "Or paste their bundle here:\n" +
        "  .e2ee handshake <their bundle>\n\n" +
        bundleMsg,
        threadID, messageID
      );
    } catch (e) {
      return api.sendMessage("❌ Failed to build bundle: " + (e.message || e), threadID, messageID);
    }
  }

  // ── handshake — handles both roles ───────────────────────────────────────
  if (action === "handshake") {
    const raw = args.slice(1).join("").trim();
    if (!raw) {
      return api.sendMessage(
        "Usage: .e2ee handshake <bundle or handshake_init>\n\nGet the bot's bundle first: .e2ee bundle",
        threadID, messageID
      );
    }

    const wireRaw = (raw.startsWith(SIGNAL_PFX) || raw.startsWith(LIBERTY_PFX))
      ? raw
      : SIGNAL_PFX + raw;
    const payload = _parseWire(wireRaw);

    if (!payload || !payload.type) {
      return api.sendMessage(
        "❌ Could not parse payload. Paste the full 🔐ZAO|... string.",
        threadID, messageID
      );
    }

    // ── Case 1: prekey_bundle → bot is Alice (sender) ─────────────────────
    if (payload.type === "prekey_bundle") {
      try {
        const bundle = payload.bundle;
        if (!bundle || !bundle.ikPub || !bundle.spkPub) throw new Error("Malformed bundle");
        const initWire = lab.initHandshake(threadID, bundle);
        return api.sendMessage(
          "🔐 X3DH Handshake Initiated (sender role)\n\n" +
          "Session established ✓ — share this with the peer:\n\n" + initWire,
          threadID, messageID
        );
      } catch (e) {
        return api.sendMessage("❌ Handshake sender error: " + (e.message || e), threadID, messageID);
      }
    }

    // ── Case 2: handshake_init → bot is Bob (receiver) ───────────────────
    if (payload.type === "handshake_init") {
      try {
        const result = lab.decrypt(threadID, wireRaw);
        if (!result) {
          return api.sendMessage(
            "❌ Handshake failed — OPK may be consumed.\n" +
            "Generate a fresh bundle: .e2ee bundle",
            threadID, messageID
          );
        }
        const sn    = lab.getSafetyNumber(threadID);
        const lines = [
          "✅ E2EE Session Established (receiver role)",
          "",
          "🔒 Signal Protocol active:",
          "  • Key Exchange:    X3DH (Extended Triple Diffie-Hellman)",
          "  • Encryption:      AES-256-GCM",
          "  • Forward Secrecy: Double Ratchet ✓",
          "  • Curve:           X25519 / Ed25519",
          result.plaintext ? "\n📩 First message: " + result.plaintext : null,
          sn ? "\n🔑 Safety Number:\n" + sn : null,
          "",
          "Use .e2ee send <msg> or .e2ee autoencrypt on"
        ].filter(l => l !== null);
        return api.sendMessage(lines.join("\n"), threadID, messageID);
      } catch (e) {
        return api.sendMessage("❌ Handshake receiver error: " + (e.message || e), threadID, messageID);
      }
    }

    return api.sendMessage(
      "❌ Unknown payload type: " + payload.type + "\nExpected prekey_bundle or handshake_init.",
      threadID, messageID
    );
  }

  // ── send — Signal-encrypted message ──────────────────────────────────────
  if (action === "send") {
    const plaintext = args.slice(1).join(" ").trim();
    if (!plaintext) return api.sendMessage("Usage: .e2ee send <message>", threadID, messageID);
    if (!lab.hasSession(threadID)) {
      return api.sendMessage(
        "🔓 No Signal session for this thread.\n" +
        "Start one: .e2ee bundle (share with peer) or .e2ee handshake <their bundle>",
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

  // ── pinmsg — PIN-encrypted message ───────────────────────────────────────
  if (action === "pinmsg") {
    const plaintext = args.slice(1).join(" ").trim();
    if (!plaintext) return api.sendMessage("Usage: .e2ee pinmsg <message>", threadID, messageID);
    if (!lab.hasPinSession(threadID) && !lab.getGlobalPin()) {
      return api.sendMessage(
        "🔓 No PIN session.\nSet one first: .e2ee pin set <your-pin>",
        threadID, messageID
      );
    }
    try {
      const encrypted = lab.pinEncrypt(threadID, plaintext);
      if (!encrypted) throw new Error("PIN encrypt returned null");
      return api.sendMessage(encrypted, threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ PIN encrypt error: " + (e.message || e), threadID, messageID);
    }
  }

  // ── pin set/clear ─────────────────────────────────────────────────────────
  if (action === "pin") {
    const sub = (args[1] || "").toLowerCase().trim();
    if (sub === "set") {
      const pin = args.slice(2).join(" ").trim();
      if (!pin) return api.sendMessage("Usage: .e2ee pin set <your-pin>", threadID, messageID);
      lab.setPinSession(threadID, pin);
      return api.sendMessage(
        "🔑 PIN session set for this thread.\n" +
        "Both sides must use the same PIN.\n" +
        "Send: .e2ee pinmsg <message>",
        threadID, messageID
      );
    }
    if (sub === "clear") {
      lab.clearPinSession(threadID);
      return api.sendMessage("🔓 PIN session cleared for this thread.", threadID, messageID);
    }
    return api.sendMessage("Usage: .e2ee pin set <pin>  |  .e2ee pin clear", threadID, messageID);
  }

  // ── autoencrypt on/off ────────────────────────────────────────────────────
  if (action === "autoencrypt") {
    const sub = (args[1] || "").toLowerCase().trim();
    if (sub === "on") {
      if (!lab.hasAnySession(threadID)) {
        return api.sendMessage(
          "⚠️ No session active for this thread.\n" +
          "Start a Signal session (.e2ee handshake) or PIN session (.e2ee pin set) first.",
          threadID, messageID
        );
      }
      lab.setAutoEncrypt(threadID, true);
      return api.sendMessage(
        "✅ Auto-encrypt ON — all outgoing messages in this thread will be encrypted.",
        threadID, messageID
      );
    }
    if (sub === "off") {
      lab.setAutoEncrypt(threadID, false);
      return api.sendMessage("⚫ Auto-encrypt OFF for this thread.", threadID, messageID);
    }
    return api.sendMessage("Usage: .e2ee autoencrypt on  |  .e2ee autoencrypt off", threadID, messageID);
  }

  // ── verify — show safety number ───────────────────────────────────────────
  if (action === "verify") {
    if (!lab.hasSession(threadID)) {
      return api.sendMessage(
        "🔓 No Signal session for this thread.\nSafety numbers are only available after a Signal handshake.",
        threadID, messageID
      );
    }
    const sn = lab.getSafetyNumber(threadID);
    if (!sn) {
      return api.sendMessage(
        "⚠️ Safety number unavailable — peer identity key not yet recorded.\n" +
        "Complete a handshake first.",
        threadID, messageID
      );
    }
    return api.sendMessage(
      "🔑 Safety Number for this session:\n\n" + sn + "\n\n" +
      "Compare this number with your peer out-of-band (voice call, in-person).\n" +
      "If they match, the channel is authenticated and secure.",
      threadID, messageID
    );
  }

  // ── selftest — full round-trip test ──────────────────────────────────────
  if (action === "selftest") {
    try {
      const DR   = require("../../includes/labyrinth/DoubleRatchet");
      const X3DH = require("../../includes/labyrinth/X3DH");

      const bobBundleMsg = lab.buildBundleMessage();
      const bobPayload   = _parseWire(bobBundleMsg);
      const bobBundle    = bobPayload.bundle;

      const aliceIK = X3DH.generateKeyPair();
      const senderR = X3DH.senderX3DH(aliceIK, bobBundle);
      const aliceSt = DR.initSender(senderR.SK, Buffer.from(bobBundle.spkPub, "base64"));

      const testMsg  = "🔐 ZAO E2EE v3 self-test";
      const aliceEnc = DR.encrypt(aliceSt, testMsg);

      const initPayload = {
        v: 1, type: "handshake_init",
        ikAPub:   Buffer.from(aliceIK.pub).toString("base64"),
        ekAPub:   senderR.EKpub,
        opkId:    senderR.opkId,
        firstMsg: aliceEnc
      };
      const initWire = SIGNAL_PFX + Buffer.from(JSON.stringify(initPayload)).toString("base64");

      const _testTID = "_selftest_" + threadID;
      lab.dropSession(_testTID);
      const result = lab.decrypt(_testTID, initWire);
      if (!result) throw new Error("Bot failed to process handshake_init");

      const firstMsgOk = result.plaintext === testMsg;

      const bobEnc  = lab.encrypt(_testTID, "✅ Reply from Bob");
      const bobPayl = _parseWire(bobEnc);
      const aliceReply = DR.decrypt(aliceSt, bobPayl);
      const replyOk  = aliceReply === "✅ Reply from Bob";

      // PIN self-test
      const testPin = "zao_test_pin_" + Date.now();
      lab.setPinSession(_testTID, testPin);
      const pinEncrypted = lab.pinEncrypt(_testTID, "🔑 PIN test");
      const pinResult    = lab.decrypt(_testTID, pinEncrypted);
      const pinOk        = pinResult && pinResult.plaintext === "🔑 PIN test";

      lab.dropSession(_testTID);

      const lines = [
        "🔐 Labyrinth v3 — Self-Test",
        "",
        `X3DH key agreement:        ${firstMsgOk ? "✅ PASS" : "❌ FAIL"}`,
        `Double Ratchet (recv msg):  ${firstMsgOk ? "✅ PASS" : "❌ FAIL"}`,
        `Double Ratchet (reply):     ${replyOk    ? "✅ PASS" : "❌ FAIL"}`,
        `PIN encrypt/decrypt:        ${pinOk      ? "✅ PASS" : "❌ FAIL"}`,
        "",
        (firstMsgOk && replyOk && pinOk)
          ? "✅ All tests passed — E2EE is fully functional."
          : "⚠️ Some tests failed — check bot logs."
      ];
      return api.sendMessage(lines.join("\n"), threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ Self-test error: " + (e.message || e), threadID, messageID);
    }
  }

  // ── drop — destroy all sessions for this thread ───────────────────────────
  if (action === "drop") {
    const hadSignal = lab.hasSession(threadID);
    const hadPin    = lab.hasPinSession(threadID);
    const hadAuto   = lab.isAutoEncrypt(threadID);
    if (!hadSignal && !hadPin && !hadAuto) {
      return api.sendMessage("⚠️ No active sessions or settings for this thread.", threadID, messageID);
    }
    lab.dropSession(threadID);
    const dropped = [
      hadSignal ? "Signal session" : null,
      hadPin    ? "PIN session"    : null,
      hadAuto   ? "auto-encrypt"   : null
    ].filter(Boolean).join(", ");
    return api.sendMessage("🔓 Dropped: " + dropped + " for this thread.", threadID, messageID);
  }

  // ── list — all sessions (admin only) ─────────────────────────────────────
  if (action === "list") {
    if (!_isAdmin(senderID)) return api.sendMessage("⛔ Admin only.", threadID, messageID);
    try {
      const sessions = lab.listSessions ? lab.listSessions() : [];
      if (sessions.length === 0) {
        return api.sendMessage("📋 No active E2EE sessions.", threadID, messageID);
      }
      let msg = `🔒 Active E2EE sessions (${sessions.length}):\n\n`;
      sessions.forEach((tid, i) => {
        const info = lab.getSessionInfo ? lab.getSessionInfo(tid) : null;
        const mode = info ? info.mode : "?";
        const msgs = info ? ` [↑${info.msgSent} ↓${info.msgRecv}]` : "";
        const ae   = (info && info.autoEncrypt) ? " [auto-enc]" : "";
        msg += `${i + 1}. ${tid}\n   Mode: ${mode}${msgs}${ae}\n`;
      });
      return api.sendMessage(msg.trim(), threadID, messageID);
    } catch (e) {
      return api.sendMessage("❌ Error: " + (e.message || e), threadID, messageID);
    }
  }

  // ── import — accept Liberty-format bundle and respond ────────────────────
  if (action === "import") {
    const raw = args.slice(1).join("").trim();
    if (!raw) {
      return api.sendMessage(
        "Usage: .e2ee import <🔒E2EE:... bundle>\n\n" +
        "Accepts Liberty Protocol (WHITE-V3) key bundles and responds with ZAO's Signal bundle.",
        threadID, messageID
      );
    }
    try {
      // Parse the Liberty bundle (🔒E2EE: prefix)
      const input = raw.startsWith(LIBERTY_PFX) ? raw : LIBERTY_PFX + raw;
      const payload = _parseWire(input);
      if (!payload || payload.type !== "handshake") {
        return api.sendMessage(
          "❌ Not a Liberty handshake bundle.\n" +
          "Expected type: handshake. Got: " + (payload && payload.type || "unknown"),
          threadID, messageID
        );
      }
      // Respond with our own Signal bundle — they can upgrade to full X3DH if they support it
      const myBundle = lab.buildBundleMessage();
      return api.sendMessage(
        "🔐 Liberty bundle received (acknowledged).\n\n" +
        "ZAO uses Signal Protocol (X25519). Here is ZAO's bundle:\n\n" +
        myBundle + "\n\n" +
        "For PIN-only encryption (works with Liberty), use:\n" +
        ".e2ee pin set <shared-pin>  then  .e2ee pinmsg <message>",
        threadID, messageID
      );
    } catch (e) {
      return api.sendMessage("❌ Import error: " + (e.message || e), threadID, messageID);
    }
  }

  // fallback
  return api.sendMessage(HELP, threadID, messageID);
};
