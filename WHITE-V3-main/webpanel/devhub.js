"use strict";
const fs      = require("fs-extra");
const path    = require("path");
const multer  = require("multer");
const os      = require("os");
const { execSync } = require("child_process");

const ROOT       = path.join(__dirname, "..");
const CFG_FILE   = path.join(__dirname, "devhub-config.json");
const VERSIONS_F = path.join(__dirname, "devhub-versions.json");
const PANEL_CFG  = path.join(__dirname, "panel-config.json");

// ─── Config helpers ───────────────────────────────────────────────────────────
function loadCfg() {
  try { return JSON.parse(fs.readFileSync(CFG_FILE, "utf8")); }
  catch (_) { return { githubTokenEnc: "", baseRepo: "WHITE-V3", baseOwner: "castrolmocro", models: ["openai","mistral","llama"], conversationHistory: [] }; }
}
function saveCfg(c) { fs.writeFileSync(CFG_FILE, JSON.stringify(c, null, 2)); }

function encToken(token) {
  return Buffer.from(String(token), "utf8").toString("base64");
}

function decToken(token) {
  try { return Buffer.from(String(token), "base64").toString("utf8"); }
  catch (_) { return ""; }
}

/** Read token: env var (Replit secret) takes priority over config file */
function loadToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try { return decToken(loadCfg().githubTokenEnc || ""); }
  catch (_) { return ""; }
}

/** Check if token is set from env (meaning it's a Replit secret) */
function tokenFromEnv() { return !!process.env.GITHUB_TOKEN; }
function hasStoredToken() {
  return !!loadCfg().githubTokenEnc || !!process.env.GITHUB_TOKEN;
}
function panelPassword() {
  try {
    const cfg = loadCfg();
    return cfg.panelPassword || process.env.PANEL_PASSWORD || "djamel0191tlm";
  } catch (_) {
    return process.env.PANEL_PASSWORD || "djamel0191tlm";
  }
}
function loadVersions() {
  try { return JSON.parse(fs.readFileSync(VERSIONS_F, "utf8")); }
  catch (_) { return []; }
}
function saveVersions(v) { fs.writeFileSync(VERSIONS_F, JSON.stringify(v, null, 2)); }

// ─── GitHub API helper ────────────────────────────────────────────────────────
async function ghApi(token, method, endpoint, body) {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "WHITE-V3-DevHub"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || `GitHub API error ${res.status}`);
  return data;
}

// ─── AI API helper ────────────────────────────────────────────────────────────
// Pollinations removed all models except openai-fast for anonymous access.
// We use openai for all calls but differentiate via system prompts.
// Fallback chain: Pollinations → retry once → error message
async function callAI(model, messages) {
  // All models route through openai-fast (only working anonymous Pollinations model)
  const endpoints = [
    { url: "https://text.pollinations.ai/openai", model: "openai" },
    { url: "https://text.pollinations.ai/openai", model: "openai-fast" }
  ];

  for (const ep of endpoints) {
    try {
      const res = await fetch(ep.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: ep.model,
          messages,
          stream: false,
          seed: Math.floor(Math.random() * 99999)
        })
      });
      if (!res.ok) continue;
      const data = await res.json();
      const reply = data?.choices?.[0]?.message?.content;
      if (reply) return reply;
    } catch (_) {}
  }
  throw new Error("تعذّر الاتصال بنموذج الذكاء الاصطناعي — تحقق من الاتصال بالإنترنت وحاول مجدداً.");
}

// ─── Read bot files for context ───────────────────────────────────────────────
function listBotFiles() {
  const dirs = ["scripts/cmds", "scripts/events", ""];
  const result = [];
  for (const dir of dirs) {
    const full = path.join(ROOT, dir);
    try {
      const items = fs.readdirSync(full).filter(f => f.endsWith(".js") || f.endsWith(".json"));
      for (const item of items.slice(0, 40)) {
        result.push(dir ? `${dir}/${item}` : item);
      }
    } catch (_) {}
  }
  return result.slice(0, 60);
}

function readBotFile(relPath) {
  try {
    const full = path.join(ROOT, relPath);
    const content = fs.readFileSync(full, "utf8");
    return content.slice(0, 8000); // limit context
  } catch (e) { return `Error reading file: ${e.message}`; }
}

function writeBotFile(relPath, content) {
  const full = path.join(ROOT, relPath);
  fs.ensureDirSync(path.dirname(full));
  fs.writeFileSync(full, content, "utf8");
}

// ─── GitHub Operations ────────────────────────────────────────────────────────
async function getRepoInfo(token, owner, repo) {
  return await ghApi(token, "GET", `/repos/${owner}/${repo}`);
}

async function listUserRepos(token) {
  return await ghApi(token, "GET", "/user/repos?per_page=30&sort=updated&type=owner");
}

async function createRepo(token, name, isPrivate = true) {
  return await ghApi(token, "POST", "/user/repos", {
    name, private: isPrivate, auto_init: true,
    description: `WHITE V3 Update — ${new Date().toISOString().split("T")[0]}`
  });
}

async function getRef(token, owner, repo, branch = "main") {
  try { return await ghApi(token, "GET", `/repos/${owner}/${repo}/git/refs/heads/${branch}`); }
  catch (_) { return await ghApi(token, "GET", `/repos/${owner}/${repo}/git/refs/heads/master`); }
}

async function createBranch(token, owner, repo, branchName, fromSha) {
  return await ghApi(token, "POST", `/repos/${owner}/${repo}/git/refs`, {
    ref: `refs/heads/${branchName}`, sha: fromSha
  });
}

async function getFileBlob(token, owner, repo, filePath, branch = "main") {
  try { return await ghApi(token, "GET", `/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`); }
  catch (_) { return null; }
}

async function pushFile(token, owner, repo, filePath, content, branch, message) {
  const existing = await getFileBlob(token, owner, repo, filePath, branch);
  const body = {
    message,
    content: Buffer.from(content, "utf8").toString("base64"),
    branch
  };
  if (existing?.sha) body.sha = existing.sha;
  return await ghApi(token, "PUT", `/repos/${owner}/${repo}/contents/${filePath}`, body);
}

// Push multiple local files to a branch
async function pushLocalFilesToBranch(token, owner, repo, branch, files, commitMsg) {
  const results = [];
  for (const relPath of files) {
    try {
      const content = readBotFile(relPath);
      await pushFile(token, owner, repo, relPath, content, branch, commitMsg);
      results.push({ file: relPath, ok: true });
    } catch (e) {
      results.push({ file: relPath, ok: false, error: e.message });
    }
  }
  return results;
}

// ─── Railway GraphQL API ──────────────────────────────────────────────────────
async function railwayGql(token, query, variables = {}) {
  const res = await fetch("https://backboard.railway.app/graphql/v2", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({ query, variables })
  });
  const data = await res.json();
  if (data.errors) throw new Error(data.errors[0]?.message || "Railway GraphQL error");
  return data.data;
}

async function railwayGetProjects(token) {
  const data = await railwayGql(token, `
    query {
      me {
        projects {
          edges {
            node {
              id name
              environments { edges { node { id name } } }
              services { edges { node { id name } } }
            }
          }
        }
      }
    }`);
  return data?.me?.projects?.edges?.map(e => e.node) || [];
}

async function railwayUpdateServiceSource(token, serviceId, owner, repo, branch = "main") {
  return await railwayGql(token,
    `mutation ServiceUpdate($id: String!, $input: ServiceUpdateInput!) {
       serviceUpdate(id: $id, input: $input) { id name }
     }`,
    { id: serviceId, input: { source: { repo: `${owner}/${repo}`, branch } } }
  );
}

async function railwayTriggerDeploy(token, serviceId, environmentId) {
  return await railwayGql(token,
    `mutation ServiceInstanceRedeploy($serviceId: String!, $environmentId: String!) {
       serviceInstanceRedeploy(serviceId: $serviceId, environmentId: $environmentId)
     }`,
    { serviceId, environmentId }
  );
}

// ─── Smart Deploy — core logic ────────────────────────────────────────────────
const SMART_VERSIONS_F = path.join(__dirname, "smart-versions.json");

function loadSmartVersions() {
  try { return JSON.parse(fs.readFileSync(SMART_VERSIONS_F, "utf8")); }
  catch (_) { return { currentIndex: 0, activeRepo: null, updates: [] }; }
}

function saveSmartVersions(v) {
  fs.writeFileSync(SMART_VERSIONS_F, JSON.stringify(v, null, 2));
}

function makeUpdateRepoName(baseName, index) {
  return `${baseName}-upd-${index}`;
}

function nodeCopyAll(src, dst) {
  const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", ".local"]);
  const SKIP_EXTS = new Set([".log", ".sqlite", ".db"]);
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    if (SKIP_DIRS.has(path.basename(src))) return;
    fs.mkdirSync(dst, { recursive: true });
    for (const f of fs.readdirSync(src)) nodeCopyAll(path.join(src, f), path.join(dst, f));
  } else {
    if (SKIP_EXTS.has(path.extname(src))) return;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

async function gitPushToRepo(token, owner, repoName, commitMsg) {
  const os = require("os");
  const tmpDir = path.join(os.tmpdir(), `wv3-sd-${Date.now()}`);
  const remote = `https://${token}@github.com/${owner}/${repoName}.git`;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    nodeCopyAll(ROOT, tmpDir);
    execSync(`git init "${tmpDir}"`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" config user.email "whitepanel@local.bot"`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" config user.name "WHITE V3 Panel"`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" config http.postBuffer 524288000`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" add -A`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" commit -m "${commitMsg.replace(/"/g, "'")}"`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" remote add origin "${remote}"`, { stdio: "pipe" });
    execSync(`git -C "${tmpDir}" push origin HEAD:main --force`, { stdio: "pipe", timeout: 180000 });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

async function cleanupOldUpdateRepos(token, owner, baseName, keepCount, currentIndex) {
  const deleted = [];
  for (let i = 1; i <= currentIndex - keepCount; i++) {
    const name = makeUpdateRepoName(baseName, i);
    try {
      await ghApi(token, "DELETE", `/repos/${owner}/${name}`);
      deleted.push(name);
    } catch (_) {}
  }
  return deleted;
}

// ─── Multi-Agent AI Pipeline ──────────────────────────────────────────────────
// Agent roles
const AGENTS = {
  analyst: {
    name: "المحلل",
    model: "llama",
    icon: "🔍",
    systemPrompt: `أنت مساعد برمجة متخصص في بوتات فيسبوك Messenger بـ Node.js.
قواعد الرد:
- أجب دائماً بالعربية
- كن موجزاً ومباشراً — لا ترد برسائل طويلة عشوائية
- ركّز على المشكلة المحددة فقط
- إذا كان الطلب يحتاج كوداً، ضعه في \`\`\`javascript بلوك واحد فقط
- لا تعيد شرح أشياء واضحة
- أجب كما لو كنت تستخدم البوت مباشرة: ردود قصيرة وعملية`
  },
  implementer: {
    name: "المطور",
    model: "mistral",
    icon: "💻",
    systemPrompt: `أنت مطور Node.js متخصص في بوتات فيسبوك Messenger.
قواعد:
- أجب بالعربية
- اكتب الكود المطلوب فقط في \`\`\`javascript بلوك
- لا تضف شرحاً إضافياً إلا إذا طُلب
- الكود يجب يعمل مع نظام GoatBot مباشرة
- ردك يجب لا يتجاوز الضرورة`
  },
  reviewer: {
    name: "المراجع",
    model: "openai",
    icon: "✅",
    systemPrompt: `أنت مراجع كود سريع لبوتات فيسبوك Node.js.
قواعد:
- أجب بالعربية في 2-4 أسطر فقط
- حكم واحد نهائي: ✅ صح أو ❌ خطأ مع السبب
- لا تكرر الكود
- لا تشرح ما هو واضح`
  },
  claude: {
    name: "Claude AI",
    model: "claude",
    icon: "🤖",
    systemPrompt: `أنت مساعد ذكي لتطوير بوتات فيسبوك Messenger بـ Node.js.
قواعد الرد:
- أجب دائماً بالعربية
- ردودك مختصرة وعملية — لا رسائل طويلة
- إذا طُلب كود: اكتبه في \`\`\`javascript بلوك واحد فقط
- اذكر فقط ما يحتاجه المستخدم لحل مشكلته
- تذكر سياق المحادثة السابقة وتصرف بناءً عليه`
  },
  openai: {
    name: "OpenAI",
    model: "openai",
    icon: "🔍",
    systemPrompt: `أنت مساعد برمجة لبوتات فيسبوك Messenger بـ Node.js.
قواعد:
- أجب بالعربية
- ردود مختصرة ومفيدة
- الكود في \`\`\`javascript بلوك فقط
- تذكر سياق المحادثة واستجب بذكاء`
  }
};

async function runMultiAgentPipeline(userRequest, fileContexts, history) {
  const steps = [];

  // Build file context string
  const ctxStr = fileContexts.length > 0
    ? fileContexts.map(f => `\n\n--- ملف: ${f.path} ---\n${f.content}`).join("")
    : "";

  const baseHistory = [
    ...history.slice(-6), // last 3 exchanges
    { role: "user", content: userRequest + (ctxStr ? `\n\nالسياق:\n${ctxStr}` : "") }
  ];

  // Step 1: Analyst
  const analystMsgs = [
    { role: "system", content: AGENTS.analyst.systemPrompt },
    ...baseHistory
  ];
  const analystReply = await callAI(AGENTS.analyst.model, analystMsgs);
  steps.push({ agent: "analyst", name: AGENTS.analyst.name, icon: AGENTS.analyst.icon, reply: analystReply });

  // Step 2: Implementer (gets analyst's analysis)
  const implMsgs = [
    { role: "system", content: AGENTS.implementer.systemPrompt },
    ...baseHistory,
    { role: "assistant", content: `[المحلل]: ${analystReply}` },
    { role: "user", content: "بناءً على التحليل، قم بكتابة التعديلات اللازمة أو الكود الكامل." }
  ];
  const implReply = await callAI(AGENTS.implementer.model, implMsgs);
  steps.push({ agent: "implementer", name: AGENTS.implementer.name, icon: AGENTS.implementer.icon, reply: implReply });

  // Step 3: Reviewer
  const reviewMsgs = [
    { role: "system", content: AGENTS.reviewer.systemPrompt },
    { role: "user", content: `الطلب الأصلي: ${userRequest}\n\nتحليل المحلل:\n${analystReply}\n\nالكود المقترح من المطور:\n${implReply}\n\nهل الكود صحيح وآمن؟ أعطِ رأيك النهائي.` }
  ];
  const reviewReply = await callAI(AGENTS.reviewer.model, reviewMsgs);
  steps.push({ agent: "reviewer", name: AGENTS.reviewer.name, icon: AGENTS.reviewer.icon, reply: reviewReply });

  return steps;
}

