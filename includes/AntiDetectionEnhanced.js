/**
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * ADVANCED ANTI-DETECTION ENGINE v2 (Enhanced from White)
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * 
 * Multi-layer stealth system combining:
 * - Human-like response timing
 * - Burst throttling
 * - User-agent rotation
 * - Request fingerprinting
 * - Presence cycling
 * - Browser behavior simulation
 */

'use strict';

const ResponseTimingEngine = require('./ResponseTimingEngine');
const EnhancedRateLimiter = require('./EnhancedRateLimiter');

function log(level, msg) {
  try {
    const logger = global.loggeryuki;
    if (level === 'info') return logger?.log([
      { message: '[ANTI-DETECT] ', color: ['red', 'cyan'] },
      { message: msg, color: 'white' }
    ]);
    if (level === 'warn') return logger?.log([
      { message: '[ANTI-DETECT] ', color: ['red', 'cyan'] },
      { message: msg, color: 'yellow' }
    ]);
  } catch (_) {}
}

// ─── User-Agent Pool (realistic mobile devices) ───────────────────────────────
const UA_POOL = [
  // Android Chrome
  "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8a) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 14; OnePlus 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  
  // iOS Safari
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.7 Mobile/15E148 Safari/604.1",
  
  // Facebook WebView
  "Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/459.0.0.29.109;]",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.6261.90 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/461.0.0.34.108;]",
];

let currentUAIndex = Math.floor(Math.random() * UA_POOL.length);

function getCurrentUA() {
  return UA_POOL[currentUAIndex];
}

function rotateUA() {
  const prevIdx = currentUAIndex;
  currentUAIndex = (currentUAIndex + Math.floor(Math.random() * (UA_POOL.length - 1)) + 1) % UA_POOL.length;
  log('info', `🔄 UA rotated (${prevIdx} → ${currentUAIndex})`);
}

// ─── Build realistic browser headers ─────────────────────────────────────────
function buildBrowserHeaders(ua = null, cookies = null) {
  ua = ua || getCurrentUA();
  
  const isChrome = ua.includes('Chrome');
  const isSafari = ua.includes('Safari') && !ua.includes('Chrome');
  const isFbApp = ua.includes('FB_IAB');
  const isMobile = ua.includes('Mobile') || ua.includes('Android') || ua.includes('iPhone');
  
  const chromeVer = (ua.match(/Chrome\/(\d+)/) || [])[1] || '124';
  
  const headers = {
    'user-agent': ua,
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9',
    'accept-encoding': 'gzip, deflate, br',
    'cache-control': Math.random() < 0.5 ? 'max-age=0' : 'no-cache',
    'upgrade-insecure-requests': '1',
    'connection': 'keep-alive',
  };
  
  if (cookies) {
    headers['cookie'] = cookies;
  }
  
  if (isChrome || isFbApp) {
    headers['sec-fetch-mode'] = 'navigate';
    headers['sec-fetch-dest'] = 'document';
    headers['sec-fetch-user'] = '?1';
    headers['sec-ch-ua'] = `"Chromium";v="${chromeVer}", "Not:A-Brand";v="99"`;
    headers['sec-ch-ua-mobile'] = isMobile ? '?1' : '?0';
  }
  
  if (Math.random() < 0.3) {
    headers['dnt'] = '1';
  }
  
  return headers;
}

// ─── Presence cycling ────────────────────────────────────────────────────────
let presenceState = 'active';
let lastPresenceChange = Date.now();
const PRESENCE_CYCLE_TIME = 30 * 60_000; // Change every 30 mins

function cyclePresence(api) {
  if (!api) return;
  
  const now = Date.now();
  if (now - lastPresenceChange > PRESENCE_CYCLE_TIME) {
    lastPresenceChange = now;
    presenceState = presenceState === 'active' ? 'idle' : 'active';
    
    try {
      if (api.setPresence) {
        api.setPresence(presenceState === 'active' ? 1 : 0);
        log('info', `👤 Presence: ${presenceState}`);
      }
    } catch (e) {
      // Silent fail
    }
  }
}

// ─── Initiate all anti-detection measures ────────────────────────────────────
function initialize(api) {
  if (!api) {
    log('warn', 'No API provided to initialize');
    return false;
  }
  
  try {
    // Wrap sendMessage with both timing and rate limiting
    ResponseTimingEngine.wrapSendMessage(api);
    EnhancedRateLimiter.wrapSendMessage(api);
    
    // Start presence cycling
    const presenceInterval = setInterval(() => cyclePresence(api), 5 * 60_000);
    cyclePresence(api);
    
    // Rotate UA periodically
    const uaInterval = setInterval(rotateUA, 60 * 60_000);
    
    log('info', '✅ All anti-detection layers active');
    
    return {
      stop: () => {
        clearInterval(presenceInterval);
        clearInterval(uaInterval);
      }
    };
  } catch (e) {
    log('warn', `Initialization error: ${e.message}`);
    return false;
  }
}

/**
 * Get current anti-detection status
 */
function getStatus() {
  return {
    currentUA: getCurrentUA().slice(0, 50) + '...',
    currentPresence: presenceState,
    rateLimiting: EnhancedRateLimiter.getStatus(),
  };
}

module.exports = {
  initialize,
  getStatus,
  getCurrentUA,
  rotateUA,
  buildBrowserHeaders,
  cyclePresence,
  ResponseTimingEngine,
  EnhancedRateLimiter
};
