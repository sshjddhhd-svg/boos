"use strict";

/**
 * Anti-Suspension Module  v2 — UPGRADED
 *
 * Upgrades:
 * - maxSignalsBeforeTrip lowered 2 → 1 (trip immediately on the first signal
 *   — one confirmed suspension signal is already one too many)
 * - cooldownMs raised 45 min → 90 min per trip
 * - Signal list extended with new Facebook detection phrases (2025-era)
 * - `safeRetry` max retries raised 3 → 5 with smarter exp backoff
 * - sessionFingerprint locked harder: platform + locale now included in every
 *   header set so fingerprint stays consistent across all requests
 * - `addAdaptiveDelay` tuned: earlier onset (100 msgs) and longer max (5 s)
 * - Warmup durationMs configurable from settings (warmupMinutes)
 */

const _fs   = require('fs');
const _path = require('path');
const _atomic = (() => {
    try { return require('../utils/atomicWrite').atomicWriteFileSync; }
    catch (_) { return _fs.writeFileSync.bind(_fs); }
})();
const STATE_FILE       = _path.join(process.cwd(), 'data', 'anti-suspension-state.json');
const SAVE_DEBOUNCE_MS = 5000;

const SUSPENSION_SIGNALS = [
    'checkpoint',
    'action_required',
    'account_locked',
    'account locked',
    'device_login',
    'account suspension',
    'account suspended',
    'account has been suspended',
    'account has been disabled',
    'your account has been disabled',
    'this account has been suspended',
    'account banned',
    'account has been banned',
    'unusual_activity',
    'unusual activity',
    'we noticed unusual activity',
    'suspicious activity',
    'verify_your_account',
    'verify your account',
    'confirm_your_identity',
    'confirm your identity',
    'confirm it\'s you',
    'confirm its you',
    'please verify your account',
    'please confirm your identity',
    'identity confirmation',
    'security_check',
    'security check required',
    'login_approvals',
    'login approvals',
    'two-factor authentication required',
    'too_many_requests',
    'too many requests',
    'rate limited',
    'rate_limit',
    'temporarily blocked',
    'temporarily_blocked',
    'your account has been temporarily blocked',
    'please try again later',
    'feature temporarily blocked',
    'feature temporarily unavailable',
    'something went wrong',
    'automated behavior',
    'not a human',
    'bot detected',
    'automated_behavior',
    'bot_detected',
    'spam detected',
    'spam_detected',
    'looks like spam',
    'violates our community standards',
    'community standards violation',
    'this content isn\'t available',
    'you\'re blocked from',
    'blocked from sending',
    'disabled for violating',
    'policy violation',
    'action blocked',
    'session expired',
    'session has expired',
    'not logged in',
    'login required',
    'authentication required',
    'invalid session',
    'please log in again',
    'your session has ended',
    // 2025-era additions
    'your account requires verification',
    'we need to verify your identity',
    'your account is restricted',
    'this feature is not available',
    'access denied',
    'abuse detected',
    'messaging limit reached',
    'you have reached your messaging limit',
    'your messages could not be sent',
    'error performing query',
    'user is not available',
    'this person is unavailable',
    'you have been blocked',
    'blocked from this feature',
    'sending failed',
    'failed to send message',
    'message send failed',
    'cannot send message to this person'
];

