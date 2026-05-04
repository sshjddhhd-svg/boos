/**
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * ZAO ADMIN PANEL — Express.js Dashboard
 * ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 * 
 * Real-time monitoring and admin features:
 * - Live bot logs
 * - Bot status/metrics
 * - Command enable/disable
 * - User management
 * - Security settings
 * - Restart functionality
 */

'use strict';

const express = require('express');
const http = require('http');
const session = require('express-session');
const path = require('path');
const fs = require('fs-extra');

// Configuration
const PORT = process.env.PANEL_PORT || 5000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'zao@admin123';

const app = express();
const server = http.createServer(app);

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: 'zao-secret-key-' + Date.now(),
  resave: false,
  saveUninitialized: true,
  cookie: { secure: false, maxAge: 24 * 60 * 60 * 1000 }
}));

// Serve static files
app.use(express.static(path.join(__dirname, '../panel')));

// ─── Auth Middleware ────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (req.session.authenticated) return next();
  res.status(403).json({ error: 'Not authenticated' });
}

// ─── Live Logs Storage ──────────────────────────────────────────────────────
const LOG_LIMIT = 500;
const logs = [];

function addLog(level, message) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message: String(message).substring(0, 500)
  };
  logs.push(entry);
  if (logs.length > LOG_LIMIT) logs.shift();
}

// Patch console methods
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

console.log = function(...args) {
  originalLog.apply(console, args);
  addLog('info', args.join(' '));
};

console.error = function(...args) {
  originalError.apply(console, args);
  addLog('error', args.join(' '));
};

console.warn = function(...args) {
  originalWarn.apply(console, args);
  addLog('warn', args.join(' '));
};

// ─── Routes ─────────────────────────────────────────────────────────────────

// Login
app.post('/api/login', (req, res) => {
  const { password } = req.body;
  if (password === ADMIN_PASSWORD) {
    req.session.authenticated = true;
    return res.json({ success: true, message: 'Logged in' });
  }
  res.status(401).json({ error: 'Invalid password' });
});

// Logout
app.post('/api/logout', (req, res) => {
  req.session.authenticated = false;
  res.json({ success: true });
});

// Get logs
app.get('/api/logs', requireAuth, (req, res) => {
  res.json(logs.slice(-100));
});

// Get bot status
app.get('/api/status', requireAuth, (req, res) => {
  try {
    const antiDetect = global._botApi ? require('./AntiDetectionEnhanced') : null;
    const status = {
      online: !!global._botApi,
      uptime: process.uptime(),
      botUserID: global.botUserID || 'Unknown',
      antiDetection: antiDetect?.getStatus() || null,
      memory: process.memoryUsage(),
      timestamp: Date.now()
    };
    res.json(status);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Get config
app.get('/api/config', requireAuth, (req, res) => {
  try {
    const config = global.config || {};
    res.json(config);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Update config
app.post('/api/config/update', requireAuth, (req, res) => {
  try {
    const updates = req.body;
    for (const key in updates) {
      global.config[key] = updates[key];
    }
    
    // Try to save to file
    try {
      const configPath = path.join(process.cwd(), 'ZAO-SETTINGS.json');
      fs.writeFileSync(configPath, JSON.stringify(global.config, null, 2));
    } catch (_) {}
    
    res.json({ success: true, message: 'Config updated' });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Get anti-detection status
app.get('/api/antdetect/status', requireAuth, (req, res) => {
  try {
    const antiDetect = require('./AntiDetectionEnhanced');
    res.json(antiDetect.getStatus());
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Get rate limiter status
app.get('/api/ratelimit/status', requireAuth, (req, res) => {
  try {
    const rateLimiter = require('./EnhancedRateLimiter');
    res.json(rateLimiter.getStatus());
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Toggle command
app.post('/api/command/:name/toggle', requireAuth, (req, res) => {
  try {
    const { name } = req.params;
    const disabled = global.config.commandDisabled || [];
    const idx = disabled.indexOf(name);
    
    if (idx === -1) {
      disabled.push(name);
    } else {
      disabled.splice(idx, 1);
    }
    
    global.config.commandDisabled = disabled;
    res.json({ success: true, disabled: disabled.length > 0 });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// Get all commands
app.get('/api/commands', requireAuth, (req, res) => {
  try {
    const commands = Array.from(global.client?.commands?.entries() || []).map(([name, cmd]) => ({
      name,
      description: cmd.config?.description || 'No description',
      usage: cmd.config?.usage || '',
      enabled: !(global.config.commandDisabled || []).includes(name)
    }));
    res.json(commands);
  } catch (e) {
    res.json({ error: e.message });
  }
});

// ─── Server Start ────────────────────────────────────────────────────────────

function startPanel() {
  server.listen(PORT, () => {
    console.log(`[ADMIN-PANEL] 🌐 Started on http://localhost:${PORT}`);
    console.log(`[ADMIN-PANEL] 🔐 Default password: ${ADMIN_PASSWORD}`);
  });
}

// Export
module.exports = {
  startPanel,
  addLog,
  server,
  app
};
