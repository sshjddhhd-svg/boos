# ZAO Bot — replit.md

## Overview

ZAO is a sophisticated Facebook Messenger chatbot built on Node.js, designed for robust and stealthy operation. It utilizes Facebook session cookies, communicates via MQTT, and provides a rich command and event system with 58 active commands. The project's core vision is to offer a resilient, feature-rich, and user-friendly bot experience with advanced anti-detection measures and a comprehensive administrative panel.

## Recent Changes (May 2026)

### Session — Adaptive humanTyping v3.0 + System Upgrades

1. **`includes/humanTyping.js` — Full Adaptive Rewrite (v3.0)**
   - Per-thread `Map` state: ring buffer of last 8 inter-response gaps → derives conversation `tempo` (fast/normal/slow)
   - Ring buffer of last 6 incoming message lengths → scales "reading time" before reply
   - `jitterSeed` grows when consecutive delays cluster (pattern detected by FB), widens jitter range automatically
   - **Message classifier**: micro / emoji / quick / short / medium / question / long / long_essay / url_share / urgent / attachment — each gets its own timing profile
   - **Adaptive CPS** (5-14 range): Arabic ratio, tempo, and message class all tune chars-per-second independently
   - **Thinking pauses**: questions → 70% chance; emoji → 10%; long essays → 2-3 pauses; incoming message length adds proportional reading time (~8 chars/sec)
   - **Cold-thread context-switch cost**: 0ms (< 3 min gap) → 4500ms (> 2 hours idle)
   - **Risk multiplier**: antiSuspension circuit breaker → ×3.5; activityPressure > 0.7 → up to ×1.6
   - **Time-of-day curve**: deep night ×2.8 → daytime ×1.0 → late night ×1.6
   - **Hard floor raised**: `Math.max(800, ...)` (was 300ms — too low)
   - New exports: `recordIncoming(threadID, msg)`, `getThreadProfile(threadID)` — diagnostic per-thread state snapshot
   - Periodic stale-state eviction (threads inactive > 4 hours cleaned up)

2. **`includes/HumanActivitySimulator.js` — Circuit Breaker + Adaptive Upgrades**
   - `_runCycle()` now checks `global._antiSuspension.isCircuitBreakerTripped()` at entry — all cycles (including burst) are blocked when the circuit is tripped
   - `recordRealActivity(threadID, messageBody)` now forwards thread context to `humanTyping.recordIncoming()` so the adaptive engine is primed on every real user message
   - Signature is backward-compatible (args are optional)

3. **`includes/stealthEngine.js` — Bug Fix**
   - `MIN_RESPONSE_GAP_MS`: 250 → 1200 ms (was unrealistically fast — matched machine speed, not human)
   - Docstring updated to match

4. **`includes/outgoingThrottle.js` — Bug Fix**
   - `getStatus()` default fallbacks: `maxGlobal` 40→25, `maxPerThread` 12→8 (now matches v4 SAFE settings in ZAO-SETTINGS.json)

5. **`includes/keepAlive.js` — Bug Fix**
   - `adaptivePing` is now **ON by default** (`cfg.adaptivePing !== false`) — previously defaulted to `false` meaning the intelligent stretch-on-activity logic never activated
   - Log message corrected to match

6. **`includes/listen.js` — recordIncoming Wiring**
   - On every incoming `message` / `message_reply` event, calls `humanTyping.recordIncoming(threadID, body)` to prime the adaptive engine
   - `recordRealActivity()` call updated to pass `threadID` and `body` to the upgraded HAS signature

7. **Handler callers wired with threadID** — `includes/handle/handleCommand.js`, `handleReply.js`, `handleReaction.js`, `handleCommandEvent.js`, `includes/nkxfcaModernizer.js`:
   - All `calcDelay(msg)` calls updated to `calcDelay(msg, _target)` so the per-thread adaptive state is populated from actual bot responses (not just the global fallback state)

### Previous Changes

1. **Anti-flood silent mode** — `SCRIPTS/ZAO-EVTS/antiflood.js`: Removed the `api.sendMessage` flood notification. Bot now silently deletes flood messages without announcing it in the group.

2. **Faster command responses** — `includes/humanTyping.js` + `ZAO-SETTINGS.json`:
   - Attachment/photo delay reduced from 3-8s → 0.6-1.4s (uptime photo now responds fast)
   - `minDelay` 1400→400ms, `maxDelay` 6500→2200ms
   - `charsPerSecond` 9→16, `thinkingPauseChance` 0.28→0.08, `thinkingPauseMs` 2400→600ms

