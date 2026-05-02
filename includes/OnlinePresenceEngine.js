"use strict";

/**
 * OnlinePresenceEngine  v1.0
 * ============================================================
 * Simulates realistic Facebook online/offline presence patterns.
 *
 * Throughout the day the bot cycles through:
 *   OFFLINE  →  (random gap)  →  ONLINE SESSION  →  OFFLINE  →  …
 *
 * When going ONLINE the engine:
 *   1. Sets global._botOnline = true
 *   2. Marks queued unread messages as "delivered" (staggered)
 *   3. After a short reading-delay, marks them as "seen"
 *   4. Fires a burst signal to HumanActivitySimulator
 *   5. Optionally sends idle typing indicators on a random thread
 *      (simulates user opening a chat then deciding not to reply)
 *
 * When going OFFLINE:
 *   1. Sets global._botOnline = false
 *   2. Incoming messages still arrive but are NOT seen until
 *      the next online window opens
 *
 * Daily session schedule is regenerated every midnight.
 * The number and timing of sessions mirror real human patterns:
 *   - Morning check (wake-up)
 *   - Mid-morning / lunch scroll
 *   - Afternoon check(s)
 *   - Evening session (longest)
 *   - Optional late-night quick check
 *
 * Config lives in ZAO-SETTINGS.json under "onlinePresence".
 * All fields are optional — safe defaults are used.
 */

const LOG_PREFIX = "[ ONLINE-PRESENCE ]: ";

const DEFAULTS = {
  enable:              true,
  sessionsPerDay:      [4, 7],         // [min, max] online windows per day
  sessionDurationMin:  [4, 12],        // [min, max] minutes per session
  sessionDurationMax:  [15, 55],       // [min, max] minutes for longer sessions
  // 70 % of sessions are short (4-12 min), 30 % are long (15-55 min)
  longSessionChance:   0.30,
  readDelayMin:        4,              // seconds before marking seen after delivered
  readDelayMax:        18,
  deliverDelayMin:     1,             // seconds before marking delivered
  deliverDelayMax:     6,
  typingIdleChance:    0.40,          // chance of idle typing indicator per session
  typingIdleDurMin:    3000,          // ms typing indicator shown
  typingIdleDurMax:    9000,
  nightSessions:       false,          // allow sessions between 00:00–05:30
  logVerbose:          false
};

// ── State ─────────────────────────────────────────────────────────────────────
let _cfg            = Object.assign({}, DEFAULTS);
let _started        = false;
let _online         = false;
let _sessionCount   = 0;              // sessions today
let _todaySessions  = [];             // scheduled [{startMs, durationMs}]
let _currentTimer   = null;
let _statusLog      = [];             // last 10 state changes
let _pendingSeenQ   = [];             // thread IDs queued for seen-marking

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
function _min(m)         { return m * 60 * 1000; }
function _sec(s)         { return s * 1000; }
function _loadSettings() {
  try {
    const raw = require("fs").readFileSync("ZAO-SETTINGS.json", "utf8");
    const cfg = JSON.parse(raw);
    if (cfg && cfg.onlinePresence) _cfg = Object.assign({}, DEFAULTS, cfg.onlinePresence);
  } catch (_) {}
}

function _api() {
  return global._botApi || (global.client && global.client.api) || null;
}

function _recordStatus(state, note) {
  _statusLog.unshift({ ts: new Date().toISOString(), state, note: note || "" });
  if (_statusLog.length > 10) _statusLog.pop();
}

// ── Session schedule generation ───────────────────────────────────────────────
// Builds a realistic daily schedule anchored to real human usage windows.

