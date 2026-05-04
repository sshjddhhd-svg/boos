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
- **E2EE Labyrinth v3**: Merged Signal Protocol + Liberty Protocol E2EE engine, supporting Signal mode (X3DH + Double Ratchet), PIN mode for groups, and passive decryption. Includes auto-encryption, safety numbers, and dual-prefix detection.
- **ZAO Protection Layer**: Includes `rateLimit.js` for sliding-window rate limiting and `antispam.js` for per-user message frequency tracking.
- **ZAO Protection Commands**: Includes `badwords.js` for per-group blocked word lists.
- **ZAO Protection Events**: Includes `antiflood.js` (detects rapid identical messages), `antiImpersonation.js` (detects authority-impersonating nicknames), `groupLocks.js` (enforces protected nicknames), `extremismFilter.js` (scans for extremist phrases and triggers group exit), `antispam.js` (message-rate anti-spam with warn→kick escalation, ported from white), `autoUpdateInfoThread.js` (keeps threadsData cache in sync with live group events: members, admins, name, image, etc., ported from white), `logsbot.js` (notifies bot admins when bot is added to or kicked from a group, ported from white), and `welcome.js` (canvas welcome card + customisable welcome message for new members, ported from white).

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