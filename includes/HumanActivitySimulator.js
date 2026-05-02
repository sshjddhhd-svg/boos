"use strict";

/**
 * HumanActivitySimulator  v2.0
 * ============================================================
 * Comprehensive human-behaviour engine.  During idle periods the
 * bot performs realistic Facebook session activity across 17
 * distinct action types — inbox reading, profile visits, newsfeed
 * browsing, reels/watch pages, marketplace, groups, notifications,
 * story tray, search queries, GraphQL newsfeed scroll, and more.
 *
 * Goal: the FB session looks like a real person who scrolls their
 * feed, checks messages, visits profiles, and searches for things
 * throughout the day — NOT a bot that only wakes up to send.
 *
 * Configuration lives in ZAO-SETTINGS.json under "humanSim".
 * All tunables have safe defaults so the block is optional.
 *
 * Actions are weighted.  Higher weight = chosen more often.
 * A cycle picks 1-MAX_ACTIONS_PER_CYCLE unique actions, runs them
 * sequentially with realistic inter-action pauses, then sleeps
 * CYCLE_MIN – CYCLE_MAX minutes until the next cycle.
 */

const LOG_PREFIX = "[ HUMAN-SIM ]: ";

// ── Arabic + English search terms pool ───────────────────────────────────────
const SEARCH_TERMS = [
  "اخبار اليوم", "رياضة", "كرة القدم", "موسيقى عربية", "طبخ سهل",
  "مضحك", "وصفات", "مسلسلات", "افلام", "ترفيه",
  "news today", "football", "music", "funny videos", "travel",
  "cooking", "technology", "gaming", "art", "photography"
];

// ── Default tunables (overridden by ZAO-SETTINGS.json humanSim block) ─────────
const DEFAULTS = {
  enable:              true,
  firstCycleMinMin:    8,
  firstCycleMaxMin:    15,
  cycleMinMin:         20,
  cycleMaxMin:         38,
  jitterMin:           4,
  maxActionsPerCycle:  3,
  interActionMinSec:   6,
  interActionMaxSec:   28,
  realActivityGapMin:  3,
  browsing:            true,     // enable httpGet page-browse actions
  stories:             true,     // enable story-tray fetch
  search:              true,     // enable search actions
  reels:               true,     // enable reels page visit
  marketplace:         true,     // enable marketplace visit
  graphqlFeed:         true,     // enable GraphQL newsfeed scroll
  nightMode:           true,     // reduce to 1 action between 00:00-06:00
  logVerbose:          false
};

// ── State ─────────────────────────────────────────────────────────────────────
let _cfg            = Object.assign({}, DEFAULTS);
let _timer          = null;
let _started        = false;
let _cycleCount     = 0;
let _actionsTotal   = 0;
let _lastCycleTs    = null;
let _lastRealMsgTs  = 0;
let _lastActionType = null;   // avoid two identical actions back-to-back
let _actionLog      = [];     // last 20 action records for status panel

// ── Helpers ───────────────────────────────────────────────────────────────────

function _log(msg, verbose) {
  if (verbose && !_cfg.logVerbose) return;
  try {
    const logger = global.loggeryuki;
    if (logger) {
      logger.log([
        { message: LOG_PREFIX, color: ["red", "cyan"] },
        { message: msg,        color: "white" }
      ]);
      return;
    }
  } catch (_) {}
  console.log(LOG_PREFIX + msg);
}

function _rnd(min, max)  { return min + Math.floor(Math.random() * (max - min + 1)); }
function _ms(sec)        { return sec * 1000; }
function _min(m)         { return m  * 60 * 1000; }
function _sleep(ms)      { return new Promise(r => setTimeout(r, ms)); }
function _isNight()      { const h = new Date().getHours(); return h >= 0 && h < 6; }

function _sample(arr, n) {
  const copy = arr.slice(), out = [];
  while (out.length < n && copy.length > 0) {
    const i = Math.floor(Math.random() * copy.length);
    out.push(copy.splice(i, 1)[0]);
  }
  return out;
}

function _recordAction(type, detail, ok) {
  _actionLog.unshift({ ts: new Date().toISOString(), type, detail: detail || "", ok: !!ok });
  if (_actionLog.length > 20) _actionLog.pop();
}

function _loadSettings() {
  try {
    const cfg = JSON.parse(require("fs").readFileSync("ZAO-SETTINGS.json", "utf8"));
    if (cfg && cfg.humanSim) {
      _cfg = Object.assign({}, DEFAULTS, cfg.humanSim);
    }
  } catch (_) {}
}

function _api() {
  return global._botApi || (global.client && global.client.api) || null;
}

// ── Weighted action table ─────────────────────────────────────────────────────
// Each entry: { type, weight, guard, fn }
// guard()  → bool: return false to skip this action at runtime (feature flag)
// fn(api) → Promise

