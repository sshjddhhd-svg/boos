'use strict';

/**
 * Anti-Impersonation System — ZAO Protection Layer
 * ==================================================
 * Detects users who change their nickname to impersonate admins,
 * the bot, or use authority-implying titles like [ADMIN], [BOT], [OWNER].
 *
 * On detection: reverts the nickname and warns the group.
 * Also alerts when a joining user has an impersonating name.
 *
 * Config in ZAO-SETTINGS.json:
 *   "antiImpersonation": {
 *     "enable": true
 *   }
 */

const IMPERSONATION_PATTERNS = [
  /^\[?(admin|mod|moderator|owner|bot|support|staff|official|system|helper|zao)\]?$/i,
  /^(admin|mod|bot|owner|staff|zao)\s*[-_|:]/i,
  /[-_|:]\s*(admin|mod|bot|owner|staff|zao)$/i,
  /^\(?(مشرف|أدمن|ادمن|مالك|بوت|دعم|رسمي)\)?$/i,
];

function _getConfig() {
  return global.config?.antiImpersonation || {};
}

function _isAdminOrBot(uid) {
  const admins = (global.config?.ADMINBOT || []).map(String);
  const botID  = String(global.botUserID || global._botApi?.getCurrentUserID?.() || '');
  return admins.includes(String(uid)) || String(uid) === botID;
}

function _matchesImpersonation(name) {
  if (!name) return false;
  const cleaned = name.trim();
  return IMPERSONATION_PATTERNS.some(p => p.test(cleaned));
}

module.exports.config = {
  name:        'antiImpersonation',
  eventType:   ['log:user-nickname', 'log:subscribe'],
  version:     '1.1',
  author:      'ZAO Protection',
  description: 'Detects and reverts admin/bot impersonation nicknames',
  category:    'protection'
};

module.exports.run = async ({ event, api }) => {
  try {
    const cfg = _getConfig();
    if (cfg.enable === false) return;

    // ── Nickname change ────────────────────────────────────────
    if (event.logMessageType === 'log:user-nickname') {
      const { threadID, logMessageData } = event;
      if (!logMessageData) return;

      const changedUID  = logMessageData.participant_id;
      const newNickname = logMessageData.nickname || '';

      if (!changedUID || !newNickname) return;
      if (_isAdminOrBot(changedUID)) return;
      if (!_matchesImpersonation(newNickname)) return;

      try {
        await new Promise((resolve, reject) =>
          api.changeNickname('', threadID, changedUID, err => err ? reject(err) : resolve())
        );
        api.sendMessage(
          `⚠️ [ANTI-IMPERSONATION]\n\nUser ${changedUID} tried to use an authority-implying nickname: "${newNickname}"\n\nNickname has been reset automatically.`,
          threadID
        ).catch(() => {});
      } catch (_err) {
        api.sendMessage(
          `⚠️ [ANTI-IMPERSONATION] User ${changedUID} used nickname "${newNickname}" but bot lacks admin rights to revert it.`,
          threadID
        ).catch(() => {});
      }
      return;
    }

    // ── New member joining with suspicious name ────────────────
    if (event.logMessageType === 'log:subscribe') {
      const { threadID } = event;
      const { addedParticipants } = event.logMessageData || {};
      if (!addedParticipants) return;

      for (const participant of addedParticipants) {
        const uid      = participant.userFbId;
        const fullName = participant.fullName || '';
        if (_isAdminOrBot(uid)) continue;
        if (!_matchesImpersonation(fullName)) continue;

        api.sendMessage(
          `⚠️ [ANTI-IMPERSONATION] Joining user "${fullName}" (${uid}) has a name resembling an admin or bot role.\nPlease verify this user is legitimate.`,
          threadID
        ).catch(() => {});
      }
    }
  } catch (_) {}
};
