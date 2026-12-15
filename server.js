/**
 * ZYNX Command API Server + Live Web Dashboard
 * @author ZYNX
 * @version 1.1.0
 * @license MIT
 */

require("dotenv").config();
const express = require("express");
const axios = require("axios");
const cors = require("cors");
const crypto = require("crypto");
const vm = require("vm");
const fs = require("fs-extra");
const path = require("path");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const AUTHOR_NAME = process.env.AUTHOR_NAME || "ZYNX";
const API_VERSION = process.env.API_VERSION || "1.1.0";

const GITHUB_OWNER = (process.env.GITHUB_OWNER || "").trim();
const GITHUB_REPO = (process.env.GITHUB_REPO || "").trim();
const GITHUB_BRANCH = (process.env.GITHUB_BRANCH || "main").trim();
const GITHUB_CMDS_PATH = (process.env.GITHUB_CMDS_PATH || "cmds")
  .replace(/^\/+|\/+$/g, "");
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || "").trim();
const GITHUB_WEBHOOK_SECRET = (process.env.GITHUB_WEBHOOK_SECRET || "").trim();

const ALLOWED_API_KEYS = (process.env.API_KEYS || "")
  .split(",")
  .map((k) => k.trim())
  .filter(Boolean);

const AUTO_SYNC_INTERVAL_MS =
  Math.max(15, Number(process.env.AUTO_SYNC_INTERVAL_SEC || 60)) * 1000;

const CACHE_DIR = path.join(__dirname, ".cache_cmds");
fs.ensureDirSync(CACHE_DIR);

