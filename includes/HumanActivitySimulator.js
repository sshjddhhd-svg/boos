"use strict";

/**
 * HumanActivitySimulator  v4.0
 * ============================================================
 * Comprehensive human-behaviour engine.
 *
 * v4.0 upgrades over v3.0:
 *  • 6 new action types (37 total):
 *      browseGroupsHub        — visit facebook.com/groups/
 *      browseFriendsList      — visit facebook.com/friends/ feed
 *      browseShorts           — visit facebook.com/shorts/
 *      browsePagesHub         — visit facebook.com/pages/
 *      browseMessengerDotCom  — visit messenger.com (simulates switching app)
 *      browseNewsfeedScroll   — multi-fetch newsfeed (2-3 pages) with micro-pauses
 *
 *  • Consecutive-variety tracking bumped from last-3 to last-5 types.
 *    This prevents the simulator from cycling the same handful of actions.
 *
 *  • Weekend / weekday awareness in scheduling:
 *      - Weekends: cycle interval shortened 10 % (more active)
 *      - Weekends: max actions per cycle +1
 *      - TOD_WEIGHTS gets a weekend overlay for evening/night
 *
 *  • Micro-scroll pauses inside multi-request actions (browseNewsfeedScroll,
 *    fetchInbox, graphqlFeedScroll) — simulate the user reading between pages.
 *
 * Configuration: ZAO-SETTINGS.json › "humanSim"
 */

const LOG_PREFIX = "[ HUMAN-SIM ]: ";

// ── Search / content pools ─────────────────────────────────────────────────────
const SEARCH_TERMS = [
  "اخبار اليوم", "رياضة", "كرة القدم", "موسيقى عربية", "طبخ سهل",
  "مضحك", "وصفات", "مسلسلات", "افلام", "ترفيه", "تقنية", "سفر",
  "news today", "football", "music", "funny videos", "travel",
  "cooking", "technology", "gaming", "art", "photography", "anime",
  "cars", "science", "movies"
];

const PEOPLE_NAMES = [
  "محمد", "احمد", "علي", "سارة", "فاطمة", "عمر", "يوسف", "مريم",
  "Omar", "Ali", "Sarah", "Ahmed", "Mohamed", "Fatima", "Yusuf"
];

const MARKETPLACE_CATS = [
  "vehicles", "electronics", "clothing", "furniture", "garden",
  "toys", "sports", "tools", "music", "books"
];

const REELS_CATS = [
  "gaming", "music", "humor", "sports", "food", "travel",
  "fashion", "beauty", "tech", "nature"
];

const MARKETPLACE_SEARCH_TERMS = [
  "iphone", "laptop", "car", "sofa", "bicycle", "guitar",
  "camera", "watch", "shoes", "headphones"
];

// ── Topic rotation pools ───────────────────────────────────────────────────────
// Each topic drives what the bot searches, browses reels for, and shops on
// Marketplace. Topics rotate every ~8 hours (keyed by day + 8h-block).
const TOPICS = {
  sports: {
    search:      ["كرة القدم", "رياضة", "basketball", "football highlights", "مباريات اليوم", "formula 1", "boxing", "fitness workout"],
    reels:       ["sports", "gaming", "humor"],
    marketplace: ["bicycle", "sports equipment", "football", "gym", "running shoes"]
  },
  tech: {
    search:      ["تقنية", "technology", "artificial intelligence", "gaming setup", "الذكاء الاصطناعي", "phone review", "laptop 2025", "coding tips"],
    reels:       ["tech", "gaming", "nature"],
    marketplace: ["iphone", "laptop", "headphones", "camera", "tablet"]
  },
  entertainment: {
    search:      ["موسيقى عربية", "مسلسلات", "music", "anime", "افلام", "فيديو مضحك", "movies 2025", "funny videos"],
    reels:       ["music", "humor", "fashion", "beauty"],
    marketplace: ["guitar", "books", "music", "headphones", "watch"]
  },
  lifestyle: {
    search:      ["سفر", "travel", "طبخ سهل", "cooking", "وصفات", "home decor", "photography", "fashion tips"],
    reels:       ["food", "travel", "fashion", "beauty", "nature"],
    marketplace: ["sofa", "furniture", "clothing", "shoes", "camera"]
  },
  arabic: {
    search:      ["اخبار اليوم", "ترفيه", "مضحك", "نصائح", "صحة", "دين", "اسلام", "مطبخ عربي", "ديكور"],
    reels:       ["humor", "food", "music", "sports"],
    marketplace: ["car", "sofa", "watch", "shoes", "iphone"]
  }
};

const TOPIC_KEYS = Object.keys(TOPICS);

/** Returns the active topic name — rotates every 8 hours so days feel different */
function _getActiveTopic() {
  const d = new Date();
  const slot = Math.floor(d.getHours() / 8);               // 0, 1, or 2
  const seed  = d.getDay() * 3 + slot;                     // 0-20 → stable per 8h block
  return TOPIC_KEYS[seed % TOPIC_KEYS.length];
}

