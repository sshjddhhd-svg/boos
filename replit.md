# ZAO Bot — Replit Environment

## Overview
ZAO is a Facebook Messenger bot platform with a web management panel.
- **Entry point**: `node Main.js` (launcher + web panel on port 5000)
- **Bot process**: `ZAO.js` (spawned by Main.js as a child process)
- **Panel URL**: the Replit webview (port 5000)

## Architecture
```
Main.js          — Unified launcher + watchdog + HTTP panel server (port 5000)
ZAO.js           — Bot core: loads config, DB, commands, events, starts listener
includes/        — Core bot logic
  Emalogin/      — Multi-account login module (3 tiers)
  login/         — Session helpers (parseAppState, autoRelogin, statePersist)
  zaoCookiePatcher.js  — Patches FCA API for full cookie-session support
  nkxfcaModernizer.js  — API enhancement layer (rate-limiting, caching, anti-suspension)
  antiSuspension.js    — Account protection module
  fcaClient.js         — Promise wrapper around @neoaz07/nkxfca
SCRIPTS/ZAO-CMDS/ — Command modules (one .js per command)
SCRIPTS/ZAO-EVTS/ — Event handler modules
DB/               — Database controllers (SQLite via Sequelize + MongoDB support)
panel/            — Web dashboard frontend (index.html)
languages/        — i18n language files
```

## Multi-Account Login System
The bot supports 3 account tiers that are tried in order on startup or session failure:

| Tier | Cookie File      | Alt Cookie File | Creds File         | Notes |
|------|------------------|-----------------|--------------------|-------|
| 1    | ZAO-STATE.json   | alt.json        | ZAO-STATEC.json    | + ZAO-SETTINGS.json email/password as last resort |
| 2    | ZAO-STATEX.json  | altx.json       | ZAO-STATEXC.json   | secondary account |
| 3    | ZAO-STATEV.json  | altv.json       | ZAO-STATEVC.json   | tertiary account |

**Per-tier login order:** main cookie file → alt cookie file → creds file → (Tier 1 only) ZAO-SETTINGS.json credentials

**Creds file format** (`ZAO-STATEC.json`, `ZAO-STATEXC.json`, `ZAO-STATEVC.json`):
```json
{ "email": "user@example.com", "password": "yourpassword" }
```

- On success, fresh cookies are written back to both cookie files of that tier
- Files that don't exist are skipped gracefully — you only need the files for accounts you want to use
- When credentials login succeeds, new cookies are saved automatically for faster future boots

## Cookie Patcher (includes/zaoCookiePatcher.js)
Applied after every successful login:
- Fixes FCA anti-suspension false-positive signals (generic errors no longer trip the circuit breaker)
- Ensures cookie persistence after every `getAppState()` call
- Provides `getBotInfo` shim for cookie-only sessions
- Protects `setOptions` from accidentally disabling core features

## Key Config Files
- `ZAO-SETTINGS.json` — main bot configuration (prefix, admins, features, API keys)
- `ZAO-STATE.json` — primary Facebook session cookies (Tier 1)
- `alt.json` — backup for Tier 1 cookies
- `ZAO-STATEX.json` — Tier 2 cookies (optional)
- `altx.json` — Tier 2 backup (optional)
- `ZAO-STATEV.json` — Tier 3 cookies (optional)
- `altv.json` — Tier 3 backup (optional)

## Operator Notifications & Stealth (ported from sister bots)
Three additional opt-in modules live in `includes/`:

| Module | Source bot | Default | Configured via |
|---|---|---|---|
| `notiWhenListenError.js` | `white/bot/login/handlerWhenListenHasError.js` | OFF | `notiWhenListenMqttError` block — Telegram bot or Discord webhook |
| `graphqlVisit.js` | `seikobot/utils/keepalive.js` | ON | (no config — runs every 30–120 min when API is live) |
| `autoUptime.js` | `white/bot/autoUptime.js` | OFF | `autoUptime` block — external URL pinger for free hosts |
| `handle/handleRefresh.js` | `seikobot/includes/handle/handleRefresh.js` | ON | (no config — fires on any `log:*` event) |
| `syncAllGroups.js` | `holo/artifacts/api-server/src/bot/bot.ts` (idea, JS rewrite) | ON | (no config — fires once 8 s after first successful login) |
| `autoLockGuard.js` | new (anti-raid) | ON | `autoLock` block — threshold, window, auto-unlock minutes |

### Auto-lock raid guard
`autoLockGuard.record(senderID)` is called from `handleCommand.js` on every
non-admin command attempt. It tracks attempts in a sliding window and, when
the threshold is breached, sets `global.lockBot = true` so the existing
lockBot check at the top of `handleCommand.js` silently drops every
non-admin command. Admins always bypass the lock.

