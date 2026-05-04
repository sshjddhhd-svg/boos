'use strict';

/**
 * Anti-Flood System v2 — ZAO Protection Layer
 * =============================================
 * OFF BY DEFAULT. Enable via ZAO-SETTINGS.json: "antiflood": { "enable": true }
 *
 * Detects repeated identical or SIMILAR messages from the same user
 * within a configurable time window — covers both exact-copy floods
 * and slight variation floods (emoji swap, extra space, case change, etc.).
 *
 * Algorithm: Levenshtein similarity ratio ≥ similarityThreshold (default 0.82)
 *
 * Escalating actions per-user (violation memory resets after violationExpireMin):
 *   1st flood → delete matching messages only
 *   2nd flood → delete matching messages
 *   3rd+ flood → delete + kick (if kickOnFlood=true)
 *
 * silentMode=true (default) — no warning message sent to group.
 * This avoids extra API calls and prevents the bot from looking robotic.
 *
 * Config in ZAO-SETTINGS.json → "antiflood":
 *   enable               false by default — must explicitly set true
 *   sameMessageThreshold repeat count before action (default 4)
 *   timeWindowSeconds    sliding window size (default 10s)
 *   similarityThreshold  0.0-1.0, how similar two msgs must be (default 0.82)
 *   deleteFlood          delete matching flood messages (default true)
 *   kickOnFlood          kick on 3rd+ violation (default false)
 *   silentMode           suppress warning message (default true)
 *   violationExpireMin   minutes before violation counter resets (default 30)
 */

// "threadID:senderID" → [{ norm, time, msgID }]
const floodMap     = new Map();

// "threadID:senderID" → { count, lastAt }
const violationMap = new Map();

// ── Levenshtein similarity (pure JS, no deps) ─────────────────────────────────

function _levenshtein(a, b) {
  if (!a) return b ? b.length : 0;
  if (!b) return a.length;
  if (a === b) return 0;
  // Fast-path for very long strings — only compare first 200 chars
  if (a.length > 200) a = a.slice(0, 200);
  if (b.length > 200) b = b.slice(0, 200);
  const la = a.length, lb = b.length;
  const prev = Array.from({ length: lb + 1 }, (_, i) => i);
  const curr = new Array(lb + 1);
  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    for (let j = 1; j <= lb; j++) {
      curr[j] = a[i - 1] === b[j - 1]
        ? prev[j - 1]
        : 1 + Math.min(prev[j], curr[j - 1], prev[j - 1]);
    }
    for (let j = 0; j <= lb; j++) prev[j] = curr[j];
  }
  return prev[lb];
}

function _similarity(a, b) {
  if (a === b) return 1.0;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1.0;
  return 1 - (_levenshtein(a, b) / maxLen);
}

// ── Config reader ─────────────────────────────────────────────────────────────

function _getCfg() {
  const cfg = global.config?.antiflood || {};
  return {
    enable:      cfg.enable === true,               // OFF by default
    threshold:   cfg.sameMessageThreshold  || 4,
    windowMs:    (cfg.timeWindowSeconds    || 10) * 1000,
    simThresh:   cfg.similarityThreshold   ?? 0.82,
    deleteFlood: cfg.deleteFlood           !== false,
    kickOnFlood: cfg.kickOnFlood           === true,
    silentMode:  cfg.silentMode            !== false, // silent by default
    expireMs:    (cfg.violationExpireMin   || 30) * 60 * 1000,
  };
}

// ── Guards ────────────────────────────────────────────────────────────────────

function _isAdminOrBot(uid) {
  const admins = (global.config?.ADMINBOT || []).map(String);
  const botID  = String(global.botUserID || global._botApi?.getCurrentUserID?.() || '');
  return admins.includes(String(uid)) || String(uid) === botID;
}

function _normalize(body) {
  if (!body) return '';
  return body.trim().toLowerCase().replace(/\s+/g, ' ').substring(0, 150);
}

// ── Violation memory ──────────────────────────────────────────────────────────

function _getViolations(key, expireMs) {
  const entry = violationMap.get(key);
  if (!entry) return 0;
  if (Date.now() - entry.lastAt > expireMs) {
    violationMap.delete(key);
    return 0;
  }
  return entry.count;
}

function _bumpViolation(key) {
  const prev = violationMap.get(key) || { count: 0, lastAt: 0 };
  const next  = { count: prev.count + 1, lastAt: Date.now() };
  violationMap.set(key, next);
  return next.count;
}

// ── Periodic cleanup ──────────────────────────────────────────────────────────

setInterval(() => {
  const now    = Date.now();
  const maxAge = 5 * 60 * 1000; // 5 min
  for (const [k, arr] of floodMap.entries()) {
    const pruned = arr.filter(e => now - e.time < maxAge);
    if (!pruned.length) floodMap.delete(k);
    else floodMap.set(k, pruned);
  }
  for (const [k, v] of violationMap.entries()) {
    if (now - v.lastAt > 60 * 60 * 1000) violationMap.delete(k); // 1h cleanup
  }
}, 10 * 60 * 1000).unref();

// ── Module ────────────────────────────────────────────────────────────────────

module.exports.config = {
  name:        'antiflood',
  eventType:   ['message', 'message_reply'],
  version:     '2.0',
  author:      'ZAO Protection',
  description: 'Similarity-based flood detection — OFF by default',
  category:    'protection'
};

module.exports.run = async ({ event, api }) => {
  try {
    const cfg = _getCfg();
    if (!cfg.enable) return;
    if (!event.senderID || !event.isGroup) return;
    if (!event.body || !event.body.trim()) return;

    const { senderID, threadID, body, messageID } = event;
    if (_isAdminOrBot(senderID)) return;

    const key  = `${threadID}:${senderID}`;
    const norm = _normalize(body);
    const now  = Date.now();

    if (!floodMap.has(key)) floodMap.set(key, []);
    const history = floodMap.get(key);

    // Prune messages outside the sliding window
    while (history.length && now - history[0].time > cfg.windowMs) history.shift();

    history.push({ norm, time: now, msgID: messageID });

    // Count messages sufficiently similar to the current one
    const matchCount = history.filter(h => _similarity(h.norm, norm) >= cfg.simThresh).length;
    if (matchCount < cfg.threshold) return;

    // ── Flood detected ────────────────────────────────────────────────────────
    const violations = _bumpViolation(key);
    floodMap.set(key, []); // reset window for this user

    // Delete all similar messages from the window
    if (cfg.deleteFlood) {
      const liveApi = global._botApi || api;
      const toDelete = history.filter(
        h => _similarity(h.norm, norm) >= cfg.simThresh && h.msgID
      );
      for (const msg of toDelete) {
        try { await liveApi.unsendMessage(msg.msgID); } catch (_) {}
      }
    }

    // Kick on 3rd+ violation (if enabled)
    if (violations >= 3 && cfg.kickOnFlood) {
      try {
        const liveApi = global._botApi || api;
        liveApi.removeUserFromGroup(String(senderID), String(threadID), () => {});
      } catch (_) {}
      return;
    }

    // Warning message (only if silentMode is disabled and first violation)
    if (!cfg.silentMode && violations === 1) {
      try {
        const liveApi = global._botApi || api;
        liveApi.sendMessage('⚠️ تم حذف رسائل متكررة.', String(threadID), () => {});
      } catch (_) {}
    }

  } catch (_) {}
};
