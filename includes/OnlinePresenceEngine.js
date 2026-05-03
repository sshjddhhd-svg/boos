"use strict";

/**
 * OnlinePresenceEngine  v2.0
 * ============================================================
 * Simulates realistic Facebook online/offline presence patterns.
 *
 * v2.0 upgrades:
 *  • Weekend awareness — Fri/Sat/Sun sessions are longer, more numerous,
 *    and shifted later in the day (people stay up later on weekends).
 *  • Post-session cooling — after going offline the engine enforces a
 *    minimum offline gap that scales with how long the session was.
 *    A 45-min session → 40-90 min cooling; a 10-min session → 15-30 min.
 *  • Second activity burst mid-session — 30-70 % through each session a
 *    second burst signal is sent to HumanActivitySimulator, replicating
 *    the "opened Messenger, scrolled for a bit, then came back" pattern.
 *  • Extra idle typing window — a second idle-typing check fires at 60-80 %
 *    of session duration (not just at the start).
 *
 * Config lives in ZAO-SETTINGS.json under "onlinePresence".
 * All fields are optional — safe defaults are used.
 */

const LOG_PREFIX = "[ ONLINE-PRESENCE ]: ";

const DEFAULTS = {
  enable:              true,
  sessionsPerDay:      [4, 7],
  sessionDurationMin:  [4, 12],
  sessionDurationMax:  [15, 55],
  longSessionChance:   0.30,
  readDelayMin:        4,
  readDelayMax:        18,
  deliverDelayMin:     1,
  deliverDelayMax:     6,
  typingIdleChance:    0.40,
  typingIdleDurMin:    3000,
  typingIdleDurMax:    9000,
  // Micro-online sessions (1-3 minutes, occasional)
  microOnlineChance:   0.15,     // 15% chance a regular session becomes micro-online
  microOnlineDuration: [1, 3],   // minutes
  // Idle-online periods (long online with no actions)
  idleOnlineChance:    0.20,     // 20% chance a regular session becomes idle-online
  idleOnlineMinDur:   25,        // minutes
  idleOnlineMaxDur:   45,        // minutes
  // Weekend bonuses
  weekendSessionBonus: 2,       // extra sessions on weekends
  weekendDurationBonus: 15,     // extra minutes on long weekend sessions
  weekendLongChance:   0.50,    // higher chance of long session on weekends
  // Post-session cooling
  coolingScaleFactor:  0.8,     // cooling_min = session_dur * factor (minutes)
  coolingMinFloor:     10,      // absolute floor in minutes
  coolingMaxCap:       120,     // absolute cap in minutes
  nightSessions:       false,
  logVerbose:          false
};

// ── State ─────────────────────────────────────────────────────────────────────
let _cfg            = Object.assign({}, DEFAULTS);
let _started        = false;
let _online         = false;
let _sessionCount   = 0;
let _todaySessions  = [];
let _currentTimer   = null;
let _statusLog      = [];
let _pendingSeenQ   = [];
let _coolingUntil   = 0;   // timestamp — don't go online before this
let _midnightRebuildTimer = null;
let _dayPatternKey   = "";
let _dayPatternHistory = [];

// ── Helpers ───────────────────────────────────────────────────────────────────

