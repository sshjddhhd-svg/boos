'use strict';
/**
 * messageHashGuard.js  v1.0
 *
 * Content-level spam protection for ZAO Bot.
 *
 * Features:
 *  - Duplicate message detection: blocks sending the exact same text
 *    to the same thread within a configurable window (default 90 s).
 *  - Per-sender spam scoring: tracks how often each sender triggers
 *    identical/near-identical commands and auto-cools them down.
 *  - Spam pattern matching: catches flood attempts (3+ identical msgs
 *    in under 30 s from the same sender).
 *  - Rolling-window inbound rate limiter: if a single thread sends
 *    more than N messages in W seconds the thread is flagged as flooded.
 *  - Zero hard dependencies — uses only built-in crypto.
 */

const crypto = require('crypto');

// ── Config ────────────────────────────────────────────────────────────────────

const OUTBOUND_DEDUP_WINDOW_MS   = 90  * 1000;  // block exact repeat within 90 s
const SPAM_PATTERN_WINDOW_MS     = 30  * 1000;  // flood window for sender scoring
const SPAM_PATTERN_THRESHOLD     = 3;            // identical msgs in window = spam
const SENDER_COOLDOWN_MS         = 60  * 1000;  // senders flagged for 60 s
const INBOUND_FLOOD_WINDOW_MS    = 15  * 1000;  // inbound rate window
const INBOUND_FLOOD_THRESHOLD    = 20;           // msgs from one thread in 15 s
const THREAD_FLOOD_COOLDOWN_MS   = 45  * 1000;  // flood cooldown
const GC_INTERVAL_MS             = 5  * 60 * 1000; // garbage-collect maps every 5 min

// ── Internal state ─────────────────────────────────────────────────────────

// Outbound dedup: "threadID:hash" → last sent timestamp
const _outboundSent    = new Map();

// Per-sender inbound spam: senderID → { hashes: [{hash, ts}], coolUntil }
const _senderState     = new Map();

// Per-thread inbound flood: threadID → { timestamps: [], coolUntil }
const _threadState     = new Map();

// Periodic GC
setInterval(_gc, GC_INTERVAL_MS).unref();

// ── Utilities ─────────────────────────────────────────────────────────────────

function _hash(text) {
  return crypto.createHash('sha1').update(String(text || '').trim().toLowerCase()).digest('hex');
}

function _log(msg) {
  try {
    const logger = global.loggeryuki;
    if (logger) {
      logger.log([
        { message: '[ MSG-HASH-GUARD ]: ', color: ['red', 'cyan'] },
        { message: msg, color: 'yellow' }
      ]);
      return;
    }
  } catch (_) {}
  console.log('[MSG-HASH-GUARD]', msg);
}