Defaults: 15 commands in 30 seconds → lock for 10 minutes (then auto-unlock).
Tune via the `autoLock` block in `ZAO-SETTINGS.json`. Setting
`unlockAfterMinutes: 0` means the lock stays until manually cleared.

Manual lock control via panel:
- `GET  /bot/lock`               — returns `{ locked, autoLocked, recentAttempts, … }`
- `POST /bot/lock { value:true }` — manual lock
- `POST /bot/lock { value:false }`— manual unlock (also clears the auto-unlock timer)

When the lock fires, an alert is pushed through `notiWhenListenError` if the
operator has Telegram or Discord channels configured (silent otherwise).

`notiWhenListenError.notify(err, reason)` is invoked from:
- `handlerWhenListenHasError` (both session-expired and generic listen errors)
- the global `unhandledRejection` handler when the rejection looks auth-related

It throttles by `minIntervalMinutes` (default 10) so a flood of identical errors
won't spam channels. Until the operator fills in `botToken` / `webhookUrl` and
flips `enable: true`, the module is a silent no-op.

`graphqlVisit` rides on the live FCA `httpPost` to call
`CometNotificationsDropdownQuery` — the same query the real Messenger web client
issues when a user opens the notifications dropdown. Combined with the keep-alive
ping (8–18 min) and the simple `?sk=notifications` GET, this gives the session
three different traffic flavours so it's harder to fingerprint as a bot.

`autoUptime` is for users on Render/Glitch/Replit-deploy free tiers that need an
external heartbeat. Auto-detects `REPLIT_DEV_DOMAIN` / `REPL_SLUG` if `url` is
blank. Off by default because Main.js already pings localhost every 10 s for the
internal watchdog.

## Dependencies
Key npm packages: `@neoaz07/nkxfca`, `express`, `fastify`, `mongoose`, `sequelize`,
`sqlite3`, `canvas`, `jimp`, `ytdl-core`, `axios`, `chalk`, `moment-timezone`

## Development
- The workflow runs `node Main.js` on port 5000
- Main.js automatically restarts ZAO.js on crash (watchdog with exponential backoff)
- Logs stream to the panel via Server-Sent Events at `/api/logs`

## Recent Bug Fixes
- **ZAO.js language file boot crash**: `readFileSync` for the language file
  ran with no try/catch. A missing or mistyped `language` value in
  `ZAO-SETTINGS.json` (e.g. `"english"` instead of `"en"`) crashed the entire
  process at boot with no useful log. Now wrapped with a fall-back to
  `en.lang`, and a final fall-back to an empty file so the bot still starts
  (`getText` already returns a diagnostic stub for missing keys).
- **SCRIPTS/ZAO-CMDS/ai.js `global.zaoHistory` memory leak**: the in-memory
  Groq chat history was never pruned — every replying user accumulated up to
  20 messages forever, and dormant entries persisted for the lifetime of the
  process. Added a 30-min sweeper that drops sessions older than 6 h and
  LRU-evicts down to 500 users. Each session now records `lastTouched` on
  every read/write so the sweeper can age them out cleanly.
- **Main.js SSE iteration**: `appendLog()` did `for (const client of sseClients)`
  while calling `sseClients.delete(client)` from the catch. The behaviour
  worked in V8 today but relied on implementation detail. Snapshotted into
  `Array.from(sseClients)` so the live iterator is never mutated.

## Bug Fix Audit — 2026-04-30 Round 2
Targeted scan of dispatcher / database / event paths after Round 1.
Two real bugs (one wrong-behavior, one unhandled-rejection) confirmed and
fixed; explorer-flagged items in `keepAlive.js`, `mqttHealthCheck.js`,
`Main.js`, and the `Object.create(api)` wrappers were re-verified and
ruled out as non-bugs in current code paths.

- **`includes/handle/handleCreateDatabase.js` shadow-cached new users.**
  When a brand-new sender's `Users.getInfo` returned null/undefined or
  threw, the code at line 92 had already pushed `senderID` into
  `global.data.allUserID`, then crashed on `infoUsers.name` and the
  silent catch swallowed the error. Result: the user lived in the
  in-memory cache forever with **no matching DB row**. Every
  subsequent message skipped the create branch, fell through to the
  `!userName.has` branch, and `setData` no-op'd silently — the user
  permanently had no profile, no currency record, blank `/profile`,
  etc. Now: fall back to a `User_<id>` placeholder so the row is
  always created (real name fills in on next message via the
  `!userName.has` path), and on `createData` failure roll back the
  `allUserID.push` so the next message retries cleanly.