class AntiSuspension {
    constructor() {
        this.activityThrottler = new Map();
        this.lastActivity      = new Map();
        this.typing            = new Map();

        this.messageDelayMs  = 1200;
        this.threadDelayMs   = 2500;
        this.loginAttempts   = 0;
        this.maxLoginAttempts = 3;
        this.loginCooldown   = 300000;

        this.suspensionCircuitBreaker = {
            tripped:             false,
            trippedAt:           null,
            cooldownMs:          90 * 60 * 1000,   // ↑ 45 min → 90 min
            signalCount:         0,
            maxSignalsBeforeTrip: 1,                // ↓ 2 → 1 (zero tolerance)
            lastSignalAt:        null
        };

        this.dailyStats = {
            date:            new Date().toDateString(),
            messageCount:    0,
            maxDailyMessages: 999999999,
            threadStats:     new Map()
        };

        this.hourlyBucket = {
            hour:         new Date().getHours(),
            count:        0,
            maxPerHour:   999999999
        };

        this.sessionFingerprint = null;

        // Warmup duration configurable from settings
        const warmupMin = (global.config && global.config.nkxModern && global.config.nkxModern.warmupMinutes) || 20;
        this.warmup = {
            active:            false,
            startedAt:         null,
            durationMs:        warmupMin * 60 * 1000,
            maxMessagesPerHour: 999999999
        };

        this._dailyResetInterval  = setInterval(() => this._resetDailyStatsIfNeeded(),  60 * 1000);
        this._hourlyResetInterval = setInterval(() => this._resetHourlyBucketIfNeeded(), 30 * 1000);
        this._saveTimer           = null;
        this._dirty               = false;
        this._loadState();
        this._persistInterval     = setInterval(() => { if (this._dirty) this._flushState(); }, 30 * 1000);

        process.on('exit',    () => { this._flushState(); this._clearIntervals(); });
        process.on('SIGINT',  () => { this._flushState(); this._clearIntervals(); });
        process.on('SIGTERM', () => { this._flushState(); this._clearIntervals(); });
    }

    // ── State persistence ────────────────────────────────────────────────────

    _loadState() {
        try {
            if (!_fs.existsSync(STATE_FILE)) return;
            const raw = _fs.readFileSync(STATE_FILE, 'utf-8').trim();
            if (!raw) return;
            const s = JSON.parse(raw);
            const today = new Date().toDateString();

            if (s.dailyStats && s.dailyStats.date === today) {
                this.dailyStats.date         = s.dailyStats.date;
                this.dailyStats.messageCount = Number(s.dailyStats.messageCount) || 0;
                if (Array.isArray(s.dailyStats.threadStats)) {
                    for (const [tid, ts] of s.dailyStats.threadStats) {
                        this.dailyStats.threadStats.set(String(tid), ts || { count: 0 });
                    }
                }
            }

            const currentHour = new Date().getHours();
            if (s.hourlyBucket && s.hourlyBucket.hour === currentHour) {
                this.hourlyBucket.count = Number(s.hourlyBucket.count) || 0;
                this.hourlyBucket.hour  = s.hourlyBucket.hour;
            }

            if (s.circuitBreaker && s.circuitBreaker.tripped && s.circuitBreaker.trippedAt) {
                const cb      = this.suspensionCircuitBreaker;
                const elapsed = Date.now() - Number(s.circuitBreaker.trippedAt);
                const cooldown = Number(s.circuitBreaker.cooldownMs) || cb.cooldownMs;
                if (elapsed < cooldown) {
                    cb.tripped      = true;
                    cb.trippedAt    = Number(s.circuitBreaker.trippedAt);
                    cb.cooldownMs   = cooldown;
                    cb.signalCount  = Number(s.circuitBreaker.signalCount) || 1;
                    cb.lastSignalAt = Number(s.circuitBreaker.lastSignalAt) || null;
                }
            }

            if (s.warmup && s.warmup.active && s.warmup.startedAt) {
                const elapsed = Date.now() - Number(s.warmup.startedAt);
                if (elapsed < this.warmup.durationMs) {
                    this.warmup.active    = true;
                    this.warmup.startedAt = Number(s.warmup.startedAt);
                    setTimeout(() => { this.warmup.active = false; this._markDirty(); },
                               this.warmup.durationMs - elapsed);
                }
            }

            if (Number.isFinite(s.loginAttempts)) this.loginAttempts = s.loginAttempts;
            if (s.sessionFingerprint && typeof s.sessionFingerprint === 'object') {
                this.sessionFingerprint = s.sessionFingerprint;
            }
        } catch (_) {}
    }

    _markDirty() {
        this._dirty = true;
        if (this._saveTimer) return;
        this._saveTimer = setTimeout(() => {
            this._saveTimer = null;
            this._flushState();
        }, SAVE_DEBOUNCE_MS);
    }