function _gc() {
  const now = Date.now();
  for (const [k, ts] of _outboundSent) {
    if (now - ts > OUTBOUND_DEDUP_WINDOW_MS) _outboundSent.delete(k);
  }
  for (const [id, state] of _senderState) {
    state.hashes = state.hashes.filter(e => now - e.ts < SPAM_PATTERN_WINDOW_MS);
    if (!state.hashes.length && (!state.coolUntil || now > state.coolUntil)) {
      _senderState.delete(id);
    }
  }
  for (const [id, state] of _threadState) {
    state.timestamps = state.timestamps.filter(t => now - t < INBOUND_FLOOD_WINDOW_MS);
    if (!state.timestamps.length && (!state.coolUntil || now > state.coolUntil)) {
      _threadState.delete(id);
    }
  }
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Call before sending an outbound message.
 * Returns { allow: true } or { allow: false, reason: string }.
 *
 * @param {string|number} threadID
 * @param {string}        messageText
 */
function checkOutbound(threadID, messageText) {
  if (!messageText || typeof messageText !== 'string') return { allow: true };
  const key = `${threadID}:${_hash(messageText)}`;
  const lastSent = _outboundSent.get(key);
  const now = Date.now();
  if (lastSent && (now - lastSent) < OUTBOUND_DEDUP_WINDOW_MS) {
    const remaining = Math.ceil((OUTBOUND_DEDUP_WINDOW_MS - (now - lastSent)) / 1000);
    return {
      allow: false,
      reason: `Duplicate outbound message blocked (identical sent ${Math.ceil((now - lastSent) / 1000)}s ago; dedup window ${remaining}s remaining).`
    };
  }
  _outboundSent.set(key, now);
  return { allow: true };
}

/**
 * Record an inbound message for spam/flood analysis.
 * Returns { allow: true } or { allow: false, reason, type } where
 * type is 'sender_spam' | 'thread_flood'.
 *
 * @param {string|number} threadID
 * @param {string|number} senderID
 * @param {string}        messageText
 */
function checkInbound(threadID, senderID, messageText) {
  const now = Date.now();
  const tid  = String(threadID);
  const sid  = String(senderID);

  // ── Thread flood check ──────────────────────────────────────────────────────
  const ts = _threadState.get(tid) || { timestamps: [], coolUntil: 0 };
  if (ts.coolUntil && now < ts.coolUntil) {
    const remaining = Math.ceil((ts.coolUntil - now) / 1000);
    return { allow: false, reason: `Thread ${tid} is flood-cooled for ${remaining}s more.`, type: 'thread_flood' };
  }
  ts.timestamps = ts.timestamps.filter(t => now - t < INBOUND_FLOOD_WINDOW_MS);
  ts.timestamps.push(now);
  if (ts.timestamps.length >= INBOUND_FLOOD_THRESHOLD) {
    ts.coolUntil = now + THREAD_FLOOD_COOLDOWN_MS;
    ts.timestamps = [];
    _threadState.set(tid, ts);
    _log(`Thread flood detected: ${tid} — ${INBOUND_FLOOD_THRESHOLD} msgs in ${INBOUND_FLOOD_WINDOW_MS / 1000}s. Cooled for ${THREAD_FLOOD_COOLDOWN_MS / 1000}s.`);
    return { allow: false, reason: `Thread flood: ${INBOUND_FLOOD_THRESHOLD}+ messages in ${INBOUND_FLOOD_WINDOW_MS / 1000}s.`, type: 'thread_flood' };
  }
  _threadState.set(tid, ts);

  // ── Sender spam check ───────────────────────────────────────────────────────
  if (messageText && typeof messageText === 'string') {
    const state = _senderState.get(sid) || { hashes: [], coolUntil: 0 };
    if (state.coolUntil && now < state.coolUntil) {
      const remaining = Math.ceil((state.coolUntil - now) / 1000);
      return { allow: false, reason: `Sender ${sid} is spam-cooled for ${remaining}s more.`, type: 'sender_spam' };
    }
    const h = _hash(messageText);
    state.hashes = state.hashes.filter(e => now - e.ts < SPAM_PATTERN_WINDOW_MS);
    const dupeCount = state.hashes.filter(e => e.hash === h).length;
    state.hashes.push({ hash: h, ts: now });
    if (dupeCount + 1 >= SPAM_PATTERN_THRESHOLD) {
      state.coolUntil = now + SENDER_COOLDOWN_MS;
      state.hashes = [];
      _senderState.set(sid, state);
      _log(`Sender spam detected: ${sid} — "${String(messageText).slice(0, 40)}" repeated ${dupeCount + 1}x. Cooled for ${SENDER_COOLDOWN_MS / 1000}s.`);
      return { allow: false, reason: `Spam pattern: identical message repeated ${dupeCount + 1}x in ${SPAM_PATTERN_WINDOW_MS / 1000}s.`, type: 'sender_spam' };
    }
    _senderState.set(sid, state);
  }

  return { allow: true };
}

/**
 * Record a successful outbound send (call after the API call succeeds).
 * Ensures the dedup key is updated to the actual send time, not enqueueing time.
 */
function recordOutboundSuccess(threadID, messageText) {
  if (!messageText || typeof messageText !== 'string') return;
  const key = `${threadID}:${_hash(messageText)}`;
  _outboundSent.set(key, Date.now());
}

/**
 * Manually cool down a sender (e.g. after a ban detection event).
 */
function coolSender(senderID, durationMs) {
  const sid = String(senderID);
  const state = _senderState.get(sid) || { hashes: [], coolUntil: 0 };
  state.coolUntil = Date.now() + (durationMs || SENDER_COOLDOWN_MS);
  _senderState.set(sid, state);
}

/**
 * Return diagnostic stats for the panel's Guards tab.
 */
function getStats() {
  const now = Date.now();
  return {
    outboundTracked:   _outboundSent.size,
    sendersTracked:    _senderState.size,
    sendersCooled:     [..._senderState.values()].filter(s => s.coolUntil && now < s.coolUntil).length,
    threadsTracked:    _threadState.size,
    threadsCooled:     [..._threadState.values()].filter(t => t.coolUntil && now < t.coolUntil).length
  };
}

/**
 * Reset all state (e.g. on bot restart).
 */
function reset() {
  _outboundSent.clear();
  _senderState.clear();
  _threadState.clear();
}

module.exports = {
  checkOutbound,
  checkInbound,
  recordOutboundSuccess,
  coolSender,
  getStats,
  reset,
  // Config constants (read-only reference)
  config: {
    OUTBOUND_DEDUP_WINDOW_MS,
    SPAM_PATTERN_WINDOW_MS,
    SPAM_PATTERN_THRESHOLD,
    SENDER_COOLDOWN_MS,
    INBOUND_FLOOD_WINDOW_MS,
    INBOUND_FLOOD_THRESHOLD,
    THREAD_FLOOD_COOLDOWN_MS
  }
};