3. **Dashboard stats fixed** — `panel/index.html`: Corrected field name mapping from `/api/stats`. Now reads `stats.msgsToday` (messages today) and `stats.groupCount` (active groups) which match what `liveStats.js` actually returns. Memory pulled from the health endpoint.

4. **Command Executor tab** — New panel page `⚡ منفذ الأوامر` (sidebar: "الأدوات" section):
   - Dropdown of all loaded commands + manual name input + args field
   - POSTs to `/api/bot/exec-cmd` → `ZAO.js /bot/exec-cmd` which dispatches directly via `global['client']['commands']` with a synthetic event
   - Execution log panel with timestamps

5. **UI/UX Settings tab** — New panel page `🎛️ إعدادات UI/UX`:
   - Full visual editor for `ZAO-SETTINGS.json` sections: humanTyping, antiflood, stealthMode, autoLock, humanSim, mqttHealthCheck
   - Toggles, number inputs, instant hot-reload via existing `/api/config` POST endpoint

Key capabilities include:
- A Facebook Messenger bot with an extensive command and event system.
- A web-based admin panel (ZAO V3.1 Panel) for configuration, monitoring, and control, featuring a dark SPA design with neon pink and greyish-blue accents.
- Advanced security features including cookie-based session authentication for the panel and multiple security modules.
- A DevHub AI with multi-agent pipelines (Analyst→Developer→Reviewer) and direct chat functionality, powered by Pollinations.ai.
- Proactive anti-suspension and stealth mechanisms, including human typing simulation and randomized user agents, to mimic natural user behavior and avoid Facebook detection.
- A two-process architecture ensuring high availability of the web panel even if the bot logic crashes.
- Dual database support with SQLite and optional MongoDB for flexible data persistence.
- Real-time crash fingerprinting and a Dev Center for AI-driven code generation, application, and version control.
- Enhanced E2EE (End-to-End Encryption) Labyrinth implementation with Signal Protocol for secure communication.
- Comprehensive guard system with live health scoring for various bot operations and a robust message hash guard for spam/flood protection.

## User Preferences

Preferred communication style: Simple, everyday language.

## System Architecture

### Process Model
ZAO employs a two-process architecture: `Main.js` acts as a watchdog launching `ZAO.js` as a child process. `Main.js` handles the HTTP web panel, SSE log streaming, and bot restart logic, ensuring the panel remains operational even if the bot process crashes. `ZAO.js` is responsible for all Facebook interactions, command processing, and bot logic.

### Facebook Session Management
The bot supports multiple Facebook accounts ("tiers") for resilience. It features automatic fallback on login failure, persistent session state with atomic cookie snapshots, and active tier tracking across restarts.

### Command and Event System
Commands and events are modular, stored in `SCRIPTS/ZAO-CMDS/` and `SCRIPTS/ZAO-EVTS/` respectively. They are loaded at startup and dispatched by a message listener. A `commandSandbox.js` enforces execution timeouts, and `commandErrorBudget.js` monitors and auto-trips misbehaving commands.

### Anti-Suspension and Stealth
The system incorporates multi-layered anti-suspension and stealth measures:
- `antiSuspension.js`: Manages message rates, implements circuit breakers, and enforces warmup periods.
- `humanTyping.js`: Simulates realistic typing delays.
- `stealthEngine.js` and `user-agents.js`: Randomizes browser User-Agent headers.
- `nkxfcaPatcher.js`: Modifies the underlying Facebook API library (`@neoaz07/nkxfca`) to enhance stability and bypass rate limits.
- `keepAlive.js` and `graphqlVisit.js`: Mimic human Messenger usage to maintain session activity.
- `messageHashGuard.js`: Provides content-level spam/flood protection and outbound duplicate message deduplication.

### MQTT Health Monitoring
`mqttHealthCheck.js` periodically monitors the MQTT connection, triggering listener restarts with exponential backoff if no messages are received. `eventLoopGuard.js` detects and mitigates event-loop stalls by gracefully restarting the bot process.

### State Persistence
Various bot states, such as motor schedules, group name locks, nickname locks, and AI user profiles, are persistently stored in JSON files within the `data/` directory. All persistence mechanisms utilize atomic writes and debounced flush patterns for data integrity.

