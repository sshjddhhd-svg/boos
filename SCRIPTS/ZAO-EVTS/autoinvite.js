const fs = require("fs-extra");
const path = require("path");

const SETTINGS_PATH = path.join(__dirname, "../../data/autoinvite_settings.json");

const _cooldown = new Map();
const COOLDOWN_MS = 45_000;

function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_PATH)) return {};
    const raw = fs.readFileSync(SETTINGS_PATH, "utf8").trim();
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

async function getName(api, uid) {
  if (global.data?.userName?.get(uid)) return global.data.userName.get(uid);
  try {
    const info = await api.getUserInfo([uid]);
    if (info?.[uid]) {
      const u = info[uid];
      return u.name || `${u.firstName || ""} ${u.lastName || ""}`.trim() || "صديق";
    }
  } catch {}
  return "صديق";
}

module.exports.config = {
  name: "autoinvite",
  eventType: ["log:unsubscribe"],
  version: "1.0.0",
  credits: "White → ZAO (Djamel/adapted)",
  description: "إعادة إضافة من يغادر المجموعة تلقائياً — يعمل فقط إذا فُعِّل بأمر lockdown"
};

module.exports.run = async function ({ api, event }) {
  const { threadID, logMessageData, author } = event;
  if (!logMessageData) return;

  const leftID = logMessageData.leftParticipantFbId;
  if (!leftID) return;

  if (leftID !== author) return;

  try { if (leftID === api.getCurrentUserID()) return; } catch {}

  const settings = loadSettings();
  if (!settings[threadID]) return;

  const coolKey = `${threadID}:${leftID}`;
  const lastTime = _cooldown.get(coolKey) || 0;
  if (Date.now() - lastTime < COOLDOWN_MS) return;
  _cooldown.set(coolKey, Date.now());

  if (_cooldown.size > 500) {
    const cutoff = Date.now() - COOLDOWN_MS * 2;
    for (const [k, ts] of _cooldown) {
      if (ts < cutoff) _cooldown.delete(k);
    }
  }

  try {
    const userName = await getName(api, leftID);
    await api.addUserToGroup(leftID, threadID);
    api.sendMessage(
      `🚫 يا ${userName}!\nوين راك هارب؟ ارواح لهنا 😈\n\n━━━━━━━━━━━━━━━\n🤖 اني شايفك تحاول تهرب 👀`,
      threadID
    );
  } catch (err) {
    const msg = err?.message || "";
    if (
      msg.includes("admin") || msg.includes("permission") ||
      msg.includes("not allowed") || msg.includes("1545010")
    ) {
      try {
        api.sendMessage(
          "⚠️ لا أستطيع إعادة العضو — تأكد أنني أدمن في المجموعة.",
          threadID
        );
      } catch {}
    } else if (msg.includes("blocked") || msg.includes("1545012")) {
      try { api.sendMessage("⚠️ تعذّرت إعادة إضافة العضو.", threadID); } catch {}
    }
    console.error("[autoinvite]", msg.slice(0, 100));
  }
};