/** Merge topic pool with the base pool, giving topic items 2× weight by repeating */
function _topicSearchPool() {
  const base  = SEARCH_TERMS;
  const topic = TOPICS[_getActiveTopic()].search;
  const cfg   = (_cfg.searchTerms && _cfg.searchTerms.length > 0) ? _cfg.searchTerms : [];
  return cfg.length ? cfg : [...base, ...topic, ...topic]; // topic items appear 3× vs base 1×
}

function _topicReelsCat() {
  const cats = TOPICS[_getActiveTopic()].reels;
  return cats[Math.floor(Math.random() * cats.length)];
}

function _topicMarketplaceTerm() {
  const pool = TOPICS[_getActiveTopic()].marketplace;
  return pool[Math.floor(Math.random() * pool.length)];
}

// Action cooldown (minutes) — don't repeat same action within this window
const ACTION_COOLDOWN_MINUTES = 30;

// ── Defaults ───────────────────────────────────────────────────────────────────
const DEFAULTS = {
  enable:              true,
  firstCycleMinMin:    8,
  firstCycleMaxMin:    15,
  cycleMinMin:         20,
  cycleMaxMin:         38,
  jitterMin:           4,
  maxActionsPerCycle:  3,
  burstActionsMin:     4,
  burstActionsMax:     8,
  offlineCycleMin:     45,
  offlineCycleMax:     90,
  interActionMinSec:   6,
  interActionMaxSec:   28,
  burstInterActionMin: 2,
  burstInterActionMax: 8,
  realActivityGapMin:  3,
  browsing:            true,
  stories:             true,
  search:              true,
  reels:               true,
  marketplace:         true,
  graphqlFeed:         true,
  idleTyping:          true,
  nightMode:           true,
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
let _actionCooldowns = new Map(); // action type -> timestamp
let _burstPending   = false;
let _offlineSince   = 0;
let _timer               = null;   // handle for _scheduleNext / triggerBurst timeout
let _actionLog           = [];     // ring buffer of recent action records (max 30)
let _lastRealMsgTs       = 0;      // timestamp of last real incoming message
let _cycleCount          = 0;      // total cycles run since start
let _actionsTotal        = 0;      // total individual actions executed
let _lastCycleTs         = null;   // ISO timestamp of last cycle
let _lastActionTypes     = new Set(); // last ≤5 action types for variety enforcement
let _consecutiveErrors   = 0;      // consecutive action errors (any type)
let _errorBackoffUntil   = 0;      // timestamp — skip cycles until this passes
let _lastBurstTs         = 0;      // timestamp of most recent burst trigger
let _lastDayPatternKey   = "";
let _sessionPatternLog   = [];
let _activityPressure    = 0;
let _lastRealThreadHint  = "";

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
function _ms(sec)        { return sec * 1000; }
function _min(m)         { return m * 60 * 1000; }
function _sleep(ms)      { return new Promise(r => setTimeout(r, ms)); }
function _isNight()      { const h = new Date().getHours(); return h >= 0 && h < 6; }

/** Returns true on Friday (5), Saturday (6), Sunday (0) */
function _isWeekend() {
  const day = new Date().getDay();
  return day === 0 || day === 5 || day === 6;
}

function _timeOfDay() {
  const h = new Date().getHours();
  if (h >= 6  && h < 9)  return "morning";
  if (h >= 9  && h < 17) return "day";
  if (h >= 17 && h < 22) return "evening";
  if (h >= 22)            return "night";
  return "late";  // 00-06
}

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
  if (_actionLog.length > 30) _actionLog.pop();
}

function _getThreadStats() {
  const td = global.data && global.data.threadInfo;
  const count = td && typeof td.size === "number" ? td.size : 0;
  const recent = count > 0 ? [...td.keys()].slice(0, 10).map(String) : [];
  return { count, recent };
}

function _todayPatternKey() {
  const d = new Date();
  const hour = d.getHours();
  const kind = hour < 6 ? "late" : hour < 10 ? "morning" : hour < 17 ? "day" : hour < 22 ? "evening" : "night";
  return `${d.getDay()}:${kind}:${_isWeekend() ? "w" : "d"}`;
}

function _deriveBurstWindow() {
  const threadStats = _getThreadStats();
  const base = threadStats.count > 25 ? 0.45 : threadStats.count > 10 ? 0.65 : 0.85;
  const pressure = Math.max(0, Math.min(1, _activityPressure));
  const gap = Math.max(8, Math.round(18 + (base * 10) - (pressure * 6)));
  return { gap, threadStats };
}

function _getRelationshipWeight(threadID) {
  const id = String(threadID || "");
  if (!id) return 1;
  const recent = _sessionPatternLog.slice(0, 12).filter(x => x && String(x.threadID || x.thread || "") === id).length;
  const hintMatch = _lastRealThreadHint && _lastRealThreadHint === id ? 2 : 0;
  return 1 + Math.min(3, recent + hintMatch) * 0.25;
}

function _applyMoodDrift(action) {
  const tod = _timeOfDay();
  if (tod === "late" || tod === "night") {
    action.baseWeight *= 0.85;
  } else if (tod === "morning") {
    action.baseWeight *= 1.08;
  } else if (tod === "evening") {
    action.baseWeight *= 1.12;
  }
  if (_activityPressure > 0.7) action.baseWeight *= 0.88;
  return action;
}

