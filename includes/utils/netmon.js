'use strict';

// [SECURITY FIX] — Remote killswitch removed.
// The original file polled api.github.com/repos/l8yh1/killswitch/contents/zao.js
// every 10 minutes and called process.exit(0) if the file existed (HTTP 200),
// giving a third-party full remote control over this process.
// Replaced with a harmless no-op so existing require() calls don't throw.

function start(_onKill) {
  // intentionally empty — killswitch disabled
}

module.exports = { start };