const ACTIONS = [

  // ── Inbox / messaging ──────────────────────────────────────────────────────

  {
    type: "markRead", weight: 9,
    guard: () => true,
    fn: async (api) => {
      const td = global.data && global.data.threadInfo;
      if (!td || td.size === 0) return false;
      const tids = [...td.keys()];
      const tid  = tids[Math.floor(Math.random() * tids.length)];
      await new Promise(r => {
        if (typeof api.markAsRead === "function") api.markAsRead(tid, () => r());
        else r();
      });
      _log(`Marked thread ${tid} as read.`, true);
      return `markRead:${tid}`;
    }
  },

  {
    type: "fetchInbox", weight: 8,
    guard: () => true,
    fn: async (api) => {
      const list = await new Promise((res, rej) => {
        if (typeof api.getThreadList === "function")
          api.getThreadList(8, null, ["INBOX"], (e, l) => e ? res([]) : res(l || []));
        else res([]);
      });
      _log(`Browsed inbox — ${list.length} thread(s).`, true);
      return `fetchInbox:${list.length}`;
    }
  },

  {
    type: "markSeen", weight: 6,
    guard: () => true,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.markAsSeen === "function") api.markAsSeen((e) => r());
        else r();
      });
      _log("Marked messages as seen.", true);
      return "markSeen";
    }
  },

  {
    type: "fetchUserInfo", weight: 5,
    guard: () => true,
    fn: async (api) => {
      const all = global.data && global.data.allUserID;
      if (!all || !all.length) return false;
      const uid = all[Math.floor(Math.random() * Math.min(all.length, 100))];
      if (!uid) return false;
      await new Promise(r => {
        if (typeof api.getUserInfo === "function") api.getUserInfo([uid], () => r());
        else r();
      });
      _log(`Fetched user info for ${uid}.`, true);
      return `fetchUserInfo:${uid}`;
    }
  },

  // ── Page browsing (httpGet) ────────────────────────────────────────────────

  {
    type: "browseNewsfeed", weight: 7,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet("https://www.facebook.com/", null, {}, () => r(), true);
        else r();
      });
      _log("Browsed newsfeed (facebook.com).", true);
      return "browseNewsfeed";
    }
  },

  {
    type: "browseMessenger", weight: 6,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet("https://www.facebook.com/messages/", null, {}, () => r(), true);
        else r();
      });
      _log("Browsed messenger page.", true);
      return "browseMessenger";
    }
  },

  {
    type: "browseProfile", weight: 5,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      const all = global.data && global.data.allUserID;
      const uid = (all && all.length)
        ? all[Math.floor(Math.random() * Math.min(all.length, 80))]
        : (() => { try { return api.getCurrentUserID ? api.getCurrentUserID() : null; } catch (_) { return null; } })();
      if (!uid) return false;
      const url = `https://www.facebook.com/profile.php?id=${uid}`;
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet(url, null, {}, () => r(), true);
        else r();
      });
      _log(`Visited profile ${uid}.`, true);
      return `browseProfile:${uid}`;
    }
  },

  {
    type: "browseNotifications", weight: 5,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet("https://www.facebook.com/notifications", null, {}, () => r(), true);
        else r();
      });
      _log("Checked notifications page.", true);
      return "browseNotifications";
    }
  },

  {
    type: "browseWatch", weight: 4,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet("https://www.facebook.com/watch/", null, {}, () => r(), true);
        else r();
      });
      _log("Browsed Watch / video section.", true);
      return "browseWatch";
    }
  },

  // ── Reels ─────────────────────────────────────────────────────────────────

  {
    type: "browseReels", weight: 5,
    guard: () => _cfg.reels,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet("https://www.facebook.com/reels/", null, {}, () => r(), true);
        else r();
      });
      _log("Opened Reels feed.", true);
      return "browseReels";
    }
  },

  {
    type: "reelsCategoryBrowse", weight: 3,
    guard: () => _cfg.reels,
    fn: async (api) => {
      const cats = ["gaming", "music", "humor", "sports", "food", "travel"];
      const cat  = cats[Math.floor(Math.random() * cats.length)];
      const url  = `https://www.facebook.com/reels/explore?category=${cat}`;
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet(url, null, {}, () => r(), true);
        else r();
      });
      _log(`Browsed Reels category: ${cat}.`, true);
      return `reelsCategoryBrowse:${cat}`;
    }
  },

  // ── Stories ────────────────────────────────────────────────────────────────

  {
    type: "browseStories", weight: 4,
    guard: () => _cfg.stories,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet("https://www.facebook.com/stories/", null, {}, () => r(), true);
        else r();
      });
      _log("Opened Stories tray.", true);
      return "browseStories";
    }
  },

  // ── Search ────────────────────────────────────────────────────────────────

  {
    type: "searchFacebook", weight: 5,
    guard: () => _cfg.search,
    fn: async (api) => {
      const customTerms = (_cfg.searchTerms && _cfg.searchTerms.length > 0)
        ? _cfg.searchTerms
        : SEARCH_TERMS;
      const term = customTerms[Math.floor(Math.random() * customTerms.length)];
      const url  = `https://www.facebook.com/search/top?q=${encodeURIComponent(term)}`;
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet(url, null, {}, () => r(), true);
        else r();
      });
      _log(`Searched Facebook for: "${term}".`, true);
      return `searchFacebook:${term}`;
    }
  },

  {
    type: "searchPeople", weight: 3,
    guard: () => _cfg.search,
    fn: async (api) => {
      const names = ["محمد", "احمد", "علي", "سارة", "فاطمة", "Omar", "Ali", "Sarah", "Ahmed"];
      const name  = names[Math.floor(Math.random() * names.length)];
      const url   = `https://www.facebook.com/search/people?q=${encodeURIComponent(name)}`;
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet(url, null, {}, () => r(), true);
        else r();
      });
      _log(`Searched people: "${name}".`, true);
      return `searchPeople:${name}`;
    }
  },

  // ── Groups ────────────────────────────────────────────────────────────────

  {
    type: "browseGroupFeed", weight: 4,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      const td = global.data && global.data.threadInfo;
      let gid  = null;
      if (td && td.size > 0) {
        const groups = [...td.keys()].filter(k => String(k).length < 20);
        if (groups.length) gid = groups[Math.floor(Math.random() * groups.length)];
      }
      const url = gid
        ? `https://www.facebook.com/groups/${gid}`
        : "https://www.facebook.com/groups/";
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet(url, null, {}, () => r(), true);
        else r();
      });
      _log(`Browsed group page${gid ? ` (${gid})` : ""}.`, true);
      return `browseGroupFeed:${gid || "hub"}`;
    }
  },

  // ── Marketplace ───────────────────────────────────────────────────────────

  {
    type: "browseMarketplace", weight: 2,
    guard: () => _cfg.marketplace,
    fn: async (api) => {
      const cats = ["vehicles", "electronics", "clothing", "furniture", "garden"];
      const cat  = cats[Math.floor(Math.random() * cats.length)];
      await new Promise(r => {
        if (typeof api.httpGet === "function")
          api.httpGet(`https://www.facebook.com/marketplace/category/${cat}/`, null, {}, () => r(), true);
        else r();
      });
      _log(`Browsed Marketplace (${cat}).`, true);
      return `browseMarketplace:${cat}`;
    }
  },

  // ── GraphQL newsfeed scroll ───────────────────────────────────────────────

  {
    type: "graphqlFeedScroll", weight: 4,
    guard: () => _cfg.graphqlFeed,
    fn: async (api) => {
      const variables = JSON.stringify({
        count: 3,
        feedLocation: "COMET_HOME_SCREEN",
        feedType: "CHRONOLOGICAL",
        privacySelectorRenderLocation: "COMET_STREAM",
        renderLocation: "stream",
        scale: 1
      });
      const _botUID = (() => { try { return api.getCurrentUserID ? api.getCurrentUserID() : ""; } catch (_) { return ""; } })();
      const form = {
        av:                       _botUID,
        __user:                   _botUID,
        __a:                      "1",
        fb_api_caller_class:      "RelayModern",
        fb_api_req_friendly_name: "CometHomeNewsFeedQuery",
        variables,
        doc_id:                   "7235796219872702"
      };
      await new Promise(r => {
        if (typeof api.httpPost === "function")
          api.httpPost("https://www.facebook.com/api/graphql/", form, {}, () => r());
        else r();
      });
      _log("GraphQL newsfeed scroll simulated.", true);
      return "graphqlFeedScroll";
    }
  },

  // ── Rare deep actions ─────────────────────────────────────────────────────

  {
    type: "getFriends", weight: 1,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.getFriendsList === "function")
          api.getFriendsList(() => r());
        else r();
      });
      _log("Fetched friends list.", true);
      return "getFriends";
    }
  },

  {
    type: "markAllRead", weight: 1,
    guard: () => true,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.markAsReadAll === "function")
          api.markAsReadAll(() => r());
        else r();
      });
      _log("Marked all messages as read.", true);
      return "markAllRead";
    }
  }

];

