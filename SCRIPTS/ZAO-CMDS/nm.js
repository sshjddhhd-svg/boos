"use strict";

const { getLocks, setLock, clearLock, getLock, flush } = require("../../includes/nameLocks");

function setTitle(api, name, threadID) {
  return new Promise((resolve, reject) => {
    try {
      const result = api.gcname(name, String(threadID), (err) => {
        if (err) reject(err); else resolve();
      });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (e) {
      reject(e);
    }
  });
}

module.exports.config = {
  name: "nm",
  version: "2.1.0",
  hasPermssion: 2,
  credits: "l7wak",
  description: "قفل اسم المجموعة ومنع تغييره",
  commandCategory: "نظام",
  usages: "تفعيل [الاسم] | ايقاف | قائمة | تنظيف",
  cooldowns: 3
};

module.exports.languages = { vi: {}, en: {} };

module.exports.onLoad = function ({ api }) {
  // getLocks() lazily initialises global.nameLocks from the persistent
  // store and returns a Map-like wrapper. Multiple onLoad calls (e.g.
  // panel hot-reload) all hit the same underlying store, so there is
  // no longer a way for one writer to overwrite another's entries.
  const locks = getLocks();

  if (global._nmInterval) {
    clearInterval(global._nmInterval);
    global._nmInterval = null;
  }

  global._nmInterval = setInterval(async () => {
    const botApi = global._botApi || api;
    if (!botApi || locks.size === 0) return;

    const health = global.nkx?.health;
    if (health) {
      const mqttOk = health?.mqtt?.isConnected ?? health?.mqttConnected ?? true;
      if (!mqttOk) return;
    }

    for (const [threadID, lockedName] of locks.entries()) {
      try {
        await setTitle(botApi, lockedName, threadID);
      } catch (err) {
        const msg = String(err && (err.message || err)).toLowerCase();
        if (msg.includes("not connected to mqtt") ||
            msg.includes("mqtt client is not initialized") ||
            msg.includes("mqtt")) {
          continue;
        }
        if (msg.includes("no message_thread") ||
            msg.includes("thread may not exist") ||
            msg.includes("access may be restricted") ||
            msg.includes("not a participant") ||
            msg.includes("not found") ||
            msg.includes("cannot set title")) {
          // Thread is gone — drop the lock and persist immediately so
          // it doesn't keep failing every 6 s and isn't restored on
          // the next restart.
          clearLock(threadID);
        }
      }
    }
  }, 6000);
};

module.exports.run = async function ({ api, event, args }) {
  const { threadID, messageID } = event;
  const tid = String(threadID);
  const action = args[0];

  const helpMsg =
    "📌 أوامر nm:\n" +
    "• nm تفعيل [الاسم] — قفل اسم المجموعة\n" +
    "• nm ايقاف — إيقاف القفل\n" +
    "• nm قائمة — عرض كل المجموعات المقفولة\n" +
    "• nm تنظيف — حذف جميع الأقفال";

  if (!action) return api.sendMessage(helpMsg, threadID, messageID);

  if (action === "تفعيل") {
    const name = args.slice(1).join(" ").trim();
    if (!name) return api.sendMessage("⚠️ أدخل الاسم.\nمثال: nm تفعيل اسم المجموعة", threadID, messageID);
    try {
      await setTitle(api, name, tid);
    } catch (e) {
      return api.sendMessage(`❌ فشل تغيير الاسم: ${e.message || e}`, threadID, messageID);
    }
    setLock(tid, name);                // persists synchronously
    return api.sendMessage(`🔒 تم قفل اسم المجموعة:\n"${name}"`, threadID, messageID);
  }

  if (action === "ايقاف") {
    if (!getLock(tid)) {
      return api.sendMessage("⚠️ لا يوجد قفل مفعل في هذه المجموعة.", threadID, messageID);
    }
    clearLock(tid);                    // persists synchronously
    return api.sendMessage("🔓 تم إيقاف قفل اسم المجموعة.\nسيبقى الإيقاف حتى بعد إعادة التشغيل.", threadID, messageID);
  }

  if (action === "قائمة") {
    const locks = getLocks();
    if (locks.size === 0) {
      return api.sendMessage("📋 لا توجد مجموعات مقفولة حالياً.", threadID, messageID);
    }
    let list = `🔒 المجموعات المقفولة (${locks.size}):\n`;
    let i = 1;
    for (const [t, n] of locks.entries()) {
      list += `${i}. [${t}]: "${n}"\n`;
      i++;
    }
    return api.sendMessage(list.trim(), threadID, messageID);
  }

  if (action === "تنظيف") {
    const locks = getLocks();
    const count = locks.size;
    if (count === 0) return api.sendMessage("🗑️ لا توجد بيانات لحذفها.", threadID, messageID);
    locks.clear();
    flush();
    return api.sendMessage(`🧹 تم حذف جميع الأقفال.\nعدد المجموعات المحذوفة: ${count}`, threadID, messageID);
  }

  return api.sendMessage(helpMsg, threadID, messageID);
};
