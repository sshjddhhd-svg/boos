# ZAO Bot — Replit Environment

## Overview
ZAO is a Facebook Messenger bot platform with an integrated web management panel. Its primary purpose is to provide robust, multi-account bot functionality with advanced features for message handling, security, and persistence.

**Key Capabilities:**
- Multi-account login system with tier-based session management and failover.
- Comprehensive command and event handling architecture.
- Advanced API enhancements for rate-limiting, caching, and anti-suspension.
- Web-based administration panel for configuration and monitoring.
- Automated security features like anti-raid lockouts and session health monitoring.

The project aims to deliver a resilient and scalable bot solution for Facebook Messenger, offering a stable platform for various automated tasks and interactions.

## User Preferences
I want iterative development.
Ask before making major changes.

## System Architecture
The ZAO bot operates with a two-process architecture: `Main.js` acts as a unified launcher, watchdog, and HTTP panel server, while `ZAO.js` runs as a child process containing the core bot logic.

**Core Components:**
- **`Main.js`**: Orchestrates bot startup, manages the web panel on port 5000, and includes a watchdog for `ZAO.js` restarts with a refined crash-retry policy (10-minute interval after initial grace period).
- **`ZAO.js`**: Handles bot configuration, database interactions, command execution, event processing, and listens for messages.
- **Multi-Account Login**: Supports three tiers of Facebook accounts with a defined fallback mechanism (cookie files, alternative cookie files, credentials file). Fresh cookies are saved back on successful login.
- **Cookie Patcher (`zaoCookiePatcher.js`)**: Enhances FCA API functionality by fixing anti-suspension false positives, ensuring cookie persistence, providing `getBotInfo` for cookie-only sessions, and protecting `setOptions`.
- **Operator Notifications & Stealth**:
    - `notiWhenListenError.js`: Notifies operators of listening errors via Telegram/Discord (opt-in).
    - `graphqlVisit.js`: Mimics legitimate Facebook traffic to prevent bot fingerprinting.
    - `autoUptime.js`: External pinger for free hosting services (opt-in).
    - `autoLockGuard.js`: Anti-raid system that temporarily locks the bot for non-admin commands if a threshold of activity is breached.
- **UI/UX (Web Panel)**: The `panel/` directory contains the frontend for a web-based dashboard (`index.html`) accessible via the Replit webview on port 5000, allowing for bot management and configuration. Logs are streamed to the panel via Server-Sent Events at `/api/logs`.
- **Database**: Utilizes SQLite via Sequelize, with support for MongoDB. Data persistence relies on atomic writes for all critical files to prevent data corruption during unexpected shutdowns.
- **Language Support**: Internationalization (i18n) is handled via `languages/` files.
- **API Enhancements**: `nkxfcaModernizer.js` provides an enhancement layer over the base FCA API, incorporating rate-limiting, caching, and anti-suspension features.

## External Dependencies
- **Facebook Messenger API**: Primary communication platform, accessed via `@neoaz07/nkxfca`.
- **Express / Fastify**: Web server frameworks for the management panel.
- **Mongoose / Sequelize / SQLite3**: Database ORMs and drivers for data storage.
- **Canvas / Jimp**: Image manipulation libraries.
- **YTDL-core**: For YouTube video downloading.
- **Axios**: HTTP client for external requests.
- **Chalk**: Terminal string styling.
- **Moment-timezone**: Date and time manipulation.
- **Telegram / Discord**: Optional integration for operator notifications.