// ─── Export routes ─────────────────────────────────────────────────────────────
module.exports = function mountDevHub(app, auth, layout) {

  // ── Main page ──────────────────────────────────────────────────────────────
  app.get("/devhub", auth, (req, res) => {
    const cfg      = loadCfg();
    const versions = loadVersions();
    const files    = listBotFiles();

    const hasToken  = !!loadToken();
    const hasRepo   = !!cfg.baseRepo;

    let _savedPort = 4000;
    try { _savedPort = JSON.parse(fs.readFileSync(PANEL_CFG, "utf8")).port || 4000; } catch(_) {}

    const versionRows = versions.slice(-10).reverse().map((v, i) => `
<tr>
  <td><code style="color:#60a5fa">${v.branch || v.repo}</code></td>
  <td style="color:var(--text2)">${v.date || ""}</td>
  <td style="color:var(--text3);font-size:.8rem">${(v.files || []).length} ملف</td>
  <td><span class="badge ${v.status === "success" ? "badge-green" : v.status === "failed" ? "badge-red" : "badge-yellow"}">${v.status || "pending"}</span></td>
  <td>
    ${v.repoUrl ? `<a href="${v.repoUrl}" target="_blank" class="btn btn-outline btn-sm">🔗 GitHub</a>` : ""}
  </td>
</tr>`).join("") || `<tr><td colspan="5" style="text-align:center;color:var(--text3)">لا توجد إصدارات بعد</td></tr>`;

    const fileOptions = files.map(f => `<option value="${f}">${f}</option>`).join("");

    const body = `
<div class="page-header">
  <div class="page-title">🤖 مركز التطوير</div>
  <div class="page-sub">وكلاء ذكاء اصطناعي متعددون يتعاونون لتطوير البوت تلقائياً</div>
</div>

<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:24px">
  <div class="stat stat-blue" style="cursor:pointer" onclick="document.getElementById('sec-ai').scrollIntoView({behavior:'smooth'})">
    <div class="stat-glow"></div>
    <div class="stat-icon">🔍💻✅🤖</div>
    <div class="stat-val" style="font-size:1.1rem">4 وكلاء</div>
    <div class="stat-lbl">ذكاء اصطناعي مجاني</div>
  </div>
  <div class="stat" style="background:var(--bg2);border:1px solid rgba(251,191,36,.3);cursor:pointer" onclick="document.getElementById('sec-claude').scrollIntoView({behavior:'smooth'})">
    <div class="stat-glow" style="background:#f59e0b"></div>
    <div class="stat-icon">🤖</div>
    <div class="stat-val" style="font-size:1rem;background:linear-gradient(90deg,#f59e0b,#ef4444);-webkit-background-clip:text;-webkit-text-fill-color:transparent">Claude AI</div>
    <div class="stat-lbl">Anthropic — مجاني</div>
  </div>
  <div class="stat stat-green" style="cursor:pointer" onclick="document.getElementById('sec-github').scrollIntoView({behavior:'smooth'})">
    <div class="stat-glow"></div>
    <div class="stat-icon">🐙</div>
    <div class="stat-val" style="font-size:1.1rem">${hasToken ? "✅ مُعَدّ" : "⚠️ يحتاج توكن"}</div>
    <div class="stat-lbl">إعداد GitHub</div>
  </div>
  <div class="stat stat-purple" style="cursor:pointer" onclick="document.getElementById('sec-versions').scrollIntoView({behavior:'smooth'})">
    <div class="stat-glow"></div>
    <div class="stat-icon">📦</div>
    <div class="stat-val">${versions.length}</div>
    <div class="stat-lbl">إصدارات محفوظة</div>
  </div>
  <div class="stat" style="background:var(--bg2);border:1px solid rgba(16,185,129,.4);cursor:pointer;grid-column:span 2" onclick="document.getElementById('sec-smart-deploy').scrollIntoView({behavior:'smooth'})">
    <div class="stat-glow" style="background:#10b981"></div>
    <div class="stat-icon">🚀</div>
    <div class="stat-val" style="font-size:1rem;color:var(--green)">${loadSmartVersions().activeRepo || "لا يوجد تحديث بعد"}</div>
    <div class="stat-lbl">النشر الذكي — الإصدار النشط</div>
  </div>
</div>

<!-- ── GitHub Settings ───────────────────────────────────────────── -->
<div class="card" id="sec-github">
  <div class="card-header">
    <div class="card-title">🐙 إعداد GitHub</div>
    <span class="badge ${hasToken ? "badge-green" : "badge-red"}">${hasToken ? "✅ موصول" : "❌ بحاجة توكن"}</span>
  </div>

  <div style="background:rgba(59,130,246,.08);border:1px solid rgba(59,130,246,.3);border-radius:10px;padding:14px;margin-bottom:16px">
    <div style="font-size:.83rem;font-weight:700;color:#60a5fa;margin-bottom:8px">🔑 أنشئ توكن GitHub من هنا (اضغط)</div>
    <a href="https://github.com/settings/tokens/new?scopes=repo,delete_repo&description=WHITE-V3-Panel" target="_blank"
       style="display:inline-flex;align-items:center;gap:8px;background:rgba(59,130,246,.15);border:1px solid rgba(59,130,246,.5);color:#93c5fd;padding:8px 14px;border-radius:8px;font-size:.78rem;text-decoration:none;font-weight:600;word-break:break-all">
      🔗 github.com/settings/tokens/new?scopes=repo,delete_repo
    </a>
    <div style="font-size:.75rem;color:var(--text3);margin-top:8px">
      الصلاحيات: <code style="color:#60a5fa">repo</code> (كاملة) + <code style="color:#60a5fa">delete_repo</code> —
      بعد الإنشاء: الصق التوكن في الحقل أدناه أو في Replit Secrets باسم <code style="color:#fbbf24">GITHUB_TOKEN</code>
    </div>
  </div>

  <div class="form-grid">
    <div class="form-group">
      <label class="form-label">🔑 GitHub Token (PAT)</label>
      <input type="password" id="ghToken" class="form-control" value="${hasToken ? "••••••••••••••••" : ""}" placeholder="ghp_xxxxxxxxxxxx"/>
      <div style="font-size:.75rem;margin-top:4px">
        ${process.env.GITHUB_TOKEN
          ? `<span style="color:var(--green)">✅ محمّل من Replit Secrets (GITHUB_TOKEN)</span>`
          : cfg.githubTokenEnc
            ? `<span style="color:var(--yellow)">⚠️ محفوظ بشكل مخفي داخل الإعدادات</span>`
            : `<span style="color:var(--red)">❌ لا يوجد توكن</span>`}
      </div>
    </div>
    <div class="form-group">
      <label class="form-label">👤 اسم المالك (Owner)</label>
      <input type="text" id="ghOwner" class="form-control" value="${cfg.baseOwner || "castrolmocro"}" placeholder="castrolmocro"/>
    </div>
    <div class="form-group">
      <label class="form-label">📁 الريبو الهدف (Push All)</label>
      <input type="text" id="ghBaseRepo" class="form-control" value="${cfg.baseRepo || "WHITE-V3"}" placeholder="WHITE-V3"/>
    </div>
    <div class="form-group">
      <label class="form-label">🚂 Railway App URL</label>
      <input type="text" id="railwayUrl" class="form-control" value="${cfg.railwayUrl || ""}" placeholder="https://app.railway.app"/>
    </div>
    <div class="form-group">
      <label class="form-label">🪝 Railway Deploy Webhook</label>
      <input type="text" id="railwayWebhook" class="form-control" value="${cfg.railwayWebhook || ""}" placeholder="https://backboard.railway.app/webhook/..."/>
      <div style="font-size:.75rem;color:var(--text3);margin-top:4px">Railway → Settings → Webhooks → Deploy Webhook</div>
    </div>
    <div class="form-group">
      <label class="form-label">🔌 بورت البانل (الحالي: ${_savedPort || 8080})</label>
      <input type="number" id="panelPort" class="form-control" value="${_savedPort || 8080}" min="1024" max="65535"/>
      <div style="font-size:.75rem;color:var(--text3);margin-top:4px">⚠️ يتطلب إعادة تشغيل البوت</div>
    </div>
  </div>
  <div class="btn-row">
    <button class="btn btn-primary" onclick="saveGhConfig()">💾 حفظ الإعدادات</button>
    <button class="btn btn-outline" onclick="testGhToken()">🔍 اختبار الاتصال</button>
    <button class="btn btn-outline" onclick="listMyRepos()">📋 ريبوهاتي</button>
    <button class="btn btn-outline" onclick="savePort()">🔌 حفظ البورت</button>
  </div>
  <div id="ghStatus" style="margin-top:12px"></div>
</div>

<!-- ── Push ALL to GitHub ─────────────────────────────────────────── -->
<div class="card" style="border-color:rgba(16,185,129,.4)">
  <div class="card-header">
    <div class="card-title" style="color:var(--green)">🚀 رفع كل الكود لـ GitHub</div>
    <span class="badge badge-green">git push --force</span>
  </div>
  <p style="color:var(--text3);font-size:.83rem;margin-bottom:14px">
    يرفع <strong style="color:var(--text)">جميع ملفات المشروع</strong> دفعة واحدة عبر <code>git push --force</code>.
    أسرع بكثير من رفع الملفات واحداً واحداً.
  </p>
  <div class="form-grid">
    <div class="form-group">
      <label class="form-label">📁 الريبو الهدف</label>
      <input type="text" id="pushAllRepo" class="form-control" value="${cfg.baseRepo || "WHITE-V3"}" placeholder="WHITE-V3"/>
    </div>
    <div class="form-group">
      <label class="form-label">👤 المالك</label>
      <input type="text" id="pushAllOwner" class="form-control" value="${cfg.baseOwner || "castrolmocro"}" placeholder="castrolmocro"/>
    </div>
    <div class="form-group">
      <label class="form-label">🌿 الفرع</label>
      <input type="text" id="pushAllBranch" class="form-control" value="main" placeholder="main"/>
    </div>
    <div class="form-group">
      <label class="form-label">💬 رسالة الـ Commit</label>
      <input type="text" id="pushAllMsg" class="form-control" value="🚀 Push from WHITE V3 Panel"/>
    </div>
  </div>
  <div class="btn-row">
    <button class="btn btn-success" style="font-size:.95rem;padding:12px 28px" onclick="pushAllToGithub()">
      🚀 رفع كل الكود الآن
    </button>
    <button class="btn btn-primary" style="background:rgba(139,92,246,.9)" onclick="pushAllAndMakePrivate()">🔒 رفع + جعل الريبو خاصاً</button>
    <button class="btn btn-yellow" onclick="pushAllThenRailway()">🚀🚂 رفع + نشر Railway</button>
  </div>
  <div id="pushAllStatus" style="margin-top:12px"></div>
</div>

<!-- ── Advanced Repo Management ──────────────────────────────────── -->
<div class="card">
  <div class="card-header">
    <div class="card-title">⚙️ إدارة متقدمة</div>
  </div>
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
    <div style="background:var(--bg3);border:1px solid var(--border);border-radius:10px;padding:16px">
      <div style="font-weight:700;color:var(--text);margin-bottom:10px">🔒 خصوصية الريبو</div>
      <div class="form-group">
        <input type="text" id="visRepo" class="form-control" placeholder="اسم الريبو (مثال: WHITE-V3)"/>
      </div>
      <div class="btn-row" style="margin-top:8px">
        <button class="btn btn-outline btn-sm" onclick="setRepoVisibility(true)">🔒 خاص</button>
        <button class="btn btn-outline btn-sm" onclick="setRepoVisibility(false)">🌐 عام</button>
      </div>
      <div id="visStatus" style="margin-top:8px;font-size:.8rem"></div>
    </div>
    <div style="background:var(--bg3);border:1px solid var(--border);border-radius:10px;padding:16px">
      <div style="font-weight:700;color:var(--text);margin-bottom:10px">🚂 Railway Redeploy</div>
      <p style="color:var(--text3);font-size:.8rem;margin-bottom:10px">أرسل webhook لـ Railway لإعادة نشر التطبيق تلقائياً.</p>
      <button class="btn btn-yellow btn-sm" onclick="railwayRedeploy()">🚂 نشر على Railway الآن</button>
      <div id="railwayStatus" style="margin-top:8px;font-size:.8rem"></div>
    </div>
  </div>
</div>

<!-- ── File Upload ────────────────────────────────────────────────── -->
<div class="card" style="border-color:rgba(16,185,129,.35)">
  <div class="card-header">
    <div class="card-title" style="color:var(--green)">📤 رفع ملفات للبوت</div>
    <span class="badge badge-green">zip • js • json • txt • md</span>
  </div>
  <p style="color:var(--text3);font-size:.83rem;margin-bottom:14px">
    ارفع سكربتات، أوامر، ملفات ZIP أو أي ملف نصي مباشرة للبوت. ملفات ZIP يتم استخراجها تلقائياً.
  </p>
  <div style="display:grid;grid-template-columns:1fr auto;gap:10px;align-items:end">
    <div class="form-group" style="margin-bottom:0">
      <label class="form-label">المجلد الهدف</label>
      <select id="uploadTargetDir" class="form-control">
        <option value="scripts/cmds">scripts/cmds — أوامر البوت</option>
        <option value="scripts/events">scripts/events — أحداث البوت</option>
        <option value="">الجذر (root)</option>
      </select>
    </div>
    <div>
      <label class="form-label" style="visibility:hidden">.</label>
      <label class="btn btn-success" style="cursor:pointer;display:block;text-align:center">
        📂 اختر ملف
        <input type="file" id="uploadFileInput" style="display:none" accept=".js,.json,.txt,.md,.zip,.yaml,.yml,.sh,.env" onchange="uploadFile(this)"/>
      </label>
    </div>
  </div>
  <div id="uploadStatus" style="margin-top:12px;font-size:.85rem"></div>
</div>

<!-- ── File Selector ──────────────────────────────────────────────── -->
<div class="card">
  <div class="card-header">
    <div class="card-title">📂 اختيار ملفات كسياق للذكاء الاصطناعي</div>
  </div>
  <p style="color:var(--text3);font-size:.83rem;margin-bottom:12px">اختر الملفات التي تريد أن يقرأها الذكاء الاصطناعي كسياق عند تنفيذ طلبك.</p>
  <select id="fileSelect" class="form-control" multiple style="height:140px">
    ${fileOptions}
  </select>
  <div style="font-size:.75rem;color:var(--text3);margin-top:6px">Ctrl+Click لاختيار أكثر من ملف</div>
  <div class="btn-row">
    <button class="btn btn-outline btn-sm" onclick="selectAll()">اختيار الكل</button>
    <button class="btn btn-outline btn-sm" onclick="clearSelect()">إلغاء الاختيار</button>
    <button class="btn btn-outline btn-sm" onclick="previewFile()">👁️ معاينة الملف</button>
  </div>
  <pre id="filePreview" style="display:none;background:#030712;border:1px solid var(--border);border-radius:8px;padding:12px;font-size:.75rem;max-height:200px;overflow-y:auto;color:#94a3b8;margin-top:10px;white-space:pre-wrap"></pre>
</div>

<!-- ── AI Chat ────────────────────────────────────────────────────── -->
<div class="card" id="sec-ai">
  <div class="card-header">
    <div class="card-title">🤖 مركز تواصل الوكلاء</div>
    <div style="display:flex;gap:8px;align-items:center">
      <span class="badge badge-blue" title="Pollinations.ai — مجاني 100%">🆓 مجاني</span>
      <button class="btn btn-outline btn-sm" onclick="clearChat()">🗑️ مسح</button>
    </div>
  </div>

  <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:14px">
    <div style="background:var(--bg3);border:1px solid rgba(59,130,246,.3);border-radius:10px;padding:12px;text-align:center">
      <div style="font-size:1.4rem">🔍</div>
      <div style="font-size:.82rem;font-weight:700;color:#60a5fa;margin-top:4px">المحلل</div>
      <div style="font-size:.72rem;color:var(--text3)">llama (مجاني)</div>
    </div>
    <div style="background:var(--bg3);border:1px solid rgba(139,92,246,.3);border-radius:10px;padding:12px;text-align:center">
      <div style="font-size:1.4rem">💻</div>
      <div style="font-size:.82rem;font-weight:700;color:#c4b5fd;margin-top:4px">المطور</div>
      <div style="font-size:.72rem;color:var(--text3)">mistral (مجاني)</div>
    </div>
    <div style="background:var(--bg3);border:1px solid rgba(16,185,129,.3);border-radius:10px;padding:12px;text-align:center">
      <div style="font-size:1.4rem">✅</div>
      <div style="font-size:.82rem;font-weight:700;color:#6ee7b7;margin-top:4px">المراجع</div>
      <div style="font-size:.72rem;color:var(--text3)">openai (مجاني)</div>
    </div>
    <div style="background:var(--bg3);border:1px solid rgba(251,191,36,.3);border-radius:10px;padding:12px;text-align:center">
      <div style="font-size:1.4rem">🤖</div>
      <div style="font-size:.82rem;font-weight:700;background:linear-gradient(90deg,#f59e0b,#ef4444);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-top:4px">Claude AI</div>
      <div style="font-size:.72rem;color:var(--text3)">Anthropic (مجاني)</div>
    </div>
  </div>

  <div id="chatBox" style="background:#030712;border:1px solid var(--border);border-radius:10px;padding:16px;min-height:300px;max-height:500px;overflow-y:auto;margin-bottom:14px;font-size:.85rem;line-height:1.7"></div>

  <div style="display:flex;gap:10px">
    <textarea id="chatInput" class="form-control" rows="3" placeholder="اكتب طلبك هنا... مثال: أضف أمر يعرض قائمة بالأوامر المتاحة" style="flex:1"></textarea>
    <div style="display:flex;flex-direction:column;gap:8px">
      <button class="btn btn-primary" onclick="sendToAgents()" style="height:50px;white-space:nowrap">🚀 إرسال للوكلاء</button>
      <button class="btn btn-outline" onclick="sendSingle('openai')" style="height:40px;font-size:.78rem">🔍 محلل فقط</button>
      <button class="btn btn-outline" onclick="sendSingle('claude')" style="height:40px;font-size:.78rem;border-color:rgba(251,191,36,.4);color:#fbbf24">🤖 Claude فقط</button>
    </div>
  </div>

  <div id="agentStatus" style="margin-top:10px;font-size:.82rem;color:var(--text3)"></div>
</div>

<!-- ── Claude AI Dedicated Section ───────────────────────────────── -->
<div class="card" id="sec-claude" style="border-color:rgba(251,191,36,.3)">
  <div class="card-header">
    <div class="card-title" style="background:linear-gradient(90deg,#f59e0b,#ef4444);-webkit-background-clip:text;-webkit-text-fill-color:transparent">🤖 Claude AI — محادثة مباشرة</div>
    <div style="display:flex;gap:8px;align-items:center">
      <span class="badge" style="background:rgba(251,191,36,.1);color:#fbbf24;border:1px solid rgba(251,191,36,.3)">🆓 مجاني بدون مفتاح</span>
      <button class="btn btn-outline btn-sm" onclick="clearClaudeChat()">🗑️ مسح</button>
    </div>
  </div>
  <p style="color:var(--text3);font-size:.83rem;margin-bottom:14px">تحدّث مع Claude من Anthropic مباشرةً. يفهم البرمجة والكود وطلبات التطوير بشكل ممتاز.</p>

  <div id="claudeBox" style="background:#030712;border:1px solid rgba(251,191,36,.2);border-radius:10px;padding:16px;min-height:250px;max-height:450px;overflow-y:auto;margin-bottom:14px;font-size:.85rem;line-height:1.7"></div>

  <div style="display:flex;gap:10px">
    <textarea id="claudeInput" class="form-control" rows="3" placeholder="اسأل Claude أي سؤال عن البوت أو البرمجة..." style="flex:1;border-color:rgba(251,191,36,.3)"></textarea>
    <button class="btn btn-yellow" onclick="sendToClaude()" style="height:80px;white-space:nowrap;padding:0 20px">🤖<br/>إرسال<br/>لـ Claude</button>
  </div>

  <script>
  let claudeHistory = [];
  function appendClaudeMsg(who, icon, color, content) {
    const box = document.getElementById("claudeBox");
    const div = document.createElement("div");
    div.style.cssText = "margin-bottom:14px;padding:12px;border-radius:10px;background:var(--bg3);border:1px solid var(--border)";
    const formatted = content.replace(/\`\`\`(\\w+)?\\n?([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
      if(code.trim()) return \`<pre style="background:#010409;border:1px solid #1e2d45;border-radius:8px;padding:12px;font-size:.73rem;overflow-x:auto;white-space:pre-wrap;color:#c9d1d9;margin:8px 0">\${code.replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre><button class="btn btn-outline btn-sm" style="font-size:.72rem" onclick="this.previousElementSibling && navigator.clipboard.writeText(this.previousElementSibling.innerText).then(()=>{this.textContent='✅ تم';setTimeout(()=>this.textContent='📋 نسخ',2000)})">📋 نسخ</button>\`;
      return _;
    }).replace(/\\n/g,"<br/>");
    div.innerHTML = \`<div style="font-size:.8rem;font-weight:700;color:\${color};margin-bottom:6px">\${icon} \${who}</div><div style="color:var(--text);line-height:1.7">\${formatted}</div>\`;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }
  function clearClaudeChat() {
    document.getElementById("claudeBox").innerHTML="";
    claudeHistory=[];
    fetch("/api/devhub/chat/clear",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({target:"claude"})});
  }
  // Load Claude history on page start
  (async()=>{
    try {
      const r = await fetch("/api/devhub/chat/history");
      const d = await r.json();
      if(d.claudeHistory && d.claudeHistory.length) {
        claudeHistory = d.claudeHistory;
        d.claudeHistory.forEach(m => {
          if(m.role==="user") appendClaudeMsg("أنت","👤","#94a3b8", m.content.replace(/</g,'&lt;').replace(/>/g,'&gt;'));
          else appendClaudeMsg("Claude AI","🤖","#fbbf24", m.content);
        });
      }
    } catch(_) {}
  })();
  async function sendToClaude() {
    const inp = document.getElementById("claudeInput");
    const msg = inp.value.trim();
    if(!msg) return showToast("❌ اكتب سؤالك أولاً","error");
    const files = getSelectedFiles();
    let fileContexts = [];
    for(const f of files.slice(0,2)) {
      try { const r = await api("/api/devhub/file",{path:f}); if(r.content) fileContexts.push({path:f,content:r.content.slice(0,3000)}); } catch(_) {}
    }
    appendClaudeMsg("أنت","👤","#94a3b8", msg.replace(/</g,'&lt;').replace(/>/g,'&gt;'));
    inp.value = "";
    const thinking = document.createElement("div");
    thinking.id = "claude-thinking";
    thinking.style.cssText = "margin-bottom:14px;padding:12px;border-radius:10px;background:var(--bg3);color:var(--text3);font-size:.84rem;animation:pulse 1.5s infinite";
    thinking.innerHTML = "🤖 Claude يفكر...";
    document.getElementById("claudeBox").appendChild(thinking);
    document.getElementById("claudeBox").scrollTop = 99999;
    claudeHistory.push({role:"user", content: msg});
    const r = await fetch("/api/devhub/ai/single",{
      method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ model:"claude", message: msg, files: fileContexts, history: claudeHistory.slice(-8) })
    });
    const data = await r.json();
    const th = document.getElementById("claude-thinking");
    if(th) th.remove();
    if(data.ok) {
      claudeHistory.push({role:"assistant", content: data.reply});
      appendClaudeMsg("Claude AI","🤖","#fbbf24", data.reply);
    } else {
      appendClaudeMsg("خطأ","❌","#f87171", data.error || "فشل الاتصال");
    }
  }
  document.getElementById("claudeInput")?.addEventListener("keydown", e => {
    if(e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendToClaude();
  });
  </script>
</div>

<!-- ══ النشر الذكي ══════════════════════════════════════════════════ -->
<div class="card" id="sec-smart-deploy" style="border-color:rgba(16,185,129,.5)">
  <div class="card-header">
    <div class="card-title" style="color:var(--green)">🚀 النشر الذكي — Versioned Deploy</div>
    <span class="badge badge-green">Auto Rollback</span>
  </div>

  <div style="background:rgba(16,185,129,.06);border:1px solid rgba(16,185,129,.25);border-radius:10px;padding:14px;margin-bottom:16px;font-size:.82rem;color:var(--text2)">
    <strong style="color:var(--green)">كيف يعمل النظام؟</strong><br/>
    كل تحديث يصنع ريبو <strong>جديد ومنفصل</strong> (مثال: <code>WHITE-V3-upd-1</code> ثم <code>upd-2</code>...) ويُنشر على Railway تلقائياً.
    الريبو الأصلي يبقى <strong>نظيفاً دائماً</strong> كمرجع. عند كسر البوت يمكن التراجع لأي إصدار سابق بضغطة واحدة.
    يُحذف القديم تلقائياً ويبقى آخر N إصدار فقط.
  </div>

  <!-- إعداد Railway API -->
  <div style="background:var(--bg3);border:1px solid var(--border);border-radius:10px;padding:16px;margin-bottom:16px">
    <div style="font-weight:700;color:var(--text);margin-bottom:12px">🚂 إعداد Railway API <span style="font-size:.75rem;font-weight:400;color:var(--text3)">(مطلوب لتغيير الريبو تلقائياً)</span></div>
    <div style="font-size:.78rem;color:var(--text3);margin-bottom:12px">
      أنشئ Railway API Token من:
      <a href="https://railway.app/account/tokens" target="_blank" style="color:#60a5fa">railway.app/account/tokens</a> ←
      ثم اختر مشروعك والـ service والـ environment
    </div>
    <div class="form-grid">
      <div class="form-group">
        <label class="form-label">🔑 Railway API Token</label>
        <input type="password" id="sdRailwayToken" class="form-control" value="${cfg.railwayApiToken ? "••••••••••••••••" : ""}" placeholder="railway_... أو ابقِه فارغاً لاستخدام الـ webhook فقط"/>
      </div>
      <div class="form-group">
        <label class="form-label">📁 اسم الريبو الأصلي (المرجع — لا يُمس)</label>
        <input type="text" id="sdBaseRepo" class="form-control" value="${cfg.baseRepo || "WHITE-V3"}" placeholder="WHITE-V3"/>
        <div style="font-size:.72rem;color:var(--text3);margin-top:3px">⛔ لن يُرفع إليه أي تحديث — مرجع فقط</div>
      </div>
      <div class="form-group">
        <label class="form-label">📊 أقصى عدد إصدارات محفوظة</label>
        <input type="number" id="sdMaxKeep" class="form-control" value="${cfg.maxUpdateRepos || 5}" min="2" max="20"/>
      </div>
      <div class="form-group">
        <label class="form-label">🪝 Railway Webhook (بديل API)</label>
        <input type="text" id="sdWebhook" class="form-control" value="${cfg.railwayWebhook || ""}" placeholder="https://backboard.railway.app/webhook/..."/>
      </div>
    </div>
    <div class="btn-row" style="margin-bottom:0">
      <button class="btn btn-primary" onclick="saveSmartDeployConfig()">💾 حفظ إعداد النشر</button>
      <button class="btn btn-outline" onclick="loadRailwayProjects()">📋 تحميل المشاريع من Railway</button>
    </div>
    <div id="sdProjectsBox" style="margin-top:12px"></div>
  </div>

  <!-- الريبو الأصلي والإصدار النشط -->
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:16px" class="two-col">
    <div style="background:rgba(239,68,68,.07);border:1px solid rgba(239,68,68,.25);border-radius:10px;padding:14px">
      <div style="font-size:.75rem;color:var(--text3);margin-bottom:6px">⛔ الريبو الأصلي (محمي)</div>
      <div id="sdBaseRepoDisplay" style="font-weight:700;color:#f87171;font-size:.9rem">
        📁 ${cfg.baseRepo || "—"}
      </div>
      <div style="font-size:.72rem;color:var(--text3);margin-top:4px">لا يُمس أبداً بواسطة النشر الذكي</div>
    </div>
    <div style="background:rgba(16,185,129,.07);border:1px solid rgba(16,185,129,.25);border-radius:10px;padding:14px">
      <div style="font-size:.75rem;color:var(--text3);margin-bottom:6px">✅ الإصدار النشط حالياً</div>
      <div id="sdActiveDisplay" style="font-weight:700;color:var(--green);font-size:.9rem">—</div>
      <div style="font-size:.72rem;color:var(--text3);margin-top:4px" id="sdActiveDate">لا يوجد تحديث بعد</div>
    </div>
  </div>

  <!-- زر التحديث الجديد -->
  <div style="background:var(--bg3);border:1px solid rgba(16,185,129,.3);border-radius:10px;padding:16px;margin-bottom:16px">
    <div style="font-weight:700;color:var(--text);margin-bottom:10px">📦 إنشاء تحديث جديد</div>
    <div class="form-grid">
      <div class="form-group">
        <label class="form-label">💬 رسالة التحديث</label>
        <input type="text" id="sdCommitMsg" class="form-control" value="🚀 تحديث تلقائي من بانل WHITE V3" placeholder="وصف التحديث..."/>
      </div>
      <div class="form-group">
        <label class="form-label" style="display:flex;align-items:center;gap:6px">
          <input type="checkbox" id="sdMakePrivate" checked/> جعل الريبو خاصاً تلقائياً
        </label>
        <label class="form-label" style="display:flex;align-items:center;gap:6px;margin-top:8px">
          <input type="checkbox" id="sdAutoCleanup" checked/> حذف الإصدارات القديمة تلقائياً
        </label>
      </div>
    </div>
    <button class="btn btn-success" style="font-size:1rem;padding:12px 32px;width:100%" onclick="smartDeployCreate()">
      🚀 إنشاء تحديث جديد ونشره على Railway
    </button>
    <div id="sdCreateStatus" style="margin-top:12px"></div>
  </div>

  <!-- جدول الإصدارات الذكية -->
  <div>
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">
      <div style="font-weight:700;color:var(--text)">📋 سجل الإصدارات</div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-outline btn-sm" onclick="loadSmartVersions()">🔄 تحديث</button>
        <button class="btn btn-outline btn-sm" onclick="smartCleanup()">🗑️ تنظيف القديم</button>
      </div>
    </div>
    <div id="sdVersionsTable">
      <div style="color:var(--text3);text-align:center;padding:20px;font-size:.85rem">اضغط 🔄 لتحميل الإصدارات</div>
    </div>
  </div>
</div>

<!-- ── Apply & Push ───────────────────────────────────────────────── -->
<div class="card">
  <div class="card-header">
    <div class="card-title">🚀 تطبيق التغييرات ورفعها</div>
  </div>
  <p style="color:var(--text3);font-size:.83rem;margin-bottom:14px">بعد مراجعة ردود الوكلاء، يمكنك تطبيق التغييرات على ملفات البوت ورفعها لريبو جديد على GitHub.</p>

  <div class="form-grid">
    <div class="form-group">
      <label class="form-label">اسم الإصدار / الفرع</label>
      <input type="text" id="updateName" class="form-control" placeholder="update-feature-x" value="update-${Date.now()}"/>
    </div>
    <div class="form-group">
      <label class="form-label">رسالة الـ commit</label>
      <input type="text" id="commitMsg" class="form-control" placeholder="feat: إضافة ميزة جديدة" value="🤖 Auto-update by DevHub"/>
    </div>
  </div>

  <div class="form-group">
    <label class="form-label">الملفات التي سيتم رفعها</label>
    <select id="pushFileSelect" class="form-control" multiple style="height:120px">
      ${fileOptions}
    </select>
  </div>

  <div class="btn-row">
    <button class="btn btn-success" onclick="applyAndPush('branch')">📤 رفع كـ Branch جديد</button>
    <button class="btn btn-purple" onclick="applyAndPush('repo')">🆕 إنشاء ريبو جديد</button>
    <button class="btn btn-outline" onclick="applyFromChat()">📋 تطبيق كود من المحادثة</button>
  </div>
  <div id="pushStatus" style="margin-top:12px"></div>
</div>

<!-- ── Versions ───────────────────────────────────────────────────── -->
<div class="card" id="sec-versions">
  <div class="card-header">
    <div class="card-title">📦 سجل الإصدارات</div>
    <button class="btn btn-outline btn-sm" onclick="loadVersions()">🔄 تحديث</button>
  </div>
  <div id="versionsTable">
    <div class="table-responsive" style="overflow-x:auto">
      <table class="table">
        <thead><tr><th>الفرع/الريبو</th><th>التاريخ</th><th>الملفات</th><th>الحالة</th><th>رابط</th></tr></thead>
        <tbody>${versionRows}</tbody>
      </table>
    </div>
  </div>
</div>

<!-- ── Repos Explorer ─────────────────────────────────────────────── -->
<div class="card">
  <div class="card-header">
    <div class="card-title">🗂️ مستعرض الريبوهات</div>
    <button class="btn btn-success btn-sm" onclick="createNewRepo()">➕ إنشاء ريبو جديد</button>
  </div>
  <div id="repoList" style="color:var(--text3);font-size:.85rem">اضغط "تحديث" لعرض الريبوهات</div>
  <div class="btn-row">
    <button class="btn btn-outline btn-sm" onclick="refreshRepos()">🔄 تحديث الريبوهات</button>
  </div>
</div>

<script>
let chatHistory = [];
let lastAgentCode = "";

// ─ Load chat history from server on page start ────────────────────
(async function initChatHistory(){
  try {
    const r = await fetch("/api/devhub/chat/history");
    const d = await r.json();
    if(d.chatHistory && d.chatHistory.length) {
      chatHistory = d.chatHistory;
      d.chatHistory.forEach(m => {
        if(m.role === "user") appendUserMsg(m.content);
        else appendMsg("🤖 مركز التطوير","","#60a5fa", m.content);
      });
    }
  } catch(_) {}
})();

// ─ File Upload ────────────────────────────────────────────────────
async function uploadFile(input) {
  const file = input.files[0];
  if(!file) return;
  const st = document.getElementById("uploadStatus");
  const targetDir = document.getElementById("uploadTargetDir").value;
  st.innerHTML = \`<span style="color:var(--text3)">⏳ جارٍ رفع \${file.name}...</span>\`;
  const fd = new FormData();
  fd.append("file", file);
  fd.append("targetDir", targetDir);
  try {
    const r = await fetch("/api/devhub/upload", { method:"POST", body: fd });
    const data = await r.json();
    if(data.ok) {
      st.innerHTML = \`<span style="color:var(--green)">✅ \${data.message}</span>\`;
      showToast("✅ " + data.message, "success");
    } else {
      st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error}</span>\`;
      showToast("❌ " + data.error, "error");
    }
  } catch(e) {
    st.innerHTML = \`<span style="color:var(--red)">❌ \${e.message}</span>\`;
  }
  input.value = "";
}

// ─ Chat rendering ─────────────────────────────────────────────────
function appendMsg(who, icon, color, content, isCode=false) {
  const box = document.getElementById("chatBox");
  const div = document.createElement("div");
  div.style.cssText = "margin-bottom:16px;padding:14px;border-radius:10px;background:var(--bg3);border:1px solid var(--border)";
  const header = \`<div style="font-size:.8rem;font-weight:700;color:\${color};margin-bottom:8px">\${icon} \${who}</div>\`;

  // format code blocks
  const formatted = content.replace(/\`\`\`(\\w+)?\\n?([\\s\\S]*?)\`\`\`/g, (_, lang, code) => {
    if(code.trim()) {
      lastAgentCode = code.trim();
      return \`<pre style="background:#010409;border:1px solid #1e2d45;border-radius:8px;padding:12px;font-size:.73rem;overflow-x:auto;white-space:pre-wrap;color:#c9d1d9;margin:8px 0">\${code.replace(/</g,'&lt;').replace(/>/g,'&gt;')}</pre><button class="btn btn-outline btn-sm" style="font-size:.72rem;margin-bottom:8px" onclick="copyCode(this)">📋 نسخ الكود</button>\`;
    }
    return _;
  }).replace(/\\n/g, "<br/>");

  div.innerHTML = header + \`<div style="color:var(--text);line-height:1.7">\${formatted}</div>\`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

function appendUserMsg(msg) {
  appendMsg("أنت", "👤", "#94a3b8", msg.replace(/</g,'&lt;').replace(/>/g,'&gt;'));
}

function appendThinking(agent) {
  const box = document.getElementById("chatBox");
  const div = document.createElement("div");
  div.id = "thinking-" + agent;
  div.style.cssText = "margin-bottom:16px;padding:14px;border-radius:10px;background:var(--bg3);border:1px solid var(--border);color:var(--text3);font-size:.84rem;animation:pulse 1.5s infinite";
  const agentLabels = { analyst:"🔍 المحلل", implementer:"💻 المطور", reviewer:"✅ المراجع", claude:"🤖 Claude" };
  div.innerHTML = \`\${agentLabels[agent] || agent} يفكر...\`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}

function removeThinking(agent) {
  const el = document.getElementById("thinking-" + agent);
  if (el) el.remove();
}

function copyCode(btn) {
  const pre = btn.previousElementSibling;
  navigator.clipboard.writeText(pre.innerText).then(() => {
    btn.textContent = "✅ تم النسخ";
    setTimeout(() => btn.textContent = "📋 نسخ الكود", 2000);
  });
}

function clearChat() {
  document.getElementById("chatBox").innerHTML = "";
  chatHistory = [];
  lastAgentCode = "";
  fetch("/api/devhub/chat/clear",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({target:"chat"})});
}

// ─ Get selected files ─────────────────────────────────────────────
function getSelectedFiles() {
  const sel = document.getElementById("fileSelect");
  return Array.from(sel.selectedOptions).map(o => o.value);
}

function selectAll() {
  const sel = document.getElementById("fileSelect");
  Array.from(sel.options).forEach(o => o.selected = true);
}
function clearSelect() {
  const sel = document.getElementById("fileSelect");
  Array.from(sel.options).forEach(o => o.selected = false);
}
async function previewFile() {
  const files = getSelectedFiles();
  if(!files.length) return showToast("اختر ملفاً أولاً","error");
  const r = await api("/api/devhub/file", {path: files[0]});
  const pre = document.getElementById("filePreview");
  pre.style.display = "block";
  pre.textContent = r.content || r.error || "لا يوجد محتوى";
}

// ─ Send to agents ─────────────────────────────────────────────────
async function sendToAgents() {
  const input = document.getElementById("chatInput");
  const msg = input.value.trim();
  if(!msg) return showToast("اكتب طلبك أولاً","error");
  input.value = "";

  appendUserMsg(msg);
  chatHistory.push({ role:"user", content: msg });

  const files = getSelectedFiles();
  document.getElementById("agentStatus").innerHTML = "⏳ جارٍ تحميل ملفات السياق...";

  let fileContexts = [];
  for(const f of files.slice(0,5)) {
    const r = await api("/api/devhub/file", {path:f});
    if(r.content) fileContexts.push({path:f, content:r.content});
  }

  document.getElementById("agentStatus").innerHTML = "🔍 المحلل يعمل...";
  const thinkA = appendThinking("analyst");

  const r = await fetch("/api/devhub/ai/pipeline", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ message:msg, files:fileContexts, history: chatHistory.slice(-8) })
  });

  removeThinking("analyst");

  if(!r.ok) {
    const err = await r.json();
    document.getElementById("agentStatus").innerHTML = "❌ خطأ: " + (err.error||"فشل الاتصال");
    return showToast("❌ فشل الاتصال بالذكاء الاصطناعي","error");
  }

  const data = await r.json();
  document.getElementById("agentStatus").innerHTML = "";

  if(data.steps) {
    const agentColors = { analyst:"#60a5fa", implementer:"#c4b5fd", reviewer:"#6ee7b7" };
    for(const step of data.steps) {
      appendMsg(step.icon + " " + step.name, "", agentColors[step.agent]||"#94a3b8", step.reply);
      chatHistory.push({ role:"assistant", content:"["+step.name+"]: " + step.reply });
    }
  } else {
    appendMsg("🤖 الذكاء الاصطناعي","","#60a5fa", data.reply || "لا يوجد رد");
    chatHistory.push({ role:"assistant", content: data.reply||"" });
  }
}

async function sendSingle(model) {
  const inp = document.getElementById("chatInput");
  const msg = inp.value.trim();
  if(!msg) return showToast("اكتب طلبك أولاً","error");
  inp.value = "";

  appendUserMsg(msg);
  chatHistory.push({role:"user", content: msg});
  const thk = appendThinking("analyst");
  document.getElementById("agentStatus").innerHTML = "⏳ جارٍ المعالجة...";

  const files = getSelectedFiles();
  let fileContexts = [];
  for(const f of files.slice(0,3)) {
    try { const r = await api("/api/devhub/file", {path:f}); if(r.content) fileContexts.push({path:f, content:r.content.slice(0,3000)}); } catch(_){}
  }

  const r = await fetch("/api/devhub/ai/single", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body:JSON.stringify({model, message:msg, files:fileContexts, history:chatHistory.slice(-8)})
  });
  removeThinking("analyst");

  const data = await r.json();
  document.getElementById("agentStatus").innerHTML = "";
  const modelLabel = { openai:"🔍 OpenAI", mistral:"💻 Mistral", llama:"🦙 Llama", claude:"🤖 Claude AI" };
  const modelColor = { openai:"#60a5fa", mistral:"#c4b5fd", llama:"#6ee7b7", claude:"#fbbf24" };
  const reply = data.reply || data.error || "لا يوجد رد";
  appendMsg((modelLabel[model]||("🤖 "+model)), "", modelColor[model]||"#60a5fa", reply);
  chatHistory.push({role:"assistant", content: reply});
}

// ─ GitHub config ──────────────────────────────────────────────────
async function saveGhConfig() {
  const token   = document.getElementById("ghToken").value;
  const owner   = document.getElementById("ghOwner").value.trim();
  const repo    = document.getElementById("ghBaseRepo").value.trim();
  const railway = document.getElementById("railwayUrl").value.trim();
  const webhook = document.getElementById("railwayWebhook").value.trim();
  const payload = { owner, baseRepo: repo, railwayUrl: railway, railwayWebhook: webhook };

  if(token === "••••••••••••••••") {
    const r = await api("/api/devhub/config/save", payload);
    r.ok ? showToast("✅ تم حفظ الإعدادات (التوكن لم يتغير)","success") : showToast("❌ "+r.error,"error");
    return;
  }
  payload.token = token;
  const r = await api("/api/devhub/config/save", payload);
  if(r.ok) {
    showToast("✅ تم حفظ إعدادات GitHub","success");
    document.getElementById("ghToken").value = "••••••••••••••••";
  } else showToast("❌ "+r.error,"error");
}

// ─ Save panel port ────────────────────────────────────────────────
async function savePort() {
  const port = document.getElementById("panelPort").value;
  const r = await fetch("/api/devhub/panel/port", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ port: parseInt(port) })
  });
  const data = await r.json();
  if(data.ok) showToast(\`✅ تم حفظ البورت \${data.port} — أعد تشغيل البوت لتفعيله\`,"success");
  else showToast("❌ "+data.error,"error");
}

// ─ Push ALL to GitHub via git push ───────────────────────────────
async function pushAllToGithub() {
  const repo   = document.getElementById("pushAllRepo").value.trim();
  const owner  = document.getElementById("pushAllOwner").value.trim();
  const branch = document.getElementById("pushAllBranch").value.trim() || "main";
  const msg    = document.getElementById("pushAllMsg").value.trim() || "🚀 Push from WHITE V3 Panel";
  if(!repo || !owner) return showToast("أدخل اسم الريبو والمالك","error");

  const st = document.getElementById("pushAllStatus");
  st.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ الرفع... قد يستغرق 30-60 ثانية</span>';

  const r = await fetch("/api/devhub/github/push-all", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ repo, owner, branch, commitMsg: msg })
  });
  const data = await r.json();
  if(data.ok) {
    st.innerHTML = \`<span style="color:var(--green)">✅ تم الرفع بنجاح! <a href="\${data.url}" target="_blank" style="color:var(--accent2)">🔗 فتح الريبو</a></span>\`;
    showToast("✅ تم رفع الكود بنجاح","success");
    setTimeout(() => loadVersionsTable(), 1000);
  } else {
    st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error||"فشل الرفع"}</span>\`;
    showToast("❌ فشل: "+(data.error||"خطأ غير معروف"),"error");
  }
  return data.ok;
}

// ─ Push ALL + Make Private ────────────────────────────────────────
async function pushAllAndMakePrivate() {
  const repo   = document.getElementById("pushAllRepo").value.trim();
  const owner  = document.getElementById("pushAllOwner").value.trim();
  const branch = document.getElementById("pushAllBranch").value.trim() || "main";
  const msg    = document.getElementById("pushAllMsg").value.trim() || "🚀 Push from WHITE V3 Panel";
  if(!repo || !owner) return showToast("أدخل اسم الريبو والمالك","error");

  const st = document.getElementById("pushAllStatus");
  st.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ الرفع وجعل الريبو خاصاً... قد يستغرق 30-60 ثانية</span>';

  const r = await fetch("/api/devhub/github/push-all-private", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ repo, owner, branch, commitMsg: msg })
  });
  const data = await r.json();
  if(data.ok) {
    st.innerHTML = \`<span style="color:var(--green)">✅ تم الرفع وجعل الريبو 🔒 خاصاً! <a href="\${data.url}" target="_blank" style="color:var(--accent2)">🔗 فتح الريبو</a></span>\`;
    showToast("✅ رُفع الكود والريبو خاص الآن","success");
    setTimeout(() => loadVersionsTable(), 1000);
  } else {
    st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error||"فشل"}</span>\`;
    showToast("❌ فشل: "+(data.error||"خطأ"),"error");
  }
}

// ─ Push then deploy on Railway ───────────────────────────────────
async function pushAllThenRailway() {
  const ok = await pushAllToGithub();
  if(ok) {
    await new Promise(r => setTimeout(r, 2000));
    await railwayRedeploy();
  }
}

// ─ Repo visibility ───────────────────────────────────────────────
async function setRepoVisibility(makePrivate) {
  const repo = document.getElementById("visRepo").value.trim();
  if(!repo) return showToast("أدخل اسم الريبو","error");
  const st = document.getElementById("visStatus");
  st.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ التغيير...</span>';
  const r = await fetch("/api/devhub/github/repo-visibility", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ repo, private: makePrivate })
  });
  const data = await r.json();
  if(data.ok) {
    st.innerHTML = \`<span style="color:var(--green)">✅ الريبو أصبح \${data.private ? "🔒 خاصاً" : "🌐 عاماً"}</span>\`;
    showToast("✅ تم تغيير خصوصية الريبو","success");
    setTimeout(refreshRepos, 1500);
  } else {
    st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error}</span>\`;
    showToast("❌ "+data.error,"error");
  }
}

// ─ Railway Redeploy ──────────────────────────────────────────────
async function railwayRedeploy() {
  const st = document.getElementById("railwayStatus");
  if(st) st.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ الإرسال...</span>';
  const r = await fetch("/api/devhub/railway/redeploy", { method:"POST", headers:{"Content-Type":"application/json"}, body:"{}" });
  const data = await r.json();
  if(data.ok) {
    if(st) st.innerHTML = '<span style="color:var(--green)">✅ تم إرسال أمر النشر لـ Railway!</span>';
    showToast("✅ Railway يعيد النشر الآن","success");
  } else {
    if(st) st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error}</span>\`;
    showToast("❌ "+data.error,"error");
  }
}

async function testGhToken() {
  const st = document.getElementById("ghStatus");
  st.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ الاختبار...</span>';
  const r = await api("/api/devhub/github/test",{});
  if(r.ok) {
    st.innerHTML = \`<span style="color:var(--green)">✅ الاتصال ناجح! مرحباً <strong>\${r.login}</strong> | ريبوهات: \${r.repos}</span>\`;
  } else {
    st.innerHTML = \`<span style="color:var(--red)">❌ فشل: \${r.error}</span>\`;
  }
}

async function listMyRepos() {
  const st = document.getElementById("ghStatus");
  st.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ التحميل...</span>';
  const r = await fetch("/api/devhub/github/repos");
  const data = await r.json();
  if(data.repos) {
    st.innerHTML = "<div style='margin-top:10px;display:flex;flex-wrap:wrap;gap:8px'>" +
      data.repos.map(rp => \`<a href="\${rp.html_url}" target="_blank" class="badge badge-blue" style="text-decoration:none">\${rp.name}</a>\`).join("") + "</div>";
  } else st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error||"فشل"}</span>\`;
}

// ─ Push to GitHub ─────────────────────────────────────────────────
async function applyAndPush(mode) {
  const sel = document.getElementById("pushFileSelect");
  const files = Array.from(sel.selectedOptions).map(o=>o.value);
  if(!files.length) return showToast("اختر ملفات للرفع أولاً","error");

  const branchOrRepo = document.getElementById("updateName").value.trim() || "update-"+Date.now();
  const commitMsg = document.getElementById("commitMsg").value.trim() || "🤖 Auto-update by DevHub";
  const st = document.getElementById("pushStatus");
  st.innerHTML = \`<span style="color:var(--text3)">⏳ جارٍ الرفع (\${mode === "repo" ? "ريبو جديد" : "فرع جديد"})...</span>\`;

  const r = await fetch("/api/devhub/github/push", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ files, branchOrRepo, commitMsg, mode })
  });
  const data = await r.json();
  if(data.ok) {
    st.innerHTML = \`<span style="color:var(--green)">✅ تم الرفع بنجاح! <a href="\${data.url}" target="_blank" style="color:var(--accent2)">🔗 فتح على GitHub</a></span>\`;
    showToast("✅ تم الرفع بنجاح","success");
    setTimeout(() => loadVersionsTable(), 1000);
  } else {
    st.innerHTML = \`<span style="color:var(--red)">❌ \${data.error||"فشل الرفع"}</span>\`;
    showToast("❌ فشل: "+(data.error||"خطأ غير معروف"),"error");
  }
}

function applyFromChat() {
  if(!lastAgentCode) return showToast("لا يوجد كود في المحادثة بعد","error");
  // show modal to pick file
  const file = prompt("أدخل مسار الملف لحفظ الكود فيه:\\nمثال: scripts/cmds/newcmd.js");
  if(!file) return;
  fetch("/api/devhub/file/write", {
    method:"POST",
    headers:{"Content-Type":"application/json"},
    body: JSON.stringify({path: file, content: lastAgentCode})
  }).then(r=>r.json()).then(data => {
    data.ok ? showToast("✅ تم حفظ الكود في "+file,"success") : showToast("❌ "+data.error,"error");
  });
}

// ─ Repos ──────────────────────────────────────────────────────────
async function refreshRepos() {
  const div = document.getElementById("repoList");
  div.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ التحميل...</span>';
  const r = await fetch("/api/devhub/github/repos");
  const data = await r.json();
  if(data.repos) {
    div.innerHTML = \`<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;margin-top:10px">\${
      data.repos.map(rp => \`
<div style="background:var(--bg3);border:1px solid var(--border);border-radius:10px;padding:14px">
  <div style="font-weight:700;color:var(--text);font-size:.88rem">\${rp.private ? "🔒" : "🌐"} \${rp.name}</div>
  <div style="font-size:.75rem;color:var(--text3);margin-top:4px">\${rp.description||""}</div>
  <div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap">
    <a href="\${rp.html_url}" target="_blank" class="btn btn-outline btn-sm">🔗 فتح</a>
    <button class="btn btn-outline btn-sm" onclick="quickToggleVis('\${rp.name}',\${!rp.private})" title="\${rp.private ? 'جعله عاماً':'جعله خاصاً'}">\${rp.private ? "🌐":"🔒"}</button>
    <button class="btn btn-danger btn-sm" onclick="deleteRepo('\${rp.name}')">🗑️</button>
  </div>
</div>\`).join("")
    }</div>\`;
  } else div.innerHTML = \`<span style="color:var(--red)">❌ \${data.error||"فشل"}</span>\`;
}

async function quickToggleVis(name, makePrivate) {
  const r = await fetch("/api/devhub/github/repo-visibility", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ repo: name, private: makePrivate })
  });
  const data = await r.json();
  data.ok ? (showToast(\`✅ \${name} أصبح \${data.private?"🔒 خاصاً":"🌐 عاماً"}\`,"success"), refreshRepos())
           : showToast("❌ "+data.error,"error");
}

async function createNewRepo() {
  const name = prompt("اسم الريبو الجديد:");
  if(!name) return;
  const r = await fetch("/api/devhub/github/create-repo", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({name})
  });
  const data = await r.json();
  data.ok ? (showToast("✅ تم إنشاء الريبو: "+name,"success"), refreshRepos())
           : showToast("❌ "+data.error,"error");
}

async function deleteRepo(name) {
  if(!confirm("هل أنت متأكد من حذف "+name+"؟")) return;
  const r = await fetch("/api/devhub/github/delete-repo", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({name})
  });
  const data = await r.json();
  data.ok ? (showToast("✅ تم الحذف","success"), refreshRepos()) : showToast("❌ "+data.error,"error");
}

async function loadVersionsTable() {
  const r = await fetch("/api/devhub/versions");
  const data = await r.json();
  if(data.versions) {
    const tbody = document.querySelector("#versionsTable tbody");
    if(tbody) tbody.innerHTML = data.versions.slice().reverse().map(v => \`
<tr>
  <td><code style="color:#60a5fa">\${v.branch||v.repo}</code></td>
  <td style="color:var(--text2)">\${v.date||""}</td>
  <td style="color:var(--text3);font-size:.8rem">\${(v.files||[]).length} ملف</td>
  <td><span class="badge \${v.status==="success"?"badge-green":v.status==="failed"?"badge-red":"badge-yellow"}">\${v.status||"pending"}</span></td>
  <td>\${v.repoUrl?'<a href="'+v.repoUrl+'" target="_blank" class="btn btn-outline btn-sm">🔗 GitHub</a>':""}</td>
</tr>\`).join("") || '<tr><td colspan="5" style="text-align:center;color:var(--text3)">لا توجد إصدارات</td></tr>';
  }
}

// Enter key to send
document.getElementById("chatInput")?.addEventListener("keydown", function(e){
  if(e.ctrlKey && e.key === "Enter") sendToAgents();
});

// Initial greeting
appendMsg("🤖 مركز التطوير","","#60a5fa", "مرحباً! أنا هنا مع فريق من الوكلاء الذكيين:\\n\\n🔍 **المحلل** — يحلل الكود ويحدد المشاكل\\n💻 **المطور** — يكتب الكود والتعديلات\\n✅ **المراجع** — يراجع ويتأكد من صحة الكود\\n🤖 **Claude** — تحليل وكتابة متقدمة\\n\\n**الميزات الجديدة:**\\n🚀 النشر الذكي — ريبو جديد لكل تحديث + rollback تلقائي\\n🚂 Railway يتبدل تلقائياً للريبو الجديد\\n🔒 الريبو الأصلي محمي دائماً\\n\\nاختر ملفات السياق، ثم اكتب طلبك. Ctrl+Enter للإرسال.");

// ══ النشر الذكي — Smart Deploy JS ══════════════════════════════════════

async function saveSmartDeployConfig() {
  const token   = document.getElementById("sdRailwayToken").value;
  const maxKeep = parseInt(document.getElementById("sdMaxKeep").value) || 5;
  const webhook = document.getElementById("sdWebhook").value.trim();
  const baseRepo = document.getElementById("sdBaseRepo").value.trim();
  const payload = { maxUpdateRepos: maxKeep, railwayWebhook: webhook };
  if (baseRepo) payload.baseRepo = baseRepo;
  if (token && token !== "••••••••••••••••") payload.railwayApiToken = token;
  const r = await api("/api/devhub/smart-deploy/config", payload);
  if (r.ok) {
    showToast("✅ تم حفظ إعداد النشر الذكي","success");
    if (token && token !== "••••••••••••••••") document.getElementById("sdRailwayToken").value = "••••••••••••••••";
    document.getElementById("sdBaseRepoDisplay").textContent = "📁 " + (baseRepo || r.baseRepo || "—");
  } else showToast("❌ " + r.error,"error");
}

async function loadRailwayProjects() {
  const box = document.getElementById("sdProjectsBox");
  box.innerHTML = '<span style="color:var(--text3)">⏳ جارٍ تحميل مشاريع Railway...</span>';
  const r = await api("/api/devhub/railway/projects", {});
  if (!r.ok) { box.innerHTML = \`<span style="color:var(--red)">❌ \${r.error}</span>\`; return; }
  const projects = r.projects || [];
  if (!projects.length) { box.innerHTML = '<span style="color:var(--text3)">لا توجد مشاريع — تأكد من صحة الـ token</span>'; return; }
  box.innerHTML = projects.map(p => {
    const envs = (p.environments||[]);
    const svcs = (p.services||[]);
    return \`<div style="background:var(--bg2);border:1px solid var(--border);border-radius:8px;padding:12px;margin-bottom:8px">
      <div style="font-weight:700;color:var(--text)">📁 \${p.name} <code style="font-size:.7rem;color:var(--text3)">\${p.id}</code></div>
      <div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">
        \${svcs.map(s => \`
          <button class="btn btn-outline btn-sm" onclick="selectRailwayService('\${p.id}','\${s.id}','\${envs[0]?.id||""}','\${p.name}','\${s.name}')">
            ⚙️ \${s.name}
          </button>\`).join("")}
      </div>
    </div>\`;
  }).join("");
}

async function selectRailwayService(projectId, serviceId, envId, projectName, serviceName) {
  const r = await api("/api/devhub/smart-deploy/config", {
    railwayProjectId: projectId,
    railwayServiceId: serviceId,
    railwayEnvironmentId: envId
  });
  if (r.ok) showToast(\`✅ تم اختيار: \${projectName} / \${serviceName}\`,"success");
  else showToast("❌ " + r.error,"error");
}

async function smartDeployCreate() {
  const msg       = document.getElementById("sdCommitMsg").value.trim() || "🚀 تحديث من WHITE V3 Panel";
  const makePriv  = document.getElementById("sdMakePrivate").checked;
  const autoClean = document.getElementById("sdAutoCleanup").checked;
  const st        = document.getElementById("sdCreateStatus");

  st.innerHTML = \`<div style="color:var(--text3);padding:10px;background:var(--bg3);border-radius:8px">
    <div>⏳ <strong>المرحلة 1/4</strong> — إنشاء ريبو التحديث الجديد...</div>
    <div id="sdStep2" style="opacity:.4;margin-top:4px">⏳ المرحلة 2/4 — رفع جميع الملفات...</div>
    <div id="sdStep3" style="opacity:.4;margin-top:4px">⏳ المرحلة 3/4 — تحديث Railway...</div>
    <div id="sdStep4" style="opacity:.4;margin-top:4px">⏳ المرحلة 4/4 — تنظيف الإصدارات القديمة...</div>
  </div>\`;

  try {
    const r = await fetch("/api/devhub/smart-deploy/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commitMsg: msg, makePrivate: makePriv, autoCleanup: autoClean })
    });
    const data = await r.json();

    if (data.ok) {
      const steps = data.steps || [];
      st.innerHTML = \`<div style="padding:14px;background:rgba(16,185,129,.08);border:1px solid rgba(16,185,129,.3);border-radius:10px">
        <div style="font-weight:700;color:var(--green);font-size:1rem;margin-bottom:10px">✅ تم النشر بنجاح!</div>
        \${steps.map(s => \`<div style="margin-bottom:5px;font-size:.83rem">\${s.icon} <strong>\${s.label}</strong>: \${s.msg}
          \${s.url ? \`<a href="\${s.url}" target="_blank" style="color:#60a5fa;margin-right:6px">🔗 فتح</a>\` : ""}</div>\`).join("")}
        <div style="margin-top:12px;font-size:.8rem;color:var(--text3)">الإصدار النشط: <strong style="color:var(--green)">\${data.newRepo}</strong></div>
      </div>\`;
      showToast("✅ تم النشر الذكي بنجاح! الإصدار: " + data.newRepo, "success");
      setTimeout(loadSmartVersions, 1000);
    } else {
      st.innerHTML = \`<div style="padding:12px;background:rgba(239,68,68,.08);border:1px solid rgba(239,68,68,.3);border-radius:8px;color:var(--red)">
        ❌ <strong>فشل النشر</strong><br/>\${data.error||"خطأ غير معروف"}
        \${data.step ? \`<br/><small style="color:var(--text3)">فشل في: \${data.step}</small>\` : ""}
      </div>\`;
      showToast("❌ فشل النشر: " + (data.error||""), "error");
    }
  } catch(e) {
    st.innerHTML = \`<div style="color:var(--red)">❌ خطأ: \${e.message}</div>\`;
  }
}

async function smartRollback(index) {
  if (!confirm(\`هل تريد التراجع للإصدار #\${index}؟ سيتم تغيير Railway للريبو القديم.\`)) return;
  const r = await fetch("/api/devhub/smart-deploy/rollback-to", {
    method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({ index })
  });
  const data = await r.json();
  if (data.ok) {
    showToast(\`✅ تم التراجع للإصدار #\${index} بنجاح\`,"success");
    setTimeout(loadSmartVersions, 1000);
  } else showToast("❌ فشل التراجع: " + data.error,"error");
}

async function smartDeleteRepo(index, name) {
  if (!confirm(\`حذف الريبو \${name}؟ لا يمكن التراجع عن هذا!\`)) return;
  const r = await fetch("/api/devhub/smart-deploy/delete-update", {
    method: "POST", headers: {"Content-Type":"application/json"},
    body: JSON.stringify({ index })
  });
  const data = await r.json();
  data.ok ? (showToast(\`✅ تم حذف \${name}\`,"success"), setTimeout(loadSmartVersions,800))
           : showToast("❌ "+data.error,"error");
}

async function smartCleanup() {
  const r = await fetch("/api/devhub/smart-deploy/cleanup", { method:"POST", headers:{"Content-Type":"application/json"}, body:"{}" });
  const data = await r.json();
  if (data.ok) {
    showToast(\`✅ تم حذف \${(data.deleted||[]).length} ريبو قديم\`,"success");
    setTimeout(loadSmartVersions, 800);
  } else showToast("❌ "+data.error,"error");
}

async function loadSmartVersions() {
  const r = await fetch("/api/devhub/smart-deploy/status");
  const data = await r.json();
  if (!data.ok) return;

  const sv = data.smartVersions;
  document.getElementById("sdActiveDisplay").textContent = sv.activeRepo ? "✅ " + sv.activeRepo : "—";
  const activeUpdate = sv.updates.find(u => u.repo === sv.activeRepo);
  document.getElementById("sdActiveDate").textContent = activeUpdate ? activeUpdate.date : "لا يوجد تحديث بعد";

  const updates = [...(sv.updates || [])].reverse();
  const box = document.getElementById("sdVersionsTable");
  if (!updates.length) {
    box.innerHTML = '<div style="color:var(--text3);text-align:center;padding:20px;font-size:.85rem">لا توجد إصدارات بعد — اضغط "إنشاء تحديث جديد" للبدء</div>';
    return;
  }
  box.innerHTML = \`<div style="overflow-x:auto"><table class="table">
    <thead><tr><th>#</th><th>الريبو</th><th>التاريخ</th><th>الحالة</th><th>Railway</th><th>إجراءات</th></tr></thead>
    <tbody>\${updates.map(v => {
      const isActive = v.repo === sv.activeRepo;
      const railwayOk = v.railwayUpdated;
      return \`<tr style="\${isActive?"background:rgba(16,185,129,.05)":""}">
        <td><strong style="color:\${isActive?"var(--green)":"var(--text2)"}">#\${v.index}</strong></td>
        <td>
          <code style="color:\${isActive?"var(--green)":"#60a5fa"}">\${v.repo}</code>
          \${isActive ? '<span class="badge badge-green" style="margin-right:6px">نشط</span>' : ""}
        </td>
        <td style="color:var(--text3);font-size:.8rem">\${v.date||"—"}</td>
        <td><span class="badge \${v.status==="success"?"badge-green":v.status==="failed"?"badge-red":"badge-yellow"}">\${v.status||"—"}</span></td>
        <td style="font-size:.8rem">\${railwayOk ? '<span style="color:var(--green)">✅ مُحدَّث</span>' : '<span style="color:var(--text3)">—</span>'}</td>
        <td>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            \${v.repoUrl ? \`<a href="\${v.repoUrl}" target="_blank" class="btn btn-outline btn-sm">🔗</a>\` : ""}
            \${!isActive ? \`<button class="btn btn-sm" style="background:rgba(251,191,36,.15);color:var(--yellow);border:1px solid rgba(251,191,36,.3);font-size:.73rem" onclick="smartRollback(\${v.index})">↩️ تراجع</button>\` : ""}
            \${!isActive ? \`<button class="btn btn-outline btn-sm" style="border-color:rgba(239,68,68,.3);color:var(--red);font-size:.73rem" onclick="smartDeleteRepo(\${v.index},'\${v.repo}')">🗑️</button>\` : ""}
          </div>
        </td>
      </tr>\`;
    }).join("")}</tbody>
  </table></div>\`;
}

// تحميل الإصدارات عند فتح الصفحة
loadSmartVersions();
// ══════════════════════════════════════════════════════════════════════
</script>`;

    res.send(layout("مركز التطوير", body, "devhub"));
  });

  // ── AI Pipeline ─────────────────────────────────────────────────────────────
  app.post("/api/devhub/ai/pipeline", auth, async (req, res) => {
    try {
      const { message, files, history } = req.body;
      const steps = await runMultiAgentPipeline(message, files || [], history || []);
      // save to chat history in config
      const cfg = loadCfg();
      cfg.conversationHistory = [...(cfg.conversationHistory || []).slice(-20),
        { role: "user", content: message },
        ...steps.map(s => ({ role: "assistant", content: `[${s.name}]: ${s.reply}` }))
      ];
      saveCfg(cfg);
      res.json({ ok: true, steps });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.post("/api/devhub/ai/single", auth, async (req, res) => {
    try {
      const { model, message, files, history } = req.body;
      const ctxStr = (files || []).map(f => `--- ${f.path} ---\n${f.content}`).join("\n\n");
      // Use correct system prompt per model
      const agentKey = model === "claude" ? "claude"
                     : model === "mistral" ? "implementer"
                     : model === "llama"   ? "analyst"
                     : "openai";
      const sysPrompt = AGENTS[agentKey]?.systemPrompt || AGENTS.analyst.systemPrompt;

      // Load saved history and merge with client history
      const cfg = loadCfg();
      const savedHistory = cfg.chatHistory || [];
      const combinedHistory = history && history.length > 0 ? history : savedHistory.slice(-10);

      const msgs = [
        { role: "system", content: sysPrompt },
        ...combinedHistory.slice(-8),
        { role: "user", content: message + (ctxStr ? `\n\nالسياق:\n${ctxStr}` : "") }
      ];
      const reply = await callAI(model || "openai", msgs);

      // Save updated history server-side
      const histKey = model === "claude" ? "claudeHistory" : "chatHistory";
      cfg[histKey] = [...(cfg[histKey] || []).slice(-20),
        { role: "user", content: message },
        { role: "assistant", content: reply }
      ];
      saveCfg(cfg);

      res.json({ ok: true, reply });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Chat history endpoints ──────────────────────────────────────────────────
  app.get("/api/devhub/chat/history", auth, (req, res) => {
    try {
      const cfg = loadCfg();
      res.json({ ok: true, chatHistory: cfg.chatHistory || [], claudeHistory: cfg.claudeHistory || [] });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.post("/api/devhub/chat/clear", auth, (req, res) => {
    try {
      const { target } = req.body; // "chat", "claude", or "all"
      const cfg = loadCfg();
      if (!target || target === "chat" || target === "all") cfg.chatHistory = [];
      if (target === "claude" || target === "all") cfg.claudeHistory = [];
      saveCfg(cfg);
      res.json({ ok: true });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── File ops ─────────────────────────────────────────────────────────────────
  app.post("/api/devhub/file", auth, (req, res) => {
    try {
      const { path: p } = req.body;
      if (!p) return res.json({ error: "No path" });
      const content = readBotFile(p);
      res.json({ ok: true, content });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.post("/api/devhub/file/write", auth, (req, res) => {
    try {
      const { path: p, content } = req.body;
      if (!p || !content) return res.json({ error: "Missing path or content" });
      writeBotFile(p, content);
      res.json({ ok: true });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.get("/api/devhub/files", auth, (req, res) => {
    res.json({ files: listBotFiles() });
  });

  // ── File Upload (zip, js, json, txt, etc.) ────────────────────────────────────
  const uploadStorage = multer.memoryStorage();
  const upload = multer({
    storage: uploadStorage,
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
    fileFilter: (req, file, cb) => {
      const allowed = [".js",".json",".txt",".md",".env",".yaml",".yml",".zip",".sh",".py",".html",".css"];
      const ext = path.extname(file.originalname).toLowerCase();
      if (allowed.includes(ext)) cb(null, true);
      else cb(new Error(`نوع الملف غير مدعوم: ${ext}`));
    }
  });

  app.post("/api/devhub/upload", auth, upload.single("file"), async (req, res) => {
    try {
      const f = req.file;
      if (!f) return res.json({ error: "لم يتم رفع أي ملف" });
      const ext = path.extname(f.originalname).toLowerCase();
      const targetDir = req.body.targetDir || "scripts/cmds";
      const targetPath = path.join(ROOT, targetDir, f.originalname);

      if (ext === ".zip") {
        // Save zip as-is in project root tmp
        const zipDest = path.join(ROOT, f.originalname);
        fs.writeFileSync(zipDest, f.buffer);
        // Try to extract using unzipper if available
        try {
          const AdmZip = require("adm-zip");
          const zip = new AdmZip(f.buffer);
          const entries = zip.getEntries();
          const saved = [];
          for (const entry of entries) {
            if (entry.isDirectory) continue;
            const entryExt = path.extname(entry.entryName).toLowerCase();
            if ([".js",".json",".txt",".md"].includes(entryExt)) {
              const dest = path.join(ROOT, entry.entryName);
              fs.ensureDirSync(path.dirname(dest));
              fs.writeFileSync(dest, entry.getData());
              saved.push(entry.entryName);
            }
          }
          fs.unlinkSync(zipDest);
          return res.json({ ok: true, message: `تم استخراج ${saved.length} ملف من ZIP`, files: saved });
        } catch(_) {
          return res.json({ ok: true, message: `تم حفظ ZIP: ${f.originalname}`, path: f.originalname });
        }
      } else {
        // Text/script file — save to target directory
        fs.ensureDirSync(path.dirname(targetPath));
        fs.writeFileSync(targetPath, f.buffer);
        return res.json({ ok: true, message: `تم رفع: ${targetDir}/${f.originalname}`, path: `${targetDir}/${f.originalname}` });
      }
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Config ───────────────────────────────────────────────────────────────────
  app.post("/api/devhub/config/save", auth, (req, res) => {
    try {
      const cfg = loadCfg();
      if (req.body.token && req.body.token !== "••••••••••••••••") cfg.githubTokenEnc = encToken(req.body.token);
      if (req.body.owner) cfg.baseOwner = req.body.owner;
      if (req.body.baseRepo) cfg.baseRepo = req.body.baseRepo;
      if (req.body.railwayUrl !== undefined) cfg.railwayUrl = req.body.railwayUrl;
      if (req.body.railwayWebhook !== undefined) cfg.railwayWebhook = req.body.railwayWebhook;
      if (req.body.panelPassword) cfg.panelPassword = req.body.panelPassword;
      saveCfg(cfg);
      res.json({ ok: true, tokenFromEnv: tokenFromEnv() });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── GitHub endpoints ─────────────────────────────────────────────────────────
  app.post("/api/devhub/github/test", auth, async (req, res) => {
    try {
      const token = loadToken();
      if (!token) return res.json({ error: "لا يوجد GitHub token. أضفه من إعدادات GitHub أو Replit Secrets (GITHUB_TOKEN)." });
      const user = await ghApi(token, "GET", "/user");
      res.json({ ok: true, login: user.login, repos: (user.public_repos || 0) + (user.total_private_repos || 0), fromEnv: tokenFromEnv() });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.get("/api/devhub/github/repos", auth, async (req, res) => {
    try {
      const token = loadToken();
      if (!token) return res.json({ error: "لا يوجد GitHub token" });
      const repos = await listUserRepos(token);
      res.json({ repos: repos.map(r => ({ name: r.name, html_url: r.html_url, private: r.private, description: r.description, updated_at: r.updated_at })) });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.post("/api/devhub/github/create-repo", auth, async (req, res) => {
    try {
      const token = loadToken();
      if (!token) return res.json({ error: "لا يوجد GitHub token" });
      const { name } = req.body;
      const data = await createRepo(token, name, true);
      res.json({ ok: true, url: data.html_url });
    } catch (e) { res.json({ error: e.message }); }
  });

  app.post("/api/devhub/github/delete-repo", auth, async (req, res) => {
    try {
      const token = loadToken();
      if (!token) return res.json({ error: "لا يوجد GitHub token" });
      const cfg  = loadCfg();
      const { name } = req.body;
      await ghApi(token, "DELETE", `/repos/${cfg.baseOwner}/${name}`);
      res.json({ ok: true });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Push ALL files via git (fast full repo push) ─────────────────────────────
  app.post("/api/devhub/github/push-all", auth, async (req, res) => {
    try {
      const token = req.body.token || loadToken();
      if (!token) return res.json({ error: "أضف GitHub token أولاً (من إعدادات GitHub أو متغيرات البيئة)" });

      const cfg        = loadCfg();
      const owner      = req.body.owner      || cfg.baseOwner || "castrolmocro";
      const repo       = req.body.repo       || cfg.baseRepo  || "WHITE-V3";
      const branch     = req.body.branch     || "main";
      const commitMsg  = req.body.commitMsg  || "🚀 Push from WHITE V3 Panel";

      const remote = `https://${token}@github.com/${owner}/${repo}.git`;

      // Configure git identity
      try { execSync(`git config user.email "whitepanel@local.bot"`, { cwd: ROOT, stdio: "pipe" }); } catch(_) {}
      try { execSync(`git config user.name "WHITE V3 Panel"`, { cwd: ROOT, stdio: "pipe" }); } catch(_) {}
      try { execSync(`git config http.postBuffer 524288000`, { cwd: ROOT, stdio: "pipe" }); } catch(_) {}

      // Use a temp directory with a FRESH git repo to avoid pack history issues
      const os = require("os");
      const tmpDir = require("path").join(os.tmpdir(), `wv3-push-${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });

      // Init fresh repo in temp dir, copy all files via git archive
      execSync(`git init "${tmpDir}"`, { cwd: ROOT, stdio: "pipe" });
      execSync(`git config user.email "whitepanel@local.bot"`, { cwd: tmpDir, stdio: "pipe" });
      execSync(`git config user.name "WHITE V3 Panel"`, { cwd: tmpDir, stdio: "pipe" });
      execSync(`git config http.postBuffer 524288000`, { cwd: tmpDir, stdio: "pipe" });

      // Copy ALL files from ROOT to tmpDir (pure Node.js, no rsync needed)
      const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", ".local"]);
      const SKIP_EXTS = new Set([".log", ".sqlite", ".db"]);
      function nodeCopy(src, dst) {
        const st = fs.statSync(src);
        if (st.isDirectory()) {
          const base = require("path").basename(src);
          if (SKIP_DIRS.has(base)) return;
          fs.mkdirSync(dst, { recursive: true });
          for (const f of fs.readdirSync(src)) nodeCopy(require("path").join(src, f), require("path").join(dst, f));
        } else {
          if (SKIP_EXTS.has(require("path").extname(src))) return;
          fs.mkdirSync(require("path").dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
      nodeCopy(ROOT, tmpDir);

      // Commit all files in temp repo
      execSync(`git -C "${tmpDir}" add -A`, { stdio: "pipe" });
      execSync(`git -C "${tmpDir}" commit -m "${commitMsg.replace(/"/g, "'")}"`, { stdio: "pipe" });

      // Add remote and push from temp repo (fresh history = no pack issues)
      execSync(`git -C "${tmpDir}" remote add target "${remote}"`, { stdio: "pipe" });
      execSync(`git -C "${tmpDir}" push target HEAD:${branch} --force`, { stdio: "pipe", timeout: 120000 });

      // Cleanup temp dir
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(_) {}

      const url = `https://github.com/${owner}/${repo}`;

      // Save version record
      const versions = loadVersions();
      versions.push({ branch, repo, repoUrl: url, date: new Date().toLocaleString("ar-DZ"), files: ["(كل الملفات عبر git)"], status: "success" });
      saveVersions(versions);

      res.json({ ok: true, url });
    } catch (e) {
      res.json({ error: e.stderr?.toString() || e.message });
    }
  });

  // ── Push ALL + Make Private (combined) ───────────────────────────────────────
  app.post("/api/devhub/github/push-all-private", auth, async (req, res) => {
    try {
      const token = req.body.token || loadToken();
      if (!token) return res.json({ error: "أضف GitHub token أولاً (من إعدادات GitHub أو Replit Secrets)" });

      const cfg       = loadCfg();
      const owner     = req.body.owner     || cfg.baseOwner || "castrolmocro";
      const repo      = req.body.repo      || cfg.baseRepo  || "WHITE-V3";
      const branch    = req.body.branch    || "main";
      const commitMsg = req.body.commitMsg || "🚀 Full push from WHITE V3 Panel";

      const remote = `https://${token}@github.com/${owner}/${repo}.git`;
      const os = require("os");
      const tmpDir = require("path").join(os.tmpdir(), `wv3-priv-${Date.now()}`);
      fs.mkdirSync(tmpDir, { recursive: true });

      execSync(`git init "${tmpDir}"`, { cwd: ROOT, stdio: "pipe" });
      execSync(`git config user.email "whitepanel@local.bot"`, { cwd: tmpDir, stdio: "pipe" });
      execSync(`git config user.name "WHITE V3 Panel"`, { cwd: tmpDir, stdio: "pipe" });
      execSync(`git config http.postBuffer 524288000`, { cwd: tmpDir, stdio: "pipe" });

      // Copy ALL files (pure Node.js, no rsync needed)
      const _SKIP_DIRS2 = new Set(["node_modules", ".git", ".cache", ".local"]);
      const _SKIP_EXTS2 = new Set([".log", ".sqlite", ".db"]);
      function _nodeCopy2(src, dst) {
        const st = fs.statSync(src);
        if (st.isDirectory()) {
          const base = require("path").basename(src);
          if (_SKIP_DIRS2.has(base)) return;
          fs.mkdirSync(dst, { recursive: true });
          for (const f of fs.readdirSync(src)) _nodeCopy2(require("path").join(src, f), require("path").join(dst, f));
        } else {
          if (_SKIP_EXTS2.has(require("path").extname(src))) return;
          fs.mkdirSync(require("path").dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
      _nodeCopy2(ROOT, tmpDir);

      execSync(`git -C "${tmpDir}" add -A`, { stdio: "pipe" });
      execSync(`git -C "${tmpDir}" commit -m "${commitMsg.replace(/"/g, "'")}"`, { stdio: "pipe" });
      execSync(`git -C "${tmpDir}" remote add target "${remote}"`, { stdio: "pipe" });
      execSync(`git -C "${tmpDir}" push target HEAD:${branch} --force`, { stdio: "pipe", timeout: 120000 });

      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch(_) {}

      // Make repo private
      let isPrivate = false;
      try {
        const priv = await ghApi(token, "PATCH", `/repos/${owner}/${repo}`, { private: true });
        isPrivate = priv.private === true;
      } catch(_) {}

      const url = `https://github.com/${owner}/${repo}`;
      const versions = loadVersions();
      versions.push({ branch, repo, repoUrl: url, date: new Date().toLocaleString("ar-DZ"), files: ["(كل الملفات)"], status: "success" });
      saveVersions(versions);

      res.json({ ok: true, url, private: isPrivate });
    } catch (e) {
      res.json({ error: e.stderr?.toString() || e.message });
    }
  });

  // ── Repo visibility (public ↔ private) ───────────────────────────────────────
  app.post("/api/devhub/github/repo-visibility", auth, async (req, res) => {
    try {
      const token = loadToken();
      if (!token) return res.json({ error: "لا يوجد GitHub token" });
      const cfg   = loadCfg();
      const owner = req.body.owner || cfg.baseOwner || "castrolmocro";
      const { repo, private: makePrivate } = req.body;
      if (!repo) return res.json({ error: "اسم الريبو مطلوب" });
      const data = await ghApi(token, "PATCH", `/repos/${owner}/${repo}`, { private: !!makePrivate });
      res.json({ ok: true, private: data.private, url: data.html_url });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Railway redeploy via webhook ─────────────────────────────────────────────
  app.post("/api/devhub/railway/redeploy", auth, async (req, res) => {
    try {
      const cfg = loadCfg();
      const webhookUrl = req.body.webhookUrl || cfg.railwayWebhook || "";
      if (!webhookUrl) return res.json({ error: "لم يتم إعداد Railway webhook URL في الإعدادات" });
      const r = await fetch(webhookUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      res.json({ ok: r.ok, status: r.status });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Panel port change ─────────────────────────────────────────────────────────
  app.post("/api/devhub/panel/port", auth, (req, res) => {
    try {
      const p = parseInt(req.body.port);
      if (!p || p < 1024 || p > 65535) return res.json({ error: "بورت غير صالح (1024–65535)" });
      fs.writeFileSync(PANEL_CFG, JSON.stringify({ port: p }, null, 2));
      res.json({ ok: true, port: p });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Save Railway webhook to config ────────────────────────────────────────────
  app.post("/api/devhub/railway/save-webhook", auth, (req, res) => {
    try {
      const cfg = loadCfg();
      cfg.railwayWebhook = req.body.webhookUrl || "";
      saveCfg(cfg);
      res.json({ ok: true });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Token status ──────────────────────────────────────────────────────────────
  app.get("/api/devhub/token-status", auth, (req, res) => {
    const token = loadToken();
    res.json({ hasToken: !!token, fromEnv: tokenFromEnv() });
  });

  app.post("/api/devhub/github/push", auth, async (req, res) => {
    try {
      const cfg = loadCfg();
      const token = loadToken();
      if (!token) return res.json({ error: "أضف GitHub token أولاً" });
      const { files, branchOrRepo, commitMsg, mode } = req.body;
      const owner = cfg.baseOwner || "castrolmocro";
      const baseRepo = cfg.baseRepo || "WHITE-V3";
      const now = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const branchName = branchOrRepo || `update-${now}`;
      let targetOwner = owner, targetRepo = baseRepo, targetUrl = "";
      let pushResults = [];

      if (mode === "repo") {
        const newRepoName = branchName;
        const newRepo = await createRepo(token, newRepoName, true);
        targetRepo = newRepoName;
        targetUrl = newRepo.html_url;
        await new Promise(r => setTimeout(r, 3000));
        pushResults = await pushLocalFilesToBranch(token, owner, newRepoName, "main", files, commitMsg || "🤖 Initial commit by DevHub");
      } else {
        targetUrl = `https://github.com/${owner}/${baseRepo}/tree/${branchName}`;
        try {
          const ref = await getRef(token, owner, baseRepo);
          const sha = ref?.object?.sha || ref?.[0]?.object?.sha;
          if (sha) await createBranch(token, owner, baseRepo, branchName, sha);
        } catch (_) {}
        pushResults = await pushLocalFilesToBranch(token, owner, baseRepo, branchName, files, commitMsg || "🤖 Update by DevHub");
      }

      // Save version record
      const versions = loadVersions();
      const succeeded = pushResults.filter(r => r.ok).length;
      const failed    = pushResults.filter(r => !r.ok).length;
      versions.push({
        branch: mode === "repo" ? undefined : branchName,
        repo: mode === "repo" ? branchName : undefined,
        repoUrl: targetUrl,
        date: new Date().toLocaleString("ar-DZ"),
        files: files,
        status: failed === 0 ? "success" : succeeded > 0 ? "partial" : "failed",
        results: pushResults
      });
      saveVersions(versions);

      res.json({ ok: true, url: targetUrl, pushed: succeeded, failed, results: pushResults });
    } catch (e) { res.json({ error: e.message }); }
  });

  // ── Versions ────────────────────────────────────────────────────────────────
  app.get("/api/devhub/versions", auth, (req, res) => {
    res.json({ versions: loadVersions() });
  });

  // ══ SMART DEPLOY API ════════════════════════════════════════════════════════

  // Save smart deploy config
  app.post("/api/devhub/smart-deploy/config", auth, (req, res) => {
    try {
      const cfg = loadCfg();
      const { railwayApiToken, railwayProjectId, railwayServiceId, railwayEnvironmentId,
              maxUpdateRepos, railwayWebhook, baseRepo } = req.body;
      if (railwayApiToken && railwayApiToken !== "••••••••••••••••")
        cfg.railwayApiToken = encToken(railwayApiToken);
      if (railwayProjectId !== undefined)   cfg.railwayProjectId   = railwayProjectId;
      if (railwayServiceId !== undefined)   cfg.railwayServiceId   = railwayServiceId;
      if (railwayEnvironmentId !== undefined) cfg.railwayEnvironmentId = railwayEnvironmentId;
      if (maxUpdateRepos !== undefined)     cfg.maxUpdateRepos     = parseInt(maxUpdateRepos) || 5;
      if (railwayWebhook !== undefined)     cfg.railwayWebhook     = railwayWebhook;
      if (baseRepo)                         cfg.baseRepo           = baseRepo;
      saveCfg(cfg);
      res.json({ ok: true, baseRepo: cfg.baseRepo });
    } catch (e) { res.json({ error: e.message }); }
  });

  // Get Railway projects/services (for setup dropdown)
  app.post("/api/devhub/railway/projects", auth, async (req, res) => {
    try {
      const cfg = loadCfg();
      const tok = cfg.railwayApiToken ? decToken(cfg.railwayApiToken) : "";
      if (!tok) return res.json({ error: "أضف Railway API Token أولاً في إعداد النشر الذكي" });
      const projects = await railwayGetProjects(tok);
      const simplified = projects.map(p => ({
        id: p.id, name: p.name,
        environments: p.environments?.edges?.map(e => e.node) || [],
        services:     p.services?.edges?.map(e => e.node) || []
      }));
      res.json({ ok: true, projects: simplified });
    } catch (e) { res.json({ error: e.message }); }
  });

  // Smart Deploy — create new versioned update
  app.post("/api/devhub/smart-deploy/create", auth, async (req, res) => {
    const steps = [];
    try {
      const cfg        = loadCfg();
      const token      = loadToken();
      if (!token) return res.json({ error: "أضف GitHub Token من إعداد GitHub أولاً", step: "github-token" });

      const owner      = cfg.baseOwner || "castrolmocro";
      const baseRepo   = cfg.baseRepo  || "WHITE-V3";
      const maxKeep    = cfg.maxUpdateRepos || 5;
      const commitMsg  = req.body.commitMsg  || "🚀 تحديث من WHITE V3 Panel";
      const makePriv   = req.body.makePrivate !== false;
      const autoClean  = req.body.autoCleanup !== false;

      const sv    = loadSmartVersions();
      const idx   = (sv.currentIndex || 0) + 1;
      const newRepoName = makeUpdateRepoName(baseRepo, idx);
      const newRepoUrl  = `https://github.com/${owner}/${newRepoName}`;

      // ── Step 1: Create new repo ──────────────────────────────────────────
      steps.push({ icon: "📁", label: "إنشاء الريبو", msg: `جارٍ إنشاء ${newRepoName}...` });
      await createRepo(token, newRepoName, makePriv);
      await new Promise(r => setTimeout(r, 3000)); // wait for GitHub to init
      steps[0].msg = `✅ تم إنشاء ${newRepoName}`;
      steps[0].url = newRepoUrl;

      // ── Step 2: Push all files ───────────────────────────────────────────
      steps.push({ icon: "📤", label: "رفع الملفات", msg: "جارٍ رفع جميع الملفات..." });
      await gitPushToRepo(token, owner, newRepoName, `${commitMsg} (upd-${idx})`);
      steps[1].msg = "✅ تم رفع جميع الملفات";
      steps[1].url = newRepoUrl;

      // ── Step 3: Update Railway ───────────────────────────────────────────
      steps.push({ icon: "🚂", label: "تحديث Railway", msg: "جارٍ تحديث Railway..." });
      let railwayUpdated = false;
      const rTok = cfg.railwayApiToken ? decToken(cfg.railwayApiToken) : "";
      const rSvcId = cfg.railwayServiceId || "";
      const rEnvId = cfg.railwayEnvironmentId || "";

      if (rTok && rSvcId) {
        try {
          await railwayUpdateServiceSource(rTok, rSvcId, owner, newRepoName);
          if (rEnvId) await railwayTriggerDeploy(rTok, rSvcId, rEnvId);
          railwayUpdated = true;
          steps[2].msg = "✅ Railway تم تحديثه للريبو الجديد";
        } catch (re) {
          steps[2].msg = `⚠️ Railway API: ${re.message}`;
        }
      } else if (cfg.railwayWebhook) {
        try {
          await fetch(cfg.railwayWebhook, { method: "POST", headers: {"Content-Type":"application/json"}, body: "{}" });
          railwayUpdated = true;
          steps[2].msg = "✅ تم إرسال webhook لـ Railway";
        } catch (_) { steps[2].msg = "⚠️ فشل webhook — تحقق من الـ URL"; }
      } else {
        steps[2].msg = "⚠️ لم يتم إعداد Railway — أضف API Token أو Webhook";
      }

      // ── Step 4: Cleanup old repos ────────────────────────────────────────
      steps.push({ icon: "🗑️", label: "تنظيف القديم", msg: "جارٍ حذف الإصدارات القديمة..." });
      let deleted = [];
      if (autoClean) {
        deleted = await cleanupOldUpdateRepos(token, owner, baseRepo, maxKeep, idx);
      }
      steps[3].msg = deleted.length ? `✅ تم حذف ${deleted.length} إصدار قديم` : "✅ لا يوجد قديم للحذف";

      // ── Save version record ──────────────────────────────────────────────
      sv.currentIndex = idx;
      sv.activeRepo   = newRepoName;
      sv.updates.push({
        index: idx, repo: newRepoName, repoUrl: newRepoUrl,
        date: new Date().toLocaleString("ar-DZ"),
        status: "success", railwayUpdated,
        commitMsg: `${commitMsg} (upd-${idx})`
      });
      // remove records for deleted repos
      if (deleted.length) {
        sv.updates = sv.updates.filter(u => !deleted.includes(u.repo));
      }
      saveSmartVersions(sv);

      res.json({ ok: true, newRepo: newRepoName, newRepoUrl, railwayUpdated, steps });
    } catch (e) {
      res.json({ error: e.stderr?.toString() || e.message, step: steps[steps.length - 1]?.label || "?", steps });
    }
  });

  // Rollback to specific update index
  app.post("/api/devhub/smart-deploy/rollback-to", auth, async (req, res) => {
    try {
      const cfg = loadCfg();
      const sv  = loadSmartVersions();
      const idx = parseInt(req.body.index);
      const upd = sv.updates.find(u => u.index === idx);
      if (!upd) return res.json({ error: `لا يوجد إصدار #${idx}` });

      const owner = cfg.baseOwner || "castrolmocro";
      let railwayUpdated = false;
      const rTok   = cfg.railwayApiToken ? decToken(cfg.railwayApiToken) : "";
      const rSvcId = cfg.railwayServiceId || "";
      const rEnvId = cfg.railwayEnvironmentId || "";

      if (rTok && rSvcId) {
        await railwayUpdateServiceSource(rTok, rSvcId, owner, upd.repo);
        if (rEnvId) await railwayTriggerDeploy(rTok, rSvcId, rEnvId);
        railwayUpdated = true;
      } else if (cfg.railwayWebhook) {
        try { await fetch(cfg.railwayWebhook, { method:"POST", headers:{"Content-Type":"application/json"}, body:"{}" }); railwayUpdated = true; } catch(_) {}
      }

      sv.activeRepo = upd.repo;
      saveSmartVersions(sv);
      res.json({ ok: true, activeRepo: upd.repo, railwayUpdated });
    } catch (e) { res.json({ error: e.message }); }
  });

  // Delete a specific update repo
  app.post("/api/devhub/smart-deploy/delete-update", auth, async (req, res) => {
    try {
      const cfg = loadCfg();
      const sv  = loadSmartVersions();
      const idx = parseInt(req.body.index);
      const upd = sv.updates.find(u => u.index === idx);
      if (!upd) return res.json({ error: `لا يوجد إصدار #${idx}` });
      if (upd.repo === sv.activeRepo) return res.json({ error: "لا يمكن حذف الإصدار النشط حالياً" });

      const token = loadToken();
      const owner = cfg.baseOwner || "castrolmocro";
      await ghApi(token, "DELETE", `/repos/${owner}/${upd.repo}`);
      sv.updates = sv.updates.filter(u => u.index !== idx);
      saveSmartVersions(sv);
      res.json({ ok: true });
    } catch (e) { res.json({ error: e.message }); }
  });

  // Manual cleanup — delete updates beyond maxKeep
  app.post("/api/devhub/smart-deploy/cleanup", auth, async (req, res) => {
    try {
      const cfg = loadCfg();
      const sv  = loadSmartVersions();
      const token   = loadToken();
      const owner   = cfg.baseOwner    || "castrolmocro";
      const baseRepo = cfg.baseRepo    || "WHITE-V3";
      const maxKeep = cfg.maxUpdateRepos || 5;
      const deleted = await cleanupOldUpdateRepos(token, owner, baseRepo, maxKeep, sv.currentIndex || 0);
      if (deleted.length) sv.updates = sv.updates.filter(u => !deleted.includes(u.repo));
      saveSmartVersions(sv);
      res.json({ ok: true, deleted });
    } catch (e) { res.json({ error: e.message }); }
  });

  // Status — current smart deploy state
  app.get("/api/devhub/smart-deploy/status", auth, (req, res) => {
    res.json({ ok: true, smartVersions: loadSmartVersions() });
  });

  // ─── دليل الاستخدام / Guide Page ──────────────────────────────────────────
  app.get("/devhub/guide", auth, (req, res) => {
    const body = `
<div class="page-header">
  <div class="page-title">📖 كيفية استخدام مركز التطوير</div>
  <div class="page-sub">دليل شامل لاستخدام جميع مميزات WHITE DevHub</div>
</div>

<!-- Copyright Banner -->
<div style="background:linear-gradient(135deg,rgba(59,130,246,.15),rgba(139,92,246,.15));border:1px solid rgba(59,130,246,.4);border-radius:16px;padding:24px;margin-bottom:28px;text-align:center">
  <div style="font-size:2rem;margin-bottom:8px">⚪ WHITE V3</div>
  <div style="font-size:1.3rem;font-weight:800;background:linear-gradient(90deg,#3b82f6,#8b5cf6,#60a5fa);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:6px">
    مركز التطوير — DevHub Panel
  </div>
  <div style="font-size:.9rem;color:var(--text2);margin-bottom:4px">
    تصميم وتطوير: <strong style="color:#fbbf24">DJAMEL</strong>
  </div>
  <div style="font-size:.8rem;color:var(--text3)">
    © ${new Date().getFullYear()} WHITE Bot — جميع الحقوق محفوظة لـ DJAMEL
  </div>
</div>

<!-- Quick Reference -->
<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:16px;margin-bottom:28px">

  <div class="card" style="margin:0;border-color:rgba(59,130,246,.4)">
    <div class="card-header"><div class="card-title" style="color:#60a5fa">🤖 الذكاء الاصطناعي</div></div>
    <div style="font-size:.84rem;color:var(--text2);line-height:1.8">
      <p><strong>مركز تواصل الوكلاء</strong> — 3 وكلاء يعملون معاً:</p>
      <p>🔍 <strong>المحلل</strong>: يحدد المشكلة ويرسم الخطة</p>
      <p>💻 <strong>المطور</strong>: يكتب الكود المطلوب</p>
      <p>✅ <strong>المراجع</strong>: يراجع ويتحقق من الكود</p>
      <p style="margin-top:8px"><strong>Claude AI</strong> — محادثة مباشرة بدون مفتاح</p>
      <p style="color:var(--text3);font-size:.78rem;margin-top:8px">Ctrl+Enter للإرسال السريع</p>
    </div>
  </div>

  <div class="card" style="margin:0;border-color:rgba(16,185,129,.4)">
    <div class="card-header"><div class="card-title" style="color:var(--green)">💾 ذاكرة المحادثة</div></div>
    <div style="font-size:.84rem;color:var(--text2);line-height:1.8">
      <p>المحادثات محفوظة على السيرفر تلقائياً.</p>
      <p>عند إعادة تحميل الصفحة تجد محادثتك كما تركتها.</p>
      <p style="color:var(--text3);font-size:.78rem;margin-top:8px">لمسح المحادثة: اضغط زر 🗑️ مسح</p>
      <p style="color:var(--yellow);font-size:.78rem">كل محادثة (Agents / Claude) تُحفظ بشكل منفصل</p>
    </div>
  </div>

  <div class="card" style="margin:0;border-color:rgba(16,185,129,.4)">
    <div class="card-header"><div class="card-title" style="color:var(--green)">📤 رفع الملفات</div></div>
    <div style="font-size:.84rem;color:var(--text2);line-height:1.8">
      <p>يمكن رفع هذه الأنواع:</p>
      <p>📝 <code style="color:#60a5fa">.js</code> سكربتات وأوامر البوت</p>
      <p>📋 <code style="color:#60a5fa">.json</code> ملفات الإعداد</p>
      <p>🗜️ <code style="color:#60a5fa">.zip</code> أرشيف — يُستخرج تلقائياً</p>
      <p>📄 <code style="color:#60a5fa">.txt .md .yaml</code> ملفات نصية</p>
      <p style="color:var(--text3);font-size:.78rem;margin-top:8px">اختر المجلد الهدف قبل الرفع</p>
    </div>
  </div>

  <div class="card" style="margin:0;border-color:rgba(251,191,36,.4)">
    <div class="card-header"><div class="card-title" style="color:var(--yellow)">📂 السياق (Context)</div></div>
    <div style="font-size:.84rem;color:var(--text2);line-height:1.8">
      <p>اختر الملفات التي تريد أن يقرأها الذكاء الاصطناعي.</p>
      <p>مثال: اختر <code>scripts/cmds/kick.js</code> إذا تريد تعديل أمر kick</p>
      <p style="color:var(--text3);font-size:.78rem;margin-top:8px">Ctrl+Click لاختيار أكثر من ملف</p>
      <p style="color:var(--text3);font-size:.78rem">أقصى 3 ملفات للمحلل الفردي</p>
    </div>
  </div>

  <div class="card" style="margin:0;border-color:rgba(139,92,246,.4)">
    <div class="card-header"><div class="card-title" style="color:var(--purple)">🐙 GitHub</div></div>
    <div style="font-size:.84rem;color:var(--text2);line-height:1.8">
      <p><strong>رفع كل الكود:</strong> يرفع المشروع كاملاً بضغطة واحدة</p>
      <p><strong>رفع ملفات محددة:</strong> اختر الملفات وارفعها لفرع أو ريبو جديد</p>
      <p><strong>النشر الذكي:</strong> ريبو جديد لكل تحديث مع Rollback تلقائي</p>
      <p style="color:var(--text3);font-size:.78rem;margin-top:8px">التوكن: من Replit Secrets (GITHUB_TOKEN)</p>
    </div>
  </div>

  <div class="card" style="margin:0;border-color:rgba(239,68,68,.4)">
    <div class="card-header"><div class="card-title" style="color:var(--red)">🚀 النشر الذكي</div></div>
    <div style="font-size:.84rem;color:var(--text2);line-height:1.8">
      <p>كل تحديث يُنشر في ريبو جديد منفصل.</p>
      <p>الريبو الأصلي (WHITE-V3) يبقى نظيفاً دائماً.</p>
      <p>عند مشكلة: اضغط <strong>Rollback</strong> للعودة لإصدار سابق.</p>
      <p>Railway يتبدل تلقائياً للريبو الجديد.</p>
      <p style="color:var(--text3);font-size:.78rem;margin-top:8px">يحتاج Railway API Token</p>
    </div>
  </div>

</div>

<!-- Tips -->
<div class="card" style="border-color:rgba(16,185,129,.3)">
  <div class="card-header">
    <div class="card-title" style="color:var(--green)">💡 نصائح الاستخدام</div>
  </div>
  <div style="display:grid;gap:10px;font-size:.85rem">
    <div style="display:flex;gap:10px;padding:10px;background:var(--bg3);border-radius:8px">
      <span style="font-size:1.2rem">1️⃣</span>
      <div><strong>تحديد السياق أولاً</strong> — قبل إرسال أي طلب للذكاء الاصطناعي، اختر الملفات المرتبطة بطلبك من قائمة "اختيار ملفات كسياق"</div>
    </div>
    <div style="display:flex;gap:10px;padding:10px;background:var(--bg3);border-radius:8px">
      <span style="font-size:1.2rem">2️⃣</span>
      <div><strong>الأوامر الجديدة عبر رفع الملفات</strong> — أسرع طريقة لإضافة أمر جديد: ارفع ملف .js جاهز مباشرة في scripts/cmds</div>
    </div>
    <div style="display:flex;gap:10px;padding:10px;background:var(--bg3);border-radius:8px">
      <span style="font-size:1.2rem">3️⃣</span>
      <div><strong>استخدم Claude لأسئلة البرمجة</strong> — Claude أفضل في الشرح والكود المفصّل. استخدم "الوكلاء" للإصلاح التلقائي متعدد الخطوات</div>
    </div>
    <div style="display:flex;gap:10px;padding:10px;background:var(--bg3);border-radius:8px">
      <span style="font-size:1.2rem">4️⃣</span>
      <div><strong>بعد التعديل: تطبيق + رفع</strong> — استخدم "تطبيق كود من المحادثة" لحفظ الكود، ثم "رفع كل الكود" لرفعه لـ GitHub</div>
    </div>
    <div style="display:flex;gap:10px;padding:10px;background:var(--bg3);border-radius:8px">
      <span style="font-size:1.2rem">5️⃣</span>
      <div><strong>بريفيكس وإعدادات البوت</strong> — غيّرها من صفحة الإعدادات وتُطبق فوراً بدون إعادة تشغيل</div>
    </div>
  </div>
</div>

<!-- Copyright Footer -->
<div style="margin-top:28px;padding:20px;background:var(--bg2);border:1px solid var(--border);border-radius:12px;text-align:center">
  <div style="font-size:1.1rem;font-weight:800;background:linear-gradient(90deg,#3b82f6,#8b5cf6);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:8px">
    ⚪ WHITE V3 Bot Panel
  </div>
  <div style="font-size:.85rem;color:var(--text2);line-height:1.8">
    <span>تطوير: <strong style="color:#fbbf24">DJAMEL</strong></span>
    &nbsp;•&nbsp;
    <span>البوت: <strong style="color:#60a5fa">WHITE</strong></span>
    &nbsp;•&nbsp;
    <span>مجاني ومفتوح المصدر</span>
  </div>
  <div style="font-size:.75rem;color:var(--text3);margin-top:6px">
    © ${new Date().getFullYear()} WHITE Bot by DJAMEL — جميع الحقوق محفوظة
  </div>
  <div style="font-size:.75rem;color:var(--text3);margin-top:4px">
    GitHub: <a href="https://github.com/castrolmocro/WHITE-V3" target="_blank" style="color:#60a5fa">castrolmocro/WHITE-V3</a>
  </div>
</div>`;
    res.send(layout("دليل المطور", body, "devhub/guide"));
  });
};
