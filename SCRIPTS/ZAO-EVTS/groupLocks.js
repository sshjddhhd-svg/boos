'use strict';

/**
 * Group Locks System — ZAO Protection Layer
 * ==========================================
 * Monitors nickname changes and enforces protected nicknames.
 *
 * When `lockNick` is enabled for a thread:
 *   - Bot admins can freely set/update protected nicknames (auto-saved)
 *   - Regular users who try to change a protected nickname get it reverted
 *
 * Protected nicks are stored in thread data under `groupLocks.protectedNicks`.
 *
 * Config: controlled per-thread via the `grouplock` command.
 */

function _isBotAdmin(uid) {
  const admins = (global.config?.ADMINBOT || []).map(String);
  const botID  = String(global.botUserID || global._botApi?.getCurrentUserID?.() || '');
  return admins.includes(String(uid)) || String(uid) === botID;
}

module.exports.config = {
  name:        'groupLocks',
  eventType:   ['log:user-nickname'],
  version:     '2.0',
  author:      'ZAO Protection',
  description: 'Protects and enforces group nicknames, reverts unauthorized changes',
  category:    'protection'
};

module.exports.run = async ({ api, event, Threads }) => {
  try {
    if (event.logMessageType !== 'log:user-nickname') return;

    const { threadID, logMessageData, senderID } = event;
    const botID  = String(global.botUserID || global._botApi?.getCurrentUserID?.() || '');
    const sender = String(senderID || '');

    // Ignore bot's own changes to avoid infinite loops
    if (sender === botID) return;

    let locks;
    try {
      const tData = await Threads.getData(threadID);
      locks = (tData && tData.data && tData.data.groupLocks) || {};
    } catch (_) { return; }

    // If nick lock isn't active for this thread, do nothing
    if (!locks.lockNick) return;

    const { participant_id, nickname } = logMessageData || {};
    if (!participant_id) return;

    if (!locks.protectedNicks) locks.protectedNicks = {};

    const newNick  = nickname || '';
    const savedNick = locks.protectedNicks[participant_id] ?? '';

    if (_isBotAdmin(sender)) {
      // Bot admin changed a nickname — save it as the new protected nick
      if (newNick !== savedNick) {
        locks.protectedNicks[participant_id] = newNick;
        try {
          await Threads.setData(threadID, { groupLocks: locks });
          const msg = newNick
            ? `✅ Protected nickname saved:\n"${newNick}"`
            : `✅ Protected nickname cleared for this member.`;
          api.sendMessage(msg, threadID).catch(() => {});
        } catch (_) {}
      }
    } else {
      // Regular user tried to change — revert to saved nickname
      if (newNick === savedNick) return;

      setTimeout(async () => {
        try {
          await new Promise((resolve, reject) =>
            api.changeNickname(savedNick, threadID, participant_id, err => err ? reject(err) : resolve())
          );
          const msg = savedNick
            ? `🔒 Protected nickname restored:\n"${savedNick}"`
            : `🔒 Nickname deleted automatically — nicknames are locked in this group.`;
          api.sendMessage(msg, threadID).catch(() => {});
        } catch (_) {}
      }, 1500);
    }
  } catch (_) {}
};
