'use strict';

/**
 * humanStealth.js  v1.0
 * ======================
 * Proactive human-camouflage system for ZAO.
 * Adapted from /white stealth engine — tuned for ZAO architecture.
 *
 * Layers:
 *  1 — Presence Cycling      random online / idle / offline transitions
 *                            so the account is never "always-online"
 *  2 — Mobile Page Browsing  axios HEAD to m.facebook.com / mbasic with
 *                            real session cookies (simulates tab switching)
 *  3 — Mark-as-Read Sim      irregularly marks active threads as read,
 *                            like a user glancing at their phone
 *  4 — Sleep Mode            goes quiet during night hours (configurable)
 *  5 — User-Agent Rotation   rotates a pool of real Android/iOS UA strings
 *  6 — Session Breaks        extended idle periods (30–120 min, 1–2×/day)
 *                            simulating the user putting the phone down —
 *                            the most bot-distinguishing behaviour pattern
 *
 * Config in ZAO-SETTINGS.json under "humanStealth" key:
 *   enable          boolean   (default true)
 *   sleepHourStart  0-23      (default 2)
 *   sleepHourEnd    0-23      (default 7)
 *   maxDailyBreaks  number    (default 2)
 */

const axios = require('axios');
const fs    = require('fs');

const LOG_PREFIX = '[ HUMAN-STEALTH ]: ';

function _log(msg, warn) {
  try {
    const l = global.loggeryuki;
    if (l) {
      l.log([
        { message: LOG_PREFIX, color: ['red', 'cyan'] },
        { message: msg, color: warn ? 'yellow' : 'white' }
      ]);
      return;
    }
  } catch (_) {}
  console.log(LOG_PREFIX + msg);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _randMs(minMin, maxMin) {
  const lo = minMin * 60_000;
  const hi = maxMin * 60_000;
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function _randInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

const _sleep = ms => new Promise(r => setTimeout(r, ms));

function _loadCfg() {
  try {
    const raw = fs.readFileSync('ZAO-SETTINGS.json', 'utf8');
    return JSON.parse(raw).humanStealth || {};
  } catch (_) { return {}; }
}

/**
 * Timezone-aware local hour (0-23).
 * Reads timezone from ZAO-SETTINGS.json → "timeZone" field (e.g. "Asia/Riyadh").
 * Falls back to system time if timezone is invalid or unset.
 */
function _hour() {
  try {
    const raw  = fs.readFileSync('ZAO-SETTINGS.json', 'utf8');
    const parsed = JSON.parse(raw); // [FIX] parse once — was parsed twice on same string
    const tz   = parsed.timeZone || parsed.timezone || '';
    if (tz) {
      const h = parseInt(
        new Date().toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false }),
        10
      );
      if (!isNaN(h)) return h;
    }
  } catch (_) {}
  return new Date().getHours();
}

function _isSleepHour(cfg) {
  const start = cfg.sleepHourStart ?? 2;
  const end   = cfg.sleepHourEnd   ?? 7;
  const h     = _hour();
  return start < end ? (h >= start && h < end) : (h >= start || h < end);
}

function _cookieStr(api) {
  try {
    const st = api.getAppState ? api.getAppState() : null;
    if (!st || !st.length) return null;
    return st.map(c => `${c.key}=${c.value}`).join('; ');
  } catch (_) { return null; }
}

// ── User-Agent Pool (Android + iOS, 2023-2024 era) ───────────────────────────

const UA_POOL = [
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 12; M2102J20SG) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; OnePlus 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/459.0.0.29.109;]',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
];

let _uaIdx = _randInt(0, UA_POOL.length - 1);

function _getUA()   { return UA_POOL[_uaIdx]; }

function _rotateUA() {
  _uaIdx = (_uaIdx + _randInt(1, UA_POOL.length - 1)) % UA_POOL.length;
  _log(`UA rotated → ${UA_POOL[_uaIdx].slice(0, 55)}…`);
}

// ── Mobile Facebook Pages ─────────────────────────────────────────────────────

