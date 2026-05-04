'use strict';

/**
 * antispam.js — ZAO Protection Layer
 * ====================================
 * Ported from white/scripts/events/antispam.js, adapted for ZAO's event format.
 *
 * Tracks messages per user per thread. If a user sends more than maxMessages
 * within the time window, they receive a warning → then get kicked.
 *
 * OFF BY DEFAULT. Enable via ZAO-SETTINGS.json:
 * "antispam": {
 *   "enable": true,
 *   "maxMessages": 6,
 *   "timeWindowSeconds": 8,
 *   "warnBeforeAction": true,
 *   "action": "kick"    // "warn" | "kick"
 * }
 */

const userMessageMap = new Map(); // "threadID:userID" → { count, firstMs, warned }

function _getCfg() {
  const cfg = global.config?.antispam || {};
  return {
    enable:           cfg.enable === true,
    maxMessages:      cfg.maxMessages       || 6,
    windowMs:         (cfg.timeWindowSeconds || 8) * 1000,
    warnBeforeAction: cfg.warnBeforeAction  !== false,
    action:           cfg.action            || 'kick'
  };
}

function _isAdminOrBot(uid, threadAdminIDs) {
  const admins  = (global.config?.ADMINBOT || []).map(String);
  const botID   = String(global.botUserID || global._botApi?.getCurrentUserID?.() || '');
  const isAdmin = admins.includes(String(uid)) || String(uid) === botID;
  if (isAdmin) return true;
  if (Array.isArray(threadAdminIDs)) {
    return threadAdminIDs.some(a => {
      const id = typeof a === 'object' ? (a.adminID || a.id) : a;
      return String(id) === String(uid);
    });
  }
  return false;
}

// Periodic cleanup — prune entries older than 5 min
setInterval(() => {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [key, entry] of userMessageMap.entries()) {
    if (entry.firstMs < cutoff) userMessageMap.delete(key);
  }
}, 5 * 60 * 1000).unref();

module.exports.config = {
  name:        'antispam',
  eventType:   ['message', 'message_reply'],
  version:     '1.1',
  author:      'White → ZAO (adapted)',
  description: 'Message-rate anti-spam — warn then kick spammers. OFF by default.',
  category:    'protection'
};

module.exports.run = async ({ event, api }) => {
  try {
    const cfg = _getCfg();
    if (!cfg.enable) return;
    if (!event.senderID || !event.isGroup) return;

    const { senderID, threadID } = event;

    // Get thread admin list for admin bypass check
    let threadAdminIDs = [];
    try {
      const threadInfo = global.data?.threadInfo?.get(threadID);
      if (threadInfo?.adminIDs) threadAdminIDs = threadInfo.adminIDs;
    } catch (_) {}

    if (_isAdminOrBot(senderID, threadAdminIDs)) return;

    const key = `${threadID}:${senderID}`;
    const now  = Date.now();

    if (!userMessageMap.has(key)) {
      userMessageMap.set(key, { count: 0, firstMs: now, warned: false });
    }

    const entry = userMessageMap.get(key);

    // Reset if sliding window expired
    if (now - entry.firstMs > cfg.windowMs) {
      entry.count   = 0;
      entry.firstMs = now;
      entry.warned  = false;
    }

    entry.count++;

    if (entry.count <= cfg.maxMessages) return;

    // Threshold exceeded — warn first if configured
    if (cfg.warnBeforeAction && !entry.warned) {
      entry.warned = true;
      try {
        const liveApi = global._botApi || api;
        liveApi.sendMessage(
          `⚠️ تحذير — أنت ترسل رسائل بسرعة كبيرة! إذا استمررت سيتم إزالتك.`,
          threadID
        );
      } catch (_) {}
      return;
    }

    // Execute action
    userMessageMap.delete(key);

    if (cfg.action === 'kick') {
      try {
        const liveApi = global._botApi || api;
        await liveApi.removeUserFromGroup(String(senderID), String(threadID));
        try {
          liveApi.sendMessage('🚫 تم إزالة عضو بسبب الإزعاج المتكرر.', threadID);
        } catch (_) {}
      } catch (_) {}
    } else {
      try {
        const liveApi = global._botApi || api;
        liveApi.sendMessage(
          `🚫 [مكافحة الإزعاج] تجاوز المستخدم حد الرسائل المسموح به.`,
          threadID
        );
      } catch (_) {}
    }
  } catch (_) {}
};
