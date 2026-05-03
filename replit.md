# ZAO Bot — replit.md

## Overview

ZAO is a Facebook Messenger chatbot built on Node.js. It connects to Facebook using session cookies (AppState), listens for messages via MQTT, and responds to commands. The bot is structured as a two-process system: a parent launcher (`Main.js`) that acts as a watchdog, and a child bot process (`ZAO.js`) that handles all Facebook API communication and command processing.

Key capabilities:
- Facebook Messenger bot with command and event system (~53 active commands)
- **ZAO V3.1 Panel** (port 5000) — Dark SPA with **neon pink (#f72585) + greyish-blue** color scheme. Cairo font, sidebar nav, 8 pages: Dashboard, Live Logs (SSE), Account/Cookies, Config, Commands, Send Message, Security, DevHub (AI Dev Center). Features: AR/EN language toggle (localStorage), mobile hamburger with backdrop overlay, fully responsive.
- **Session Authentication** — cookie-based login (`zao_sid` token, 12h TTL). Default password: `zao2024` or set via `PANEL_PASSWORD` env var. All routes behind auth gate. Login page at `/login`, logout at `/logout`.
- **DevHub AI** — Multi-agent pipeline (3 agents: Analyst→Developer→Reviewer) + Claude direct chat, both via Pollinations.ai (100% free, no key). History stored in-memory. Routes: `POST /api/devhub/ai/pipeline`, `POST /api/devhub/ai/single`, `GET /api/devhub/chat/history`, `POST /api/devhub/chat/clear`
- **Security Status API** — `GET /api/security` returns status of all 11 security modules
- **Send Message API** — `POST /api/send` proxies to bot's `/bot/send`
- Anti-suspension and stealth measures to avoid Facebook bot detection
- Session state persistence with cookie snapshots and atomic writes
- Auto-restart watchdog with configurable retry limits and burst guard
- MQTT health monitoring with backoff-based reconnection
- Human typing simulation to mimic real user behavior (`includes/humanStealth.js` — 6-layer proactive stealth, wired as engine 2c in ZAO.js line 796)
- Motor/scheduler commands that send periodic messages to groups
- SQLite + MongoDB dual database setup (Sequelize for SQLite, Mongoose for MongoDB)
- **CrashFingerprinter** (`includes/crashFingerprinter.js`): tracks, deduplicates, and persists crash signatures from bot subprocess stderr/stdout. Exposed via `GET /api/crash-fingerprints` and `DELETE /api/crash-fingerprints`. Panel "Crashes" tab shows deduplicated error signatures with counts, exit codes, timestamps, and snippet context.
- **Dev Center** (`includes/devCenter.js`): Full AI code generation with two modes — OpenRouter (requires API key, configurable model) and Pipeline (Pollinations AI, 100% free). Pipeline: Analyst → Implementer → Reviewer. Returns structured diff with +/- line counts per file, manual apply button (partial or all), GitHub commit/push, version history (`data/dc-versions.json`). Routes: `POST /api/devcenter/generate`, `POST /api/devcenter/pipeline`, `POST /api/devcenter/apply`, `GET /api/devcenter/git-status`, `POST /api/devcenter/commit`, `POST /api/devcenter/revert`, `GET /api/devcenter/versions`. Railway UI removed — Railway is passive (auto-deploy on GitHub push only).
- **humanStealth.js v1.1** — Upgraded `_hour()` to be timezone-aware: reads `timeZone` from `ZAO-SETTINGS.json` and uses `toLocaleString` with the configured timezone so sleep-hour detection is accurate for the user's local timezone (not server timezone). Fallback to system time if timezone not configured.
- **messageHashGuard** (`includes/messageHashGuard.js`): New content-level spam/flood protection layer. Outbound duplicate message dedup (90s window per thread), per-sender spam scoring (3 identical msgs in 30s → 60s cooldown), per-thread inbound flood detection (20 msgs in 15s → 45s cooldown). Integrated with antiSuspension health score.
- **Guards Dashboard**: 9-guard live health scoring (Error Budget, Command Sandbox, MQTT Health, Event-Loop Guard, Auto-Lock, Anti-Suspension, Network Probe, Disk Guard, Keep-Alive/Session). **antiSuspension v3 (May 2026)**: Added `getSessionHealthScore()` (0–100 composite score), `getSessionHealthLabel()`, `analyzeErrorPatterns()` for batch error analysis with auto-trip logic, `isThreadOverloaded()` per-thread rate checker. `getStatus()` now returns `sessionHealthScore`, `sessionHealthLabel`, `sessionHealthColor`.
- **E2EE Labyrinth** (`includes/labyrinth/`): Full Signal Protocol E2EE (X3DH + Double Ratchet). **v2 Bug Fixes (May 2026)**:
  1. `MqttPatch.js` — Fixed handshake notification never firing when `firstMsg` is absent (result.plaintext is null — neither if-branch triggered). Fixed early `return` that dropped the event before `originalCb` was called.
  2. `Labyrinth.js` — Fixed `_handleHandshakeInit` doing fire-and-forget `consumeOPK().catch()` which left a replay-attack window. OPK now removed from memory synchronously; async disk flush in background. Added missing `listSessions()`, `getStatus()`, `encryptOutgoing()`, `getSessionInfo()` methods.
  3. `KeyStore.js` — Fixed OPK IDs from collision-prone `Date.now()+i` to `crypto.randomBytes(4).toString('hex')` (8-char hex). `consumeOPK()` now uses string comparison to handle both legacy numeric and new hex IDs.
  4. `listen.js` — Fixed fallback path (MqttPatch not installed): `handshake_init` was swallowed without ever calling `_labyrinthHandshakeCb` so user never got a confirmation message. Now fires the callback before returning. Added `!event._e2eeDecrypted && !event._e2eeHandshakeDone` guard to prevent double-decryption.
  5. `SCRIPTS/ZAO-CMDS/e2ee.js` — Fixed `list` action checking `global.config.ADMINBOT` (uppercase) while ZAO config uses `adminBot` (camelCase) — admin check always failed. Now checks all variants.
  6. `SCRIPTS/ZAO-EVTS/e2eeAutoHandler.js` — New file: ZAO-format event handler ported from WHITE-V3's `e2eeAutoHandler.js`. Handles handshake completion logging, fallback decryption when MqttPatch is inactive.
  7. `Main.js /api/security` — Now includes `labyrinthE2EE` status: calls `lab.getStatus()` when bot is live, or reports module load status when offline.

---

## User Preferences

Preferred communication style: Simple, everyday language.

---

## System Architecture

### Process Model (Two-Process Watchdog)
- **Problem**: A crash in the bot should not kill the entire system including the web panel.
- **Solution**: `Main.js` spawns `ZAO.js` as a child process via `child_process.spawn`. If `ZAO.js` exits, `Main.js` restarts it automatically (up to a configured max, with a delay between attempts).
- **Main.js responsibilities**: HTTP web panel, SSE log streaming, AppState/settings file serving via REST API, network monitor, watchdog restart logic.
- **ZAO.js responsibilities**: Facebook login, command loading, event listening, MQTT connection, all bot logic.
- **Pro**: Panel stays up even when the bot crashes. **Con**: IPC is one-way (stdout/stderr piping); no rich inter-process messaging.

### Facebook Session Management (Tier System)
- The bot supports multiple Facebook accounts ("tiers") defined in `ZAO-SETTINGS.json`.
- On login failure, it automatically falls back to the next tier.
- AppState (cookies) is saved to `ZAO-STATE.json` and backed up to `backups/` as timestamped snapshots via `cookieSnapshot.js`.
- Atomic writes (`utils/atomicWrite.js`) protect cookie and settings files from corruption during concurrent writes or mid-write crashes.
- `data/active-tier.json` persists which tier is currently active across restarts.

### Command System
- Commands live in `SCRIPTS/ZAO-CMDS/` as individual `.js` files. Each exports a `config` object (name, permissions, cooldowns) and a `run` function.
- Events live in `SCRIPTS/ZAO-EVTS/`.
- All commands and events are loaded at startup into `global.client.commands` and `global.client.events` Maps.
- The message listener in `includes/listen.js` dispatches to handlers: `handleCommand`, `handleReaction`, `handleReply`, `handleEvent`, `handleCreateDatabase`, `handleRefresh`. These modules are pre-loaded once (not re-required per message — a key performance fix).
- A `commandSandbox.js` wraps each command execution in a hard wall-clock timeout to prevent one stuck command from freezing the listener.
- `commandErrorBudget.js` auto-trips commands that throw too many errors in a rolling window and notifies admins.

### Anti-Suspension and Stealth
- `includes/antiSuspension.js`: Tracks daily/hourly message counts, implements a circuit breaker, enforces warmup mode (rate-limited sending for new sessions). State is persisted to `data/anti-suspension-state.json` with debounced disk writes.
- `includes/humanTyping.js`: Calculates realistic typing delays based on message length, adds jitter, and applies a night-mode multiplier during configured night hours.
- `includes/stealthEngine.js` and `includes/user-agents.js`: Randomized browser User-Agent headers per request to avoid fingerprinting.
- `includes/nkxfcaPatcher.js`: Patches the `@neoaz07/nkxfca` library in-memory at startup to raise rate limits and remove `process.exit()` calls from its login helper (which would kill the bot before state could be saved).
- `includes/keepAlive.js` and `includes/graphqlVisit.js`: Periodic pings and GraphQL requests that mimic real human Messenger usage to keep the session active.

### MQTT Health Monitoring
- `includes/mqttHealthCheck.js`: Polls the MQTT connection health on a randomized interval (2–5 minutes by default). If no messages have been received for `silentTimeoutMinutes`, it triggers a listener restart with exponential backoff.
- Errors and session expiry events can be pushed to Telegram or Discord webhook via `includes/notiWhenListenError.js`.
- `includes/eventLoopGuard.js`: Uses `perf_hooks.monitorEventLoopDelay` to detect sustained event-loop stalls. If the p95 lag stays above threshold for too long, it saves all state and calls `process.exit(0)` so the watchdog restarts the process.

### State Persistence
- Motor (auto-message scheduler) state: `data/motor-state.json` and `data/motor2-state.json`, managed via `includes/motorPersist.js` and a generic `includes/kvStore.js`.
- Group name locks: `data/nm-locks.json` via `includes/nameLocks.js`.
- Nickname locks: `data/nickname-locks.json` via `includes/nicknameLocks.js`.
- AI user profiles: `data/ai-users.json` (static configuration of known users and their personalities).
- Group activity tracking: `includes/groupActivityTracker.js` persists per-group message counts to auto-leave dead groups.
- All persistent data uses atomic writes and debounced flush patterns to avoid corruption.

### Database
- **SQLite** (via Sequelize): Primary storage for Users, Threads, Currencies models. Located at `DB/data/data.sqlite`. Used for per-user and per-thread data needed by commands.
- **MongoDB** (via Mongoose): Optional secondary database. Connected if `autoCreateDB` is enabled in settings.
- Models and controllers live under `DB/` and `includes/controllers/`.

### Web Panel
- Served from `panel/index.html` by `Main.js` on port 5000.
- REST API endpoints in `Main.js` expose: bot status, logs (SSE stream), AppState read/write, settings read/write, lock/unlock bot, restart bot.
- SSE (Server-Sent Events) are used for real-time log streaming to the panel without WebSocket complexity.
- The panel API does atomic writes for settings and AppState to prevent corruption when saving from the UI.

### Auto-Lock Guard
- `includes/autoLockGuard.js`: Tracks non-admin command attempts in a rolling window. If the rate crosses a threshold (default 15 commands in 30 seconds), it sets `global.lockBot = true`, causing the command handler to silently drop all non-admin commands. Auto-unlocks after a configurable delay.

---

## External Dependencies

### Core Libraries
| Package | Purpose |
|---|---|
| `@neoaz07/nkxfca` | Facebook Messenger API — MQTT listener, message sending, cookie auth |
| `fastify` + `@fastify/static` | Web panel HTTP server |
| `express` | Supplementary HTTP endpoints |
| `axios` | HTTP requests (keep-alive pings, GraphQL visits, Telegram/Discord notifications) |
| `sequelize` + `sqlite3` | ORM + SQLite driver for primary database |
| `mongoose` | MongoDB ODM for secondary database |

### Utility Libraries
| Package | Purpose |
|---|---|
| `fs-extra` | Enhanced file system operations |
| `chalk` + `gradient-string` | Colored terminal logging |
| `canvas` + `jimp` | Image manipulation for image-based commands |
| `moment` + `moment-timezone` | Date/time formatting |
| `node-cron` | Scheduled tasks |
| `ytb-search` + `youtubei.js` | YouTube search/download commands |
| `googleapis` | Google API access (Sheets, etc.) |
| `bing-translate-api` | Translation commands |
| `gtts` | Text-to-speech audio commands |
| `cheerio` | HTML scraping for web commands |
| `lyrics-finder` | Song lyrics lookup |
| `ping-monitor` | Network monitoring |
| `dotenv` | Environment variable loading |

### External Services
- **Facebook Messenger**: Core platform. Auth via AppState cookies (no official API key — uses reverse-engineered MQTT protocol via `nkxfca`).
- **Telegram Bot API**: Optional — for error/session alerts via `notiWhenListenError.js`. Disabled by default; requires `botToken` and `chatId` in settings.
- **Discord Webhook**: Optional — for the same error alerts. Disabled by default; requires `webhookUrl` in settings.
- **MongoDB Atlas / MongoDB Server**: Secondary database. Connection string configured in settings or environment.
- **Google APIs**: For commands using Sheets or YouTube Data API. API keys set via environment secrets or `ZAO-SETTINGS.json`.
- **OpenWeather API**, **WolframAlpha API**, **SauceNAO API**: Used by optional commands (`weather`, `math`, `sauce`). Keys set in settings; bot warns on startup if missing but continues to run.

### Configuration Files
- `ZAO-SETTINGS.json`: Master config — language, admin IDs, feature flags, API keys, MQTT health settings, stealth/human-typing options.
- `ZAO-STATE.json`: Active Facebook session cookies (AppState). Refreshed on every login cycle.
- `fca-config.json`: Library-level config for `nkxfca` (MQTT settings, API server, credentials for the library's own login helper).
- `data/active-tier.json`: Tracks which account tier is currently in use.
- `data/ban.json`: Per-thread ban list for the `ban` command (auto-created).
- `data/warn.json`: Per-thread warn records for the `warn` command (auto-created).
- `data/slot.json`: User balances for the `slot` economy game (auto-created).
- `data/autoinvite_settings.json`: Per-thread lockdown/autoinvite toggle (shared by `lockdown` cmd + `autoinvite` event).

---

## Imported Commands (from WHITE-SCRIPTS → ZAO format)

The following 13 commands and 1 event were ported from `/WHITE-SCRIPTS/` and fully adapted to ZAO's `module.exports.config + module.exports.run` format. All GoatBot-specific helpers (getLang, message.reply, threadsData dot-notation) were replaced with direct ZAO API calls.

| File | Command | Category | Permission | Description |
|---|---|---|---|---|
| `ban.js` | `.ban` | إدارة | Group Admin | Ban/unban/list/check — stores in `data/ban.json`, auto-kicks banned rejoining members via `handleEvent` |
| `warn.js` | `.warn` | إدارة | Group Admin | Warn members, 3 warns = auto-ban+kick — full sub-commands: info, list, unwarn, unban, reset |
| `kick.js` | `.kick` | إدارة | Group Admin | Kick @mentions or replied user |
| `unsend.js` | `.unsend` | أدوات | Everyone | Unsend any of the bot's own messages by replying to them |
| `translate.js` | `.translate` | أدوات | Everyone | Translate text or a replied message to any ISO 639-1 language code via Google Translate (free, no key) |
| `qrgen.js` | `.qrgen` | أدوات | Everyone | Generate a QR code PNG from any text/URL (uses `qrcode` npm) |
| `tempmail.js` | `.tempmail` | أدوات | Everyone | Create a free temp email + view inbox (mail.tm API, no key) |
| `pp.js` | `.pp` | أدوات | Everyone | Download and send any user's FB profile picture (reply/@mention/uid/self) |
| `imgen.js` | `.imgen` | ذكاء اصطناعي | Everyone | AI image generation from a text prompt (arch2devs free API) |
| `pair.js` | `.pair` | ترفيه | Everyone | Randomly pairs the sender with another group member, shows avatars + love % |
| `slot.js` | `.slot` | ألعاب | Everyone | Slot machine game with virtual currency — sub-commands: `balance`, `top` leaderboard |
| `groupname.js` | `.groupname` | إدارة | Group Admin | Change the group's name/title |
| `lockdown.js` | `.lockdown` | إدارة | Bot Admin | Toggle auto-re-add for members who leave — on/off/status; works with `autoinvite` event |
| `autoinvite.js` *(event)* | — | ZAO-EVTS | — | Auto-re-adds any member who voluntarily leaves if lockdown is enabled for that thread |