app.use(
  express.json({
    limit: "5mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  })
);
app.use(cors());

/* ================= IN-MEMORY STORE ================= */
const store = {
  lastSyncedAt: null,
  lastError: null,
  syncing: false,
  source: {
    owner: GITHUB_OWNER || null,
    repo: GITHUB_REPO || null,
    branch: GITHUB_BRANCH,
    path: GITHUB_CMDS_PATH
  },
  commands: new Map()
};

function makeSha256(content) {
  return crypto.createHash("sha256").update(String(content || "")).digest("hex");
}

function validateJsSyntax(code, filename) {
  try {
    new vm.Script(String(code || ""), { filename });
    return { valid: true, error: null };
  } catch (err) {
    return { valid: false, error: err?.message || "Invalid syntax" };
  }
}

function getGithubHeaders() {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": `${AUTHOR_NAME}-Command-API/${API_VERSION}`
  };
  if (GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${GITHUB_TOKEN}`;
  }
  return headers;
}

/* ================= GITHUB SYNC ENGINE ================= */
async function syncCommandsFromGitHub() {
  if (store.syncing) {
    return { ok: true, message: "Sync already in progress", count: store.commands.size };
  }
  if (!GITHUB_OWNER || !GITHUB_REPO) {
    store.lastError = "GITHUB_OWNER or GITHUB_REPO is not configured in .env";
    return { ok: false, error: store.lastError, count: store.commands.size };
  }

  store.syncing = true;
  try {
    const contentsUrl = `https://api.github.com/repos/${encodeURIComponent(
      GITHUB_OWNER
    )}/${encodeURIComponent(GITHUB_REPO)}/contents/${GITHUB_CMDS_PATH}?ref=${encodeURIComponent(
      GITHUB_BRANCH
    )}`;

    const listRes = await axios.get(contentsUrl, {
      headers: getGithubHeaders(),
      timeout: 20000
    });

    const items = Array.isArray(listRes.data) ? listRes.data : [];
    const jsFiles = items.filter(
      (item) => item && item.type === "file" && item.name.toLowerCase().endsWith(".js")
    );

    const activeNames = new Set();

    for (const file of jsFiles) {
      const cmdName = path.basename(file.name, path.extname(file.name)).toLowerCase();
      activeNames.add(cmdName);

      const existing = store.commands.get(cmdName);
      if (existing && existing.sha === file.sha) {
        continue;
      }

      let code = "";
      if (file.download_url) {
        const rawRes = await axios.get(file.download_url, {
          headers: GITHUB_TOKEN ? { Authorization: `Bearer ${GITHUB_TOKEN}` } : {},
          timeout: 20000,
          responseType: "text"
        });
        code = typeof rawRes.data === "string" ? rawRes.data : JSON.stringify(rawRes.data);
      } else {
        const blobRes = await axios.get(file.url, {
          headers: getGithubHeaders(),
          timeout: 20000
        });
        const b64 = String(blobRes.data?.content || "").replace(/\n/g, "");
        code = Buffer.from(b64, "base64").toString("utf8");
      }

      const syntax = validateJsSyntax(code, file.name);
      const hash = makeSha256(code);
      const nowIso = new Date().toISOString();

      const entry = {
        name: cmdName,
        filename: file.name,
        sha: file.sha,
        hash,
        size: Buffer.byteLength(code, "utf8"),
        validSyntax: syntax.valid,
        syntaxError: syntax.error,
        code,
        updatedAt: nowIso
      };

      store.commands.set(cmdName, entry);
      await fs.writeFile(path.join(CACHE_DIR, `${cmdName}.js`), code, "utf8");
    }

    for (const [cmdName] of store.commands.entries()) {
      if (!activeNames.has(cmdName)) {
        store.commands.delete(cmdName);
        await fs.remove(path.join(CACHE_DIR, `${cmdName}.js`)).catch(() => {});
      }
    }

    store.lastSyncedAt = new Date().toISOString();
    store.lastError = null;

    return {
      ok: true,
      count: store.commands.size,
      lastSyncedAt: store.lastSyncedAt
    };
  } catch (err) {
    const errMsg = err?.response?.data?.message || err?.message || "GitHub sync failed";
    store.lastError = errMsg;
    return {
      ok: false,
      error: errMsg,
      count: store.commands.size
    };
  } finally {
    store.syncing = false;
  }
}

/* ================= OPTIONAL API KEY AUTH ================= */
function authMiddleware(req, res, next) {
  if (ALLOWED_API_KEYS.length === 0) return next();

  const providedKey =
    req.headers["x-api-key"] ||
    (req.headers.authorization && req.headers.authorization.startsWith("Bearer ")
      ? req.headers.authorization.slice(7).trim()
      : "") ||
    req.query.apiKey;

  if (!providedKey || !ALLOWED_API_KEYS.includes(String(providedKey))) {
    return res.status(401).json({
      success: false,
      author: AUTHOR_NAME,
      error: "Unauthorized: Invalid or missing API key"
    });
  }
  return next();
}

/* ================= LIVE WEB DASHBOARD HTML ================= */
function renderDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${AUTHOR_NAME} Command API • Live Dashboard</title>
  <style>
    :root {
      --bg: #050814;
      --card: rgba(15, 23, 42, 0.78);
      --border: rgba(148, 163, 184, 0.18);
      --text: #f8fafc;
      --muted: #94a3b8;
      --cyan: #38bdf8;
      --green: #4ade80;
      --amber: #facc15;
      --red: #f87171;
      --purple: #c084fc;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background:
        radial-gradient(circle at 15% 15%, rgba(56, 189, 248, 0.16), transparent 40%),
        radial-gradient(circle at 85% 80%, rgba(168, 85, 247, 0.15), transparent 40%),
        var(--bg);
      color: var(--text);
      min-height: 100vh;
      padding: 24px;
    }
    .container { max-width: 1180px; margin: 0 auto; }
    .header {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 24px 28px;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      backdrop-filter: blur(12px);
      margin-bottom: 22px;
    }
    .title-wrap h1 {
      font-size: 1.65rem;
      letter-spacing: 0.5px;
      background: linear-gradient(90deg, #38bdf8, #c084fc);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
    }
    .title-wrap p { color: var(--muted); font-size: 0.92rem; margin-top: 4px; }
    .header-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 8px 16px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(52, 211, 153, 0.45);
      color: var(--green);
      font-weight: 700;
      font-size: 0.85rem;
    }
    .dot {
      width: 9px; height: 9px; border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 10px var(--green);
      animation: pulse 1.5s infinite;
    }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
    button {
      background: linear-gradient(135deg, #0284c7, #6366f1);
      color: #fff;
      border: none;
      padding: 9px 18px;
      border-radius: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: transform 0.15s, opacity 0.15s;
    }
    button:hover { opacity: 0.92; transform: translateY(-1px); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px;
      margin-bottom: 22px;
    }
    .stat-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 18px 20px;
    }
    .stat-label { color: var(--muted); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.8px; }
    .stat-value { font-size: 1.55rem; font-weight: 800; margin-top: 8px; color: var(--cyan); }
    .stat-sub { color: var(--muted); font-size: 0.8rem; margin-top: 4px; }
    .panel {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 20px 24px;
      margin-bottom: 22px;
    }
    .panel-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin-bottom: 16px;
    }
    .panel-head h2 { font-size: 1.1rem; }
    input.search {
      background: rgba(15, 23, 42, 0.9);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 8px 14px;
      border-radius: 10px;
      outline: none;
      min-width: 240px;
    }
    .endpoints {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 10px;
    }
    .ep-item {
      background: rgba(30, 41, 59, 0.5);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 14px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-family: monospace;
      font-size: 0.85rem;
    }
    .ep-copy {
      background: rgba(56, 189, 248, 0.15);
      color: var(--cyan);
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 0.75rem;
    }
    table { width: 100%; border-collapse: collapse; }
    th, td { text-align: left; padding: 12px 10px; border-bottom: 1px solid rgba(148, 163, 184, 0.1); font-size: 0.9rem; }
    th { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; }
    .badge-ok {
      background: rgba(74, 222, 128, 0.14);
      color: var(--green);
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
    }
    .badge-err {
      background: rgba(248, 113, 113, 0.14);
      color: var(--red);
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
    }
    .btn-sm { padding: 5px 11px; font-size: 0.78rem; border-radius: 8px; }
    .modal {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.82);
      z-index: 50;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .modal.open { display: flex; }
    .modal-box {
      background: #0f172a;
      border: 1px solid var(--border);
      border-radius: 16px;
      width: 100%;
      max-width: 820px;
      max-height: 85vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .modal-head {
      padding: 14px 20px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    pre {
      padding: 16px 20px;
      overflow: auto;
      font-size: 0.84rem;
      line-height: 1.5;
      color: #e2e8f0;
      background: #090d16;
    }
    .banner-err {
      background: rgba(248, 113, 113, 0.14);
      border: 1px solid rgba(248, 113, 113, 0.4);
      color: #fecaca;
      padding: 12px 16px;
      border-radius: 12px;
      margin-bottom: 18px;
      display: none;
    }
    footer { text-align: center; color: var(--muted); font-size: 0.82rem; margin-top: 16px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <div class="title-wrap">
        <h1>${AUTHOR_NAME} COMMAND API • LIVE DASHBOARD</h1>
        <p id="repoSource">Loading GitHub repository info...</p>
      </div>
      <div class="header-actions">
        <span class="pill"><span class="dot"></span> LIVE ONLINE</span>
        <button id="syncBtn" onclick="triggerSync()">⟳ Sync GitHub Now</button>
      </div>
    </div>

    <div id="errBanner" class="banner-err"></div>

    <div class="grid">
      <div class="stat-card">
        <div class="stat-label">Total Commands</div>
        <div class="stat-value" id="statTotal">0</div>
        <div class="stat-sub" id="statValid">0 Valid • 0 Error</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Server Uptime</div>
        <div class="stat-value" style="color: var(--amber);" id="statUptime">0s</div>
        <div class="stat-sub">Node ${process.version}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">Last GitHub Sync</div>
        <div class="stat-value" style="color: var(--green); font-size: 1.15rem;" id="statSync">Never</div>
        <div class="stat-sub" id="statAccess">Public Access</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">API Architect</div>
        <div class="stat-value" style="color: var(--purple);">${AUTHOR_NAME}</div>
        <div class="stat-sub">Version v${API_VERSION}</div>
      </div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>🔗 Live API Endpoints</h2>
      </div>
      <div class="endpoints" id="endpointsList"></div>
    </div>

    <div class="panel">
      <div class="panel-head">
        <h2>📦 Synced Commands</h2>
        <input type="text" class="search" id="searchInput" placeholder="Search command name..." oninput="renderTable()" />
      </div>
      <div style="overflow-x: auto;">
        <table>
          <thead>
            <tr>
              <th>Command</th>
              <th>File</th>
              <th>Size</th>
              <th>Syntax</th>
              <th>Hash (SHA256)</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="cmdTableBody">
            <tr><td colspan="6" style="color: var(--muted);">Loading commands...</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <footer>POWERED BY ${AUTHOR_NAME} • HOT-RELOAD COMMAND ENGINE v${API_VERSION}</footer>
  </div>

  <div class="modal" id="codeModal" onclick="if(event.target===this) closeModal()">
    <div class="modal-box">
      <div class="modal-head">
        <strong id="modalTitle">command.js</strong>
        <div style="display:flex; gap:8px;">
          <button class="btn-sm" onclick="copyModalCode()">Copy Code</button>
          <button class="btn-sm" style="background:#334155;" onclick="closeModal()">Close</button>
        </div>
      </div>
      <pre id="modalCode"></pre>
    </div>
  </div>

  <script>
    let allCommands = [];
    const origin = window.location.origin;

    function fmtUptime(sec) {
      const d = Math.floor(sec / 86400);
      const h = Math.floor((sec % 86400) / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      return (d > 0 ? d + "d " : "") + h + "h " + m + "m " + s + "s";
    }

    function copyText(text, btn) {
      navigator.clipboard.writeText(text);
      if (btn) {
        const old = btn.textContent;
        btn.textContent = "Copied!";
        setTimeout(() => (btn.textContent = old), 1200);
      }
    }

    function renderEndpoints() {
      const eps = [
        { label: "GET /api/commands", url: origin + "/api/commands" },
        { label: "GET /api/bundle", url: origin + "/api/bundle" },
        { label: "GET /health", url: origin + "/health" },
        { label: "POST /api/sync", url: origin + "/api/sync" }
      ];
      document.getElementById("endpointsList").innerHTML = eps.map(e => \`
        <div class="ep-item">
          <span>\${e.label}</span>
          <button class="ep-copy" onclick="copyText('\${e.url}', this)">Copy URL</button>
        </div>
      \`).join("");
    }

    function renderTable() {
      const q = document.getElementById("searchInput").value.trim().toLowerCase();
      const filtered = allCommands.filter(c => c.name.includes(q) || c.filename.toLowerCase().includes(q));
      const tbody = document.getElementById("cmdTableBody");

      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" style="color: var(--muted);">No commands found.</td></tr>';
        return;
      }

      tbody.innerHTML = filtered.map(c => \`
        <tr>
          <td><strong>\${c.name}</strong></td>
          <td style="color: var(--muted);">\${c.filename}</td>
          <td>\${(c.size / 1024).toFixed(2)} KB</td>
          <td>\${c.validSyntax ? '<span class="badge-ok">VALID</span>' : '<span class="badge-err" title="' + (c.syntaxError || '') + '">SYNTAX ERR</span>'}</td>
          <td style="font-family: monospace; color: var(--muted);">\${c.hash.slice(0, 12)}…</td>
          <td>
            <button class="btn-sm" onclick="viewCode('\${c.name}')">View Code</button>
          </td>
        </tr>
      \`).join("");
    }

    async function loadDashboard() {
      try {
        const res = await fetch("/api/dashboard-state");
        const data = await res.json();

        document.getElementById("repoSource").textContent =
          data.source && data.source.owner
            ? \`Source: github.com/\${data.source.owner}/\${data.source.repo} (\${data.source.branch}/\${data.source.path})\`
            : "Source: GitHub repository not configured in .env";

        const errBanner = document.getElementById("errBanner");
        if (data.lastError) {
          errBanner.style.display = "block";
          errBanner.textContent = "⚠️ Sync Notice: " + data.lastError;
        } else {
          errBanner.style.display = "none";
        }

        allCommands = data.commands || [];
        const validCount = allCommands.filter(c => c.validSyntax).length;
        const errCount = allCommands.length - validCount;

        document.getElementById("statTotal").textContent = allCommands.length;
        document.getElementById("statValid").textContent = \`\${validCount} Valid • \${errCount} Error\`;
        document.getElementById("statUptime").textContent = fmtUptime(data.uptimeSec || 0);
        document.getElementById("statSync").textContent = data.lastSyncedAt
          ? new Date(data.lastSyncedAt).toLocaleTimeString()
          : "Pending";
        document.getElementById("statAccess").textContent = data.publicAccess
          ? "Public Open API"
          : "API Key Protected";

        renderTable();
      } catch (e) {
        console.error(e);
      }
    }

    async function triggerSync() {
      const btn = document.getElementById("syncBtn");
      btn.disabled = true;
      btn.textContent = "Syncing...";
      try {
        await fetch("/api/dashboard-sync", { method: "POST" });
        await loadDashboard();
      } finally {
        btn.disabled = false;
        btn.textContent = "⟳ Sync GitHub Now";
      }
    }

    async function viewCode(name) {
      document.getElementById("modalTitle").textContent = name + ".js";
      document.getElementById("modalCode").textContent = "Loading code...";
      document.getElementById("codeModal").classList.add("open");
      try {
        const res = await fetch("/api/commands/" + encodeURIComponent(name));
        const data = await res.json();
        document.getElementById("modalCode").textContent =
          data.command?.code || data.error || "Unable to load code";
      } catch (e) {
        document.getElementById("modalCode").textContent = "Error: " + e.message;
      }
    }

    function copyModalCode() {
      const code = document.getElementById("modalCode").textContent;
      navigator.clipboard.writeText(code);
    }

    function closeModal() {
      document.getElementById("codeModal").classList.remove("open");
    }

    renderEndpoints();
    loadDashboard();
    setInterval(loadDashboard, 5000);
  </script>
</body>
</html>`;
}

