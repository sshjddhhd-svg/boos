/**
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * RESPONSE TIMING ENGINE — Advanced Detection Evasion
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * 
 * Intelligent response delay system that:
 * - Varies response times to look human (250ms-3s range)
 * - Detects command type and applies contextual delays
 * - Avoids perfectly consistent timing (bot fingerprint)
 * - Simulates "thinking time" for complex commands
 * - Never sends responses so fast they're detectable
 * - Implements per-thread intelligence
 * 
 * ANTI-DETECTION PRINCIPLES:
 * 1. Humans take 500ms-2s to read and type a reply
 * 2. Complex questions take 1-3s of "thinking"
 * 3. Simple acks should have slight variation
 * 4. Perfect timing is a bot fingerprint
 */

'use strict';

const RandomGenerator = require('crypto').randomBytes;

function log(level, msg) {
  try {
    const logger = global.loggeryuki;
    if (!logger) return;
    logger.log([
      { message: '[TIMING-ENGINE] ', color: ['red', 'cyan'] },
      { message: msg, color: level === 'warn' ? 'yellow' : 'white' }
    ]);
  } catch (_) {}
}

/**
 * Generate cryptographically secure random value
 */
function secureRandom(min, max) {
  const range = max - min;
  const bytesNeeded = Math.ceil(Math.log2(range) / 8);
  let num = 0;
  
  let bytes = RandomGenerator(bytesNeeded);
  for (let i = 0; i < bytes.length; i++) {
    num = (num << 8) | bytes[i];
  }
  
  return (num % range) + min;
}

/**
 * Gauss-distributed random number (more human-like)
 * Clusters around average, rarely extreme values
 */
function gaussRandom(mean, stdDev) {
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    sum += Math.random();
  }
  return (sum - 6) * stdDev + mean;
}

/**
 * Determine command complexity
 */
function detectCommandComplexity(messageBody) {
  if (!messageBody || typeof messageBody !== 'string') return 'simple';
  
  const msg = messageBody.trim().toLowerCase();
  
  // Question keywords = complex (requires "thinking")
  if (/\?$/.test(msg) || /^(what|why|how|when|where|who|which)/i.test(msg)) {
    return msg.length > 50 ? 'complex' : 'medium';
  }
  
  // Math/calculation = complex
  if (/[+\-*/=]|^(calc|solve|answer)/.test(msg)) {
    return 'complex';
  }
  
  // Search/lookup = medium
  if (/^(find|search|look|get|show)/i.test(msg)) {
    return 'medium';
  }
  
  // Simple commands = simple
  if (/^(hi|hello|thanks|ok|yes|no|lol)/i.test(msg)) {
    return 'simple';
  }
  
  // Longer = usually more complex
  if (msg.length > 100) return 'complex';
  if (msg.length > 50) return 'medium';
  
  return 'simple';
}

/**
 * Calculate realistic response delay based on command
 */
function calculateDelay(messageBody) {
  const complexity = detectCommandComplexity(messageBody);
  
  let meanMs, stdDevMs;
  
  switch (complexity) {
    case 'simple':
      // Simple acknowledgments: 250-800ms (reading + typing response)
      meanMs = 450;
      stdDevMs = 150;
      break;
      
    case 'medium':
      // Medium complexity: 800-2000ms (thinking + typing)
      meanMs = 1200;
      stdDevMs = 350;
      break;
      
    case 'complex':
      // Complex queries: 1500-3500ms (significant thinking time)
      meanMs = 2300;
      stdDevMs = 600;
      break;
      
    default:
      meanMs = 1000;
      stdDevMs = 300;
  }
  
  // Generate delay using Gaussian distribution
  let delay = Math.max(150, gaussRandom(meanMs, stdDevMs));
  
  // Cap at 5 seconds max (anything longer seems deliberate)
  delay = Math.min(5000, Math.round(delay));
  
  return delay;
}

// ─── Per-thread state tracking ───────────────────────────────────────────────
const threadTimingHistory = new Map();
const MAX_HISTORY = 20;

function recordTiming(threadID, delay) {
  if (!threadID) return;
  
  if (!threadTimingHistory.has(threadID)) {
    threadTimingHistory.set(threadID, []);
  }
  
  const history = threadTimingHistory.get(threadID);
  history.push(delay);
  
  if (history.length > MAX_HISTORY) {
    history.shift();
  }
}

function getThreadTimingStats(threadID) {
  const history = threadTimingHistory.get(threadID) || [];
  if (history.length === 0) {
    return { mean: 1000, stdDev: 300, count: 0 };
  }
  
  const mean = history.reduce((a, b) => a + b, 0) / history.length;
  const variance = history.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / history.length;
  const stdDev = Math.sqrt(variance);
  
  return { mean, stdDev, count: history.length };
}

/**
 * Apply anti-repetition filter
 * Ensures we don't send responses with identical timing (bot fingerprint)
 */
function applyAntiRepetitionVariance(baseDelay, threadID) {
  const stats = getThreadTimingStats(threadID);
  
  // If we have history, add variance to avoid pattern
  if (stats.count >= 3) {
    // Add up to ±200ms variance based on recent patterns
    const variance = secureRandom(-200, 200);
    return Math.max(150, baseDelay + variance);
  }
  
  // Add smaller variance for new threads
  const variance = secureRandom(-100, 100);
  return Math.max(150, baseDelay + variance);
}

/**
 * Get intelligent response delay
 * Returns milliseconds to wait before responding
 */
function getResponseDelay(messageBody, threadID) {
  // Calculate base delay from message content
  const baseDelay = calculateDelay(messageBody);
  
  // Apply thread-specific anti-repetition logic
  const finalDelay = applyAntiRepetitionVariance(baseDelay, threadID);
  
  // Record this timing
  recordTiming(threadID, finalDelay);
  
  return finalDelay;
}

/**
 * Sleep wrapper that returns a promise
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Apply delay and log it
 */
async function applyResponseDelay(messageBody, threadID, verbose = false) {
  const delay = getResponseDelay(messageBody, threadID);
  
  if (verbose) {
    log('info', `Delaying response for ${delay}ms (thread: ${threadID})`);
  }
  
  return sleep(delay);
}

/**
 * Wrap api.sendMessage to automatically apply intelligent delays
 */
function wrapSendMessage(api) {
  if (!api || api._timingWrapped) return;
  api._timingWrapped = true;
  
  const originalSend = api.sendMessage.bind(api);
  
  api.sendMessage = async function(message, threadID, callback, messageID) {
    try {
      // Get last message in this thread to calculate context
      const lastMsg = threadTimingHistory.get(String(threadID));
      const delay = getResponseDelay(message || '', String(threadID));
      
      // Apply delay before sending
      await sleep(delay);
    } catch (e) {
      // Silently fail - don't break the send
    }
    
    return originalSend(message, threadID, callback, messageID);
  };
  
  log('info', 'Response timing engine active on api.sendMessage');
}

module.exports = {
  getResponseDelay,
  applyResponseDelay,
  wrapSendMessage,
  getThreadTimingStats,
  detectCommandComplexity,
  calculateDelay,
  sleep
};
