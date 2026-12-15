/**
 * ZYNX Command API Server
 * @author ZYNX
 * @version 1.0.0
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
const API_VERSION = process.env.API_VERSION || "1.0.0";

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

// Raw body capture for GitHub Webhook signature verification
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
  source: {
    owner: GITHUB_OWNER || null,
    repo: GITHUB_REPO || null,
    branch: GITHUB_BRANCH,
    path: GITHUB_CMDS_PATH
  },
  commands: new Map() // cmdName -> { name, filename, sha, size, validSyntax, syntaxError, code, updatedAt }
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
  if (!GITHUB_OWNER || !GITHUB_REPO) {
    store.lastError = "GITHUB_OWNER or GITHUB_REPO is not configured in .env";
    return {
      ok: false,
      error: store.lastError,
      count: store.commands.size
    };
  }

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
        continue; // Unchanged file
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

    // Remove deleted commands from store & local cache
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
  }
}

/* ================= OPTIONAL API KEY AUTH ================= */
function authMiddleware(req, res, next) {
  if (ALLOWED_API_KEYS.length === 0) return next(); // Public access enabled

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

/* ================= ROUTES ================= */
app.get("/", (_req, res) => {
  res.json({
    success: true,
    name: "ZYNX Command API",
    author: AUTHOR_NAME,
    version: API_VERSION,
    publicAccess: ALLOWED_API_KEYS.length === 0,
    totalCommands: store.commands.size,
    lastSyncedAt: store.lastSyncedAt,
    endpoints: {
      health: "/health",
      listCommands: "/api/commands",
      getCommandCode: "/api/commands/:name",
      getCommandRawJs: "/api/commands/:name/raw",
      bundleAllCommands: "/api/bundle",
      manualSync: "POST /api/sync",
      githubWebhook: "POST /api/webhook/github"
    }
  });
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

// List all commands metadata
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

// Get single command JSON + code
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

// Get single command as raw JS file
app.get("/api/commands/:name/raw", authMiddleware, (req, res) => {
  const name = String(req.params.name || "").trim().toLowerCase();
  const cmd = store.commands.get(name);

  if (!cmd || !cmd.validSyntax) {
    return res.status(404).type("text/plain").send(`// Command '${name}' not available`);
  }

  return res.type("application/javascript").send(cmd.code);
});

// Bundle all valid commands for fast bot startup / full sync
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

// Manual sync trigger
app.post("/api/sync", authMiddleware, async (_req, res) => {
  const result = await syncCommandsFromGitHub();
  res.status(result.ok ? 200 : 500).json({
    success: result.ok,
    author: AUTHOR_NAME,
    ...result
  });
});

// GitHub Webhook auto-sync endpoint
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
  console.log(`[${AUTHOR_NAME} CMD API] Running on port ${PORT}`);
  await syncCommandsFromGitHub();

  setInterval(() => {
    syncCommandsFromGitHub().catch(() => {});
  }, AUTO_SYNC_INTERVAL_MS).unref();
});