// ── Weighted random selection ─────────────────────────────────────────────────

function _pickActions(n) {
  const eligible = ACTIONS.filter(a => {
    try { return a.guard(); } catch (_) { return false; }
  });
  if (!eligible.length) return [];

  // Build cumulative weight table
  const totalWeight = eligible.reduce((s, a) => s + a.weight, 0);
  const picked      = [];
  const usedTypes   = new Set();
  if (_lastActionType) usedTypes.add(_lastActionType);  // avoid repeat of last

  for (let attempt = 0; attempt < n * 10 && picked.length < n; attempt++) {
    let r = Math.random() * totalWeight;
    for (const a of eligible) {
      r -= a.weight;
      if (r <= 0) {
        if (!usedTypes.has(a.type)) {
          picked.push(a);
          usedTypes.add(a.type);
        }
        break;
      }
    }
  }
  return picked;
}

// ── Cycle logic ───────────────────────────────────────────────────────────────

async function _runCycle() {
  _loadSettings();

  if (!_cfg.enable) {
    _log("Simulator disabled via config.", true);
    return;
  }

  if (global.isRelogining) {
    _log("Skipping cycle — relogin in progress.");
    return;
  }

  const gap = Date.now() - _lastRealMsgTs;
  if (_lastRealMsgTs > 0 && gap < _min(_cfg.realActivityGapMin)) {
    _log(`Skipping cycle — real activity ${Math.round(gap / 1000)}s ago.`);
    return;
  }

  const api = _api();
  if (!api) {
    _log("Skipping cycle — no active API.");
    return;
  }

  _cycleCount++;
  _lastCycleTs = new Date().toISOString();

  let maxAct = _cfg.maxActionsPerCycle;
  if (_cfg.nightMode && _isNight()) maxAct = 1;
  maxAct = Math.max(1, maxAct);

  const n        = _rnd(1, maxAct);
  const selected = _pickActions(n);

  _log(`Cycle ${_cycleCount} — ${selected.length} action(s): [${selected.map(a => a.type).join(", ")}]`);

  for (let i = 0; i < selected.length; i++) {
    const action = selected[i];
    try {
      const result = await action.fn(api);
      if (result !== false) {
        _actionsTotal++;
        _lastActionType = action.type;
        _recordAction(action.type, typeof result === "string" ? result : "", true);
      }
    } catch (err) {
      _recordAction(action.type, String(err.message || err), false);
      _log(`Action ${action.type} errored: ${err.message || err}`, true);
    }

    if (i < selected.length - 1) {
      const pause = _ms(_rnd(_cfg.interActionMinSec, _cfg.interActionMaxSec));
      await _sleep(pause);
    }
  }
}