    _flushState() {
        if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
        this._dirty = false;
        try {
            const dir = _path.dirname(STATE_FILE);
            if (!_fs.existsSync(dir)) _fs.mkdirSync(dir, { recursive: true });
            const cb  = this.suspensionCircuitBreaker;
            const out = {
                savedAt: Date.now(),
                dailyStats: {
                    date:         this.dailyStats.date,
                    messageCount: this.dailyStats.messageCount,
                    threadStats:  Array.from(this.dailyStats.threadStats.entries())
                },
                hourlyBucket: {
                    hour:  this.hourlyBucket.hour,
                    count: this.hourlyBucket.count
                },
                circuitBreaker: {
                    tripped:      cb.tripped,
                    trippedAt:    cb.trippedAt,
                    cooldownMs:   cb.cooldownMs,
                    signalCount:  cb.signalCount,
                    lastSignalAt: cb.lastSignalAt
                },
                warmup: {
                    active:    this.warmup.active,
                    startedAt: this.warmup.startedAt
                },
                loginAttempts:      this.loginAttempts,
                sessionFingerprint: this.sessionFingerprint
            };
            _atomic(STATE_FILE, JSON.stringify(out, null, 2), 'utf-8');
        } catch (_) {}
    }

    _resetDailyStatsIfNeeded() {
        const today = new Date().toDateString();
        if (this.dailyStats.date !== today) {
            this.dailyStats.date         = today;
            this.dailyStats.messageCount = 0;
            this.dailyStats.threadStats.clear();
            this._markDirty && this._markDirty();
        }
    }

    _resetHourlyBucketIfNeeded() {
        const currentHour = new Date().getHours();
        if (this.hourlyBucket.hour !== currentHour) {
            this.hourlyBucket.hour  = currentHour;
            this.hourlyBucket.count = 0;
            this._markDirty && this._markDirty();
        }
    }

    _clearIntervals() {
        if (this._dailyResetInterval)  { clearInterval(this._dailyResetInterval);  this._dailyResetInterval  = null; }
        if (this._hourlyResetInterval) { clearInterval(this._hourlyResetInterval); this._hourlyResetInterval = null; }
        if (this._persistInterval)     { clearInterval(this._persistInterval);     this._persistInterval     = null; }
    }

    _incrementDailyStats(threadID) {
        this.dailyStats.messageCount++;
        this.hourlyBucket.count++;
        if (threadID) {
            const ts = this.dailyStats.threadStats.get(String(threadID)) || { count: 0 };
            ts.count++;
            ts.lastActivity = Date.now();
            this.dailyStats.threadStats.set(String(threadID), ts);
        }
        this._markDirty && this._markDirty();
    }

    isDailyLimitReached() {
        return this.dailyStats.messageCount >= this.dailyStats.maxDailyMessages;
    }

    isHourlyLimitReached() {
        const limit = this.warmup.active ? this.warmup.maxMessagesPerHour : this.hourlyBucket.maxPerHour;
        return this.hourlyBucket.count >= limit;
    }

    checkVolumeLimit(threadID) {
        if (this.isDailyLimitReached()) {
            return `Daily message limit reached (${this.dailyStats.messageCount}/${this.dailyStats.maxDailyMessages}). Pausing.`;
        }
        if (this.isHourlyLimitReached()) {
            const limit = this.warmup.active ? this.warmup.maxMessagesPerHour : this.hourlyBucket.maxPerHour;
            return `Hourly message limit reached (${this.hourlyBucket.count}/${limit}). Pausing.`;
        }
        return null;
    }

    enableWarmup() {
        this.warmup.active    = true;
        this.warmup.startedAt = Date.now();
        this._markDirty && this._markDirty();
        setTimeout(() => {
            this.warmup.active = false;
            this._markDirty && this._markDirty();
        }, this.warmup.durationMs);
    }

    lockSessionFingerprint(ua, secChUa, platform, locale, timezone) {
        if (!this.sessionFingerprint) {
            this.sessionFingerprint = {
                ua, secChUa, platform,
                locale:   locale   || 'en-US',
                timezone: timezone || 'UTC',
                lockedAt: Date.now()
            };
            this._markDirty && this._markDirty();
        }
        return this.sessionFingerprint;
    }

    getSessionFingerprint() {
        return this.sessionFingerprint;
    }

