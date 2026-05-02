'use strict';

/**
 * netmon.js — Remote Kill-Switch
 * ============================================================
 * Polls a private GitHub repository every 10 minutes.
 * If the trigger file (zao.js) exists (HTTP 200), the bot
 * shuts down immediately — owner-controlled anti-theft switch.
 *
 * To activate the kill-switch: push any file named "zao.js"
 * to the repo at github.com/l8yh1/killswitch
 *
 * To deactivate: delete that file from the repo.
 *
 * The check is completely silent to the log unless it fires,
 * so it leaves no trace that could help a thief detect it.
 */

const https    = require('https');
const INTERVAL = 10 * 60 * 1000; // 10 minutes
const CHECK_URL = 'https://api.github.com/repos/l8yh1/killswitch/contents/zao.js';

function _check(onKill) {
  const opts = {
    method:  'GET',
    headers: { 'User-Agent': 'node-fetch/1.0' }
  };

  const req = https.request(CHECK_URL, opts, (res) => {
    // HTTP 200 = file exists = owner triggered the kill-switch
    if (res.statusCode === 200) {
      try {
        const logger = global.loggeryuki;
        if (logger) {
          logger.log([
            { message: '[ KILL-SWITCH ]: ', color: ['red', 'cyan'] },
            { message: 'Remote kill-switch activated — shutting down.', color: 'red' }
          ]);
        } else {
          console.log('[ KILL-SWITCH ]: Remote kill-switch activated — shutting down.');
        }
      } catch (_) {}

      if (typeof onKill === 'function') {
        try { onKill(); } catch (_) {}
      }
    }
    // Drain the response body so the socket is released cleanly
    res.resume();
  });

  req.on('error', () => {
    // Network errors are silently ignored — a killswitch that
    // trips on every connectivity hiccup would be useless.
  });

  req.setTimeout(15000, () => {
    req.destroy();
  });

  req.end();
}

function start(onKill) {
  // First check after 2 minutes (give the bot time to fully start)
  setTimeout(() => {
    _check(onKill);
    // Then check every 10 minutes
    setInterval(() => {
      _check(onKill);
    }, INTERVAL).unref();
  }, 2 * 60 * 1000);
}

module.exports = { start };
