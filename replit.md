# ZAO Bot

## Overview
ZAO is a sophisticated Facebook Messenger chatbot built on Node.js, designed for robust and stealthy operation. It utilizes Facebook session cookies, communicates via MQTT, and provides a rich command and event system. The project's core vision is to offer a resilient, feature-rich, and user-friendly bot experience with advanced anti-detection measures and a comprehensive administrative panel. Key capabilities include a web-based admin panel (ZAO V3.1 Panel), advanced security features, a DevHub AI with multi-agent pipelines, proactive anti-suspension and stealth mechanisms, a two-process architecture for high availability, dual database support (SQLite and optional MongoDB), real-time crash fingerprinting, and enhanced E2EE (End-to-End Encryption) Labyrinth implementation.

## User Preferences
Preferred communication style: Simple, everyday language.

## System Architecture

### Process Model
ZAO employs a two-process architecture where `Main.js` acts as a watchdog launching `ZAO.js` as a child process. `Main.js` handles the HTTP web panel, SSE log streaming, and bot restart logic, ensuring the panel remains operational even if the bot process crashes. `ZAO.js` is responsible for all Facebook interactions, command processing, and bot logic.

### Facebook Session Management
The bot supports multiple Facebook accounts ("tiers") for resilience, featuring automatic fallback on login failure, persistent session state with atomic cookie snapshots, and active tier tracking across restarts.

### Command and Event System
Commands and events are modular, stored in `SCRIPTS/ZAO-CMDS/` and `SCRIPTS/ZAO-EVTS/`. They are loaded at startup and dispatched by a message listener. A `commandSandbox.js` enforces execution timeouts, and `commandErrorBudget.js` monitors and auto-trips misbehaving commands.

### Anti-Suspension and Stealth
The system incorporates multi-layered anti-suspension and stealth measures:
- `antiSuspension.js`: Manages message rates, implements circuit breakers, and enforces warmup periods.
- `humanTyping.js`: Simulates realistic typing delays with adaptive adjustments based on conversation tempo, message length, and message type.
- `stealthEngine.js` and `user-agents.js`: Randomizes browser User-Agent headers.
- `nkxfcaPatcher.js`: Modifies the underlying Facebook API library (`@neoaz07/nkxfca`) for stability and rate limit bypass.
- `keepAlive.js` and `graphqlVisit.js`: Mimic human Messenger usage to maintain session activity.
- `messageHashGuard.js`: Provides content-level spam/flood protection and outbound duplicate message deduplication.

### MQTT Health Monitoring
`mqttHealthCheck.js` periodically monitors the MQTT connection, triggering listener restarts with exponential backoff if no messages are received. `eventLoopGuard.js` detects and mitigates event-loop stalls by gracefully restarting the bot process.

### State Persistence
Various bot states (motor schedules, group name locks, nickname locks, AI user profiles) are persistently stored in JSON files within the `data/` directory, using atomic writes and debounced flush patterns for data integrity.

### Database
- **Primary Database**: SQLite, managed via Sequelize, stores core data models like Users, Threads, and Currencies in `DB/data/data.sqlite`.
- **Secondary Database**: Optional MongoDB, connected via Mongoose, for additional data storage if configured.

### Web Panel (ZAO V3.2 Panel)
The web panel, served by `Main.js` on port 5000, offers a responsive SPA interface with a mobile-first bottom navigation bar. It provides REST API endpoints for bot status, SSE live logs, AppState/settings management, and bot control. Uses cookie-based authentication with a configurable password. The UI features a dark design with neon pink and greyish-blue accents.

**Key Panel Pages:**
- Dashboard, Live Logs, Account & Cookies, Settings, Commands, Send Message.
- Security System, Stealth Engine V2, JSON Config Editor.
- **AI Dev Center (DevHub)**: Multi-agent pipeline (Analyst→Developer→Reviewer), Claude AI direct chat, AI Code Generator with diff viewer, GitHub integration.
- **AI Hub**: Advisor AI (read-only analysis) and Guide AI (beginner-friendly explainer).
- **File Explorer**: Browse, read, and edit any bot file with a Monaco-style code editor.
- **Smart Deploy**: Create and browse version snapshots of key bot files.