function _log(msg, verbose) {
  if (verbose && !_cfg.logVerbose) return;
  try {
    const l = global.loggeryuki;
    if (l) {
      l.log([
        { message: LOG_PREFIX, color: ["red", "cyan"] },
        { message: msg,        color: "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log(LOG_PREFIX + msg);
}

function _rnd(min, max)  { return min + Math.floor(Math.random() * (max - min + 1)); }
function _rndF(min, max) { return min + Math.random() * (max - min); }
function _sleep(ms)      { return new Promise(r => setTimeout(r, ms)); }
function _sec(s)         { return s * 1000; }

function _loadSettings() {
  try {
    const raw = require('fs').readFileSync('ZAO-SETTINGS.json', 'utf-8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.onlinePresence) {
      _cfg = Object.assign({}, DEFAULTS, parsed.onlinePresence);
      return parsed.onlinePresence;
    }
  } catch (_) {}
  return {};
}

function _api() {
  return global._botApi || (global.client && global.client.api) || null;
}

function _recordStatus(state, note) {
  _statusLog.unshift({ ts: new Date().toISOString(), state, note: note || "" });
  if (_statusLog.length > 10) _statusLog.pop();
}

/** Returns true on Friday (5), Saturday (6), Sunday (0) */
function _isWeekend() {
  const day = new Date().getDay();
  return day === 0 || day === 5 || day === 6;
}

// ── Session schedule generation ───────────────────────────────────────────────

function _buildDaySchedule() {
  _loadSettings();

  const now      = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const weekend  = _isWeekend();
  const sessions = [];
  const threadCount = (() => {
    const td = global.data && global.data.threadInfo;
    return td && typeof td.size === "number" ? td.size : 0;
  })();
  const patternKind = now.getHours() < 6 ? "late" : now.getHours() < 10 ? "morning" : now.getHours() < 17 ? "day" : now.getHours() < 22 ? "evening" : "night";
  const patternKey = `${now.getDay()}:${patternKind}:${weekend ? "w" : "d"}`;

  // Weekday windows (minute offsets from midnight):
  const WEEKDAY_WINDOWS = [
    { label: "wake-up",     earliest: 360,  latest: 510,  forceShort: true  },
    { label: "mid-morning", earliest: 540,  latest: 690,  forceShort: false },
    { label: "lunch",       earliest: 720,  latest: 810,  forceShort: false },
    { label: "afternoon",   earliest: 870,  latest: 1020, forceShort: false },
    { label: "evening",     earliest: 1080, latest: 1260, forceShort: false },
    { label: "night-check", earliest: 1290, latest: 1410, forceShort: true  }
  ];

  // Weekend windows — shifted later, no forced-short morning
  const WEEKEND_WINDOWS = [
    { label: "wake-up",     earliest: 480,  latest: 660,  forceShort: false },  // 08:00–11:00
    { label: "mid-morning", earliest: 660,  latest: 780,  forceShort: false },  // 11:00–13:00
    { label: "lunch",       earliest: 780,  latest: 870,  forceShort: false },  // 13:00–14:30
    { label: "afternoon",   earliest: 900,  latest: 1080, forceShort: false },  // 15:00–18:00
    { label: "evening",     earliest: 1080, latest: 1320, forceShort: false },  // 18:00–22:00
    { label: "night-check", earliest: 1320, latest: 1440, forceShort: false }   // 22:00–00:00
  ];

  const WINDOWS = weekend ? WEEKEND_WINDOWS : WEEKDAY_WINDOWS;

  let [minSess, maxSess] = _cfg.sessionsPerDay;
  if (patternKind === "night") {
    minSess = Math.max(1, minSess - 1);
    maxSess = Math.max(minSess, maxSess - 1);
  }
  if (threadCount > 25) maxSess += 1;
  if (threadCount > 50) maxSess += 1;
  if (weekend) {
    const bonus = _cfg.weekendSessionBonus || 2;
    minSess += Math.floor(bonus / 2);
    maxSess += bonus;
  }
  const targetCount = _rnd(minSess, maxSess);

  const shuffled = WINDOWS.slice().sort(() => Math.random() - 0.5);
  const evening  = WINDOWS[4];
  const picked   = [evening];
  for (const w of shuffled) {
    if (picked.length >= targetCount) break;
    if (w.label === "evening") continue;
    if (!_cfg.nightSessions && w.label === "night-check" && _rndF(0, 1) > 0.4) continue;
    picked.push(w);
  }

  const longChance = weekend
    ? (_cfg.weekendLongChance || 0.50)
    : _cfg.longSessionChance;
  const patternLongBoost = patternKind === "evening" ? 0.12 : patternKind === "night" ? -0.08 : patternKind === "morning" ? -0.05 : 0;

  for (const s of picked) {
    const startMin = _rnd(s.earliest, s.latest);
    const isLong   = !s.forceShort && Math.random() < Math.max(0.05, Math.min(0.9, longChance + patternLongBoost));
    const isMicro  = !isLong && Math.random() < (_cfg.microOnlineChance || 0.15) * (patternKind === "night" ? 1.35 : 1.0);
    const isIdle   = !isLong && !isMicro && Math.random() < (_cfg.idleOnlineChance || 0.20) * (threadCount > 20 ? 1.1 : 1.0);
    // Seen-only: brief online just to mark messages seen — no actions, no bursts
    const seenOnlyChance = _cfg.seenOnlyChance || 0.12;
    const isSeen   = !isLong && !isMicro && !isIdle && Math.random() < seenOnlyChance;

    let durMin;
    if (isSeen) {
      durMin = _rnd(1, 3);  // 1-3 minutes — just enough to mark seen and leave
    } else if (isMicro) {
      durMin = _rnd((_cfg.microOnlineDuration && _cfg.microOnlineDuration[0]) || 1,
                    (_cfg.microOnlineDuration && _cfg.microOnlineDuration[1]) || 3);
    } else if (isIdle) {
      durMin = _rnd(_cfg.idleOnlineMinDur || 25, _cfg.idleOnlineMaxDur || 45);
    } else if (isLong) {
      durMin = _rnd(_cfg.sessionDurationMax[0], _cfg.sessionDurationMax[1]);
      if (weekend) durMin += _rnd(0, _cfg.weekendDurationBonus || 15);
    } else {
      durMin = _rnd(_cfg.sessionDurationMin[0], _cfg.sessionDurationMin[1]);
    }

    const startMs    = midnight + startMin * 60 * 1000;
    const durationMs = durMin * 60 * 1000;

    if (startMs > Date.now()) {
      sessions.push({
        label: s.label,
        startMs,
        durationMs,
        isLong,
        isMicro,
        isIdle,
        isSeen
      });
    }
  }

  sessions.sort((a, b) => a.startMs - b.startMs);
  _todaySessions = sessions;
  _dayPatternKey = patternKey;
  _dayPatternHistory.unshift({ ts: new Date().toISOString(), key: patternKey, sessions: sessions.length, threadCount });
  if (_dayPatternHistory.length > 14) _dayPatternHistory.pop();

  _log(`Daily schedule built (${weekend ? "WEEKEND" : "weekday"}) — ${sessions.length} session(s): ${
    sessions.map(s => {
      const d = new Date(s.startMs);
      const tag = s.isSeen ? "[SEEN]" : (s.isMicro ? "[MICRO]" : (s.isIdle ? "[IDLE]" : (s.isLong ? "[LONG]" : "")));
      return `${d.getHours().toString().padStart(2,"0")}:${d.getMinutes().toString().padStart(2,"0")}(${Math.round(s.durationMs/60000)}m)${tag}`;
    }).join(", ")
  }`);
}

// ── Message seen / delivered simulation ──────────────────────────────────────

async function _markQueuedSeen() {
  const api = _api();
  if (!api) return;

  const threads = [];
  try {
    const td = global.data && global.data.threadInfo;
    if (td && td.size > 0) {
      for (const [tid] of td) {
        threads.push(String(tid));
        if (threads.length >= 12) break;
      }
    }
  } catch (_) {}

  for (const tid of _pendingSeenQ) {
    if (!threads.includes(String(tid))) threads.push(String(tid));
  }
  _pendingSeenQ = [];

  if (!threads.length) return;

  for (const tid of threads) {
    await _sleep(_sec(_rndF(_cfg.deliverDelayMin, _cfg.deliverDelayMax)));
    try {
      if (typeof api.markAsDelivered === "function") {
        await new Promise(r => api.markAsDelivered(tid, () => r()));
      }
    } catch (_) {}
  }

  await _sleep(_sec(_rndF(_cfg.readDelayMin, _cfg.readDelayMax)));

  try {
    if (typeof api.markAsSeen === "function") {
      await new Promise(r => api.markAsSeen(() => r()));
      _log(`Marked ${threads.length} thread(s) as delivered + seen on wake.`, true);
    }
  } catch (_) {}

  for (const tid of threads.slice(0, 5)) {
    await _sleep(_sec(_rndF(1, 5)));
    try {
      if (typeof api.markAsRead === "function") {
        await new Promise(r => api.markAsRead(tid, () => r()));
      }
    } catch (_) {}
  }
}

// ── Idle typing indicator ─────────────────────────────────────────────────────

async function _simulateIdleTyping() {
  if (Math.random() > _cfg.typingIdleChance) return;

  const api = _api();
  if (!api || typeof api.sendTypingIndicator !== "function") return;

  const td = global.data && global.data.threadInfo;
  if (!td || td.size === 0) return;

  const tids = [...td.keys()];
  const tid  = tids[Math.floor(Math.random() * tids.length)];
  const dur  = _rndF(_cfg.typingIdleDurMin, _cfg.typingIdleDurMax);

  try {
    const stop = api.sendTypingIndicator(tid, () => {});
    _log(`Idle typing indicator on ${tid} for ${Math.round(dur/1000)}s.`, true);
    await _sleep(dur);
    if (stop && typeof stop === "function") stop();
  } catch (_) {}
}
// Longer session → longer mandatory offline gap before next session.

function _calcCoolingMs(durationMs) {
  const cfg = _loadSettings();
  const sessionMin = durationMs / 60000;
  const factor     = cfg.coolingScaleFactor || 0.8;
  const floor      = cfg.coolingMinFloor     || 10;
  const cap        = cfg.coolingMaxCap       || 120;
  const jitterPct = cfg.coolingJitterPercent || 20;
  const coolingMin = Math.max(floor, Math.min(cap, sessionMin * factor));
  const jitter     = coolingMin * (jitterPct / 100);
  const actual     = coolingMin + (Math.random() - 0.5) * jitter * 2;
  return Math.round(actual * 60 * 1000);
}

// ── Going offline ─────────────────────────────────────────────────────────────

function _goOffline(sessionDurationMs) {
  if (!_online) return;
  _online           = false;
  global._botOnline = false;

  if (_currentTimer) { clearTimeout(_currentTimer); _currentTimer = null; }

  const durationMin = Math.round((sessionDurationMs || 0) / 60000);
  _log(`Going OFFLINE — session ended (${durationMin} min).`);
  _recordStatus("offline", "session_end");

  const coolingMs  = _calcCoolingMs(sessionDurationMs || 0);
  _coolingUntil    = Date.now() + coolingMs;
  _log(`Post-session cooling: ${Math.round(coolingMs / 60000)} min before next session.`);

  try {
    const sim = require("./HumanActivitySimulator");
    if (typeof sim.onPresenceOffline === "function") sim.onPresenceOffline();
  } catch (_) {}

  _scheduleNextSession();
}

// ── Going online ──────────────────────────────────────────────────────────────

async function _goOnline(session) {
  if (_online) return;

  // Respect external online flag (if set by another system)
  const cfg = _loadSettings();
  if (cfg.respectExternalOnline && global._botOnline === false) {
    _log(`External online flag set — suppressing session "${session.label}"`);
    return;
  }

  // Respect cooling period from previous session
  const now = Date.now();
  if (_coolingUntil > now) {
    const waitMs = _coolingUntil - now;
    _log(`Cooling period — delaying session "${session.label}" by ${Math.round(waitMs/60000)} min.`);
    const t = setTimeout(async () => {
      try { await _goOnline(session); } catch (_) {}
    }, waitMs);
    if (typeof t.unref === "function") t.unref();
    return;
  }

  _online               = true;
  global._botOnline     = true;
  _sessionCount++;

  const modeTag = session.isSeen ? " [SEEN]" : (session.isMicro ? " [MICRO]" : (session.isIdle ? " [IDLE]" : (session.isLong ? " [LONG]" : "")));
  _log(`Going ONLINE — session "${session.label}" (${Math.round(session.durationMs / 60000)} min)${modeTag}`);
  _recordStatus("online", session.label);

  // ── Seen-only session: mark everything read then leave — no bursts, no typing ──
  if (session.isSeen) {
    await _markQueuedSeen();
    _log(`Seen-only session "${session.label}" — marked seen, going offline shortly.`, true);
    _currentTimer = setTimeout(() => {
      _goOffline(session.durationMs);
    }, session.durationMs);
    if (typeof _currentTimer.unref === "function") _currentTimer.unref();
    return;
  }

  // First burst — simulate "just opened the app" activity (skip for idle-online)
  if (!session.isIdle) {
    try {
      const sim = require("./HumanActivitySimulator");
      if (typeof sim.triggerBurst === "function") sim.triggerBurst();
    } catch (_) {}
  }

  await _markQueuedSeen();

  // First idle typing window (20-120 s into session)
  const typingDelay1 = _sec(_rndF(20, 120));
  setTimeout(() => _simulateIdleTyping().catch(() => {}), typingDelay1);

  // Mid-session second burst (30-70 % through session) — skip for idle-online
  if (!session.isIdle) {
    const midBurstMs = Math.round(session.durationMs * _rndF(0.30, 0.70));
    setTimeout(() => {
      if (!_online) return;
      try {
        const sim = require("./HumanActivitySimulator");
        if (typeof sim.triggerBurst === "function") sim.triggerBurst();
        _log("Mid-session activity burst triggered.", true);
      } catch (_) {}
    }, midBurstMs);
  }

  // Mid-session seen sweep
  const midSeenMs = Math.round(session.durationMs * _rndF(0.35, 0.65));
  setTimeout(async () => {
    if (!_online) return;
    try {
      const api = _api();
      if (api && typeof api.markAsSeen === "function") {
        await new Promise(r => api.markAsSeen(() => r()));
        _log("Mid-session seen sweep.", true);
      }
    } catch (_) {}
  }, midSeenMs);

  // Second idle typing window (60-80 % through session)
  const typingDelay2 = Math.round(session.durationMs * _rndF(0.60, 0.80));
  setTimeout(() => {
    if (!_online) return;
    _simulateIdleTyping().catch(() => {});
  }, typingDelay2);

  if (session.isIdle) {
    const idlePulseMs = Math.round(session.durationMs * _rndF(0.45, 0.75));
    setTimeout(() => {
      if (!_online) return;
      try {
        const sim = require("./HumanActivitySimulator");
        if (typeof sim.recordRealActivity === "function" && Math.random() < 0.3) sim.recordRealActivity();
      } catch (_) {}
    }, idlePulseMs);
  }

  // Schedule going offline at end of session
  _currentTimer = setTimeout(() => {
    _goOffline(session.durationMs);
  }, session.durationMs);
  if (typeof _currentTimer.unref === "function") _currentTimer.unref();
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

function _scheduleNextSession() {
  if (!_cfg.enable) return;

  const cfg = _loadSettings();
  const now = Date.now();
  _todaySessions = _todaySessions.filter(s => s.startMs > now);

  if (_todaySessions.length === 0) {
    const d = new Date();
    const tomorrowMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
    const msUntilMidnight  = Math.max(60 * 1000, tomorrowMidnight - Date.now());
    const maintenanceMode  = cfg.maintenanceMode || false;
    if (maintenanceMode) {
      _log(`Maintenance mode active — suppressing new sessions until reset.`);
      const t = setTimeout(() => _scheduleNextSession(), 24 * 60 * 1000);
      if (typeof t.unref === "function") t.unref();
      return;
    }

    _log(`All sessions done for today. Next schedule in ${Math.round(msUntilMidnight / 60000)} min.`);
    const t = setTimeout(() => {
      _buildDaySchedule();
      _scheduleNextSession();
    }, msUntilMidnight);
    if (typeof t.unref === "function") t.unref();
    return;
  }

  const next = _todaySessions.shift();
  if (!next) return;

  const waitMs = Math.max(0, next.startMs - now);
  _log(`Next online session "${next.label}" in ${Math.round(waitMs / 60000)} min.`);
  const t = setTimeout(async () => {
    try { await _goOnline(next); } catch (_) {}
    _scheduleNextSession();
  }, waitMs);
  if (typeof t.unref === "function") t.unref();
}

// ── Offline message queue ─────────────────────────────────────────────────────

function queueForSeen(threadID) {
  if (_online) return;
  const tid = String(threadID);
  if (!_pendingSeenQ.includes(tid)) _pendingSeenQ.push(tid);
}

// ── Public API ────────────────────────────────────────────────────────────────

function start() {
  if (_started) return;
  _started = true;
  _loadSettings();

  if (!_cfg.enable) {
    _log("Online Presence Engine disabled in settings.");
    global._botOnline = true;
    return;
  }

  _online           = false;
  global._botOnline = false;

  _buildDaySchedule();
  _scheduleNextSession();

  // Midnight rebuild safety net
  if (!_midnightRebuildTimer) {
    _midnightRebuildTimer = setInterval(() => {
      const h = new Date().getHours();
      const m = new Date().getMinutes();
      if (h === 0 && m < 5) {
        _buildDaySchedule();
      }
    }, 5 * 60 * 1000);
    if (typeof _midnightRebuildTimer.unref === "function") _midnightRebuildTimer.unref();
  }

  _log(`Online Presence Engine v2.0 started — ${_todaySessions.length} session(s) scheduled today (${_isWeekend() ? "WEEKEND" : "weekday"}).`);
}

function isOnline() { return _online; }

function getStatus() {
  return {
    online:         _online,
    sessionCount:   _sessionCount,
    pendingQueue:   _pendingSeenQ.length,
    todayRemaining: _todaySessions.length,
    isWeekend:      _isWeekend(),
    dayPatternKey:  _dayPatternKey,
    coolingUntil:   _coolingUntil > Date.now() ? new Date(_coolingUntil).toISOString() : null,
    nextSession:    _todaySessions[0]
      ? new Date(_todaySessions[0].startMs).toISOString()
      : null,
    recentChanges:  _statusLog.slice(0, 5),
    dayPatternHistory: _dayPatternHistory.slice(0, 5)
  };
}

module.exports = { start, isOnline, queueForSeen, getStatus, enableMaintenanceMode: (flag) => { _loadSettings().maintenanceMode = flag; } };
