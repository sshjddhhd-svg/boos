/**
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * HUMAN-LIKE BEHAVIOR MODULE
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * 
 * Simulates natural human behavior to avoid detection:
 * - Occasional random reactions to messages (5%)
 * - Mark threads as read after delays
 * - Rare "search" simulation
 * - Random online/idle status changes
 */

'use strict';

const REACTION_EMOJIS = ['😆', '❤️', '😮', '😢', '😡', '👍', '🎉', '🔥'];
const CHANCE_REACT    = 0.05;   // 5% chance to react
const CHANCE_READ     = 0.40;   // 40% chance to mark as read
const MIN_READ_DELAY  = 1200;   // ms
const MAX_READ_DELAY  = 6000;   // ms
const MIN_TYPING_MS   = 800;
const MAX_TYPING_MS   = 2800;

let _api = null;
let _hooked = false;
let _rareActivityTimer = null; // [FIX] tracked so stopRareActivity() can cancel it

function log(msg, level = 'info') {
  try {
    if (global.loggeryuki) {
      global.loggeryuki.log([
        { message: '[HUMAN-LIKE] ', color: ['red', 'cyan'] },
        { message: msg, color: level === 'warn' ? 'yellow' : 'white' }
      ]);
      return;
    }
  } catch (_) {}
  console.log(`[HUMAN-LIKE] ${msg}`);
}

function rnd(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function randReaction() {
  return REACTION_EMOJIS[Math.floor(Math.random() * REACTION_EMOJIS.length)];
}

/**
 * Occasionally react to messages received
 */
function maybeReact(messageID, threadID, senderID) {
  if (!_api || !messageID || !threadID) return;
  
  // Don't react to bot's own messages
  if (senderID === 'BOT' || String(senderID) === String(global.botUserID)) return;
  
  if (Math.random() > CHANCE_REACT) return;
  
  // Delay reaction by 3-20 seconds (human-like)
  const delay = rnd(3000, 20000);
  setTimeout(() => {
    try {
      if (_api.setMessageReaction) {
        _api.setMessageReaction(randReaction(), messageID, () => {}, true);
      }
    } catch (_) {}
  }, delay);
}

/**
 * Occasionally mark threads as read
 */
function maybeMarkRead(threadID) {
  if (!_api || !threadID) return;
  if (Math.random() > CHANCE_READ) return;
  
  const delay = rnd(MIN_READ_DELAY, MAX_READ_DELAY);
  setTimeout(() => {
    try {
      if (_api.markAsRead) {
        _api.markAsRead(threadID, () => {});
      }
    } catch (_) {}
  }, delay);
}

/**
 * Hook into the API to enable human-like behavior
 */
function hookApi(api) {
  if (!api || _hooked) return;
  _hooked = true;
  _api = api;

  // Hook sendMessage to add typing indicator
  if (typeof api.sendMessage === 'function') {
    const _orig = api.sendMessage.bind(api);
    api.sendMessage = async function(msg, tid, cb, mid) {
      try {
        // Send typing indicator
        if (tid && typeof tid === 'string' && api.sendTypingIndicator) {
          await new Promise(r => {
            try {
              api.sendTypingIndicator(tid, r);
            } catch (_) {
              r();
            }
          });
          
          // Simulate typing time
          const typingTime = rnd(MIN_TYPING_MS, MAX_TYPING_MS);
          await sleep(typingTime);
        }
      } catch (_) {}
      
      return _orig(msg, tid, cb, mid);
    };
  }

  log('✅ Human-like behavior module active');
}

/**
 * Process incoming messages with human-like responses
 */
function onIncomingMessage(messageID, threadID, senderID) {
  if (!_api) return;
  
  maybeReact(messageID, threadID, senderID);
  maybeMarkRead(threadID);
}

/**
 * Simulate rare background activity (e.g., searching)
 */
function scheduleRareActivity() {
  // [FIX] Store timer ID and call .unref() so it doesn't prevent process exit.
  // stopRareActivity() can now cancel an in-flight timer.
  const delay = rnd(2 * 3600 * 1000, 8 * 3600 * 1000); // 2–8 hours
  _rareActivityTimer = setTimeout(async () => {
    _rareActivityTimer = null;
    if (_api) {
      try {
        const threads = global.data?.allThreadID || [];
        if (threads.length > 0) {
          const randomThread = threads[Math.floor(Math.random() * threads.length)];
          if (_api.markAsRead) {
            _api.markAsRead(randomThread, () => {});
          }
        }
      } catch (_) {}
    }
    scheduleRareActivity();
  }, delay);
  if (typeof _rareActivityTimer.unref === 'function') _rareActivityTimer.unref();
}

function stopRareActivity() {
  if (_rareActivityTimer) {
    clearTimeout(_rareActivityTimer);
    _rareActivityTimer = null;
  }
  _api    = null;
  _hooked = false;
}

module.exports = {
  hookApi,
  stopRareActivity,
  onIncomingMessage,
  maybeReact,
  maybeMarkRead,
  scheduleRareActivity,
  log
};