/* ================= ROUTES ================= */
// Browser visits root -> Live Dashboard; API clients sending Accept: application/json -> JSON info
app.get("/", (req, res) => {
  const acceptsHtml = req.accepts(["html", "json"]) === "html";
  if (acceptsHtml) {
    return res.type("text/html").send(renderDashboardHtml());
  }
  return res.json({
    success: true,
    name: "ZYNX Command API",
    author: AUTHOR_NAME,
    version: API_VERSION,
    publicAccess: ALLOWED_API_KEYS.length === 0,
    totalCommands: store.commands.size,
    lastSyncedAt: store.lastSyncedAt
  });
});

// Dashboard live state feed
app.get("/api/dashboard-state", (_req, res) => {
  const list = Array.from(store.commands.values()).map((c) => ({
    name: c.name,
    filename: c.filename,
    hash: c.hash,
    size: c.size,
    validSyntax: c.validSyntax,
    syntaxError: c.syntaxError,
    updatedAt: c.updatedAt
  }));

  res.json({
    success: true,
    author: AUTHOR_NAME,
    version: API_VERSION,
    uptimeSec: Math.floor(process.uptime()),
    publicAccess: ALLOWED_API_KEYS.length === 0,
    source: store.source,
    lastSyncedAt: store.lastSyncedAt,
    lastError: store.lastError,
    commands: list
  });
});

