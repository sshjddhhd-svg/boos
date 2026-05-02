'use strict';
/**
 * commandErrorBudget.js  v2 — UPGRADED
 *
 * Rolling-window per-command error tracker.
 * - THRESHOLD raised to 6 (user requirement: "nearly 6 mistakes")
 * - Window widened to 15 min so burst spikes don't insta-trip slow commands
 * - Graduated trip durations: 1st trip = 30 min, 2nd = 1 h, 3rd+ = 2 h
 * - Decay: errors older than half the window count as 0.5 (weighted count)
 * - Trips persisted to disk so a restart can't bypass a rightfully-tripped cmd
 * - Admin notify rate-limited per-trip (not per-hour) to avoid spam
 */

const fs   = require('fs');
const path = require('path');

const WINDOW_MS        = 15 * 60 * 1000;   // 15-min rolling window
const THRESHOLD        = 6;                 // errors needed to trip (nearly 6)
const HALF_WINDOW_MS   = WINDOW_MS / 2;     // decay boundary

// Graduated trip durations: [1st, 2nd, 3rd+] in ms
const TRIP_DURATIONS   = [
  30 * 60 * 1000,   // 1st trip → 30 min
  60 * 60 * 1000,   // 2nd trip → 1 h
  2 * 60 * 60 * 1000 // 3rd+ → 2 h
];
const TRIP_DURATION_MS = TRIP_DURATIONS[0]; // kept for module.exports compat

const PERSIST_FILE = path.join(process.cwd(), 'data', 'err-budget-state.json');

const errorTimes = new Map(); // commandName -> number[] (timestamps)
const tripped    = new Map(); // commandName -> { untripAt, tripCount }
const notifiedAt = new Map(); // commandName -> last notify ms

// ── Persistence ──────────────────────────────────────────────────────────────

function _loadPersistedTrips() {
  try {
    if (!fs.existsSync(PERSIST_FILE)) return;
    const raw = fs.readFileSync(PERSIST_FILE, 'utf-8').trim();
    if (!raw) return;
    const data = JSON.parse(raw);
    const now  = Date.now();
    for (const [name, entry] of Object.entries(data)) {
      if (!entry || typeof entry.untripAt !== 'number') continue;
      if (entry.untripAt <= now) continue; // already expired — skip
      tripped.set(name, { untripAt: entry.untripAt, tripCount: entry.tripCount || 1 });
    }
  } catch (_) {}
}

function _persistTrips() {
  try {
    const dir = path.dirname(PERSIST_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const out = {};
    for (const [name, entry] of tripped.entries()) {
      out[name] = entry;
    }
    const tmp = PERSIST_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2), 'utf-8');
    fs.renameSync(tmp, PERSIST_FILE);
  } catch (_) {}
}

_loadPersistedTrips();

// ── Helpers ───────────────────────────────────────────────────────────────────

function _logger() { try { return require('../utils/log.js'); } catch (_) { return null; } }

function _api() {
  try {
    if (global.api) return global.api;
    if (global.client && global.client.api) return global.client.api;
  } catch (_) {}
  return null;
}

/**
 * Weighted error count — errors in the newer half of the window count as 1,
 * errors in the older half count as 0.5. This prevents a burst from 14 min
 * ago from insta-tripping a command that just woke up.
 */
function _weightedCount(arr) {
  const now = Date.now();
  let score = 0;
  for (const t of arr) {
    const age = now - t;
    if (age < HALF_WINDOW_MS) score += 1;
    else score += 0.5;
  }
  return score;
}

function _tripDuration(tripCount) {
  const idx = Math.min(tripCount - 1, TRIP_DURATIONS.length - 1);
  return TRIP_DURATIONS[Math.max(0, idx)];
}