function _shouldSlowForPressure(actionType) {
  const exempt = new Set(["motor", "motor2", "nicknames", "nm"]);
  if (exempt.has(actionType)) return false;
  return _activityPressure >= 0.6 || _consecutiveErrors >= 2;
}

function _loadSettings() {
  try {
    const cfg = JSON.parse(require("fs").readFileSync("ZAO-SETTINGS.json", "utf8"));
    if (cfg && cfg.humanSim) _cfg = Object.assign({}, DEFAULTS, cfg.humanSim);
  } catch (_) {}
}

function _api() {
  return global._botApi || (global.client && global.client.api) || null;
}

function _isOnline() {
  if (typeof global._botOnline === "undefined") return true;
  return !!global._botOnline;
}

function _httpGet(api, url) {
  return new Promise(r => {
    if (typeof api.httpGet === "function")
      api.httpGet(url, null, {}, () => r(), true);
    else r();
  });
}

function _httpPost(api, url, form) {
  return new Promise(r => {
    if (typeof api.httpPost === "function")
      api.httpPost(url, form, {}, () => r());
    else r();
  });
}

// ── Time-of-day weight multipliers ────────────────────────────────────────────
const TOD_WEIGHTS = {
  morning: {
    browseNotifications: 2.5, fetchInbox: 2.0, markSeen: 2.0,
    browseNewsfeed: 1.5, browseBirthdays: 2.0, browseMemories: 1.5,
    searchFacebook: 1.2, browseReels: 0.5, browseMarketplace: 0.4,
    browseFriendsList: 1.8
  },
  day: {
    searchFacebook: 1.5, browseGroupFeed: 1.5, browseFriendRequests: 1.5,
    fetchUserInfo: 1.3, browseProfile: 1.3, checkMessageRequests: 1.3,
    browseEvents: 1.5, graphqlFeedScroll: 1.2, browseGroupsHub: 1.4,
    browsePagesHub: 1.3
  },
  evening: {
    browseReels: 2.0, reelsCategoryBrowse: 2.0, browseWatch: 1.8,
    browseVideoHome: 2.0, browseStories: 1.5, reactToStory: 1.5,
    browseMarketplace: 1.5, browseMarketplaceSearch: 1.3,
    browseGaming: 1.5, graphqlFeedScroll: 1.3, browseShorts: 2.0,
    browseMessengerDotCom: 1.4, browseNewsfeedScroll: 1.5
  },
  night: {
    fetchInbox: 1.5, markSeen: 1.5, browseNotifications: 1.2,
    browseReels: 1.2, browseSavedPosts: 1.5, browseShorts: 1.3,
    browseMessengerDotCom: 1.2
  },
  late: {
    markRead: 0.5, fetchInbox: 0.5, browseNewsfeed: 0.3
  }
};

// Weekend overlay — applied on top of TOD_WEIGHTS when _isWeekend() is true
const WEEKEND_TOD_OVERLAY = {
  evening: {
    browseShorts: 2.5, browseReels: 2.5, browseGaming: 2.0,
    browseNewsfeedScroll: 2.0, browseVideoHome: 2.2
  },
  night: {
    browseShorts: 1.8, browseReels: 1.6, browseGaming: 1.5,
    browseSavedPosts: 2.0, fetchInbox: 2.0
  }
};

function _todWeight(type, baseWeight) {
  const tod     = _timeOfDay();
  const map     = TOD_WEIGHTS[tod] || {};
  const overlay = (_isWeekend() && WEEKEND_TOD_OVERLAY[tod]) ? WEEKEND_TOD_OVERLAY[tod] : {};
  const merged  = Object.assign({}, map, overlay);
  return baseWeight * (merged[type] || 1);
}

// ── Action table ───────────────────────────────────────────────────────────────

