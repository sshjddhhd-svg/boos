/**
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * ZAO WATCHDOG & RESTART SYSTEM
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * 
 * Monitors the bot process and automatically restarts on crash
 * with exponential backoff and maximum restart caps.
 * 
 * Features:
 * - Max restart limit (prevent infinite crash loops)
 * - Exponential backoff (increases delay between restarts)
 * - Stability reset (counter resets after stable uptime)
 * - Clean shutdown detection (exit code 0)
 * - Detailed logging
 */

'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// ─── Configuration ────────────────────────────────────────────────────────────

const MAX_RESTARTS          = 20;           // Maximum restart attempts
const BASE_DELAY_MS         = 3000;         // Initial restart delay
const MAX_DELAY_MS          = 10 * 60 * 1000; // 10 minutes maximum
const RESET_AFTER_MS        = 15 * 60 * 1000; // 15 min stable = reset counter
const BACKOFF_MULTIPLIER    = 1.6;          // Exponential backoff factor
const LOG_FILE              = path.join(__dirname, '..', 'watchdog-restarts.log');

// ─── State Tracking ───────────────────────────────────────────────────────────

let restartCount    = 0;
let currentDelay    = BASE_DELAY_MS;
let stableTimer     = null;
let lastLogTime     = 0;

// ─── Logging ──────────────────────────────────────────────────────────────────

function log(level, msg) {
  const timestamp = new Date().toISOString();
  const logMsg = `[${timestamp}] [${level.toUpperCase()}] ${msg}`;
  
  console.log(logMsg);
  
  // Write to file
  try {
    fs.appendFileSync(LOG_FILE, logMsg + '\n');
  } catch (_) {}
}

function info(msg) { log('info', msg); }
function warn(msg) { log('warn', msg); }
function err(msg)  { log('error', msg); }

// ─── Counter Management ───────────────────────────────────────────────────────

function resetCounters() {
  restartCount = 0;
  currentDelay = BASE_DELAY_MS;
  info(`Restart counters reset (stable uptime reached)`);
}

function incrementRestart() {
  restartCount++;
  currentDelay = Math.min(
    currentDelay * BACKOFF_MULTIPLIER,
    MAX_DELAY_MS
  );
}

// ─── Main Watchdog Loop ───────────────────────────────────────────────────────

function startProject() {
  info(`Starting ZAO Bot (attempt ${restartCount + 1}/${MAX_RESTARTS})...`);
  
  const child = spawn('node', ['ZAO.js'], {
    cwd: __dirname.replace('includes', ''),
    stdio: 'inherit',
    shell: true
  });

  // Monitor for stable uptime
  if (stableTimer) clearTimeout(stableTimer);
  stableTimer = setTimeout(() => {
    if (restartCount > 0) {
      info(`🟢 Bot has been stable for ${Math.round(RESET_AFTER_MS / 60000)} minutes — resetting restart counter`);
      resetCounters();
    }
  }, RESET_AFTER_MS);

  child.on('close', (code) => {
    if (stableTimer) clearTimeout(stableTimer);

    // Exit code 0 = clean shutdown (e.g., /restart command)
    if (code === 0) {
      info(`🔵 Bot stopped cleanly (code 0). Restarting immediately...`);
      resetCounters();
      setTimeout(() => startProject(), 3000);
      return;
    }

    // Crash detected
    incrementRestart();

    if (restartCount > MAX_RESTARTS) {
      err(
        `Bot has crashed ${restartCount} times. MAX_RESTARTS (${MAX_RESTARTS}) exceeded.\n` +
        `Watchdog is stopping to prevent infinite crash loop.\n` +
        `Please check the logs and fix the issue manually.`
      );
      process.exit(1);
    }

    const delaySeconds = Math.round(currentDelay / 1000);
    warn(
      `🔴 Bot crashed (exit code: ${code}). ` +
      `Restart attempt ${restartCount}/${MAX_RESTARTS} ` +
      `in ${delaySeconds} seconds...`
    );

    setTimeout(() => startProject(), currentDelay);
  });

  child.on('error', (err) => {
    err(`Failed to start bot process: ${err.message}`);
  });
}

// ─── Initialization ───────────────────────────────────────────────────────────

info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
info(`🤖 ZAO BOT WATCHDOG v2.0`);
info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
info(`Max restarts: ${MAX_RESTARTS}`);
info(`Initial delay: ${BASE_DELAY_MS}ms`);
info(`Max delay: ${Math.round(MAX_DELAY_MS / 60000)}min`);
info(`Backoff multiplier: ${BACKOFF_MULTIPLIER}x`);
info(`Stability reset: ${Math.round(RESET_AFTER_MS / 60000)}min uptime`);
info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);

// Start the bot
startProject();