### Security Features
- **Auto-Lock Guard**: Automatically restricts non-admin command usage if a rate threshold is exceeded.
- **CrashFingerprinter**: Tracks, deduplicates, and persists bot crash signatures.
- **E2EE Labyrinth v4**: Active production E2EE engine. Signal Protocol (X3DH + Double Ratchet), X25519/Ed25519 curves, AES-256-GCM. Supports Signal mode, PIN mode for groups, and passive decryption. Includes auto-encryption, safety numbers, dual-prefix detection, and a built-in `diagnose()` self-test with full round-trip coverage.
- **E2EE Liberty Protocol (white/bot/e2ee/)**: Secondary/legacy stack using ECDH P-256, PBKDF2-SHA256, AES-256-GCM. Not wired into the main listen path; can be activated independently.
- **ZAO Protection Layer**: Includes `rateLimit.js` for sliding-window rate limiting and `antispam.js` for per-user message frequency tracking.
- **ZAO Protection Commands**: Includes `badwords.js` for per-group blocked word lists.
- **ZAO Protection Events**: Includes `antiflood.js` (detects rapid identical messages), `antiImpersonation.js` (detects authority-impersonating nicknames), `groupLocks.js` (enforces protected nicknames), `extremismFilter.js` (scans for extremist phrases and triggers group exit), `antispam.js` (message-rate anti-spam with warn→kick escalation, ported from white), `autoUpdateInfoThread.js` (keeps threadsData cache in sync with live group events: members, admins, name, image, etc., ported from white), `logsbot.js` (notifies bot admins when bot is added to or kicked from a group, ported from white), and `welcome.js` (canvas welcome card + customisable welcome message for new members, ported from white).

## Final System Completion Pass — Panel Rebuild & Audit