app.post("/api/dashboard-sync", async (_req, res) => {
  const result = await syncCommandsFromGitHub();
  res.status(result.ok ? 200 : 500).json({ success: result.ok, ...result });
});

app.get("/health", (_req, res) => {
  res.json({
    status: "online",
    author: AUTHOR_NAME,
    version: API_VERSION,
    uptimeSec: Math.floor(process.uptime()),
    totalCommands: store.commands.size,
    lastSyncedAt: store.lastSyncedAt,
    lastError: store.lastError
  });
});

app.get("/api/commands", authMiddleware, (_req, res) => {
  const list = Array.from(store.commands.values()).map((c) => ({
    name: c.name,
    filename: c.filename,
    hash: c.hash,
    size: c.size,
    validSyntax: c.validSyntax,
    syntaxError: c.syntaxError,
    updatedAt: c.updatedAt
  }));

  res.json({
    success: true,
    author: AUTHOR_NAME,
    version: API_VERSION,
    lastSyncedAt: store.lastSyncedAt,
    count: list.length,
    commands: list
  });
});

app.get("/api/commands/:name", authMiddleware, (req, res) => {
  const name = String(req.params.name || "").trim().toLowerCase();
  const cmd = store.commands.get(name);

  if (!cmd) {
    return res.status(404).json({
      success: false,
      author: AUTHOR_NAME,
      error: `Command '${name}' not found`
    });
  }

  if (!cmd.validSyntax) {
    return res.status(422).json({
      success: false,
      author: AUTHOR_NAME,
      error: `Command '${name}' has syntax error: ${cmd.syntaxError}`
    });
  }

  return res.json({
    success: true,
    author: AUTHOR_NAME,
    version: API_VERSION,
    command: {
      name: cmd.name,
      filename: cmd.filename,
      hash: cmd.hash,
      size: cmd.size,
      updatedAt: cmd.updatedAt,
      code: cmd.code
    }
  });
});

