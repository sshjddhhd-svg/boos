"use strict";

/**
 * HumanActivitySimulator
 * =======================
 * A new standalone system that performs realistic, low-volume Facebook
 * session activity during idle periods. The goal is to make the account's
 * session look like it belongs to a real person who periodically reads
 * their messages, not an always-off bot that only wakes up to send.
 *
 * Actions performed (randomly selected, 1-2 per cycle):
 *   • Mark the most recently active thread as "read"
 *   • Fetch the thread list (simulates inbox check)
 *   • Fetch basic user info for a random known user ID
 *
 * Scheduling:
 *   • First cycle: 8-15 minutes after bot starts (not immediately — avoids
 *     coinciding with the login burst).
 *   • Subsequent cycles: 18-35 minutes apart with ±5 min Gaussian jitter.
 *   • Paused during active relogin or tier switch.
 *   • Skipped if bot sent a message within the last 3 minutes (real activity
 *     just happened; no need to add artificial reads on top).
 */

const LOG_PREFIX = "[ HUMAN-SIM ]: ";

// ── Tunables ──────────────────────────────────────────────────────────────
const FIRST_CYCLE_MIN_MS  =  8 * 60 * 1000;
const FIRST_CYCLE_MAX_MS  = 15 * 60 * 1000;
const CYCLE_MIN_MS        = 18 * 60 * 1000;
const CYCLE_MAX_MS        = 35 * 60 * 1000;
const JITTER_MS           =  5 * 60 * 1000;
const REAL_ACTIVITY_GAP   =  3 * 60 * 1000;   // skip if real message in last N ms
const MAX_ACTIONS_PER_CYCLE = 2;
const INTER_ACTION_MIN_MS = 8  * 1000;
const INTER_ACTION_MAX_MS = 25 * 1000;

// ── State ─────────────────────────────────────────────────────────────────
let _timer        = null;
let _started      = false;
let _cycleCount   = 0;
let _actionsTotal = 0;
let _lastCycleTs  = null;
let _lastRealMsgTs = 0;

function _log(msg) {
  try {
    const logger = global.loggeryuki;
    if (logger) {
      logger.log([
        { message: LOG_PREFIX, color: ["red", "cyan"] },
        { message: msg, color: "white" },
      ]);
      return;
    }
  } catch (_) {}
  console.log(LOG_PREFIX + msg);
}

function _randomMs(min, max) {
  return min + Math.floor(Math.random() * (max - min));
}

function _jitteredCycleMs() {
  const base   = _randomMs(CYCLE_MIN_MS, CYCLE_MAX_MS);
  const jitter = Math.floor((Math.random() - 0.5) * 2 * JITTER_MS);
  return Math.max(CYCLE_MIN_MS, base + jitter);
}

function _sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Get a live FCA API reference.
 */
function _getApi() {
  return global._botApi || (global.client && global.client.api) || null;
}

/**
 * Pick N unique random elements from an array.
 */
function _sample(arr, n) {
  const copy = arr.slice();
  const out  = [];
  while (out.length < n && copy.length > 0) {
    const idx = Math.floor(Math.random() * copy.length);
    out.push(copy.splice(idx, 1)[0]);
  }
  return out;
}

// ── Individual actions ─────────────────────────────────────────────────────

async function _actionMarkRead(api) {
  try {
    const threadData = global.data && global.data.threadInfo;
    if (!threadData || threadData.size === 0) return;
    const tids = [...threadData.keys()];
    if (!tids.length) return;
    const tid = tids[Math.floor(Math.random() * tids.length)];
    await new Promise((resolve) => {
      if (typeof api.markAsRead === "function") {
        api.markAsRead(tid, err => resolve());
      } else {
        resolve();
      }
    });
    _log(`Action: marked thread ${tid} as read.`);
    _actionsTotal++;
  } catch (_) {}
}

