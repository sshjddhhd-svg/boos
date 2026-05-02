"use strict";

/**
 * HumanActivitySimulator  v3.0
 * ============================================================
 * Comprehensive human-behaviour engine — now with:
 *
 *  • Online/Offline presence awareness (via OnlinePresenceEngine)
 *    — heavy activity only runs during online windows
 *    — a lightweight "background sync" cycle still fires offline
 *      so the account doesn't go completely dark for FB's servers
 *
 *  • Burst mode — when the presence engine signals a new online
 *    session, the simulator immediately fires 4-8 quick actions
 *    (inbox check, mark seen, newsfeed, notification sweep…)
 *    replicating the burst of requests a real user triggers the
 *    moment they open Messenger / Facebook.
 *
 *  • Daily schedule profiles — action weights shift by time-of-day
 *      Morning  (06-09): notifications, inbox, news
 *      Day      (09-17): social, groups, search, profiles
 *      Evening  (17-22): reels, videos, marketplace, stories
 *      Night    (22-00): quick scroll, minimal activity
 *      Late     (00-06): near-zero (only if nightMode = false)
 *
 *  • 11 new action types (31 total):
 *      simulateIdleTyping   browseFriendRequests   browseEvents
 *      browseMemories       browseBirthdays        browseSavedPosts
 *      browseGaming         checkMessageRequests   browseMarketplaceSearch
 *      browseVideoHome      reactToStory
 *
 *  • Consecutive-action variety — prevents running the same
 *    two action types back-to-back across cycles.
 *
 * Configuration: ZAO-SETTINGS.json › "humanSim"
 * All tunables have safe defaults so the block is optional.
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
  offlineCycleMin:     45,   // longer gap while offline (background sync)
  offlineCycleMax:     90,
  interActionMinSec:   6,
  interActionMaxSec:   28,
  burstInterActionMin: 2,    // faster gaps during burst mode
  burstInterActionMax: 8,
  realActivityGapMin:  3,
  browsing:            true,
  stories:             true,
  search:              true,
  reels:               true,
  marketplace:         true,
  graphqlFeed:         true,
  idleTyping:          true,  // send typing indicator to a thread then stop
  nightMode:           true,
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
let _lastActionTypes= new Set();  // avoid repeating last 3 types
let _actionLog      = [];
let _burstPending   = false;
let _offlineSince   = 0;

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
  // If presence engine hasn't started, assume always online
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
// Each action type gets a multiplier based on current time of day.
// Values > 1 make the action more likely; < 1 make it rarer.
const TOD_WEIGHTS = {
  morning: {
    browseNotifications: 2.5, fetchInbox: 2.0, markSeen: 2.0,
    browseNewsfeed: 1.5, browseBirthdays: 2.0, browseMemories: 1.5,
    searchFacebook: 1.2, browseReels: 0.5, browseMarketplace: 0.4
  },
  day: {
    searchFacebook: 1.5, browseGroupFeed: 1.5, browseFriendRequests: 1.5,
    fetchUserInfo: 1.3, browseProfile: 1.3, checkMessageRequests: 1.3,
    browseEvents: 1.5, graphqlFeedScroll: 1.2
  },
  evening: {
    browseReels: 2.0, reelsCategoryBrowse: 2.0, browseWatch: 1.8,
    browseVideoHome: 2.0, browseStories: 1.5, reactToStory: 1.5,
    browseMarketplace: 1.5, browseMarketplaceSearch: 1.3,
    browseGaming: 1.5, graphqlFeedScroll: 1.3
  },
  night: {
    fetchInbox: 1.5, markSeen: 1.5, browseNotifications: 1.2,
    browseReels: 1.2, browseSavedPosts: 1.5
  },
  late: {
    markRead: 0.5, fetchInbox: 0.5, browseNewsfeed: 0.3
  }
};

function _todWeight(type, baseWeight) {
  const tod = _timeOfDay();
  const map = TOD_WEIGHTS[tod] || {};
  return baseWeight * (map[type] || 1);
}

// ── Action table ───────────────────────────────────────────────────────────────
// type, baseWeight, guard, onlineOnly, fn(api)→Promise
// onlineOnly: true = skip during offline background sync cycles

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
      _log(`Browsed inbox — ${list.length} thread(s).`, true);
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
    type: "browseNewsfeed", baseWeight: 7, onlineOnly: false,
    guard: () => _cfg.browsing,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/");
      _log("Browsed newsfeed.", true);
      return "browseNewsfeed";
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

  // ── Reels ──────────────────────────────────────────────────────────────────

  {
    type: "browseReels", baseWeight: 5, onlineOnly: true,
    guard: () => _cfg.reels,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/reels/");
      _log("Opened Reels feed.", true);
      return "browseReels";
    }
  },

  {
    type: "reelsCategoryBrowse", baseWeight: 3, onlineOnly: true,
    guard: () => _cfg.reels,
    fn: async (api) => {
      const cat = REELS_CATS[Math.floor(Math.random() * REELS_CATS.length)];
      await _httpGet(api, `https://www.facebook.com/reels/explore?category=${cat}`);
      _log(`Browsed Reels category: ${cat}.`, true);
      return `reelsCategoryBrowse:${cat}`;
    }
  },

  // ── Stories ────────────────────────────────────────────────────────────────

  {
    type: "browseStories", baseWeight: 4, onlineOnly: true,
    guard: () => _cfg.stories,
    fn: async (api) => {
      await _httpGet(api, "https://www.facebook.com/stories/");
      _log("Opened Stories tray.", true);
      return "browseStories";
    }
  },

  {
    type: "reactToStory", baseWeight: 2, onlineOnly: true,
    guard: () => _cfg.stories,
    fn: async (api) => {
      // Browse a story and set a reaction via GraphQL (no actual reaction sent — just the GET)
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
    type: "searchFacebook", baseWeight: 5, onlineOnly: false,
    guard: () => _cfg.search,
    fn: async (api) => {
      const pool = (_cfg.searchTerms && _cfg.searchTerms.length > 0)
        ? _cfg.searchTerms : SEARCH_TERMS;
      const term = pool[Math.floor(Math.random() * pool.length)];
      await _httpGet(api, `https://www.facebook.com/search/top?q=${encodeURIComponent(term)}`);
      _log(`Searched Facebook for: "${term}".`, true);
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
    type: "browseMarketplace", baseWeight: 2, onlineOnly: true,
    guard: () => _cfg.marketplace,
    fn: async (api) => {
      const cat = MARKETPLACE_CATS[Math.floor(Math.random() * MARKETPLACE_CATS.length)];
      await _httpGet(api, `https://www.facebook.com/marketplace/category/${cat}/`);
      _log(`Browsed Marketplace (${cat}).`, true);
      return `browseMarketplace:${cat}`;
    }
  },

  {
    type: "browseMarketplaceSearch", baseWeight: 2, onlineOnly: true,
    guard: () => _cfg.marketplace,
    fn: async (api) => {
      const term = MARKETPLACE_SEARCH_TERMS[Math.floor(Math.random() * MARKETPLACE_SEARCH_TERMS.length)];
      await _httpGet(api, `https://www.facebook.com/marketplace/search?query=${encodeURIComponent(term)}`);
      _log(`Searched Marketplace for: "${term}".`, true);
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
      _log("GraphQL newsfeed scroll simulated.", true);
      return "graphqlFeedScroll";
    }
  },

  // ── Idle typing indicator ─────────────────────────────────────────────────
  // Opens a thread, shows typing for 3-12s, then stops — no message sent.
  // Mirrors a real user opening a chat, reconsidering, and closing it.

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

// ── Weighted selection with time-of-day and online/offline awareness ──────────

function _pickActions(n, isBurst, onlineNow) {
  const eligible = ACTIONS.filter(a => {
    try {
      if (!a.guard()) return false;
      if (a.onlineOnly && !onlineNow) return false;  // skip online-only when offline
      return true;
    } catch (_) { return false; }
  });
  if (!eligible.length) return [];

  // Apply time-of-day weight multipliers
  const weighted = eligible.map(a => ({
    ...a,
    weight: _todWeight(a.type, a.baseWeight)
  }));

  const totalWeight = weighted.reduce((s, a) => s + a.weight, 0);
  const picked      = [];
  const usedTypes   = new Set(_lastActionTypes);  // avoid recent types

  for (let attempt = 0; attempt < n * 12 && picked.length < n; attempt++) {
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

  const onlineNow = _isOnline();

  // If offline, only run a minimal background sync (non-online-only actions)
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
    maxAct = 1;  // background sync: single lightweight action
  } else if (_cfg.nightMode && _isNight()) {
    maxAct = 1;
  } else {
    maxAct = Math.max(1, _cfg.maxActionsPerCycle);
  }

  const n        = isBurst ? maxAct : _rnd(1, maxAct);
  const selected = _pickActions(n, isBurst, onlineNow);

  const modeTag = isBurst ? "BURST" : (onlineNow ? "online" : "offline-sync");
  _log(`Cycle ${_cycleCount} [${modeTag}] — ${selected.length} action(s): [${selected.map(a => a.type).join(", ")}]`);

  const pauseMin = isBurst ? _cfg.burstInterActionMin : _cfg.interActionMinSec;
  const pauseMax = isBurst ? _cfg.burstInterActionMax : _cfg.interActionMaxSec;

  for (let i = 0; i < selected.length; i++) {
    const action = selected[i];
    try {
      const result = await action.fn(api);
      if (result !== false) {
        _actionsTotal++;
        // Track last 3 action types to enforce variety
        _lastActionTypes.add(action.type);
        if (_lastActionTypes.size > 3) {
          const iter = _lastActionTypes.values();
          _lastActionTypes.delete(iter.next().value);
        }
        _recordAction(action.type, typeof result === "string" ? result : "", true);
      }
    } catch (err) {
      _recordAction(action.type, String(err.message || err), false);
      _log(`Action ${action.type} errored: ${err.message || err}`, true);
    }

    if (i < selected.length - 1) {
      await _sleep(_ms(_rndF(pauseMin, pauseMax)));
    }
  }
}

function _jitteredDelay(online) {
  if (!online) {
    // Longer gap while offline — background sync
    const base   = _min(_rndF(_cfg.offlineCycleMin, _cfg.offlineCycleMax));
    const jitter = _min(_cfg.jitterMin) * (Math.random() - 0.5);
    return Math.max(_min(_cfg.offlineCycleMin), Math.round(base + jitter));
  }
  const base   = _min(_rndF(_cfg.cycleMinMin, _cfg.cycleMaxMin));
  const jitter = _min(_cfg.jitterMin) * (Math.random() - 0.5) * 2;
  return Math.max(_min(_cfg.cycleMinMin), Math.round(base + jitter));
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
  _log(`Human Activity Simulator v3.0 started. First cycle in ${Math.round(first / 60000)} min.`);
  _log(`  Cycle: ${_cfg.cycleMinMin}-${_cfg.cycleMaxMin} min | Burst: ${_cfg.burstActionsMin}-${_cfg.burstActionsMax} actions | Night-mode: ${_cfg.nightMode}`);
  _log(`  Browsing: ${_cfg.browsing} | Reels: ${_cfg.reels} | Stories: ${_cfg.stories} | Search: ${_cfg.search} | IdleTyping: ${_cfg.idleTyping} | Marketplace: ${_cfg.marketplace}`);

  setTimeout(async () => {
    try { await _runCycle(false); } catch (_) {}
    _scheduleNext();
  }, first);
}

/** Called by OnlinePresenceEngine when a new online session begins */
function triggerBurst() {
  _burstPending = true;
  _log("Burst mode triggered by OnlinePresenceEngine — firing on next tick.");

  // Cancel current timer and fire immediately (within 2-5s)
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
  _log("Presence went offline — switching to background-sync mode.");
  // Reschedule with the longer offline gap
  if (_timer) { clearTimeout(_timer); _timer = null; }
  _scheduleNext();
}

function recordRealActivity() {
  _lastRealMsgTs = Date.now();
}

function getStatus() {
  const online = _isOnline();
  return {
    active:       _started && _cfg.enable,
    online:       online,
    cycleCount:   _cycleCount,
    actionsTotal: _actionsTotal,
    lastCycleTs:  _lastCycleTs,
    lastRealMsgTs: _lastRealMsgTs ? new Date(_lastRealMsgTs).toISOString() : null,
    config: {
      cycleInterval:    `${_cfg.cycleMinMin}-${_cfg.cycleMaxMin} min`,
      offlineInterval:  `${_cfg.offlineCycleMin}-${_cfg.offlineCycleMax} min`,
      maxPerCycle:      _cfg.maxActionsPerCycle,
      burstActions:     `${_cfg.burstActionsMin}-${_cfg.burstActionsMax}`,
      nightMode:        _cfg.nightMode
    },
    recentActions: _actionLog.slice(0, 15)
  };
}

module.exports = { start, triggerBurst, onPresenceOffline, recordRealActivity, getStatus };