### panel/index.html — Built from scratch (CRITICAL FIX)
`panel/index.html` was completely missing, causing every authenticated request to `/` to return a 503 error. Built a complete 1143-line dark-themed SPA panel with:
- **8 pages**: Dashboard, Live Logs (SSE), Account (3-tier AppState), Settings (visual toggles + raw JSON editor), Commands (with search), Send Message, Security modules, Dev Hub (AI chat, Pipeline, File Explorer, Smart Deploy).
- RTL Arabic layout matching the existing login page design system (dark #08101e bg, #f72585 pink accents, Cairo font).
- Mobile-responsive with bottom navigation bar.
- All API endpoints connected.

### Main.js — Added missing log routes
Added `/api/logs/stream` (alias for `/api/logs` SSE) and `/api/logs/json` (polling fallback returning `{ok, count, entries, lines}`) that the panel uses when SSE is blocked by a proxy.

### SCRIPTS/ZAO-CMDS/antdetect.js — Fixed wrong require paths
`require('../includes/AntiDetectionEnhanced')` resolved to `SCRIPTS/includes/` (non-existent). Corrected to `../../includes/AntiDetectionEnhanced` and `../../includes/EnhancedRateLimiter`.

### SCRIPTS/ZAO-CMDS/angel.js — Fixed wrong require paths
`require('../includes/humanTyping')` and `require('../includes/outgoingThrottle')` had the same wrong one-level-short path. Corrected to `../../includes/`.

### SCRIPTS/ZAO-CMDS/protect.js — Atomic writes
`saveData()` used plain `fs.writeFileSync`. Replaced with `atomicWriteFileSync` via `utils/atomicWrite` to prevent file corruption on crash mid-write.

## Bug Fixes Applied (Total System Completion Pass)

The following bugs were identified and fixed during the TOTAL SYSTEM COMPLETION & PERFECTION pass:

### Bug 1 — `white/bot/e2ee/sessionManager.js`: Module-load-time `global.utils` race
`const { log } = global.utils || { log: console }` ran at require-time before `global.utils` was initialized. The fallback bound `console` (the object, not `console.log`), so any call to `log()` would throw `TypeError: console is not a function`. Replaced with a lazy `_log()` helper that resolves `global.utils` at call-time.

### Bug 2 — `includes/EnhancedRateLimiter.js`: Wrong `require` path for `log.js`
`require('./log.js')` looked for `includes/log.js` which does not exist. The actual file is `utils/log.js`. Corrected to `require('../utils/log.js')`. Also added a `global.__enhancedRateLimiterCleanTimer` guard on the cleanup `setInterval` to prevent duplicate timers on bot reconnects.

### Bug 3 — `includes/labyrinth/index.js`: Unguarded housekeeping `setInterval`
The 2-hour housekeeping `setInterval` (OPK pruning + session flush) had no guard against multiple registrations. Each bot reconnect stacked another timer. Added `global.__labyrinthHousekeepingTimer` guard.

### Bug 4 — `white/bot/e2ee/sessionManager.js`: Dead `x3dhRespond()` call with dummy zero IV/tag
A leftover call to `x3dhRespond()` passed a hardcoded zero IV (`Buffer.alloc(12, 0)`) and zero auth-tag, which AES-256-GCM would reject (or silently corrupt) at the recipient. The function was never called in the live path. Removed the dead call; the correct manual X3DH math below it is preserved.

### Bug 5 — `white/bot/e2ee/crypto.js`: PBKDF2 iteration count too low
`KDF_ITERATIONS` was set to 100,000 — significantly below the NIST/OWASP 2024 recommendation. Raised to 210,000 to match Labyrinth's security level and current best practice.

### Bug 6 — `includes/labyrinth/KeyStore.js`: Non-atomic key file write
`fs.writeJSON(this._file, …)` writes in-place. A crash mid-write corrupts the identity/session keys permanently. Replaced with an atomic tmp→rename pattern (`writeJSON` to `.tmp`, then `fs.move` over the real file).

### Bug 7 — `includes/labyrinth/SessionStore.js`: Non-atomic session file write
Same issue as Bug 6 for the Double Ratchet session store. Applied the same atomic tmp→rename fix.

### Bug 8 — `white/bot/e2ee/keyStore.js`: Non-atomic keystore write
`fs.writeJSONSync(KEYSTORE_PATH, …)` writes in-place synchronously. A crash mid-write corrupts the Liberty Protocol keystore. Replaced with atomic `writeJSONSync` to `.tmp` + `fs.moveSync` to the real path.

## External Dependencies

### Core Libraries
- `@neoaz07/nkxfca`: Facebook Messenger API communication.
- `fastify`, `@fastify/static`, `express`: Web server and API endpoints.
- `axios`: HTTP requests.
- `sequelize`, `sqlite3`: ORM and driver for SQLite.
- `mongoose`: ODM for MongoDB.

### External Services
- **Facebook Messenger**: Core platform for bot operation.
- **Pollinations.ai**: Provides AI services for DevHub.
- **Telegram Bot API**: Optional for error/session alerts.
- **Discord Webhook**: Optional for error/session alerts.
- **MongoDB Atlas / MongoDB Server**: Optional secondary database.
- **Google APIs**: For commands requiring Sheets or YouTube Data API.
- **OpenWeather API, WolframAlpha API, SauceNAO API**: Used by specific optional commands.

### Configuration Files
- `ZAO-SETTINGS.json`: Main configuration, including language, admin IDs, API keys, and feature flags.
- `ZAO-STATE.json`: Stores active Facebook session cookies.
- `fca-config.json`: Library-specific configuration for `nkxfca`.
- `data/`: Directory for various data persistence files.