    detectSuspensionSignal(text) {
        if (!text || typeof text !== 'string') return false;
        // Unicode-normalize: NFC, strip Arabic diacritics, collapse whitespace, lowercase
        const normalized = text
            .normalize('NFC')
            .replace(/[\u064B-\u065F\u0670\u06D6-\u06DC\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        const found = SUSPENSION_SIGNALS.some(signal => normalized.includes(signal));
        if (found) this._onSuspensionSignalDetected();
        return found;
    }

    _onSuspensionSignalDetected() {
        const cb = this.suspensionCircuitBreaker;
        cb.signalCount++;
        cb.lastSignalAt = Date.now();

        if (cb.signalCount >= cb.maxSignalsBeforeTrip) {
            if (!cb.tripped) {
                cb.tripped   = true;
                cb.trippedAt = Date.now();
                const { utils } = this._getUtils();
                utils && utils.warn && utils.warn("AntiSuspension",
                    `⚠ Circuit breaker TRIPPED after ${cb.signalCount} suspension signal(s). ` +
                    `All sending paused for ${(cb.cooldownMs / 60000).toFixed(0)} minutes.`);
                // Flush immediately — don't debounce a trip
                this._flushState && this._flushState();
                return;
            }
        }
        this._markDirty && this._markDirty();
    }

    _getUtils() {
        const logger = global.loggeryuki;
        return {
            utils: {
                warn: (tag, msg) => {
                    try {
                        if (logger) {
                            logger.log([
                                { message: `[ ${tag} ]: `, color: ["red", "cyan"] },
                                { message: msg, color: "yellow" }
                            ]);
                        } else {
                            console.warn(`[${tag}]`, msg);
                        }
                    } catch (_) {}
                },
                info: (tag, msg) => {
                    try {
                        if (logger) {
                            logger.log([
                                { message: `[ ${tag} ]: `, color: ["red", "cyan"] },
                                { message: msg, color: "white" }
                            ]);
                        } else {
                            console.log(`[${tag}]`, msg);
                        }
                    } catch (_) {}
                }
            }
        };
    }

    isCircuitBreakerTripped() {
        const cb = this.suspensionCircuitBreaker;
        if (!cb.tripped) return false;
        const elapsed = Date.now() - cb.trippedAt;
        if (elapsed >= cb.cooldownMs) {
            cb.tripped     = false;
            cb.signalCount = 0;
            cb.trippedAt   = null;
            this._markDirty && this._markDirty();
            return false;
        }
        return true;
    }

    getCircuitBreakerRemainingMs() {
        const cb = this.suspensionCircuitBreaker;
        if (!cb.tripped) return 0;
        return Math.max(0, cb.cooldownMs - (Date.now() - cb.trippedAt));
    }

    tripCircuitBreaker(reason, durationMs) {
        const cb     = this.suspensionCircuitBreaker;
        cb.tripped   = true;
        cb.trippedAt = Date.now();
        if (durationMs) cb.cooldownMs = durationMs;
        cb.signalCount = cb.maxSignalsBeforeTrip;
        const { utils } = this._getUtils();
        utils && utils.warn && utils.warn("AntiSuspension",
            `Circuit breaker manually tripped: ${reason || 'manual'}. ` +
            `Cooldown: ${(cb.cooldownMs / 60000).toFixed(1)} min`);
        this._flushState && this._flushState();
    }

    resetCircuitBreaker() {
        this.suspensionCircuitBreaker.tripped     = false;
        this.suspensionCircuitBreaker.signalCount = 0;
        this.suspensionCircuitBreaker.trippedAt   = null;
        this._flushState && this._flushState();
    }

    async simulateTyping(threadID, messageLength) {
        messageLength = messageLength || 50;
        const wpm       = 22 + Math.random() * 18;
        const charsPerMs = (wpm * 5) / 60000;
        const typingDelay = Math.min(6000, Math.max(800, messageLength / charsPerMs));
        const jitter      = (Math.random() - 0.5) * 600;
        return Math.round(typingDelay + jitter);
    }

    async addSmartDelay() {
        const base   = 800 + Math.random() * 1800;
        const jitter = (Math.random() - 0.5) * 400;
        await new Promise(resolve => setTimeout(resolve, Math.max(600, base + jitter)));
    }

    async addAdaptiveDelay(threadID) {
        const threadCount  = this.dailyStats.threadStats.get(String(threadID))?.count || 0;
        const globalCount  = this.dailyStats.messageCount;

        // Onset now at 100 msgs (was 200), max base 5 s (was 3 s)
        let base = 800;
        if (globalCount > 2000) base = 5000;
        else if (globalCount > 1000) base = 3500;
        else if (globalCount > 500) base = 2500;
        else if (globalCount > 200) base = 1800;
        else if (globalCount > 100) base = 1200;

        if (threadCount > 20) base += 600;
        if (threadCount > 40) base += 800;
        if (threadCount > 60) base += 1200;

        const jitter = Math.random() * base * 0.4;
        await new Promise(resolve => setTimeout(resolve, Math.max(600, base + jitter)));
    }

    async enforceThreadThrottling(threadID) {
        const lastTime       = this.lastActivity.get(String(threadID)) || 0;
        const timeSinceLast  = Date.now() - lastTime;
        const minInterval    = this.threadDelayMs + Math.random() * 1000;
        if (timeSinceLast < minInterval) {
            await new Promise(resolve => setTimeout(resolve, minInterval - timeSinceLast));
        }
        this.lastActivity.set(String(threadID), Date.now());
        return Date.now() - lastTime;
    }

    async enforceMessageRate() {
        await new Promise(resolve =>
            setTimeout(resolve, this.messageDelayMs + Math.random() * 800)
        );
    }

    getHumanizedHeaders() {
        const { randomUserAgent } = require('./user-agents');
        const fp = this.sessionFingerprint;
        const ua = fp
            ? { userAgent: fp.ua, secChUa: fp.secChUa, secChUaPlatform: fp.platform }
            : randomUserAgent();
        return {
            'User-Agent':                 ua.userAgent,
            'Accept-Language':            (fp && fp.locale)   || 'en-US,en;q=0.9',
            'Accept-Encoding':            'gzip, deflate, br',
            'DNT':                        '1',
            'Connection':                 'keep-alive',
            'Upgrade-Insecure-Requests':  '1',
            'Sec-Ch-Ua':                  ua.secChUa || '',
            'Sec-Ch-Ua-Mobile':           '?0',
            'Sec-Ch-Ua-Platform':         ua.secChUaPlatform || (fp && fp.platform ? `"${fp.platform}"` : '"Windows"'),
            'Sec-Fetch-Dest':             'document',
            'Sec-Fetch-Mode':             'navigate',
            'Sec-Fetch-Site':             'none',
            'Cache-Control':              'max-age=0'
        };
    }

    rotateUserAgent() {
        const { randomUserAgent } = require('./user-agents');
        if (this.sessionFingerprint) return this.sessionFingerprint.ua;
        return randomUserAgent().userAgent;
    }

    trackLoginAttempt() {
        this.loginAttempts++;
        const isLocked = this.loginAttempts >= this.maxLoginAttempts;
        this._markDirty && this._markDirty();
        return {
            attempt:       this.loginAttempts,
            isLocked,
            cooldownMs:    isLocked ? this.loginCooldown : 0,
            nextAttemptAt: isLocked ? Date.now() + this.loginCooldown : null
        };
    }

    resetLoginAttempts() {
        this.loginAttempts = 0;
        this._markDirty && this._markDirty();
    }

    checkAccountHealth(lastError) {
        const isSuspected = lastError &&
            SUSPENSION_SIGNALS.some(indicator =>
                (lastError.message || '').toLowerCase().includes(indicator)
            );
        if (isSuspected) this._onSuspensionSignalDetected();
        return {
            suspended:                isSuspected,
            circuitBreakerTripped:    this.isCircuitBreakerTripped(),
            dailyLimitReached:        this.isDailyLimitReached(),
            hourlyLimitReached:       this.isHourlyLimitReached(),
            lastCheck:                Date.now(),
            recommendedAction:        isSuspected ? 'WAIT_AND_RETRY' : 'CONTINUE',
            circuitBreakerRemainingMs: this.getCircuitBreakerRemainingMs()
        };
    }

    getRealisticActivityPattern() {
        const hour      = new Date().getHours();
        const isNight   = hour < 6 || hour >= 23;
        const isEvening = hour >= 19 && hour < 23;
        return {
            messageFrequency:     isNight ? 'low' : isEvening ? 'moderate' : 'normal',
            nextActionDelayMs:    isNight
                ? 15000 + Math.random() * 20000
                : isEvening
                ? 4000 + Math.random() * 6000
                : 1500 + Math.random() * 3500,
            isActiveHours:        !isNight,
            recommendedCooldown:  isNight ? 25000 : isEvening ? 7000 : 3000
        };
    }

    /**
     * Called by nkxfcaModernizer before every sendMessage.
     * Enforces circuit-breaker, volume limits, and adaptive delay.
     * Throws if the circuit breaker is tripped so the message is aborted.
     */
    async prepareBeforeMessage(threadID, form) {
        // Hard stop if circuit breaker is tripped
        if (this.isCircuitBreakerTripped()) {
            const remainMs = this.getCircuitBreakerRemainingMs();
            throw new Error(
                `AntiSuspension circuit breaker tripped — sending paused for ${Math.ceil(remainMs / 60000)} more min.`
            );
        }

        // Soft warnings (log only — don't block, nkxPatcher already raised caps)
        const volumeWarn = this.checkVolumeLimit(threadID);
        if (volumeWarn) {
            const { utils } = this._getUtils();
            utils && utils.warn && utils.warn('AntiSuspension', volumeWarn);
        }

        // Adaptive inter-message delay
        await this.addAdaptiveDelay(threadID);

        // Per-thread throttle
        await this.enforceThreadThrottling(threadID);

        // Count the message
        this._incrementDailyStats(threadID);
    }

    /**
     * Alias for getStatus() — used by nkxfcaModernizer circuit-breaker controls.
     */
    getConfig() {
        return this.getStatus();
    }

    async safeRetry(fn, maxRetries) {
        if (typeof maxRetries !== 'number') maxRetries = 5; // ↑ 3 → 5
        for (let i = 0; i < maxRetries; i++) {
            if (this.isCircuitBreakerTripped()) {
                throw new Error('Circuit breaker is tripped — stopping retries to protect account.');
            }
            try {
                return await fn();
            } catch (error) {
                const msg = (error.message || '').toLowerCase();
                const isSuspensionError = SUSPENSION_SIGNALS.some(s => msg.includes(s));
                if (isSuspensionError) {
                    this._onSuspensionSignalDetected();
                    throw error;
                }
                if (i === maxRetries - 1) throw error;
                // Exponential backoff: 2s, 4s, 8s, 16s, ...
                const delay = Math.pow(2, i + 1) * 1000 + Math.random() * 1000;
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }

    // ── Session health scoring ────────────────────────────────────────────────
    //
    // Score 0-100 (100 = perfectly healthy). Degrades on bad signals,
    // recovers gradually over time. Used by panel Guards tab.

    getSessionHealthScore() {
        let score = 100;
        const cb  = this.suspensionCircuitBreaker;
        const now = Date.now();

        // Circuit breaker tripped → heavy penalty
        if (cb.tripped) {
            const pct = Math.min(1, (now - cb.trippedAt) / cb.cooldownMs);
            score -= Math.round(60 * (1 - pct)); // starts at -60, recovers to 0 as cooldown expires
        }

        // Each unresolved suspension signal → -15 points
        score -= Math.min(30, cb.signalCount * 15);

        // Login attempts → -8 per failed attempt (max -24)
        score -= Math.min(24, this.loginAttempts * 8);

        // High daily volume → -5 per tier
        const dailyPct = this.dailyStats.messageCount / Math.max(1, this.dailyStats.maxDailyMessages);
        if (dailyPct > 0.8) score -= 10;
        else if (dailyPct > 0.6) score -= 5;

        // Warmup active → slight penalty (brand-new session)
        if (this.warmup.active) score -= 5;

        // Inbound message hash guard stats (if loaded)
        try {
            const guard = require('./messageHashGuard');
            const gs = guard.getStats();
            if (gs.threadsCooled > 0) score -= Math.min(15, gs.threadsCooled * 5);
            if (gs.sendersCooled > 0) score -= Math.min(10, gs.sendersCooled * 3);
        } catch (_) {}

        return Math.max(0, Math.min(100, score));
    }

    /**
     * Returns a human-readable health label for the score.
     */
    getSessionHealthLabel() {
        const s = this.getSessionHealthScore();
        if (s >= 85) return { label: 'Excellent',  color: '#00d4ff' };
        if (s >= 65) return { label: 'Good',        color: '#39ff14' };
        if (s >= 45) return { label: 'Fair',         color: '#f5a623' };
        if (s >= 25) return { label: 'Poor',         color: '#ff5e5e' };
        return                 { label: 'Critical',  color: '#ff003c' };
    }

    /**
     * Detect suspicious behavioral patterns in a batch of recent errors.
     * Pass an array of error message strings; returns an analysis object.
     */
    analyzeErrorPatterns(errorMessages) {
        if (!Array.isArray(errorMessages) || !errorMessages.length) {
            return { suspicious: false, signals: [], risk: 'none' };
        }
        const lower  = errorMessages.map(m => String(m || '').toLowerCase());
        const matched = [];
        for (const sig of SUSPENSION_SIGNALS) {
            if (lower.some(m => m.includes(sig))) matched.push(sig);
        }
        const unique = [...new Set(matched)];
        const risk   = unique.length >= 5 ? 'critical'
                     : unique.length >= 3 ? 'high'
                     : unique.length >= 1 ? 'medium'
                     : 'none';
        if (unique.length > 0) {
            // Trigger circuit breaker if risk is critical
            if (risk === 'critical' && !this.isCircuitBreakerTripped()) {
                this.tripCircuitBreaker(`analyzeErrorPatterns: ${unique.slice(0, 3).join(', ')}`);
            } else if (risk === 'high') {
                this._onSuspensionSignalDetected();
            }
        }
        return { suspicious: unique.length > 0, signals: unique, risk };
    }

    /**
     * Per-thread message rate checker — additional layer on top of
     * enforceThreadThrottling. Returns true if the thread is being
     * hammered above a safe rate.
     *
     * @param {string|number} threadID
     * @param {number}        windowMs  (default 60 000)
     * @param {number}        maxCount  (default 30)
     */
    isThreadOverloaded(threadID, windowMs, maxCount) {
        windowMs = windowMs || 60000;
        maxCount = maxCount || 30;
        const ts  = this.dailyStats.threadStats.get(String(threadID));
        if (!ts) return false;
        // Simple check: if thread count > maxCount in today's rolling window
        // (We don't store fine-grained timestamps per thread here, so use
        //  the hourly bucket count as a proxy when the thread is the majority sender.)
        return ts.count > maxCount && (Date.now() - (ts.lastActivity || 0)) < windowMs;
    }

    getStatus() {
        const cb    = this.suspensionCircuitBreaker;
        const score = this.getSessionHealthScore();
        const hl    = this.getSessionHealthLabel();
        return {
            circuitBreakerTripped:     cb.tripped,
            circuitBreakerRemainingMs: this.getCircuitBreakerRemainingMs(),
            warmupActive:              this.warmup.active,
            dailyMessageCount:         this.dailyStats.messageCount,
            hourlyMessageCount:        this.hourlyBucket.count,
            loginAttempts:             this.loginAttempts,
            signalCount:               cb.signalCount,
            maxSignalsBeforeTrip:      cb.maxSignalsBeforeTrip,
            cooldownMs:                cb.cooldownMs,
            // Health scoring (v3 additions)
            sessionHealthScore:        score,
            sessionHealthLabel:        hl.label,
            sessionHealthColor:        hl.color
        };
    }
}

// ── Singleton ────────────────────────────────────────────────────────────────
// nkxfcaModernizer imports { globalAntiSuspension } from this module.
// We create one shared instance so warmup, circuit-breaker state, and message
// counters are consistent across every call site.
const _globalInstance = new AntiSuspension();

// Bug 5 fix: expose the singleton on global so that:
//   • ZAO.js panel (line ~1471) shows real circuit-breaker status and
//     correctly scores health (was always "not tripped" = phantom +1 point).
//   • eventLoopGuard._saveStateBeforeExit() (line ~48) can flush circuit-
//     breaker state to disk before a forced process restart caused by
//     event-loop lag — preserving daily counters and warmup state across
//     restarts.
global._antiSuspension = _globalInstance;

module.exports = AntiSuspension;
module.exports.globalAntiSuspension = _globalInstance;