function _jitteredCycle() {
  const base   = _min(_rnd(_cfg.cycleMinMin, _cfg.cycleMaxMin));
  const jitter = _min(_cfg.jitterMin) * (Math.random() - 0.5) * 2;
  return Math.max(_min(_cfg.cycleMinMin), Math.round(base + jitter));
}

function _scheduleNext(delayMs) {
  _timer = setTimeout(async () => {
    try { await _runCycle(); } catch (_) {}
    _scheduleNext(_jitteredCycle());
  }, delayMs);
  if (typeof _timer.unref === "function") _timer.unref();
}

// ── Public API ────────────────────────────────────────────────────────────────

function start() {
  if (_started) return;
  _started = true;
  _loadSettings();

  if (!_cfg.enable) {
    _log("Human Activity Simulator disabled in settings.");
    return;
  }

  const first = _min(_rnd(_cfg.firstCycleMinMin, _cfg.firstCycleMaxMin));
  _log(`Human Activity Simulator v2.0 started. First cycle in ${Math.round(first / 60000)} min.`);
  _log(`  Cycle: ${_cfg.cycleMinMin}-${_cfg.cycleMaxMin} min | Actions: 1-${_cfg.maxActionsPerCycle}/cycle | Night-mode: ${_cfg.nightMode}`);
  _log(`  Browsing: ${_cfg.browsing} | Reels: ${_cfg.reels} | Stories: ${_cfg.stories} | Search: ${_cfg.search} | Marketplace: ${_cfg.marketplace} | GraphQL feed: ${_cfg.graphqlFeed}`);

  _scheduleNext(first);
}

function recordRealActivity() {
  _lastRealMsgTs = Date.now();
}

function getStatus() {
  return {
    active:         _started && _cfg.enable,
    cycleCount:     _cycleCount,
    actionsTotal:   _actionsTotal,
    lastCycleTs:    _lastCycleTs,
    lastRealMsgTs:  _lastRealMsgTs ? new Date(_lastRealMsgTs).toISOString() : null,
    config: {
      cycleInterval: `${_cfg.cycleMinMin}-${_cfg.cycleMaxMin} min`,
      maxPerCycle:   _cfg.maxActionsPerCycle,
      nightMode:     _cfg.nightMode
    },
    recentActions: _actionLog.slice(0, 10)
  };
}

module.exports = { start, recordRealActivity, getStatus };