function _buildDaySchedule() {
  _loadSettings();

  const now      = new Date();
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sessions = [];

  // Anchor windows (minute offsets from midnight):
  //  Wake-up check:       06:00–08:30
  //  Mid-morning scroll:  09:00–11:30
  //  Lunch break:         12:00–13:30
  //  Afternoon check:     14:30–17:00
  //  Evening session:     18:00–21:00
  //  Night quick check:   21:30–23:30 (optional)
  const WINDOWS = [
    { label: "wake-up",     earliest: 360,  latest: 510,  forceShort: true  },
    { label: "mid-morning", earliest: 540,  latest: 690,  forceShort: false },
    { label: "lunch",       earliest: 720,  latest: 810,  forceShort: false },
    { label: "afternoon",   earliest: 870,  latest: 1020, forceShort: false },
    { label: "evening",     earliest: 1080, latest: 1260, forceShort: false },
    { label: "night-check", earliest: 1290, latest: 1410, forceShort: true  }
  ];

  const [minSess, maxSess] = _cfg.sessionsPerDay;
  const targetCount = _rnd(minSess, maxSess);

  // Pick a random subset of windows (always include evening)
  const shuffled  = WINDOWS.slice().sort(() => Math.random() - 0.5);
  const evening   = WINDOWS[4];
  const picked    = [evening];
  for (const w of shuffled) {
    if (picked.length >= targetCount) break;
    if (w.label === "evening") continue;
    if (!_cfg.nightSessions && w.label === "night-check" &&
        _rndF(0, 1) > 0.4) continue;
    picked.push(w);
  }

  for (const w of picked) {
    const startMin = _rnd(w.earliest, w.latest);
    const isLong   = !w.forceShort && Math.random() < _cfg.longSessionChance;
    const durMin   = isLong
      ? _rnd(_cfg.sessionDurationMax[0], _cfg.sessionDurationMax[1])
      : _rnd(_cfg.sessionDurationMin[0], _cfg.sessionDurationMin[1]);

    const startMs    = midnight + startMin * 60 * 1000;
    const durationMs = durMin * 60 * 1000;

    // Only schedule future sessions
    if (startMs > Date.now()) {
      sessions.push({ label: w.label, startMs, durationMs });
    }
  }

  // Sort by start time
  sessions.sort((a, b) => a.startMs - b.startMs);
  _todaySessions = sessions;

  _log(`Daily schedule built — ${sessions.length} session(s): ${
    sessions.map(s => {
      const d = new Date(s.startMs);
      return `${d.getHours().toString().padStart(2,"0")}:${d.getMinutes().toString().padStart(2,"0")} (${Math.round(s.durationMs/60000)}min)`;
    }).join(", ")
  }`);
}

// ── Message seen / delivered simulation ──────────────────────────────────────