const PAGE_POOL = [
  { url: 'https://m.facebook.com/',                        label: 'Mobile home'         },
  { url: 'https://m.facebook.com/?sk=h_nor',               label: 'News feed'           },
  { url: 'https://m.facebook.com/notifications',           label: 'Notifications'       },
  { url: 'https://m.facebook.com/messages',                label: 'Messages'            },
  { url: 'https://m.facebook.com/profile.php',             label: 'Own profile'         },
  { url: 'https://m.facebook.com/friend_requests',         label: 'Friend requests'     },
  { url: 'https://m.facebook.com/events/upcoming',         label: 'Upcoming events'     },
  { url: 'https://m.facebook.com/groups/feed',             label: 'Groups feed'         },
  { url: 'https://mbasic.facebook.com/',                   label: 'mbasic home'         },
  { url: 'https://mbasic.facebook.com/me',                 label: 'mbasic profile'      },
  { url: 'https://mbasic.facebook.com/notifications',      label: 'mbasic notifications'},
  { url: 'https://mbasic.facebook.com/groups/?seemore=1',  label: 'mbasic groups'       },
];

// ── State ─────────────────────────────────────────────────────────────────────

let _running      = false;
let _api          = null;
let _timers       = [];
let _onBreak      = false;
let _breakCount   = 0;
let _lastBreakDay = -1;

function _addTimer(name, fn, ms) {
  const id = setTimeout(() => {
    _timers = _timers.filter(t => t.id !== id);
    fn();
  }, ms);
  _timers.push({ id, name });
  if (typeof id.unref === 'function') id.unref();
  return id;
}

function _clearAll() {
  for (const { id } of _timers) clearTimeout(id);
  _timers = [];
}

// ── Layer 1 — Presence Cycling ────────────────────────────────────────────────

async function _presenceLoop() {
  if (!_running) return;
  const cfg = _loadCfg();

  try {
    if (_isSleepHour(cfg) || _onBreak) {
      try { _api.setOptions({ online: false }); } catch (_) {}
      _addTimer('presence', _presenceLoop, _randMs(20, 40));
      return;
    }

    const roll = Math.random();
    if (roll < 0.60) {
      // 60% — online (simulates active use)
      try { _api.setOptions({ online: true });  } catch (_) {}
      _addTimer('presence', _presenceLoop, _randMs(8, 22));
    } else if (roll < 0.85) {
      // 25% — idle (phone on table, not looking)
      try { _api.setOptions({ online: false }); } catch (_) {}
      _addTimer('presence', _presenceLoop, _randMs(4, 12));
    } else {
      // 15% — short offline break (screen locked)
      try { _api.setOptions({ online: false }); } catch (_) {}
      _addTimer('presence', _presenceLoop, _randMs(2, 7));
    }
  } catch (_) {
    _addTimer('presence', _presenceLoop, _randMs(10, 20));
  }
}

// ── Layer 2 — Mobile Page Browsing ────────────────────────────────────────────

async function _browseLoop() {
  if (!_running) return;
  const cfg = _loadCfg();

  if (!_isSleepHour(cfg) && !_onBreak) {
    try {
      const cookies = _cookieStr(_api);
      if (cookies) {
        if (Math.random() < 0.12) _rotateUA();
        const ua   = _getUA();
        const page = PAGE_POOL[_randInt(0, PAGE_POOL.length - 1)];

        await axios.head(page.url, {
          headers: {
            cookie:                    cookies,
            'user-agent':              ua,
            accept:                    'text/html,application/xhtml+xml,*/*;q=0.8',
            'accept-language':         'en-US,en;q=0.9,ar;q=0.8',
            referer:                   'https://m.facebook.com/',
            'upgrade-insecure-requests': '1'
          },
          timeout:        8000,
          validateStatus: null,
          maxRedirects:   2
        });
        _log(`Mobile browse: ${page.label}`);

        // 18% chance of a follow-up page visit (simulates natural navigation)
        if (Math.random() < 0.18) {
          await _sleep(_randInt(4000, 16000));
          const page2 = PAGE_POOL[_randInt(0, PAGE_POOL.length - 1)];
          await axios.head(page2.url, {
            headers: { cookie: cookies, 'user-agent': ua, referer: page.url },
            timeout: 6000, validateStatus: null, maxRedirects: 2
          });
          _log(`Mobile browse follow-up: ${page2.label}`);
        }
      }
    } catch (_) {}
  }

  const next = (_isSleepHour(cfg) || _onBreak) ? _randMs(45, 90) : _randMs(14, 32);
  _addTimer('browse', _browseLoop, next);
}

// ── Layer 3 — Mark-as-Read Simulation ─────────────────────────────────────────

