"use strict";

/**
 * humanTyping.js  v2.0
 * ─────────────────────────────────────────────────────────────
 * Simulates realistic human typing behaviour before sending a message.
 *
 * v2.0 upgrades:
 *  • Arabic / RTL text detection — Arabic text is typed slower (~7 CPS)
 *    because users compose Arabic with more deliberate key-presses.
 *  • Multi-phase thinking pauses — messages > 60 chars get 2-3 thinking
 *    breaks instead of at most one.
 *  • Media / sticker selection delay — when the form carries an attachment
 *    the engine simulates the user "picking" the sticker/photo (3-8 s).
 *  • Correction simulation — 20 % chance of a brief backwards-delete pause
 *    mid-message (user typed something wrong and backspaced).
 *  • Length-aware delay curve — very short messages (≤ 5 chars) now get a
 *    faster floor (400 ms) matching real tap-to-reply behaviour.
 */

// ── Arabic / RTL detection ────────────────────────────────────────────────────
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function _containsArabic(text) {
  return ARABIC_RE.test(text);
}

function _arabicRatio(text) {
  if (!text || !text.length) return 0;
  let count = 0;
  for (const ch of text) {
    if (ARABIC_RE.test(ch)) count++;
  }
  return count / text.length;
}

// ── Night-mode helper ─────────────────────────────────────────────────────────

