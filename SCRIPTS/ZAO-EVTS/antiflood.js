'use strict';

/**
 * Anti-Flood System — ZAO Protection Layer
 * =========================================
 * Detects when the same (or very similar) message is sent rapidly
 * in succession — a common flooding / raid pattern.
 *
 * On detection:
 *   1. Deletes all matching flood messages (if configured)
 *   2. Notifies the group
 *   3. Optionally kicks the flooder
 *
 * Config in ZAO-SETTINGS.json:
 *   "antiflood": {
 *     "enable": true,
 *     "sameMessageThreshold": 3,
 *     "timeWindowSeconds": 6,
 *     "deleteFlood": true,
 *     "kickOnFlood": false
 *   }
 */

// "threadID:userID" → [{ norm, time, messageID }, ...]
const floodMap = new Map();

function _getConfig() {
  const cfg = global.config?.antiflood || {};
  return {
    enable:    cfg.enable    !== false,
    threshold: cfg.sameMessageThreshold || 3,
    windowMs:  (cfg.timeWindowSeconds   || 6) * 1000,
    deleteFlood: cfg.deleteFlood !== false,
    kickOnFlood: cfg.kickOnFlood === true
  };
}

function _isAdminOrBot(uid) {
  const admins = (global.config?.ADMINBOT || []).map(String);
  const botID  = String(global.botUserID || global._botApi?.getCurrentUserID?.() || '');
  return admins.includes(String(uid)) || String(uid) === botID;
}

function _normalize(body) {
  if (!body) return '';
  return body.trim().toLowerCase().replace(/\s+/g, ' ').substring(0, 120);
}

// Periodic cleanup to prevent unbounded Map growth
setInterval(() => {
  const now    = Date.now();
  const maxAge = 60 * 1000;
  for (const [key, arr] of floodMap.entries()) {
    const pruned = arr.filter(e => now - e.time < maxAge);
    if (pruned.length === 0) floodMap.delete(key);
    else floodMap.set(key, pruned);
  }
}, 5 * 60 * 1000).unref();

module.exports.config = {
  name:        'antiflood',
  eventType:   ['message', 'message_reply'],
  version:     '1.1',
  author:      'ZAO Protection',
  description: 'Detects and removes repeated identical message floods',
  category:    'protection'
};

module.exports.run = async ({ event, api }) => {
  try {
    const cfg = _getConfig();
    if (!cfg.enable) return;
    if (!event.senderID || !event.isGroup) return;
    if (!event.body) return;

    const { senderID, threadID, body, messageID } = event;
    if (_isAdminOrBot(senderID)) return;

    const key  = `${threadID}:${senderID}`;
    const norm = _normalize(body);
    const now  = Date.now();

    if (!floodMap.has(key)) floodMap.set(key, []);
    const history = floodMap.get(key);

    // Prune old entries
    while (history.length && now - history[0].time > cfg.windowMs) history.shift();

    history.push({ norm, time: now, messageID });

    // Count how many recent messages match the current message
    const matchCount = history.filter(h => h.norm === norm).length;
    if (matchCount < cfg.threshold) return;

    // Flood detected — reset tracking for this user
    floodMap.set(key, []);

    // Delete all matching flood messages
    if (cfg.deleteFlood) {
      const toDelete = history.filter(h => h.norm === norm && h.messageID);
      for (const msg of toDelete) {
        api.unsendMessage(msg.messageID).catch(() => {});
      }
    }

    // Notify
    api.sendMessage(
      `🌊 [ANTI-FLOOD] Repeated message flood detected from user ${senderID}.\nFlood messages have been removed.`,
      threadID
    ).catch(() => {});

    // Optionally kick
    if (cfg.kickOnFlood) {
      api.removeUserFromGroup(senderID, threadID, () => {}).catch?.(() => {});
    }
  } catch (_) {}
};