async function _readLoop() {
  if (!_running) return;
  const cfg = _loadCfg();

  if (!_isSleepHour(cfg) && !_onBreak) {
    try {
      const td = global.data && global.data.threadInfo;
      if (td && td.size > 0) {
        const ids    = [...td.keys()];
        const count  = Math.min(_randInt(1, 3), ids.length);
        const chosen = ids.sort(() => Math.random() - 0.5).slice(0, count);

        for (const tid of chosen) {
          try {
            await new Promise(r => {
              if (typeof _api.markAsRead === 'function') _api.markAsRead(tid, r);
              else r();
            });
            _log(`Mark-as-read: thread ${tid}`);
            await _sleep(_randInt(800, 3500));
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  const next = (_isSleepHour(cfg) || _onBreak) ? _randMs(40, 80) : _randMs(18, 50);
  _addTimer('read', _readLoop, next);
}

// ── Layer 5 — UA Rotation Timer ───────────────────────────────────────────────

function _uaLoop() {
  if (!_running) return;
  _rotateUA();
  _addTimer('ua', _uaLoop, _randMs(60, 180));
}

// ── Layer 6 — Session Breaks ──────────────────────────────────────────────────
// 1-2 times per day the bot enters a complete idle window (30-120 min).
// This is the behaviour most distinguishable from real bots, which typically
// run non-stop with only minor delays between actions.

function _resetBreakCountIfNewDay() {
  const today = new Date().getDay();
  if (today !== _lastBreakDay) {
    _breakCount   = 0;
    _lastBreakDay = today;
  }
}

async function _sessionBreakLoop() {
  if (!_running) return;
  _resetBreakCountIfNewDay();
  const cfg       = _loadCfg();
  const maxBreaks = cfg.maxDailyBreaks ?? 2;

  if (!_isSleepHour(cfg) && _breakCount < maxBreaks) {
    // 12% chance each check — fires 1-2× per day naturally
    if (Math.random() < 0.12) {
      const breakMin = _randInt(30, 120);
      _onBreak    = true;
      _breakCount++;
      _log(`Session break — ${breakMin} min (${_breakCount}/${maxBreaks} today)`);

      await _sleep(breakMin * 60_000);

      _onBreak = false;
      _log('Session break ended — resuming');
    }
  }

  _addTimer('session-break', _sessionBreakLoop, _randMs(25, 75));
}

// ── Public API ────────────────────────────────────────────────────────────────

module.exports.start = function startHumanStealth(api) {
  if (_running) {
    _log('Already running — skipping.', true);
    return;
  }
  const cfg = _loadCfg();
  if (cfg.enable === false) {
    _log('humanStealth disabled in settings.', true);
    return;
  }

  _running = true;
  _api     = api;
  _uaIdx   = _randInt(0, UA_POOL.length - 1);

  _log(`humanStealth v1.1 — 6 layers active + timezone-aware sleep (sleep ${cfg.sleepHourStart ?? 2}:00–${cfg.sleepHourEnd ?? 7}:00)`);

  // Stagger all loops so they don't all fire at the same moment
  _addTimer('presence',      _presenceLoop,      _randMs(0, 2));
  _addTimer('browse',        _browseLoop,         _randMs(15, 28));
  _addTimer('read',          _readLoop,           _randMs(20, 40));
  _addTimer('ua',            _uaLoop,             _randMs(60, 120));
  _addTimer('session-break', _sessionBreakLoop,   _randMs(35, 90));
};

module.exports.stop = function stopHumanStealth() {
  _running = false;
  _clearAll();
  _log('humanStealth stopped.');
};

module.exports.isRunning   = () => _running;
module.exports.isOnBreak   = () => _onBreak;
module.exports.getCurrentUA = _getUA;

/** Apply ±15% jitter to any interval — import in angel/divel/etc. */
module.exports.jitter = intervalMs =>
  Math.round(intervalMs * (0.85 + Math.random() * 0.30));

module.exports.getStatus = function () {
  const cfg = _loadCfg();
  return {
    running:      _running,
    onBreak:      _onBreak,
    breakCount:   _breakCount,
    currentUA:    _getUA().slice(0, 60) + '…',
    uaPoolSize:   UA_POOL.length,
    pagePoolSize: PAGE_POOL.length,
    isSleepHour:  _isSleepHour(cfg),
    sleepStart:   cfg.sleepHourStart ?? 2,
    sleepEnd:     cfg.sleepHourEnd   ?? 7,
    activeTimers: _timers.length
  };
};