- **`includes/listen.js` unhandled rejection from `handleRefresh`.**
  The `case "event"` branch wrapped `storedRefresh({ event })` in a
  synchronous `try/catch`, but `handleRefresh` is `async` and rejects
  on `Threads.getData`/`setData`/`delData` failures (very common during
  DB hiccups, admin add/remove storms, or while the bot is being
  removed from a thread). Sync `try/catch` cannot catch promise
  rejections, so each failure became an `unhandledRejection` warning
  and risks process termination on stricter Node versions. Now
  attaches a real `.catch(_ => {})` to the returned promise.
- **handleCommand.js cooldown crash**: lines 208–210 referenced `client.cooldowns`
  but `client` was never declared in scope — the destructure on line 26 only
  exposes `commands` and `cooldowns`. Every command would have thrown
  `ReferenceError: client is not defined` on first invocation, caught by the
  outer try/catch and reported as `commandError` to the user. Fixed to use the
  destructured `cooldowns` directly. The latent bug never surfaced in this
  session because stale Facebook cookies prevented login from succeeding, so no
  command ever fired.

- **DB/controller/threadsData.js hardcoded poison fallback**: when
  `api.getThreadInfo(threadID)` failed, the `create_` path silently fell back to
  a hardcoded `threadInfo` object pinned to thread `6540332652744904`, then
  wrote that polluted record into the DB under the *real* failing thread's ID.
  Replaced with a clean throw of `THREAD_INFO_UNAVAILABLE`, which
  `handleCreateDatabase.js` already handles by removing the threadID from
  `allThreadID` so the next event will retry cleanly. Also added defensive
  `Array.isArray` / object guards on `adminIDs`, `userInfo`, `nicknames` for
  partial responses.
- **DB/controller/usersData.js concurrent-create hang**: when two messages from
  the same user arrived back-to-back, the second call did
  `return findInCreatingData.promise;` *inside* the `new Promise(async ...)`
  executor — returning a value from an async executor is ignored, `resolve()`
  was never called, and every subsequent caller hung forever. Fixed to
  `return resolve(findInCreatingData.promise);` mirroring the threadsData.js
  pattern.
- **DB/controller/{usersData,threadsData}.js splice(-1, 1) bug**: cleanup did
  `creatingData.splice(findIndex(...), 1)`. When the entry was already removed
  `findIndex` returns `-1`, and `splice(-1, 1)` deletes the LAST element of the
  queue — an unrelated in-flight create for a different ID. Guarded with
  `if (_idx !== -1)`.
- **DB/controller/usersData.js null-userInfo crash**: `(await api.getUserInfo(userID))[userID]`
  threw `Cannot read property 'userID' of null` whenever Facebook returned null
  (suspended account, network blip, rate limit). Both `create_` and
  `refreshInfo` now null-check the response and throw a clean
  `USER_INFO_UNAVAILABLE` so the caller can retry.

## Round 2 Bug Fixes — Tier Switching & Persistence

### Crash-retry policy (per user request)
**Main.js watchdog** now uses a 10-minute interval between crash restart
attempts instead of 3-30 second exponential backoff. Specifically:
- Clean exit (autoRelogin success) → restart in 1 second
- First crash with short uptime → 30-second grace retry (handles transient blips)
- Every subsequent crash → wait 10 minutes before respawn
- If the bot stayed up ≥ 10 minutes before crashing, the counter resets,
  so a healthy bot that occasionally crashes is not penalised
This stops the watchdog hammering Facebook with rapid login bursts (the
single biggest cause of permanent account bans) and gives the tier-
switching logic a full breath cycle between attempts.

### Atomic writes everywhere — `utils/atomicWrite.js`
New helper that writes to a sibling temp file, fsyncs, then renames into
place (POSIX-atomic). Now used by every disk write that touches durable
state:
- `DB/controller/{usersData,threadsData,globalData}.js` — the JSON DB
  rewrites the entire file on every save. A SIGKILL mid-write would
  truncate the dataset; atomic writes guarantee the prior good copy is
  preserved if the new write doesn't complete.
- `includes/login/autoRelogin.js` — `saveState()` and `writePersistedTier()`
- `includes/Emalogin/index.js` — initial `saveState()` and `writePersistedTier()`
- `includes/login/statePersist.js` — pending callbacks snapshot
- `includes/zaoCookiePatcher.js` — token-refresh cookie persistence (this
  one fires constantly and used to race with itself)
- `Main.js` — `/api/config` and `/api/account` POST handlers, plus
  `restoreCookies()`
- `ZAO.js` — all 12 cookie/state writes (memory-guard restart, graceful
  shutdown, alt-save interval, uncaught-exception cookie save, motor
  state, motor2 state, nickname locks, nicknames state)

### Tier switching bugs

