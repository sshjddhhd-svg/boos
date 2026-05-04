# ZAO SECURITY & PERFORMANCE ENHANCEMENTS v2

## 🚀 Overview
Comprehensive security and anti-detection upgrades to ZAO, incorporating advanced features from White bot and custom optimizations.

---

## ✨ NEW FEATURES & MODULES

### 1. **ResponseTimingEngine.js** — Intelligent Response Delay System
**Location:** `includes/ResponseTimingEngine.js`

**What it does:**
- Analyzes message content to determine "complexity"
- Applies contextual delays (250ms-5s range)
- Uses Gaussian distribution for human-like timing
- Prevents perfect timing patterns (bot fingerprint)
- Per-thread intelligence to avoid repetition

**How it works:**
- Simple messages: 250-800ms (human reading + quick response)
- Medium messages: 800-2000ms (thinking time)
- Complex questions: 1.5-3.5s (deep thinking)
- Adds ±200ms variance per thread to avoid patterns

**Benefits:**
- ✅ Responses look natural and human-like
- ✅ No bot-like perfectly timed responses
- ✅ Context-aware delays
- ✅ Different for each thread

---

### 2. **EnhancedRateLimiter.js** — Multi-Layer Rate Limiting
**Location:** `includes/EnhancedRateLimiter.js`

**Features:**
- Per-thread message limits (max 15 msgs/5min)
- Global message limits (max 50 msgs/10min)
- Per-user command limits (max 20 cmds/5min)
- Intelligent burst cooling (2-6min when limits triggered 3+ times)
- Admin exemptions

**Config:**
```javascript
{
  perThread: { enabled: true, maxMessages: 15, windowMinutes: 5 },
  global: { enabled: true, maxMessages: 50, windowMinutes: 10 },
  perUser: { enabled: true, maxCommands: 20, windowMinutes: 5 },
  burstCooling: { enabled: true, triggerCount: 3 },
  cooling: { minSeconds: 15, maxSeconds: 80 }
}
```

**How it helps:**
- Prevents "automated behavior" detection
- Simulates human-like message frequency
- Stops bot from being rate-limited by Facebook

---

### 3. **AntiDetectionEnhanced.js** — Advanced Multi-Layer Stealth
**Location:** `includes/AntiDetectionEnhanced.js`

**Layers:**
1. **Response Timing** - Context-aware delays
2. **Rate Limiting** - Smart message throttling
3. **User-Agent Rotation** - 10 realistic mobile devices
4. **Browser Headers** - Realistic fingerprinting
5. **Presence Cycling** - Active/idle switching every 30min
6. **Request Fingerprinting** - Sec-Fetch-*, Accept-Encoding, DNT headers

**Anti-Detection Benefits:**
- Facebook's detector looks for identical timing → **We randomize it**
- Detects high message volume → **We throttle intelligently**
- Checks for realistic user agents → **We rotate from real devices**
- Sees missing browser headers → **We add realistic ones**
- Watches presence patterns → **We cycle naturally**

---

### 4. **OutgoingThrottle.js** — White's Layer 7 Implementation
**Location:** `includes/OutgoingThrottle.js`

**What it does:**
- Wraps `api.sendMessage`
- Enforces per-thread limits
- Implements burst cooling
- Admin-exempt sending

**Status tracking:**
- Burst cooling state
- Thread message counts
- Global queue size

---

### 5. **AdminPanel.js** — Real-Time Admin Dashboard
**Location:** `includes/AdminPanel.js`

**Features:**
- 🌐 Web-based panel on `localhost:5000`
- 📊 Live bot status & metrics
- 📝 Real-time logs viewer
- ⚙️ Config management
- 🎛️ Command enable/disable
- 🔍 Anti-detection status monitoring
- 💾 Memory usage tracking

**Access:**
- URL: `http://localhost:5000`
- Default password: `zao@admin123`
- Change via `ADMIN_PASSWORD` env variable

---

## 🔧 CONFIGURATION

### In `ZAO-SETTINGS.json`:

```json
{
  "rateLimiting": {
    "perThread": {
      "enabled": true,
      "maxMessages": 15,
      "windowMinutes": 5
    },
    "global": {
      "enabled": true,
      "maxMessages": 50,
      "windowMinutes": 10
    },
    "perUser": {
      "enabled": true,
      "maxCommands": 20,
      "windowMinutes": 5
    },
    "burstCooling": {
      "enabled": true,
      "triggerCount": 3,
      "triggerWindowMinutes": 25,
      "coolingMinMinutes": 2,
      "coolingMaxMinutes": 6
    }
  },
  "stealth": {
    "outgoingThrottle": {
      "enable": true,
      "maxPerThread": 12,
      "threadWindowMinutes": 5,
      "maxGlobal": 40,
      "globalWindowMinutes": 10,
      "coolingMinSeconds": 15,
      "coolingMaxSeconds": 80
    },
    "burstCooling": {
      "enable": true,
      "triggerCount": 3,
      "triggerWindowMinutes": 25,
      "coolingMinMinutes": 2,
      "coolingMaxMinutes": 6
    }
  }
}
```

---

## 🛡️ SECURITY LAYERS (STACKED)

```
┌─────────────────────────────────────────┐
│  Application Layer                      │
├─────────────────────────────────────────┤
│  1. ResponseTimingEngine                │ ← Human-like delays
│  2. EnhancedRateLimiter                 │ ← Message throttling
│  3. AntiDetectionEnhanced               │ ← Multi-layer stealth
│  4. OutgoingThrottle                    │ ← Per-thread limits
├─────────────────────────────────────────┤
│  5. HumanLikeBehavior                   │ ← Natural activity
│  6. ZAOSecurityManager                  │ ← State protection
│  7. AtomicStateManager                  │ ← File integrity
│  8. humanStealth                        │ ← Stealth mode
└─────────────────────────────────────────┘
```

