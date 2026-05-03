'use strict';

/**
 * Extremism / Threat Filter — ZAO Protection Layer
 * ==================================================
 * Monitors messages and group-related events for known threat triggers
 * (extremist phrases, specific threat patterns).
 *
 * On detection in a message or group name: bot leaves the group.
 * On detection in a join event (bot added to dangerous group): bot leaves.
 *
 * Triggers can be customised in ZAO-SETTINGS.json under "extremismFilter.triggers".
 * Set enable=false to disable completely.
 */

const DEFAULT_TRIGGERS = [
  // Chinese-language extremist phrases (common spam/recruitment)
  '我是 ISIS☝',
  '我是杀人犯☝',
  '☝️😭‼️‼️我是一名恐怖分子',
  // Arabic equivalents
  'أنا داعشي',
  'أنا إرهابي',
  // Generic threat patterns
  'I am ISIS',
  'I am a terrorist',
];

function _getConfig() {
  const cfg = global.config?.extremismFilter || {};
  return {
    enable:   cfg.enable !== false,
    triggers: Array.isArray(cfg.triggers) && cfg.triggers.length
      ? [...DEFAULT_TRIGGERS, ...cfg.triggers]
      : DEFAULT_TRIGGERS
  };
}

function _matches(text, triggers) {
  if (!text) return false;
  return triggers.some(t => text.includes(t));
}

module.exports.config = {
  name:        'extremismFilter',
  eventType:   ['message', 'message_reply', 'log:subscribe', 'log:thread-name'],
  version:     '1.0',
  author:      'ZAO Protection',
  description: 'Auto-leave groups with extremism/threat triggers in messages or group names',
  category:    'protection'
};

module.exports.run = async ({ api, event }) => {
  try {
    const cfg = _getConfig();
    if (!cfg.enable) return;

    // Prefer the cached global ID set at bot startup (ZAO.js line 313)
    const botID = String(
      global.botUserID ||
      (typeof api.getCurrentUserID === 'function' ? api.getCurrentUserID() : '') ||
      ''
    );
    if (!botID) return;

    // ── Message check ────────────────────────────────────────────────────────
    if (event.type === 'message' || event.type === 'message_reply') {
      if (!event.body || !event.isGroup) return;
      if (!_matches(event.body, cfg.triggers)) return;

      console.log(`[EXTREMISM FILTER] Trigger phrase detected in thread ${event.threadID} — leaving group.`);
      try { await api.removeUserFromGroup(botID, event.threadID); } catch (_) {}
      return;
    }

    // ── Group name changed ───────────────────────────────────────────────────
    if (event.logMessageType === 'log:thread-name') {
      const newName = event.logMessageData?.name || '';
      if (!_matches(newName, cfg.triggers)) return;
      console.log(`[EXTREMISM FILTER] Trigger in group name "${newName}" (thread ${event.threadID}) — leaving.`);
      try { await api.removeUserFromGroup(botID, event.threadID); } catch (_) {}
      return;
    }

    // ── Bot added to a group ─────────────────────────────────────────────────
    if (event.logMessageType === 'log:subscribe') {
      const added = event.logMessageData?.addedParticipants;
      if (!Array.isArray(added)) return;
      const selfAdded = added.some(p => String(p.userFbId) === botID);
      if (!selfAdded) return;

      // Check thread name
      try {
        await new Promise(resolve => {
          api.getThreadInfo(event.threadID, async (err, info) => {
            if (err || !info) return resolve();
            const name = info.threadName || '';
            if (_matches(name, cfg.triggers)) {
              console.log(`[EXTREMISM FILTER] Trigger in group name "${name}" on join — leaving.`);
              try { await api.removeUserFromGroup(botID, event.threadID); } catch (_) {}
            }
            resolve();
          });
        });
      } catch (_) {}
    }
  } catch (_) {}
};