### Database
- **Primary Database**: SQLite, managed via Sequelize, stores core data models like Users, Threads, and Currencies in `DB/data/data.sqlite`.
- **Secondary Database**: Optional MongoDB, connected via Mongoose, for additional data storage if configured.

### Web Panel (ZAO V3.2 Panel)
The web panel, served by `Main.js` on port 5000, offers a responsive SPA interface with a mobile-first bottom navigation bar. It provides REST API endpoints for bot status, SSE live logs, AppState/settings management, and bot control. Uses cookie-based authentication with a configurable password (`zao2024` default).

**Panel Pages:**
- Dashboard, Live Logs, Account & Cookies, Settings, Commands, Send Message
- Security System, Stealth Engine V2, JSON Config Editor
- **AI Dev Center (DevHub)**: Multi-agent pipeline (Analyst→Developer→Reviewer), Claude AI direct chat, AI Code Generator with diff viewer, GitHub commit/push/revert
- **AI Hub (new)**: Advisor AI (read-only analysis, Arabic, no code) + Guide AI (beginner-friendly explainer, Llama)
- **File Explorer (new)**: Browse/read/edit any bot file with a Monaco-style code editor; Ctrl+S to save
- **Smart Deploy (new)**: Create and browse version snapshots of key bot files

**New Backend API routes (added this session):**
- `GET /api/devhub/file/tree` — returns file tree grouped by directory
- `POST /api/devhub/file/write` — write/save any bot file
- `POST /api/devhub/ai/advisor` — advisor AI (analysis + suggestions)
- `POST /api/devhub/ai/guide` — guide AI (beginner explainer via Llama)
- `POST /api/devhub/smart-deploy/create` — create a version snapshot
- `GET /api/devhub/smart-deploy/status` — list version snapshots

**Mobile UX (new):**
- Fixed mobile bottom nav bar (Dashboard, Logs, Files, Security, AI Hub)
- `env(safe-area-inset-bottom)` padding for iOS notch support
- Responsive grid adjustments for <720px screens

### Security Features
- **Auto-Lock Guard**: `autoLockGuard.js` automatically restricts non-admin command usage if a rate threshold is exceeded.
- **CrashFingerprinter**: Tracks, deduplicates, and persists bot crash signatures, displayed in the panel's "Crashes" tab.
- **E2EE Labyrinth v3**: Merged Signal Protocol + Liberty Protocol E2EE engine. Supports:
  - **Signal mode**: X3DH (Extended Triple Diffie-Hellman) + Double Ratchet — X25519/Ed25519 curves, AES-256-GCM. Primary mode.
  - **PIN mode**: Shared PIN → PBKDF2 (210k iters) → AES-256-GCM. Works in groups, no prior key exchange needed. Wire format fixed to use `LIBERTY_PREFIX` (`🔒E2EE:`) for cross-client compatibility.
  - **Passive mode**: Global PIN decrypts incoming messages even without an established session (Liberty Protocol compat).
  - **Auto-encrypt**: Per-thread flag that auto-encrypts all outgoing `sendMessage` calls.
  - **Safety numbers**: Session fingerprint (HMAC-SHA256 of both identity keys) for out-of-band verification.
  - **Dual-prefix detection**: Handles both `🔐ZAO|` (Signal) and `🔒E2EE:` (Liberty/WHITE-V3) wire formats.
  - **FB E2EE handling**: `MqttPatch.js` intercepts `000000`/`&&;)` sentinels and retries `getMessage` with 3× exponential backoff.
  - **Commands**: `.e2ee status|bundle|handshake|send|pinmsg|pin set/clear|autoencrypt|verify|selftest|drop|list|import`

### ZAO Protection Layer (`includes/protection/`)
Ported and adapted from /white security codebase. Activated on every incoming message via `includes/listen.js`.

- **`rateLimit.js`** — Centralized sliding-window rate limiter shared by all protection modules. Supports per-key event tracking, warned-state tracking, and automatic cleanup every 5 minutes.
- **`antispam.js`** — Per-user message frequency tracking. Issues a warning on first breach (6 msgs / 8s default), then kicks on second breach. Admins (`ADMINBOT`) are always exempt. Configured via `ZAO-SETTINGS.json → antispam`.

### ZAO Protection Commands (`SCRIPTS/ZAO-CMDS/`)

