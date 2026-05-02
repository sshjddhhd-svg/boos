'use strict';
/**
 * eventLoopGuard.js  v2 — UPGRADED
 *
 * Detects sustained event-loop stalls using perf_hooks.monitorEventLoopDelay.
 *
 * Upgrades:
 * - Threshold lowered 500ms → 400ms (catch stalls earlier)
 * - Sustain window lowered 30s → 20s (faster detection)
 * - Warning phase at 50% of sustain window: logs a non-fatal alert so the
 *   operator can see a stall building without an immediate process restart
 * - Captures v8 heap stats in the final log entry (RSS / heapUsed / external)
 * - Graceful pre-exit flush: cookies, motor state, nameLocks, nicknameLocks
 * - checkEvery lowered to 3 s (was 5 s) for tighter responsiveness
 * - histogram.reset() now guarded so a bad clear doesn't silently kill the guard
 * - Exported getStats() includes warningSince for panel diagnostics
 */

const { monitorEventLoopDelay } = require('perf_hooks');

let started        = false;
let histogram      = null;
let highSince      = 0;
let warningSince   = 0;  // timestamp when we first entered the warning phase
let recycling      = false;

function _logger() {
  try { return require('../utils/log.js'); } catch (_) { return null; }
}

function _heapSummary() {
  try {
    const m = process.memoryUsage();
    return `heap=${Math.round(m.heapUsed / 1024 / 1024)}MB ` +
           `rss=${Math.round(m.rss  / 1024 / 1024)}MB ` +
           `ext=${Math.round(m.external / 1024 / 1024)}MB`;
  } catch (_) { return 'heap=?'; }
}

function _saveStateBeforeExit() {
  try { require('./login/statePersist').save(); } catch (_) {}
  try { if (typeof global._saveMotorState  === 'function') global._saveMotorState();  } catch (_) {}
  try { if (typeof global._saveMotor2State === 'function') global._saveMotor2State(); } catch (_) {}
  try { require('./nameLocks').flush();     } catch (_) {}
  try { require('./nicknameLocks').flush(); } catch (_) {}
  // Flush anti-suspension state (circuit breaker, daily counters)
  try {
    const as = global._antiSuspension;
    if (as && typeof as._flushState === 'function') as._flushState();
  } catch (_) {}
}

function start(opts) {
  opts = opts || {};
  if (started) return;
  started = true;

  const thresholdMs   = typeof opts.thresholdMs   === 'number' ? opts.thresholdMs   : 400;
  const sustainMs     = typeof opts.sustainMs     === 'number' ? opts.sustainMs     : 20 * 1000;
  const checkEveryMs  = typeof opts.checkEveryMs  === 'number' ? opts.checkEveryMs  : 3  * 1000;
  const resolutionMs  = typeof opts.resolutionMs  === 'number' ? opts.resolutionMs  : 10;
  const warnAt        = sustainMs * 0.5;  // warn after 50% of sustain window

  histogram = monitorEventLoopDelay({ resolution: resolutionMs });
  histogram.enable();

  const tick = () => {
    if (recycling) return;

    let p95Ms, p99Ms, maxMs;
    try {
      p95Ms = histogram.percentile(95) / 1e6;
      p99Ms = histogram.percentile(99) / 1e6;
      maxMs = histogram.max / 1e6;
    } catch (_) { return; }

    if (!isFinite(p95Ms)) return;

    if (p95Ms > thresholdMs) {
      if (!highSince) highSince = Date.now();
      const heldFor = Date.now() - highSince;

      // ── Warning phase ────────────────────────────────────────────────────
      if (heldFor >= warnAt && !warningSince && heldFor < sustainMs) {
        warningSince = Date.now();
        const log = _logger();
        const handles  = process._getActiveHandles  ? process._getActiveHandles().length  : -1;
        const requests = process._getActiveRequests ? process._getActiveRequests().length : -1;
        const warn =
          `⚠ Event-loop stall WARNING p95=${p95Ms.toFixed(0)}ms ` +
          `p99=${p99Ms.toFixed(0)}ms max=${maxMs.toFixed(0)}ms ` +
          `held=${(heldFor / 1000).toFixed(0)}s handles=${handles} reqs=${requests} ` +
          `${_heapSummary()}`;
        if (log) {
          log.log([
            { message: '[ LOOP-LAG ]: ', color: ['red', 'cyan'] },
            { message: warn, color: 'yellow' }
          ]);
        } else {
          console.error('[LOOP-LAG]', warn);
        }
      }

      // ── Recycle phase ────────────────────────────────────────────────────
      if (heldFor >= sustainMs) {
        recycling = true;
        const log     = _logger();
        const handles  = process._getActiveHandles  ? process._getActiveHandles().length  : -1;
        const requests = process._getActiveRequests ? process._getActiveRequests().length : -1;
        const stack    = (new Error('event-loop-stall')).stack;
        const summary  =
          `p95=${p95Ms.toFixed(0)}ms p99=${p99Ms.toFixed(0)}ms max=${maxMs.toFixed(0)}ms ` +
          `held=${(heldFor / 1000).toFixed(0)}s handles=${handles} reqs=${requests} ` +
          `${_heapSummary()} — recycling now.`;

        if (log) {
          log.log([
            { message: '[ LOOP-LAG ]: ', color: ['red', 'cyan'] },
            { message: summary, color: 'red' }
          ]);
        } else {
          console.error('[LOOP-LAG]', summary);
        }
        try { console.error('[LOOP-LAG] stack:\n' + stack); } catch (_) {}

        _saveStateBeforeExit();

        // Give flush 500 ms then hard exit
        const t = setTimeout(() => process.exit(0), 500);
        if (t.unref) t.unref();
      }
    } else {
      // Lag cleared — reset all phase trackers
      if (highSince) {
        highSince    = 0;
        warningSince = 0;
      }
      try { histogram.reset(); } catch (_) {}
    }
  };

  const handle = setInterval(tick, checkEveryMs);
  if (handle.unref) handle.unref();
}

function getStats() {
  if (!histogram) return null;
  try {
    return {
      p50Ms:       histogram.percentile(50) / 1e6,
      p95Ms:       histogram.percentile(95) / 1e6,
      p99Ms:       histogram.percentile(99) / 1e6,
      maxMs:       histogram.max / 1e6,
      meanMs:      histogram.mean / 1e6,
      highSince:   highSince   || null,
      warningSince: warningSince || null,
      recycling
    };
  } catch (_) { return null; }
}

module.exports = { start, getStats };
