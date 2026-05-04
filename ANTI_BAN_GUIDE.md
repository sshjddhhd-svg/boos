# ZAO BOT - ANTI-BAN & UNDETECTION GUIDE

## 🚫 WHAT CAUSES BANS (Facebook Detection Vectors)

### Detection Vector 1: Message Timing Patterns
**Signal:** Bot sends messages at exact same intervals
**Facebook knows:** Real humans have variable timing
**How ZAO blocks it:**
- Message delays: 1200-4800ms (configurable)
- Jitter: ±30% randomization
- Sleep mode: 2.5x delays during night
- Heavy load: Increases delays when rate-limited

### Detection Vector 2: Always-Online Behavior
**Signal:** Account online 24/7 without sleep
**Facebook knows:** Humans sleep, check phone intermittently
**How ZAO blocks it:**
- Presence cycling: Random online/idle/offline
- Sleep mode: 01:00-06:00 quiet period
- Activity gaps: 28-58min between action cycles
- Session breaks: 30-120min idle periods daily

### Detection Vector 3: Message Flood Detection
**Signal:** Too many messages in short timeframe
**Facebook knows:** Bots spam, humans don't
**How ZAO blocks it:**
- Per-thread limit: 12 msg/5min
- Global limit: 40 msg/10min
- Burst cooling: Pause all sends if limits exceeded
- Progressive backoff: 2-6min cooling periods

### Detection Vector 4: Identical Message Content
**Signal:** Bot sends identical message repeatedly
**Facebook knows:** Copy-paste is bot-like
**How ZAO blocks it:**
- Randomize responses
- Add emojis/variations
- Use date/time in messages
- Personalize per thread

### Detection Vector 5: Robotic Behavior Patterns
**Signal:** Bot never reacts, marks read, or idles
**Facebook knows:** Humans interact naturally
**How ZAO blocks it:**
- Reactions: 5% chance random emoji
- Mark as read: 40% chance after delay
- Typing indicators: Before every send
- Rare searches: Simulates browsing

### Detection Vector 6: Suspicious HTTP Fingerprints
**Signal:** Same User-Agent, headers, request timing
**Facebook knows:** Real devices have variety
**How ZAO blocks it:**
- User-Agent rotation: Android/iOS mix
- Request fingerprinting: Realistic headers
- Cookie validation: Fresh sessions
- Timeout randomization: Variable response times

### Detection Vector 7: Session Expiration Handling
**Signal:** Bot continues with expired/invalid cookies
**Facebook knows:** Real app would re-login
**How ZAO blocks it:**
- Cookie age validation
- State file backups
- Corruption detection
- Graceful re-login

---

## ✅ RECOMMENDED SETTINGS

### For New Accounts (Lowest Risk)
```json
{
  "humanTyping": {
    "minDelay": 800,
    "maxDelay": 3000
  },
  "stealth": {
    "outgoingThrottle": {
      "maxPerThread": 20,
      "maxGlobal": 60
    }
  },
  "humanLike": {
    "chanceReact": 0.08,
    "chanceMarkRead": 0.50
  }
}
```

### For Old Accounts (High Risk - Recommended)
```json
{
  "humanTyping": {
    "minDelay": 1500,
    "maxDelay": 5000,
    "thinkingPauseChance": 0.35
  },
  "stealth": {
    "outgoingThrottle": {
      "maxPerThread": 10,
      "threadWindowMinutes": 6,
      "maxGlobal": 30,
      "globalWindowMinutes": 12
    }
  },
  "humanLike": {
    "chanceReact": 0.03,
    "chanceMarkRead": 0.30
  },
  "security": {
    "minMessageDelayMs": 1800,
    "maxMessageDelayMs": 6000
  }
}
```

### For High-Volume Operations (With Cooldowns)
```json
{
  "stealth": {
    "burstCooling": {
      "enable": true,
      "triggerCount": 2,
      "triggerWindowMinutes": 15,
      "coolingMinMinutes": 5,
      "coolingMaxMinutes": 15
    }
  }
}
```

---

## 🛡️ BEST PRACTICES FOR SAFE BOTTING

### 1. Throttle Messages Aggressively
```
Don't send more than 10-12 messages per thread per 5 minutes
Don't send more than 30-40 messages total per 10 minutes
```

### 2. Randomize Everything
```
Message delays: 1200-4800ms
Reaction timing: 3-20 seconds after message
Read marking: Random 1200-6000ms delays
Online cycles: 5-15 minute intervals
```

### 3. Respect Sleep Hours
```
Set nightMode active hours: 01:00-06:00
Multiply delays 2.5x during sleep
Reduces bot-like behavior pattern
```

### 4. Add Human Touches
```
React to some messages (5% is safe)
Mark threads as read naturally (40% of interactions)
Send typing indicators (increases to 4+ seconds)
Take occasional long breaks (30-120 minutes)
```

### 5. Monitor Logs Carefully
```
Watch for "Ban pattern detected" warnings
Check watchdog logs for restarts
Verify state files aren't corrupting
Monitor message send times
```

### 6. Use Admin Exemptions Carefully
```
Only add trusted admin IDs
They bypass all rate limits
Don't use for spamming
```