async function _actionFetchThreadList(api) {
  try {
    await new Promise((resolve) => {
      if (typeof api.getThreadList === "function") {
        api.getThreadList(10, null, ["INBOX"], (err, list) => {
          if (!err && Array.isArray(list)) {
            _log(`Action: fetched thread list (${list.length} threads).`);
          }
          resolve();
        });
      } else {
        resolve();
      }
    });
    _actionsTotal++;
  } catch (_) {}
}

async function _actionFetchUserInfo(api) {
  try {
    const allUsers = global.data && global.data.allUserID;
    if (!allUsers || !allUsers.length) return;
    const uid = allUsers[Math.floor(Math.random() * Math.min(allUsers.length, 50))];
    if (!uid) return;
    await new Promise((resolve) => {
      if (typeof api.getUserInfo === "function") {
        api.getUserInfo([uid], (err) => resolve());
      } else {
        resolve();
      }
    });
    _log(`Action: fetched user info for ${uid}.`);
    _actionsTotal++;
  } catch (_) {}
}

const ACTIONS = [
  _actionMarkRead,
  _actionFetchThreadList,
  _actionFetchUserInfo,
];

/**
 * Run one simulation cycle.
 */
async function _runCycle() {
  if (global.isRelogining) {
    _log("Skipping cycle — relogin in progress.");
    return;
  }

  // Skip if real message activity happened recently
  const timeSinceRealMsg = Date.now() - _lastRealMsgTs;
  if (_lastRealMsgTs > 0 && timeSinceRealMsg < REAL_ACTIVITY_GAP) {
    _log(`Skipping cycle — real message activity ${Math.round(timeSinceRealMsg / 1000)}s ago.`);
    return;
  }

  const api = _getApi();
  if (!api) {
    _log("Skipping cycle — no active API.");
    return;
  }

  _cycleCount++;
  _lastCycleTs = new Date().toISOString();
  const numActions = 1 + Math.floor(Math.random() * MAX_ACTIONS_PER_CYCLE);
  const selected   = _sample(ACTIONS, Math.min(numActions, ACTIONS.length));

  _log(`Cycle ${_cycleCount}: performing ${selected.length} organic action(s).`);

  for (const action of selected) {
    await action(api);
    if (selected.indexOf(action) < selected.length - 1) {
      await _sleep(_randomMs(INTER_ACTION_MIN_MS, INTER_ACTION_MAX_MS));
    }
  }
}

/**
 * Schedule the next cycle using jittered delay.
 */
function _scheduleNext(delayMs) {
  _timer = setTimeout(async () => {
    try { await _runCycle(); } catch (_) {}
    _scheduleNext(_jitteredCycleMs());
  }, delayMs);
  if (typeof _timer.unref === "function") _timer.unref();
}

/**
 * Notify the simulator that a real message was sent, to suppress the
 * next idle cycle (avoid double-activity bursts).
 */
function recordRealActivity() {
  _lastRealMsgTs = Date.now();
}

/**
 * Start the Human Activity Simulator.
 * Safe to call multiple times.
 */
function start(api) {
  if (_started) return;
  _started = true;

  const firstDelay = _randomMs(FIRST_CYCLE_MIN_MS, FIRST_CYCLE_MAX_MS);
  _log(`Human Activity Simulator started. First cycle in ${Math.round(firstDelay / 60000)} min.`);
  _log(`  Cycle interval: ${CYCLE_MIN_MS / 60000}-${CYCLE_MAX_MS / 60000} min | Actions: 1-${MAX_ACTIONS_PER_CYCLE}/cycle`);

  _scheduleNext(firstDelay);
}

/**
 * Return status snapshot for the panel.
 */
function getStatus() {
  return {
    active:       _started,
    cycleCount:   _cycleCount,
    actionsTotal: _actionsTotal,
    lastCycleTs:  _lastCycleTs,
    lastRealMsgTs: _lastRealMsgTs ? new Date(_lastRealMsgTs).toISOString() : null,
  };
}

module.exports = { start, recordRealActivity, getStatus };