- **`badwords.js`** — Per-group blocked word list. Admins manage the list via `/badwords add|del|list|on|off|unwarn`. Uses ZAO's `handleEvent` hook to passively scan every message. 1st violation → warning; 2nd violation → kick. Violator state resets after a kick. Admins (ADMINBOT) are always exempt.

### ZAO Protection Events (`SCRIPTS/ZAO-EVTS/`)

- **`antiflood.js`** — Detects rapid repeated identical messages (flood/raid pattern). Deletes flood messages and notifies the group; optionally kicks the user. Fires on `event.type = "message"/"message_reply"` via the new message-event dispatch loop in `listen.js`. Configured via `ZAO-SETTINGS.json → antiflood`.
- **`antiImpersonation.js`** — Fires on `log:user-nickname` and `log:subscribe`. Detects authority-impersonating nicknames (`[ADMIN]`, `[BOT]`, `[OWNER]`, Arabic equivalents, etc.). Reverts the nickname via `api.changeNickname` and warns the group. Configured via `ZAO-SETTINGS.json → antiImpersonation`.
- **`groupLocks.js`** — Fires on `log:user-nickname`. Enforces protected nicknames per thread (stored in thread data under `groupLocks.protectedNicks`). Bot-admins can freely update protected nicks; regular users have changes reverted with a 1.5s delay.
- **`extremismFilter.js`** — Fires on `message`, `log:thread-name`, and `log:subscribe`. Scans messages and group names for known extremist/threat trigger phrases (configurable via `ZAO-SETTINGS.json → extremismFilter.triggers`). On detection, bot leaves the group immediately via `api.removeUserFromGroup(botID, threadID)`. Also triggers when bot is added to a group whose name contains a trigger phrase.

### Event Dispatch Enhancement (`includes/listen.js`)
Added a message-event ZAO-EVTS dispatch loop in the `case "message"/"message_reply"` branch. Events that declare `eventType: ["message", "message_reply"]` (e.g. `antiflood`) are now fired for all incoming messages, using the same sandboxed pattern as the log-event dispatch in `handleEvent.js`.

### React-Unsend (already implemented in `listen.js`)
Enabled by `ZAO-SETTINGS.json → reactUnsend`. Admins react to any bot message with a configured emoji (default `😡`/`😠`) to unsend it instantly.

## External Dependencies

### Core Libraries
- `@neoaz07/nkxfca`: Facebook Messenger API communication (MQTT, message sending, cookie authentication).
- `fastify`, `@fastify/static`, `express`: Web server and API endpoints for the panel.
- `axios`: HTTP requests.
- `sequelize`, `sqlite3`: ORM and driver for SQLite database.
- `mongoose`: ODM for MongoDB.

### Utility Libraries (examples)
- `fs-extra`: Enhanced file system operations.
- `chalk`, `gradient-string`: Terminal logging.
- `canvas`, `jimp`: Image manipulation.
- `moment`, `moment-timezone`: Date/time handling.
- `node-cron`: Scheduled tasks.
- `ytb-search`, `youtubei.js`: YouTube interaction.
- `googleapis`: Google API access.
- `bing-translate-api`: Translation services.
- `gtts`: Text-to-speech.
- `cheerio`: HTML scraping.
- `lyrics-finder`: Lyrics lookup.
- `ping-monitor`: Network monitoring.
- `dotenv`: Environment variable loading.

### External Services
- **Facebook Messenger**: Core platform for bot operation, uses reverse-engineered MQTT protocol.
- **Pollinations.ai**: Provides free AI services for DevHub's multi-agent pipeline and direct chat.
- **Telegram Bot API**: Optional for error/session alerts.
- **Discord Webhook**: Optional for error/session alerts.
- **MongoDB Atlas / MongoDB Server**: Optional secondary database.
- **Google APIs**: For commands requiring Sheets or YouTube Data API.
- **OpenWeather API, WolframAlpha API, SauceNAO API**: Used by specific optional commands.

### Configuration Files
- `ZAO-SETTINGS.json`: Main configuration, including language, admin IDs, API keys, and feature flags.
- `ZAO-STATE.json`: Stores active Facebook session cookies.
- `fca-config.json`: Library-specific configuration for `nkxfca`.
- `data/active-tier.json`, `data/ban.json`, `data/warn.json`, `data/slot.json`, `data/autoinvite_settings.json`: Various data persistence files for bot features.