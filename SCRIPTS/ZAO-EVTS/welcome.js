'use strict';

/**
 * welcome.js — ZAO Event
 * =======================
 * Ported from white/scripts/events/welcome.js, adapted for ZAO's event format.
 *
 * Sends a welcome message (and optionally a canvas-generated image card) when a
 * new member joins a group. The bot being added also triggers a brief intro.
 *
 * OFF BY DEFAULT. Enable per-thread via the 'welcome' command (sets
 * threadData.data.sendWelcomeMessage = true).
 *
 * Config in threadData.data:
 *   sendWelcomeMessage   true/false  — whether to send welcome messages
 *   welcomeMessage       string      — custom welcome text; supports placeholders:
 *                                      {userName}, {userTag}, {threadName},
 *                                      {memberCount}, {inviterName}
 *   welcomeCard          true/false  — whether to generate a canvas image card
 *                                      (default: true if canvas is available)
 *
 * Global config (ZAO-SETTINGS.json):
 *   welcome.enable           — master toggle (default true)
 *   welcome.botIntroMessage  — override the message sent when the bot is added
 */

const path  = require('path');
const fs    = require('fs-extra');
const axios = require('axios');

// Canvas is optional — loaded lazily so missing canvas doesn't break the event
let _canvasLib = null;
function _canvas() {
  if (_canvasLib !== null) return _canvasLib;
  try {
    _canvasLib = require('canvas');
  } catch (_) {
    _canvasLib = false;
  }
  return _canvasLib;
}

function _getCfg() {
  const cfg = global.config?.welcome || {};
  return {
    enable:         cfg.enable !== false,
    botIntroMsg:    cfg.botIntroMessage || null
  };
}

function _getPrefix(threadID) {
  try {
    const threadData = global.data?.threadData?.get(String(threadID));
    if (threadData?.PREFIX) return threadData.PREFIX;
  } catch (_) {}
  return global.config?.PREFIX || '/';
}

function _getBotID(api) {
  try {
    if (api && typeof api.getCurrentUserID === 'function') return api.getCurrentUserID();
  } catch (_) {}
  return String(global.botUserID || '');
}

async function _downloadImage(url) {
  try {
    const res = await axios({ method: 'GET', url, responseType: 'arraybuffer', timeout: 12000 });
    return Buffer.from(res.data, 'binary');
  } catch (_) { return null; }
}

async function _getUserAvatar(userID, api) {
  try {
    const graphUrl = `https://graph.facebook.com/${userID}/picture?width=300&height=300&access_token=6628568379%7Cc1e620fa708a1d5696fb991c1bde5662`;
    const buf = await _downloadImage(graphUrl);
    if (buf) return buf;
  } catch (_) {}
  try {
    const info = await api.getUserInfo([userID]);
    if (info?.[userID]?.thumbSrc) return _downloadImage(info[userID].thumbSrc);
  } catch (_) {}
  return null;
}