### 7. Safe Commands & Actions
```
✓ Replying in threads
✓ Sending 1-2 commands per group per minute
✓ Reacting naturally
✓ Marking threads read
✗ Sending 100 messages in 1 minute
✗ Same response to everyone
✗ Commands in rapid succession
```

---

## ⚠️ DANGER SIGNS (Stop Bot Immediately!)

These indicate potential detection:

1. **Messages getting marked as spam by Facebook**
   - Stop all commands immediately
   - Wait 24+ hours
   - Resume with reduced limits

2. **Account warning messages from Facebook**
   - "Unusual activity detected"
   - "We've restricted your account"
   - Disable bot, manual verification needed

3. **DMs not being sent**
   - May indicate temporary restriction
   - Wait 6-12 hours before retry

4. **Group kick/removal frequently**
   - Bot behavior too aggressive
   - Reduce message rates by 50%

5. **"Temporarily unavailable" errors**
   - Facebook rate limiting
   - Enter burst cooling automatically

---

## 📊 MONITORING & HEALTH CHECKS

### Daily Checklist
- [ ] Check bot startup for security module initialization
- [ ] Verify message delays in logs (should be variable)
- [ ] Review ZAO-STATE.json isn't corrupted
- [ ] Check watchdog logs for restarts
- [ ] Verify presence cycling is working

### Weekly Checklist
- [ ] Analyze message patterns in logs
- [ ] Check rate limit enforcement
- [ ] Verify backup files are being created
- [ ] Review admin actions for issues
- [ ] Test manual restart/shutdown

### Monthly Checklist
- [ ] Analyze ban patterns (if any)
- [ ] Review all security logs
- [ ] Update config for season/activity level
- [ ] Backup ZAO-STATE.json manually
- [ ] Test disaster recovery (corrupt state, restore)

---

## 🔧 TROUBLESHOOTING

### Problem: "Too many messages sent, entering burst cooling"
**Cause:** Rate limits exceeded
**Solution:** 
- Reduce message sending rate
- Increase `coolingMaxMinutes`
- Space out commands more

### Problem: State file corruption detected
**Cause:** Sudden crash during write
**Solution:**
- Watchdog should auto-recover from backup
- Check `ZAO-STATE.json.backup-*` files
- Restart bot

### Problem: Bot appears online 24/7
**Cause:** Presence cycling not working
**Solution:**
- Check `humanStealth.js` is enabled
- Verify `stealth.sleepHourStart/End` set correctly
- Review logs for "Presence cycle" messages

### Problem: Reactions not happening
**Cause:** Human-like module not hooked
**Solution:**
- Verify humanLikeBehavior module initialized
- Check `humanLike.chanceReact` is > 0
- Review logs for module startup

### Problem: Multiple restarts (watchdog triggering)
**Cause:** Bot crashing repeatedly
**Solution:**
- Check error logs for crash reason
- Verify ZAO-SETTINGS.json JSON syntax
- Check Facebook login credentials valid
- Increase MQTT timeout if on unstable connection

---

## 📈 METRICS TO WATCH

### Healthy Bot Indicators
- ✓ Variable message delays (800-6000ms)
- ✓ Presence cycles every 5-15 minutes
- ✓ 5-40% of interactions have reactions
- ✓ Throttle messages never hitting burst cooling
- ✓ Uptime > 7 days without crash

### Warning Indicators
- ⚠️ Burst cooling triggered multiple times/day
- ⚠️ State file corruption warnings
- ⚠️ Same delay times consistently
- ⚠️ No presence cycles detected
- ⚠️ Watchdog restarting frequently

### Critical Alerts
- 🔴 "Ban pattern detected" in logs
- 🔴 Watchdog exceeded MAX_RESTARTS
- 🔴 State file unrecoverable
- 🔴 Facebook blocking messages
- 🔴 "Temporarily unavailable" errors persist

---

## 🎯 OPTIMIZATION BY USE CASE

### Use Case: Auto-Reply Bot
```json
{
  "stealth": {
    "outgoingThrottle": {
      "maxPerThread": 15,
      "maxGlobal": 50
    }
  },
  "humanTyping": {
    "minDelay": 1000,
    "maxDelay": 3500
  }
}
```

### Use Case: Command Bot in Groups
```json
{
  "stealth": {
    "outgoingThrottle": {
      "maxPerThread": 8,
      "maxGlobal": 25
    }
  },
  "humanTyping": {
    "minDelay": 1500,
    "maxDelay": 4500
  }
}
```

### Use Case: DM Helper (Low Risk)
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

---

## ✨ FINAL RECOMMENDATIONS

1. **Start Conservative:** Use old-account settings initially
2. **Monitor Closely:** Watch logs for issues
3. **Gradually Increase:** Only raise rates after 2+ weeks stable
4. **Never Disable:** Keep all security modules enabled
5. **Test Thoroughly:** On dummy account before production
6. **Have Backups:** Manual backup of ZAO-STATE.json daily
7. **Update Often:** Security patches released frequently

Remember: **The best undetected bot is the one that acts like a human. Not faster than humans. Not more consistent. Not more active.**
