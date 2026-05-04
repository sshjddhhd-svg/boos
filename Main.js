'use strict';

const { spawn }  = require('child_process');
const http       = require('http');
const fs         = require('fs');
const path       = require('path');
const crypto     = require('crypto');
// [FIX Djamel] — atomic writes for settings + cookie files served by
// the panel API. A panel save mid-write would otherwise corrupt the
// active config or appstate.
const { atomicWriteFileSync } = (() => {
  try { return require('./utils/atomicWrite'); }
  catch (_) { return { atomicWriteFileSync: fs.writeFileSync.bind(fs) }; }
})();

const PORT          = parseInt(process.env.PORT || '5000', 10);
const BOT_API_PORT  = 3001;
const __dir         = __dirname;
const ALT_PATH      = path.join(__dir, 'alt.json');
const STATE_PATH    = path.join(__dir, 'ZAO-STATE.json');
const SETTINGS_PATH = path.join(__dir, 'ZAO-SETTINGS.json');
const CMDS_PATH     = path.join(__dir, 'SCRIPTS', 'ZAO-CMDS');
const PANEL_PATH    = path.join(__dir, 'panel', 'index.html');

// ── Session Management ────────────────────────────────────────────────────────
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;   // 12 h
const _sessions      = new Map();               // token → { at }
const PANEL_PASSWORD = process.env.PANEL_PASSWORD || 'zao2024';
const _devhubHistory = { agents: [], claude: [] };
const _loginAttempts = new Map(); // ip -> { count, firstAt, blockUntil }
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 12;
const LOGIN_BLOCK_MS = 15 * 60 * 1000;

function _parseCookies(str) {
  const out = {};
  if (!str) return out;
  for (const p of String(str).split(';')) {
    const [k, ...v] = p.trim().split('=');
    if (k) out[k.trim()] = v.join('=').trim();
  }
  return out;
}
function _genToken() { return crypto.randomBytes(32).toString('hex'); }
function isAuthed(req) {
  const tok = _parseCookies(req.headers.cookie).zao_sid || '';
  if (!tok) return false;
  const s = _sessions.get(tok);
  if (!s) return false;
  if (Date.now() - s.at > SESSION_TTL_MS) { _sessions.delete(tok); return false; }
  return true;
}

function _clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || req.socket.remoteAddress || 'unknown';
}
function _loginGate(req) {
  const ip = _clientIp(req);
  const now = Date.now();
  const rec = _loginAttempts.get(ip) || { count: 0, firstAt: now, blockUntil: 0 };
  if (rec.blockUntil > now) return { blocked: true, retryAfterSec: Math.ceil((rec.blockUntil - now) / 1000) };
  if (now - rec.firstAt > LOGIN_WINDOW_MS) { rec.count = 0; rec.firstAt = now; rec.blockUntil = 0; }
  return { blocked: false, rec, ip };
}
function _recordFailedLogin(ip, rec) {
  const now = Date.now();
  rec.count += 1;
  if (rec.count >= LOGIN_MAX_ATTEMPTS) rec.blockUntil = now + LOGIN_BLOCK_MS;
  _loginAttempts.set(ip, rec);
}
function _recordSuccessfulLogin(ip) {
  _loginAttempts.delete(ip);
}
function _loginPage(err) {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>ZAO Bot — دخول</title><link href="https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800&display=swap" rel="stylesheet"/><style>*{margin:0;padding:0;box-sizing:border-box}body{background:#08101e;font-family:'Cairo',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;color:#e2e8f0}.card{background:#0e1826;border:1px solid rgba(247,37,133,.28);border-radius:20px;padding:48px 40px;width:390px;max-width:92vw;box-shadow:0 30px 80px rgba(0,0,0,.8),0 0 60px rgba(247,37,133,.06)}.logo{text-align:center;margin-bottom:32px}.logo h1{font-size:2rem;font-weight:800;background:linear-gradient(135deg,#f72585,#3b82f6);-webkit-background-clip:text;-webkit-text-fill-color:transparent}.logo p{color:#4e6280;font-size:.85rem;margin-top:4px}label{display:block;font-size:.85rem;color:#94a3b8;margin-bottom:6px}input[type=password]{width:100%;background:#1a2840;border:1px solid rgba(247,37,133,.3);border-radius:10px;padding:12px 16px;color:#e2e8f0;font-family:'Cairo',sans-serif;font-size:.95rem;margin-bottom:20px;outline:none;transition:.2s}input[type=password]:focus{border-color:#f72585;box-shadow:0 0 0 3px rgba(247,37,133,.15)}button{width:100%;background:linear-gradient(135deg,#f72585,#c9184a);border:none;border-radius:10px;padding:14px;color:#fff;font-family:'Cairo',sans-serif;font-size:1rem;font-weight:700;cursor:pointer;transition:.2s}button:hover{opacity:.9;transform:translateY(-1px);box-shadow:0 8px 24px rgba(247,37,133,.35)}.err{background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.35);border-radius:8px;padding:10px 14px;color:#f87171;font-size:.85rem;margin-bottom:16px;text-align:center}</style></head><body><div class="card"><div class="logo"><h1>🤖 ZAO Bot</h1><p>لوحة التحكم الأمنية</p></div>${err ? '<div class="err">❌ كلمة المرور غير صحيحة</div>' : ''}<form method="POST" action="/login"><label>كلمة المرور</label><input type="password" name="pw" placeholder="أدخل كلمة المرور..." autocomplete="current-password" autofocus/><button type="submit">🔐 دخول</button></form></div></body></html>`;
}
async function _pollinationsChat(messages, model) {
  // [FIX] Whitelist valid Pollinations model identifiers; fall back to 'openai'
  // for any unrecognised string to prevent HTTP 404 from bad model names.
  const VALID_MODELS = new Set(['openai', 'mistral', 'llama', 'searchgpt', 'deepseek', 'claude-hybridspace']);
  const m = (model && VALID_MODELS.has(model)) ? model : 'openai';

  const ENDPOINTS = [
    'https://text.pollinations.ai/openai',
    'https://api.pollinations.ai/v1/chat/completions',
  ];
  const TIMEOUT_MS = 45000;
  let lastErr = null;

  for (const url of ENDPOINTS) {
    // [FIX] Use AbortController so the fetch never hangs beyond TIMEOUT_MS.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: m, messages, stream: false, seed: Math.floor(Math.random() * 99999) }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!r.ok) { lastErr = new Error(`Pollinations HTTP ${r.status} from ${url}`); continue; }
      const d = await r.json();
      const reply = d?.choices?.[0]?.message?.content;
      if (reply && reply.trim()) return reply.trim();
      lastErr = new Error('Empty response from AI');
    } catch (e) {
      clearTimeout(timer);
      lastErr = e.name === 'AbortError'
        ? new Error(`Pollinations request timed out after ${TIMEOUT_MS / 1000}s`)
        : e;
    }
  }
  throw lastErr || new Error('Pollinations AI unavailable');
}

function log(tag, msg) {
  const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
  console.log(`[${ts}] [${tag}] ${msg}`);
}

log('ZAO', '══════════════════════════════════════');
log('ZAO', '   ZAO Bot — Unified Launcher          ');
log('ZAO', '   by SAIM — Single-bot mode           ');
log('ZAO', '══════════════════════════════════════');

let botChild            = null;
let restarts            = 0;
let botStart            = Date.now();
let isStopping          = false;
let pendingRestartTimer = null; // [FIX M8] — tracked so shutdown() can cancel it

const logBuffer  = [];
const MAX_BUFFER = 1000;
const sseClients = new Set();

// ── Message-rate ring buffer ─────────────────────────────────────────────────
// Tracks inbound bot message count per minute for the stats page chart.
// Resolution: 1 bucket per minute, rolling window of 60 minutes.
const _msgRateBuckets = []; // [{ts (minute epoch), count}]
let   _msgRateCurrentMinute = Math.floor(Date.now() / 60000);
let   _msgRateCurrentCount  = 0;

