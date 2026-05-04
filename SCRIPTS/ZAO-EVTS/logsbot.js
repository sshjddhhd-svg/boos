'use strict';

/**
 * logsbot.js — ZAO Event
 * =======================
 * Ported from white/scripts/events/logsbot.js, adapted for ZAO's event format.
 *
 * Notifies bot admins (ADMINBOT) when the bot is:
 *   • Added to a new group
 *   • Kicked / left from a group
 *
 * Enabled by default. Disable via ZAO-SETTINGS.json: "logsbot": { "enable": false }
 */

const moment = require('moment-timezone');

function _getTime() {
  try {
    return moment.tz('Asia/Manila').format('DD/MM/YYYY HH:mm:ss');
  } catch (_) {
    return new Date().toLocaleString();
  }
}

function _getBotID(api) {
  try {
    if (api && typeof api.getCurrentUserID === 'function') return api.getCurrentUserID();
  } catch (_) {}
  return String(global.botUserID || global._botUserID || '');
}

function _isEnabled() {
  const cfg = global.config?.logsbot;
  return cfg === undefined || cfg === null || cfg === true || (cfg && cfg.enable !== false);
}

module.exports.config = {
  name:        'logsbot',
  eventType:   ['log:subscribe', 'log:unsubscribe'],
  version:     '1.5',
  author:      'NTKhang → ZAO (adapted)',
  description: 'Notifies bot admins when the bot is added to or kicked from a group.',
  category:    'system'
};

module.exports.run = async ({ event, api, usersData }) => {
  try {
    if (!_isEnabled()) return;

    const botID   = _getBotID(api);
    const admins  = (global.config?.ADMINBOT || []).map(String);
    if (!admins.length) return;

    const { logMessageType, logMessageData, author, threadID } = event;

    const botWasAdded = logMessageType === 'log:subscribe' &&
      Array.isArray(logMessageData?.addedParticipants) &&
      logMessageData.addedParticipants.some(p => String(p.userFbId) === botID);

    const botWasKicked = logMessageType === 'log:unsubscribe' &&
      String(logMessageData?.leftParticipantFbId) === botID;

    if (!botWasAdded && !botWasKicked) return;

    // Author is the one who added/kicked — skip self-actions
    if (String(author) === botID) return;

    let threadName = threadID;
    try {
      const threadInfoFca = await api.getThreadInfo(threadID);
      if (threadInfoFca?.threadName) threadName = threadInfoFca.threadName;
    } catch (_) {}

    let authorName = String(author);
    try {
      if (usersData && typeof usersData.getName === 'function') {
        authorName = await usersData.getName(author) || authorName;
      } else if (global.data?.userName?.get(String(author))) {
        authorName = global.data.userName.get(String(author));
      } else {
        const info = await api.getUserInfo([author]);
        if (info?.[author]) {
          authorName = info[author].name || `${info[author].firstName || ''} ${info[author].lastName || ''}`.trim() || authorName;
        }
      }
    } catch (_) {}

    const time = _getTime();
    const liveApi = global._botApi || api;

    let msg;
    if (botWasAdded) {
      msg =
        `====== سجل البوت ======\n` +
        `✅ الحدث: تمت إضافة البوت إلى مجموعة جديدة\n` +
        `- أضاف بواسطة: ${authorName}\n` +
        `- المجموعة: ${threadName}\n` +
        `- معرف المجموعة: ${threadID}\n` +
        `- الوقت: ${time}`;
    } else {
      msg =
        `====== سجل البوت ======\n` +
        `❌ الحدث: تم طرد البوت من المجموعة\n` +
        `- طرد بواسطة: ${authorName}\n` +
        `- المجموعة: ${threadName}\n` +
        `- معرف المجموعة: ${threadID}\n` +
        `- الوقت: ${time}`;
    }

    for (const adminID of admins) {
      try { liveApi.sendMessage(msg, adminID); } catch (_) {}
    }
  } catch (_) {}
};