async function _markQueuedSeen() {
  const api = _api();
  if (!api) return;

  // Collect threads with unread messages from the global threadInfo cache
  const threads = [];
  try {
    const td = global.data && global.data.threadInfo;
    if (td && td.size > 0) {
      for (const [tid] of td) {
        threads.push(String(tid));
        if (threads.length >= 12) break;  // cap to avoid spam
      }
    }
  } catch (_) {}

  // Also drain the pending queue built during offline time
  for (const tid of _pendingSeenQ) {
    if (!threads.includes(String(tid))) threads.push(String(tid));
  }
  _pendingSeenQ = [];

  if (!threads.length) return;

  // Step 1: mark as delivered (staggered)
  for (const tid of threads) {
    await _sleep(_sec(_rndF(_cfg.deliverDelayMin, _cfg.deliverDelayMax)));
    try {
      if (typeof api.markAsDelivered === "function") {
        await new Promise(r => api.markAsDelivered(tid, () => r()));
      }
    } catch (_) {}
  }

  // Step 2: simulate reading delay then mark as seen
  await _sleep(_sec(_rndF(_cfg.readDelayMin, _cfg.readDelayMax)));

  // Mark all as seen at once (like tapping into Messenger)
  try {
    if (typeof api.markAsSeen === "function") {
      await new Promise(r => api.markAsSeen(() => r()));
      _log(`Marked ${threads.length} thread(s) as delivered + seen on wake.`, true);
    }
  } catch (_) {}

  // Step 3: individually mark each thread as read with random short delays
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
// Simulates opening a chat, starting to type, then changing mind and closing.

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

// ── Going online ──────────────────────────────────────────────────────────────

async function _goOnline(session) {
  if (_online) return;
  _online               = true;
  global._botOnline     = true;
  _sessionCount++;

  _log(`Going ONLINE — session "${session.label}" (${Math.round(session.durationMs / 60000)} min)`);
  _recordStatus("online", session.label);

  // Signal HumanActivitySimulator to start a burst cycle
  try {
    const sim = require("./HumanActivitySimulator");
    if (typeof sim.triggerBurst === "function") sim.triggerBurst();
  } catch (_) {}

  // Mark queued messages as delivered/seen
  await _markQueuedSeen();

  // Idle typing occasionally
  const typingDelay = _sec(_rndF(20, 120));
  setTimeout(() => _simulateIdleTyping().catch(() => {}), typingDelay);

  // Run a second seen sweep mid-session (catches messages that arrive after going online)
  const midSessionMs = Math.round(session.durationMs * _rndF(0.35, 0.65));
  setTimeout(async () => {
    if (!_online) return;
    try {
      const api = _api();
      if (api && typeof api.markAsSeen === "function") {
        await new Promise(r => api.markAsSeen(() => r()));
        _log("Mid-session seen sweep.", true);
      }
    } catch (_) {}
  }, midSessionMs);

  // Schedule going offline at end of session
  _currentTimer = setTimeout(() => {
    _goOffline();
  }, session.durationMs);
  if (typeof _currentTimer.unref === "function") _currentTimer.unref();
}

// ── Going offline ─────────────────────────────────────────────────────────────

function _goOffline() {
  if (!_online) return;
  _online           = false;
  global._botOnline = false;

  _log("Going OFFLINE — incoming messages will queue for next session.");
  _recordStatus("offline", "session ended");

  // Signal HumanActivitySimulator to pause heavy activity
  try {
    const sim = require("./HumanActivitySimulator");
    if (typeof sim.onPresenceOffline === "function") sim.onPresenceOffline();
  } catch (_) {}

  // Schedule the next session from today's remaining list
  _scheduleNextSession();
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

function _scheduleNextSession() {
  if (!_cfg.enable) return;

  const now = Date.now();

  // Remove past sessions
  _todaySessions = _todaySessions.filter(s => s.startMs > now);

  if (_todaySessions.length === 0) {
    // All done for today — rebuild schedule at midnight
    const midnight = new Date();
    midnight.setHours(24, 0, 5, 0);  // 00:00:05 tomorrow
    const msUntilMidnight = midnight.getTime() - now;
    _log(`All sessions done for today. Next schedule in ${Math.round(msUntilMidnight / 60000)} min.`);
    setTimeout(() => {
      _buildDaySchedule();
      _scheduleNextSession();
    }, msUntilMidnight);
    return;
  }

  const next    = _todaySessions.shift();
  const waitMs  = Math.max(0, next.startMs - now);
  const waitMin = Math.round(waitMs / 60000);

  _log(`Next online session "${next.label}" in ${waitMin} min.`);

  const t = setTimeout(async () => {
    try { await _goOnline(next); } catch (_) {}
  }, waitMs);
  if (typeof t.unref === "function") t.unref();
}

// ── Offline message queue ─────────────────────────────────────────────────────
// Called by ZAO.js when a message arrives while bot is offline
// so we can mark it seen when we come back online.

function queueForSeen(threadID) {
  if (_online) return;  // already online, no need to queue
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
    global._botOnline = true;  // default to always-online if disabled
    return;
  }

  // Start as offline
  _online           = false;
  global._botOnline = false;

  _buildDaySchedule();
  _scheduleNextSession();

  // Midnight rebuild (safety net in case bot runs past midnight)
  setInterval(() => {
    const h = new Date().getHours();
    const m = new Date().getMinutes();
    if (h === 0 && m < 5) {
      _buildDaySchedule();
    }
  }, 5 * 60 * 1000);

  _log(`Online Presence Engine started — ${_todaySessions.length} session(s) scheduled today.`);
}

function isOnline() { return _online; }

function getStatus() {
  return {
    online:        _online,
    sessionCount:  _sessionCount,
    pendingQueue:  _pendingSeenQ.length,
    todayRemaining: _todaySessions.length,
    nextSession:    _todaySessions[0]
      ? new Date(_todaySessions[0].startMs).toISOString()
      : null,
    recentChanges: _statusLog.slice(0, 5)
  };
}

module.exports = { start, isOnline, queueForSeen, getStatus };
