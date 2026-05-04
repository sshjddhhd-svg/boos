# ZAO BOT - QUICK START GUIDE

## 🚀 WHAT'S NEW

This version includes major improvements from the WHITE bot:

### New Security Features
- **10-Layer Stealth Engine** - Makes bot indistinguishable from human
- **Message Throttling** - Prevents detection through rate limiting  
- **Human-Like Behavior** - Reactions, mark as read, typing delays
- **State Protection** - Atomic writes prevent corruption
- **Automatic Restarts** - Watchdog system with exponential backoff
- **Ban Pattern Detection** - Stops dangerous actions before execution

### What Was Fixed
- Remote kill switch security vulnerability
- Language file missing crash
- Command loading failures
- State file corruption issues
- Missing message throttling (main ban vector)
- No graceful shutdown
- Cookie validation missing

---

## ⚡ QUICK START (3 STEPS)

### Step 1: Update Configuration
Edit `ZAO-SETTINGS.json`:

For **OLD ACCOUNTS** (highest ban risk):
```json
{
  "humanTyping": {
    "minDelay": 1500,
    "maxDelay": 5000
  },
  "stealth": {
    "outgoingThrottle": {
      "maxPerThread": 10,
      "maxGlobal": 30
    }
  },
  "security": {
    "minMessageDelayMs": 1500
  }
}
```

For **NEW ACCOUNTS** (low risk):
```json
{
  "stealth": {
    "outgoingThrottle": {
      "maxPerThread": 20,
      "maxGlobal": 60
    }
  }
}
```

### Step 2: Verify Credentials
Ensure in `ZAO-SETTINGS.json`:
```json
{
  "EMAIL": "your_facebook_email",
  "PASSWORD": "your_facebook_password",
  "APPSTATEPATH": "ZAO-STATE.json"
}
```

### Step 3: Start the Bot
```bash
# Normal start
npm start

# Or with watchdog for auto-restart
node includes/watchdog.js
```

---

## 📋 CHECKING INITIALIZATION

After startup, verify these logs appear:

```
[SECURITY] ✓ Security Manager initialized
[HUMAN-LIKE] ✓ Human behavior module active
[THROTTLE] Throttling system active
```

---

## ⚙️ KEY CONFIGURATION OPTIONS

### Message Timing (Prevent Detection)
```json
"humanTyping": {
  "minDelay": 1200,      // Minimum typing delay (ms)
  "maxDelay": 4800,      // Maximum typing delay (ms)
  "charsPerSecond": 10   // Humans type 7-12 CPS on mobile
}
```

### Message Rate Limits (Prevent Ban)
```json
"stealth": {
  "outgoingThrottle": {
    "maxPerThread": 12,            // Max 12 msgs/thread
    "threadWindowMinutes": 5,      // Per 5 minutes
    "maxGlobal": 40,               // Max 40 msgs total
    "globalWindowMinutes": 10,     // Per 10 minutes
    "coolingMinSeconds": 15,       // Min pause on limit
    "coolingMaxSeconds": 80        // Max pause on limit
  }
}
```

### Human-Like Behavior (Avoid Detection)
```json
"humanLike": {
  "enable": true,
  "chanceReact": 0.05,      // 5% chance to react to messages
  "chanceMarkRead": 0.40,   // 40% chance to mark threads read
  "minTypingMs": 800,       // Minimum typing indicator duration
  "maxTypingMs": 2800       // Maximum typing indicator duration
}
```

### Stealth & Sleep Mode (Night Avoidance)
```json
"stealth": {
  "enable": true,
  "sleepHourStart": 1,      // Sleep from 01:00 AM
  "sleepHourEnd": 6         // Sleep until 06:00 AM
                            // During sleep: 2.5x slower
}
```

---

## 🎯 SAFETY CHECKLIST

Before running on production account:

- [ ] Verified email/password correct
- [ ] Config JSON syntax valid (use JSON validator)
- [ ] Safe rate limits set (follow guide)
- [ ] ZAO-STATE.json exists and is valid
- [ ] Have manual backup of ZAO-STATE.json
- [ ] Tested on dummy account first
- [ ] Checked log messages for security module startup
- [ ] Reviewed ANTI_BAN_GUIDE.md
- [ ] Admin IDs set correctly

---

## 📊 MONITORING

### Check Bot Health
```bash
# View startup logs
npm start 2>&1 | head -50

# Monitor for errors
npm start 2>&1 | grep -i error

# Check for ban patterns
npm start 2>&1 | grep -i "ban pattern"
```