function isNightMode() {
  const cfg = global.config?.stealthMode;
  if (!cfg || !cfg.enabled || !cfg.nightModeSlowdown) return false;
  const hour = new Date().getHours();
  const start = cfg.nightModeStart ?? 1;
  const end   = cfg.nightModeEnd   ?? 6;
  if (start <= end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

// ── Core delay calculation ────────────────────────────────────────────────────

function calcDelay(form) {
  const cfg = global.config?.humanTyping;
  if (!cfg || !cfg.enable) return 0;

  let text = '';
  let hasAttachment = false;

  if (typeof form === 'string') {
    text = form;
  } else if (form && typeof form === 'object') {
    if (typeof form.body === 'string') text = form.body;
    if (form.attachment || form.sticker || form.url) hasAttachment = true;
  }

  const minDelay  = cfg.minDelay       || 800;
  const maxDelay  = cfg.maxDelay       || 4200;
  const jitterPct = cfg.jitterPercent  || 30;

  // ── Attachment / sticker: simulate "picking" from gallery ─────────────────
  if (hasAttachment && !text) {
    // Human takes 1.8-4.0s to locate and select a photo/sticker from gallery
    const pickDelay  = 1800 + Math.random() * 2200;
    const pickJitter = (Math.random() - 0.5) * 400;
    return Math.round(Math.max(1800, pickDelay + pickJitter));
  }

  // ── Very short messages: tap-to-reply floor ───────────────────────────────
  if (text.length <= 5) {
    // Even quick one-word replies take 800-1500ms — accounts for reading + tapping
    const tapDelay = 800 + Math.random() * 700;
    return Math.round(tapDelay);
  }

  // ── Arabic / RTL: lower CPS ───────────────────────────────────────────────
  const ratio  = _arabicRatio(text);
  const baseCps = cfg.charsPerSecond || 12;
  // Blend: Arabic-dominant text types at ~7 CPS, Latin at baseCps
  const cps = ratio > 0.5
    ? (cfg.arabicCharsPerSecond || 7)
    : ratio > 0.2
    ? (baseCps * 0.75)
    : baseCps;

  let delay = (text.length / cps) * 1000;
  delay = Math.max(minDelay, Math.min(delay, maxDelay));

  // ── Jitter ────────────────────────────────────────────────────────────────
  const jitter = delay * (jitterPct / 100);
  delay += (Math.random() * jitter * 2) - jitter;

  // ── Night-mode multiplier ─────────────────────────────────────────────────
  if (isNightMode()) {
    const multiplier = cfg.nightModeMultiplier || 2.2;
    delay *= multiplier;
    delay += Math.random() * 1200;
  }

  // ── Multi-phase thinking pauses ───────────────────────────────────────────
  const thinkChance = cfg.thinkingPauseChance || 0.18;
  const thinkMs     = cfg.thinkingPauseMs     || 1800;

  if (text.length > 80) {
    // Long message: 2-3 thinking pauses
    const pauses = 2 + (Math.random() < 0.4 ? 1 : 0);
    for (let i = 0; i < pauses; i++) {
      if (Math.random() < thinkChance + 0.15) {
        delay += thinkMs * (0.6 + Math.random() * 0.8);
      }
    }
  } else if (text.length > 30) {
    // Medium message: 1-2 pauses
    if (Math.random() < thinkChance + 0.10) {
      delay += thinkMs;
      if (Math.random() < 0.30) delay += thinkMs * 0.6;
    }
  } else if (text.length > 10) {
    // Short-ish message: single pause at normal chance
    if (Math.random() < thinkChance) {
      delay += thinkMs;
    }
  }

  // ── Correction simulation (backspace + retype) ────────────────────────────
  const corrChance = cfg.correctionChance !== undefined ? cfg.correctionChance : 0.20;
  if (text.length > 15 && Math.random() < corrChance) {
    delay += 400 + Math.random() * 900;  // brief hesitation while "fixing a typo"
  }

  return Math.max(300, Math.round(delay));
}

// ── Typing indicator simulation ───────────────────────────────────────────────

async function simulateTyping(api, threadID, delayMs) {
  if (!delayMs) return;

  const cfg         = global.config?.humanTyping;
  const thinkChance = cfg?.thinkingPauseChance || 0.18;

  // Split into 2-3 segments with thinking breaks for long delays
  if (delayMs > 3500) {
    const segments = 2 + (delayMs > 6000 && Math.random() < 0.4 ? 1 : 0);
    let remaining  = delayMs;

    for (let seg = 0; seg < segments; seg++) {
      const isLast  = seg === segments - 1;
      const portion = isLast ? remaining : Math.round(remaining * (0.35 + Math.random() * 0.3));
      remaining    -= portion;

      try {
        if (typeof api.sendTypingIndicator === 'function') {
          const r = api.sendTypingIndicator(threadID, () => {});
          if (r && typeof r.catch === 'function') r.catch(() => {});
        }
      } catch (_) {}

      await new Promise(resolve => setTimeout(resolve, portion));

      // Thinking pause between segments (not after last)
      if (!isLast && Math.random() < thinkChance + 0.15) {
        // Stop typing indicator briefly — simulates user pausing to think
        await new Promise(resolve => setTimeout(resolve, 400 + Math.random() * 700));
      }
    }
  } else {
    // Short message: original 2-part split
    const halfPoint = Math.floor(delayMs * (0.4 + Math.random() * 0.3));
    const remainder = delayMs - halfPoint;

    try {
      if (typeof api.sendTypingIndicator === 'function') {
        const r = api.sendTypingIndicator(threadID, () => {});
        if (r && typeof r.catch === 'function') r.catch(() => {});
      }
    } catch (_) {}

    await new Promise(resolve => setTimeout(resolve, halfPoint));

    if (Math.random() < thinkChance) {
      try {
        if (typeof api.sendTypingIndicator === 'function') {
          const r2 = api.sendTypingIndicator(threadID, () => {});
          if (r2 && typeof r2.catch === 'function') r2.catch(() => {});
        }
      } catch (_) {}
    }

    await new Promise(resolve => setTimeout(resolve, remainder));
  }
}

// ── API wrapper ───────────────────────────────────────────────────────────────

function wrapApiWithTyping(api, threadID) {
  const _orig = api.sendMessage.bind(api);
  return Object.assign(Object.create(api), {
    sendMessage: async function (form, tid, ...rest) {
      const target = tid || threadID;
      const delay  = calcDelay(form);
      if (delay > 0) await simulateTyping(api, target, delay);
      return _orig(form, target, ...rest);
    }
  });
}

module.exports = { calcDelay, simulateTyping, wrapApiWithTyping, isNightMode };