app.get("/api/commands/:name/raw", authMiddleware, (req, res) => {
  const name = String(req.params.name || "").trim().toLowerCase();
  const cmd = store.commands.get(name);

  if (!cmd || !cmd.validSyntax) {
    return res.status(404).type("text/plain").send(`// Command '${name}' not available`);
  }

  return res.type("application/javascript").send(cmd.code);
});

app.get("/api/bundle", authMiddleware, (_req, res) => {
  const commands = Array.from(store.commands.values())
    .filter((c) => c.validSyntax)
    .map((c) => ({
      name: c.name,
      filename: c.filename,
      hash: c.hash,
      size: c.size,
      updatedAt: c.updatedAt,
      code: c.code
    }));

  res.json({
    success: true,
    author: AUTHOR_NAME,
    version: API_VERSION,
    lastSyncedAt: store.lastSyncedAt,
    count: commands.length,
    commands
  });
});

app.post("/api/sync", authMiddleware, async (_req, res) => {
  const result = await syncCommandsFromGitHub();
  res.status(result.ok ? 200 : 500).json({
    success: result.ok,
    author: AUTHOR_NAME,
    ...result
  });
});

app.post("/api/webhook/github", async (req, res) => {
  if (GITHUB_WEBHOOK_SECRET) {
    const sig = req.headers["x-hub-signature-256"] || "";
    const expected =
      "sha256=" +
      crypto
        .createHmac("sha256", GITHUB_WEBHOOK_SECRET)
        .update(req.rawBody || Buffer.from(""))
        .digest("hex");

    const sigBuf = Buffer.from(String(sig));
    const expBuf = Buffer.from(expected);

    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ success: false, error: "Invalid webhook signature" });
    }
  }

  const result = await syncCommandsFromGitHub();
  return res.status(result.ok ? 200 : 500).json({
    success: result.ok,
    author: AUTHOR_NAME,
    ...result
  });
});

/* ================= START SERVER ================= */
app.listen(PORT, async () => {
  console.log(`[${AUTHOR_NAME} CMD API] Live Dashboard & API running on port ${PORT}`);
  await syncCommandsFromGitHub();

  setInterval(() => {
    syncCommandsFromGitHub().catch(() => {});
  }, AUTO_SYNC_INTERVAL_MS).unref();
});