const ACTIONS = [

  // ── Inbox / messaging ──────────────────────────────────────────────────────

  {
    type: "markRead", baseWeight: 9, onlineOnly: false,
    guard: () => true,
    fn: async (api) => {
      const td  = global.data && global.data.threadInfo;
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
    type: "fetchInbox", baseWeight: 8, onlineOnly: false,
    guard: () => true,
    fn: async (api) => {
      const list = await new Promise((res) => {
        if (typeof api.getThreadList === "function")
          api.getThreadList(8, null, ["INBOX"], (e, l) => res(e ? [] : (l || [])));
        else res([]);
      });
      // Micro-scroll: simulate reading a couple of threads before moving on
      if (list.length > 0) {
        await _sleep(_rndF(800, 2200));
        const preview = await new Promise((res) => {
          if (typeof api.getThreadList === "function")
            api.getThreadList(8, null, ["INBOX"], (e, l) => res(e ? [] : (l || [])));
          else res([]);
        });
        _log(`Browsed inbox — page 1: ${list.length} thread(s), page 2: ${preview.length} thread(s).`, true);
      } else {
        _log(`Browsed inbox — ${list.length} thread(s).`, true);
      }
      return `fetchInbox:${list.length}`;
    }
  },

  {
    type: "markSeen", baseWeight: 6, onlineOnly: true,
    guard: () => true,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.markAsSeen === "function") api.markAsSeen(() => r());
        else r();
      });
      _log("Marked messages as seen.", true);
      return "markSeen";
    }
  },

  {
    type: "fetchUserInfo", baseWeight: 5, onlineOnly: false,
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

  {
    type: "checkMessageRequests", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      const list = await new Promise(r => {
        if (typeof api.getThreadList === "function")
          api.getThreadList(5, null, ["OTHER"], (e, l) => r(e ? [] : (l || [])));
        else r([]);
      });
      _log(`Checked message requests — ${list.length} item(s).`, true);
      return `checkMessageRequests:${list.length}`;
    }
  },

  // ── Page browsing ──────────────────────────────────────────────────────────

  {
    type: "browseNewsfeed", baseWeight: 4, onlineOnly: false, riskyWhenSuspension: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/home.php");
      _log("Browsed newsfeed.", true);
      return "browseNewsfeed";
    }
  },

  {
    // Multi-page newsfeed: fetches the homepage twice with a reading pause
    // between, simulating a user scrolling down the feed.
    type: "browseNewsfeedScroll", baseWeight: 5, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/");
      await _sleep(_rndF(1500, 3500));  // reading pause
      await _httpGet(api, "https://www.facebook.com/?sk=h_chr");  // chronological tab
      await _sleep(_rndF(900, 2200));
      await _httpGet(api, "https://www.facebook.com/?sk=h_nor");  // "for you" tab
      _log("Multi-scroll newsfeed browse (3 pages).", true);
      return "browseNewsfeedScroll";
    }
  },

  {
    type: "browseMessenger", baseWeight: 6, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/messages/");
      _log("Browsed messenger page.", true);
      return "browseMessenger";
    }
  },

  {
    // Simulate switching to the standalone Messenger app (messenger.com)
    type: "browseMessengerDotCom", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.messenger.com/");
      await _sleep(_rndF(1200, 3000));
      await _httpGet(api, "https://www.messenger.com/t/");  // thread list
      _log("Visited messenger.com (2 requests).", true);
      return "browseMessengerDotCom";
    }
  },

  {
    type: "browseProfile", baseWeight: 5, onlineOnly: false,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      const all = global.data && global.data.allUserID;
      const uid = (all && all.length)
        ? all[Math.floor(Math.random() * Math.min(all.length, 80))]
        : (() => { try { return api.getCurrentUserID ? api.getCurrentUserID() : null; } catch (_) { return null; } })();
      if (!uid) return false;
      await _httpGet(api, `https://www.facebook.com/profile.php?id=${uid}`);
      _log(`Visited profile ${uid}.`, true);
      return `browseProfile:${uid}`;
    }
  },

  {
    type: "browseNotifications", baseWeight: 5, onlineOnly: false,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/notifications");
      _log("Checked notifications page.", true);
      return "browseNotifications";
    }
  },

  {
    type: "browseWatch", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/watch/");
      _log("Browsed Watch / video section.", true);
      return "browseWatch";
    }
  },

  {
    type: "browseVideoHome", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/video/");
      _log("Visited Video home page.", true);
      return "browseVideoHome";
    }
  },

  {
    type: "browseFriendRequests", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/friends/requests/");
      _log("Checked friend requests.", true);
      return "browseFriendRequests";
    }
  },

  {
    // Browse the main friends feed / discovery tab
    type: "browseFriendsList", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/friends/");
      await _sleep(_rndF(600, 1800));
      await _httpGet(api, "https://www.facebook.com/friends/suggestions/");
      _log("Browsed friends list + suggestions.", true);
      return "browseFriendsList";
    }
  },

  {
    type: "browseEvents", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      const sections = ["", "upcoming", "birthdays", "discover"];
      const sec = sections[Math.floor(Math.random() * sections.length)];
      await _httpGet(api, `https://www.facebook.com/events/${sec}`);
      _log(`Browsed Events (${sec || "home"}).`, true);
      return `browseEvents:${sec || "home"}`;
    }
  },

  {
    type: "browseMemories", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/memories/");
      _log("Checked Memories / On This Day.", true);
      return "browseMemories";
    }
  },

  {
    type: "browseBirthdays", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/friends/birthdays");
      _log("Checked friends' birthdays.", true);
      return "browseBirthdays";
    }
  },

  {
    type: "browseSavedPosts", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/saved/");
      _log("Browsed saved posts.", true);
      return "browseSavedPosts";
    }
  },

  {
    type: "browseGaming", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/gaming/");
      _log("Visited Gaming hub.", true);
      return "browseGaming";
    }
  },

  {
    // Browse the Groups discovery hub
    type: "browseGroupsHub", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/groups/");
      await _sleep(_rndF(700, 1800));
      await _httpGet(api, "https://www.facebook.com/groups/discover/");
      _log("Browsed Groups hub + discover.", true);
      return "browseGroupsHub";
    }
  },

  {
    // Browse the Pages discovery hub
    type: "browsePagesHub", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/pages/");
      _log("Visited Pages hub.", true);
      return "browsePagesHub";
    }
  },

  // ── Reels ──────────────────────────────────────────────────────────────────

  {
    type: "browseReels", baseWeight: 5, onlineOnly: true, riskyWhenSuspension: true,
    guard: () => _cfg.reels,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/reel");
      _log("Browsed Reels.", true);
      return "browseReels";
    }
  },

  {
    type: "reelsCategoryBrowse", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.reels,
    fn: async (api) => {
      const cat = _topicReelsCat();
      await _httpGet(api, `https://www.facebook.com/reel/explore?category=${cat}`);
      _log(`Browsed Reels category: ${cat} [topic: ${_getActiveTopic()}].`, true);
      return `reelsCategoryBrowse:${cat}`;
    }
  },

  {
    // Facebook Shorts — similar to Reels but its own surface
    type: "browseShorts", baseWeight: 4, onlineOnly: true, riskyWhenSuspension: true,
    guard: () => _cfg.reels,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/shorts/");
      await _sleep(_rndF(1000, 2500));
      await _httpGet(api, "https://www.facebook.com/shorts/?surface=explore");
      _log("Browsed Shorts (2 requests).", true);
      return "browseShorts";
    }
  },

  // ── Stories ────────────────────────────────────────────────────────────────

  {
    type: "browseStories", baseWeight: 4, onlineOnly: true, riskyWhenSuspension: true,
    guard: () => _cfg.stories,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/stories");
      _log("Browsed Stories.", true);
      return "browseStories";
    }
  },

  {
    type: "reactToStory", baseWeight: 2, onlineOnly: true,
    guard: () => _cfg.stories,
    fn: async (api) => {
      const uid = (() => {
        try { return api.getCurrentUserID ? api.getCurrentUserID() : null; } catch (_) { return null; }
      })();
      if (!uid) return false;
      await _httpGet(api, `https://www.facebook.com/stories/${uid}/`);
      _log("Viewed story page (react simulation).", true);
      return `reactToStory:${uid}`;
    }
  },

  // ── Search ────────────────────────────────────────────────────────────────

  {
    type: "searchFacebook", baseWeight: 5, onlineOnly: false, riskyWhenSuspension: true,
    guard: () => _cfg.search,
    fn: async (api) => {
      const pool = _topicSearchPool();
      const term = pool[Math.floor(Math.random() * pool.length)];
      await _httpGet(api, `https://www.facebook.com/search/top?q=${encodeURIComponent(term)}`);
      _log(`Searched Facebook for: "${term}" [topic: ${_getActiveTopic()}].`, true);
      return `searchFacebook:${term}`;
    }
  },

  {
    type: "searchPeople", baseWeight: 3, onlineOnly: false,
    guard: () => _cfg.search,
    fn: async (api) => {
      const name = PEOPLE_NAMES[Math.floor(Math.random() * PEOPLE_NAMES.length)];
      await _httpGet(api, `https://www.facebook.com/search/people?q=${encodeURIComponent(name)}`);
      _log(`Searched people: "${name}".`, true);
      return `searchPeople:${name}`;
    }
  },

  // ── Groups ────────────────────────────────────────────────────────────────

  {
    type: "browseGroupFeed", baseWeight: 4, onlineOnly: false,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      const td  = global.data && global.data.threadInfo;
      let gid   = null;
      if (td && td.size > 0) {
        const groups = [...td.keys()].filter(k => String(k).length < 20);
        if (groups.length) gid = groups[Math.floor(Math.random() * groups.length)];
      }
      const url = gid
        ? `https://www.facebook.com/groups/${gid}`
        : "https://www.facebook.com/groups/";
      await _httpGet(api, url);
      _log(`Browsed group page${gid ? ` (${gid})` : ""}.`, true);
      return `browseGroupFeed:${gid || "hub"}`;
    }
  },

  // ── Marketplace ───────────────────────────────────────────────────────────

  {
    type: "browseMarketplace", baseWeight: 2, onlineOnly: true, riskyWhenSuspension: true,
    guard: () => _cfg.marketplace,
    fn: async (api) => {
      const cat = MARKETPLACE_CATS[Math.floor(Math.random() * MARKETPLACE_CATS.length)];
      await _httpGet(api, `https://www.facebook.com/marketplace/${cat}`);
      _log(`Browsed Marketplace category: ${cat}.`, true);
      return `browseMarketplace:${cat}`;
    }
  },

  {
    type: "browseMarketplaceSearch", baseWeight: 2, onlineOnly: true,
    guard: () => _cfg.marketplace,
    fn: async (api) => {
      const term = _topicMarketplaceTerm();
      await _httpGet(api, `https://www.facebook.com/marketplace/search?query=${encodeURIComponent(term)}`);
      _log(`Searched Marketplace for: "${term}" [topic: ${_getActiveTopic()}].`, true);
      return `browseMarketplaceSearch:${term}`;
    }
  },

  // ── GraphQL newsfeed ──────────────────────────────────────────────────────

  {
    type: "graphqlFeedScroll", baseWeight: 4, onlineOnly: false,
    guard: () => _cfg.graphqlFeed,
    fn: async (api) => {
      const uid = (() => { try { return api.getCurrentUserID ? api.getCurrentUserID() : ""; } catch (_) { return ""; } })();
      const form = {
        av: uid, __user: uid, __a: "1",
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: "CometHomeNewsFeedQuery",
        variables: JSON.stringify({
          count: 3, feedLocation: "COMET_HOME_SCREEN",
          feedType: "CHRONOLOGICAL",
          privacySelectorRenderLocation: "COMET_STREAM",
          renderLocation: "stream", scale: 1
        }),
        doc_id: "7235796219872702"
      };
      await _httpPost(api, "https://www.facebook.com/api/graphql/", form);
      // Micro-scroll: simulate user reading then scrolling for more
      await _sleep(_rndF(1200, 3000));
      const form2 = Object.assign({}, form, {
        variables: JSON.stringify({ count: 3, feedLocation: "COMET_HOME_SCREEN", feedType: "RANKING_BASED", renderLocation: "stream", scale: 1 })
      });
      await _httpPost(api, "https://www.facebook.com/api/graphql/", form2);
      _log("GraphQL newsfeed scroll simulated (2 pages).", true);
      return "graphqlFeedScroll";
    }
  },

  // ── Idle typing indicator ─────────────────────────────────────────────────

  {
    type: "simulateIdleTyping", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.idleTyping,
    fn: async (api) => {
      if (typeof api.sendTypingIndicator !== "function") return false;
      const td = global.data && global.data.threadInfo;
      if (!td || td.size === 0) return false;
      const tids = [...td.keys()];
      const tid  = tids[Math.floor(Math.random() * tids.length)];
      const dur  = _rndF(3000, 12000);
      try {
        const stopFn = api.sendTypingIndicator(tid, () => {});
        await _sleep(dur);
        if (typeof stopFn === "function") stopFn();
      } catch (_) {}
      _log(`Idle typing indicator on thread ${tid} for ${Math.round(dur / 1000)}s then stopped.`, true);
      return `simulateIdleTyping:${tid}`;
    }
  },

  // ── Rare deep actions ─────────────────────────────────────────────────────

  {
    type: "getFriends", baseWeight: 1, onlineOnly: false,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.getFriendsList === "function") api.getFriendsList(() => r());
        else r();
      });
      _log("Fetched friends list.", true);
      return "getFriends";
    }
  },

  {
    type: "markAllRead", baseWeight: 1, onlineOnly: true,
    guard: () => true,
    fn: async (api) => {
      await new Promise(r => {
        if (typeof api.markAsReadAll === "function") api.markAsReadAll(() => r());
        else r();
      });
      _log("Marked all messages as read.", true);
      return "markAllRead";
    }
  }

];