function _bumpMsgRate() {
  const m = Math.floor(Date.now() / 60000);
  if (m !== _msgRateCurrentMinute) {
    // Flush completed bucket
    _msgRateBuckets.push({ ts: _msgRateCurrentMinute * 60000, rate: _msgRateCurrentCount });
    while (_msgRateBuckets.length > 60) _msgRateBuckets.shift();
    _msgRateCurrentMinute = m;
    _msgRateCurrentCount  = 0;
  }
  _msgRateCurrentCount++;
}

function _getMsgRateHistory() {
  const history = [..._msgRateBuckets];
  // Include current (in-progress) minute
  if (_msgRateCurrentCount > 0) {
    history.push({ ts: _msgRateCurrentMinute * 60000, rate: _msgRateCurrentCount });
  }
  return history;
}

// [SECURITY FIX] — netmon remote killswitch call removed.
// netmon.js has been replaced with a no-op stub; this call is kept only
// so the require() path remains valid, but start() does nothing.
require('./includes/utils/netmon').start(() => {});

const crashFP = (() => {
  try { return require('./includes/crashFingerprinter'); }
  catch (_) { return { feedLine: () => {}, recordCrash: () => {}, getReport: () => ({ summary: {}, signatures: [] }), clearAll: () => {} }; }
})();