async function _createWelcomeCard({ userName, threadName, memberCount, inviterName, newUserID, inviterID, threadID, api }) {
  const cv = _canvas();
  if (!cv) return null;

  const { createCanvas, loadImage } = cv;
  const width = 900, height = 480;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // Background gradient
  const grad = ctx.createLinearGradient(0, 0, width, height);
  grad.addColorStop(0, '#0c0c0c');
  grad.addColorStop(0.5, '#1a1a2e');
  grad.addColorStop(1, '#0f3460');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Border
  ctx.strokeStyle = 'rgba(255,215,0,0.3)';
  ctx.lineWidth = 2;
  ctx.strokeRect(8, 8, width - 16, height - 16);

  // Title
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 46px Arial';
  ctx.textAlign = 'center';
  ctx.shadowColor = 'rgba(255,215,0,0.5)';
  ctx.shadowBlur = 10;
  ctx.fillText('مرحباً بك!', width / 2, 80);
  ctx.shadowBlur = 0;

  // Top separator
  ctx.strokeStyle = 'rgba(255,215,0,0.4)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(width * 0.15, 100);
  ctx.lineTo(width * 0.85, 100);
  ctx.stroke();

  // New user avatar (left side)
  const newUserBuf = await _getUserAvatar(newUserID, api).catch(() => null);
  const lx = width * 0.28, topY = 210, r = 60;

  ctx.beginPath(); ctx.arc(lx, topY, r + 6, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(46,204,113,0.15)'; ctx.fill();
  ctx.strokeStyle = '#2ecc71'; ctx.lineWidth = 3; ctx.stroke();

  if (newUserBuf) {
    try {
      const img = await loadImage(newUserBuf);
      ctx.save();
      ctx.beginPath(); ctx.arc(lx, topY, r, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(img, lx - r, topY - r, r * 2, r * 2);
      ctx.restore();
    } catch (_) {}
  } else {
    ctx.fillStyle = '#333344';
    ctx.beginPath(); ctx.arc(lx, topY, r, 0, Math.PI * 2); ctx.fill();
  }

  ctx.fillStyle = '#2ecc71'; ctx.font = 'bold 18px Arial'; ctx.textAlign = 'center';
  ctx.fillText('عضو جديد', lx, topY + r + 28);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 20px Arial';
  const displayName = userName.length > 14 ? userName.slice(0, 14) + '…' : userName;
  ctx.fillText(displayName, lx, topY + r + 52);

  // Inviter avatar (right side)
  const inviterBuf = inviterID ? await _getUserAvatar(inviterID, api).catch(() => null) : null;
  const rx = width * 0.72;

  ctx.beginPath(); ctx.arc(rx, topY, r + 6, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(52,152,219,0.15)'; ctx.fill();
  ctx.strokeStyle = '#3498db'; ctx.lineWidth = 3; ctx.stroke();

  if (inviterBuf) {
    try {
      const img = await loadImage(inviterBuf);
      ctx.save();
      ctx.beginPath(); ctx.arc(rx, topY, r, 0, Math.PI * 2); ctx.clip();
      ctx.drawImage(img, rx - r, topY - r, r * 2, r * 2);
      ctx.restore();
    } catch (_) {}
  } else {
    ctx.fillStyle = '#333344';
    ctx.beginPath(); ctx.arc(rx, topY, r, 0, Math.PI * 2); ctx.fill();
  }

  ctx.fillStyle = '#3498db'; ctx.font = 'bold 18px Arial';
  ctx.fillText('أضافه بواسطة', rx, topY + r + 28);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 20px Arial';
  const iName = (inviterName || '').length > 14 ? inviterName.slice(0, 14) + '…' : (inviterName || '—');
  ctx.fillText(iName, rx, topY + r + 52);

  // Connecting arrow
  ctx.strokeStyle = 'rgba(255,255,255,0.25)';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.beginPath(); ctx.moveTo(lx + r + 10, topY); ctx.lineTo(rx - r - 10, topY); ctx.stroke();
  ctx.setLineDash([]);

  // Group name
  ctx.fillStyle = '#aaaaaa'; ctx.font = '22px Arial'; ctx.textAlign = 'center';
  let gName = threadName || '';
  if (gName.length > 28) gName = gName.slice(0, 28) + '…';
  ctx.fillText(`📌 ${gName}`, width / 2, height - 68);

  // Member count
  const s = memberCount;
  let suf = 'th';
  if (s % 10 === 1 && s % 100 !== 11) suf = 'st';
  else if (s % 10 === 2 && s % 100 !== 12) suf = 'nd';
  else if (s % 10 === 3 && s % 100 !== 13) suf = 'rd';
  ctx.fillStyle = '#cccccc'; ctx.font = 'bold 20px Arial';
  ctx.fillText(`أنت العضو رقم ${s}${suf} 🎉`, width / 2, height - 38);

  // Save to temp file
  const tmpPath = path.join(process.cwd(), 'tmp', `welcome_${Date.now()}.png`);
  await fs.ensureDir(path.dirname(tmpPath));
  await fs.writeFile(tmpPath, canvas.toBuffer('image/png'));
  return tmpPath;
}

module.exports.config = {
  name:        'welcome',
  eventType:   ['log:subscribe'],
  version:     '2.0',
  author:      'White → ZAO (adapted)',
  description: 'Welcome card + message when a new member joins. OFF by default per-thread.',
  category:    'group'
};

module.exports.run = async ({ event, api, threadsData, usersData }) => {
  try {
    const cfg = _getCfg();
    if (!cfg.enable) return;
    if (event.logMessageType !== 'log:subscribe') return;

    const { threadID, logMessageData, author } = event;
    if (!threadID || !Array.isArray(logMessageData?.addedParticipants)) return;

    // Fetch thread data (need settings + threadName)
    let threadData = null;
    try { threadData = await threadsData.get(threadID); } catch (_) {}

    const prefix = _getPrefix(threadID);
    const botID  = _getBotID(api);
    const liveApi = global._botApi || api;

    for (const user of logMessageData.addedParticipants) {
      const userID   = String(user.userFbId || '');
      const userName = user.fullName || 'عضو';

      // Bot was added to the group — send intro message
      if (userID === botID) {
        const introMsg = cfg.botIntroMsg ||
          `━━━━━━━━━━━━━━━━━━━\n🤖 أهلاً! أنا ZAO\n\n⚙️ البادئة: ${prefix}\n📜 اكتب ${prefix}help لرؤية جميع الأوامر\n\n✨ يسعدني أكون في خدمتكم! 😊\n━━━━━━━━━━━━━━━━━━━`;
        try { liveApi.sendMessage(introMsg, threadID); } catch (_) {}
        continue;
      }

      // Check if welcome messages are enabled for this thread
      const welcomeEnabled = threadData?.data?.sendWelcomeMessage;
      if (!welcomeEnabled) continue;

      const threadName  = threadData?.threadName || 'المجموعة';
      const memberCount = (event.participantIDs || []).length;
      const inviterID   = String(author || '');

      let inviterName = inviterID;
      try {
        if (usersData && typeof usersData.getName === 'function') {
          inviterName = await usersData.getName(inviterID) || inviterID;
        } else if (global.data?.userName?.get(inviterID)) {
          inviterName = global.data.userName.get(inviterID);
        }
      } catch (_) {}

      const defaultMsg = `👋 مرحباً @${userName}!\nأهلاً وسهلاً بك في ${threadName} 🎉`;
      let welcomeMsg = threadData?.data?.welcomeMessage || defaultMsg;

      welcomeMsg = welcomeMsg
        .replace(/\{userName\}/g, userName)
        .replace(/\{userTag\}/g, `@${userName}`)
        .replace(/\{threadName\}/g, threadName)
        .replace(/\{memberCount\}/g, String(memberCount))
        .replace(/\{inviterName\}/g, inviterName);

      const form = {
        body:     welcomeMsg,
        mentions: [{ tag: userName, id: userID }]
      };

      // Generate welcome card image if enabled
      const useCard = threadData?.data?.welcomeCard !== false;
      let cardPath = null;
      if (useCard && _canvas()) {
        try {
          cardPath = await _createWelcomeCard({
            userName, threadName, memberCount, inviterName,
            newUserID: userID, inviterID, threadID, api: liveApi
          });
        } catch (_) {}
      }

      if (cardPath && fs.existsSync(cardPath)) {
        form.attachment = fs.createReadStream(cardPath);
      }

      try {
        liveApi.sendMessage(form, threadID);
      } catch (_) {}

      // Cleanup temp image after 10 s
      if (cardPath) {
        setTimeout(() => {
          try { fs.unlinkSync(cardPath); } catch (_) {}
        }, 10000);
      }
    }
  } catch (_) {}
};
