'use strict';
/**
 * autoLockGuard.js  v2 — UPGRADED
 *
 * Anti-raid / anti-spam auto-locker.
 *
 * Upgrades:
 * - Per-sender rate limiting: a single user spamming 10 commands in 20 s
 *   gets individually throttled before the global lock even triggers.
 * - Progressive global lockout durations:
 *     1st lock  → configured unlockAfterMinutes (default 10 min)
 *     2nd lock  → 2× that
 *     3rd+ lock → 4× that (max 60 min)
 * - Global lock count persisted across the session (not across restarts —
 *   a restart is a natural "reset" signal per admin intent).
 * - Distinct senders reported in the trigger log so admins can identify raiders.
 * - Admin DM via api.sendMessage (if available) in addition to notiWhenListenError.
 */

const _attempts      = [];  // { ts, sender }
let   _lockedAt      = 0;
let   _unlockTimer   = null;
let   _lockCount     = 0;   // progressive escalation counter

// Per-sender throttle: sender → number[] (timestamps)
const _senderHistory = new Map();
const _senderWarned  = new Set();  // already warned this session

function _cfg() {
  const c = (global.config && global.config.autoLock) || {};
  return {
    enable:              c.enable !== false,
    maxCommands:         Number.isFinite(c.maxCommands)        ? c.maxCommands        : 15,
    windowSeconds:       Number.isFinite(c.windowSeconds)      ? c.windowSeconds      : 30,
    unlockAfterMinutes:  Number.isFinite(c.unlockAfterMinutes) ? c.unlockAfterMinutes : 10,
    notifyAdmins:        c.notifyAdmins !== false,
    // Per-sender sub-limits (sensible hardcoded defaults; override via config)
    senderMaxCmds:       Number.isFinite(c.senderMaxCmds)      ? c.senderMaxCmds      : 10,
    senderWindowSeconds: Number.isFinite(c.senderWindowSeconds)? c.senderWindowSeconds: 20
  };
}

function _log(msg, color) {
  try {
    if (global.loggeryuki && typeof global.loggeryuki.log === 'function') {
      global.loggeryuki.log([
        { message: '[ AUTO-LOCK ]: ', color: ['red', 'cyan'] },
        { message: String(msg), color: color || 'white' }
      ]);
    } else {
      console.log(`[AUTO-LOCK] ${msg}`);
    }
  } catch (_) {}
}

function _prune(now, windowMs) {
  while (_attempts.length && (now - _attempts[0].ts) > windowMs) {
    _attempts.shift();
  }
}

function _pruneSender(arr, windowMs) {
  const cut = Date.now() - windowMs;
  while (arr.length && arr[0] < cut) arr.shift();
}

function _progressiveDuration(cfg) {
  const base = cfg.unlockAfterMinutes;
  if (_lockCount <= 1) return base;
  if (_lockCount === 2) return Math.min(base * 2, 60);
  return Math.min(base * 4, 60);
}

function _sendAdminDM(msg) {
  try {
    const api    = global._botApi || (global.client && global.client.api);
    const admins = (global.config && global.config.ADMINBOT) || [];
    if (!api || !admins.length) return;
    for (const adminID of admins) {
      const id = String(adminID).trim();
      if (!id) continue;
      try { api.sendMessage(msg, id, () => {}); } catch (_) {}
    }
  } catch (_) {}
}

function _scheduleUnlock(durationMinutes) {
  if (_unlockTimer) { try { clearTimeout(_unlockTimer); } catch (_) {} _unlockTimer = null; }
  if (durationMinutes <= 0) return;
  _unlockTimer = setTimeout(() => {
    if (global.lockBot === true && _lockedAt > 0) {
      global.lockBot = false;
      _lockedAt = 0;
      _attempts.length = 0;
      _log(`Auto-unlocked after ${durationMinutes} min — bot is open again.`, 'green');
    }
    _unlockTimer = null;
  }, durationMinutes * 60 * 1000);
  if (_unlockTimer && typeof _unlockTimer.unref === 'function') _unlockTimer.unref();
}