// ── Weighted selection with time-of-day, weekend, and online/offline awareness ─

function _isActionOnCooldown(actionType) {
  const ts = _actionCooldowns.get(actionType);
  if (!ts) return false;
  const elapsed = Date.now() - ts;
  const cooldownMs = (_cfg.actionCooldownMinutes || 30) * 60 * 1000;
  return elapsed < cooldownMs;
}

function _recordActionCooldown(actionType) {
  _actionCooldowns.set(actionType, Date.now());
}

function _isAntiSuspensionTripped() {
  try {
    const anti = global._antiSuspension;
    if (!anti || typeof anti.isCircuitBreakerTripped !== 'function') return false;
    return anti.isCircuitBreakerTripped();
  } catch (_) { return false; }
}

function _pickActions(n, isBurst, onlineNow) {
  const circuitTripped = _isAntiSuspensionTripped();
  const eligible = ACTIONS.filter(a => {
    try {
      if (!a.guard()) return false;
      if (a.onlineOnly && !onlineNow) return false;
      // Respect per-action cooldown (unless burst)
      if (!isBurst && _isActionOnCooldown(a.type)) return false;
      // If circuit is tripped, block risky browsing actions but allow safe ones
      if (circuitTripped && a.riskyWhenSuspension) return false;
      return true;
    } catch (_) { return false; }
  });
  if (!eligible.length) return [];

  const weighted = eligible.map(a => ({
    ..._applyMoodDrift({ ...a }),
    weight: _todWeight(a.type, a.baseWeight)
  }));

  const totalWeight = weighted.reduce((s, a) => s + a.weight, 0);
  const picked      = [];
  // Relax variety enforcement when the eligible pool is small to avoid empty picks
  const relaxVariety = eligible.length < 8 || (_activityPressure > 0.75 && !isBurst);
  const usedTypes    = relaxVariety ? new Set() : new Set(_lastActionTypes);

  for (let attempt = 0; attempt < n * 16 && picked.length < n; attempt++) {
    let r = Math.random() * totalWeight;
    for (const a of weighted) {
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

async function _runCycle(isBurst) {
  _loadSettings();

  if (!_cfg.enable) return;
  if (global.isRelogining) {
    _log("Skipping cycle — relogin in progress.");
    return;
  }

  // ── Circuit breaker guard (antiSuspension integration) ────────────────────
  // If the suspension circuit breaker has tripped, ALL simulated activity
  // stops immediately — no browsing, no typing, no inbox reads — until the
  // cooldown expires.  Burst cycles are also blocked: a tripped circuit means
  // the account is already under scrutiny and any additional traffic is risky.
  try {
    const as = global._antiSuspension;
    if (as && typeof as.isCircuitBreakerTripped === 'function' && as.isCircuitBreakerTripped()) {
      const remMs  = typeof as.getCircuitBreakerRemainingMs === 'function'
        ? as.getCircuitBreakerRemainingMs()
        : 0;
      const remMin = Math.ceil(remMs / 60000);
      _log(`Circuit breaker TRIPPED — all activity suspended for ${remMin} more min. Skipping cycle.`);
      return;
    }
  } catch (_) {}

  // Error backoff: if too many consecutive failures occurred, pause all cycles
  if (!isBurst && _errorBackoffUntil > Date.now()) {
    const remMin = Math.round((_errorBackoffUntil - Date.now()) / 60000);
    _log(`Error backoff active — ${remMin} min remaining. Skipping cycle.`);
    return;
  }

  const onlineNow = _isOnline();
  const dayPatternKey = _todayPatternKey();
  if (_lastDayPatternKey !== dayPatternKey) {
    _lastDayPatternKey = dayPatternKey;
    _sessionPatternLog.unshift({
      ts: new Date().toISOString(),
      key: dayPatternKey,
      threadCount: _getThreadStats().count
    });
    if (_sessionPatternLog.length > 12) _sessionPatternLog.pop();
  }

  const { threadStats } = _getThreadStats();
  _activityPressure = Math.max(0, Math.min(1, (
    (threadStats.count > 30 ? 0.35 : threadStats.count > 12 ? 0.2 : 0.05) +
    (_consecutiveErrors > 0 ? Math.min(0.4, _consecutiveErrors * 0.1) : 0) +
    (_burstPending ? 0.15 : 0)
  )));

  const gap = Date.now() - _lastRealMsgTs;
  if (!isBurst && _lastRealMsgTs > 0 && gap < _min(_cfg.realActivityGapMin)) {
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

  let maxAct;
  if (isBurst) {
    maxAct = _rnd(_cfg.burstActionsMin, _cfg.burstActionsMax);
  } else if (!onlineNow) {
    maxAct = 1;
  } else if (_cfg.nightMode && _isNight()) {
    maxAct = 1;
  } else {
    maxAct = Math.max(1, _cfg.maxActionsPerCycle + (_isWeekend() ? 1 : 0));
  }

  const n        = isBurst ? maxAct : _rnd(1, maxAct);
  const selected = _pickActions(n, isBurst, onlineNow);

  const modeTag = isBurst ? "BURST" : (onlineNow ? "online" : "offline-sync");
  _log(`Cycle ${_cycleCount} [${modeTag}${_isWeekend() ? "/weekend" : ""}] — ${selected.length} action(s): [${selected.map(a => a.type).join(", ")}]`);

  // Scale inter-action pause by time of day — slower at night/late to look natural
  const tod        = _timeOfDay();
  const pauseScale = (tod === "late" || tod === "night") ? 2.0 : (tod === "morning" ? 1.3 : 1.0);
  const pauseMin   = (isBurst ? _cfg.burstInterActionMin : _cfg.interActionMinSec) * pauseScale;
  const pauseMax   = (isBurst ? _cfg.burstInterActionMax : _cfg.interActionMaxSec) * pauseScale;
  const threadBoost = threadStats.count > 40 ? 1.45 : threadStats.count > 20 ? 1.2 : 1.0;

  for (let i = 0; i < selected.length; i++) {
    const action = selected[i];
    try {
      const result = await action.fn(api);
      if (result !== false) {
        _consecutiveErrors = 0; // reset streak on any success
        _actionsTotal++;
        // Track last 5 action types to enforce variety
        _lastActionTypes.add(action.type);
        if (_lastActionTypes.size > 5) {
          const iter = _lastActionTypes.values();
          _lastActionTypes.delete(iter.next().value);
        }
        // Record cooldown on successful non-burst actions
        if (!isBurst) {
          _recordActionCooldown(action.type);
        }
        _lastRealThreadHint = threadStats.recent[0] || _lastRealThreadHint;
        _recordAction(action.type, typeof result === "string" ? result : "", true);
      } else if (_shouldSlowForPressure(action.type)) {
        await _sleep(_ms(_rndF(45, 120)));
      }
    } catch (err) {
      _consecutiveErrors++;
      _recordAction(action.type, String(err.message || err), false);
      _log(`Action ${action.type} errored: ${err.message || err}`, true);
      // Enter backoff if 3+ consecutive errors — FB may be blocking requests
      if (_consecutiveErrors >= 3 && _errorBackoffUntil <= Date.now()) {
        const backoffMs = _min(_rnd(30, 60));
        _errorBackoffUntil = Date.now() + backoffMs;
        _log(`${_consecutiveErrors} consecutive action errors — entering backoff for ${Math.round(backoffMs / 60000)} min.`);
      }
    }

    if (i < selected.length - 1) {
      await _sleep(_ms(_rndF(pauseMin, pauseMax) * threadBoost));
    }
  }
}

function _jitteredDelay(online) {
  if (!online) {
    const base   = _min(_rndF(_cfg.offlineCycleMin, _cfg.offlineCycleMax));
    const jitter = _min(_cfg.jitterMin) * (Math.random() - 0.5);
    return Math.max(_min(_cfg.offlineCycleMin), Math.round(base + jitter));
  }
  // Weekends: shorten cycle interval by ~10 % for more active presence
  const weekendFactor = _isWeekend() ? 0.90 : 1.0;
  const base   = _min(_rndF(_cfg.cycleMinMin, _cfg.cycleMaxMin)) * weekendFactor;
  const jitter = _min(_cfg.jitterMin) * (Math.random() - 0.5) * 2;
  return Math.max(_min(_cfg.cycleMinMin * weekendFactor), Math.round(base + jitter));
}

function _scheduleNext() {
  const online = _isOnline();
  const delay  = _jitteredDelay(online);

  _timer = setTimeout(async () => {
    try {
      if (_burstPending) {
        _burstPending = false;
        await _runCycle(true);
      } else {
        await _runCycle(false);
      }
    } catch (_) {}
    _scheduleNext();
  }, delay);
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

  const first = _min(_rndF(_cfg.firstCycleMinMin, _cfg.firstCycleMaxMin));
  _log(`Human Activity Simulator v4.0 started. First cycle in ${Math.round(first / 60000)} min.`);
  _log(`  Cycle: ${_cfg.cycleMinMin}-${_cfg.cycleMaxMin} min | Burst: ${_cfg.burstActionsMin}-${_cfg.burstActionsMax} actions | Night-mode: ${_cfg.nightMode} | Weekend: ${_isWeekend()}`);
  _log(`  Browsing: ${_cfg.browsing} | Reels: ${_cfg.reels} | Stories: ${_cfg.stories} | Search: ${_cfg.search} | IdleTyping: ${_cfg.idleTyping} | Marketplace: ${_cfg.marketplace}`);
  _log(`  Total actions registered: ${ACTIONS.length}`);
  _log(`  Per-action cooldown: ${_cfg.actionCooldownMinutes || 30} minutes (non-burst cycles).`);
  _log(`  Anti-suspension integration: risky actions blocked when circuit is tripped.`);

  const _firstTimer = setTimeout(async () => {
    try { await _runCycle(false); } catch (_) {}
    _scheduleNext();
  }, first);
  if (typeof _firstTimer.unref === "function") _firstTimer.unref();
}

/** Called by OnlinePresenceEngine when a new online session begins */
function triggerBurst() {
  // Guard: prevent bursting more than once per 10 minutes to avoid traffic spikes
  const BURST_COOLDOWN_MIN = 10;
  if (_lastBurstTs > 0 && Date.now() - _lastBurstTs < _min(BURST_COOLDOWN_MIN)) {
    const agoMin = Math.round((Date.now() - _lastBurstTs) / 60000);
    _log(`Burst guard — last burst was ${agoMin} min ago (cooldown ${BURST_COOLDOWN_MIN} min). Skipping.`, true);
    return;
  }
  _lastBurstTs = Date.now();

  _burstPending = true;
  _activityPressure = Math.min(1, _activityPressure + 0.1);
  _log("Burst mode triggered by OnlinePresenceEngine — firing on next tick.");

  if (_timer) { clearTimeout(_timer); _timer = null; }
  const delay = 2000 + Math.floor(Math.random() * 3000);
  _timer = setTimeout(async () => {
    try {
      _burstPending = false;
      await _runCycle(true);
    } catch (_) {}
    _scheduleNext();
  }, delay);
  if (typeof _timer.unref === "function") _timer.unref();
}

/** Called by OnlinePresenceEngine when bot goes offline */
function onPresenceOffline() {
  _offlineSince = Date.now();
  _activityPressure = Math.max(0, _activityPressure - 0.15);
  _log("Presence went offline — switching to background-sync mode.");
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _scheduleNext();
}

function recordRealActivity(threadID, messageBody) {
  _lastRealMsgTs    = Date.now();
  _activityPressure = Math.min(1, _activityPressure + 0.08);
  // Notify humanTyping adaptive engine so it tracks this thread's incoming pace
  if (threadID != null) {
    try {
      const ht = require('./humanTyping');
      if (typeof ht.recordIncoming === 'function') {
        ht.recordIncoming(threadID, messageBody || 0);
      }
    } catch (_) {}
  }
}

function getStatus() {
  const online = _isOnline();
  const topic  = _getActiveTopic();
  return {
    active:            _started && _cfg.enable,
    online:            online,
    isWeekend:         _isWeekend(),
    cycleCount:        _cycleCount,
    actionsTotal:      _actionsTotal,
    lastCycleTs:       _lastCycleTs,
    lastRealMsgTs:     _lastRealMsgTs ? new Date(_lastRealMsgTs).toISOString() : null,
    activeTopic:       topic,
    topicSearchPool:   TOPICS[topic] ? TOPICS[topic].search : [],
    activityPressure:  parseFloat(_activityPressure.toFixed(2)),
    consecutiveErrors: _consecutiveErrors,
    errorBackoffUntil: _errorBackoffUntil > Date.now() ? new Date(_errorBackoffUntil).toISOString() : null,
    config: {
      cycleInterval:   `${_cfg.cycleMinMin}-${_cfg.cycleMaxMin} min`,
      offlineInterval: `${_cfg.offlineCycleMin}-${_cfg.offlineCycleMax} min`,
      maxPerCycle:     _cfg.maxActionsPerCycle,
      burstActions:    `${_cfg.burstActionsMin}-${_cfg.burstActionsMax}`,
      nightMode:       _cfg.nightMode,
      totalActions:    ACTIONS.length
    },
    recentActions: _actionLog.slice(0, 15)
  };
}

module.exports = { start, triggerBurst, onPresenceOffline, recordRealActivity, getStatus, getActiveTopic: _getActiveTopic };
