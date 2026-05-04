'use strict';

/**
 * autoUpdateInfoThread.js — ZAO Event
 * ======================================
 * Ported from white/scripts/events/autoUpdateInfoThread.js, adapted for ZAO's
 * event format (module.exports.config + module.exports.run).
 *
 * Keeps the in-memory threadsData cache in sync when group events occur:
 *   - log:subscribe       → update members list (new participant data)
 *   - log:unsubscribe     → mark member as inGroup:false
 *   - log:thread-admins   → update adminIDs list
 *   - log:thread-name     → update threadName
 *   - log:thread-image    → update imageSrc
 *   - log:thread-icon     → update emoji
 *   - log:thread-color    → update threadThemeID
 *   - log:user-nickname   → update member nickname
 */

const HANDLED_TYPES = [
  'log:subscribe',
  'log:unsubscribe',
  'log:thread-admins',
  'log:thread-name',
  'log:thread-image',
  'log:thread-icon',
  'log:thread-color',
  'log:user-nickname'
];

module.exports.config = {
  name:        'autoUpdateInfoThread',
  eventType:   HANDLED_TYPES,
  version:     '1.5',
  author:      'NTKhang → ZAO (adapted)',
  description: 'Keeps threadsData cache in sync with live group events.',
  category:    'system'
};

module.exports.run = async ({ event, api, threadsData }) => {
  try {
    if (!HANDLED_TYPES.includes(event.logMessageType)) return;

    const { threadID, logMessageData, logMessageType } = event;
    if (!threadID || !logMessageData) return;

    // Fetch current thread data from the cache
    let threadInfo = null;
    try {
      threadInfo = await threadsData.get(threadID);
    } catch (_) {}
    if (!threadInfo) return;

    let { members, adminIDs } = threadInfo;
    if (!Array.isArray(members))  members  = [];
    if (!Array.isArray(adminIDs)) adminIDs = [];

    switch (logMessageType) {

      case 'log:subscribe': {
        const { addedParticipants } = logMessageData;
        if (!Array.isArray(addedParticipants)) break;

        // Refresh full thread info from FCA for accurate user data
        let threadInfoFca = null;
        try {
          threadInfoFca = await api.getThreadInfo(threadID);
          if (threadInfoFca && typeof threadsData.refreshInfo === 'function') {
            threadsData.refreshInfo(threadID, threadInfoFca);
          }
        } catch (_) {}

        for (const user of addedParticipants) {
          const uid = user.userFbId;
          if (!uid) continue;

          const oldIdx = members.findIndex(m => m.userID === uid);
          const oldData = oldIdx >= 0 ? members[oldIdx] : {};

          let gender   = undefined;
          let nickname = null;
          if (threadInfoFca) {
            try {
              const uInfo = (threadInfoFca.userInfo || []).find(u => u.id === uid);
              if (uInfo) gender = uInfo.gender;
              if (threadInfoFca.nicknames) nickname = threadInfoFca.nicknames[uid] || null;
            } catch (_) {}
          }

          const newData = {
            userID:   uid,
            name:     user.fullName || oldData.name || '',
            gender:   gender !== undefined ? gender : oldData.gender,
            nickname: nickname !== null ? nickname : (oldData.nickname || null),
            inGroup:  true,
            count:    oldData.count || 0
          };

          if (oldIdx >= 0) members[oldIdx] = newData;
          else members.push(newData);
        }
        try { await threadsData.set(threadID, members, 'members'); } catch (_) {}
        break;
      }

      case 'log:unsubscribe': {
        const leftID = logMessageData.leftParticipantFbId;
        if (!leftID) break;
        const oldIdx = members.findIndex(m => m.userID === leftID);
        if (oldIdx >= 0) {
          members[oldIdx].inGroup = false;
          try { await threadsData.set(threadID, members, 'members'); } catch (_) {}
        }
        break;
      }

      case 'log:thread-admins': {
        const { ADMIN_EVENT, TARGET_ID } = logMessageData;
        if (!TARGET_ID) break;
        if (ADMIN_EVENT === 'add_admin') {
          if (!adminIDs.includes(TARGET_ID)) adminIDs.push(TARGET_ID);
        } else {
          adminIDs = adminIDs.filter(uid => uid !== TARGET_ID);
        }
        adminIDs = [...new Set(adminIDs)];
        try { await threadsData.set(threadID, adminIDs, 'adminIDs'); } catch (_) {}
        break;
      }

      case 'log:thread-name': {
        const threadName = logMessageData.name;
        if (threadName !== undefined) {
          try { await threadsData.set(threadID, threadName, 'threadName'); } catch (_) {}
        }
        break;
      }

      case 'log:thread-image': {
        const url = logMessageData.url;
        if (url) {
          try { await threadsData.set(threadID, url, 'imageSrc'); } catch (_) {}
        }
        break;
      }

      case 'log:thread-icon': {
        const icon = logMessageData.thread_icon;
        if (icon !== undefined) {
          try { await threadsData.set(threadID, icon, 'emoji'); } catch (_) {}
        }
        break;
      }

      case 'log:thread-color': {
        const themeID = logMessageData.theme_id;
        if (themeID !== undefined) {
          try { await threadsData.set(threadID, themeID, 'threadThemeID'); } catch (_) {}
        }
        break;
      }

      case 'log:user-nickname': {
        const { participant_id, nickname } = logMessageData;
        if (!participant_id) break;
        const oldIdx = members.findIndex(m => m.userID === participant_id);
        if (oldIdx >= 0) {
          members[oldIdx].nickname = nickname || null;
          try { await threadsData.set(threadID, members, 'members'); } catch (_) {}
        }
        break;
      }

      default:
        break;
    }
  } catch (_) {}
};