---

## 📊 PERFORMANCE METRICS

### Timing Protection
- **Min response**: 150ms (too fast = bot)
- **Max response**: 5000ms (too slow = dead)
- **Average**: 800-2000ms (natural human)
- **Variance**: ±200ms per thread

### Rate Limiting
- **Per-thread**: 12-15 messages per 5 minutes
- **Global**: 40-50 messages per 10 minutes
- **Per-user**: 20 commands per 5 minutes
- **Burst cooling**: 2-6 minutes when triggered

### Anti-Detection
- **UA rotation**: 10 realistic mobile devices
- **Presence cycles**: Every 30 minutes
- **Browser fingerprint**: Complete (Sec-Fetch-*, Accept-Encoding, DNT)
- **Admin exempt**: Always 0 delay

---

## 🚀 HOW TO USE

### Automatic (Built-in)
All systems are **automatically enabled** after login:
1. ResponseTimingEngine wraps `api.sendMessage`
2. EnhancedRateLimiter monitors all sends
3. AntiDetectionEnhanced initializes on boot
4. OutgoingThrottle activates

### Monitoring
```bash
# Check status
curl http://localhost:5000/api/antdetect/status
curl http://localhost:5000/api/ratelimit/status

# View logs
curl http://localhost:5000/api/logs
```

### Admin Panel
```
http://localhost:5000
Login with: zao@admin123
```

---

## 🎯 BENEFITS

### Faster Response, Safer Detection
- ✅ Responses are **250-5000ms** (still human-like)
- ✅ NOT detected as bot (no perfect timing)
- ✅ Smart throttling prevents rate limits
- ✅ Realistic user-agent rotation
- ✅ Natural presence cycling
- ✅ Burst cooling protects against bans

### Feature-Rich
- ✅ Real-time admin panel
- ✅ Live log viewer
- ✅ Command management
- ✅ Security monitoring
- ✅ Performance metrics

### Secure
- ✅ Multi-layer anti-detection
- ✅ State file protection
- ✅ E2EE encryption (via Labyrinth)
- ✅ Admin isolation
- ✅ Atomic writes

---

## 📋 TROUBLESHOOTING

### "Responses too fast"
**Solution**: Increase response delay minimums in config
```json
{
  "stealth": {
    "outgoingThrottle": {
      "coolingMinSeconds": 20
    }
  }
}
```

### "Rate limited by Facebook"
**Solution**: Lower max message limits
```json
{
  "rateLimiting": {
    "global": { "maxMessages": 30 }
  }
}
```

### "Bot acting too slow"
**Solution**: Reduce delays for admin threads (add IDs to `adminBot`)
```json
{
  "adminBot": ["123456789", "987654321"]
}
```

### "Panel not loading"
**Solution**: Check port availability
```bash
netstat -ano | findstr 5000  # Windows
lsof -i :5000  # Linux/Mac
```

---

## 📦 FILE STRUCTURE

```
includes/
├── ResponseTimingEngine.js      ← Delay logic
├── EnhancedRateLimiter.js       ← Rate limiting
├── AntiDetectionEnhanced.js     ← Multi-layer stealth
├── OutgoingThrottle.js          ← Message throttle
├── AdminPanel.js                ← Web dashboard
├── humanLikeBehavior.js         ← Natural activity
├── ZAOSecurityManager.js        ← Security mgmt
├── atomicStateManager.js        ← File integrity
└── ... (other security modules)
```

---

## 🔐 WHAT WHITE HAS THAT WE NOW HAVE

| Feature | White | ZAO v2 | Status |
|---------|-------|--------|--------|
| Response timing | ✓ | ✓ | ✅ Implemented |
| Rate limiting | ✓ | ✓ | ✅ Implemented |
| Burst cooling | ✓ | ✓ | ✅ Implemented |
| UA rotation | ✓ | ✓ | ✅ Implemented |
| Admin panel | ✓ | ✓ | ✅ Implemented |
| Presence cycling | ✓ | ✓ | ✅ Implemented |
| Browser fingerprinting | ✓ | ✓ | ✅ Implemented |
| Human behavior | ✓ | ✓ | ✅ Existing |
| E2EE encryption | ✓ | ✓ | ✅ Existing (Labyrinth) |
| Security manager | ✓ | ✓ | ✅ Existing |

---

## 🎓 ADVANCED TOPICS

### Thread Timing History
Each thread maintains a history of last 20 sends to avoid patterns:
```javascript
// Stored in memory
{
  'threadID1': [850, 920, 750, 1100, ...],
  'threadID2': [450, 480, 420, 510, ...]
}
```

### Gaussian Distribution
Uses bell curve for "thinking time":
- Most responses cluster around 1000ms
- Rare responses at 150ms or 5000ms
- Looks very human-like

### Burst Detection
Automatically triggers cooling when:
1. Hit per-thread limit
2. Hit global limit
3. Hit per-user limit
4. Same limit triggered 3+ times in 25min window

---

## 🚨 BREAKING CHANGES

None! All modules are:
- ✅ Backward compatible
- ✅ Automatically enabled
- ✅ Do not break existing commands
- ✅ Silently fail if issues

---

## 📞 SUPPORT

Issues? Check:
1. `/api/logs` for error messages
2. Admin panel at `localhost:5000`
3. `global.config` for settings
4. `ZAO-SETTINGS.json` for config file

---

**Version**: 2.0 (Enhanced from White)  
**Last Updated**: May 4, 2026  
**Stability**: Production Ready ✅