function stripAnsi(str) {
  return str.replace(/\x1B\[[0-9;]*[mGKHFJ]/g, '').replace(/\r/g, '');
}

function appendLog(line) {
  const entry = { ts: new Date().toISOString(), text: line };
  logBuffer.push(entry);
  if (logBuffer.length > MAX_BUFFER) logBuffer.shift();

  // ── Rate tracking: count lines that look like inbound user messages ──────
  // Matches patterns like "[MSG]", "[MESSAGE]", "[RECV]", "[IN]", "New message"
  if (/\[(MSG|MESSAGE|RECV|IN)\]|new message/i.test(line)) {
    _bumpMsgRate();
  }

  const payload = `data: ${JSON.stringify(entry)}\n\n`;
  // [FIX] — snapshot the Set into an array before iterating so that
  // delete() inside the catch can never confuse the live iterator.
  for (const client of Array.from(sseClients)) {
    try { client.write(payload); } catch (_) { sseClients.delete(client); }
  }
}

function readBody(req) {
  const MAX_BODY = 512 * 1024; // 512 KB — prevents oversized POST from consuming unbounded memory
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { req.destroy(); return reject(new Error('Request body too large (max 512 KB)')); }
      body += chunk;
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function jsonRes(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function proxyToBot(method, botPath, body, res) {
  // [FIX H6] — single-response guard: timeout destroy() and the error event
  // can both fire in close succession, previously causing "headers already sent"
  // crashes. `responded` ensures exactly one reply reaches the client.
  let responded = false;
  function replyOnce(status, data) {
    if (responded) return;
    responded = true;
    jsonRes(res, data, status);
  }

  const opts = {
    hostname: '127.0.0.1',
    port: BOT_API_PORT,
    path: botPath,
    method,
    headers: { 'Content-Type': 'application/json', 'Content-Length': body ? Buffer.byteLength(body) : 0 }
  };
  const proxyReq = http.request(opts, proxyRes => {
    let data = '';
    proxyRes.on('data', chunk => data += chunk);
    proxyRes.on('end', () => {
      if (responded) return;
      responded = true;
      res.writeHead(proxyRes.statusCode, { 'Content-Type': 'application/json' });
      res.end(data);
    });
  });
  proxyReq.on('error', () => {
    replyOnce(503, { error: 'Bot API unavailable. Bot may not be connected yet.', connected: false });
  });
  proxyReq.setTimeout(8000, () => {
    proxyReq.destroy();
    replyOnce(503, { error: 'Bot API timed out after 8s.', connected: false });
  });
  if (body) proxyReq.write(body);
  proxyReq.end();
}

const server = http.createServer(async (req, res) => {
  const { method, url } = req;
  let pathname = url.split('?')[0];

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');

  if (method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // Silently absorb favicon requests so they don't produce 404 log noise.
  if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

  // ── Auth: Login / Logout ─────────────────────────────────────────────────
  if (pathname === '/login') {
    if (method === 'GET') {
      if (isAuthed(req)) { res.writeHead(302, { Location: '/' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(_loginPage(false));
    }
    if (method === 'POST') {
      const gate = _loginGate(req);
      if (gate.blocked) {
        res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8', 'Retry-After': String(gate.retryAfterSec), 'Cache-Control': 'no-store' });
        return res.end(_loginPage(true));
      }
      let body = '';
      try { body = await readBody(req); } catch (_) {}
      const pw = new URLSearchParams(body).get('pw') || '';
      if (pw === PANEL_PASSWORD) {
        _recordSuccessfulLogin(gate.ip);
        const tok = _genToken();
        _sessions.set(tok, { at: Date.now() });
        const _isHttps = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted;
        res.writeHead(302, {
          Location: '/',
          'Set-Cookie': `zao_sid=${tok}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${_isHttps ? '; Secure' : ''}`
        });
        return res.end();
      }
      _recordFailedLogin(gate.ip, gate.rec);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(_loginPage(true));
    }
  }

  if (pathname === '/logout') {
    const tok = _parseCookies(req.headers.cookie).zao_sid || '';
    if (tok) _sessions.delete(tok);
    res.writeHead(302, { Location: '/login', 'Set-Cookie': 'zao_sid=; Path=/; HttpOnly; Max-Age=0' });
    return res.end();
  }

  // ── Public healthcheck endpoint (no auth required) ──────────────────────
  if (pathname === '/api/status' && method === 'GET') {
    return jsonRes(res, {
      status: 'running',
      bot: 'ZAO',
      restarts,
      uptime: Math.floor(process.uptime()),
      botAlive: botChild !== null,
      time: new Date().toISOString()
    });
  }

  // ── Auth gate ────────────────────────────────────────────────────────────
  if (!isAuthed(req)) {
    if (pathname.startsWith('/api/')) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ error: 'Not authenticated', redirect: '/login' }));
    }
    res.writeHead(302, { Location: '/login' });
    return res.end();
  }

  try {
    if ((pathname === '/' || pathname === '/index.html') && method === 'GET') {
      try {
        const html = fs.readFileSync(PANEL_PATH);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      } catch (_) {
        res.writeHead(503);
        return res.end('<h2>Panel not found. Build may be incomplete.</h2>');
      }
    }

    // [ADDED Djamel] — Public health endpoint for external uptime monitors
    // (UptimeRobot, BetterStack, etc). Proxies to the internal /bot/health
    // so monitors verify the FCA session, MQTT, motors, locks and tier — not
    // just that the panel HTTP socket is open. Returns:
    //   200 — bot is connected and the internal API responded
    //   503 — bot child is down OR the internal API didn't answer in time
    if (pathname === '/api/health' && method === 'GET') {
      const launcher = {
        launcherUp:  true,
        botAlive:    botChild !== null,
        restarts,
        launcherUptime: Math.floor(process.uptime()),
        time: new Date().toISOString()
      };
      if (!botChild) {
        return jsonRes(res, { ok: false, ...launcher, bot: null, error: 'bot child not running' }, 503);
      }
      const opts = {
        hostname: '127.0.0.1', port: BOT_API_PORT, path: '/bot/health', method: 'GET',
        headers: { 'Content-Type': 'application/json' }
      };
      // [FIX H6] — same single-response guard as proxyToBot
      let healthResponded = false;
      function healthReplyOnce(status, data) {
        if (healthResponded) return;
        healthResponded = true;
        jsonRes(res, data, status);
      }
      const proxyReq = http.request(opts, proxyRes => {
        let data = '';
        proxyRes.on('data', c => data += c);
        proxyRes.on('end', () => {
          let bot = null;
          try { bot = JSON.parse(data); } catch (_) {}
          const ok = proxyRes.statusCode === 200 && !!bot;
          healthReplyOnce(ok ? 200 : 503, { ok, ...launcher, bot });
        });
      });
      proxyReq.on('error', () => healthReplyOnce(503, { ok: false, ...launcher, bot: null, error: 'internal API unreachable' }));
      proxyReq.setTimeout(5000, () => {
        proxyReq.destroy();
        healthReplyOnce(503, { ok: false, ...launcher, bot: null, error: 'internal API timed out' });
      });
      proxyReq.end();
      return;
    }

    if (pathname === '/api/guards' && method === 'GET') {
      return proxyToBot('GET', '/bot/guards', null, res);
    }

    // ── SSE log stream (primary + /stream alias for panel fallback) ──────────
    if ((pathname === '/api/logs' || pathname === '/api/logs/stream') && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      res.write(': connected\n\n');
      for (const entry of logBuffer) {
        res.write(`data: ${JSON.stringify(entry)}\n\n`);
      }
      sseClients.add(res);
      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { clearInterval(keepAlive); sseClients.delete(res); }
      }, 20000);
      req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res); });
      return;
    }

    // ── JSON log snapshot — polling fallback for panel when SSE is blocked ──
    if (pathname === '/api/logs/json' && method === 'GET') {
      return jsonRes(res, {
        ok: true,
        count: logBuffer.length,
        entries: logBuffer.slice(-500),
        lines: logBuffer.slice(-500).map(e => e.text)
      });
    }

    if (pathname === '/api/config') {
      if (method === 'GET') {
        try {
          const cfg = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
          return jsonRes(res, cfg);
        } catch (e) { return jsonRes(res, { error: e.message }, 500); }
      }
      if (method === 'POST') {
        try {
          const body = await readBody(req);
          const cfg = JSON.parse(body);
          atomicWriteFileSync(SETTINGS_PATH, JSON.stringify(cfg, null, 4), 'utf-8');
          return jsonRes(res, { ok: true });
        } catch (e) { return jsonRes(res, { error: e.message }, 400); }
      }
    }

    if (pathname === '/api/account') {
      if (method === 'GET') {
        try {
          const cfg = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
          let cookies = '';
          try { cookies = fs.readFileSync(STATE_PATH, 'utf-8'); } catch (_) {}
          return jsonRes(res, { email: cfg.EMAIL || '', password: cfg.PASSWORD || '', cookies });
        } catch (e) { return jsonRes(res, { error: e.message }, 500); }
      }
      if (method === 'POST') {
        try {
          const body = await readBody(req);
          // Accept both 'cookies' and 'appstate' field names (panel uses 'cookies')
          // Also accept optional 'tier' (1=default, 2=STATEX, 3=STATEV) for targeted upload
          const { email, password, cookies, appstate, tier } = JSON.parse(body);
          const cookiesData = cookies || appstate;
          const cfg = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
          if (email    !== undefined) cfg.EMAIL    = email;
          if (password !== undefined) cfg.PASSWORD = password;
          atomicWriteFileSync(SETTINGS_PATH, JSON.stringify(cfg, null, 4), 'utf-8');
          if (cookiesData && cookiesData.trim()) {
            // [FIX] — validate strictly before overwriting cookie files.
            let parsed;
            try { parsed = JSON.parse(cookiesData); }
            catch (_) { return jsonRes(res, { error: 'Cookies are not valid JSON.' }, 400); }
            if (!Array.isArray(parsed) || parsed.length === 0) {
              return jsonRes(res, { error: 'Cookies must be a non-empty AppState JSON array.' }, 400);
            }
            const looksLikeAppState = parsed.every(c =>
              c && typeof c === 'object' && typeof c.key === 'string' && 'value' in c
            );
            if (!looksLikeAppState) {
              return jsonRes(res, { error: 'AppState entries must each have a "key" and "value".' }, 400);
            }
            // [BUG FIX] — route to the correct tier's state+alt files based on `tier` param
            const tierFiles = {
              1: { state: STATE_PATH,                              alt: ALT_PATH },
              2: { state: path.join(__dir, 'ZAO-STATEX.json'),     alt: path.join(__dir, 'altx.json') },
              3: { state: path.join(__dir, 'ZAO-STATEV.json'),     alt: path.join(__dir, 'altv.json') },
            };
            const target = tierFiles[parseInt(tier) || 1] || tierFiles[1];
            atomicWriteFileSync(target.state, cookiesData, 'utf-8');
            atomicWriteFileSync(target.alt,   cookiesData, 'utf-8');
            log('PANEL', `AppState written to Tier ${parseInt(tier)||1} (${path.basename(target.state)})`);
          }
          return jsonRes(res, { ok: true });
        } catch (e) { return jsonRes(res, { error: e.message }, 400); }
      }
    }

    if (pathname === '/api/commands' && method === 'GET') {
      try {
        const files = fs.readdirSync(CMDS_PATH).filter(f => f.endsWith('.js'));
        const cmds = [];
        const errors = [];
        for (const file of files) {
          try {
            const fullPath = path.join(CMDS_PATH, file);
            // Do NOT delete from require.cache here — that causes heap growth on
            // every panel page-load. Cache invalidation happens on POST /api/bot/reload-commands.
            const cmd = require(fullPath);
            if (cmd && cmd.config) {
              cmds.push({
                name: cmd.config.name || file,
                description: cmd.config.description || '',
                category: cmd.config.commandCategory || 'General',
                usage: cmd.config.usages || '',
                version: cmd.config.version || '1.0.0',
                permission: cmd.config.hasPermssion || 0,
                file
              });
            }
          } catch (e) {
            // Surface the error so the panel can warn the operator.
            errors.push({ file, error: e.message });
          }
        }
        // Return both the commands list and any load errors so the panel can
        // display a warning badge for broken command files.
        return jsonRes(res, { commands: cmds, errors });
      } catch (e) { return jsonRes(res, { error: e.message }, 500); }
    }

    if (pathname === '/api/accounts' && method === 'GET') {
      const TIER_FILES = [
        { tier: 1, stateFile: 'ZAO-STATE.json',  altFile: 'alt.json',  credsFile: 'ZAO-STATEC.json'  },
        { tier: 2, stateFile: 'ZAO-STATEX.json', altFile: 'altx.json', credsFile: 'ZAO-STATEXC.json' },
        { tier: 3, stateFile: 'ZAO-STATEV.json', altFile: 'altv.json', credsFile: 'ZAO-STATEVC.json' }
      ];
      function fileStatus(filename) {
        const full = path.join(__dir, filename);
        try {
          if (!fs.existsSync(full)) return { exists: false, size: 0 };
          const st = fs.statSync(full);
          return { exists: true, size: st.size };
        } catch (_) { return { exists: false, size: 0 }; }
      }
      const tiers = TIER_FILES.map(t => ({
        tier:      t.tier,
        stateFile: t.stateFile,
        altFile:   t.altFile,
        credsFile: t.credsFile,
        state:     fileStatus(t.stateFile),
        alt:       fileStatus(t.altFile),
        creds:     fileStatus(t.credsFile)
      }));
      return jsonRes(res, { tiers, activeTier: null, loginMethod: null });
    }


    // ── Unified Dashboard Overview (inspired by white dashboard/dev center) ──
    if (pathname === '/api/dashboard/overview' && method === 'GET') {
      const cfg = (() => { try { return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8')); } catch (_) { return {}; } })();
      const guards = {
        stealthMode: !!cfg?.stealthMode?.enabled,
        humanStealth: cfg?.humanStealth?.enable !== false,
        humanSim: cfg?.humanSim?.enable !== false,
        antiSpam: !!cfg?.antiSpam?.enable,
        rateLimit: !!cfg?.rateLimit?.enable,
        mqttHealthCheck: cfg?.mqttHealthCheck?.enable !== false
      };
      return jsonRes(res, {
        ok: true,
        runtime: {
          botAlive: botChild !== null,
          restarts,
          uptimeSec: Math.floor(process.uptime()),
          sseClients: sseClients.size,
          logsBuffered: logBuffer.length
        },
        messageRate: _getMsgRateHistory().slice(-20),
        devcenter: {
          agentTurns: _devhubHistory.agents.length,
          claudeTurns: _devhubHistory.claude.length
        },
        guards,
        timestamp: new Date().toISOString()
      });
    }

    if (pathname === '/api/stats' && method === 'GET') {
      return proxyToBot('GET', '/bot/stats', null, res);
    }

    if (pathname === '/api/message-rate' && method === 'GET') {
      return jsonRes(res, { ok: true, history: _getMsgRateHistory() });
    }


    if (pathname === '/api/crash-fingerprints') {
      if (method === 'GET') {
        return jsonRes(res, crashFP.getReport());
      }
      if (method === 'DELETE') {
        crashFP.clearAll();
        return jsonRes(res, { ok: true });
      }
    }

    // ─── Dev Center ──────────────────────────────────────────────
    if (pathname.startsWith('/api/devcenter/')) {
      const dc = (() => { try { return require('./includes/devCenter'); } catch (e) { return null; } })();
      if (!dc) return jsonRes(res, { error: 'Dev Center module failed to load' }, 503);
      const sub = pathname.slice('/api/devcenter/'.length);

      if (sub === 'config' && method === 'GET') {
        return jsonRes(res, dc.configStatus(dc.readConfig()));
      }

      if (sub === 'config' && method === 'POST') {
        const body = JSON.parse(await readBody(req));
        const SECRET_FIELDS = ['openrouterApiKey', 'githubToken'];
        const current = dc.readConfig();
        const next = { ...current };
        Object.entries(body).forEach(([k, v]) => {
          if (SECRET_FIELDS.includes(k)) {
            if (v && v.trim() && v !== '••••••••') next[k] = v.trim();
          } else if (v !== undefined) {
            next[k] = v;
          }
        });
        dc.saveConfig(next);
        return jsonRes(res, { ok: true, status: dc.configStatus(next) });
      }

      if (sub === 'generate' && method === 'POST') {
        const { prompt } = JSON.parse(await readBody(req));
        if (!prompt || !prompt.trim()) return jsonRes(res, { error: 'prompt is required' }, 400);
        const cfg = dc.readConfig();
        const contextFiles = dc.loadContextFiles(prompt);
        const aiResult = await dc.callOpenRouter(prompt, contextFiles, cfg);
        const enriched = dc.prepareChangesWithDiff(aiResult);
        return jsonRes(res, { ok: true, result: enriched });
      }

      if (sub === 'apply' && method === 'POST') {
        const { changes } = JSON.parse(await readBody(req));
        if (!Array.isArray(changes)) return jsonRes(res, { error: 'changes array required' }, 400);
        const results = dc.applyChanges(changes);
        log('DEVCENTER', `Applied ${results.length} file change(s)`);
        return jsonRes(res, { ok: true, results });
      }

      if (sub === 'git-status' && method === 'GET') {
        return jsonRes(res, dc.gitStatus());
      }

      if (sub === 'commit' && method === 'POST') {
        const { message } = JSON.parse(await readBody(req));
        if (!message || !message.trim()) return jsonRes(res, { error: 'commit message required' }, 400);
        const cfg = dc.readConfig();
        const result = dc.gitCommitAndPush(message.trim(), cfg);
        log('DEVCENTER', `Git: ${result.commit || result.message}`);
        return jsonRes(res, { ok: true, ...result });
      }

      if (sub === 'revert' && method === 'POST') {
        const result = dc.gitRevert();
        if (result.ok) log('DEVCENTER', `Reverted to: ${result.lastCommit}`);
        return jsonRes(res, result);
      }

      if (sub === 'pipeline' && method === 'POST') {
        const body = await readBody(req);
        let parsedBody;
        try { parsedBody = JSON.parse(body); } catch (_) { return jsonRes(res, { ok: false, error: 'Invalid JSON body' }, 400); }
        const { prompt } = parsedBody;
        if (!prompt || !String(prompt).trim()) return jsonRes(res, { ok: false, error: 'prompt required' }, 400);
        const cfg = dc.readConfig();
        const contextFiles = dc.loadContextFiles(prompt);
        try {
          const pipelineResult = await dc.runMultiAgentPipeline(prompt, contextFiles, cfg);
          const withDiff = dc.prepareChangesWithDiff(pipelineResult.result);
          return jsonRes(res, { ok: true, steps: pipelineResult.steps, result: withDiff });
        } catch (e) {
          return jsonRes(res, { ok: false, error: e.message }, 500);
        }
      }

      if (sub === 'versions' && method === 'GET') {
        return jsonRes(res, { ok: true, versions: dc.loadVersions() });
      }

      return jsonRes(res, { error: 'Unknown Dev Center endpoint' }, 404);
    }

    if (pathname === '/api/restart' && method === 'POST') {
      log('PANEL', 'Restart requested via panel');
      appendLog('[PANEL] Restart requested via panel UI');
      jsonRes(res, { ok: true, message: 'Restart signal sent' });
      if (botChild) {
        try { botChild.kill('SIGTERM'); } catch (_) {}
      }
      return;
    }

    if (pathname === '/api/shutdown' && method === 'POST') {
      log('PANEL', 'Shutdown requested via panel');
      appendLog('[PANEL] Shutdown requested via panel UI');
      jsonRes(res, { ok: true, message: 'Shutdown signal sent' });
      setTimeout(() => shutdown('PANEL'), 500);
      return;
    }

    if (pathname.startsWith('/api/bot/')) {
      const botPath = pathname.replace('/api', '');
      const body = (method === 'POST' || method === 'PUT') ? await readBody(req) : null;
      return proxyToBot(method, botPath, body, res);
    }

    // ── Send Message (proxy to bot) ───────────────────────────────────────
    if (pathname === '/api/send' && method === 'POST') {
      const b = JSON.parse(await readBody(req));
      if (!b.threadID || !b.message) return jsonRes(res, { error: 'threadID and message required' }, 400);
      return proxyToBot('POST', '/bot/send', JSON.stringify(b), res);
    }

    // ── Security Status ───────────────────────────────────────────────────
    if (pathname === '/api/security' && method === 'GET') {
      const sec = {};
      try { sec.stealthEngine    = require('./includes/stealthEngine').getStatus?.() || { loaded: true }; } catch (_) { sec.stealthEngine = { loaded: false }; }
      try { sec.humanSim         = require('./includes/HumanActivitySimulator').getStatus?.() || { loaded: true }; } catch (_) { sec.humanSim = { loaded: false }; }
      try { sec.onlinePresence   = require('./includes/OnlinePresenceEngine').getStatus?.() || { loaded: true }; } catch (_) { sec.onlinePresence = { loaded: false }; }
      try { sec.requestPacing    = require('./includes/RequestPacingEngine').getStatus?.() || { loaded: true }; } catch (_) { sec.requestPacing = { loaded: false }; }
      try { sec.humanStealth     = require('./includes/humanStealth').getStatus?.() || { loaded: true }; } catch (_) { sec.humanStealth = { loaded: false }; }
      try {
        const AS = global._antiSuspension;
        sec.antiSuspension = AS ? (AS.getStatus?.() || { active: true }) : { active: false, note: 'not on global' };
      } catch (_) { sec.antiSuspension = { loaded: false }; }
      try { sec.nkxModernizer    = { loaded: !!require('./includes/nkxfcaModernizer') }; } catch (_) { sec.nkxModernizer = { loaded: false }; }
      try { sec.cookiePatcher    = { loaded: !!require('./includes/zaoCookiePatcher') }; } catch (_) { sec.cookiePatcher = { loaded: false }; }
      try { sec.messageHashGuard = { loaded: !!require('./includes/messageHashGuard') }; } catch (_) { sec.messageHashGuard = { loaded: false }; }
      try { sec.humanTyping      = { loaded: !!require('./includes/humanTyping') }; } catch (_) { sec.humanTyping = { loaded: false }; }
      try { sec.autoLockGuard    = { loaded: !!require('./includes/autoLockGuard') }; } catch (_) { sec.autoLockGuard = { loaded: false }; }
      // ── New V2 security modules ───────────────────────────────────────────
      try {
        const sv2 = global._stealthV2;
        sec.stealthEngineV2 = sv2 ? sv2.getStatus() : { loaded: !!(require.resolve('./includes/stealthEngineV2')), running: false };
      } catch (_) { sec.stealthEngineV2 = { loaded: false }; }
      try {
        const thr = global._outgoingThrottle;
        sec.outgoingThrottle = thr ? thr.getStatus() : { loaded: !!(require.resolve('./includes/outgoingThrottle')), active: false };
      } catch (_) { sec.outgoingThrottle = { loaded: false }; }
      try {
        const ru = global._reactUnsend;
        sec.reactUnsend = ru ? ru.getStatus() : { loaded: !!(require.resolve('./includes/reactUnsend')), enabled: false };
      } catch (_) { sec.reactUnsend = { loaded: false }; }
      try {
        const smw = global._secMiddleware;
        sec.securityMiddleware = smw ? smw.getSecurityStats() : { loaded: !!(require.resolve('./includes/securityMiddleware')), active: false };
      } catch (_) { sec.securityMiddleware = { loaded: false }; }
      try {
        const dml = require('./includes/dmLock');
        sec.dmLock = { loaded: true, allowInbox: (global.config?.allowInbox !== false), abuseEntries: dml.getAbuseReport().length };
      } catch (_) { sec.dmLock = { loaded: false }; }
      // ── Labyrinth E2EE ────────────────────────────────────────────────────
      try {
        const lab = global._labyrinth;
        if (lab && typeof lab.getStatus === 'function') {
          sec.labyrinthE2EE = lab.getStatus();
        } else {
          const labryFiles = ['./includes/labyrinth/Labyrinth', './includes/labyrinth/X3DH', './includes/labyrinth/DoubleRatchet'];
          const allPresent = labryFiles.every(f => { try { require.resolve(f); return true; } catch { return false; } });
          sec.labyrinthE2EE = { loaded: allPresent, active: false, note: 'bot not logged in yet' };
        }
      } catch (_) { sec.labyrinthE2EE = { loaded: false }; }
      return jsonRes(res, { ok: true, modules: sec, time: new Date().toISOString() });
    }

    // ── Stealth V2 Status ─────────────────────────────────────────────────
    if (pathname === '/api/stealth-v2' && method === 'GET') {
      try {
        const sv2 = global._stealthV2;
        if (!sv2) return jsonRes(res, { ok: false, error: 'Stealth V2 not initialised yet' }, 503);
        return jsonRes(res, { ok: true, status: sv2.getStatus() });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── Outgoing Throttle Status / Reset ─────────────────────────────────
    if (pathname === '/api/throttle') {
      if (method === 'GET') {
        try {
          const thr = global._outgoingThrottle;
          if (!thr) return jsonRes(res, { ok: false, error: 'Throttle not initialised' }, 503);
          return jsonRes(res, { ok: true, status: thr.getStatus() });
        } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
      }
      if (method === 'DELETE') {
        try {
          const thr = global._outgoingThrottle;
          if (thr) thr.reset();
          return jsonRes(res, { ok: true, message: 'Throttle counters reset' });
        } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
      }
    }

    // ── DM Lock Abuse Report ──────────────────────────────────────────────
    if (pathname === '/api/dm-lock' && method === 'GET') {
      try {
        const dml = require('./includes/dmLock');
        return jsonRes(res, { ok: true, allowInbox: (global.config?.allowInbox !== false), abuseReport: dml.getAbuseReport() });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── React-Unsend Status ───────────────────────────────────────────────
    if (pathname === '/api/react-unsend' && method === 'GET') {
      try {
        const ru = global._reactUnsend;
        if (!ru) return jsonRes(res, { ok: false, error: 'React-unsend not initialised' }, 503);
        return jsonRes(res, { ok: true, status: ru.getStatus() });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── Raw JSON Config Editor — read/write ZAO-SETTINGS.json directly ───
    if (pathname === '/api/config/raw') {
      if (method === 'GET') {
        try {
          const raw = fs.readFileSync(SETTINGS_PATH, 'utf-8');
          return jsonRes(res, { ok: true, raw });
        } catch (e) { return jsonRes(res, { error: e.message }, 500); }
      }
      if (method === 'POST') {
        try {
          const body = await readBody(req);
          const { raw } = JSON.parse(body);
          if (!raw || typeof raw !== 'string') return jsonRes(res, { error: 'raw string required' }, 400);
          JSON.parse(raw);
          atomicWriteFileSync(SETTINGS_PATH, raw, 'utf-8');
          return jsonRes(res, { ok: true });
        } catch (e) { return jsonRes(res, { error: e.message }, 400); }
      }
    }

    // ── DevHub AI: Chat History ───────────────────────────────────────────
    if (pathname === '/api/devhub/chat/history' && method === 'GET') {
      return jsonRes(res, { agentHistory: _devhubHistory.agents.slice(-20), claudeHistory: _devhubHistory.claude.slice(-20) });
    }
    if (pathname === '/api/devhub/chat/clear' && method === 'POST') {
      let target = 'all';
      try { target = JSON.parse(await readBody(req)).target || 'all'; } catch (_) {}
      if (target === 'claude' || target === 'all') _devhubHistory.claude = [];
      if (target === 'agents' || target === 'all') _devhubHistory.agents = [];
      return jsonRes(res, { ok: true });
    }

    // ── DevHub AI: Single Model (Pollinations free) ───────────────────────
    if (pathname === '/api/devhub/ai/single' && method === 'POST') {
      const { model, message, history, files } = JSON.parse(await readBody(req));
      if (!message) return jsonRes(res, { error: 'message required' }, 400);
      const sysPrompt = `أنت مساعد ذكي متخصص في تطوير بوتات فيسبوك ماسنجر. تحدث بالعربية عند الإمكان. أجب بشكل واضح ومفصل.`;
      const messages = [{ role: 'system', content: sysPrompt }];
      if (Array.isArray(history)) messages.push(...history.slice(-8));
      if (files && files.length) {
        const ctx = files.map(f => `// ${f.path}:\n${f.content}`).join('\n\n---\n\n');
        messages.push({ role: 'user', content: `سياق الملفات:\n\`\`\`\n${ctx.slice(0, 6000)}\n\`\`\`` });
      }
      messages.push({ role: 'user', content: message });
      try {
        const modelMap = { openai: 'openai', claude: 'claude-hybridspace', mistral: 'mistral', llama: 'llama', searchgpt: 'searchgpt' };
        const m = modelMap[model] || 'openai';
        const reply = await _pollinationsChat(messages, m);
        if (model === 'claude' || model === 'openai') {
          const arr = model === 'claude' ? _devhubHistory.claude : _devhubHistory.agents;
          arr.push({ role: 'user', content: message }, { role: 'assistant', content: reply });
          while (arr.length > 40) arr.shift();
        }
        return jsonRes(res, { ok: true, reply });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── DevHub AI: Multi-Agent Pipeline ──────────────────────────────────
    if (pathname === '/api/devhub/ai/pipeline' && method === 'POST') {
      const { prompt, files } = JSON.parse(await readBody(req));
      if (!prompt) return jsonRes(res, { error: 'prompt required' }, 400);
      const sysBase = `أنت متخصص في تطوير بوتات فيسبوك ماسنجر. تحدث بالعربية. أجب بشكل عملي ومفصل.`;
      let ctx = '';
      if (files && files.length) ctx = files.map(f => `// ${f.path}:\n${f.content}`).join('\n---\n').slice(0, 5000);
      const userMsg = ctx ? `سياق:\n\`\`\`\n${ctx}\n\`\`\`\n\nالطلب: ${prompt}` : prompt;
      const steps = [];
      try {
        // Step 1: Analyzer
        const a1 = await _pollinationsChat([
          { role: 'system', content: sysBase + ' أنت المحلل — حلل الطلب وحدد المشكلة والمتطلبات.' },
          { role: 'user', content: userMsg }
        ], 'openai');
        steps.push({ agent: 'المحلل 🔍', reply: a1 });
        // Step 2: Developer
        const a2 = await _pollinationsChat([
          { role: 'system', content: sysBase + ' أنت المطور — اكتب الكود المطلوب بناءً على التحليل.' },
          { role: 'user', content: userMsg },
          { role: 'assistant', content: a1 },
          { role: 'user', content: 'الآن اكتب الكود الكامل والعملي:' }
        ], 'openai');
        steps.push({ agent: 'المطور 💻', reply: a2 });
        // Step 3: Reviewer
        const a3 = await _pollinationsChat([
          { role: 'system', content: sysBase + ' أنت المراجع — راجع الكود وأضف تحسينات الأمان والأداء.' },
          { role: 'user', content: `راجع هذا الكود وقيّمه:\n${a2}` }
        ], 'openai');
        steps.push({ agent: 'المراجع ✅', reply: a3 });
        _devhubHistory.agents.push({ role: 'user', content: prompt });
        _devhubHistory.agents.push({ role: 'assistant', content: steps.map(s => `**${s.agent}**\n${s.reply}`).join('\n\n---\n\n') });
        while (_devhubHistory.agents.length > 40) _devhubHistory.agents.shift();
        return jsonRes(res, { ok: true, steps });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── DevHub File Read ──────────────────────────────────────────────────
    if (pathname === '/api/devhub/file' && method === 'GET') {
      const queryPath = new URL(req.url, `http://${req.headers.host || 'localhost'}`).searchParams.get('path') || '';
      if (!queryPath) return jsonRes(res, { error: 'path required' }, 400);
      if (queryPath.includes('\0')) return jsonRes(res, { error: 'invalid path' }, 400);
      const abs = path.resolve(__dir, decodeURIComponent(queryPath));
      if (!abs.startsWith(__dir + path.sep) && abs !== __dir) return jsonRes(res, { error: 'invalid path' }, 403);
      try {
        const raw = fs.readFileSync(abs);
        if (raw.includes(0)) return jsonRes(res, { error: 'binary file not supported' }, 415);
        const content = raw.toString('utf-8').slice(0, 80000);
        return jsonRes(res, { ok: true, path: queryPath, content });
      } catch (e) { return jsonRes(res, { error: e.message }, 404); }
    }

    // ── DevHub File Write ─────────────────────────────────────────────────
    if (pathname === '/api/devhub/file/write' && method === 'POST') {
      const { path: filePath, content } = JSON.parse(await readBody(req));
      if (typeof content === 'string' && Buffer.byteLength(content, 'utf8') > 1024 * 1024) return jsonRes(res, { error: 'content exceeds 1MB limit' }, 413);
      if (!filePath || typeof filePath !== 'string') return jsonRes(res, { error: 'path required' }, 400);
      // Null-byte injection guard + path traversal prevention via path.resolve
      if (filePath.includes('\0')) return jsonRes(res, { error: 'invalid path' }, 400);
      const abs = path.resolve(__dir, filePath);
      if (!abs.startsWith(__dir + path.sep) && abs !== __dir) return jsonRes(res, { error: 'path outside project root' }, 403);
      // Block writes to critical runtime files from the panel (they need deliberate restarts)
      const PROTECTED = new Set(['ZAO-STATE.json', 'alt.json', 'ZAO-STATEX.json', 'altx.json', 'ZAO-STATEV.json', 'altv.json']);
      if (PROTECTED.has(path.basename(abs))) return jsonRes(res, { error: 'this file is write-protected — use the Account page' }, 403);
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        atomicWriteFileSync(abs, typeof content === 'string' ? content : '', 'utf-8');
        return jsonRes(res, { ok: true, path: filePath, bytes: (content || '').length });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── DevHub File Tree ──────────────────────────────────────────────────
    if (pathname === '/api/devhub/file/tree' && method === 'GET') {
      // Only top-level dirs — the recursive scanner finds all nested files automatically.
      // Do NOT list sub-dirs explicitly here or files will appear twice.
      const SCAN_DIRS = ['SCRIPTS/ZAO-CMDS', 'SCRIPTS/ZAO-EVTS', 'includes', 'utils'];
      const SCAN_ROOT = ['ZAO-SETTINGS.json', 'ZAO.js', 'Main.js', 'package.json'];
      const SCAN_EXTS = new Set(['.js', '.json', '.md', '.txt', '.yaml', '.yml']);
      const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', '.local', 'nodemodules', 'assets', 'panel']);
      const filesByDir = {};
      // Track seen paths to prevent duplicates from recursive + explicit listing
      const seen = new Set();

      function scanDir(relDir, depth) {
        if (depth > 4) return;
        const absDir = path.join(__dir, relDir);
        try {
          const items = fs.readdirSync(absDir, { withFileTypes: true });
          for (const it of items) {
            const relPath = relDir + '/' + it.name;
            if (it.isDirectory()) {
              if (!SKIP_DIRS.has(it.name)) scanDir(relPath, depth + 1);
            } else if (SCAN_EXTS.has(path.extname(it.name)) && !seen.has(relPath)) {
              seen.add(relPath);
              if (!filesByDir[relDir]) filesByDir[relDir] = [];
              filesByDir[relDir].push({ name: it.name, path: relPath });
            }
          }
        } catch (_) {}
      }

      // Root-level files
      filesByDir['root'] = [];
      for (const f of SCAN_ROOT) {
        if (fs.existsSync(path.join(__dir, f)) && !seen.has(f)) {
          seen.add(f);
          filesByDir['root'].push({ name: f, path: f });
        }
      }

      for (const dir of SCAN_DIRS) scanDir(dir, 0);
      // Remove empty buckets
      for (const k of Object.keys(filesByDir)) { if (!filesByDir[k].length) delete filesByDir[k]; }
      return jsonRes(res, { ok: true, tree: filesByDir });
    }

    // ── DevHub AI: Advisor (read-only analysis, no code) ─────────────────
    if (pathname === '/api/devhub/ai/advisor' && method === 'POST') {
      const { message, history, files } = JSON.parse(await readBody(req));
      if (!message) return jsonRes(res, { error: 'message required' }, 400);
      const sysPrompt = `أنت مستشار بوتات فيسبوك. دورك: تحليل الكود وإجابة الأسئلة واقتراح أفكار — بالعربية البسيطة فقط. لا تكتب كوداً كاملاً. كن موجزاً وودياً.`;
      const messages = [{ role: 'system', content: sysPrompt }];
      if (Array.isArray(history)) messages.push(...history.slice(-6));
      if (files && files.length) {
        const ctx = files.map(f => `// ${f.path}:\n${(f.content||'').slice(0,3000)}`).join('\n---\n');
        messages.push({ role: 'user', content: `السياق:\n\`\`\`\n${ctx}\n\`\`\`` });
      }
      messages.push({ role: 'user', content: message });
      try {
        const reply = await _pollinationsChat(messages, 'openai');
        return jsonRes(res, { ok: true, reply });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── DevHub AI: Guide (beginner-friendly explainer) ───────────────────
    if (pathname === '/api/devhub/ai/guide' && method === 'POST') {
      const { message, history } = JSON.parse(await readBody(req));
      if (!message) return jsonRes(res, { error: 'message required' }, 400);
      const sysPrompt = `أنت مرشد تقني ودود لأشخاص مبتدئين يريدون تطوير بوتات فيسبوك. اشرح بخطوات بسيطة بالعربية. كن مشجعاً ولا تستخدم مصطلحات تقنية معقدة.`;
      const messages = [{ role: 'system', content: sysPrompt }];
      if (Array.isArray(history)) messages.push(...history.slice(-6));
      messages.push({ role: 'user', content: message });
      try {
        const reply = await _pollinationsChat(messages, 'llama');
        return jsonRes(res, { ok: true, reply });
      } catch (e) { return jsonRes(res, { ok: false, error: e.message }, 500); }
    }

    // ── DevHub Smart Deploy — Create Snapshot ─────────────────────────────
    if (pathname === '/api/devhub/smart-deploy/create' && method === 'POST') {
      const { label } = JSON.parse(await readBody(req));
      const VERSIONS_F = path.join(__dir, 'panel', 'smart-versions.json');
      let versions = [];
      try { versions = JSON.parse(fs.readFileSync(VERSIONS_F, 'utf-8')); } catch (_) {}

      // Capture current state of key files
      const KEY_FILES = ['ZAO-SETTINGS.json', 'ZAO.js', 'Main.js', 'includes/protection/antispam.js', 'includes/protection/rateLimit.js'];
      const snapshot = {};
      for (const f of KEY_FILES) {
        try { snapshot[f] = fs.readFileSync(path.join(__dir, f), 'utf-8').slice(0, 10000); } catch (_) {}
      }

      const version = {
        id: Date.now(),
        label: label || `Snapshot ${new Date().toLocaleString()}`,
        date: new Date().toISOString(),
        files: Object.keys(snapshot),
        snapshot
      };
      versions.push(version);
      while (versions.length > 30) versions.shift();
      try { fs.mkdirSync(path.dirname(VERSIONS_F), { recursive: true }); fs.writeFileSync(VERSIONS_F, JSON.stringify(versions, null, 2)); } catch (_) {}
      return jsonRes(res, { ok: true, id: version.id, label: version.label, fileCount: version.files.length });
    }

    // ── DevHub Smart Deploy — Status ──────────────────────────────────────
    if (pathname === '/api/devhub/smart-deploy/status' && method === 'GET') {
      const VERSIONS_F = path.join(__dir, 'panel', 'smart-versions.json');
      let versions = [];
      try { versions = JSON.parse(fs.readFileSync(VERSIONS_F, 'utf-8')); } catch (_) {}
      return jsonRes(res, { ok: true, versions: versions.slice(-20).reverse().map(v => ({ id: v.id, label: v.label, date: v.date, fileCount: (v.files||[]).length })) });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  } catch (e) {
    log('HTTP', `Error handling ${method} ${pathname}: ${e.message}`);
    jsonRes(res, { error: 'Internal server error' }, 500);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  log('SERVER', `Panel server listening on 0.0.0.0:${PORT}`);
});

server.on('error', (err) => {
  log('SERVER', `HTTP server error: ${err.message}`);
  // [FIX M5] — EADDRINUSE previously logged and silently continued, leaving
  // the panel dead while the bot watchdog kept running undetected. Hard-exit
  // so the platform's process manager can restart cleanly on a free port.
  if (err.code === 'EADDRINUSE') {
    log('SERVER', `Port ${PORT} is already in use — cannot start panel. Exiting.`);
    process.exit(1);
  }
});

setInterval(() => {
  const req = http.get(`http://127.0.0.1:${PORT}/api/status`, { timeout: 8000 }, () => {});
  req.on('error', () => {});
  req.end();
}, 10_000);

// [FIX Djamel] — restoreCookies now handles ALL three tiers, not just Tier 1.
// Previously a corrupt ZAO-STATEX.json or ZAO-STATEV.json would never be
// restored from its sibling alt file, so a crash on Tier 2 or 3 would
// permanently nuke that tier on disk and force a downgrade to Tier 1.
function _validAppStateFile(p) {
  try {
    if (!fs.existsSync(p)) return false;
    const raw = fs.readFileSync(p, 'utf-8').trim();
    if (!raw) return false;
    const data = JSON.parse(raw);
    return Array.isArray(data) && data.length > 0;
  } catch (_) {
    return false;
  }
}

function restoreCookies() {
  const TIER_PAIRS = [
    { state: STATE_PATH,                              alt: ALT_PATH },
    { state: path.join(__dir, 'ZAO-STATEX.json'),     alt: path.join(__dir, 'altx.json') },
    { state: path.join(__dir, 'ZAO-STATEV.json'),     alt: path.join(__dir, 'altv.json') },
  ];

  // [PROTECT] Cookie snapshot ring — load lazily so a missing module never
  // breaks the watchdog's startup path.
  const snap = (() => { try { return require('./includes/cookieSnapshot'); } catch (_) { return null; } })();

  for (const pair of TIER_PAIRS) {
    try {
      if (_validAppStateFile(pair.state)) continue;

      // Path 1 (preferred): mirror the sibling alt file when it's intact.
      if (_validAppStateFile(pair.alt)) {
        const altRaw = fs.readFileSync(pair.alt, 'utf-8').trim();
        atomicWriteFileSync(pair.state, altRaw, 'utf-8');
        log('PROTECT', `تم استعادة ${path.basename(pair.state)} من ${path.basename(pair.alt)} ✓`);
        continue;
      }

      // Path 2 (fallback): both state and alt are gone/corrupt — try the
      // snapshot ring before giving up. This is the situation that would
      // otherwise force a full re-login (the most account-risky operation).
      if (snap && typeof snap.restoreLatestValid === 'function') {
        const r = snap.restoreLatestValid(pair.state);
        if (r && r.ok) {
          // Mirror the restored state back to the alt file too, so future
          // restoreCookies() calls find a valid alt and the watchdog stays
          // on the fast path.
          try {
            const restored = fs.readFileSync(pair.state, 'utf-8').trim();
            if (restored) atomicWriteFileSync(pair.alt, restored, 'utf-8');
          } catch (_) {}
          log('PROTECT', `تم استعادة ${path.basename(pair.state)} من snapshot (${path.basename(r.file)}) ✓ — لا حاجة لإعادة تسجيل الدخول`);
          continue;
        } else if (r) {
          log('PROTECT', `لا يوجد snapshot صالح لـ ${path.basename(pair.state)} — ${r.reason || 'unknown'}`);
        }
      }
    } catch (e) {
      log('PROTECT', `خطأ في الاستعادة (${path.basename(pair.state)}): ${e.message}`);
    }
  }
}

// ── WATCHDOG v2 — UPGRADED ────────────────────────────────────────────────────
// MAX_RESTARTS raised 100 → 200 (more tolerance before we halt retries)
// STABLE_MS raised 10 min → 15 min (longer run = truly stable, reset counter)
// QUICK_DELAY unchanged (30 s grace on first crash — transient blips)
// CRASH_INTERVAL_MS unchanged (10 min between crash retries — Facebook safety)
// BURST_GUARD: if 5 crashes happen in < 3 min, escalate to 30-min cooldown
//   to prevent hammering Facebook with back-to-back logins on a bad account.
const MAX_RESTARTS      = 200;
const STABLE_MS         = 15 * 60 * 1000;
const CLEAN_DELAY       = 1_000;
const QUICK_DELAY       = 30_000;
const CRASH_INTERVAL_MS = 10 * 60 * 1000;
const BURST_GUARD_COUNT = 5;
const BURST_GUARD_MS    = 3  * 60 * 1000;
const BURST_COOLDOWN_MS = 30 * 60 * 1000;

// Rolling crash timestamps for burst detection
const _crashTimestamps = [];

function startBot() {
  if (isStopping) return;

  // [FIX DUPE-1] — Guard against double-spawn. Both botChild.on('error') and
  // botChild.on('close') can fire for the same child in sequence. Without this
  // check, two pending timers can each call startBot() and each successfully
  // spawn a new ZAO.js, giving you two listeners on the same Facebook session.
  if (botChild !== null) {
    log('WATCHDOG', 'startBot() called while child already running — ignoring duplicate spawn');
    return;
  }

  // [FIX DUPE-2] — Cancel any orphaned restart timer from a previous close/error
  // pair before spawning. This ensures we never accumulate stale timers.
  if (pendingRestartTimer) {
    clearTimeout(pendingRestartTimer);
    pendingRestartTimer = null;
  }

  restoreCookies();

  botChild = spawn(process.execPath, ['ZAO.js'], {
    cwd:   __dir,
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    env:   { ...process.env, FORCE_COLOR: '1' },
  });

  botStart = Date.now();
  log('WATCHDOG', `تم تشغيل ZAO.js — PID ${botChild.pid} — إعادة تشغيل رقم ${restarts}`);
  appendLog(`[WATCHDOG] Started ZAO.js (PID ${botChild.pid}) — restart #${restarts}`);

  botChild.stdout.on('data', chunk => {
    const raw = chunk.toString();
    process.stdout.write(raw);
    const clean = stripAnsi(raw);
    const lines = clean.split('\n');
    for (const line of lines) {
      if (line.trim()) {
        appendLog(line.trim());
        crashFP.feedLine(line.trim());
      }
    }
  });

  botChild.stderr.on('data', chunk => {
    const raw = chunk.toString();
    process.stderr.write(raw);
    const clean = stripAnsi(raw);
    const lines = clean.split('\n');
    for (const line of lines) {
      if (line.trim()) {
        appendLog('[ERR] ' + line.trim());
        crashFP.feedLine(line.trim());
      }
    }
  });

  botChild.on('error', (err) => {
    log('WATCHDOG', `خطأ في spawn: ${err.message}`);
    appendLog(`[WATCHDOG] Spawn error: ${err.message}`);
    // [FIX M6] — spawn errors did not schedule a restart, leaving the launcher
    // permanently orphaned with no child. Now we retry after QUICK_DELAY.
    botChild = null;
    if (!isStopping) {
      // [FIX DUPE-3] — Cancel any existing timer before scheduling a new one.
      // The 'close' event may fire right after 'error' and would otherwise
      // create a second orphaned timer that startBot() can no longer cancel.
      if (pendingRestartTimer) { clearTimeout(pendingRestartTimer); pendingRestartTimer = null; }
      log('WATCHDOG', `Spawn failed — retrying in ${Math.round(QUICK_DELAY / 1000)}s...`);
      pendingRestartTimer = setTimeout(startBot, QUICK_DELAY);
    }
  });

  botChild.on('close', (code) => {
    botChild = null;
    appendLog(`[WATCHDOG] ZAO.js exited with code ${code}`);

    // ── CrashFingerprinter — record non-clean exits ────────────────────────
    if (code !== 0 && code !== null && !isStopping) {
      try {
        const fp = crashFP.recordCrash(code);
        if (fp && fp.key !== 'UnknownError::unknown') {
          log('CRASH-FP', `Fingerprint: [${fp.errorType}] ${fp.topFrame}`);
        }
      } catch (_) {}
    }

    if (isStopping) return;

    // [FIX DUPE-4] — The 'error' event may have already scheduled a restart timer.
    // Cancel it here so the 'close' handler is the single authority on next action.
    if (pendingRestartTimer) { clearTimeout(pendingRestartTimer); pendingRestartTimer = null; }

    const uptime = Date.now() - botStart;

    if (code === 0) {
      // Clean exit usually means autoRelogin succeeded and asked us to
      // cycle. Restart immediately and reset the crash counter.
      log('WATCHDOG', 'خروج نظيف — إعادة التشغيل فوراً...');
      restarts = 0;
      _crashTimestamps.length = 0;
      pendingRestartTimer = setTimeout(startBot, CLEAN_DELAY);
      return;
    }

    if (uptime >= STABLE_MS) {
      log('WATCHDOG', `كان مستقراً ${Math.round(uptime / 60000)} دقيقة — إعادة تعيين عداد الأعطال.`);
      restarts = 0;
      _crashTimestamps.length = 0;
    }

    // ── BURST GUARD ────────────────────────────────────────────────────────
    // If BURST_GUARD_COUNT crashes occur within BURST_GUARD_MS, impose a
    // BURST_COOLDOWN_MS pause before the next attempt. This stops the
    // watchdog from hammering Facebook with rapid login bursts.
    const now = Date.now();
    _crashTimestamps.push(now);
    const cutoff = now - BURST_GUARD_MS;
    while (_crashTimestamps.length && _crashTimestamps[0] < cutoff) _crashTimestamps.shift();

    if (_crashTimestamps.length >= BURST_GUARD_COUNT) {
      _crashTimestamps.length = 0;
      log('WATCHDOG',
        `⛔ BURST GUARD — ${BURST_GUARD_COUNT} أعطال في ${Math.round(BURST_GUARD_MS / 60000)} دقيقة. ` +
        `انتظار ${Math.round(BURST_COOLDOWN_MS / 60000)} دقيقة لحماية الحساب.`
      );
      pendingRestartTimer = setTimeout(startBot, BURST_COOLDOWN_MS);
      return;
    }

    restarts++;
    log('WATCHDOG', `انتهى بكود ${code} — محاولة ${restarts}/${MAX_RESTARTS}`);

    if (restarts > MAX_RESTARTS) {
      log('WATCHDOG', `تجاوز الحد الأقصى (${MAX_RESTARTS}) — انتظار 10 دقائق.`);
      restarts = Math.floor(MAX_RESTARTS / 2);
      pendingRestartTimer = setTimeout(startBot, CRASH_INTERVAL_MS);
      return;
    }

    const delay = (restarts === 1) ? QUICK_DELAY : CRASH_INTERVAL_MS;
    log('WATCHDOG', `إعادة التشغيل بعد ${Math.round(delay / 60000)} دقيقة (${Math.round(delay / 1000)} ثانية)...`);
    pendingRestartTimer = setTimeout(startBot, delay);
  });
}

function shutdown(signal) {
  isStopping = true;
  log('LAUNCHER', `استُقبل ${signal} — إيقاف تشغيل ZAO...`);

  // [FIX M8] — cancel any queued restart timer so it doesn't fire during the
  // 4-second drain window and accidentally spawn a new child process.
  if (pendingRestartTimer) {
    clearTimeout(pendingRestartTimer);
    pendingRestartTimer = null;
  }

  if (botChild) {
    try { botChild.kill('SIGTERM'); } catch (_) {}
    // [FIX M7] — escalate to SIGKILL after 3s if the child ignores SIGTERM.
    // Without escalation the child can block the 4-second shutdown window and
    // leave zombie processes when the platform kills the parent first.
    setTimeout(() => {
      if (botChild) {
        log('LAUNCHER', 'Child did not exit after SIGTERM — sending SIGKILL');
        try { botChild.kill('SIGKILL'); } catch (_) {}
      }
    }, 3000);
  }
  setTimeout(() => process.exit(0), 4_000);
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT',  () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason || 'unknown');
  log('LAUNCHER', `unhandledRejection: ${msg}`);
});

process.on('uncaughtException', (err) => {
  log('LAUNCHER', `uncaughtException: ${err?.message || err}`);
});

startBot();