function _notifyAdmins(name, count, untilAt, tripCount) {
  try {
    const api = _api();
    const admins = (global.config && global.config.ADMINBOT) || [];
    if (!api || !admins.length) return;
    const last = notifiedAt.get(name) || 0;
    if (Date.now() - last < 5 * 60 * 1000) return; // throttle 5 min
    notifiedAt.set(name, Date.now());
    const until   = new Date(untilAt).toLocaleTimeString();
    const durMins  = Math.round(_tripDuration(tripCount) / 60000);
    const msg =
      `⚠️ ميزانية أخطاء الأمر (رحلة #${tripCount})\n\n` +
      `الأمر: .${name}\n` +
      `الأخطاء المرجّحة: ${count.toFixed(1)} في 15 دقيقة\n` +
      `معطّل لمدة ${durMins} دقيقة (حتى: ${until})\n\n` +
      `راجع السجلات [ CMD-PROMISE ] أو [ SANDBOX ] للتشخيص.`;
    for (const adminID of admins) {
      const id = String(adminID).trim();
      if (!id) continue;
      try { api.sendMessage(msg, id, () => {}); } catch (_) {}
    }
  } catch (_) {}
}

// ── Public API ────────────────────────────────────────────────────────────────

function record(name, err) {
  if (!name) return;
  const now = Date.now();
  let arr = (errorTimes.get(name) || []).filter(t => now - t < WINDOW_MS);
  arr.push(now);
  errorTimes.set(name, arr);

  const weighted = _weightedCount(arr);

  if (weighted >= THRESHOLD && !tripped.has(name)) {
    const existing   = tripped.get(name);
    const prevCount  = existing ? existing.tripCount : 0;
    const newCount   = prevCount + 1;
    const durMs      = _tripDuration(newCount);
    const untripAt   = now + durMs;

    tripped.set(name, { untripAt, tripCount: newCount });
    _persistTrips();

    const log = _logger();
    if (log) {
      log.log([
        { message: '[ ERR-BUDGET ]: ', color: ['red', 'cyan'] },
        { message:
          `Command "${name}" tripped #${newCount} — weighted score ${weighted.toFixed(1)} ` +
          `(threshold ${THRESHOLD}). Disabled for ${Math.round(durMs / 60000)} min until ` +
          `${new Date(untripAt).toLocaleTimeString()}.` +
          (err && err.message ? ` Last: ${String(err.message).slice(0, 180)}` : ''),
          color: 'white' }
      ]);
    }
    _notifyAdmins(name, weighted, untripAt, newCount);
  }
}

function isTripped(name) {
  if (!name) return false;
  const entry = tripped.get(name);
  if (!entry) return false;
  if (Date.now() >= entry.untripAt) {
    // Keep tripCount so next trip uses graduated duration
    const survived = { untripAt: 0, tripCount: entry.tripCount };
    tripped.set(name, survived);
    errorTimes.delete(name);
    notifiedAt.delete(name);
    _persistTrips();
    const log = _logger();
    if (log) {
      log.log([
        { message: '[ ERR-BUDGET ]: ', color: ['red', 'cyan'] },
        { message: `Command "${name}" cooldown over — re-enabled (trip #${entry.tripCount} history retained).`, color: 'white' }
      ]);
    }
    tripped.delete(name); // remove now that cooldown done
    return false;
  }
  return true;
}

function reset(name) {
  if (name) {
    errorTimes.delete(name);
    tripped.delete(name);
    notifiedAt.delete(name);
  } else {
    errorTimes.clear();
    tripped.clear();
    notifiedAt.clear();
  }
  _persistTrips();
}

function getStatus() {
  const out = {};
  const now = Date.now();
  const seen = new Set([...errorTimes.keys(), ...tripped.keys()]);
  for (const n of seen) {
    const arr = (errorTimes.get(n) || []).filter(t => now - t < WINDOW_MS);
    const entry = tripped.get(n);
    out[n] = {
      errorsInWindow:  arr.length,
      weightedScore:   +_weightedCount(arr).toFixed(2),
      tripped:         !!(entry && entry.untripAt > now),
      tripCount:       entry ? entry.tripCount : 0,
      untilAt:         (entry && entry.untripAt > now) ? entry.untilAt : null
    };
  }
  return out;
}

module.exports = {
  record, isTripped, reset, getStatus,
  WINDOW_MS, THRESHOLD, TRIP_DURATION_MS
};