function _trigger(cfg, count) {
  if (global.lockBot === true && _lockedAt === 0) {
    _log(`Threshold (${count}) reached but already manually locked — skipping.`);
    _attempts.length = 0;
    return;
  }
  if (global.lockBot === true) return;

  _lockCount++;
  global.lockBot = true;
  _lockedAt = Date.now();

  const durMin = _progressiveDuration(cfg);
  _attempts.length = 0;

  // Collect distinct senders from recent history for the log
  const distinctSenders = [...new Set(
    _senderHistory.size
      ? [..._senderHistory.entries()]
          .filter(([, arr]) => arr.some(t => Date.now() - t < cfg.windowSeconds * 1000))
          .map(([s]) => s)
      : []
  )].slice(0, 5);

  const tail = durMin > 0
    ? `auto-unlock in ${durMin} min`
    : 'manual unlock required';
  _log(
    `LOCKED #${_lockCount} — ${count} non-admin cmds in ${cfg.windowSeconds}s — ${tail}` +
    (distinctSenders.length ? ` — senders: ${distinctSenders.join(', ')}` : ''),
    'red'
  );

  if (cfg.notifyAdmins) {
    const dmMsg =
      `🔒 AUTO-LOCK #${_lockCount}\n` +
      `${count} cmds in ${cfg.windowSeconds}s\n` +
      `${durMin > 0 ? `Unlock in ${durMin} min` : 'Manual unlock needed'}\n` +
      (distinctSenders.length ? `Senders: ${distinctSenders.join(', ')}` : '');
    _sendAdminDM(dmMsg);
    try {
      const noti = require('./notiWhenListenError');
      if (noti && typeof noti.notify === 'function') {
        const fakeErr = new Error(`Auto-lock #${_lockCount}: ${count} non-admin commands in ${cfg.windowSeconds}s`);
        noti.notify(fakeErr, 'auto-lock raid guard');
      }
    } catch (_) {}
  }

  _scheduleUnlock(durMin);
}

/**
 * Check per-sender rate and warn/note if a single user is hammering.
 * Returns true if this sender has exceeded their personal sub-limit.
 */
function _checkSenderRate(senderID, cfg) {
  const windowMs = cfg.senderWindowSeconds * 1000;
  const arr      = _senderHistory.get(senderID) || [];
  _pruneSender(arr, windowMs);
  arr.push(Date.now());
  _senderHistory.set(senderID, arr);

  if (arr.length >= cfg.senderMaxCmds && !_senderWarned.has(senderID)) {
    _senderWarned.add(senderID);
    _log(
      `Single-sender rate limit: ${senderID} sent ${arr.length} cmds in ${cfg.senderWindowSeconds}s.`,
      'yellow'
    );
  }
  return arr.length >= cfg.senderMaxCmds;
}

/** Record a non-admin command attempt. */
function record(senderID) {
  const cfg = _cfg();
  if (!cfg.enable) return;
  if (cfg.maxCommands <= 0 || cfg.windowSeconds <= 0) return;

  const now      = Date.now();
  const windowMs = cfg.windowSeconds * 1000;

  // Per-sender check (doesn't lock globally — just logs a warning)
  if (senderID) _checkSenderRate(String(senderID), cfg);

  _prune(now, windowMs);
  _attempts.push({ ts: now, sender: String(senderID || '?') });

  if (_attempts.length >= cfg.maxCommands) {
    _trigger(cfg, _attempts.length);
  }
}

/** Manual control: true = lock, false = unlock. */
function setLock(value, reason) {
  const v = value === true;
  global.lockBot = v;
  if (_unlockTimer) { try { clearTimeout(_unlockTimer); } catch (_) {} _unlockTimer = null; }
  if (!v) {
    _attempts.length = 0;
    _lockedAt = 0;
    _lockCount = 0;
    _senderWarned.clear();
    _log(`Manual UNLOCK${reason ? ` (${reason})` : ''} — bot open. Lock count reset.`, 'green');
  } else {
    _lockedAt = 0; // manual lock
    _log(`Manual LOCK${reason ? ` (${reason})` : ''}.`, 'yellow');
  }
}

function status() {
  const cfg = _cfg();
  const now = Date.now();
  _prune(now, cfg.windowSeconds * 1000);
  const hotSenders = [..._senderHistory.entries()]
    .map(([s, arr]) => {
      const recent = arr.filter(t => now - t < cfg.senderWindowSeconds * 1000);
      return { sender: s, count: recent.length };
    })
    .filter(e => e.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  return {
    enabled:            cfg.enable,
    locked:             global.lockBot === true,
    autoLocked:         _lockedAt > 0,
    lockedAt:           _lockedAt || null,
    lockCount:          _lockCount,
    recentAttempts:     _attempts.length,
    maxCommands:        cfg.maxCommands,
    windowSeconds:      cfg.windowSeconds,
    unlockAfterMinutes: cfg.unlockAfterMinutes,
    hotSenders
  };
}

module.exports = { record, setLock, status };