### Check State File Integrity
```bash
# Should see backups created
ls -la ZAO-STATE.json*

# Verify JSON is valid
cat ZAO-STATE.json | jq . > /dev/null && echo "Valid"
```

### Check Watchdog Activity
```bash
# View restart logs
tail -f includes/../watchdog-restarts.log
```

---

## ⚠️ SAFETY LIMITS (DO NOT EXCEED)

### Per Thread
- ❌ Don't: Send 50 messages in 1 minute
- ✅ Do: Send 12 messages in 5 minutes maximum

### Global
- ❌ Don't: Send 100+ messages in 1 minute
- ✅ Do: Send 40 messages in 10 minutes maximum

### Timing
- ❌ Don't: Send same response every 500ms
- ✅ Do: Wait 1.2-4.8 seconds between messages

### Behaviors
- ❌ Don't: Never sleep, always online
- ✅ Do: Go quiet 01:00-06:00 every night

---

## 🆘 IF BOT CRASHES

The watchdog system should auto-restart:

1. **Check logs** for crash reason
   ```bash
   tail -f watchdog-restarts.log
   ```

2. **If repeated crashes:**
   - Check ZAO-SETTINGS.json JSON syntax
   - Verify Facebook credentials still valid
   - Check if account is restricted
   - Try with `forceLogin: false` in FCAOption

3. **If state file corrupted:**
   - Watchdog auto-recovers from backup
   - Or manually restore: `cp ZAO-STATE.json.backup-LATEST ZAO-STATE.json`

4. **If constantly throttled:**
   - Increase `coolingMaxMinutes`
   - Reduce `maxPerThread` or `maxGlobal`
   - Add break times between bursts

---

## 📞 COMMON ISSUES

| Problem | Cause | Solution |
|---------|-------|----------|
| "Login failed" | Bad credentials | Update EMAIL/PASSWORD |
| Constant restarts | Crash loop | Check error logs |
| "Burst cooling activated" | Too many messages | Reduce rate limits |
| Messages not sending | Rate limited | Wait for cooling to finish |
| Presence not cycling | humanStealth disabled | Check stealth.enabled=true |
| Reactions not happening | humanLike disabled | Check humanLike.enable=true |
| State file corrupted | Sudden crash | Restore from .backup file |

---

## 📈 EXPECTED BEHAVIOR

### Healthy Bot (First Hour)
```
✓ Login successful
✓ Security modules initialized
✓ Message delays are variable (not same timing)
✓ Presence cycles every 5-15 minutes
✓ Human-like module active
```

### Healthy Bot (After 24 Hours)
```
✓ Uptime > 24 hours
✓ No crash restarts
✓ Message sending working
✓ No "ban pattern" warnings
✓ Reactions happening naturally
✓ State files intact with backups
```

### Warning Signs (STOP IMMEDIATELY)
```
✗ Too many consecutive crashes
✗ "Ban pattern detected" messages
✗ "Burst cooling" every few minutes
✗ Facebook warnings about unusual activity
✗ Messages getting marked as spam
```

---

## 🎓 UNDERSTANDING THE IMPROVEMENTS

### Why Message Throttling Matters
Facebook detects bots by analyzing message patterns:
- Identical message timing = bot
- No human variations = bot
- Too many messages = bot

**ZAO's solution:** Variable delays (1.2-4.8s), randomization, sleep mode

### Why Human-Like Behavior Matters
Real users:
- React to some messages
- Mark threads as read
- Don't always respond instantly
- Take long breaks

**ZAO's solution:** 5% reactions, 40% mark-as-read, typing delays, presence cycling

### Why Rate Limiting Matters
Facebook monitors:
- Messages per second
- Messages per minute
- Messages per thread
- Burst patterns

**ZAO's solution:** 12/5min per thread, 40/10min global, burst cooling

---

## ✅ FINAL CHECKLIST

Before considering your bot "safe":

- [ ] All security modules initialized
- [ ] Config matches your account type (old/new)
- [ ] Uptime > 48 hours without crash
- [ ] No "ban pattern" warnings
- [ ] Presence cycling detected
- [ ] Message delays are variable
- [ ] Reactions happening naturally
- [ ] State files backing up correctly
- [ ] Watchdog handling restarts properly
- [ ] Monitoring logs daily

---

**Remember:** A safe bot is a slow bot. Don't try to optimize speed at the cost of safety. Account longevity > throughput.

For detailed technical info, see: [IMPROVEMENTS_CHANGELOG.md](IMPROVEMENTS_CHANGELOG.md) and [ANTI_BAN_GUIDE.md](ANTI_BAN_GUIDE.md)