- **`forceTierSwitch` only tried ONE tier then bailed.** If Tier 2 was
  dead and the bot was on Tier 1, the health monitor would call
  `forceTierSwitch`, fail at Tier 2, set `retryCount = MAX_RETRIES`, and
  return. Subsequent calls still saw `activeAccountTier = 1`, so they
  kept trying Tier 2 again forever and Tier 3 was never reached. Rewrote
  the function to walk forward through every remaining tier in a single
  call.
- **`forceTierSwitch` jammed `isAttempting = true` on save failure.**
  If login succeeded but `saveState()` threw, the catch block never
  reset the flag, so every future relogin call returned "already in
  progress" forever. Now the catch block resets the flag.
- **`restoreCookies` only knew about Tier 1 files.** A corrupt
  `ZAO-STATEX.json` or `ZAO-STATEV.json` was never restored from its
  sibling alt file, so a crash on Tier 2 or 3 would permanently nuke
  that tier on disk. Now iterates through all three tier pairs.

## Security/Protection Audit — 2026-04-28 (continued)
Round 2 fixes after re-audit of the protection stack:
- **`motorSafeSend.js` `_activeLoops` set leak.** The loop bookkeeping set
  was added to but never removed when `tick()` exited via `consecErrors`
  early-return or via the `else` branch in the `finally` clause, so dead
  thread IDs accumulated forever. Added `_cleanupHandle()` that drops the
  ID from `_activeLoops` and is invoked from both code paths.
- **`handleCreateDatabase.js` `threadRequestCooldown` Map leak.** Per-thread
  cooldown timestamps were inserted but never pruned, so over weeks the
  Map grew unbounded. Added `_ensureCooldownPruner()` that runs every
  10 minutes (unref'd) and drops entries older than 5× the cooldown.
- **`notiWhenListenError.js` token leakage in axios error logs.** A
  failing Telegram or Discord webhook call could echo back the request
  URL via `error.message`, exposing `bot<TOKEN>` and Discord webhook
  IDs/tokens in plain text logs. Added `_redactSecrets()` that strips
  both forms before logging, applied in both Telegram and Discord
  catch branches.
- **`mqttHealthCheck.js` `restartCount` increments without an actual
  restart.** When `_restartListener` wasn't wired up yet, the watcher
  still incremented `restartCount` and burned its `maxRestarts` quota,
  silently disabling itself after `maxRestarts` boot cycles. Now early-
  returns and rolls back the count when the function isn't available.
- **`accountHealthMonitor.js` status-broadcast `setInterval` was never
  tracked or cleared, and fired during relogin.** Stored the handle in
  `_statusBroadcastTimer`, clear it in `_stop()`, unref'd it, and the
  interval now skips the send while `global.isRelogining` is true and
  uses the live `global._botApi` reference instead of the captured one.
- **`autoLockGuard.js` stale unlock timer on manual lock.** `setLock(true)`
  didn't cancel a pending `_unlockTimer`, leaving a wasted handle and a
  potential race with future `_scheduleUnlock()` calls. Now cleared
  unconditionally at the top of `setLock()`.
- **`keepAlive.js` `getCookieStr` unguarded.** A throw from
  `api.getAppState()` during a tier swap killed the keep-alive cycle
  until next process restart. Wrapped in try/catch returning `null`
  and added defensive checks on `appState` shape.

## 2026-04-28 — `nicknames.js` ↔ `cp.js` (التحكم) linkage fix

- **`api.setTitle is not a function` in `cp.js` line 570.** The bot uses
  `@neoaz07/nkxfca` which exposes the MQTT group-name change as
  `api.gcname(newName, threadID, callback, initiatorID)` — there is no
  `api.setTitle`. Replaced the call with a new `gcnameP()` Promise
  wrapper inside `cp.js` that mirrors the helper already used by `nm.js`.
- **Stale api handle inside `cp.js`.** The `group_lock_bot_nick` and
  `group_set_user_nick` flows reached `api.changeNickname` directly on
  the captured handler `api`, which goes stale across tier swaps.
  Introduced `_live(api)` returning `global._botApi || api` and routed
  both calls through a `changeNicknameP()` wrapper.
- **`nicknames.js` participants cache stayed stale up to 5 minutes after
  someone joined or left the group.** Added a `log:subscribe` /
  `log:unsubscribe` branch in `handleEvent` that immediately invalidates
  `_participantsCache` for that thread, so the 500 ms sweep picks up
  the new roster on the next tick.
- **New joiners weren't named instantly under `scope:"all"` locks.** Same
  branch now pushes `lock.nickname` to every `addedParticipants` entry
  on `log:subscribe` (gated on MQTT health), so joiners see the locked
  nickname before the sweep cycles around.
