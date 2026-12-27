import express from "express";
import http from "http";
const { createServer } = http;
import { WebSocketServer } from "ws";
import { spawn } from "node-pty";
import { fileURLToPath } from "url";
import { dirname, join, basename, relative } from "path";
import { execSync, execFileSync, execFile as execFileCb, spawn as cpSpawn } from "child_process";
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, lstatSync, watch as fsWatch, chmodSync, unlinkSync, mkdtempSync, mkdirSync, rmSync, renameSync, realpathSync, symlinkSync, openSync, fstatSync, closeSync } from "fs";
import { connect as netConnect } from "net";
import { networkInterfaces, hostname, tmpdir, homedir } from "os";
import { URL } from "url";
import { randomBytes, createHash, createHmac, timingSafeEqual } from "crypto";
import { StateDetector, detectState, staleLabel, claudeDialogHold, claudeDialogHoldRule, enterHoldReads, isShellCmd, POLL_INTERVAL_MS, raiseAttention, ackByTurn, setProbeObserver, CURSOR_UNKNOWN_POLLS, isScreenBackend, retryBannerLine, paneProgramOf } from "./state-detector.js";
import { probeClaudeCaps, RuntimeTracker, performResume, BOOT, isClaudeCmd, decideResume, verifyAdoption, UUID_RE, PINNED_CONFIDENCE, sessionFileExists, claudeProjectDir } from "./resume.js";
import { randomUUID } from "crypto";
import { loadAgents, loadAgent, saveAgent, saveAgentLocked, archiveAgent, deleteAgent, initWorkspace, getWorkspaceDir, appendAgentField, removeAgentArtifact, isSelfWrite, readWorkspaceConfig, updateWorkspaceConfig, workspaceConfigProblem } from "./agent-store.js";
import { resolve } from "path";
import { isKeystroke, isOperatorTyping } from "./terminal-input.js";
import { tmux, tmuxSafe, tmuxAsync, tmuxSafeAsync, isTmuxTimeout, tmuxStats, TMUX_TIMEOUT_MS, TMUX_HISTORY_LINES, isValidId, shellQuoteArgv, tmuxArgv, setSlowCallObserver } from "./tmux.js";
import { findRegistrySession, findTmuxlessRecordFor, classifyTmuxless, readRegistry, processIdentity, parentPid, REGISTRY_ROOT, REGISTRY_STATUSES, REGISTRY_TMUX_SINCE } from "./session-registry.js";
import { syncSkills } from "./skills.js";
import { collectProvenance } from "./provenance.js";
import { transcriptPath, readTranscriptSummary, transcriptWire, CONTEXT_WINDOW, readTranscriptFiles, filesWire, FILES_CHUNK_BYTES, FILES_MAX_LINE, FILES_CORE } from "./transcript.js";
import { warnOnce, initServerLog, serverLogStatus } from "./log.js";
import { readCodexModels, orderCodexModels, readCodexDefaults, codexLaunchFlags, CODEX_MODEL_ID_RE } from "./codex-models.js";
import { canonicalRealpath, under, judge, hardDenied, refusalText, linkDenied, pinVerdict, outsideRoot, identityDenied, identities, pinRoots, homeRule, cwdGrants, spawnCwdShape, openRegular, readRegular, FILE_READ_MAX } from "./file-jail.js";
import { liveDialog } from "./composer.js";
import { detectCursorState, resolveCursorAgent, cursorPasteHold, launcherDialect } from "./cursor-state.js";
import { detectCodexState, codexPasteHold, codexIsUp, codexStore, resolveCodex } from "./codex-state.js";
import { detectPiState, piPasteHold, resolvePi, piStore, piIsUp, PI_LAUNCH_FLAGS, PI_EXTENSION, verifyPiClaim, validatePiEvent, nextPiEvent, piSessionSwitch } from "./pi.js";
import { createPiControl, validatePiPoll, validatePiCommand, piTypedOnly, PI_THINKING_LEVELS, PI_CONTROL_GAP_MS } from "./pi-control.js";
import { createTmuxHealth, sendNtfy, readNtfyTopic } from "./tmux-health.js";
import { createPerfLog, validateClientPerf } from "./perf-log.js";
import { gitChanges, gitDiffFile } from "./changes.js";
import { startHeartbeat } from "./heartbeat.js";
import { readQuota, readClaudeQuota, receiptPath as quotaReceiptPath } from "./quota.js";
import { CursorRuntimeTracker, cursorIsUp, cursorStore, cursorTranscriptFor } from "./cursor-resume.js";
import { handoffText, capHandoff, exchangesFromItems, exchangesFromCursorTranscript, newestCursorTranscript, cursorProjectSlug, peerIdFor, handoffFamily, exchangesFromGrokExport, grokExport } from "./handoff.js";
import { shellRunError, RUN_SHELL_NAME_RE, terminalOwner, promptRowOk, splitAtCell, watchStateOf, PASTE_WATCH_PERL, bashRunRc } from "./shell-run.js";
import { validateCheckpoint, safeCheckpoint, verifyHookClaim, applyHookClaim } from "./checkpoint.js";
import { createConversation, readConversation, backfillBefore, conversationWire, conversationIdFor, validateDraftPatch, safeDraft, draftEmpty, PAGE_MAX, PAGE_DEFAULT, MAX_LINE } from "./conversation.js";
import { validateEntry as validateOutboxEntry, safeOutbox, pruneOutbox, makeRoom as outboxMakeRoom, withPaneLock, outboxWire, safeHandoffQueued, handoffQueuedWire, entryStale as outboxEntryStale, entryReady as outboxEntryReady, recentlyHanded as outboxRecentlyHanded, switchable as outboxSwitchable, switchBlock as outboxSwitchBlock, heldBehind as outboxHeldBehind, SWITCH_BLOCKS as OUTBOX_SWITCH_BLOCKS, OUTBOX_MAX, usageLimitBlock, trackUsageLimit, usageReady, usageWire, usageDueAt, usageSwitchHold, markUsageTry, clearUsage, USAGE_HOLD_WARN_MS } from "./outbox.js";
import {
  listAnnotations, createAnnotation, updateAnnotation, deleteAnnotation,
  sendAnnotations, resolveAnnotation, reopenAnnotations, retryDispatch,
} from "./annotations.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const server = createServer(app);
// Node closes an idle keep-alive socket after 5 s by default. A client that
// cannot run its timers meanwhile (the e2e harness blocks in a synchronous
// `hadron spawn` for the length of tmux's creation chain) reuses the socket
// the server just closed → "fetch failed" (M3 2026-11-08, when tmux calls took
// 700 ms each). 65 s is the usual remedy: longer than any client-side stall.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000; // must exceed keepAliveTimeout

// Auth state — populated in the listen() callback once the workspace (.hadron) exists.
let AUTH_TOKEN = null;

// ═══ HOST GUARD ═══
// Every request, every method, static files and `/` included, must name an
// allowed Host (hostAllowlist: localhost/127.0.0.1 with and without the port,
// this machine's addresses and hostname when bound beyond loopback, and
// HADRON_ALLOWED_HOSTS). A foreign Host is a DNS-rebinding page or a client
// that reached the port by a name the operator never configured → 403 before
// any route runs. The WebSocket upgrades check the same list (server.on("upgrade")).
app.use((req, res, next) => {
  if (!isAllowedHost(req.headers.host)) return res.status(403).type("text/plain").send("host not allowed");
  next();
});

// Framing: Hadron's own pages (the shell at /, its static files, /api answers)
// may be framed only by Hadron itself — a page elsewhere cannot overlay the
// dashboard (clickjacking). The notebook proxies pass the kernel's own headers
// through; /api/file's agent markup carries its sandbox CSP plus the same
// frame-ancestors (FILE_SANDBOX_CSP).
const FRAME_CSP = "frame-ancestors 'self'";
app.use((req, res, next) => {
  if (!req.path.startsWith("/marimo-proxy/") && !req.path.startsWith("/jupyter-proxy/")) {
    res.set("Content-Security-Policy", FRAME_CSP);
    res.set("X-Frame-Options", "SAMEORIGIN");
  }
  next();
});

// Notebook proxies sit in front of tokenless marimo/jupyter servers (jupyter runs
// with XSRF off). They forward ONLY to a port Hadron itself started a kernel on
// (kernelPortAllowed — anything else on 127.0.0.1 is 404), check host + origin
// like a mutating route, and strip Hadron's credentials before forwarding
// (upstreamHeaders): the notebook never sees the token or the cookie.
//
// Who gets through (proxyAuth):
// - the real token (header, Bearer, ?token=): any method;
// - the session cookie on GET/HEAD: when Sec-Fetch-Site is absent,
//   same-origin or none (fetchSiteOk);
// - the session cookie on any other method: only with an Origin header naming
//   this very host (scheme aside, Origin's host === the request's Host) and
//   Sec-Fetch-Site absent or same-origin. The notebook's own page inside the
//   iframe POSTs/PUTs to its server with nothing but the cookie (marimo's
//   kernel calls, jupyter's contents/sessions API), and a browser always sends
//   Origin on such a request; a page on another port or host never names ours.
function sameHostOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || !req.headers.host) return false;
  try { return new URL(origin).host.toLowerCase() === String(req.headers.host).toLowerCase(); } catch { return false; }
}
function proxyAuth(req) {
  if (realTokenOk(req)) return true;
  if (!cookieMatches(req)) return false;
  if (req.method === "GET" || req.method === "HEAD") return fetchSiteOk(req);
  const site = req.headers["sec-fetch-site"];
  return sameHostOrigin(req) && (site === undefined || site === "same-origin");
}
function kernelPortAllowed(port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false;
  for (const m of [marimoProcesses, jupyterProcesses]) for (const e of m.values()) if (e.port === port) return true;
  return false;
}
// The request as the notebook server gets it: Hadron's token in none of its
// forms (header, Bearer, the session cookie, ?token=).
function upstreamHeaders(headers, port) {
  const out = { ...headers, host: `127.0.0.1:${port}` };
  delete out.authorization;
  delete out["x-hadron-token"];
  if (out.cookie) {
    const want = cookieName();
    const kept = String(out.cookie).split(";").filter((p) => p.split("=")[0].trim() !== want).join(";").trim();
    if (kept) out.cookie = kept; else delete out.cookie;
  }
  return out;
}
function stripTokenQuery(url) {
  const q = url.indexOf("?");
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  if (!params.has("token")) return url;
  params.delete("token");
  const rest = params.toString();
  return url.slice(0, q) + (rest ? `?${rest}` : "");
}

function proxyGuard(req, res, next) {
  if (!isAllowedOrigin(req.headers.origin)) return res.status(403).send("origin not allowed");
  if (!proxyAuth(req)) return res.status(401).send("invalid or missing token");
  const targetPort = Number(req.params.port);
  if (!kernelPortAllowed(targetPort)) return res.status(404).send("no notebook kernel on that port");
  next();
}

// Marimo reverse proxy — must be before express.json() to preserve raw body stream
app.use("/marimo-proxy/:port", proxyGuard, (req, res) => {
  const targetPort = Number(req.params.port);

  const targetPath = stripTokenQuery(req.url || "/");
  const options = {
    hostname: "127.0.0.1",
    port: targetPort,
    path: targetPath,
    method: req.method,
    headers: upstreamHeaders(req.headers, targetPort),
  };

  const proxyReq = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on("error", (err) => {
    res.status(502).send(`Marimo proxy error: ${err.message}`);
  });

  req.pipe(proxyReq, { end: true });
});

// Jupyter reverse proxy — must be before express.json() to preserve raw body stream
app.use("/jupyter-proxy/:port", proxyGuard, (req, res) => {
  const targetPort = Number(req.params.port);

  const targetPath = `/jupyter-proxy/${targetPort}${stripTokenQuery(req.url || "/")}`;
  const options = {
    hostname: "127.0.0.1",
    port: targetPort,
    path: targetPath,
    method: req.method,
    headers: upstreamHeaders(req.headers, targetPort),
  };

  const proxyReq = http.request(options, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on("error", (err) => {
    res.status(502).send(`Jupyter proxy error: ${err.message}`);
  });

  req.pipe(proxyReq, { end: true });
});

// JSON body parsing
// 1 MB: a composer draft of DRAFT_TEXT_MAX CJK characters is ~768 KB of JSON
// (express's default 100 KB turned a long pasted draft into a 413).
app.use(express.json({ limit: "1mb" }));

// The workspace's display name, for the manifest and the installed app's title.
// Only the name is read — never the whole config (groups, kernels…) into a
// token-free response.
function workspaceDisplayName() {
  try {
    const cfg = JSON.parse(readFileSync(join(getWorkspaceDir(), ".hadron", "config.json"), "utf-8"));
    const name = typeof cfg.name === "string" ? cfg.name.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
    return name.slice(0, 80) || "workspace";
  } catch { return "workspace"; }
}
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Web app manifest — Safari 17+ "Add to Dock" and Chrome's install use it to
// make this instance its own Dock app, named after the workspace so several
// Hadrons (one per workspace, one per port) stay apart. Generated, not static,
// for that name; explicit fields only, token-free, so it is an open GET like
// index.html (the Host guard above still applies to both). `id: "/"`
// means one app per origin: the same port re-pointed at another workspace
// keeps the installed app (it follows the endpoint, renamed on next launch).
// No service worker on purpose: a live terminal dashboard has no offline
// state worth caching, and a cache would fight the no-cache shell + max-age=0
// app.js; Safari never needed one and Chrome no longer requires one.
// One manifest per page: the dashboard at "/" and the phone page at "/m" are
// two installable apps (their own id, start_url and scope), named alike.
function sendManifest(res, { id, start, scope, label }) {
  const name = workspaceDisplayName();
  res.set("Cache-Control", "no-cache");
  res.type("application/manifest+json").send(JSON.stringify({
    id,
    name: `Hadron${label ? ` ${label}` : ""} — ${name}`,
    short_name: name,
    start_url: start,
    scope,
    display: "standalone",
    background_color: "#0d1117",
    theme_color: "#0d1117",
    icons: [
      { src: "/assets/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/assets/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/assets/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  }, null, 2));
}
app.get("/manifest.webmanifest", (req, res) => sendManifest(res, { id: "/", start: "/", scope: "/" }));
// The phone page (client/m/): the same allowlisted fields, its own app.
app.get("/m/manifest.webmanifest", (req, res) => sendManifest(res, { id: "/m", start: "/m", scope: "/m" }));

// Serve index.html with the workspace token injected, so the browser app can
// authenticate its own API/WS calls without the user ever copy-pasting a token.
// The workspace name goes in as the installed web app's title (Safari reads
// apple-mobile-web-app-title before the manifest name) — HTML-escaped, it is
// operator text, not markup.
// The same load sets the session cookie (sessionCookie): HttpOnly,
// SameSite=Strict, Path=/ (+ Secure behind an https proxy). It is what an
// <img src>, an iframe navigation, a download link and the notebook proxies
// authenticate with — requests that cannot carry the X-Hadron-Token header.
// sendShell(file) is that load for any page shell: the dashboard (client/index.html)
// and the phone page (client/m/index.html, at /m) get the same injection, the
// same cookie and the same no-cache.
function sendShell(rel) {
  return (req, res, next) => {
    try {
      let html = readFileSync(join(__dirname, "..", "client", rel), "utf-8");
      const inject = `<meta name="apple-mobile-web-app-title" content="${escapeHtml(workspaceDisplayName())}" />`
        + `<script>window.HADRON_TOKEN=${JSON.stringify(AUTH_TOKEN || "")};</script>`;
      // Function replacement: a `$&`/`$\`` in the workspace name must never act as a substitution pattern.
      html = html.includes("</head>") ? html.replace("</head>", () => `${inject}</head>`) : inject + html;
      // Revalidate the shell on every load so a new app.js is picked up without a hard-refresh.
      // (app.js itself is served by express.static with max-age=0, which already revalidates.)
      res.set("Cache-Control", "no-cache");
      if (AUTH_TOKEN) res.append("Set-Cookie", sessionCookie(req));
      res.type("html").send(html);
    } catch { next(); }
  };
}
app.get(["/", "/index.html"], sendShell("index.html"));
// Registered before express.static, which would serve client/m/index.html raw (no token).
app.get(["/m", "/m/", "/m/index.html"], sendShell("m/index.html"));

// Serve static files from client/
app.use(express.static(join(__dirname, "..", "client")));

// Serve xterm assets from node_modules
const nodeModules = join(__dirname, "..", "node_modules");
app.use("/xterm", express.static(join(nodeModules, "@xterm/xterm")));
app.use(
  "/xterm-addon-fit",
  express.static(join(nodeModules, "@xterm/addon-fit"))
);
app.use(
  "/xterm-addon-web-links",
  express.static(join(nodeModules, "@xterm/addon-web-links"))
);

// ═══ AUTH / ORIGIN GUARD ═══
// Loopback bind + auto-generated token + Origin/Host allowlist. This raises the bar
// from "any local process or any web page you visit can drive tmux send-keys (RCE)"
// to "needs the workspace token AND a same-origin request." Every /api route needs
// the token (header, Bearer, ?token= or the hadron_token cookie) except the
// OPEN_API_GETS below; mutating methods also check Origin.
function loadOrCreateToken() {
  const tokenPath = join(getWorkspaceDir(), ".hadron", "token");
  try {
    const existing = readFileSync(tokenPath, "utf-8").trim();
    if (existing) return existing;
  } catch {}
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, token, { mode: 0o600 });
  try { chmodSync(tokenPath, 0o600); } catch {}
  return token;
}

// Record which port THIS workspace's server is on, so the `hadron` CLI can discover
// it the same way it discovers the token — by walking up from an agent's cwd to the
// nearest `.hadron/`. This makes the CLI correct for pre-existing tmux sessions and
// across restarts, where the per-session env stamp (applyAgentEnv) can't reach. The
// pid lets the CLI tell a stale file (dead server) from a live one.
function runtimeFilePath() {
  return join(getWorkspaceDir(), ".hadron", "runtime.json");
}
function writeRuntimeFile() {
  try {
    writeFileSync(runtimeFilePath(), JSON.stringify({ port: PORT, pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  } catch {}
}
function removeRuntimeFile() {
  try { unlinkSync(runtimeFilePath()); } catch {}
  // Only OUR record: the path is keyed by the workspace, so a second server on
  // the same workspace (another port) may have overwritten it — never delete
  // that one's registration on our way out.
  try {
    const { pid } = JSON.parse(readFileSync(serverRecordPath(), "utf-8"));
    if (pid === process.pid) unlinkSync(serverRecordPath());
  } catch {}
}
// The per-USER record of this server (`hadron ls --all` walks them): every
// workspace's server registers itself under ~/.hadron/servers/<hash>.json
// with its workspace path, port and pid — the same three facts as runtime.json,
// findable without knowing the workspace first. The CLI trusts a record only
// while its pid is alive and is a hadron server (a crash leaves it behind, like
// runtime.json). HADRON_HOME relocates the directory (tests; a second user).
export function hadronHome() {
  return process.env.HADRON_HOME || join(homedir(), ".hadron");
}
function serverRecordPath() {
  const key = createHash("sha1").update(WORKSPACE).digest("hex").slice(0, 16);
  return join(hadronHome(), "servers", `${key}.json`);
}
function writeServerRecord() {
  try {
    const dir = join(hadronHome(), "servers");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Crash leftovers: a sibling record whose pid is gone is dropped here so the
    // directory does not grow with every SIGKILLed server (tests, watchdog).
    for (const n of readdirSync(dir)) {
      if (!n.endsWith(".json")) continue;
      let drop = false;
      try {
        const { pid } = JSON.parse(readFileSync(join(dir, n), "utf-8"));
        if (!Number.isInteger(pid)) drop = true;          // malformed: never self-heals otherwise
        else if (pid !== process.pid) process.kill(pid, 0);
      } catch (e) {
        drop = !e || e.code !== "EPERM";                  // ESRCH (dead) or unparsable; EPERM = alive, another user
      }
      if (drop) { try { unlinkSync(join(dir, n)); } catch {} }
    }
    writeFileSync(serverRecordPath(), JSON.stringify({ workspace: WORKSPACE, port: PORT, pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
  } catch (e) {
    console.warn(`[boot] could not write the server record under ${hadronHome()}/servers (hadron ls --all will not list this workspace): ${e.message}`);
  }
}
// Event-loop liveness beat (server/heartbeat.js): `hadron watchdog` reads the
// mtime of .hadron/heartbeat out-of-process and SIGKILLs a wedged server.
let heartbeat = null;

// When bound to all interfaces, the browser reaches us via a concrete IP (LAN/Tailscale),
// NOT "0.0.0.0" — so enumerate this machine's own addresses and allow those. The host
// check still rejects arbitrary Host headers (DNS-rebind to a domain won't match an IP),
// and the Origin check still gates cross-origin pages. HADRON_ALLOWED_HOSTS adds hostnames.
function ownAddresses() {
  const addrs = [];
  try {
    for (const iface of Object.values(networkInterfaces())) {
      for (const a of iface || []) addrs.push(a.address);
    }
  } catch {}
  return addrs;
}
function hostAllowlist() {
  const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`, "localhost", "127.0.0.1"];
  if (HADRON_HOST && HADRON_HOST !== "127.0.0.1") {
    hosts.push(`${HADRON_HOST}:${PORT}`, HADRON_HOST);
    // 0.0.0.0/:: mean "all interfaces" — clients connect to a specific IP, so allow each.
    for (const ip of ownAddresses()) hosts.push(`${ip}:${PORT}`, ip, `[${ip}]:${PORT}`, `[${ip}]`);
    // Clients often reach the box by name (e.g. http://my-host:3000) rather than IP —
    // allow this machine's hostname and its short form. Custom DNS (Tailscale MagicDNS,
    // a reverse proxy domain) still goes through HADRON_ALLOWED_HOSTS.
    const hn = hostname();
    for (const name of new Set([hn, hn.split(".")[0]].filter(Boolean))) {
      hosts.push(name, `${name}:${PORT}`);
    }
  }
  for (const h of (process.env.HADRON_ALLOWED_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    hosts.push(h, `${h}:${PORT}`);
  }
  // Hostnames are case-insensitive (DNS), and URL.host lowercases — so normalize
  // both the allowlist and the lookup, else a mixed-case hostname (e.g. "Mac")
  // stored verbatim never matches the lowercased Origin host and 403s.
  return new Set(hosts.map((h) => h.toLowerCase()));
}
function isAllowedHost(host) {
  return !!host && hostAllowlist().has(host.toLowerCase());
}
function isAllowedOrigin(origin) {
  if (!origin) return true; // CLI/curl send no Origin — token alone gates those
  try { return isAllowedHost(new URL(origin).host); } catch { return false; }
}

// The session cookie's name carries the port: cookies do not separate ports,
// and two Hadron instances on one host (3000 + 3001) must not overwrite each
// other's cookie.
//
// The cookie holds a credential DERIVED from the token, never the token:
// HMAC-SHA256(key = token, "hadron-cookie-v1:" + a nonce drawn at server
// start), hex. It rotates on every restart and is a read credential only —
// it opens /api GETs/HEADs (cookieOk) and the notebook proxies (proxyAuth),
// and it never validates as X-Hadron-Token, Bearer, ?token= or the terminal
// WebSocket's token. Max-Age 7 days; every GET / sets it again, and a request
// that authenticates with the real token gets a fresh one when its cookie is
// missing or from an earlier start (requireAuth).
const COOKIE_NONCE = randomBytes(16).toString("hex");
const COOKIE_MAX_AGE_S = 7 * 24 * 3600;
let cookieValueCache = null;
function cookieName() { return `hadron_token_${PORT}`; }
function cookieValue() {
  if (!AUTH_TOKEN) return null;
  if (!cookieValueCache || cookieValueCache.token !== AUTH_TOKEN) {
    cookieValueCache = { token: AUTH_TOKEN, value: createHmac("sha256", AUTH_TOKEN).update(`hadron-cookie-v1:${COOKIE_NONCE}`).digest("hex") };
  }
  return cookieValueCache.value;
}
function sessionCookie(req) {
  const secure = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https";
  return `${cookieName()}=${cookieValue()}; Max-Age=${COOKIE_MAX_AGE_S}; HttpOnly; SameSite=Strict; Path=/${secure ? "; Secure" : ""}`;
}
// Constant-time equality for credentials: both sides hashed to 32 bytes first,
// so neither the content nor the length leaks through timing.
function secretEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}
function cookieToken(req) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  const want = cookieName();
  for (const part of String(raw).split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === want) return part.slice(i + 1).trim();
  }
  return null;
}
// The token as a script sends it: X-Hadron-Token, `Authorization: Bearer`
// (the first header every hand-written client tries) or ?token=.
function headerToken(req) {
  const bearer = (req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)?.[1];
  return req.headers["x-hadron-token"] || bearer || req.query?.token || null;
}
// The real token, in one of the forms a script sends it. The cookie's value
// is never accepted here.
function realTokenOk(req) {
  return !!AUTH_TOKEN && secretEqual(String(headerToken(req) || ""), AUTH_TOKEN);
}
// Fetch metadata: a browser names where a request came from. A cookie-carried
// request is honoured only from Hadron's own pages (same-origin) or a direct
// navigation (none); absent = an older browser or a non-browser client.
function fetchSiteOk(req) {
  const site = req.headers["sec-fetch-site"];
  return site === undefined || site === "same-origin" || site === "none";
}
function cookieMatches(req) {
  return !!AUTH_TOKEN && secretEqual(String(cookieToken(req) || ""), cookieValue());
}
// GET/HEAD also take the session cookie (an <img>, an iframe, a download link
// cannot set a header). A mutating request needs the token itself: the cookie
// rides every same-site request, and a page on another localhost port is the
// same site.
function cookieOk(req) {
  return (req.method === "GET" || req.method === "HEAD") && fetchSiteOk(req) && cookieMatches(req);
}
// The /api GETs that answer without a token: liveness for probes and the
// watchdog, and the session list in its open form (resolvedSession: an
// allowlist of names, group, state and the context badge; the CLI's
// `ls --all` reads other instances that way). Everything else — file bytes,
// records, config — needs it.
const OPEN_API_GETS = new Set(["/api/health", "/api/sessions"]);

function requireAuth(req, res, next) {
  if (req.method === "OPTIONS") return next();
  if ((req.method === "GET" || req.method === "HEAD") && OPEN_API_GETS.has(req.baseUrl + req.path)) {
    if (realTokenOk(req)) refreshCookie(req, res);
    return next();
  }
  if (!isAllowedOrigin(req.headers.origin)) return res.status(403).json({ error: "origin not allowed" });
  if (realTokenOk(req)) { refreshCookie(req, res); return next(); }
  if (cookieOk(req)) return next();
  return res.status(401).json({ error: "invalid or missing token" });
}
// A browser that authenticated with the real token and holds no current
// cookie (none yet, or one from before a restart) gets the current one, so
// its <img>/iframe/download loads work again without a reload.
function refreshCookie(req, res) {
  if (!cookieMatches(req)) res.append("Set-Cookie", sessionCookie(req));
}
// Perf log (server/perf-log.js): API latency for every /api request, slow
// tmux calls, terminal connect → first byte. The route TEMPLATE is logged
// (`/api/sessions/:id`), an unmatched or refused request as "(unmatched)" —
// never a query string, never a token.
const perfLog = createPerfLog({ dir: () => join(getWorkspaceDir(), ".hadron", "logs") });
setSlowCallObserver((e) => perfLog.record("tmux", e));
app.use("/api", (req, res, next) => {
  const t0 = process.hrtime.bigint();
  let logged = false;
  const done = () => {
    if (logged) return;
    logged = true;
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    // Routes are registered on the app with their full path (`/api/...`);
    // a router mounted below /api would carry its prefix in baseUrl.
    const rp = req.route && typeof req.route.path === "string" ? req.route.path : null;
    const route = rp === null ? "(unmatched)" : rp.startsWith("/api") ? rp : `${req.baseUrl || "/api"}${rp}`;
    // Pi's control poll is held open by design (up to 25 s): not latency.
    if (route === "/api/hook/pi-control") return;
    perfLog.record("http", { method: req.method, route, status: res.statusCode, ms: Math.round(ms * 10) / 10 });
  };
  res.on("finish", done);
  res.on("close", done);   // a client that gave up mid-response is exactly a slow request worth seeing
  next();
});
app.use("/api", requireAuth);

// ═══ SESSION MANAGEMENT ═══

const sessions = new Map();
// Pi agents' control channels (server/pi-control.js) — runtime only.
const piControl = createPiControl();

// Autostart launch commands are a known table, NOT a free-form string — a string
// would be a shell footgun (and agent-supplied via the API). "shell" means no
// autostart. Custom launchers (e.g. a `cc-kimi` wrapper) come from
// .hadron/config.json `launchers` — filesystem-owned, so defining a command
// already requires workspace write access; the API only ever accepts a NAME.
// `kind: "claude"` marks a wrapper that IS Claude Code underneath, opting it
// into the claude-specific autostart path (--session-id injection / resume).
// `kind: "cursor"` is cursor-agent (Cursor's CLI): the record gets
// `backend: "cursor"`, which picks its screen reader and turns off the
// claude-only machinery (session identity, auto-resume, /model pickers). Its
// path is resolved once at boot — a launchd-started server on macOS has no
// ~/.local/bin on PATH, where cursor-agent installs itself.
const CURSOR_AGENT_PATH = resolveCursorAgent();
// `kind: "pi"` is the Pi coding agent (pi.js) — a screen-read backend like
// cursor: `backend: "pi"` on the record, launched and resumed with a
// Hadron-chosen --session-id.
const PI_PATH = resolvePi();
// `kind: "codex"` is OpenAI's codex CLI (codex-state.js) — screen-read too:
// `backend: "codex"`. codex takes no session id at launch: its rollout is found
// in the folder once it records a turn, and resumed with `codex resume <id>`.
const CODEX_PATH = resolveCodex();
const BUILTIN_LAUNCHERS = {
  claude: { argv: ["claude"], kind: "claude" },
  cursor: { argv: [CURSOR_AGENT_PATH || "cursor-agent"], kind: "cursor" },
  pi: { argv: [PI_PATH || "pi"], kind: "pi" },
  codex: { argv: [CODEX_PATH || "codex"], kind: "codex" },
  shell: null,
};

function getLaunchers() {
  const table = { ...BUILTIN_LAUNCHERS };
  try {
    const config = readWorkspaceConfig().config || {};   // a config that does not parse warns (warnOnce) and reads as none
    for (const [name, def] of Object.entries(config.launchers || {})) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(name)) continue;
      if (!def || !Array.isArray(def.argv) || def.argv.length === 0) continue;
      if (!def.argv.every((a) => typeof a === "string" && a.length > 0)) continue;
      table[name] = { argv: def.argv, kind: ["claude", "cursor", "pi", "codex"].includes(def.kind) ? def.kind : undefined };
    }
  } catch {}
  return table;
}
// The agent runs the builtin `claude` launcher (argv exactly ["claude"], not a
// workspace launcher of that name pointing elsewhere): only then is the
// statusline receipt — written by the claude on this machine's config — about
// this agent's account. A wrapper (cc-kimi, another config dir) is not.
function builtinClaude(s) {
  if ((s.launchCommand || "claude") !== "claude") return false;
  const l = getLaunchers().claude;
  return Boolean(l && l.kind === "claude" && l.argv.length === 1 && l.argv[0] === "claude");
}
// The screen shows the same subscription-window usage limit the block was read
// with (state-detector.js usageWindow: "five_hour" or "any").
function usageScreen(lines, kind) {
  const v = detectState(lines);
  return v.state === "blocked" && v.blockReason === "Usage limit" && Boolean(v.usageWindow) && v.usageWindow === kind;
}
const launchLocks = new Set(); // ids currently autostarting (TOCTOU guard)

function tmuxSessionName(id) {
  return `${TMUX_PREFIX}-${id}`;
}

function getDefaultLaunchCommand() {
  try {
    const config = readWorkspaceConfig().config || {};
    if (config.launchCommand && getLaunchers()[config.launchCommand] !== undefined) return config.launchCommand;
  } catch {}
  return "claude";
}

// Strip control chars (newlines, ESC, etc.) so pasted terminal escapes / multiline
// task text can't alter what gets submitted when typed into the agent's prompt.
function sanitizeForKeystrokes(s) {
  return String(s).replace(/[\x00-\x1f\x7f]/g, " ").trim();
}

// The command line typed into the pane to start a launcher. Claude-kind
// launches get a Hadron-chosen session id — the authoritative source for later
// auto-resume (see resume.js). Server-generated UUID, never user input, so
// gluing it into the command line is inert.
async function launchLine(id, launcher) {
  let cmdLine = shellQuoteArgv(launcher.argv); // preserves argv boundaries through the pane's shell
  if (launcher.kind === "claude" && (await probeClaudeCaps()).sessionId) {
    const sid = randomUUID();
    cmdLine += ` --session-id ${sid}`;
    runtimeTrackers.get(id)?.recordSpawnedSession(sid);
  } else if (launcher.kind === "cursor") {
    // Hadron picks the chat id, so the chat is known from the first keystroke.
    // The classic cursor-agent opens (and for a new id creates) the chat named
    // by --resume; Grok Build refuses an id it has never seen there ("Couldn't
    // load session") and takes a new one as --session-id — and runs inline
    // (--no-alt-screen) so its transcript stays in the pane's scrollback.
    const chat = randomUUID();
    cmdLine += launcherDialect(launcher.argv) === "grok" ? ` --no-alt-screen --session-id ${chat}` : ` --resume ${chat}`;
    runtimeTrackers.get(id)?.recordSpawnedSession(chat);
  } else if (launcher.kind === "codex") {
    // The model and effort a handoff picked (POST /handoff {model, effort}),
    // validated there and on the record — passed as codex's -m and
    // -c model_reasoning_effort=<level> (codexLaunchFlags: one id shape, an
    // effort the model no longer lists dropped, every drop warned once).
    const flags = codexLaunchFlags(sessions.get(id), id);
    if (flags.length) cmdLine += ` ${shellQuoteArgv(flags)}`;
  } else if (launcher.kind === "pi") {
    // Regular TUI mode draws inline (transcript in the scrollback, no alternate
    // screen); --session-id creates the cwd's session with this id, or opens it.
    const sid = randomUUID();
    cmdLine += ` ${shellQuoteArgv([...PI_LAUNCH_FLAGS, "-e", PI_EXTENSION])} --session-id ${sid}`;
    runtimeTrackers.get(id)?.recordSpawnedSession(sid);
  }
  return cmdLine;
}

// Autostart: type ONLY the enum's launch command into the (detached) pane, then — as a
// SEPARATE literal step — type the task into the prompt. The task is never glued into a
// command string (no `claude "<task>"`), so quotes/newlines/$() in it stay inert data.
function autostartAgent(id, launchCommand, task) {
  const launcher = getLaunchers()[launchCommand];
  if (!launcher) return; // shell → nothing to launch
  if (launchLocks.has(id)) return;
  const session = sessions.get(id);
  if (!session || session.autostartedAt) return; // once per creation
  launchLocks.add(id);
  const tmuxName = tmuxSessionName(id);
  // This creation's own agent: a delete (and a spawn of the same id) while the
  // task waits ends the wait — the old task is never typed into the new agent.
  const current = () => sessions.get(id) === session;
  (async () => {
    try {
      const cmdLine = await launchLine(id, launcher);
      if (!current()) return; // read right before the launch line is typed
      await tmuxAsync(["send-keys", "-t", tmuxName, "--", cmdLine, "Enter"]);
      // An archive + revive (or a delete + spawn) of the id during that await
      // made a new record: this one is never saved over it.
      if (!current()) return;
      const clean = task ? sanitizeForKeystrokes(task) : "";
      let typed = !clean;
      if (clean) {
        // Pending until it is typed (or the operator sends anything): a restart
        // never types it later, `hadron doctor` names it.
        session.autostartPending = true;
        saveAgent(session);
      }
      // A kind-less launcher whose pane turns out to run claude takes claude's
      // guarded path; only a program Hadron cannot recognise is typed into blind.
      const kind = launcher.kind || (clean && await paneRunsClaude(tmuxName, current) ? "claude" : undefined);
      if (clean && isScreenBackend(kind)) {
        // cursor-agent / Pi: never typed blind. Wait for its composer to be on
        // screen and empty (a trust, approval or extension dialog takes Enter as
        // an answer), then paste under the pane lock like the composer does.
        typed = await cursorAutostartTask(id, tmuxName, String(task).trim(), kind, current);
      } else if (clean && kind === "claude") {
        // claude: never typed blind either — a first-run folder-trust or
        // permission dialog takes Enter (and digits) as its answer.
        typed = await claudeAutostartTask(id, tmuxName, clean, current);
      } else if (clean && current()) {
        await new Promise((r) => setTimeout(r, 4000)); // let the agent boot
        if (current()) {
          await tmuxAsync(["send-keys", "-t", tmuxName, "-l", "--", clean]);
          await new Promise((r) => setTimeout(r, 300));
          await tmuxAsync(["send-keys", "-t", tmuxName, "Enter"]);
          typed = true;
        }
      }
      if (typed && current()) {
        delete session.autostartPending;
        session.autostartedAt = new Date().toISOString();
        saveAgent(session);
      }
    } catch (e) {
      console.error(`[autostart] ${id}: ${e.message}`);
    } finally {
      // A delete released the lock already; a spawn of the same id may hold it now.
      if (current()) launchLocks.delete(id);
    }
  })();
}

// Does the pane run claude, by the pane command or the program under it
// (paneProgram)? Asked for up to 10 s while the launch comes up.
async function paneRunsClaude(tmuxName, current) {
  for (let i = 0; i < 10 && current(); i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const cmd = (await tmuxAsync(["display-message", "-p", "-t", tmuxName, "#{pane_current_command}"], { timeout: 2000 })).trim();
      if (isClaudeCmd(cmd)) return true;
      if (await paneProgramOf(tmuxName) === "claude") return true;
    } catch {}
  }
  return false;
}

// The task goes in once cursor-agent's composer is up and empty — up to two
// minutes, so a trust box the operator answers in the terminal still gets it.
// Re-read under the pane lock right before the paste; never ready → said once.
const CURSOR_AUTOSTART_WAIT_MS = Number(process.env.HADRON_CURSOR_AUTOSTART_WAIT_MS) || 120000;
async function cursorAutostartTask(id, tmuxName, task, backend = "cursor", current = () => sessions.has(id)) {
  const shellCheck = paneShellCheck(tmuxName);
  const until = Date.now() + CURSOR_AUTOSTART_WAIT_MS;
  let booted = false;
  while (Date.now() < until && current()) {
    await new Promise((r) => setTimeout(r, 1000));
    const sent = await withPaneLock(id, async () => {
      // Until the pane command leaves the shell, a "→" on screen is not cursor-agent's.
      if (!current() || shellCheck()) return false;
      let snap;
      try { ({ snap } = await readCursorPane(tmuxName, backend)); } catch { return false; }
      booted = true;
      if (snap.state !== null || screenPasteHold(snap, backend)) return false;
      await deliverToPane(tmuxName, task, true, shellCheck);
      return true;
    });
    if (sent) { monitors.get(id)?.wake(); return true; }
  }
  if (current()) autostartNotTyped(id, `${backend === "pi" ? "Pi" : backend === "codex" ? "codex" : "cursor-agent"} ${booted ? "never showed an empty input box" : "did not start"} within ${Math.round(CURSOR_AUTOSTART_WAIT_MS / 1000)} s — the task was not typed; send it from the chat or the terminal`);
}
// A task autostart could not type: once in the log and on `hadron doctor`
// (runtime-only autostartError, until the server restarts).
function autostartNotTyped(id, why) {
  const s = sessions.get(id);
  if (s) s.autostartError = { at: new Date().toISOString(), error: why };
  warnOnce(`autostart:${id}`, `[autostart] ${id}: ${why}`);
}

// claude-kind autostart: the task goes in once claude is the pane's process,
// its ❯ input box is on screen and empty (atClaudePrompt) and no dialog is up
// (claudeDialogHold — a first-run folder-trust box the operator answers in the
// terminal still gets the task afterwards). Re-read under the pane lock right
// before the paste and again before the Enter; never ready → said once.
const CLAUDE_AUTOSTART_WAIT_MS = Number(process.env.HADRON_CLAUDE_AUTOSTART_WAIT_MS) || 120000;
async function claudeAutostartTask(id, tmuxName, task, current = () => sessions.has(id)) {
  const shellCheck = paneShellCheck(tmuxName);
  const until = Date.now() + CLAUDE_AUTOSTART_WAIT_MS;
  let booted = false, dialog = false;
  while (Date.now() < until && current()) {
    await new Promise((r) => setTimeout(r, 1000));
    let sent;
    try {
      sent = await withPaneLock(id, async () => {
        if (!current() || shellCheck()) return false;
        booted = true;
        if (await claudePaneHold(tmuxName)) { dialog = true; return false; }
        if (!(await atClaudePrompt(tmuxName))) return false;
        await deliverToPane(tmuxName, task, true, shellCheck, () => claudeEnterHold(tmuxName, task));
        return true;
      });
    } catch (e) {
      if (!e.pasted) continue; // nothing typed (claude exited, tmux did not answer): asked again
      // Pasted, Enter held (a dialog came up) or lost: never typed a second time.
      if (current()) autostartNotTyped(id, e.enterHeld || e.captureFailed ? `the task ${e.message.replace(/^the text /, "")}` : `the task was pasted but Enter may not have landed (${e.message}) — Primary shows where it is`);
      return false;
    }
    if (sent) { monitors.get(id)?.wake(); return true; }
  }
  if (current()) autostartNotTyped(id, `claude ${!booted ? "did not start" : dialog ? "was showing a dialog (folder trust or a permission?)" : "never showed an empty input box"} within ${Math.round(CLAUDE_AUTOSTART_WAIT_MS / 1000)} s — the task was not typed; send it from the chat or the terminal`);
}

// Stamp Hadron's own port + token onto a freshly created tmux session so the
// bundled `hadron` CLI (bin/hadron.js) running inside it targets THIS server,
// regardless of the agent's cwd or which workspace/port it belongs to. Without
// this an agent on a non-3000 server falls back to :3000 with the wrong token.
//
// tmux does NOT import arbitrary client env into a session when its server is
// already running (the common multi-agent case), so passing `env` to new-session
// is unreliable. We set it explicitly with set-environment, then respawn the
// initial shell so it inherits the values. set-environment (not the global
// update-environment option) keeps it per-session and immune to later browser
// attaches clobbering it. respawn-pane is portable to our tmux >= 3.0 floor
// (the cleaner `new-session -e` is 3.2+).
function applyAgentEnv(tmuxName, cwd) {
  tmux(["set-environment", "-t", tmuxName, "HADRON_PORT", String(PORT)]);
  tmux(["set-environment", "-t", tmuxName, "HADRON_TOKEN", AUTH_TOKEN || ""]);
  tmuxSafe(["respawn-pane", "-k", "-t", tmuxName, "-c", cwd || WORKSPACE]);
}
// argv (optional): the program the respawned pane runs, executed directly.
async function applyAgentEnvAsync(tmuxName, cwd, argv = []) {
  await tmuxAsync(["set-environment", "-t", tmuxName, "HADRON_PORT", String(PORT)]);
  await tmuxAsync(["set-environment", "-t", tmuxName, "HADRON_TOKEN", AUTH_TOKEN || ""]);
  await tmuxSafeAsync(["respawn-pane", "-k", "-t", tmuxName, "-c", cwd || WORKSPACE, ...argv]);
}

// Create a Hadron tmux session with its scrollback capped at TMUX_HISTORY_LINES
// (server/tmux.js). history-limit is read when a pane's grid is allocated and
// never again — the window new-session makes already carries the server's
// default (50000 on prod from ~/.tmux.conf), and respawn-pane keeps the grid.
// So: create the session, set history-limit ON THE SESSION (it is a session
// option: the global value and every other session on the shared server are
// untouched), open the real window under it, then kill the one new-session
// made (`^` = the lowest window index).
// The three steps are one tmux process (a command sequence), so a half-done
// session is never left behind on a timeout between them.
function newSessionArgs(tmuxName, cwd) {
  return ["new-session", "-d", "-s", tmuxName, "-x", "80", "-y", "24", "-c", cwd];
}
function capHistoryArgs(tmuxName, cwd) {
  if (!(TMUX_HISTORY_LINES > 0)) return null;
  return ["set-option", "-t", tmuxName, "history-limit", String(TMUX_HISTORY_LINES), ";",
    "new-window", "-t", tmuxName, "-c", cwd, ";",
    "kill-window", "-t", `${tmuxName}:^`];
}
// A failed cap chain keeps the uncapped window — the session still works — but
// the agent silently has tmux's global limit, so it warns once per agent and
// counts on /api/health.tmux.historyCapFailures (a yellow doctor row).
let historyCapFailures = 0;
function noteCapResult(tmuxName, out) {
  if (out !== null) return;
  historyCapFailures++;
  warnOnce(`tmux-history-cap:${tmuxName}`, `[tmux] scrollback cap not applied to ${tmuxName} — the session keeps tmux's global history-limit (see server.log for the tmux error)`);
}
function createTmuxSession(tmuxName, cwd) {
  tmux(newSessionArgs(tmuxName, cwd));
  const cap = capHistoryArgs(tmuxName, cwd);
  if (cap) noteCapResult(tmuxName, tmuxSafe(cap));
}
async function createTmuxSessionAsync(tmuxName, cwd) {
  await tmuxAsync(newSessionArgs(tmuxName, cwd));
  const cap = capHistoryArgs(tmuxName, cwd);
  if (cap) noteCapResult(tmuxName, await tmuxSafeAsync(cap));
}

// Let tmux size each window to the SMALLEST attached client so no client's view is ever
// clipped on the right. NOTE: never call `tmux resize-window` for this — it permanently flips
// the window to `window-size manual`, freezing it at one width. A window frozen wider than the
// browser's visible area is the cause of right-edge text clipping. Setting `window-size smallest`
// also un-freezes windows already pinned to manual by older versions.
function fitWindowToClients(tmuxName) {
  tmuxSafe(["set-window-option", "-t", tmuxName, "window-size", "smallest"]);
}

// Returns true when it had to CREATE the session — i.e. the pane is a brand-new
// shell (post-crash boot), the one moment auto-resume is allowed to trigger.
// Throws when tmux does not answer: a has-session TIMEOUT is not "no such
// session" — creating on it would stall another TMUX_TIMEOUT_MS and could not
// succeed either (see isTmuxTimeout). Every caller catches and degrades.
function ensureTmuxSession(sessionId, cwd) {
  const tmuxName = tmuxSessionName(sessionId);
  let created = false;
  try {
    tmux(["has-session", "-t", tmuxName]);
  } catch (e) {
    if (isTmuxTimeout(e)) throw e;
    createTmuxSession(tmuxName, cwd || WORKSPACE);
    applyAgentEnv(tmuxName, cwd || WORKSPACE);
    created = true;
  }
  fitWindowToClients(tmuxName);
  return created;
}

// The terminal-connect path's twin: same contract, but the event loop keeps
// serving while tmux answers (or does not). A tmux server that is paging
// (prod 2026-10-05: 5.6 GB RSS, 1.2 GB swap) stalls has-session for seconds —
// synchronous, that froze every other terminal and API call for the duration;
// uncaught, the second stall (new-session) crashed the server, twice in 18 s.
async function ensureTmuxSessionByName(tmuxName, cwd) {
  let created = false;
  try {
    await tmuxAsync(["has-session", "-t", tmuxName]);
  } catch (e) {
    if (isTmuxTimeout(e)) throw e;
    await createTmuxSessionAsync(tmuxName, cwd || WORKSPACE);
    await applyAgentEnvAsync(tmuxName, cwd || WORKSPACE);
    created = true;
  }
  await tmuxSafeAsync(["set-window-option", "-t", tmuxName, "window-size", "smallest"]); // fitWindowToClients
  return created;
}

// Sub-sessions of an agent: shell tabs (`sh<N>`, client/terminal.js) and editor
// panes (`vim-<ts>`, client/markdown.js) live in their own tmux sessions named
// hadron-<ws>-<id>-<sub>. Every place that maps a tmux name back to an agent id
// first tries the full suffix as an id (ids are slugified names, so "Foo vim 3"
// is a real agent foo-vim-3) and only then strips this suffix. The terminal WS
// refuses any other `?shell=` — an arbitrary name would attach agent foo to
// hadron-<ws>-foo-<name>, i.e. another agent's own session when that agent's id
// happens to be foo-<name>.
const SUB_SESSION_SUFFIX_RE = /-(sh\d+|vim-\d+)$/;
const SHELL_NAME_RE = /^(sh\d+|vim-\d+)$/;
// C0 controls, DEL and C1 controls: refused in a pinned or edited file name.
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
// tmux-name suffix → agent id: the full suffix if that is a known agent (live
// or archived on disk — an archived "foo-vim-3" whose session outlived the
// archive must adopt as itself, not as foo), else with the suffix stripped.
// True when `id` is an agent of its own — live, or archived with its record on
// disk — so hadron-<ws>-<id> is that agent's session, never another's tab.
function agentIdTaken(id) {
  return sessions.has(id) || (isValidId(id) && !!loadAgent(id));
}
function agentIdFromSuffix(suffix) {
  return sessions.has(suffix) || (isValidId(suffix) && loadAgent(suffix)) ? suffix : suffix.replace(SUB_SESSION_SUFFIX_RE, "");
}

function killTmuxSession(sessionId) {
  const tmuxName = tmuxSessionName(sessionId);
  tmuxSafe(["kill-session", "-t", tmuxName]);
  // Shell tabs (hadron-<ws>-<id>-sh1) and editor sessions (-vim-N) are
  // separate tmux sessions. Leaving them alive after an archive made the next
  // boot list them as orphans of an agent that no longer exists, and adopting
  // one resurrected the agent.
  // Never touch a session that belongs to another agent whose id happens to
  // end in -shN / -vim-N (ids are slugified names, so "Foo sh1" → foo-sh1).
  const output = tmuxSafe(["ls", "-F", "#{session_name}"]) || "";
  for (const name of output.trim().split("\n")) {
    if (!name.startsWith(`${tmuxName}-`) || !SUB_SESSION_SUFFIX_RE.test(name)) continue;
    const asId = name.slice(TMUX_PREFIX.length + 1);
    if (sessions.has(asId) || loadAgent(asId)) continue;
    tmuxSafe(["kill-session", "-t", name]);
  }
}

function tmuxSessionHasProcesses(sessionName) {
  try {
    const panes = tmux(["list-panes", "-t", sessionName, "-F", "#{pane_pid}"]).trim().split("\n");
    for (const pid of panes) {
      if (!pid) continue;
      try {
        const children = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000, killSignal: "SIGKILL" }).trim();
        if (children) return true;
      } catch {}
    }
  } catch {}
  return false;
}

const pendingOrphans = [];

function detectOrphanedTmuxSessions() {
  try {
    const output = tmuxSafe(["ls", "-F", "#{session_name}"]) || "";
    const tmuxSessions = output.trim().split("\n").filter(Boolean);
    const knownIds = new Set([...sessions.keys()]);
    pendingOrphans.length = 0;
    for (const name of tmuxSessions) {
      if (!name.startsWith(`${TMUX_PREFIX}-`)) continue;
      const suffix = name.slice(TMUX_PREFIX.length + 1);
      // A known agent's own session first — an id can end in -shN/-vim-N
      // ("Foo sh1" → foo-sh1) and must not be read as a shell tab of foo.
      if (knownIds.has(suffix)) continue;
      const owner = suffix.replace(SUB_SESSION_SUFFIX_RE, "");
      if (owner !== suffix) {
        if (knownIds.has(owner)) {
          // Auto-kill orphaned vim sessions for known agents (editor leftovers)
          if (/vim-\d+$/.test(suffix)) {
            tmuxSafe(["kill-session", "-t", name]);
            console.log(`[cleanup] killed orphan vim session: ${name}`);
          }
          continue;
        }
      }
      const hasProcs = tmuxSessionHasProcesses(name);
      pendingOrphans.push({ tmuxSession: name, agentId: suffix, hasRunningProcesses: hasProcs });
    }
    if (pendingOrphans.length > 0) {
      console.log(`Found ${pendingOrphans.length} orphaned tmux session(s) — waiting for user decision`);
    }
  } catch {}
}

function ensureDefaults() {
  for (const s of sessions.values()) {
    if (!s.group) {
      s.group = "Workers";
      saveAgent(s);
    }
  }
}

// ═══ REST API ═══

// Ops visibility: live pty count is the early-warning signal for the macOS
// ptmx-exhaustion incident class (system cap 511 — the user finds out from
// iTerm failing to open unless we surface it first).
// Provenance (version/commit/dirty/managedBy…) is captured once at boot so a
// service still running last week's code says so — `hadron version` and
// `hadron doctor` compare it against the working tree.
let PROVENANCE = null;
app.get("/api/health", (req, res) => {
  res.json({ ok: true, pid: process.pid, livePtys: livePtys.size, earlyInputDropped, liveSessions: sessions.size, wsClients: wss.clients.size, ...(heartbeat ? heartbeat.status() : {}), ...(PROVENANCE || {}), tmux: tmuxReport(), guard: { uncaught: crashGuard.uncaught, unhandledRejections: crashGuard.unhandledRejections, lastAt: crashGuard.lastAt } });
});

// Token-gated like every /api GET outside OPEN_API_GETS (requireAuth); the
// routes that also serve the open session list check tokenPresent themselves.
// /api/doctor returns per-agent operational internals. The response carries
// NO session ids and NO tokens — only names, cwd, pane command, and derived findings.
function tokenPresent(req) {
  return realTokenOk(req) || cookieOk(req);
}

// Checkpoint durability threshold: a healthy live agent's checkpoint is rewritten
// every RUNTIME_SAVE_INTERVAL_MS at most; add two state-detector polls (1s each)
// and 5s slack. Older than this = the durable write is not keeping up (or never
// happened) — a reboot right now would lose the session.
const RUNTIME_SAVE_INTERVAL_MS = 30000; // checkpoint save throttle (see saveRuntimeCheckpoint)
const STATE_POLL_MS = POLL_INTERVAL_MS;
const CHECKPOINT_PERSIST_THRESHOLD_MS = RUNTIME_SAVE_INTERVAL_MS + 2 * STATE_POLL_MS + 5000;
// A generation value that can never equal a real boot id (those are `boot-*`).
// Doctor evaluates decideResume against this to SIMULATE the next boot, so the
// per-boot "already attempted this boot" guard cannot mask a checkpoint that a
// real reboot would refuse (e.g. "attempts exhausted"). See the cross-check.
const DOCTOR_SIM_GENERATION = `doctor-sim-reboot-${randomUUID()}`;
// Untrusted on-disk checkpoint strings. Doctor is a read-only safety report over
// exactly the kind of corrupted/old checkpoint that could carry an arbitrary
// value — even a session id or token — in one of these fields. It must never
// echo a raw checkpoint string into its payload, the CLI, or a refusal message,
// so every free-string checkpoint field is allowlisted to its known set here;
// anything else collapses to the literal "invalid" (which also keeps such a
// checkpoint out of the "green" verdict — "invalid" is below every resume policy).
const CONFIDENCE_VALUES = new Set(["authoritative", "correlated", "ambiguous", "manual", "registry", "hook"]);
const RUNTIME_VALUES = new Set(["claude", "cursor", "pi", "codex", "shell"]);
const RESTORE_STATES = new Set(["started", "ready", "failed"]);
const allowlist = (set) => (v) => (v == null || v === "" ? null : set.has(v) ? v : "invalid");
const safeConfidence = allowlist(CONFIDENCE_VALUES);
const safeRuntime = allowlist(RUNTIME_VALUES);
const safeRestoreState = allowlist(RESTORE_STATES);
// A claude version string from a registry record (untrusted file under HOME):
// only a plain dotted version survives, never free text.
const safeVersion = (v) => (typeof v === "string" && /^\d{1,5}\.\d{1,5}\.\d{1,6}([-.][0-9A-Za-z.]{1,20})?$/.test(v) ? v : null);
const safeRegistryStatus = allowlist(REGISTRY_STATUSES);
// Untrusted on-disk timestamp strings. A corrupted checkpoint could place a
// token in one, or a materially-future value that defeats every "is it fresh /
// durable?" check (now - future < 0 passes both the durability threshold and
// decideResume's staleness). Parse, reject the unparseable AND anything more
// than a clock-skew tolerance into the future, and return a NORMALIZED ISO
// string (never the raw input) or null. Doctor uses this for both the emitted
// fields (no leak) and the freshness decisions (no future-timestamp bypass).
const CLOCK_SKEW_MS = 5 * 60 * 1000;
function safeTimestamp(v, now) {
  if (v == null || v === "") return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return null;
  if (t > (now ?? Date.now()) + CLOCK_SKEW_MS) return null; // materially future — corrupt or clock-skewed
  return new Date(t).toISOString();
}

function tmuxSessionPathEnv(tmuxName) {
  // What a FRESH shell in this pane starts with (a shell rc file can rewrite it
  // afterwards — the CLI label says so). Never types into the pane. tmux does
  // not track PATH in the per-SESSION environment (show-environment -t returns
  // "unknown variable"), so a new pane inherits it from the server's GLOBAL
  // environment — check the session override first, then fall back to global.
  for (const args of [["show-environment", "-t", tmuxName, "PATH"], ["show-environment", "-g", "PATH"]]) {
    const out = tmuxSafe(args);
    if (out) { const m = out.match(/^PATH=(.*)$/m); if (m) return m[1]; }
  }
  return null;
}
function resolveClaudeInPath(pathStr) {
  if (!pathStr) return null;
  for (const dir of pathStr.split(":")) {
    if (!dir) continue;
    for (const name of ["claude", "claude.exe"]) {
      const full = join(dir, name);
      try { const st = statSync(full); if (st.isFile() && (st.mode & 0o111)) return full; } catch {}
    }
  }
  return null;
}

// A cursor (or Pi) agent's row: no resume to promise (n/a), yellow when Hadron
// cannot see it — the pane runs node with no cursor-agent / pi under it, or the
// program shows a screen the reader does not know (state held meanwhile).
function screenBackendNames(session) {
  if (session.backend === "codex") return { label: "codex agent", program: "codex", runtime: "codex", chat: "session", path: CODEX_PATH, builtin: "codex", resume: "`codex resume` would find nothing" };
  return session.backend === "pi"
    ? { label: "Pi agent", program: "pi", runtime: "pi", chat: "session", path: PI_PATH, builtin: "pi", resume: "`pi --session-id` would start an empty session" }
    : { label: "cursor agent", program: "cursor-agent", runtime: "cursor", chat: "chat", path: CURSOR_AGENT_PATH, builtin: "cursor", resume: null };
}
function classifyCursorHealth(session, now) {
  const rt = session.runtime || {};
  const n = screenBackendNames(session);
  if (session.cursorProc === false) return { level: "yellow", message: `${n.label} — the pane runs node but no ${n.program} process was found under it; state is not tracked` };
  const since = session.cursorUnknownSince ? Date.parse(session.cursorUnknownSince) : NaN;
  if (session.cursorProc && since && now - since >= CURSOR_UNKNOWN_POLLS * POLL_INTERVAL_MS) {
    return { level: "yellow", message: `${n.label} — ${n.program} shows a screen Hadron cannot read (since ${session.cursorUnknownSince}); state is held and nothing is typed into it` };
  }
  if (session.backend === "pi" && session.cursorProc) {
    const mm = session.piEventMismatch;
    if (mm) return { level: "yellow", message: `${n.label} — the screen reads ${mm.screen} but Pi's own events say ${mm.events} (since ${mm.since}); the screen wins — a newer Pi may draw differently` };
    if (session.piEventsMissing) return { level: "yellow", message: `${n.label} — no events from Hadron's Pi extension during a turn (Pi started without \`-e ${PI_EXTENSION}\`, or it cannot reach the server); state comes from the screen alone` };
    // Events arrive (the extension runs) but it never polls for commands: an
    // older copy of the extension, or polls refused — messages go by paste.
    // Not in the first 15 s after a restart: the extension is in its backoff.
    if (process.uptime() > 15 && session.piEvent && now - session.piEvent.at < 10 * 60 * 1000 && !piControl.connected(session.id) && now - piControl.lastPollAt(session.id) > PI_CONTROL_GAP_MS * 2) {
      return { level: "yellow", message: `${n.label} — Hadron's Pi extension sends events but its control channel is not connected (restart Pi to load the current \`${PI_EXTENSION}\`); messages go by paste, stop and model switches are terminal-only` };
    }
  }
  if (!n.path && session.launchCommand === n.builtin) return { level: "yellow", message: `${n.label} — ${n.program} was not found on PATH or in ~/.local/bin when the server started` };
  if (!session.cursorProc) {
    if (safeTimestamp(rt.cleanExitAt, now)) return { level: "na", message: `${n.label} — exited cleanly` };
    if (rt.desiredRuntime === n.runtime) return { level: "yellow", message: `${n.label} — ${n.program} gone, no clean exit recorded` };
    return { level: "na", message: `${n.label} — ${n.program} not running` };
  }
  if (rt.observedRuntime !== n.runtime) return { level: "red", message: `${n.label} — running but untracked: Hadron has not recognised ${n.program} in this pane yet (auto-resume off)` };
  const persistedIso = safeTimestamp(rt.lastPersistedAt, now);
  const persisted = persistedIso ? Date.parse(persistedIso) : NaN;
  if (!persisted || now - persisted > CHECKPOINT_PERSIST_THRESHOLD_MS) {
    return { level: "red", message: `${n.label} — checkpoint not persisted — no durable write within threshold (a reboot would lose it)` };
  }
  if (!rt.sessionId) {
    return isCursorCwdShared(session.id)
      ? { level: "red", message: `${n.label} — no ${n.chat} id: another agent works in this folder, so its ${n.chat} cannot be told apart — relaunch it through Hadron` }
      : { level: "yellow", message: `${n.label} — no ${n.chat} id yet: ${n.program} was not launched by Hadron; the ${n.chat} is taken from the folder once it records a turn` };
  }
  if (rt.restoreAttempt && rt.restoreAttempt.state === "failed") return { level: "red", message: `${n.label} — last resume failed — ${n.program} did not come up` };
  const store = screenStoreFor(session);
  if (session.cwd && UUID_RE.test(String(rt.sessionId)) && !store.meta(session.cwd, rt.sessionId)) {
    const pinned = PINNED_CONFIDENCE.has(rt.confidence);
    if (pinned && !rt.transcriptSeen) return { level: "yellow", message: `${n.label} — ${n.chat} id known (${safeConfidence(rt.confidence)}), not resumable yet — ${n.program} has not created the ${n.chat} under ${store.where(session.cwd)} (${session.backend === "pi" ? "nothing sent yet, or the pane sets PI_CODING_AGENT_DIR differently?" : session.backend === "codex" ? "nothing sent yet, or the pane sets CODEX_HOME differently?" : "folder trust or sign-in pending?"})` };
    return { level: "red", message: `${n.label} — checkpoint ${n.chat} missing under ${store.where(session.cwd)} — ${n.resume || `\`cursor-agent --resume\` ${store.dialect === "grok" ? "would refuse it" : "would start an empty chat"}`}` };
  }
  return { level: "green", message: `${n.label} — resumes as ${safeConfidence(rt.confidence) || "ambiguous"}` };
}

// The classifier — the row-classification table from the reliability plan. Order
// matters: earlier rows win. decideResume() is only a cross-check on green rows.
function classifyAgentHealth(session, { paneExists, paneCmd, cwdShared, now, registry = null, oldClaude = null, tmuxless = null }) {
  const rt = session.runtime || {};
  if (!paneExists) return { level: "red", message: "no pane — tmux session missing" };
  const bf = session.backendFollowError;
  if (bf) return { level: "yellow", message: `the pane switched ${bf.from} → ${bf.to} and the agent followed, but its record could not be saved (${bf.error}) — after a restart it reads as ${bf.from} again` };
  // A resume held for an unreadable config.json (holdResumeForConfig): the
  // conversation is not running and nothing else would say why.
  if (rt.resumeHeld && rt.resumeHeld.generation === BOOT.id) {
    // Worded from the config as it reads now: the row changes once the file is fixed.
    if (workspaceConfigProblem()) return { level: "red", message: `resume held: its launcher "${safeLauncherName(session.launchCommand) || "?"}" is defined in .hadron/config.json, which does not parse — it resumes by itself once the file parses (if nobody uses the pane meanwhile)` };
    if (resumeHolds.get(session.id)?.inMode) return { level: "yellow", message: `resume held: .hadron/config.json parses again, but ${PANE_IN_MODE} — the resume goes in once it leaves copy mode (if nobody used the pane meanwhile)` };
    return { level: "yellow", message: "resume held: .hadron/config.json parses again — the resume goes into the pane within seconds if nobody used it" };
  }
  // A resume's resumeCommand that was kept back (logResumeResult): shown
  // whatever runs in the pane — claude may still be up with the line never
  // typed. Cleared by the next successful send, the next resume attempt, or a
  // key the operator types in the agent's terminal.
  const rr = session.resumeRefused;
  if (rr && rr.what === "resumeCommand") return { level: "yellow", message: `resumeCommand was not sent — ${rr.why}` };
  // A resume that was dropped or refused (resumeRefusedFor): the pane is at a
  // shell, the conversation is not running, and only this says why.
  if (rr && isShellCmd((paneCmd || "").trim())) {
    if (rr.what === "resume") return { level: "yellow", message: `the resume was not sent — ${rr.why}` };
    return { level: "yellow", message: `resume was held and not sent — ${rr.why}` };
  }
  if (isScreenBackend(session.backend)) return classifyCursorHealth(session, now);
  const looksClaude = /^claude/i.test((paneCmd || "").trim());
  if (looksClaude) {
    if (rt.observedRuntime !== "claude") {
      return { level: "red", message: "running but untracked — pane looks like claude, Hadron never recognised it (auto-resume off)" };
    }
    // safeTimestamp rejects unparseable AND materially-future values, so a
    // corrupt/future lastPersistedAt cannot make `now - persisted` negative and
    // silently pass the durability threshold.
    const persistedIso = safeTimestamp(rt.lastPersistedAt, now);
    const persisted = persistedIso ? Date.parse(persistedIso) : NaN;
    if (!persisted || now - persisted > CHECKPOINT_PERSIST_THRESHOLD_MS) {
      return { level: "red", message: "checkpoint not persisted — no durable write within threshold (a reboot would lose it)" };
    }
    if (!rt.sessionId) {
      // The registry is the deterministic source; say why it did not answer
      // before blaming the scrape (which is only the fallback).
      // A tmux-less record for the pane's own claude is a KNOWN reason: that
      // claude predates the tmux field. Say so, with the version and the fix,
      // instead of "too old?".
      const oldVer = oldClaude && oldClaude.version ? safeVersion(oldClaude.version) : null;
      // Five "none" stories: the pane's own claude has a tmux-less record
      // (definite); old claudes under OTHER panes of this server exist (the
      // header contradicts a bare "no record", so say both); the pane list
      // could not be read, so the tmux-less records could not be placed;
      // tmux-less records exist but none is under any pane (a claude deeper
      // than the ancestry walk — a wrapper launcher — lands there, so it may
      // still be this pane's); no record at all. The pane IS claude here
      // (regHit is only computed for claude panes).
      const tl = tmuxless || { oldClaude: 0, notUnderPane: 0, panesKnown: true };
      const n = (k) => `${k} record${k === 1 ? "" : "s"}`;
      const none = oldClaude
        ? `claude ${oldVer || "(version unknown)"} under this pane writes its session registry record without the tmux field — upgrade claude (${REGISTRY_TMUX_SINCE} verified) and restart the agent, or \`hadron adopt\` now`
        : tl.panesKnown === false && tl.oldClaude + tl.notUnderPane > 0
          ? `claude's session registry has no record naming this pane; ${n(tl.oldClaude + tl.notUnderPane)} in it lack${tl.oldClaude + tl.notUnderPane === 1 ? "s" : ""} the tmux field — an old claude or a claude outside tmux (the pane list could not be read), none was found under this pane's process`
          : tl.oldClaude > 0
            ? `claude's session registry has no record naming this pane; ${n(tl.oldClaude)} in it lack${tl.oldClaude === 1 ? "s" : ""} the tmux field — an old claude (upgrade to ${REGISTRY_TMUX_SINCE}+), though none was found under this pane's process`
            : tl.notUnderPane > 0
              ? `claude's session registry has no record naming this pane; ${n(tl.notUnderPane)} in it lack${tl.notUnderPane === 1 ? "s" : ""} the tmux field but none is under a pane of this tmux server — if this agent's claude was launched through a wrapper, it may be one of them`
              : "claude's session registry has no record for this pane (a claude launched before the registry existed)";
      const reg = { none, stale: "claude's session registry names this pane only for exited processes", ambiguous: "claude's session registry has two live claudes for this pane", unavailable: "claude's session registry is unavailable", unverified: "claude's session registry names this pane but the pid's start time is not checkable here — the tracker takes it at scrape grade on its next poll" }[registry] || "claude's session registry was not consulted";
      return cwdShared
        ? { level: "red", message: `no session id (${reg}; shared cwd cannot be scraped — run \`hadron adopt <agent> --session-id <uuid>\`, or relaunch through Hadron)` }
        : { level: "red", message: `no session id (${reg}; scrape found nothing — run \`hadron adopt <agent> --session-id <uuid>\` if you know it)` };
    }
    if (rt.restoreAttempt && rt.restoreAttempt.state === "failed") {
      return { level: "red", message: "last resume failed — claude TUI did not come up" };
    }
    // An id whose transcript is gone from the current cwd's project dir would
    // fail `claude --resume`, whatever its confidence — identity (who chose the
    // id) and resumability (is the file there) are separate questions, and
    // performResume refuses the same way. A correlated id is dropped by the
    // tracker within 5 min and re-scraped; a pinned one is kept (the file
    // appears once claude writes the first turn, or it was deleted).
    if (session.cwd && UUID_RE.test(String(rt.sessionId)) && !sessionFileExists(session.cwd, rt.sessionId)) {
      const pinned = PINNED_CONFIDENCE.has(rt.confidence);
      // A pinned id whose file was never seen is a fresh conversation claude
      // has not written yet (every Hadron spawn passes through this for a few
      // seconds; a prompt-less one until the first turn): yellow, not a false
      // alarm. Seen before and gone now → red, identity kept, not resumable.
      if ((pinned && !rt.transcriptSeen) || rt.transcriptSeen === false) return { level: "yellow", message: `identity known (${safeConfidence(rt.confidence)}), not resumable yet — claude has not written the transcript under ${claudeProjectDir(session.cwd)} (first turn pending); if it never appears, re-adopt` };
      return { level: "red", message: `checkpoint transcript missing under ${claudeProjectDir(session.cwd)} — \`claude --resume\` would fail; ${pinned ? `the ${safeConfidence(rt.confidence)} id is kept (its transcript existed before): re-adopt or relaunch` : "the tracker drops the id at its next check, then re-scrapes (or run `hadron adopt <agent> --session-id <uuid>`)"}` };
    }
    return { level: "green", message: `resumes as ${safeConfidence(rt.confidence) || "ambiguous"}` };
  }
  // pane is a bare shell (or some other non-claude command)
  // safeTimestamp gates the clean-exit tombstone too: a corrupt token (or a
  // materially-future value) in cleanExitAt must not be trusted as a genuine
  // clean exit and silently downgrade a "claude gone" agent to n/a.
  if (safeTimestamp(rt.cleanExitAt, now)) return { level: "na", message: "exited cleanly" };
  if (rt.desiredRuntime === "claude") return { level: "yellow", message: "claude gone, no clean exit recorded" };
  return { level: "na", message: "not a claude session" };
}

// GET but AUTHENTICATED (like /api/doctor): subscription usage is account
// information. Two read-only sources (server/quota.js): claude's statusline
// receipt and codex's newest rollout. Cached briefly — every open tab polls it.
const QUOTA_CACHE_MS = 10_000;
let quotaCache = null;
app.get("/api/quota", (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const now = Date.now();
  if (!quotaCache || now - quotaCache.readAt > QUOTA_CACHE_MS) {
    let body;
    try {
      body = readQuota({ now });
      // Silent-failure rule: a skipped source file is a gauge that quietly vanished — say so once per file.
      for (const pr of body.sourceProblems) warnOnce(`quota-source:${pr.file}`, `[quota] ${pr.file} skipped: ${pr.error} — \`hadron doctor\` has the row`);
      // …and an ignored optional field (detail/level out of contract) is a note on a source that IS shown — once per file + note.
      for (const v of body.sources) for (const n of v.notes || []) warnOnce(`quota-source-field:${v.name}:${n}`, `[quota] hadron-quota.d/${v.name}.json: ${n} (the file is still read) — \`hadron doctor\` has the note`);
    } catch (e) { body = { claude: null, codex: null, sources: [], sourceProblems: [], at: new Date(now).toISOString(), error: "quota sources unreadable" }; warnOnce("quota-read", `[quota] sources unreadable: ${e.message}`); }
    quotaCache = { readAt: now, body };
  }
  res.json(quotaCache.body);
});

app.get("/api/doctor", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  ensureDefaults();
  const now = Date.now();
  const live = [...sessions.values()].filter((s) => !s.archived);

  const registrySnapshot = readRegistry();
  // Request-scoped memo for the tmux-less process-tree match: on macOS every
  // identity/parent step is a `ps` spawn, and N red agents would otherwise
  // re-walk the same records N times inside the CLI's 8 s budget.
  const identMemo = new Map(), parentMemo = new Map();
  const identity = (pid) => { if (!identMemo.has(pid)) identMemo.set(pid, processIdentity(pid)); return identMemo.get(pid); };
  const parent = (pid) => { if (!parentMemo.has(pid)) parentMemo.set(pid, parentPid(pid)); return parentMemo.get(pid); };
  // Tmux-less records sorted once per request: only the ones whose live claude
  // sits under a pane of THIS tmux server are old claudes to upgrade; a live
  // claude outside tmux (desktop app, plain terminal) never writes the field
  // and is not a finding (Mac fleet 2026-09-29: 5 of 6 tmux-less records).
  // A failed pane list must not turn "upgrade claude" into "not under a
  // pane" quietly (silent-failure rule): classifyTmuxless gets null, reports
  // panesKnown=false, and the header says the list was unavailable.
  // Test-only: HADRON_TEST_DOCTOR_PANE_LIST_FAIL reproduces the unreadable
  // pane list without breaking the private tmux server the fixture runs on.
  const paneList = registrySnapshot.tmuxless.length ? (process.env.HADRON_TEST_DOCTOR_PANE_LIST_FAIL ? null : tmuxSafe(["list-panes", "-a", "-F", "#{pane_pid}"])) : "";
  if (paneList === null) warnOnce("doctor-pane-list", "[doctor] tmux list-panes failed — tmux-less registry records cannot be placed under a pane; the header says so instead of sorting them");
  const panePids = paneList === null ? null : new Set(paneList.split("\n").map(Number).filter((n) => Number.isInteger(n) && n > 0));
  const tmuxless = classifyTmuxless({ registry: registrySnapshot, panePids, identity, parent });
  const agents = live.map((session) => {
    const tmuxName = tmuxSessionName(session.id);
    const paneExists = tmuxSafe(["has-session", "-t", tmuxName]) !== null;
    const paneCmd = paneExists ? (tmuxSafe(["display-message", "-t", tmuxName, "-p", "#{pane_current_command}"]) || "").trim() : null;
    const paneCurrentPath = paneExists ? (tmuxSafe(["display-message", "-t", tmuxName, "-p", "#{pane_current_path}"]) || null) : null;
    // Same predicate the tracker uses to refuse scraping — doctor must never
    // disagree with the code that actually decides.
    const cwdShared = isCwdShared(session.id);
    const pathEnv = paneExists ? tmuxSessionPathEnv(tmuxName) : null;
    // Fresh registry lookup for claude panes (the same function the tracker
    // uses), so the row says what the registry knows NOW, not at the last poll.
    const regHit = paneExists && /^claude/i.test((paneCmd || "").trim()) ? registryLookupFor(session.id, registrySnapshot)() : null;
    const registry = regHit ? regHit.status : null;
    // No record by pane target: is there one for the pane's claude PROCESS that
    // merely lacks the tmux field (old claude)? Diagnosis only (see
    // findTmuxlessRecordFor) — the row still reads registry=none.
    // Only rows that would actually be red for "no session id" pay for it.
    const rt = session.runtime || {};
    const panePid = registry === "none" && !rt.sessionId && registrySnapshot.tmuxless.length ? Number(tmuxSafe(["display-message", "-t", tmuxName, "-p", "#{pane_pid}"])) : null;
    const oldClaude = panePid ? findTmuxlessRecordFor({ panePid, registry: registrySnapshot, identity, parent }) : null;
    // The row's checkpoint id vs what the registry says NOW: false for the
    // ≤30 s window before the tracker reconciles a /clear (or before it
    // settles after a restart) — otherwise "matched" next to a stale id reads
    // like agreement. Booleans only; never the ids.
    const registryAgrees = regHit && (regHit.status === "matched" || regHit.status === "unverified") ? regHit.sessionId === rt.sessionId : null;
    const finding = classifyAgentHealth(session, { paneExists, paneCmd, cwdShared, now, registry, oldClaude, tmuxless: { oldClaude: tmuxless.oldClaude.length, notUnderPane: tmuxless.notUnderPane, panesKnown: tmuxless.panesKnown } });
    // Cross-check: a green row MUST also satisfy decideResume — it is the code
    // that actually fires on reboot. Doctor asks "if the machine reboots NOW,
    // does this come back?", so it evaluates decideResume against a SIMULATED
    // NEXT boot (DOCTOR_SIM_GENERATION, guaranteed ≠ any real boot id), never
    // the current one. That is the whole point: passing BOOT.id would let an
    // agent that already resumed this boot (restoreAttempt.generation === BOOT.id)
    // short-circuit on the per-boot "already attempted this boot" guard and mask
    // a checkpoint that, after a real reboot (new generation), would be refused
    // as "attempts exhausted" — reporting green for an agent that would NOT come
    // back. Under the simulated next boot that guard is unreachable, so ANY
    // refusal is a genuine post-reboot failure (malformed id, confidence below
    // policy, stale lastObservedAt, attempts exhausted): demote green → red so
    // the row and the CLI exit code tell the truth. These states are reachable
    // from a corrupted/old on-disk checkpoint loaded on restart — the live
    // scrape/spawn paths never produce them.
    if (finding.level === "green") {
      // Pass sanitized fields so decideResume can neither echo a raw
      // (id/token-bearing) confidence in its reason nor treat a materially-future
      // lastObservedAt as fresh (which would report green indefinitely).
      const d = decideResume({
        ...rt,
        confidence: safeConfidence(rt.confidence) ?? undefined,
        lastObservedAt: safeTimestamp(rt.lastObservedAt, now) ?? undefined,
      }, { generation: DOCTOR_SIM_GENERATION, runtimeName: isScreenBackend(session.backend) ? session.backend : "claude" });
      if (!d.resume) {
        finding.level = "red";
        finding.message = `would not resume — ${d.reason}`;
      } else if (transcriptPreviewStatus(session) === "unreadable") {
        finding.message += " · transcript file unreadable (no last-reply preview)";
      }
    }
    // A placeholder written over an unreadable record (agent-store loadAgents):
    // the agent is back but its name/task/artifacts/notes are gone. Never a
    // silent green — at least yellow, with the quarantined file named.
    // The chat view's picture of this agent is a floor when records were
    // skipped or tool results found no owner (silent-failure rule).
    const cc = conversationCaches.get(session.id);
    if (cc && (cc.conv.skipped || (cc.conv.orphanResults && !cc.conv.evicted && !cc.conv.headCut))) {
      const parts = [];
      if (cc.conv.skipped) parts.push(`${cc.conv.skipped} transcript record(s) over ${MAX_LINE >> 20} MB skipped`);
      if (cc.conv.orphanResults && !cc.conv.evicted && !cc.conv.headCut) parts.push(`${cc.conv.orphanResults} tool result(s) unpaired`);
      finding.message += ` · chat view is a floor: ${parts.join(", ")}`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    // A "Needs input" screen the chat view could not read (dialog parser miss):
    // the card said "answer it in the terminal" — yellow, so the miss is seen.
    if (session.handoffQueued?.error) {
      finding.message += ` · queued handoff not made: ${session.handoffQueued.error}`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    const hbusy = handoffBusyFor(session);
    if (hbusy) {
      finding.message += ` · queued handoff waiting ${Math.round(hbusy.ms / 1000)} s — ${hbusy.reason}`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (session.handoff?.error) {
      finding.message += ` · handoff not delivered: ${session.handoff.error}`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    // Blocked on the subscription's usage limit: the timed send after the reset
    // needs claude's statusline receipt — without it messages wait for good
    // (silent-failure rule); and a due send held for long is said.
    if (usageLimitBlock(session) && session.usageWindow && builtinClaude(session) && !existsSync(quotaReceiptPath())) {
      finding.message += " · waiting on a usage limit, and no quota receipt exists — queued messages are not sent at the reset (`hadron quota --install` installs the statusline sink)";
      if (finding.level !== "red") finding.level = "yellow";
    }
    // …and with a receipt that gives no reset for this block (no used-up window
    // of the kind the head names with a reset still to come) nothing is sent either.
    else if (usageLimitBlock(session) && session.usageArmed && !session.usageResetAt) {
      finding.message += " · waiting on a usage limit, but claude's quota receipt gives no reset time for it (no used-up window with a reset to come) — queued messages are not sent at the reset";
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (usageLimitBlock(session) && session.usageHold) {
      const due = usageDueAt(session, undefined, currentConversationId(session));
      if (due !== null && Date.now() - due > USAGE_HOLD_WARN_MS) {
        finding.message += ` · the usage limit has reset but the queued message is still held — ${session.usageHold.reason}`;
        if (finding.level !== "red") finding.level = "yellow";
      }
    }
    // The timed send gave up on this reset: queued messages wait for claude's prompt.
    const usageW = usageLimitBlock(session) ? usageWire(session, Date.now(), currentConversationId(session)) : undefined;
    if (usageW?.gaveUp) {
      finding.message += ` · nothing more is sent after the usage-limit reset — ${usageW.stopReason || "no attempt left"}; queued messages go when claude is back at its prompt`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (session.outboxCaptureFails) {
      finding.message += ` · the pane could not be captured ${session.outboxCaptureFails}× in a row — queued chat messages are held until it can (tmux busy? see the tmux row)`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (session.runWatchFails) {
      finding.message += ` · ▷ Run: a run tab's watcher was not running ${session.runWatchFails}× (perl missing, or the pipe closed) — Run refused or opened another tab`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (session.outboxHold?.warned && Date.now() - session.outboxHold.lastAt < 10000) {
      finding.message += ` · a queued chat message has been held since ${new Date(session.outboxHold.since).toISOString()} — ${session.outboxHold.reason} (answer it in the terminal; if no dialog is up, the screen reader misreads this pane)`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (session.autostartError) {
      finding.message += ` · autostart: ${session.autostartError.error}`;
      if (finding.level !== "red") finding.level = "yellow";
    } else if (session.autostartPending && !launchLocks.has(session.id)) {
      // Persisted: an autostart task that was never typed (a restart since, or
      // the wait ended) — Hadron never types it later; nothing sent since either.
      finding.message += " · autostart: the agent's task was never typed into it — send it from the chat or the terminal";
      if (finding.level !== "red") finding.level = "yellow";
    }
    if (session.dialogMisses) {
      finding.message += ` · ${session.dialogMisses} "Needs input" screen(s) the chat view could not read as a dialog — answer those in the terminal (a dialog shape server/dialog.js does not know?)`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    const recovered = safeRecoveredFrom(session.recoveredFrom, now);
    if (recovered) {
      const note = `record was unreadable at boot (${recovered.bytes === null ? "?" : recovered.bytes} bytes) — placeholder written, name/task/artifacts/notes lost; original kept as .hadron/agents/${recovered.file}`;
      finding.message += ` · ${note}`;
      if (finding.level !== "red") finding.level = "yellow";
    }
    return {
      id: session.id,
      recovered,
      name: session.name,
      group: session.group || null,
      cwd: session.cwd || null,
      cwdShared,
      paneExists,
      paneCommand: paneCmd,
      paneCurrentPath,
      pathResolvesClaudeTo: resolveClaudeInPath(pathEnv),
      observedRuntime: safeRuntime(rt.observedRuntime),
      desiredRuntime: safeRuntime(rt.desiredRuntime),
      hasCheckpointId: !!rt.sessionId,  // boolean only — never the id itself (no "sessionId" key)
      confidence: safeConfidence(rt.confidence),
      registry: safeRegistryStatus(registry), // matched | unverified | none | stale | ambiguous | unavailable | null (not a claude pane)
      registryAgrees, // boolean when the registry named an id (does it equal the checkpoint's?), else null — never the ids
      cleanExitAt: safeTimestamp(rt.cleanExitAt, now),
      restoreState: safeRestoreState(rt.restoreAttempt ? rt.restoreAttempt.state : null),
      lastObservedAt: safeTimestamp(rt.lastObservedAt, now),
      lastPersistedAt: safeTimestamp(rt.lastPersistedAt, now),
      transcriptPreview: transcriptPreviewStatus(session),
      finding,
    };
  });

  let caps = { probed: false, resume: false, sessionId: false };
  try { caps = await probeClaudeCaps(); } catch {}

  res.json({
    ok: true,
    bootGeneration: BOOT.id,
    bootIdSource: BOOT.source,
    // Remap caps.sessionId → supportsSessionId so the doctor payload carries NO
    // key named "sessionId" anywhere (a grep-for-leaks invariant the test holds).
    claudeCaps: { probed: caps.probed, resume: caps.resume, supportsSessionId: caps.sessionId },
    checkpointPersistThresholdMs: CHECKPOINT_PERSIST_THRESHOLD_MS,
    // .hadron/server.log — a dead mirror is a silent failure (the file exists
    // for post-hoc forensics); the CLI shows it as a local row. No path leaks
    // beyond the workspace the token holder already knows.
    serverLog: (() => { const l = serverLogStatus(); return { ok: l.ok, error: l.error }; })(),
    configProblem: workspaceConfigProblem(),
    perfLog: (() => { const p = perfLog.status(); return { ok: p.ok, error: p.error, lines: p.lines, dropped: p.dropped }; })(),
    // HADRON_PIN_ROOTS entries that open nothing (not absolute, missing, `/`).
    // home: the home-folder read rule in force (file-jail.js homeRule).
    // recordedNoGrant: agents whose recorded folder is outside the workspace and
    // is /, HOME or a system folder — only the general rules apply there.
    pinRoots: {
      roots: pinRoots().roots.length, bad: pinRoots().bad.length,
      home: (({ on, why }) => ({ on, why }))(homeRule(process.env)),
      recordedNoGrant: [...sessions.values()].filter((x) => !x.archived && x.recordedCwd && !under(canonicalRealpath(x.recordedCwd), canonicalRealpath(WORKSPACE)) && !cwdGrants(x.recordedCwd)).map((x) => x.id),
    },
    // Errors the process guard absorbed (a bug the operator should read about
    // in server.log) and the server's own view of tmux's responsiveness.
    guard: { ...crashGuard },
    tmux: tmuxReport(),
    // Claude's own pane → session registry (~/.claude/sessions): the
    // deterministic id source. Counts only — no ids, no pids.
    sessionRegistry: {
      root: REGISTRY_ROOT, available: registrySnapshot.available, reason: registrySnapshot.reason, entries: registrySnapshot.entries.length, malformed: registrySnapshot.malformed,
      // rejects by reason; the tmux-less ones split into old claudes under a
      // pane of this tmux server / live claudes not under any of its panes
      // (outside tmux, or deeper than the walk sees) / stale, plus whether the
      // pane list was readable at all; the claude versions behind the OLD ones
      // only (so the header can say "upgrade claude" with a number)
      rejected: registrySnapshot.rejected || {},
      tmuxless: { oldClaude: tmuxless.oldClaude.length, notUnderPane: tmuxless.notUnderPane, stale: tmuxless.stale, panesKnown: tmuxless.panesKnown },
      tmuxlessVersions: [...new Set(tmuxless.oldClaude.map((r) => safeVersion(r.version)).filter(Boolean))].sort().slice(0, 5),
      tmuxSince: REGISTRY_TMUX_SINCE,
    },
    agents,
  });
});

// Where an agent opens: its conversation ("chat") or its terminal
// ("terminal"). A workspace setting — every browser and the Mac shell land the
// same way — stored in .hadron/config.json; an absent or unknown value is
// "chat" (the terminal is a tab the operator opens when a dialog or raw
// output calls for it).
const LANDING_TABS = ["chat", "terminal"];
const LANDING_DEFAULT = "chat";
function withLanding(config) {
  if (!LANDING_TABS.includes(config.landing)) config.landing = LANDING_DEFAULT;
  return config;
}

// The codex models the phone's model sheet offers for a handoff to codex: codex's
// own list (server/codex-models.js — models_cache.json under CODEX_HOME), the
// newest Astra and the newest Sol first (orderCodexModels).
// codexDefaults: the user's own top-level model / model_reasoning_effort from
// codex's config.toml (readCodexDefaults — nothing else from the file).

app.get("/api/workspace", (req, res) => {
  const configPath = join(getWorkspaceDir(), ".hadron", "config.json");
  try {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("not an object");
    config.cwd = getWorkspaceDir();
    config.codexModels = orderCodexModels(readCodexModels());
    config.codexDefaults = readCodexDefaults();
    res.json(withLanding(config));
  } catch {
    // Missing: the defaults. Does not parse: the defaults plus configProblem
    // (a boolean — the reason is on the token-gated doctor payload), so the
    // page skips its automatic saves (each would be refused) and says so once.
    const body = { name: basename(getWorkspaceDir()) || "workspace", cwd: getWorkspaceDir() };
    if (workspaceConfigProblem()) body.configProblem = true;
    body.codexModels = orderCodexModels(readCodexModels());
    body.codexDefaults = readCodexDefaults();
    res.json(withLanding(body));
  }
});

app.patch("/api/workspace", (req, res) => {
  const { groups, groupConfig: gc, tmuxAlerts, landing } = req.body;
  if (landing !== undefined && !LANDING_TABS.includes(landing)) return res.status(400).json({ error: `landing must be one of ${LANDING_TABS.join(", ")}` });
  // { ntfy: boolean } — the only alert channel so far. Default off: a push
  // to the operator's phone is opt-in per workspace, never a surprise.
  if (tmuxAlerts !== undefined && (!tmuxAlerts || typeof tmuxAlerts !== "object" || Array.isArray(tmuxAlerts) || typeof tmuxAlerts.ntfy !== "boolean")) {
    return res.status(400).json({ error: "tmuxAlerts must be { ntfy: boolean }" });
  }
  const out = updateWorkspaceConfig((config) => {
    if (groups !== undefined) config.groups = groups;
    if (gc !== undefined) config.groupConfig = gc;
    if (landing !== undefined) config.landing = landing;
    if (tmuxAlerts !== undefined) config.tmuxAlerts = { ntfy: tmuxAlerts.ntfy };
  });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  if (tmuxAlerts !== undefined) ntfyStatusCache = { at: 0, value: null };   // /api/health must show the change at once
  res.json(withLanding({ ...out.config }));
});

app.get("/api/sessions", (req, res) => {
  ensureDefaults();
  const sorted = [...sessions.values()].sort((a, b) => {
    const gc = (a.group || "").localeCompare(b.group || "");
    if (gc !== 0) return gc;
    const aSort = a.sortOrder ?? Infinity;
    const bSort = b.sortOrder ?? Infinity;
    if (aSort !== bSort) return aSort - bSort;
    return a.id.localeCompare(b.id);
  });
  const authenticated = tokenPresent(req);
  res.json(sorted.map((s) => resolvedSession(s, { authenticated, open: !authenticated })));
});

// Full last prompt/reply text for one agent (the list carries WIRE_TEXT chars).
app.get("/api/sessions/:id/transcript", (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  res.json(s.transcript || null);
});

// Every file the agent's session touched (the list carries FILES_WIRE changed
// ones): { files: [{ path, writes, reads, lastAt, lastWriteAt, lastTool }],
// complete } — paths resolved like artifacts. Token-gated like the transcript.
app.get("/api/sessions/:id/files", (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  if (!s.files) return res.json(null);
  res.json({ files: s.files.files.map((e) => ({ ...e, path: sessionFilePath(s, e.path) })), complete: s.files.complete });
});

// ═══ Conversation (chat view) ═══
// The whole conversation rebuilt from claude's transcript (server/conversation.js),
// read on demand — the cache per agent is built on the first request and
// advanced by every later one (a long transcript catches up over a few
// requests: `complete:false` says "ask again"). Token-gated like the transcript;
// no session id on the wire (conversationId is a hash of it). Caches idle for
// CONVERSATION_IDLE_MS are dropped; a changed session id or file starts fresh.
// A fresh cache's `generation` is seeded from the clock, so a client that kept
// polling across a drop + rebuild (or a server restart) sees a generation it has
// never held and re-pages from the tail — with a counter restarting at 0 the
// rebuild was invisible and the client's cursor outran the new revs (items
// written while it was away were never delivered).
// Tests only: a small tail / backfill chunk so a few-KB transcript exercises the tail-first path.
const CONVERSATION_TAIL_OPTS = Number(process.env.HADRON_CONVERSATION_TAIL_BYTES) > 0 ? { tailBytes: Number(process.env.HADRON_CONVERSATION_TAIL_BYTES), chunkBytes: Number(process.env.HADRON_CONVERSATION_TAIL_BYTES) } : {};
const CONVERSATION_IDLE_MS = Number(process.env.HADRON_CONVERSATION_IDLE_MS) > 0 ? Number(process.env.HADRON_CONVERSATION_IDLE_MS) : 2 * 60 * 60 * 1000; // env: tests only. Long: a rebuild is what makes a switch slow
const CONVERSATION_READ_BUDGET_MS = 250;
const CONVERSATION_CACHE_MAX = 8; // conversations held at once (each up to MAX_ITEMS items — one per agent clicked through, not per agent)
const conversationCaches = new Map(); // agent id → { file, conv, usedAt }
function conversationFor(s) {
  const sid = s.runtime?.sessionId;
  if (s.archived || !s.cwd || typeof sid !== "string" || !UUID_RE.test(sid)) { conversationCaches.delete(s.id); return null; }
  // A Pi agent's conversation is Pi's own session file, a codex agent's its
  // rollout (each found once per session id: the lookup reads a folder), read
  // through that backend's dialect.
  const dialect = s.backend === "pi" ? "pi" : s.backend === "codex" ? "codex" : "claude";
  let c = conversationCaches.get(s.id);
  const file = dialect === "claude" ? transcriptPath(s.cwd, sid)
    : c && c.sid === sid && c.conv.dialect === dialect ? c.file
    : (dialect === "pi" ? piStore() : codexStore()).file(s.cwd, sid);
  // Pi and codex write the file with the first turn — until then, nothing to read.
  if (!file) return { conv: createConversation({ dialect, cwd: s.cwd }), file: null, conversationId: conversationIdFor(sid), readable: false, missing: true };
  if (!c || c.file !== file) {
    c = { file, sid, conv: createConversation({ dialect, cwd: s.cwd }) };
    c.conv.generation = Math.max(Date.now(), (conversationCaches.get(s.id)?.conv.generation ?? 0) + 1);
    conversationCaches.set(s.id, c);
    if (conversationCaches.size > CONVERSATION_CACHE_MAX) { // least recently used goes
      let lru = null;
      for (const [id, e] of conversationCaches) if (id !== s.id && (!lru || e.usedAt < lru.usedAt)) lru = { id, usedAt: e.usedAt };
      if (lru) conversationCaches.delete(lru.id);
    }
  }
  c.usedAt = Date.now();
  // Catch up in chunks within a time budget per request (a 185 MB transcript
  // is ~45 chunks, ~2 s cold): the response is never held longer than this,
  // `complete:false` tells the client to ask again.
  // A read that moved nothing (a torn tail claude is still writing) ends the
  // loop at once — re-entering would spin on stat+read for the whole budget.
  let readable = true;
  const deadline = Date.now() + CONVERSATION_READ_BUDGET_MS;
  do {
    const before = c.conv.offset, gen = c.conv.generation;
    readable = readConversation(file, c.conv, CONVERSATION_TAIL_OPTS);
    if (c.conv.offset === before && c.conv.generation === gen) break;
  } while (readable && !c.conv.complete && Date.now() < deadline);
  if (c.conv.skipped && c.conv.skipped !== c.warnedSkipped) { c.warnedSkipped = c.conv.skipped; warnOnce(`conversation-skipped:${s.id}:${c.conv.skipped}`, `[${s.id}] ${c.conv.skipped} transcript record(s) longer than ${MAX_LINE >> 20} MB skipped — the chat view is a floor (\`hadron doctor\` has the row)`); }
  if (c.conv.orphanResults && !c.conv.evicted && !c.conv.headCut && c.conv.orphanResults !== c.warnedOrphans) { c.warnedOrphans = c.conv.orphanResults; warnOnce(`conversation-orphan:${s.id}:${c.conv.orphanResults}`, `[${s.id}] ${c.conv.orphanResults} tool result(s) found no tool_use in the transcript — those blocks show no result (\`hadron doctor\` has the row)`); }
  // A missing file is claude before its first turn — an empty conversation, not a fault.
  const missing = !readable && c.conv.items.length === 0 && (() => { try { statSync(file); return false; } catch (e) { return e.code === "ENOENT"; } })();
  if (!readable && !missing && !c.warnedUnreadable) { c.warnedUnreadable = true; warnOnce(`conversation-unreadable:${s.id}`, `[${s.id}] transcript unreadable while the chat view is open — the cached picture is served as stale`); }
  else if (readable) c.warnedUnreadable = false;
  return { conv: c.conv, file, conversationId: conversationIdFor(sid), readable, missing };
}
const conversationSweep = setInterval(() => {
  const cut = Date.now() - CONVERSATION_IDLE_MS;
  for (const [id, c] of conversationCaches) if (c.usedAt < cut) conversationCaches.delete(id);
}, Math.min(60_000, CONVERSATION_IDLE_MS));
conversationSweep.unref();
const intParam = (v) => (v === undefined ? undefined : typeof v === "string" && /^\d{1,12}$/.test(v) ? Number(v) : NaN);
app.get("/api/sessions/:id/conversation", (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  const after = intParam(req.query.after), before = intParam(req.query.before), limit = intParam(req.query.limit);
  if (Number.isNaN(after) || Number.isNaN(before)) return res.status(400).json({ error: "after/before must be non-negative integers" });
  if (limit !== undefined && !(limit >= 1 && limit <= PAGE_MAX)) return res.status(400).json({ error: `limit must be 1-${PAGE_MAX}` });
  const r = conversationFor(s);
  if (!r) return res.json({ conversationId: null, reason: "no session", items: [] });
  // No picture to serve: an empty-state answer (no rev, no generation — the client keeps polling the tail).
  if (r.missing) return res.json({ conversationId: r.conversationId, reason: "no transcript yet", items: [] });
  if (!r.readable && r.conv.items.length === 0) return res.json({ conversationId: r.conversationId, reason: "transcript unreadable", items: [] });
  // Scrolling up past what a tail-first read holds: read the head backwards
  // (one budget per request; `more` stays set while history is left on disk).
  // A tail that held nothing to draw (one record larger than the tail window,
  // or only record types the chat ignores): read back a page now — the client
  // has no item to ask "before" of.
  if (r.readable && r.conv.items.length === 0 && r.conv.headEnd > 0) backfillBefore(r.file, r.conv, Number.MAX_SAFE_INTEGER, limit || PAGE_DEFAULT, Date.now() + CONVERSATION_READ_BUDGET_MS, CONVERSATION_TAIL_OPTS);
  if (Number.isInteger(before) && r.readable && r.conv.headEnd > 0) backfillBefore(r.file, r.conv, before, limit || PAGE_DEFAULT, Date.now() + CONVERSATION_READ_BUDGET_MS, CONVERSATION_TAIL_OPTS);
  // `readable:false` = the transcript could not be read on this request and
  // the page is the cached picture (stale) — distinct from complete:false
  // ("ask again"), which would otherwise poll forever.
  res.json({ ...conversationWire(r.conv, { conversationId: r.conversationId, after, before, limit }), readable: r.readable });
});

// The composer's draft, one per agent, shared across devices: GET returns it
// (null when none); PATCH {text, attachments, deviceId, revision, conversationId}
// stores it as revision+1 when `revision` is the one on the server (0 = none),
// else 409 with the stored draft so the client can show both. An empty draft
// (no text, no attachments) clears it — the next PATCH expects revision 0.
app.get("/api/sessions/:id/draft", (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  res.json({ draft: draftOut(s) });
});
// A draft written for a conversation the agent no longer runs (/clear, resume
// of another session) is served with `stale:true` — the composer offers it
// instead of silently extending it under the new conversation.
function currentConversationId(s) {
  const sid = s.runtime?.sessionId;
  return typeof sid === "string" && UUID_RE.test(sid) ? conversationIdFor(sid) : null;
}
function draftOut(s) {
  const d = safeDraft(s.draft);
  if (!d) return null;
  const cur = currentConversationId(s);
  return d.conversationId && cur && d.conversationId !== cur ? { ...d, stale: true } : d;
}
// The outbox as the client sees it: a queued entry written for another
// conversation is `stale` (held, offered back), see outbox.js.
function outboxOut(s) {
  const cur = currentConversationId(s);
  return safeOutbox(s.outbox).map((e) => (e.state === "queued" && outboxEntryStale(e, cur) ? { ...e, stale: true } : e));
}
app.patch("/api/sessions/:id/draft", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  const v = validateDraftPatch(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const current = safeDraft(s.draft);
  const currentRev = current ? current.revision : 0;
  if (v.draft.revision !== currentRev) return res.status(409).json({ error: "draft changed on another device", draft: current });
  if (draftEmpty(v.draft)) delete s.draft;
  else s.draft = { ...v.draft, revision: currentRev + 1, updatedAt: new Date().toISOString() };
  try { await saveAgentLocked(s); } catch (e) { return res.status(500).json({ error: `could not save: ${e.message}` }); }
  res.json({ draft: draftOut(s) });
});
// The Changes view: git's picture of the agent's cwd (server/changes.js), with
// `touched` = this session's transcript wrote the file. Token-gated like the
// transcript (paths are the agent's business). Cached per agent for a few
// seconds — the client polls while the tab is open, several clients may.
const CHANGES_CACHE_MS = 3000;
const changesCache = new Map(); // agent id → { at, cwd, result }
async function changesFor(s) {
  // A cwd that fails validation (deleted, moved outside the workspace) shows
  // nothing — falling back to the workspace root would list another repo's
  // changes under this agent's name.
  const cwd = validateCwd(s.cwd).cwd;
  if (!cwd) return { root: null };
  const hit = changesCache.get(s.id);
  if (hit && hit.cwd === cwd && Date.now() - hit.at < CHANGES_CACHE_MS) return hit.result;
  const result = await gitChanges(cwd);
  changesCache.set(s.id, { at: Date.now(), cwd, result });
  return result;
}
// The repo a Changes view shows must be one the jail lets be read: inside the
// workspace, or in an allowed outside root. A token or a credential store is
// never a row and never diffed.
function changesRootReadable(root) {
  const real = canonicalRealpath(root);
  if (under(real, canonicalRealpath(WORKSPACE))) return true;
  if (identityDenied(real, { workspace: WORKSPACE })) return false;
  if (jailAgents().some((a) => a.recordedCwd && cwdGrants(a.recordedCwd) && under(real, canonicalRealpath(a.recordedCwd)))) return true;
  return !outsideRoot(root, real);
}
// A row the Changes list never shows and never diffs: a token, a credential or
// secret store, anything under a .hadron folder (agent records, logs, tokens).
function changeDenied(abs, ids) {
  const real = canonicalRealpath(abs);
  if ([abs, real].some((p) => p.split("/").some((c) => c.toLowerCase() === ".hadron"))) return true;
  return !!(hardDenied(abs, real) || identityDenied(real, { workspace: WORKSPACE, ids }));
}
app.get("/api/sessions/:id/changes", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  const c = await changesFor(s);
  if (!c.root) return res.json({ root: null, cwd: s.cwd || null });
  if (!changesRootReadable(c.root)) return res.status(403).json({ error: refusalText(c.root, "root", "read") });
  // Attribution means WROTE: a file this agent only read (while another agent changed it) is not its change.
  const touched = new Set((s.files?.files || []).filter((e) => e.writes > 0).map((e) => sessionFilePath(s, e.path)));
  const ids = identities(WORKSPACE);
  res.json({
    root: c.root, branch: c.branch, total: c.total, truncated: c.truncated, ...(c.error ? { error: c.error } : {}),
    files: c.files.filter((f) => !changeDenied(f.abs, ids)).map(({ abs, ...f }) => ({ ...f, abs, touched: touched.has(abs) })),
  });
});
app.get("/api/sessions/:id/changes/diff", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  const path = req.query.path;
  if (typeof path !== "string" || !path) return res.status(400).json({ error: "path required" });
  const c = await changesFor(s);
  if (!c.root) return res.status(404).json({ error: "not a git repository" });
  // Only a path in the current change set: this is a diff viewer, not a file reader.
  if (!changesRootReadable(c.root)) return res.status(403).json({ error: refusalText(c.root, "root", "read") });
  const f = c.files.find((x) => x.path === path && !changeDenied(x.abs, identities(WORKSPACE)));
  if (!f) return res.status(404).json({ error: c.truncated ? "not in the listed change set (the list is truncated)" : "not a changed file (the change set may have moved on)" });
  // The diff shows an untracked file whole: it is read through the jail like
  // GET /api/file (a token, a credential store or a hard link to one → 403).
  const jail = fileJail(f.abs, "read", { agent: s.id });
  if (!jail.ok) return res.status(403).json({ error: jail.error });
  let linked = null;
  try { linked = linkDenied(statSync(jail.canonical), WORKSPACE); } catch {}
  if (linked) return res.status(403).json({ error: refusalText(f.path, linked, "read") });
  const d = await gitDiffFile(c.root, f.path, f.status, f.from);
  if (d.error) return res.status(400).json({ error: d.error });
  res.json({ path: f.path, status: f.status, diff: d.diff, truncated: d.truncated });
});
// A tool_use path is what claude was given — absolute in practice; a relative
// one is against the agent's cwd, never the workspace.
function sessionFilePath(s, p) {
  return p.startsWith("/") ? p : p.startsWith("~") ? resolveFilePath(p) : resolve(s.cwd || WORKSPACE, p);
}

// The wire form of a session: stored artifact values are canonical (workspace-
// relative when under the workspace — see canonicalArtifactPath), the client always
// sees them resolved to absolute. Every endpoint that hands a session (or its
// artifacts) to the client goes through this, so the client-side identity of an
// artifact is ONE form.
// `transcript` (the agent's last prompt/reply, see pollTranscripts) rides the
// list only for a token-bearing reader — API GETs are otherwise open on the
// bound host, and the conversation is not for anyone who can reach the port —
// and only in its short form (transcriptWire); the full text is
// GET /api/sessions/:id/transcript.
// `context` (the card's "% context used" badge) rides every list: it is a
// number, not conversation — claude's own footer percentage while the pane
// shows one (source "pane"), else the transcript's last usage against the
// model's window (source "transcript"), absent when neither is known. The
// colour is decided here, in tokens of headroom before auto-compact (window −
// COMPACT_RESERVE): a percentage alone misreads a 1M window, where 85% is
// still 130k short of compaction. A pane reading has no window of its own —
// the transcript's is used, else the 200k default.
const COMPACT_RESERVE = 20_000, CONTEXT_WARN_HEADROOM = 40_000, CONTEXT_HOT_HEADROOM = 10_000;
function contextLevel(tokens, window) {
  const compactAt = window - COMPACT_RESERVE;
  return tokens >= compactAt - CONTEXT_HOT_HEADROOM ? "hot" : tokens >= compactAt - CONTEXT_WARN_HEADROOM ? "warn" : "ok";
}
function contextWire(s) {
  const t = s.transcript?.context;
  if (Number.isFinite(s.contextPct)) {
    const window = t?.window > 0 ? t.window : CONTEXT_WINDOW;
    return { pct: s.contextPct, source: "pane", level: contextLevel((s.contextPct / 100) * window, window) };
  }
  if (t && Number.isFinite(t.tokens) && t.window > 0) {
    return { pct: Math.min(100, Math.round((100 * t.tokens) / t.window)), tokens: t.tokens, window: t.window, source: "transcript", level: contextLevel(t.tokens, t.window) };
  }
  return null;
}
// The panel's Core rows: the hottest files of the session minus the ones the
// operator dismissed (coreDismissed, persisted) and the ones already pinned as
// a file artifact (pinning is promotion — the file moves up, it does not show
// twice). Compared on resolved paths: an artifact may have been pinned as
// "~/x" or "rel/x" while the transcript names it absolutely.
// (A relative transcript path is resolved against the agent's cwd, an artifact
// value against the workspace — they could differ when cwd is a sub-directory,
// but claude's Edit/Write name files absolutely.) The hiding runs inside
// filesWire's ranking (coreSkip), before its wire cap, so a session whose top
// 40 are all pinned or hidden still shows ranks 41+.
function coreHidden(s) {
  const hidden = new Set((s.coreDismissed || []).map((p) => resolveFilePath(p)));
  for (const a of s.artifacts || []) if (a.type === "file" && a.value) hidden.add(resolveFilePath(a.value));
  return hidden;
}
function coreFor(s, core) {
  return core.slice(0, FILES_CORE).map((e) => ({ ...e, path: sessionFilePath(s, e.path) }));
}
// `authenticated`: the request carried the token. It gates everything that is
// the agent's own business (transcript text, files, coreDismissed, context
// arithmetic); the single-session POST/PATCH responses are the reduced form.
// recoveredFrom is server-minted, but it lives on disk where a hand edit can
// put anything — sanitise it on every wire form like the checkpoint fields.
function safeRecoveredFrom(rf, now = Date.now()) {
  if (!rf || typeof rf !== "object") return null;
  return { file: String(rf.file || "").replace(/[^\w.@-]/g, "").slice(0, 200), at: safeTimestamp(rf.at, now), bytes: Number.isInteger(rf.bytes) && rf.bytes >= 0 ? rf.bytes : null };
}
function piControlWire(id) {
  const info = piControl.info(id);
  if (!info) return { connected: false };
  return { connected: true, models: info.models, model: info.model, thinking: info.thinking, levels: PI_THINKING_LEVELS };
}
// `runtime` (the resume checkpoint: the conversation's session id, the hook's
// pid) is never on the wire, for any reader — `hadron doctor` reports resume
// health without the id.
// The open (token-less) session list: an allowlist, key by key — what a probe,
// `hadron ls --all` across instances and the context badge need. Every other
// field (task, notes, cwd, artifacts, checkpoint, launchers, block reasons,
// handoff links, …) is token-only.
function openSessionWire(s) {
  const out = { id: s.id, name: s.name, group: s.group, state: s.state, tmuxSession: s.tmuxSession };
  if (s.pinned === true) out.pinned = true;
  if (s.parked === true) out.parked = true;
  const context = contextWire(s);
  if (context) out.context = { pct: context.pct, source: context.source, level: context.level };
  return out;
}

// `open: true` = the token-less list's form (openSessionWire); token-gated
// routes call it without, `authenticated` adding the token-only readers.
function resolvedSession(s, { authenticated = false, open = false } = {}) {
  if (open) return openSessionWire(s);
  const { transcript, contextPct, files, coreDismissed, checkpoint, recoveredFrom, draft, outbox, dialog, piEvent, piEventMismatch, piEventsMissing, backendFollowError, runWatchFails, resumeRefused, autostartError, outboxHold, usageResetAt, usageTry, usageArmed, usageHold, usageWindow, usageSince, runtime, ...rest } = s;
  const dr = authenticated ? draftOut(s) : null;
  if (recoveredFrom) rest.recoveredFrom = safeRecoveredFrom(recoveredFrom);
  const context = contextWire(s);
  const cp = safeCheckpoint(checkpoint);
  let fw = null;
  if (authenticated && files) {
    const hidden = coreHidden(s);
    // Core is the session's working set INSIDE the workspace: scratch files
    // under /tmp (a screenshot script, its pngs) are written once and never
    // the agent's core, however young the session (prod 2026-10-09: a fresh
    // agent's Core was all /tmp). Changed stays factual and lists them.
    fw = filesWire(files, { coreSkip: (p) => { const abs = sessionFilePath(s, p); return hidden.has(abs) || !namedUnderWorkspace(abs); } });
  }
  return {
    ...rest,
    // The agent's own handoff (goal / next / blocked / outputs): the card line,
    // same class as task/notes — typed wire form, absent when empty.
    ...(cp ? { checkpoint: cp } : {}),
    // coreDismissed is the operator's own list, but its entries are paths the
    // transcript named — same class as `files`, token-bearing readers only.
    ...(authenticated && Array.isArray(coreDismissed) && coreDismissed.length ? { coreDismissed } : {}),
    ...(authenticated && transcript ? { transcript: transcriptWire(transcript) } : {}),
    // The composer draft rides the list in its short form (which revision, from
    // which device, when) so another device learns of it without polling
    // /draft; the text itself is GET /api/sessions/:id/draft.
    // The outbox (queued / sent / failed messages from the composer) rides the
    // list with its text clipped; GET /api/sessions/:id/outbox has it whole.
    ...(authenticated && Array.isArray(s.outbox) && s.outbox.length ? { outbox: outboxWire(outboxOut(s)) } : {}),
    ...(authenticated && s.handoffQueued ? { handoffQueued: handoffQueuedWire({ ...s.handoffQueued, ...(handoffFiring.has(s.id) ? { started: true } : {}) }) } : {}),
    // The dialog claude is showing (parsed from the pane — the command, the
    // file, the choices): the agent's business, token-bearing readers only.
    ...(authenticated && dialog && typeof dialog === "object" ? { dialog } : {}),
    // A Pi agent's control channel: whether Hadron can send/stop/switch through
    // its extension, and what it can switch to. Token-bearing readers only.
    ...(authenticated && s.backend === "pi" ? { piControl: piControlWire(s.id) } : {}),
    // Which CLI a handoff would leave from (the launcher's kind for a claude
    // agent; null = no handoff — shell, Pi, another kind): the context menu.
    handoffFrom: backendOf(s),
    // Where the handoff route would accept it to (handoffLauncher finds a
    // launcher): the context menu and the chat's usage-limit buttons. Which
    // launchers this workspace has is its own business: token-bearing readers
    // only (the dashboard always sends the token; absent = every label offered).
    ...(authenticated ? { handoffTo: handoffTargets(backendOf(s)), handoffPeers: handoffPeersOf(s) } : {}),
    // Blocked on claude's usage limit: when Hadron will send the queued
    // messages (the reset from the statusline receipt + grace; resetsAt null =
    // not known), and why a due send is still held once that has lasted.
    ...(authenticated && usageLimitBlock(s) ? { usageLimit: usageWire(s, Date.now(), currentConversationId(s)) } : {}),
    ...(dr ? { draft: { revision: dr.revision, deviceId: dr.deviceId, updatedAt: dr.updatedAt, conversationId: dr.conversationId, chars: dr.text.length, attachments: dr.attachments.length, ...(dr.stale ? { stale: true } : {}) } } : {}),
    // `files` (what the session edited — file paths, not conversation, but
    // still the agent's private business): token-bearing readers only. A path
    // is whatever claude was given; an agent that Reads a transcript under
    // ~/.claude/projects puts that session's id on this reader's wire — the
    // same reader can fetch the whole transcript, so nothing new is exposed.
    ...(fw ? { files: { ...fw, changed: fw.changed.map((e) => ({ ...e, path: sessionFilePath(s, e.path) })), core: coreFor(s, fw.core) } } : {}),
    // The open GET gets the badge (pct + colour), the token-bearing one the arithmetic too.
    ...(context ? { context: authenticated ? context : { pct: context.pct, source: context.source, level: context.level } } : {}),
    artifacts: (s.artifacts || []).map(a => ({
      ...a,
      value: a.value ? resolveFilePath(a.value) : a.value
    }))
  };
}

// Server-owned identity resolution: the CLI passes its tmux session name (or pane id)
// and the server — which authoritatively knows TMUX_PREFIX — maps it to an agent.
// The CLI never reverse-engineers the id itself.
app.get("/api/whoami", (req, res) => {
  let sessionName = req.query.tmuxSession || "";
  const pane = req.query.pane;
  if (!sessionName && pane) {
    sessionName = tmuxSafe(["display-message", "-t", pane, "-p", "#{session_name}"]) || "";
  }
  if (!sessionName.startsWith(`${TMUX_PREFIX}-`)) {
    return res.status(404).json({ error: "not a hadron-managed tmux session", tmuxPrefix: TMUX_PREFIX });
  }
  const id = agentIdFromSuffix(sessionName.slice(TMUX_PREFIX.length + 1));
  const session = sessions.get(id);
  if (!session) return res.status(404).json({ error: "agent not found", id });
  // Token-gated (requireAuth); the same wire form as the token-bearing list.
  res.json(resolvedSession(session, { authenticated: true }));
});

app.get("/api/sessions/archived", (req, res) => {
  const loaded = loadAgents();
  const archived = [];
  for (const [, agent] of loaded) {
    if (agent.archived) archived.push(resolvedSession(agent, { authenticated: true }));
  }
  // Token-gated (requireAuth) and in the list's wire form: no runtime, the
  // draft and outbox in their short forms.
  res.json(archived);
});

app.post("/api/sessions/:id/restore", (req, res) => {
  const { id } = req.params;
  const agent = loadAgent(id);
  if (!agent) return res.status(404).json({ error: "agent not found" });
  if (!agent.archived) return res.status(400).json({ error: "agent is not archived" });
  delete agent.archived;
  delete agent.archivedAt;
  delete agent.autostartPending; // a restored record's untyped task is no longer pending
  agent.state = "idle";
  agent.tmuxSession = tmuxSessionName(id);
  canonicalizeArtifactsOn(agent); // an archived record missed the boot-time passes
  migrateFolderPinsOn(agent);
  takeRecordedCwd(agent);
  sessions.set(id, agent);
  saveAgent(agent);
  startMonitorSafe(id);
  res.json(agent);
});

// Hand Hadron a claude session id it could not learn on its own (hand-attached
// agents, shared cwds where scraping is refused). The id is verified against
// the transcript claude itself wrote for this agent's cwd unless force is set;
// confidence "manual" resumes like an authoritative id and is never demoted
// by a later scrape.
app.post("/api/sessions/:id/adopt", (req, res) => {
  const { id } = req.params;
  const session = sessions.get(id);
  if (!session || session.archived) return res.status(404).json({ error: "agent not found" });
  // A cursor agent's chat id is Hadron's own (--resume at launch); adopt verifies claude transcripts.
  if (isScreenBackend(session.backend)) return res.status(409).json({ error: `adopt takes a claude session id — ${session.backend === "codex" ? "a codex agent's session is taken from its folder" : `a ${session.backend === "pi" ? "Pi agent's session" : "cursor agent's chat"} is the one Hadron launched it with`}` });
  const body = req.body || {};
  const v = verifyAdoption(session, body.sessionId, { force: body.force === true });
  if (!v.ok) return res.status(v.status).json({ error: v.error });
  const rt = session.runtime || (session.runtime = {});
  rt.sessionId = v.sessionId;
  rt.confidence = "manual";
  rt.desiredRuntime = "claude";
  rt.cleanExitAt = null;
  // verified against the file unless forced — so a later disappearance is red
  if (body.force === true) delete rt.transcriptSeen; else rt.transcriptSeen = true;
  delete rt.restoreAttempt;
  saveRuntimeCheckpoint(session, true);
  console.log(`[resume] agent ${id}: session id adopted manually (confidence manual)`);
  res.json(resolvedSession(session));
});

// The agent's own handoff checkpoint (`hadron checkpoint --goal … --next …`).
// Whole-object replace; the CLI merges over the current one client-side. An
// all-empty body clears it. `at` is the server clock.
// Browser-side samples (client/perf.js): main-thread freezes, agent-switch
// and chat-load times, into the same perf log (`hadron perf`). Token-gated
// like every POST; validateClientPerf allowlists every field.
app.post("/api/perf/client", (req, res) => {
  const v = validateClientPerf(req.body, Date.now(), (id) => { const x = sessions.get(id); return !!x && !x.archived; });
  if (v.error) return res.status(400).json({ error: v.error });
  for (const e of v.events) perfLog.record("ui", e);
  res.json({ ok: true, recorded: v.events.length });
});

app.post("/api/sessions/:id/checkpoint", async (req, res) => {
  const { id } = req.params;
  const session = sessions.get(id);
  if (!session || session.archived) return res.status(404).json({ error: "agent not found" });
  const v = validateCheckpoint(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  if (v.checkpoint) session.checkpoint = v.checkpoint; else delete session.checkpoint;
  await saveAgentLocked(session);
  res.json({ ok: true, checkpoint: safeCheckpoint(session.checkpoint) });
});

// claude's own SessionStart hook (`hadron checkpoint --hook`, installed by
// `hadron checkpoint --install-hook`) reports the conversation's session_id
// with the pane it runs in and its own pid. The claim renames the agent's
// conversation only when it is provably about this agent's pane: the pane
// belongs to the agent's MAIN tmux session, the hook's process descends from
// that pane's process through a live claude (verifyHookClaim), the claim is
// not older than the last accepted one, and claude's session registry — the
// same process's own record — does not name a different id (applyHookClaim).
// Mirrors consultRegistry: identity only, restoreAttempt/desiredRuntime untouched.
const HOOK_CLOCK_SKEW_MS = 5000;
app.post("/api/hook/session-start", (req, res) => {
  const b = req.body || {};
  if (typeof b.pane !== "string" || !/^%\d+$/.test(b.pane)) return res.status(400).json({ error: "pane must be a tmux pane id (%N)" });
  if (typeof b.sessionId !== "string" || !UUID_RE.test(b.sessionId)) return res.status(400).json({ error: "sessionId must be a UUID" });
  const at = Number(b.at);
  if (!Number.isFinite(at) || at <= 0) return res.status(400).json({ error: "at must be a timestamp (ms)" });
  if (at > Date.now() + HOOK_CLOCK_SKEW_MS) return res.status(400).json({ error: "at is in the future" });
  // The id must be the one claude itself named in transcript_path: internal
  // consistency, not provenance (the file need not exist yet at SessionStart)
  // — a token holder under the pane cannot pin another cwd's UUID; two agents
  // sharing a cwd remain each other's (the scrape refuses shared cwds outright).
  if (typeof b.transcriptPath !== "string" || basename(b.transcriptPath) !== `${b.sessionId}.jsonl`) return res.status(400).json({ error: "transcriptPath must name <sessionId>.jsonl (claude's own transcript_path)" });
  const pid = Number(b.pid);
  if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: "pid must be a positive integer" });
  const owner = tmuxSafe(["display-message", "-t", b.pane, "-p", "#{session_name}"]);
  if (!owner || !owner.startsWith(`${TMUX_PREFIX}-`)) return res.status(404).json({ error: "pane is not under a Hadron agent" });
  const suffix = owner.slice(TMUX_PREFIX.length + 1);
  const id = agentIdFromSuffix(suffix);
  if (id !== suffix) return res.status(409).json({ error: "pane is a shell tab / editor pane, not the agent's conversation" });
  const session = sessions.get(id);
  if (!session || session.archived) return res.status(404).json({ error: "agent not found" });
  if (session.cwd && basename(dirname(b.transcriptPath)) !== claudeProjectDir(session.cwd)) return res.status(409).json({ error: "transcriptPath is not under the agent's cwd project (a claude started elsewhere?)" });
  // The conversation pane = the session's active pane, exactly what the
  // registry match keys on (paneTarget) — a split of the agent's window is not it.
  const conv = tmuxSafe(["display-message", "-t", owner, "-p", "#{pane_id} #{pane_pid}"]);
  const [convPane, convPid] = (conv || "").split(" ");
  if (convPane !== b.pane) return res.status(409).json({ error: "pane is not the agent's conversation pane (a split of its window?)" });
  const panes = [{ paneId: convPane, panePid: Number(convPid) }];
  const v = verifyHookClaim({ panes, pane: b.pane, hookPid: pid, identity: processIdentity, parent: parentPid });
  if (!v.ok) {
    // Silent-failure rule: a claim refused for the same reason again and again
    // (a wrapper NAMED claude between the pane and the real one, an agent that
    // runs `claude -p` from its Bash tool) means the hook never lands — say so
    // once per (agent, reason), not on every POST.
    warnOnce(`hook-claim:${id}:${v.reason}`, `[resume] agent ${id}: SessionStart hook claim refused (${v.reason}) — the hook will not identify this agent's session while that holds; \`hadron adopt\` or the registry still can`);
    return res.status(403).json({ error: v.reason });
  }
  const rt = session.runtime || (session.runtime = {});
  let registry = null;
  try { registry = registryLookupFor(id)(); } catch {}
  const before = rt.sessionId;
  const r = applyHookClaim(rt, { sessionId: b.sessionId, at, claudePid: v.claudePid }, {
    registry, pinned: PINNED_CONFIDENCE,
    fileExists: session.cwd ? sessionFileExists(session.cwd, b.sessionId) : null,
  });
  if (!r.accepted) return res.status(409).json({ error: r.reason });
  if (r.changed) {
    const tracker = runtimeTrackers.get(id);
    if (tracker) tracker.lastChatAt = 0;
    saveRuntimeCheckpoint(session, true);
    console.log(`[resume] agent ${id}: ${before === rt.sessionId ? "session id confirmed by" : "session id taken from"} claude's SessionStart hook (pane matched, process verified)`);
  }
  res.json({ ok: true, changed: r.changed, confidence: rt.confidence });
});

// Hadron's Pi extension (extensions/pi/hadron.ts) reports Pi's own lifecycle
// events. Believed only when provably about this agent: the pane is the
// agent's conversation pane, the pid is the ONE pi process between it and the
// pane's process (a pi run by Pi's own bash tool inherits the pane env and is
// refused), and the session id, when the agent has one, is the agent's. The
// event is runtime-only (session.piEvent) — the detector weighs it against
// the screen (state-detector.js _piEvents); nothing is saved.
// Who is claiming: the pane must be a Pi agent's conversation pane and the pid
// the ONE pi between it and the pane's process. → { id, session } or
// { status, error } (the refusal is logged once per agent + reason).
function verifyPiClaimant(pane, pid, what) {
  const owner = tmuxSafe(["display-message", "-t", pane, "-p", "#{session_name}"]);
  if (!owner || !owner.startsWith(`${TMUX_PREFIX}-`)) return { status: 404, error: "pane is not under a Hadron agent" };
  const suffix = owner.slice(TMUX_PREFIX.length + 1);
  const id = agentIdFromSuffix(suffix);
  if (id !== suffix) return { status: 409, error: "pane is a shell tab / editor pane, not the agent's conversation" };
  const session = sessions.get(id);
  if (!session || session.archived) return { status: 404, error: "agent not found" };
  if (session.backend !== "pi") return { status: 409, error: "agent is not a Pi agent" };
  const conv = tmuxSafe(["display-message", "-t", owner, "-p", "#{pane_id} #{pane_pid}"]);
  const [convPane, convPid] = (conv || "").split(" ");
  if (convPane !== pane) return { status: 409, error: "pane is not the agent's conversation pane (a split of its window?)" };
  const v = verifyPiClaim({ panes: [{ paneId: convPane, panePid: Number(convPid) }], pane, pid, parent: parentPid });
  if (!v.ok) {
    warnOnce(`pi-${what}-claim:${id}:${v.reason}`, what === "event"
      ? `[state] Pi agent ${id}: an extension event was refused (${v.reason}) — state comes from the screen while that holds`
      : `[outbox] Pi agent ${id}: the extension's control poll was refused (${v.reason}) — messages go by paste while that holds`);
    return { status: 403, error: v.reason };
  }
  return { id, session };
}

app.post("/api/hook/pi-event", (req, res) => {
  const r = validatePiEvent(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  const who = verifyPiClaimant(r.pane, r.pid, "event");
  if (who.error) return res.status(who.status).json({ error: who.error });
  const { id, session } = who;
  const prev = session.piEvent;
  if (prev && r.ev.at < prev.at) return res.status(409).json({ error: "an event newer than this one was already taken" });
  const rt = session.runtime || (session.runtime = {});
  const claimed = typeof req.body.sessionId === "string" ? req.body.sessionId : null;
  if (claimed && claimed !== rt.sessionId) {
    if (piSessionSwitch(r.ev) && UUID_RE.test(claimed)) {
      // /new, /resume, /fork inside Pi: the verified pi itself names the
      // session it now works in — the checkpoint follows it (like the claude
      // SessionStart hook), so a resume reopens what the operator switched to.
      rt.sessionId = claimed;
      rt.confidence = "hook";
      if (screenStoreFor(session)?.meta(session.cwd, claimed)?.hasConversation) rt.transcriptSeen = true; else delete rt.transcriptSeen;
      const tracker = runtimeTrackers.get(id);
      if (tracker) tracker.lastChatAt = 0;
      saveRuntimeCheckpoint(session, true);
      console.log(`[resume] Pi agent ${id}: now in another session (Pi /${r.ev.reason}, reported by Hadron's extension) — checkpoint follows it`);
    } else if (rt.sessionId) {
      warnOnce(`pi-event-session:${id}`, `[state] Pi agent ${id}: extension events name a session that is not the agent's — they are refused until Pi reports a session switch (state comes from the screen meanwhile)`);
      return res.status(409).json({ error: "sessionId is not the agent's session" });
    }
  }
  session.piEvent = nextPiEvent(prev, r.ev);
  monitors.get(id)?.wake?.();
  res.json({ ok: true, state: r.ev.state });
});

// Pi's control channel (server/pi-control.js): Hadron's extension long-polls
// here from the Pi it runs in — same claim check as the events — carrying the
// results of the commands it ran and what it can switch to; the answer is the
// next commands (held up to PI_CONTROL_HOLD_MS while there are none).
app.post("/api/hook/pi-control", (req, res) => {
  const r = validatePiPoll(req.body);
  if (r.error) return res.status(400).json({ error: r.error });
  const who = verifyPiClaimant(r.pane, r.pid, "control");
  if (who.error) return res.status(who.status).json({ error: who.error });
  piControlMissingSince.delete(who.id);
  piControl.poll(who.id, r, (body) => { if (!res.writableEnded) res.json(body); }, (fn) => res.on("close", fn));
});

app.delete("/api/sessions/:id/permanent", async (req, res) => {
  const { id } = req.params;
  const agent = loadAgent(id);
  if (!agent) return res.status(404).json({ error: "agent not found" });
  if (!agent.archived) return res.status(400).json({ error: "agent must be archived before permanent delete" });
  await deleteAgent(id);
  res.json({ ok: true });
});

// pendingOrphans is computed at boot; the world moves on. An entry whose id
// has since become a live agent (re-spawned under the same name — prod
// 2026-10-01: Kill All on the stale banner would have killed the live agent)
// or whose tmux session is gone is dropped before every read and every
// action, and kill refuses a session a known agent now owns.
function orphanOwner(o) {
  const id = agentIdFromSuffix(o.agentId);
  const s = sessions.get(id);
  return s && !s.archived ? id : null;
}
// GET /api/orphans is open, so the `tmux ls` behind a prune is rate-limited
// to one per second — an anonymous poller cannot make the server fork per hit.
let orphansPrunedAt = 0;
function pruneOrphans({ force = false } = {}) {
  if (!pendingOrphans.length) return;
  if (!force && Date.now() - orphansPrunedAt < 1000) return;
  orphansPrunedAt = Date.now();
  const out = tmuxSafe(["ls", "-F", "#{session_name}"]);
  const alive = out === null ? null : new Set(out.trim().split("\n").filter(Boolean));
  for (let i = pendingOrphans.length - 1; i >= 0; i--) {
    const o = pendingOrphans[i];
    if (orphanOwner(o) || (alive && !alive.has(o.tmuxSession))) pendingOrphans.splice(i, 1);
  }
}
// 404 for an unknown name; 409 when the name is a live agent's own session
// (or one of its shell/vim tabs) — the client must never kill that.
function orphanIndexOr(res, tmuxSession) {
  pruneOrphans({ force: true });
  const idx = pendingOrphans.findIndex(o => o.tmuxSession === tmuxSession);
  if (idx !== -1) return idx;
  if (tmuxSession.startsWith(`${TMUX_PREFIX}-`)) {
    const owner = orphanOwner({ agentId: tmuxSession.slice(TMUX_PREFIX.length + 1) });
    if (owner) { res.status(409).json({ error: `tmux session now belongs to agent ${owner} — not an orphan`, agentId: owner }); return -1; }
  }
  res.status(404).json({ error: "orphan not found" });
  return -1;
}

app.get("/api/orphans", (req, res) => {
  pruneOrphans();
  res.json(pendingOrphans);
});

// Adopting an orphan tmux session must never blank an existing record: if the
// agent is on disk (typically archived — `hadron close` while a shell tab's
// tmux session survived), this is a restore that keeps name/group/task/
// artifacts/notes. Only an id with no record at all gets a fresh blank one.
function adoptOrphanId(id) {
  if (!isValidId(id) || sessions.has(id)) return;
  const existing = loadAgent(id);
  const session = existing
    ? { ...existing, state: "idle", blockReason: undefined, tmuxSession: tmuxSessionName(id) }
    : { id, name: id, group: "Workers", task: null, state: "idle", tmuxSession: tmuxSessionName(id), artifacts: [], relatedAgents: [], notes: "" };
  delete session.archived;
  delete session.archivedAt;
  delete session.autostartPending; // a restored record's untyped task is no longer pending
  if (existing) console.log(`[orphans] adopted ${id}: restored existing record${existing.archived ? " (was archived)" : ""}`);
  takeRecordedCwd(session, { record: !!existing }); // no record: nothing outside the workspace
  sessions.set(id, session);
  saveAgent(session);
  startMonitorSafe(id);
}

app.post("/api/orphans/:tmuxSession/adopt", (req, res) => {
  const { tmuxSession } = req.params;
  const idx = orphanIndexOr(res, tmuxSession);
  if (idx === -1) return;
  const orphan = pendingOrphans[idx];
  const id = agentIdFromSuffix(orphan.agentId);
  if (!isValidId(id)) return res.status(400).json({ error: "invalid agent id" });
  adoptOrphanId(id);
  pendingOrphans.splice(idx, 1);
  res.json({ ok: true, agentId: id });
});

app.post("/api/orphans/:tmuxSession/kill", (req, res) => {
  const { tmuxSession } = req.params;
  const idx = orphanIndexOr(res, tmuxSession);
  if (idx === -1) return;
  tmuxSafe(["kill-session", "-t", tmuxSession]);
  pendingOrphans.splice(idx, 1);
  res.json({ ok: true });
});

app.post("/api/orphans/adopt-all", (req, res) => {
  const adopted = [];
  pruneOrphans({ force: true });
  for (let i = pendingOrphans.length - 1; i >= 0; i--) {
    const id = agentIdFromSuffix(pendingOrphans[i].agentId);
    if (!isValidId(id)) continue; // not adoptable — stays listed, not silently dropped
    adoptOrphanId(id);
    adopted.push(id);
    pendingOrphans.splice(i, 1);
  }
  res.json({ ok: true, adopted });
});

app.post("/api/orphans/kill-all", (req, res) => {
  pruneOrphans({ force: true });
  const killed = [];
  for (let i = pendingOrphans.length - 1; i >= 0; i--) {
    const orphan = pendingOrphans[i];
    if (orphanOwner(orphan)) continue; // belt and braces — prune already dropped it; an owned one is never killed, never cleared
    tmuxSafe(["kill-session", "-t", orphan.tmuxSession]);
    killed.push(orphan.tmuxSession);
    pendingOrphans.splice(i, 1);
  }
  res.json({ ok: true, killed });
});

// Create (or revive a closed record of) an agent and its tmux session — the
// body of POST /api/sessions after validation, shared with the handoff route.
// recordedCwd (runtime) from the record's spawnCwd — the folder an operator
// chose at spawn, never the pane's live folder. Returns true when the record
// changed and must be saved. A record from before spawnCwd takes its saved cwd
// ONCE, when that folder exists and could grant (inside the workspace, or
// cwdGrants), logged; otherwise the workspace. A record that names no spawnCwd
// of the right shape grants nothing (and is not re-migrated from its live cwd).
function takeRecordedCwd(agent, { record = true } = {}) {
  if (!record) { agent.spawnCwd = WORKSPACE; agent.recordedCwd = WORKSPACE; return true; }
  if (agent.spawnCwd !== undefined && agent.spawnCwd !== null) {
    if (typeof agent.spawnCwd !== "string") {
      warnOnce(`spawn-cwd:${agent.id}`, `[file] ${agent.id}: spawnCwd on its record is not a string — replaced by the workspace`);
      agent.spawnCwd = WORKSPACE; agent.recordedCwd = WORKSPACE; return true;
    }
    if (spawnCwdShape(agent.spawnCwd)) { agent.recordedCwd = agent.spawnCwd; return false; }
    warnOnce(`spawn-cwd:${agent.id}`, `[file] ${agent.id}: spawnCwd on its record is not an absolute path without control characters — it grants nothing`);
    agent.recordedCwd = null;
    return false;
  }
  const saved = agent.cwd;
  let ok = false;
  if (spawnCwdShape(saved)) {
    try {
      const real = realpathSync(saved);
      ok = statSync(real).isDirectory() && (under(real, canonicalRealpath(WORKSPACE)) || cwdGrants(saved));
    } catch {}
  }
  agent.spawnCwd = ok ? saved : WORKSPACE;
  agent.recordedCwd = agent.spawnCwd;
  if (ok) console.log(`[file] ${agent.id}: ${saved} taken as its recorded folder (once, for a record from before spawnCwd)`);
  return true;
}

async function createAgentSession({ id, name, group, task, cwd, launchCommand, launchers = getLaunchers(), relatedAgents, seedArtifacts, freshConversation = false }) {
  const existing = loadAgent(id);
  const session = existing
    ? { ...existing, state: "idle", blockReason: undefined }
    : {
        id,
        name,
        group: group || "Workers",
        task: task || null,
        tmuxSession: tmuxSessionName(id),
        artifacts: [],
        relatedAgents: [],
        notes: "",
        state: "idle",
      };
  // Same-name respawn must come back cleanly live (clear the soft-delete flags).
  delete session.archived;
  delete session.archivedAt;
  // A fresh create may seed cwd / initial arrays; a respawn keeps existing ones unless overridden.
  if (cwd !== undefined) session.cwd = cwd;
  if (launchCommand) session.launchCommand = launchCommand;
  if (isScreenBackend(launchers[launchCommand]?.kind)) session.backend = launchers[launchCommand].kind; else delete session.backend;
  // Respawned on the other backend: the old conversation's identity, draft and
  // queued messages belong to that conversation, not this one.
  // A handoff's revive (freshConversation) starts a new conversation too — no
  // auto-resume racing its launch, no old queued messages ahead of the handoff.
  if (existing && (freshConversation || (existing.backend || "claude") !== (session.backend || "claude"))) { delete session.runtime; delete session.draft; delete session.outbox; }
  if (!existing) {
    if (seedArtifacts) session.artifacts = seedArtifacts;
    if (Array.isArray(relatedAgents)) session.relatedAgents = relatedAgents;
    if (task !== undefined) session.task = task || null;
  }
  // A new creation re-arms autostart; a revived record's untyped task is no
  // longer pending (its autostart, if one still waits, belongs to the old record).
  delete session.autostartPending;
  if (!existing) delete session.autostartedAt;
  // The folder the agent was spawned in (spawnCwd, persisted) — the detector
  // moves session.cwd with the pane and never touches this one; the jail
  // grants reads and writes outside the workspace only inside it.
  if (cwd !== undefined || !existing) { session.spawnCwd = cwd || WORKSPACE; session.recordedCwd = session.spawnCwd; }
  else takeRecordedCwd(session);

  sessions.set(id, session);
  saveAgent(session);
  // The record is saved either way: a tmux that does not answer right now
  // (busy/paging) must not lose the creation — the monitor and the first
  // terminal connect create the session later (startMonitor retries while the
  // monitor is absent; ensureTmuxSessionByName on connect). The ensure is
  // async so a stalled tmux costs this request, not every other one.
  let tmuxOk = false;
  try {
    const ensured = await ensureTmuxSessionByName(tmuxSessionName(id), resolveAgentCwd(session));
    tmuxOk = sessions.get(id) === session && startMonitorSafe(id, { ensured });
  } catch (e) {
    console.error(`[monitor] ${id}: tmux did not answer (${e.message}) — monitor not started, will retry on the next connect`);
  }
  return { session, tmuxOk };
}

app.post("/api/sessions", async (req, res) => {
  const { name, group, task, cwd, relatedAgents, artifacts, autostart } = req.body;
  if (!name) {
    return res.status(400).json({ error: "name is required" });
  }
  const id = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (!isValidId(id)) {
    return res.status(400).json({ error: "name must contain at least one alphanumeric character" });
  }
  if (sessions.has(id)) {
    return res.status(409).json({ error: "session already exists" });
  }

  // launchCommand is a table NAME (builtin or config-defined launcher), never an
  // arbitrary command string from the API.
  let launchCommand = req.body.launchCommand;
  const launchers = getLaunchers();
  if (launchCommand !== undefined && launchers[launchCommand] === undefined) {
    return res.status(400).json({ error: `launchCommand must be one of: ${Object.keys(launchers).join(", ")}` });
  }
  if (launchCommand === undefined) launchCommand = getDefaultLaunchCommand();

  // Validate cwd up front — never silently fall back.
  const cwdResult = validateCwd(cwd);
  if (cwdResult.error) return res.status(400).json({ error: cwdResult.error });

  // Seeded artifacts go through the same per-entry validation + canonicalization
  // as every other artifact write path — session creation is not a bypass.
  let seedArtifacts;
  if (artifacts !== undefined) {
    if (!Array.isArray(artifacts)) return res.status(400).json({ error: "artifacts must be an array" });
    seedArtifacts = [];
    for (const a of artifacts) {
      const out = validateAndCanonicalizeArtifact(a, cwdResult.cwd);
      if (out.error) return res.status(400).json({ error: `artifacts[${seedArtifacts.length}]: ${out.error}` });
      seedArtifacts.push(out.item);
    }
  }

  const { session, tmuxOk } = await createAgentSession({ id, name, group, task, cwd: cwdResult.cwd, launchCommand, launchers, relatedAgents, seedArtifacts });
  if (autostart && tmuxOk) autostartAgent(id, launchCommand, session.task);
  else if (autostart) console.warn(`[autostart] ${id}: skipped — tmux did not answer at creation; launch it from the terminal`);
  res.status(201).json(resolvedSession(session));
});

const CORE_DISMISSED_MAX = 200; // paths hidden from the panel's Core section, per agent
app.patch("/api/sessions/:id", async (req, res) => {
  const { id } = req.params;
  if (!sessions.has(id)) {
    return res.status(404).json({ error: "session not found" });
  }
  const session = sessions.get(id);
  // The whole-array artifacts PATCH stays reachable (CLI / back-compat), so it must
  // be exactly as safe as the dedicated append/delete endpoints: every entry goes
  // through the same validation + canonicalization BEFORE anything mutates, and the
  // write below runs under the same per-agent lock. A garbage url value would
  // otherwise land in an iframe src / tab label forever, and an unlocked save
  // could interleave with append/delete's read-modify-write.
  let patchedArtifacts;
  if (req.body.artifacts !== undefined) {
    if (!Array.isArray(req.body.artifacts)) return res.status(400).json({ error: "artifacts must be an array" });
    patchedArtifacts = [];
    const storedValues = new Set((session.artifacts || []).map((x) => x && x.value));
    for (const a of req.body.artifacts) {
      const out = validateAndCanonicalizeArtifact(a, session.cwd, { stored: storedValues });
      if (out.error) return res.status(400).json({ error: `artifacts[${patchedArtifacts.length}]: ${out.error}` });
      patchedArtifacts.push(out.item);
    }
  }
  // pinned is a strict boolean — anything else would leak into the deck's
  // section logic (truthy strings) and the persisted JSON.
  const { pinned } = req.body;
  if (pinned !== undefined && typeof pinned !== "boolean") {
    return res.status(400).json({ error: "pinned must be a boolean" });
  }
  // parked: "fold this one away until I say otherwise" — a deck-only flag.
  // Parking never touches the pane (tmux and claude keep running) and never
  // archives; it is the manual twin of the client's stale fold.
  const { parked } = req.body;
  if (parked !== undefined && typeof parked !== "boolean") {
    return res.status(400).json({ error: "parked must be a boolean" });
  }
  // ackRev: "I have seen attention revision N" — a non-negative integer, never
  // above attentionRev (a client can only ack what exists), never moving back
  // (an older tab's late ack must not un-ack a newer one). The client sends the
  // rev it SAW rather than "ack everything" so a round that finished between
  // its fetch and its ack stays lit.
  const { ackRev } = req.body;
  if (ackRev !== undefined && (!Number.isInteger(ackRev) || ackRev < 0)) {
    return res.status(400).json({ error: "ackRev must be a non-negative integer" });
  }
  // coreDismissed: files the operator hid from the panel's Core section — an
  // array of path strings, replaced whole (the client sends the full list).
  // Strict shape: strings only, no NUL/newline, bounded length and count; an
  // empty array clears it (stored form: absent unless non-empty).
  const { coreDismissed } = req.body;
  if (coreDismissed !== undefined) {
    const bad = !Array.isArray(coreDismissed) || coreDismissed.length > CORE_DISMISSED_MAX
      || coreDismissed.some((p) => typeof p !== "string" || !p.trim() || p.length > 4096 || /[\0\n\r]/.test(p));
    if (bad) return res.status(400).json({ error: `coreDismissed must be an array of up to ${CORE_DISMISSED_MAX} path strings` });
  }
  const { state, blockReason, name, task } = req.body;
  let acked = false;
  if (state !== undefined) {
    const prevState = session.state;
    session.state = state;
    session._manualOverrideUntil = Date.now() + 5000;
    const detector = monitors.get(id);
    if (detector) detector.resetCooldown();
    // A manual state change counts like a detected one: entering done/blocked
    // is one attention event (idempotent for a same-state PATCH); entering
    // working acks whatever was outstanding (a new turn = answered).
    if (prevState !== state && (state === "done" || state === "blocked")) raiseAttention(session, undefined, state);
    else if (prevState !== state && state === "working") acked = ackByTurn(session) || acked;
  }
  if (ackRev !== undefined) {
    const next = Math.min(ackRev, session.attentionRev || 0);
    if (next > (session.ackRev || 0)) { session.ackRev = next; session.ackAt = new Date().toISOString(); acked = true; }
  }
  if (blockReason !== undefined) session.blockReason = blockReason;
  if (name !== undefined) session.name = name;
  if (task !== undefined) session.task = task;
  const { notes, artifacts, relatedAgents, group, icon, sortOrder, deletable } = req.body;
  if (group !== undefined) session.group = group;
  if (icon !== undefined) session.icon = icon || null;
  if (notes !== undefined) session.notes = notes;
  if (artifacts !== undefined) session.artifacts = patchedArtifacts;
  if (relatedAgents !== undefined) session.relatedAgents = relatedAgents;
  if (sortOrder !== undefined) session.sortOrder = sortOrder;
  if (deletable !== undefined) session.deletable = deletable;
  if (pinned !== undefined) {
    if (pinned) session.pinned = true;
    else delete session.pinned; // stored form: absent unless true (like icon/sortOrder)
  }
  if (parked !== undefined) {
    if (parked) session.parked = true;
    else delete session.parked;
  }
  if (coreDismissed !== undefined) {
    const uniq = [...new Set(coreDismissed)];
    if (uniq.length) session.coreDismissed = uniq;
    else delete session.coreDismissed;
  }
  const shouldSave = [name, task, notes, artifacts, relatedAgents, group, icon, sortOrder, deletable, pinned, parked, coreDismissed].some(v => v !== undefined)
    || acked || (state !== undefined && (state === "done" || state === "blocked"));
  if (shouldSave) await saveAgentLocked(session); // same lock as append/delete — no interleaved read-modify-write
  res.json(resolvedSession(session));
});

// Low-level pane-write primitive (`hadron send`). Types `keys` literally (no shell)
// and optionally Enter, unconditionally: no shell, dialog or turn check — into a
// dialog the keys are its answer. Messages go through /message, which checks.
app.post("/api/sessions/:id/send-keys", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  if (!sessions.has(id)) return res.status(404).json({ error: "session not found" });
  const { keys, enter = true } = req.body;
  if (typeof keys !== "string") return res.status(400).json({ error: "keys (string) required" });
  const tmuxName = tmuxSessionName(id);
  try {
    await withPaneLock(id, async () => { // never between an outbox paste and its Enter
      await tmuxAsync(["send-keys", "-t", tmuxName, "-l", "--", keys]);
      if (enter) await tmuxAsync(["send-keys", "-t", tmuxName, "Enter"]);
    });
    monitors.get(id)?.wake();   // input landed: capture at full rate again
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Stop the turn claude is running (the chat composer's ■): one Escape, which
// claude takes as "interrupt". Only while the pane reads `working` — Escape at
// a dialog would answer it (that is the card's Cancel) and at the prompt it
// does nothing useful; anything else is a 409 carrying the state. A shell in
// the foreground is refused like a message is. Acks attention like a keystroke.
// When ■ last sent an Escape, per agent (runtime only): see INTERRUPT_GRACE_MS.
const interruptSentAt = new Map();
const INTERRUPT_GRACE_MS = 3000;
app.post("/api/sessions/:id/interrupt", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  const s = sessions.get(id);
  if (!s) return res.status(404).json({ error: "session not found" });
  if (s.backend === "cursor") return res.status(409).json({ error: "stop is not supported for cursor agents yet — press Ctrl+C once in the terminal" });
  if (s.backend === "codex") return interruptCodex(s, res);
  if (s.backend === "pi") {
    // Pi stops through its own extension (ctx.abort) — no keystroke that a
    // dialog could take as its answer. Without the channel: the terminal.
    if (!piControl.connected(id)) return res.status(409).json({ error: "Hadron's Pi extension is not connected — press Escape in the terminal" });
    if (s.state !== "working") return res.status(409).json({ error: nothingToStop(s), state: s.state || null });
    const r = await piControl.command(id, "abort");
    if (!r.ok) return res.status(r.noAnswer ? 504 : 409).json({ error: r.error });
    monitors.get(id)?.wake();
    ackByInput(id);
    return res.json({ ok: true, via: "pi" });
  }
  // A done read from a frozen spinner (staleSettled) may be a turn still
  // running: ■ stays offered there, and the fresh capture under the lock decides.
  const stoppable = () => s.state === "working" || staleSettled(id);
  if (!stoppable()) return res.status(409).json({ error: nothingToStop(s), state: s.state || null });
  const tmuxName = tmuxSessionName(id);
  const shell = paneShellCheck(tmuxName)();
  if (shell) return res.status(409).json({ error: `the pane is a ${shell} prompt — nothing to stop`, shell });
  try {
    // Judged again under the lock — a delivery ahead of us may have changed the
    // screen, and the detector reads a tick behind it: a dialog already up
    // would take the Escape as its Cancel. An unreadable screen sends nothing.
    const refused = await withPaneLock(id, async () => {
      if (!stoppable()) return { status: 409, body: { error: nothingToStop(s), state: s.state || null } };
      const sh = paneShellCheck(tmuxName)();
      if (sh) return { status: 409, body: { error: `the pane is a ${sh} prompt — nothing to stop`, shell: sh } };
      let lines;
      try { lines = (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n"); }
      catch (e) { return { status: 503, body: { error: `the pane could not be read (${e.message}) — nothing sent` } }; }
      // A dialog — one the parser reads, or a "Needs input" screen it does not
      // know (claudeDialogHold; claude's composer rows never count) — would take
      // the Escape as its Cancel. A block that is no dialog (an API retry
      // banner, a usage limit) takes it as "stop": the operator's way out of a
      // retry loop.
      if (claudeDialogHold(lines) || liveDialog(lines)) return { status: 409, body: { error: "claude is asking something — answer or cancel the dialog instead", state: "blocked" } };
      // Every call: only a fresh read of a running turn gets the Escape, and
      // one Escape per turn — a second ■ within INTERRUPT_GRACE_MS of the last
      // Escape is refused while claude redraws (two calls queued on the lock
      // would otherwise both send it).
      const none = { status: 409, body: { error: nothingToStop(s), state: s.state || null } };
      const first = detectState(lines);
      // A block that is no dialog with claude's retry banner on screen (an API
      // retry loop) is a turn still trying: Escape is the way out of it.
      const retrying = first.state === "blocked" && first.blockReason !== "Needs input" && lines.some(retryBannerLine);
      if (first.state !== "working" && !retrying) return { ...none, body: { ...none.body, error: "nothing to stop — the screen shows no running turn" } };
      const sentAt = interruptSentAt.get(id);
      if (sentAt && Date.now() - sentAt < INTERRUPT_GRACE_MS) return { status: 409, body: { error: `Escape already sent ${((Date.now() - sentAt) / 1000).toFixed(1)}s ago — wait for claude to stop`, state: s.state || null } };
      // After a stale settle the screen must also read a running turn a
      // second time: a strong indicator (a tool, a retry), or a stale row with
      // the same label whose timer moved in a second look 1.1 s later (a live
      // spinner redraws its timer, a leftover never does; a redraw that drops
      // the leftover and shows an older one changes the label). An unreadable
      // second look sends nothing.
      if (s.state !== "working" && !retrying) {
        if (first.stale) {
          await new Promise((r) => setTimeout(r, 1100));
          let again;
          try { again = (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n"); }
          catch { return none; }
          if (claudeDialogHold(again) || liveDialog(again)) return { status: 409, body: { error: "claude is asking something — answer or cancel the dialog instead", state: "blocked" } };
          const second = detectState(again);
          if (second.state !== "working" || (second.stale && (second.evidence === first.evidence || staleLabel(second) !== staleLabel(first)))) return none;
        }
      }
      await tmuxAsync(["send-keys", "-t", tmuxName, "Escape"]);
      interruptSentAt.set(id, Date.now());
      return null;
    });
    if (refused) return res.status(refused.status).json(refused.body);
    monitors.get(id)?.wake();
    ackByInput(id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// The 409 of a ■ that finds no turn, naming the block when that is why.
function nothingToStop(s) {
  return `nothing to stop — the agent is ${s.state || "unknown"}${s.state === "blocked" && s.blockReason ? ` (${s.blockReason})` : ""}`;
}

// codex's ■: one Escape, which codex takes as "interrupt" while its status row
// says "esc to interrupt". Judged on a fresh read under the pane lock — an
// approval already up would take the Escape as its cancel — so only a screen
// that reads working gets it; anything else is a 409 carrying the state.
async function interruptCodex(s, res) {
  const id = s.id;
  const tmuxName = tmuxSessionName(id);
  try {
    const refused = await withPaneLock(id, async () => {
      const sh = paneShellCheck(tmuxName)();
      if (sh) return { status: 409, body: { error: `the pane is a ${sh} prompt — nothing to stop`, shell: sh } };
      let snap;
      try { ({ snap } = await readCursorPane(tmuxName, "codex")); }
      catch (e) { return { status: 503, body: { error: `the pane could not be read (${e.message}) — nothing sent` } }; }
      if (snap.state === "blocked") return { status: 409, body: { error: "codex is asking something — answer or cancel it instead", state: "blocked" } };
      if (snap.state !== "working" || !/esc to interrupt/i.test(snap.status || "")) return { status: 409, body: { error: `nothing to stop — codex is ${snap.state === "working" ? "busy without a stoppable turn" : snap.state || "at its prompt"}`, state: s.state || null } };
      await tmuxAsync(["send-keys", "-t", tmuxName, "Escape"]);
      return null;
    });
    if (refused) return res.status(refused.status).json(refused.body);
    monitors.get(id)?.wake();
    ackByInput(id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}

// Switch a Pi agent's model or thinking level through Hadron's extension
// (pi.setModel / pi.setThinkingLevel): {model: {provider, id}} or {thinking:
// level}. Pi records the switch in its session; the chat view's model/effort
// follow it from there. 409 without the channel (Pi's own /model works).
app.post("/api/sessions/:id/pi/setting", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  const s = sessions.get(id);
  if (!s || s.archived) return res.status(404).json({ error: "session not found" });
  if (s.backend !== "pi") return res.status(409).json({ error: "agent is not a Pi agent" });
  const b = req.body || {};
  let op, args;
  if (b.model && typeof b.model === "object" && b.thinking === undefined) { op = "model"; args = { provider: b.model.provider, model: b.model.id }; }
  else if (typeof b.thinking === "string" && b.model === undefined) { op = "thinking"; args = { level: b.thinking }; }
  else return res.status(400).json({ error: `body is {model: {provider, id}} or {thinking: ${PI_THINKING_LEVELS.join("|")}}` });
  const bad = validatePiCommand(op, args).error;
  if (bad) return res.status(400).json({ error: bad });
  if (!piControl.connected(id)) return res.status(409).json({ error: "Hadron's Pi extension is not connected — switch in Pi's terminal (/model, Shift+Tab)" });
  const r = await piControl.command(id, op, args);
  if (!r.ok) return res.status(r.noAnswer ? 504 : 409).json({ error: r.error });
  res.json({ ok: true, ...(r.value?.level ? { thinking: r.value.level } : {}) });
});

// Answer the dialog claude is showing (chat view, G4 — the card's buttons).
// {action: "option", n, text?} types the option's digit (then the text and
// Enter when the option opens a text field); {action: "cancel"} sends Escape;
// {action: "amend", text} is Tab + the text + Enter. `key` must be the dialog
// on screen (409 with the current one otherwise) — an answer is bound to the
// dialog it was read from, never to "whatever the pane shows now": the pane is
// captured and parsed again UNDER the pane lock, the keystrokes come from that
// fresh read (an unnumbered list moves the ❯ from where it is now, not where
// the card last saw it), and a screen that no longer shows the dialog is a
// 409. Text goes through send-keys -l, capped short enough for it to be
// reliable. `answeredAt` is stamped only once every keystroke went in; a
// failed send leaves the dialog answerable with `answerError` on it.
// Serialised with message delivery under the pane lock; acks attention like
// a keystroke.
const DIALOG_TEXT_MAX = 500;
const DIALOG_FIELD_WAIT_MS = 1500;
app.post("/api/sessions/:id/dialog/answer", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  const s = sessions.get(id);
  if (!s) return res.status(404).json({ error: "session not found" });
  const { action, n, text, key, at } = req.body || {};
  if (!["option", "cancel", "amend"].includes(action)) return res.status(400).json({ error: "action must be option, cancel or amend" });
  if (typeof key !== "string" || !/^[0-9a-f]{8}$/.test(key)) return res.status(400).json({ error: "key (the dialog's key) required" });
  if (text !== undefined && (typeof text !== "string" || text.length > DIALOG_TEXT_MAX || /[\x00-\x1f\x7f]/.test(text))) return res.status(400).json({ error: `text must be one line of at most ${DIALOG_TEXT_MAX} characters` });
  if (action === "amend" && !(text && text.trim())) return res.status(400).json({ error: "amend needs text" });
  if (at !== undefined && (typeof at !== "string" || at.length > 40)) return res.status(400).json({ error: "at must be the showing's timestamp" });
  if (action === "option" && !(Number.isInteger(n) && n >= 1 && n <= 99)) return res.status(400).json({ error: "n (option number) required" });
  const d = s.dialog;
  const current = () => ({ state: s.state, blockReason: s.blockReason, dialog: s.dialog || null });
  if (s.state !== "blocked" || !d) return res.status(409).json({ error: "claude is not showing a dialog", ...current() });
  if (d.key !== key) return res.status(409).json({ error: "the dialog changed — read it again", ...current() });
  // `at` (optional) names the showing the click was made on: the same dialog
  // shown again since is another question with the same key
  if (at !== undefined && d.at !== at) return res.status(409).json({ error: "the dialog was shown again — read it again", ...current() });
  if (d.answeredAt) return res.status(409).json({ error: "already answered — waiting for claude", ...current() });
  if (action === "amend" && !d.amend) return res.status(409).json({ error: "this dialog cannot be amended", ...current() });
  let opt = null;
  if (action === "option") {
    opt = d.options.find((o) => o.n === n);
    if (!opt) return res.status(409).json({ error: `no option ${n}`, ...current() });
    if (opt.disabled) return res.status(409).json({ error: `option ${n} is disabled in claude — its digit is ignored`, ...current() });
    if (d.numbered && n > 9) return res.status(409).json({ error: `option ${n} takes two digits — choose it in the terminal`, ...current() });
    // text goes only with an option that opens a field: typed after any other
    // option's digit it would land in claude's next screen
    if (text && text.trim() && !opt.text) return res.status(409).json({ error: `option ${n} opens no text field — the text was not sent`, ...current() });
  }
  const tmuxName = tmuxSessionName(id);
  const keys = (...k) => tmuxAsync(["send-keys", "-t", tmuxName, ...k]);
  const literal = (t) => tmuxAsync(["send-keys", "-t", tmuxName, "-l", "--", t]);
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const capture = async () => (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n");
  // after Tab / a text option's digit: wait for claude to open the field (the
  // screen changes) before typing into it — typed into the option list, digits
  // in the text would pick options
  const waitFieldOpen = async (before, what) => {
    const t0 = Date.now();
    while (Date.now() - t0 < DIALOG_FIELD_WAIT_MS) {
      await pause(100);
      if ((await capture()).join("\n") !== before) return;
    }
    throw Object.assign(new Error(`claude did not open the ${what} — check the terminal`), { status: 409 });
  };
  const fail = (msg) => Object.assign(new Error(msg), { status: 409 });
  const stale = (msg) => Object.assign(fail(msg), { stale: true });
  try {
    await withPaneLock(id, async () => {
      if (s.dialog !== d) throw stale("the dialog changed while waiting for the pane");
      try {
        const lines = await capture();
        const fresh = liveDialog(lines);
        if (!fresh || fresh.key !== d.key) {
          // the card was behind the pane: hand back what is there now
          const mon = monitors.get(id);
          if (mon) mon._applyDialog({ state: "blocked", dialog: fresh, fromRoute: true });
          else s.dialog = fresh ? { ...fresh, at: new Date().toISOString() } : null;
          throw stale("the dialog changed — read it again");
        }
        if (action === "cancel") await keys("Escape");
        else if (action === "amend") { await keys("Tab"); await waitFieldOpen(lines.join("\n"), "amend line"); await literal(text); await pause(100); await keys("Enter"); }
        else {
          if (text && text.trim() && !fresh.options.find((o) => o.n === n)?.text) throw stale(`option ${n} opens no text field — the text was not sent`);
          if (fresh.numbered) await literal(String(n));
          else {
            // an unnumbered list (folder trust): move the ❯ from where it IS, then Enter
            const from = fresh.options.findIndex((o) => o.selected), to = fresh.options.findIndex((o) => o.n === n);
            if (from < 0 || to < 0) throw fail("cannot tell which row is selected — answer it in the terminal");
            const step = to > from ? "Down" : "Up";
            for (let i = 0; i < Math.abs(to - from); i++) await keys(step);
            await keys("Enter");
          }
          if (text && text.trim()) { await waitFieldOpen(lines.join("\n"), "text field"); await literal(text); await pause(100); await keys("Enter"); }
        }
      } catch (e) {
        // nothing, or only part of the sequence, reached claude (a tmux error,
        // a field that did not open): the dialog stays answerable and says so
        if (!e.stale) d.answerError = e.message;
        throw e;
      }
      delete d.answerError;
      d.answeredAt = new Date().toISOString();
    });
    monitors.get(id)?.wake();   // input landed: capture at full rate again
    ackByInput(id);             // answering IS looking at the agent
    res.json({ ok: true, action, key, ...(opt ? { n, label: opt.label } : {}) });
  } catch (e) {
    // full-rate capture to repaint the card; no answer reached claude, so the
    // stale-settle one-raise rule stands (wake input: false)
    monitors.get(id)?.wake({ input: false });
    if (e.status === 409) return res.status(409).json({ error: e.message, ...current() });
    res.status(500).json({ error: e.message, ...current() });
  }
});

// Reliable prompt delivery into a TUI input box. send-keys -l is flaky for long /
// multiline / special-char payloads ("not in a mode", partial delivery); a tmux
// buffer + bracketed paste (-p) is not, and the bracketing keeps multiline text
// from auto-submitting line by line. Enter goes as a separate keystroke after a
// short delay so the TUI has absorbed the paste before the submit.
app.post("/api/sessions/:id/message", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  if (!sessions.has(id)) return res.status(404).json({ error: "session not found" });
  const { text, enter = true, force = false, requestId, when = "now", deviceId } = req.body;
  if (typeof text !== "string" || text.length === 0) {
    return res.status(400).json({ error: "text (non-empty string) required" });
  }
  if (typeof force !== "boolean") return res.status(400).json({ error: "force must be a boolean" });
  // The composer's form: a request id makes the delivery an outbox entry —
  // idempotent (a retry with the same id is answered with the entry it made,
  // never a second paste), visible to every device, and queued until the agent
  // is at its prompt when `when` is "auto" and the pane is working or blocked.
  if (requestId !== undefined) {
    if (enter !== true || force !== false) return res.status(400).json({ error: "a requestId delivery always presses Enter and never pastes into a shell" });
    if (when !== "now" && when !== "auto" && when !== "idle") return res.status(400).json({ error: "when must be \"now\", \"auto\" or \"idle\"" });
    const v = validateOutboxEntry({ text, requestId, deviceId, idleOnly: when === "idle" });
    if (v.error) return res.status(400).json({ error: v.error });
    const s = sessions.get(id);
    if (when === "idle" && isScreenBackend(s.backend)) return res.status(400).json({ error: `model and effort switches are claude-only — ${s.backend === "pi" ? "Pi agents" : s.backend === "codex" ? "codex agents" : "cursor agents"} take /model in their terminal` });
    // The live list is mutated in place (entries are shared with in-flight
    // deliveries) — it was validated at boot; only new entries are added here.
    if (!Array.isArray(s.outbox)) s.outbox = [];
    const existing = s.outbox.find((e) => e.id === requestId);
    if (existing) return res.status(existing.state === "queued" ? 202 : existing.state === "failed" ? 409 : 200).json({ ok: existing.state === "handed" || existing.state === "sending" || existing.state === "queued", replay: true, entry: existing, ...(existing.error ? { error: existing.error } : {}) });
    if (!outboxMakeRoom(s.outbox)) return res.status(429).json({ error: `outbox full (${OUTBOX_MAX} entries) — cancel or dismiss some first` });
    const entry = v.entry;
    const curConv = currentConversationId(s);
    // `conversation: "any"` (`hadron message`): written for the agent, not for
    // the conversation on its screen — a /clear before delivery does not strand it.
    if (curConv && req.body.conversation !== "any") entry.conversationId = curConv;
    // Anything still queued ahead of it (a held dialog, a model pick waiting
    // for the prompt) goes first: the new entry queues behind it.
    const ahead = outboxHeldBehind(s, entry, s.outbox, (e) => outboxEntryStale(e, curConv));
    s.outbox.push(entry);
    if (handoffWaiting(s) || when !== "now" && (ahead || !outboxEntryReady(s, monitors.get(s.id)?.verdictSeen, entry) || (entry.idleOnly && (outboxRecentlyHanded(s.outbox) || staleSettled(s.id))))) {
      // `hadron message` asks for this: a sender that will not look again is
      // not told "queued" for a pane at a shell prompt (the agent's program
      // exited) — refused now, nothing on the record. A handoff's peer is
      // exempt: its program is still starting.
      if (req.body.ifShell === "refuse" && !handoffWaiting(s)) {
        let shell = null; try { shell = paneShellCheck(tmuxSessionName(id))(); } catch { /* unreadable pane: queued, the dispatcher decides */ }
        if (shell) {
          s.outbox.splice(s.outbox.indexOf(entry), 1);
          return res.status(409).json({ error: `agent is not running — its pane is at a ${shell} prompt (pass force to paste into the shell anyway)`, shell });
        }
      }
      // Not persisted = not queued: a 500 must not be followed by a delivery.
      try { await saveAgentLocked(s); } catch (e) {
        s.outbox.splice(s.outbox.indexOf(entry), 1);
        return res.status(500).json({ error: `could not save the record (${e.code || "error"}) — not queued` });
      }
      return res.status(202).json({ ok: true, queued: true, entry });
    }
    entry.state = "sending";
    // when:"now" is the operator's word like "Send now": it skips the wait for
    // the turn, never the screen check.
    const done = await withPaneLock(id, () => deliverOutboxEntry(s, entry, { auto: when !== "now", sendNow: when === "now" }));
    if (done.state === "queued") {
          if (done.saveError) {
            const e = done.saveError; delete done.saveError;
            s.outbox.splice(s.outbox.indexOf(done), 1);
            saveAgentLocked(s).catch(() => {}); // best effort: the disk may still say `sending` from before the hold
            return res.status(500).json({ error: `could not save the record (${e.code || "error"}) — not queued` });
          }
          const why = outboxHoldWhy.get(done);
          return res.status(202).json({ ok: true, queued: true, entry: done, ...(why ? { error: `${why} — nothing was typed, it is queued until the screen allows it` } : {}) });
        }
    if (done.state !== "handed") return res.status(409).json({ error: done.error, entry: done });
    return res.json({ ok: true, bytes: Buffer.byteLength(text), entry: done });
  }
  const tmuxName = tmuxSessionName(id);
  if (tmuxSafe(["has-session", "-t", tmuxName]) === null) {
    return res.status(409).json({ error: `agent tmux session ${tmuxName} is not running` });
  }
  // A message is a prompt for the agent. If the agent's process has exited the
  // pane is a bare shell, and pasting there hands arbitrary text to the shell
  // for execution while reporting success (2026-09 field report: a finished
  // deliverable "delivered 937 bytes" straight into zsh, lost for days). Refuse
  // unless the caller explicitly wants the shell (force).
  // Fails closed: an unreadable foreground command is treated like a shell.
  // Re-checked right before the paste (guard) — the agent can exit between
  // the first look and the buffer landing.
  const shellCheck = paneShellCheck(tmuxName);
  const shell = force ? null : shellCheck();
  if (shell) {
    return res.status(409).json({ error: `agent is not running — its pane is at a ${shell} prompt (pass force to paste into the shell anyway)`, shell });
  }
  let viaPi = false;
  try {
    // Serialised with the outbox: two deliveries never interleave paste + Enter.
    await withPaneLock(id, async () => {
      // --no-enter stages the text in Pi's editor: only a paste can do that.
      if (!force && enter !== false && piChannelFor(sessions.get(id), text)) {
        const r = await piControl.command(id, "send", { text });
        if (r.ok) { viaPi = true; return; }
        if (r.noAnswer) throw Object.assign(new Error(r.error), { piUncertain: true });
        if (!r.notDelivered && !r.notConnected) throw Object.assign(new Error(`Pi refused it: ${r.error}`), { piRefused: true });
      }
      // cursor-agent takes Enter on its approval box as "Run (once)": never
      // paste into anything but its empty composer. force means "paste into a
      // bare shell" only — it never answers a cursor dialog.
      const backend = sessions.get(id)?.backend;
      const cursor = isScreenBackend(backend);
      // claude: a digit or an Enter in the pasted text answers its permission
      // dialog — the screen is read under the lock, held on a dialog, and read
      // again before the Enter. force means "paste into a bare shell" only.
      const intoShell = force && shellCheck();
      if (!intoShell) {
        const hold = cursor ? screenPasteHold((await readCursorPane(tmuxName, backend)).snap, backend) : await claudePaneHold(tmuxName);
        if (hold) throw Object.assign(new Error(cursor ? `${hold} — not sent` : `${hold} — not sent; answer it in the terminal or the chat's card, then send again`), { cursorHold: true });
      }
      await deliverToPane(tmuxName, text, enter, force ? null : shellCheck, intoShell ? null : cursor ? () => cursorEnterHold(tmuxName, backend) : () => claudeEnterHold(tmuxName, text));
    });
    monitors.get(id)?.wake();   // input landed: capture at full rate again
  } catch (e) {
    if (e.shell) return res.status(409).json({ error: `agent exited while the message was in flight — pane is now a ${e.shell} prompt; nothing pasted`, shell: e.shell });
    if (e.cursorHold) return res.status(409).json({ error: e.message });
    if (e.enterHeld) return res.status(409).json({ error: e.message, pasted: true });
    if (e.pasted) return res.status(409).json({ error: e.captureFailed ? e.message : `the text was pasted but Enter may not have landed (${e.message}) — the terminal (Primary) shows whether it went`, pasted: true, uncertain: true });
    if (e.piUncertain) return res.status(504).json({ error: e.message, uncertain: true });
    if (e.piRefused) return res.status(409).json({ error: e.message });
    return res.status(500).json({ error: e.message });
  }
  const sent = sessions.get(id);
  if (sent?.autostartPending) { delete sent.autostartPending; saveAgent(sent); } // an untyped autostart task is the operator's now
  res.json({ ok: true, bytes: Buffer.byteLength(text), ...(viaPi ? { via: "pi" } : {}) });
});

function paneShellCheck(tmuxName) {
  return () => {
    const fg = (tmuxSafe(["display-message", "-t", tmuxName, "-p", "#{pane_current_command}"]) || "").trim();
    return !fg || isShellCmd(fg) ? fg || "(unknown)" : null;
  };
}

// Does the screen show a turn running? A strong indicator (an executing tool,
// a retry) says so at once; a `stale` one — a spinner line that may be a
// leftover above the prompt — only if the screen moves: a live spinner and its
// timer redraw within a second, a leftover never does. An unreadable second
// look counts as a turn (hold, ask again).
async function turnOnScreen(tmuxName, lines) {
  const snap = detectState(lines);
  // claude's refusal at its empty prompt (Model unavailable, …) is no turn —
  // unless a retry banner says claude is still trying on its own.
  if (snap.state === "blocked") return !OUTBOX_SWITCH_BLOCKS.has(snap.blockReason) || lines.some(retryBannerLine);
  if (snap.state !== "working") return false;
  if (!snap.stale) return true;
  await new Promise((r) => setTimeout(r, 1100));
  try { return (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })) !== lines.join("\n"); }
  catch { return true; }
}

// Is claude at its own input prompt, with the input box empty? An idleOnly
// entry (/model, /effort) goes only there: not into a full-screen editor or
// pager (alternate screen — the detector calls claude's prompt editor idle),
// not into anything that is not claude's ❯ input line near the bottom of what
// is drawn, and not onto a draft the operator left in the box (the paste would
// join it and Enter submit both). claude's own suggestion in an empty box is
// drawn dim (SGR 2, claude 2.1.x) — that is no draft. Read with -e for the
// attributes. An unreadable probe is "no" — held, asked again next second.
const PROMPT_TAIL_ROWS = 16;
const SGR_RE = /\x1b\[([0-9;]*)m/y;
export function promptInputEmpty(styledLine) {
  const at = styledLine.indexOf("❯");
  if (at < 0) return false;
  let dim = false;
  for (let i = at + 1; i < styledLine.length;) {
    SGR_RE.lastIndex = i;
    const m = SGR_RE.exec(styledLine);
    if (m) {
      const ps = m[1] === "" ? ["0"] : m[1].split(";");
      for (let k = 0; k < ps.length; k++) {
        const p = ps[k];
        // 38/48/58 take a colour as their own parameters (5;n or 2;r;g;b) — a
        // "2" there is a colour mode, never dim.
        if (p === "38" || p === "48" || p === "58") { k += ps[k + 1] === "5" ? 2 : ps[k + 1] === "2" ? 4 : 1; continue; }
        if (p === "0" || p === "22") dim = false;
        else if (p === "2") dim = true;
      }
      i = SGR_RE.lastIndex;
      continue;
    }
    if (styledLine[i] === "\x1b") return false; // another escape: not a shape we know
    if (!/\s/.test(styledLine[i]) && !dim) return false;
    i++;
  }
  return true;
}
async function atClaudePrompt(tmuxName) {
  let styled;
  try {
    const alt = (await tmuxAsync(["display-message", "-t", tmuxName, "-p", "#{alternate_on}"], { timeout: 2000 })).trim();
    if (alt !== "0") return false;
    styled = (await tmuxAsync(["capture-pane", "-e", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n");
  } catch { return false; }
  const plain = (l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  let end = styled.length;
  while (end > 0 && !plain(styled[end - 1]).trim()) end--;
  for (let i = end - 1; i >= Math.max(0, end - PROMPT_TAIL_ROWS); i--) {
    const t = plain(styled[i]).trim();
    if (!/^❯/.test(t) || /^❯\s+\d+\./.test(t)) continue;
    // The input box is the ❯ row and its continuation rows, down to claude's
    // ──── border (a draft may start with a newline: "❯" alone, text below).
    if (!promptInputEmpty(styled[i])) return false;
    for (let j = i + 1; j < end; j++) {
      if (/^─{3,}/.test(plain(styled[j]).trim())) break;
      if (!promptInputEmpty("❯" + styled[j])) return false;
    }
    return true;
  }
  return false;
}

// One outbox entry into the pane. Runs under the agent's pane lock; the entry
// is already marked `sending` by the caller (synchronously, so a dispatcher
// tick cannot pick it a second time while the lock is held by someone else).
// Ends `handed` (pasted + Enter) or `failed` with the reason; saved both ways.
// On every path (the dispatcher, a when:"auto" or when:"now" POST, "Send
// now") the pane is captured under the lock and a dialog on it — one the
// detector has not read yet, its verdict is up to a tick behind the screen —
// or a screen that cannot be read puts the entry back to `queued` instead of
// pasting into the dialog's field, and the screen is read again before the
// Enter.
// Does this message go to a Pi agent through Hadron's extension? Yes when the
// channel is connected and the text is a message for the model — Pi's own
// commands (/tree, /compact) and bash lines (!ls) are typed at its prompt
// (sendUserMessage would hand them to the model as prose) and go by paste.
// A Pi whose extension sends events but never polls is the silent-failure
// case: warned once, flagged for `hadron doctor`, and pasted into as before.
// Not yet a finding: a Pi that just (re)started posts session_start before its
// first poll, and after a server restart the extension is in its backoff (up to
// 10 s) — only events with no poll for PI_CONTROL_MISSING_MS in a row warn.
const PI_CONTROL_MISSING_MS = 15000;
const piControlMissingSince = new Map();
function piChannelFor(s, text) {
  if (s.backend !== "pi") return false;
  if (piControl.connected(s.id)) { piControlMissingSince.delete(s.id); return !piTypedOnly(text); }
  const ev = s.piEvent, now = Date.now();
  if (!ev || now - ev.at >= 10 * 60 * 1000 || now - piControl.lastPollAt(s.id) <= PI_CONTROL_GAP_MS * 2) { piControlMissingSince.delete(s.id); return false; }
  if (!piControlMissingSince.has(s.id)) piControlMissingSince.set(s.id, now);
  if (now - piControlMissingSince.get(s.id) >= PI_CONTROL_MISSING_MS) {
    warnOnce(`pi-control:${s.id}`, `[outbox] Pi agent ${s.id}: Hadron's Pi extension sends events but its control channel is not connected (an older extension?) — messages go by paste; \`hadron doctor\` has the note`);
  }
  return false;
}

// Why the last delivery of an entry held it (runtime only): the "Send now"
// answer names it.
const outboxHoldWhy = new WeakMap();
// An auto entry the SCREEN held (a dialog, an unreadable pane) while the
// detector let it through: past this long it is said once in the log and on
// `hadron doctor` — a hold that never ends is a feature silently off.
const OUTBOX_HOLD_WARN_MS = Number(process.env.HADRON_OUTBOX_HOLD_WARN_MS) || 60000;
function noteOutboxHold(s, reason) {
  // held on every dispatcher pass in a row (1 s apart; a pass skipped while the
  // detector reads blocked is a new hold)
  if (!s.outboxHold || Date.now() - s.outboxHold.lastAt > 5000) s.outboxHold = { since: Date.now(), reason };
  s.outboxHold.reason = reason;
  s.outboxHold.lastAt = Date.now();
  if (Date.now() - s.outboxHold.since >= OUTBOX_HOLD_WARN_MS) {
    s.outboxHold.warned = true;
    warnOnce(`outbox-hold:${s.id}`, `[outbox] ${s.id}: a queued message has been held for over ${Math.round(OUTBOX_HOLD_WARN_MS / 1000)} s — ${reason}; \`hadron doctor\` has the note`);
  }
}
// sendNow: the operator's word ("Send now", a when:"now" POST) — it skips the
// wait for the turn to end, never the dialog check: a claude screen showing a
// dialog (or one that cannot be read) keeps the entry queued.
async function deliverOutboxEntry(s, entry, { auto = false, sendNow = false, usage = false } = {}) {
  const tmuxName = tmuxSessionName(s.id);
  delete entry.error;
  try { await saveAgentLocked(s); } catch {}
  try {
    if (tmuxSafe(["has-session", "-t", tmuxName]) === null) throw new Error("agent tmux session is not running");
    const shellCheck = paneShellCheck(tmuxName);
    const shell = shellCheck();
    if (shell) throw Object.assign(new Error(`agent is not running — its pane is at a ${shell} prompt`), { shell });
    // An idleOnly entry (a slash command from the composer bar) is re-judged
    // under the lock — on every path, "Send now" included: only at claude's
    // prompt, never mid-turn and never right after a paste that may have
    // started a turn the detector has not read yet.
    const idleHold = entry.idleOnly && (!outboxSwitchable(s) || outboxRecentlyHanded(s.outbox) || staleSettled(s.id));
    // Order: an entry queued ahead of this one (a picker held a moment ago
    // while this delivery waited for the lock) goes first — never overtaken.
    const idx = s.outbox.indexOf(entry);
    const cur = currentConversationId(s);
    const behind = auto && idx > 0 && outboxHeldBehind(s, entry, s.outbox.slice(0, idx), (e) => outboxEntryStale(e, cur));
    // Pi with Hadron's extension connected: the text goes through
    // pi.sendUserMessage — no keystrokes, so no screen to judge (a draft in
    // Pi's editor stays the operator's; a dialog cannot take it as its
    // answer). A dialog still holds an auto entry, like any blocked agent.
    if (piChannelFor(s, entry.text)) {
      if (behind || (auto && s.state === "blocked")) {
        entry.state = "queued";
        try { await saveAgentLocked(s); } catch (e) { entry.saveError = e; }
        return entry;
      }
      const r = await piControl.command(s.id, "send", { text: entry.text });
      if (r.ok) {
        monitors.get(s.id)?.wake();
        delete s.autostartPending;
        entry.state = "handed"; entry.handedAt = new Date().toISOString();
        // Steered into a running turn: Pi records it when it takes it.
        entry.handedWhile = r.value?.as === "steer" ? "working" : "prompt";
        try { await saveAgentLocked(s); } catch (e) { console.error(`[outbox] ${s.id}: could not save: ${e.message}`); }
        return entry;
      }
      // Never handed to the extension (it went away): the paste below.
      if (!r.notDelivered && !r.notConnected) {
        if (r.noAnswer) { entry.state = "uncertain"; entry.error = "Hadron's Pi extension took it but did not answer — the terminal (Primary) shows whether it went"; }
        else { entry.state = "failed"; entry.error = `Pi refused it: ${r.error}`; }
        try { await saveAgentLocked(s); } catch (e) { console.error(`[outbox] ${s.id}: could not save: ${e.message}`); }
        return entry;
      }
    }
    const cursor = isScreenBackend(s.backend);
    // cursor-agent (and Pi) is re-read on EVERY path, "Send now" included: Enter on its
    // approval box answers it (runs the command) and the text is lost.
    // `usage`: the dispatcher's attempt after a usage-limit reset — the pane
    // still reads blocked, so it is judged like an idleOnly entry: claude's
    // empty ❯ prompt on screen, no dialog, no draft, no editor, no retry banner,
    // and the FRESH screen still shows a subscription-window usage limit. The
    // dispatcher picked it before the lock wait; a block that changed meanwhile
    // (Login needed, Context full, an API error) puts it back, nothing typed.
    const wantedUsage = usage;
    usage = usage && !cursor && usageReady(s, Date.now(), entry.id);
    if (wantedUsage && !usage) {
      entry.state = "queued";
      try { await saveAgentLocked(s); } catch (e) { entry.saveError = e; }
      return entry;
    }
    if (auto || sendNow || entry.idleOnly || cursor) {
      // The detector's verdict is a tick behind and a quiet pane is captured only
      // every 5th tick: read the screen now. A dialog holds the entry — and so
      // does a tmux that does not answer: an unknown screen is never pasted into
      // and never a failure, the dispatcher asks again next second.
      let lines = null, cursorSnap = null;
      try {
        if (cursor) ({ lines, snap: cursorSnap } = await readCursorPane(tmuxName, s.backend));
        else lines = (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n");
      }
      catch (e) {
        // Silent-failure rule: a capture that keeps failing holds every auto
        // message for this agent — say so (log + doctor) and ask less often.
        s.outboxCaptureFails = (s.outboxCaptureFails || 0) + 1;
        s.outboxCaptureRetryAt = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(s.outboxCaptureFails, 5));
        warnOnce(`outbox-capture:${s.id}`, `[outbox] ${s.id}: the pane could not be captured (${e.message}) — queued messages are held until it can; \`hadron doctor\` has the note`);
      }
      if (lines) { delete s.outboxCaptureFails; delete s.outboxCaptureRetryAt; }
      const cursorHold = cursor && lines ? screenPasteHold(cursorSnap, s.backend) : null;
      let usageHold = null;
      const dialogHold = !cursor && lines ? claudeDialogHold(lines) : null;
      if (usage) usageHold = !lines ? "the pane could not be captured"
        : behind ? "an earlier message is still queued"
        : dialogHold ? "a dialog is on screen"
        : !usageScreen(lines, s.usageWindow) ? "the pane no longer shows the usage limit"
        : !(await atClaudePrompt(tmuxName)) ? "claude's empty prompt is not on screen (a draft in its box, an editor, or the prompt off screen)"
        : await turnOnScreen(tmuxName, lines) ? "a turn or a retry is running"
        : null;
      if (usage ? usageHold : (!lines || idleHold || behind || (cursor ? cursorHold : dialogHold) || (!cursor && entry.idleOnly && (!(await atClaudePrompt(tmuxName)) || await turnOnScreen(tmuxName, lines))))) {
        entry.state = "queued";
        if (usage) {
          s.outboxHoldRetryAt = Date.now() + 2000;
          if (!s.usageHold || s.usageHold.reason !== usageHold) s.usageHold = { reason: usageHold, since: Date.now() };
          const due = usageDueAt(s, entry.id);
          if (due !== null && Date.now() - due > USAGE_HOLD_WARN_MS) {
            warnOnce(`usage-hold:${s.id}`, `[outbox] ${s.id}: the usage limit has reset but the queued message is still held — ${usageHold}; \`hadron doctor\` has the note`);
          }
        }
        const why = usage ? null : !lines ? "the pane could not be read" : cursorHold ? cursorHold : dialogHold ? `claude is showing a dialog (${dialogHold})` : null;
        if (why) outboxHoldWhy.set(entry, why); else outboxHoldWhy.delete(entry);
        if (why && auto && !entry.idleOnly) noteOutboxHold(s, why);
        // A cursor screen can hold for long (a draft, an unknown screen) while the
        // detector reads idle: the dispatcher asks again in 2 s, not every second.
        if (cursorHold) s.outboxHoldRetryAt = Date.now() + 2000;
        // Not persisted = not queued (same rule as the non-dispatchable branch):
        // the caller decides what a failed save means on its path.
        try { await saveAgentLocked(s); } catch (e) { entry.saveError = e; }
        return entry;
      }
    }
    // Read again between the paste and the Enter wherever the screen was read
    // before it: a dialog that came up in between gets no Enter.
    await deliverToPane(tmuxName, entry.text, true, shellCheck, cursor ? () => cursorEnterHold(tmuxName, s.backend) : auto || sendNow || entry.idleOnly ? () => claudeEnterHold(tmuxName, entry.text) : null);
    monitors.get(s.id)?.wake();
    delete s.outboxHold;
    delete s.autostartPending; // the operator sent something: an untyped autostart task is theirs now
    entry.state = "handed"; entry.handedAt = new Date().toISOString();
    // Pasted into a working pane: claude takes it with its next step and
    // records it as a prompt then (staging 2026-11-08) — the chat view words
    // the wait by this.
    entry.handedWhile = s.state === "working" ? "working" : "prompt";
    // An attempt made (server/outbox.js: at most USAGE_ATTEMPTS per reset).
    if (usage) markUsageTry(s, entry.id, true);
  } catch (e) {
    // A timed send counts as an attempt whether or not the paste went in. One
    // that failed before anything was pasted stays queued: the same entry is
    // tried once more (server/outbox.js), never the next one.
    if (usage) markUsageTry(s, entry.id, Boolean(e.pasted));
    if (usage && !e.pasted) {
      entry.state = "queued";
      console.error(`[outbox] ${s.id}: the send after the usage-limit reset failed before the paste (${e.message}) — kept queued`);
    } else if (e.pasted) { entry.state = "uncertain"; entry.error = e.enterHeld || e.captureFailed ? e.message : "the text was pasted but Enter may not have landed — the terminal (Primary) shows whether it went"; }
    else { entry.state = "failed"; entry.error = e.shell ? `agent is not running — its pane is at a ${e.shell} prompt` : e.message; }
  }
  try { await saveAgentLocked(s); } catch (e) { console.error(`[outbox] ${s.id}: could not save: ${e.message}`); }
  return entry;
}

// Tests only: while the file HADRON_TEST_USAGE_PICK_HOLD names exists, a
// usage-limit delivery the dispatcher picked waits INSIDE the pane lock (≤ 15 s)
// — the window in which the pane's block can change under it, made deterministic.
async function usagePickHold() {
  const f = process.env.HADRON_TEST_USAGE_PICK_HOLD;
  for (let t = 0; f && t < 150 && existsSync(f); t++) await new Promise((r) => setTimeout(r, 100));
}

// Queued entries go out, oldest first, once the agent is at its prompt; handed
// ones are forgotten after their TTL. One timer for every agent.
function startOutboxDispatcher() {
  setInterval(() => {
    // Usage-limit reset times from claude's statusline receipt — read once per
    // tick, and only while some claude agent is blocked on its usage limit.
    let quota;
    for (const s of sessions.values()) {
      const armed = usageLimitBlock(s) && Boolean(s.usageWindow) && builtinClaude(s);
      if (armed && quota === undefined) quota = readClaudeQuota();
      trackUsageLimit(s, armed ? quota : null, Date.now(), { armed });
    }
    fireQueuedHandoffs();
    for (const s of sessions.values()) {
      if (!Array.isArray(s.outbox) || !s.outbox.length) { if (s.usageHold?.switch) delete s.usageHold; continue; }
      const pruned = pruneOutbox(s.outbox);
      if (pruned.length !== s.outbox.length) {
        if (pruned.length) s.outbox = pruned; else delete s.outbox;
        saveAgentLocked(s).catch((e) => console.error(`[outbox] ${s.id}: could not save: ${e.message}`));
        if (!s.outbox) continue;
      }
      if (s.outbox.some((e) => e.state === "sending") || handoffWaiting(s)) continue;
      const cur = currentConversationId(s);
      const queued = s.outbox.filter((e) => e.state === "queued" && !outboxEntryStale(e, cur));
      let next = queued[0];
      // A switch may go past ordinary messages held by a block it can end.
      if (next && !next.idleOnly && outboxSwitchBlock(s)) next = queued.find((e) => e.idleOnly) || next;
      if (!next) delete s.outboxHold;
      const verdictSeen = monitors.get(s.id)?.verdictSeen;
      // The usage limit has reset (per the receipt): the head ordinary entry
      // goes out as if claude were at an idle prompt — once per reset.
      const usage = Boolean(next && !next.idleOnly && verdictSeen && usageReady(s, Date.now(), next.id));
      // …unless a switch ahead of that entry is the next: said, not silent.
      const switchDue = verdictSeen ? usageSwitchHold(s, next, queued.find((e) => !e.idleOnly)?.id) : null;
      if (switchDue !== null && Date.now() - switchDue > USAGE_HOLD_WARN_MS) warnOnce(`usage-hold:${s.id}`, `[outbox] ${s.id}: the usage limit has reset but the queued message is still held — a queued switch goes first; \`hadron doctor\` has the note`);
      if (!next || !(usage || outboxEntryReady(s, verdictSeen, next))) continue;
      if ((next.idleOnly || usage) && outboxRecentlyHanded(s.outbox)) continue;
      if (next.idleOnly && staleSettled(s.id)) continue;
      if (s.outboxCaptureRetryAt && Date.now() < s.outboxCaptureRetryAt) continue; // capture failing: backed off
      if (s.outboxHoldRetryAt && Date.now() < s.outboxHoldRetryAt) continue;       // cursor screen held it: backed off
      next.state = "sending";
      withPaneLock(s.id, async () => { if (usage) await usagePickHold(); return deliverOutboxEntry(s, next, { auto: true, usage }); })
        .then((e) => { if (e?.saveError) { console.error(`[outbox] ${s.id}: held entry not saved: ${e.saveError.message}`); delete e.saveError; } }) // still queued in memory and on disk from before — retried next tick
        .catch((e) => console.error(`[outbox] ${s.id}: ${e.message}`));
    }
  }, 1000).unref();
}

// The outbox whole (text unclipped) and cancel/dismiss of one entry.
app.get("/api/sessions/:id/outbox", (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  res.json({ outbox: outboxOut(s) });
});
// "Send now": a queued entry goes out at the operator's word without waiting
// for the turn to end (claude takes mid-turn input itself). The screen is read
// under the pane lock first and again before the Enter: a dialog on it (or a
// pane that cannot be read) keeps the entry queued — 202 with the reason.
// Answers like POST /message: 200 handed, 409 failed with the entry.
app.post("/api/sessions/:id/outbox/:entryId/send", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const id = req.params.id;
  const s = sessions.get(id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  const entry = (Array.isArray(s.outbox) ? s.outbox : []).find((e) => e.id === req.params.entryId);
  if (!entry) return res.status(404).json({ error: "no such outbox entry" });
  if (entry.state !== "queued") return res.status(409).json({ error: `this message is ${entry.state}, not queued`, entry });
  if (outboxEntryStale(entry, currentConversationId(s))) return res.status(409).json({ error: "this message was written for an earlier conversation — take it back into the composer first", entry: { ...entry, stale: true } });
  if (handoffWaiting(s)) return res.status(202).json({ ok: true, queued: true, entry, error: "the handoff to this agent has not arrived yet — it is still queued and goes after it" });
  entry.state = "sending";
  const done = await withPaneLock(id, () => deliverOutboxEntry(s, entry, { sendNow: true }));
  const why = outboxHoldWhy.get(done);
  if (done.state === "queued" && !isScreenBackend(s.backend) && why) { delete done.saveError; return res.status(202).json({ ok: true, queued: true, entry: done, error: `${why} — nothing was typed, it is still queued; answer the dialog in the terminal or the chat's card` }); }
  if (done.state === "queued") { delete done.saveError; return res.status(202).json({ ok: true, queued: true, entry: done, error: s.backend === "cursor" ? "cursor-agent's screen is not its empty input box (an approval, a draft, or a screen Hadron cannot read) — it is still queued" : s.backend === "pi" ? "Pi's screen is not its empty input box (a dialog, a draft, or a screen Hadron cannot read) — it is still queued" : s.backend === "codex" ? "codex's screen is not its empty input box (an approval, a draft, or a screen Hadron cannot read) — it is still queued" : "a model/effort switch goes only at claude's prompt — it is still queued" }); }
  if (done.state !== "handed") return res.status(409).json({ error: done.error, entry: done });
  res.json({ ok: true, entry: done });
});

app.delete("/api/sessions/:id/outbox/:entryId", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!s || s.archived) return res.status(404).json({ error: "agent not found" });
  const list = Array.isArray(s.outbox) ? s.outbox : [];
  const entry = list.find((e) => e.id === req.params.entryId);
  if (!entry) return res.status(404).json({ error: "no such outbox entry" });
  if (entry.state === "sending") return res.status(409).json({ error: "this message is being delivered right now" });
  const rest = list.filter((e) => e !== entry);
  if (rest.length) s.outbox = rest; else delete s.outbox;
  try { await saveAgentLocked(s); } catch (e) { return res.status(500).json({ error: `could not save: ${e.message}` }); }
  res.json({ ok: true, removed: entry.state });
});

// The text reaches tmux via a temp file (load-buffer), never argv or a shell —
// length and content are unconstrained. Unique buffer name so concurrent
// deliveries can't clobber each other; -d reclaims it on paste. Shared by the
// message API and the auto-resume path (resume.js).
// guard: optional () => shellName|null, consulted after the buffer is loaded
// and immediately before the paste — the last possible moment to notice the
// target became a shell. Throws { shell } and reclaims the buffer.
// A cursor pane's screen + its title (Grok states an approval it is waiting
// on there — cursor-state.js grokTitle): the title can only add a hold. A
// capture that fails throws; a title read that fails is no title.
async function readCursorPane(tmuxName, backend = "cursor") {
  if (backend === "pi") {
    const lines = (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n");
    return { lines, snap: detectPiState(lines) };
  }
  const [out, title] = await Promise.all([
    tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 }),
    tmuxAsync(["display-message", "-p", "-t", tmuxName, "#{pane_title}"], { timeout: 2000 }).then((t) => t.replace(/\n$/, ""), () => undefined),
  ]);
  const lines = out.split("\n");
  return { lines, snap: (backend === "codex" ? detectCodexState : detectCursorState)(lines, { title }) };
}
// cursor-agent: the screen right before Enter. An approval box that came up
// between the paste and the Enter would take the Enter as "Run (once)".
async function cursorEnterHold(tmuxName, backend = "cursor") {
  let snap;
  try { snap = (await readCursorPane(tmuxName, backend)).snap; }
  catch { return "the pane could not be read"; }
  return snap.state === "blocked" || snap.state === "unknown" ? screenPasteHold(snap, backend) : null;
}
// claude: the screen read now — a dialog on it (claudeDialogHold) holds the
// keystrokes. An unreadable pane holds too: nothing is typed into a screen
// nobody has seen. Used before a paste and again between paste and Enter (a
// permission dialog that came up in between would take the Enter as "Yes").
async function claudePaneHold(tmuxName) {
  let lines;
  try { lines = (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n"); }
  catch { return "the pane could not be read"; }
  const hold = claudeDialogHold(lines);
  return hold ? `agent is showing a dialog (${hold})` : null;
}
// claude, between the paste and the Enter: a dialog on screen now holds the
// Enter (claudeDialogHold). The text just pasted sits in claude's composer: an
// option block inside a box that holds exactly the pasted text, every row of
// it, is that text ("1. fix …", a quoted menu), no hold; detectState never
// reads the composer's rows as a dialog (server/composer.js).
// A capture that fails throws: deliverToPane reports it as its own error.
// One read is one frame: claude redraws its box and footer while it takes a
// paste in, and a frame in between can read like a dialog. A first read that
// shows no dialog sends Enter. After a held read the screen is read again,
// ENTER_HOLD_GAP_MS apart, up to ENTER_HOLD_READS reads in all, and Enter goes
// only after TWO clear reads in a row (no dialog, the box holding exactly the
// paste): one clear frame between two frames of a real dialog never lets
// Enter in. A dialog that stays keeps the hold. The log names the pane and
// the rule that held, never the screen.
const ENTER_HOLD_READS = 5;
const ENTER_HOLD_GAP_MS = 600;
async function claudeEnterHold(tmuxName, pasted = "") {
  const r = await enterHoldReads(
    async () => claudeDialogHoldRule((await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n"), { pasted }),
    { reads: ENTER_HOLD_READS, gapMs: ENTER_HOLD_GAP_MS },
  );
  if (!r.first) return null;
  if (!r.hold) {
    console.log(`[message] ${tmuxName}: the screen read as a dialog (${r.first}) after the paste and read clear twice in a row by read ${r.n} — Enter sent`);
    return null;
  }
  console.log(`[message] ${tmuxName}: Enter not sent — the screen read as a dialog (${r.last}${r.last === r.first ? "" : `, first ${r.first}`}) and did not read clear twice in a row within ${r.n} reads over ${((r.n - 1) * ENTER_HOLD_GAP_MS / 1000).toFixed(1)} s`);
  return "agent is showing a dialog (Needs input)";
}
// Test hook: a pasted text containing this marker finds the step after the
// paste failing — the pre-Enter capture where there is one, else the Enter.
const TEST_ENTER_FAIL = process.env.HADRON_TEST_ENTER_FAIL || "";
// The paste guard of a screen-read backend (null = safe to paste).
const screenPasteHold = (snap, backend) => (backend === "pi" ? piPasteHold(snap) : backend === "codex" ? codexPasteHold(snap) : cursorPasteHold(snap));

async function deliverToPane(tmuxName, text, enter = true, guard = null, beforeEnter = null) {
  const dir = mkdtempSync(join(tmpdir(), "hadron-msg-"));
  const file = join(dir, "text");
  const buf = `hadron-msg-${Date.now()}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(file, text);
    await tmuxAsync(["load-buffer", "-b", buf, file]);
    const shell = guard ? await guard() : null;
    if (shell) throw Object.assign(new Error(`pane is a ${shell} prompt`), { shell });
    await tmuxAsync(["paste-buffer", "-p", "-d", "-b", buf, "-t", tmuxName]);
  } catch (e) {
    tmuxSafe(["delete-buffer", "-b", buf]);
    throw e;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (enter) {
    await new Promise((r) => setTimeout(r, 250));
    // The text is in claude's input box from here on: a failure now is NOT
    // "not delivered" — a retry would paste it a second time, concatenated.
    const testFail = TEST_ENTER_FAIL && text.includes(TEST_ENTER_FAIL);
    let held = null;
    try {
      if (testFail && beforeEnter) throw new Error("capture failed (test hook)");
      held = beforeEnter ? await beforeEnter() : null;
    } catch (e) {
      throw Object.assign(new Error(`the text was pasted but the pane could not be read before Enter (${e.message}), so Enter was not sent — the terminal (Primary) shows the text in the input box; Enter there submits it`), { pasted: true, captureFailed: true });
    }
    if (held) throw Object.assign(new Error(`the text was pasted but Enter was not sent: ${held} — Primary shows where the text is`), { pasted: true, enterHeld: true });
    try {
      if (testFail) throw new Error("send-keys failed (test hook)");
      await tmuxAsync(["send-keys", "-t", tmuxName, "Enter"]);
    } catch (e) { throw Object.assign(e, { pasted: true }); }
  }
}

// Paste-to-upload: raw bytes in, server-constructed absolute path out. The
// client supplies NO path — an image's extension comes from a Content-Type
// whitelist, any other file's from the X-Upload-Ext header checked against
// UPLOAD_FILE_EXTS, the directory from workspace + agent id, so there is no
// traversal surface. No svg / html: script vectors. A non-image upload without
// X-Upload-Ext is 415 (the desktop composer's large text paste relies on it).
const UPLOAD_EXTS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const UPLOAD_FILE_EXTS = new Set(["txt", "md", "csv", "tsv", "json", "jsonl", "log", "pdf", "zip", "gz", "tar", "py", "ipynb", "js", "ts", "tsx", "jsx", "sh", "sql", "yaml", "yml", "toml", "r", "go", "rs", "java", "c", "h", "cpp", "diff", "patch"]);
const UPLOAD_FILE_TYPE = (ct) => ct === "application/octet-stream" || ct === "application/pdf" || ct.startsWith("text/");
const uploadCt = (req) => (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
app.post("/api/sessions/:id/upload", express.raw({ type: (req) => { const ct = uploadCt(req); return ct.startsWith("image/") || (UPLOAD_FILE_TYPE(ct) && !!req.headers["x-upload-ext"]); }, limit: "12mb" }), (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  if (!sessions.has(id)) return res.status(404).json({ error: "session not found" });
  const ct = uploadCt(req);
  let ext = UPLOAD_EXTS[ct], prefix = "img";
  if (!ext && UPLOAD_FILE_TYPE(ct)) {
    const want = String(req.headers["x-upload-ext"] || "").toLowerCase();
    if (!want) return res.status(415).json({ error: `unsupported type: ${ct}` });
    if (!/^[a-z0-9]{1,8}$/.test(want) || !UPLOAD_FILE_EXTS.has(want)) return res.status(415).json({ error: `.${want.slice(0, 8)} files cannot be attached` });
    ext = want; prefix = "file";
  }
  if (!ext) return res.status(415).json({ error: `unsupported image type: ${ct || "(none)"}` });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) return res.status(400).json({ error: "empty body" });
  const dir = join(getWorkspaceDir(), ".hadron", "uploads", id);
  const rand = randomBytes(4).readUInt32BE(0).toString(36).padStart(4, "0").slice(-4);
  const file = join(dir, `${prefix}-${Date.now()}-${rand}.${ext}`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, req.body);
    res.json({ ok: true, path: file, bytes: req.body.length });
  } catch (e) {
    res.status(500).json({ error: "write failed" });
  }
});

// ═══ ANNOTATIONS API (v0.8 review loop) ═══
// Store + transition logic live in server/annotations.js; routes only validate the
// agent and map { error, status } results. State transitions go through dedicated
// endpoints only — PATCH cannot move a comment's lifecycle.

function annotationAgent(req, res) {
  const { id } = req.params;
  if (!isValidId(id)) { res.status(400).json({ error: "invalid id" }); return null; }
  if (!sessions.has(id)) { res.status(404).json({ error: "session not found" }); return null; }
  return id;
}

// The dispatch is ONE literal trigger line — comment content never crosses tmux
// send-keys (it lives in the sidecars; the agent pulls it via `hadron annotations ls`).
// A done the detector settled from a stale spinner that is still on screen
// (StateDetector.staleSettledOnScreen): the turn may still be running, so a
// handoff and an idle-only outbox entry (a /model pick) wait as for `working`.
function staleSettled(id) {
  return !!monitors.get(id)?.staleSettledOnScreen;
}

async function dispatchReviewTrigger(id) {
  // /hadron-review is a claude skill, and an Enter typed blind into cursor-agent
  // could answer its approval box: the comments stay saved, nothing is typed.
  if (isScreenBackend(sessions.get(id)?.backend)) throw new Error(`${{ pi: "Pi", codex: "codex" }[sessions.get(id).backend] || "cursor"} agents have no /hadron-review — the comments are saved; tell the agent to read them`);
  // Typed only into claude at rest, under the pane lock (never interleaved with
  // an outbox paste): not into a bare shell (it would run as a command), not
  // onto a dialog (the Enter answers it), not mid-turn (claude would queue it
  // as prompt text). Each refusal is the annotation's dispatchError; Retry
  // sends it again.
  const tmuxName = tmuxSessionName(id);
  await withPaneLock(id, async () => {
    const shell = paneShellCheck(tmuxName)();
    if (shell) throw new Error(`agent is not running — its pane is at a ${shell} prompt; the comments are saved, nothing was typed`);
    let lines;
    try { lines = (await tmuxAsync(["capture-pane", "-t", tmuxName, "-p"], { timeout: 2000 })).split("\n"); }
    catch { throw new Error("the pane could not be read — nothing was typed; retry the dispatch"); }
    const hold = claudeDialogHold(lines);
    if (hold) throw new Error(`agent is showing a dialog (${hold}) — nothing was typed; answer it, then retry the dispatch`);
    if (await turnOnScreen(tmuxName, lines)) throw new Error("agent is mid-turn — nothing was typed; retry the dispatch once it is done");
    await tmuxAsync(["send-keys", "-t", tmuxName, "-l", "--", "/hadron-review"]);
    // Read again before the Enter, after the same 250 ms deliverToPane gives a
    // paste to land: a dialog that came up meanwhile takes no Enter.
    await new Promise((r) => setTimeout(r, 250));
    let enterHold;
    try { enterHold = await claudeEnterHold(tmuxName, "/hadron-review"); }
    catch { throw new Error("\"/hadron-review\" was typed but the pane could not be read before Enter, so Enter was not sent — Enter in the terminal (Primary) submits it"); }
    if (enterHold) throw new Error(`"/hadron-review" was typed but ${enterHold.replace(/^agent /, "the agent ")} now, so Enter was not sent — answer it in the terminal; the trigger is in the input box`);
    await tmuxAsync(["send-keys", "-t", tmuxName, "Enter"]);
  });
  monitors.get(id)?.wake();
}

function sendAnnotationResult(res, out, okStatus = 200) {
  if (out && out.error) return res.status(out.status || 500).json({ error: out.error });
  res.status(okStatus).json(out);
}

app.get("/api/sessions/:id/annotations", (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  const qp = req.query.path;
  if (typeof qp === "string" && qp.trim() && !/^https?:\/\//i.test(qp.trim())) {
    const jail = fileJail(qp.trim(), "read", { agent: id });
    if (!jail.ok) return res.status(403).json({ error: jail.error });
  }
  sendAnnotationResult(res, listAnnotations(id, { path: req.query.path, state: req.query.state || "active" }));
});

app.post("/api/sessions/:id/annotations", (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  const { path, anchor, body } = req.body || {};
  if (typeof path === "string" && path.trim() && !/^https?:\/\//i.test(path.trim())) {
    const jail = fileJail(path.trim(), "read", { agent: id });
    if (!jail.ok) return res.status(403).json({ error: jail.error });
  }
  sendAnnotationResult(res, createAnnotation(id, { path, anchor, body }), 201);
});

app.patch("/api/sessions/:id/annotations/:cid", (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  sendAnnotationResult(res, updateAnnotation(id, req.params.cid, { body: (req.body || {}).body }));
});

app.delete("/api/sessions/:id/annotations/:cid", (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  sendAnnotationResult(res, deleteAnnotation(id, req.params.cid));
});

app.post("/api/sessions/:id/annotations/send", async (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  sendAnnotationResult(res, await sendAnnotations(id, () => dispatchReviewTrigger(id)));
});

app.post("/api/sessions/:id/annotations/:cid/resolve", (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  sendAnnotationResult(res, resolveAnnotation(id, req.params.cid));
});

app.post("/api/sessions/:id/annotations/reopen", (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  sendAnnotationResult(res, reopenAnnotations(id));
});

app.post("/api/sessions/:id/annotations/retry-dispatch", async (req, res) => {
  const id = annotationAgent(req, res);
  if (!id) return;
  sendAnnotationResult(res, await retryDispatch(id, () => dispatchReviewTrigger(id)));
});

// Canonicalize a possibly-not-yet-existing absolute path: realpath the nearest
// existing ancestor and rejoin the remainder, so symlinked components resolve even
// when the leaf itself doesn't exist. Falls back to the lexical path when nothing
// on it exists.

// Every canonical form a user-typed artifact path could have been stored under,
// independent of whether the file still exists (unpin needs the deleted-file
// case): a url as is; an absolute or ~ path once; a relative path against the
// workspace and, when it differs, against the agent's cwd.
function canonicalCandidates(value, agentCwd) {
  if (/^https?:/.test(value) || value.startsWith("/") || value.startsWith("~")) return [canonicalArtifactPath(value)];
  const out = [canonicalArtifactPath(resolve(WORKSPACE, value))];
  if (agentCwd) {
    const viaCwd = canonicalArtifactPath(resolve(agentCwd, value));
    if (!out.includes(viaCwd)) out.push(viaCwd);
  }
  return out;
}

// ONE canonical stored form for file/dir artifact paths, applied unconditionally at
// write time: workspace-relative when the path lives under the workspace root,
// absolute otherwise — with "under" decided CANONICALLY (realpath), so a file
// reached through an in-workspace symlink to an outside target stores as its real
// absolute path, not a misleading workspace-relative one. Relative inputs that
// don't exist under the workspace but do under the agent's cwd resolve there first
// (people add files relative to where the agent runs). Stored paths stay
// unambiguous forever after; resolvedSession maps them back to absolute for the
// client, so client-side identity is the resolved form.
function canonicalArtifactPath(value, agentCwd) {
  if (/^https?:/.test(value)) return value;
  let abs;
  if (value.startsWith("~")) abs = resolve(value.replace(/^~/, process.env.HOME || ""));
  else if (value.startsWith("/")) abs = resolve(value);
  else {
    abs = resolve(WORKSPACE, value);
    if (agentCwd && !existsSync(abs) && existsSync(resolve(agentCwd, value))) {
      abs = resolve(agentCwd, value);
    }
  }
  const rootCanon = canonicalRealpath(resolve(WORKSPACE));
  const canonical = canonicalRealpath(abs);
  if (canonical === rootCanon) return ".";
  if (canonical.startsWith(rootCanon + "/")) return canonical.slice(rootCanon.length + 1);
  return canonical;
}

// Shared per-entry validation + canonicalization for EVERY artifact write path —
// the append endpoint, the whole-array PATCH, and the session-create seed all go
// through here, so none of them is a validation bypass. Returns { item } or
// { error }.
// `stored`: the canonical values already on the record (the whole-array PATCH
// re-runs every entry) — a file pin IN that set whose path has since become a
// folder OUTSIDE the workspace is left as the file pin it was (never a 400 that
// blocks the other entries); inside, it becomes the folder listing like a fresh
// pin would. An entry NOT on the record is a new pin and gets the fresh-pin
// rule — the PATCH is no way around what POST refuses.
function validateAndCanonicalizeArtifact(entry, agentCwd, { stored = null } = {}) {
  if (!entry || typeof entry !== "object") return { error: "artifact must be an object" };
  const { type = "file", value, label } = entry;
  if (!value || typeof value !== "string") return { error: "value (string) required" };
  if (type !== "file" && type !== "url" && type !== "dir") {
    return { error: "type must be file, url or dir" };
  }
  if (type === "url" && !isValidHttpUrl(value)) {
    return { error: "url artifact must be an absolute http(s) URL" };
  }
  // A url artifact is framed with allow-scripts + allow-same-origin: pointed at
  // Hadron itself it would run as Hadron, with the token. A url the record
  // already holds stays (a whole-array PATCH must not 400 on it; the client
  // frames a same-origin url without allow-same-origin).
  if (type === "url" && !(stored && stored.has(value)) && isOwnOrigin(new URL(value))) {
    return { error: "url artifact points at this Hadron server — pin the file instead" };
  }
  const item = { type, value };
  if (type !== "url") item.value = canonicalArtifactPath(value, agentCwd);
  // Credential stores and .hadron tokens are never pinned (a pin opens the file
  // through the jail). An entry already on the record stays: the whole-array
  // PATCH must not 400 on it, and the jail still refuses to serve it.
  // A pin grants READ, so only a path the jail would let be read can be
  // pinned (file-jail.js pinVerdict: inside the workspace, or in an allowed
  // outside root, never a credential store or a token). An entry already on the
  // record stays: the whole-array PATCH must not 400 on it, and the jail grants
  // it nothing once it no longer qualifies (the tab shows why).
  if (type !== "url" && !(stored && stored.has(item.value))) {
    // A control character in a name is a keystroke in a terminal: never pinned.
    if (CONTROL_CHARS_RE.test(value)) return { error: `${JSON.stringify(value)} has a control character in its name — rename it in the terminal to pin it` };
    const why = pinVerdict(resolve(resolveFilePath(item.value)), { workspace: WORKSPACE, raw: value });
    if (why) return { error: why };
  }
  // A "file" that is really a folder (`hadron artifacts pin <dir>`, the CLI
  // posts type file) renders as a broken tab; pin it as the live folder
  // listing it should have been. Outside the workspace the dir jail below
  // refuses it, with a message that says it is a folder.
  if (type === "file") {
    let isDir = false;
    try { isDir = statSync(resolveFilePath(item.value)).isDirectory(); } catch {}
    if (isDir && stored && stored.has(item.value) && !insideWorkspace(resolveFilePath(item.value))) {
      if (label) item.label = label;
      return { item };
    }
    if (isDir) item.type = "dir";
  }
  if (item.type === "dir") {
    // A dir artifact is a live listing of a real directory INSIDE the workspace jail
    // (agent cwds are validated inside it too). Canonical containment on the real
    // path — same symlink-safe check as /api/files/browse.
    let canonical;
    try { canonical = realpathSync(resolveFilePath(item.value)); } catch {
      return { error: "dir artifact must point to an existing directory" };
    }
    let root;
    try { root = realpathSync(WORKSPACE); } catch { return { error: "workspace root unavailable" }; }
    if (canonical !== root && !canonical.startsWith(root + "/")) {
      return { error: type === "file" ? `${value} is a folder outside the workspace — a folder artifact must be inside it` : "dir artifact must be inside the workspace" };
    }
    try {
      if (!statSync(canonical).isDirectory()) return { error: "dir artifact must point to a directory" };
    } catch { return { error: "dir artifact must point to an existing directory" }; }
    if (entry.open === true) item.open = true; // default absent = collapsed
  }
  if (label) item.label = label;
  return { item };
}

// Does the path READ as part of the workspace? A ranking hint for the Core
// list, not a jail: the path as claude named it, or its real path when it
// exists (a workspace reached through a symlinked parent), counts; a deleted
// file keeps its verdict; a symlink inside the workspace that points outside
// still counts. Lexical first, so the common case costs no stat; the realpath
// fallback for everything else (/tmp screenshots, 500 of them per agent on
// every 3-s list) is memoised per path and forgotten every 30 s (containment
// only changes when a symlink does). The dir-artifact jail is
// insideWorkspace below — realpath-only, false for a missing path — and must
// stay that way.
let workspaceReal = null;
const namedUnderCache = new Map();
setInterval(() => namedUnderCache.clear(), 30000).unref();
function namedUnderWorkspace(abs) {
  if (workspaceReal === null) { try { workspaceReal = realpathSync(WORKSPACE); } catch { workspaceReal = WORKSPACE; } }
  const under = (p, root) => p === root || p.startsWith(root.replace(/\/+$/, "") + "/");
  if (under(abs, WORKSPACE) || under(abs, workspaceReal)) return true;
  let v = namedUnderCache.get(abs);
  if (v === undefined) {
    try { v = under(realpathSync(abs), workspaceReal); } catch { v = false; }
    if (namedUnderCache.size < 20000) namedUnderCache.set(abs, v);
  }
  return v;
}

function insideWorkspace(abs) {
  try { return under(realpathSync(abs), realpathSync(WORKSPACE)); } catch { return false; }
}

// The file jail (server/file-jail.js) over this server's agents: every agent on
// record that is not archived lends its cwd, its pins and — for reads — the
// files its transcript wrote.
// The real path of each file an agent's transcript WROTE, taken when the
// transcript poll first saw the write (agent id → Map raw path → real path).
// The jail matches on these only: a parent folder swapped for a symlink after
// the write does not carry the grant to wherever the symlink points.
const writtenCanonical = new Map();
function noteWritten(s) {
  const files = s.files?.files || [];
  let m = writtenCanonical.get(s.id);
  if (!m) { m = new Map(); writtenCanonical.set(s.id, m); }
  const live = new Set();
  for (const e of files) {
    if (!(e.writes > 0) || typeof e.path !== "string") continue;
    live.add(e.path);
    if (!m.has(e.path)) m.set(e.path, canonicalRealpath(resolve(sessionFilePath(s, e.path))));
  }
  for (const k of m.keys()) if (!live.has(k)) m.delete(k);
}
function jailAgents() {
  const root = canonicalRealpath(WORKSPACE);
  const out = [];
  for (const s of sessions.values()) {
    if (s.archived) continue;
    out.push({
      cwd: s.cwd,
      recordedCwd: s.recordedCwd || null,
      pins: (s.artifacts || []).filter((a) => (a.type === "file" || a.type === "dir") && typeof a.value === "string")
        .map((a) => ({ type: a.type, abs: /^[/~]/.test(a.value) ? resolve(resolveFilePath(a.value)) : a.value === "." ? root : join(root, a.value) })),
      written: () => writtenCanonical.get(s.id)?.values() || [],
    });
  }
  return out;
}
// The jail's verdict for a path as the client named it (relative = workspace).
// A refusal carries the text the client shows and is logged once per (read or
// write, reason, agent) with the folder class only — never the path or anything in the file.
function fileJail(raw, mode, { agent = "-" } = {}) {
  const lexical = resolve(resolveFilePath(raw));
  const v = judge(lexical, { mode, workspace: WORKSPACE, agents: jailAgents });
  v.lexical = lexical;
  if (!v.ok) {
    v.error = refusalText(raw, v.reason, mode);
    warnOnce(`file-jail:${mode}:${v.reason}:${agent}`, `[file] refused a ${mode} of a path in ${v.cls} (${v.reason})${agent === "-" ? "" : ` for ${agent}`} — answered 403; logged once per kind, reason and agent`);
  }
  return v;
}

// Does this URL reach this Hadron server? Its port is Hadron's and its host is
// a name Hadron answers to (the host allowlist, or any loopback spelling), its
// host:port is an allowlist entry, or it is a name in HADRON_ALLOWED_HOSTS on
// the default port (a reverse proxy in front of Hadron). A DNS name that happens to resolve to this machine is not
// looked up.
// An IPv4-mapped IPv6 host ([::ffff:127.0.0.1], which the URL parser rewrites
// as [::ffff:7f00:1] whatever the spelling) is its embedded IPv4 address.
function mappedIPv4(name) {
  const m = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(name);
  if (!m) return name;
  const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}
function isOwnOrigin(u) {
  const name = mappedIPv4(u.hostname.toLowerCase().replace(/\.$/, ""));
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  const loopback = name === "localhost" || name.endsWith(".localhost") || name === "0.0.0.0"
    || name === "[::1]" || name === "[::]" || /^127\.\d+\.\d+\.\d+$/.test(name);
  if (port === Number(PORT) && (loopback || hostAllowlist().has(`${name}:${PORT}`))) return true;
  if (u.port && hostAllowlist().has(`${name}:${u.port}`)) return true;
  const proxied = (process.env.HADRON_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return !u.port && proxied.includes(name);
}
function isValidHttpUrl(value) {
  if (!value || typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch { return false; }
}

// Append one artifact without clobbering the array (atomic, under per-agent lock).
app.post("/api/sessions/:id/artifacts", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  if (!sessions.has(id)) return res.status(404).json({ error: "session not found" });
  const out = validateAndCanonicalizeArtifact(req.body, sessions.get(id).cwd);
  if (out.error) return res.status(400).json({ error: out.error });
  const updated = await appendAgentField(id, "artifacts", out.item);
  if (updated) sessions.get(id).artifacts = updated.artifacts;
  res.json({ ...resolvedSession(sessions.get(id)), ...pinCoverage(sessions.get(id).artifacts, out.item) });
});

// What the panel will do with a pin that overlaps a folder pin, told to the
// caller (the CLI prints it as a note): a file whose parent is a pinned dir
// renders inside that group → { coveredBy: "<dir>" } (the stored, canonical
// form); a dir that already contains file pins → { covers: N }. Nothing else.
function parentOfArtifactPath(v) {
  const li = v.lastIndexOf("/");
  if (li > 0) return v.slice(0, li);
  return v.startsWith("/") ? "/" : ".";
}
function pinCoverage(artifacts, item) {
  const arts = (artifacts || []).filter((a) => a && typeof a.value === "string");
  if (item.type === "file") {
    const parent = parentOfArtifactPath(item.value);
    return arts.some((a) => a.type === "dir" && a.value === parent) ? { coveredBy: parent } : {};
  }
  if (item.type === "dir") {
    const n = arts.filter((a) => a.type === "file" && parentOfArtifactPath(a.value) === item.value).length;
    return n ? { covers: n } : {};
  }
  return {};
}

// Remove one artifact atomically (same per-agent lock as append). Body { index,
// value }: the pair must still match server-side — a mismatch means the array
// drifted since the client rendered (a concurrent CLI append / another tab's
// remove) → 409, the client refetches and re-renders. Body { value } alone
// (`hadron artifacts unpin`, which rendered nothing): the value is put through
// the same canonicalisation as a pin (workspace-relative, then the agent's cwd,
// symlinks resolved) and the artifact it names is removed — 404 when nothing is
// pinned under that path. Never touches real files.
app.delete("/api/sessions/:id/artifacts", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  if (!sessions.has(id)) return res.status(404).json({ error: "session not found" });
  const { index, value } = req.body || {};
  const byValue = index === undefined;
  if (!byValue && (!Number.isInteger(index) || index < 0)) return res.status(400).json({ error: "index (non-negative integer) required" });
  if (!value || typeof value !== "string") return res.status(400).json({ error: "value (string) required" });
  // The client sees resolved values, the file stores canonical ones — compare both raw
  // and resolved so either form matches its own artifact and nothing else.
  let matches = (stored, given) => stored === given || resolveFilePath(stored) === resolveFilePath(given);
  if (byValue) {
    // The path that pinned a file must unpin it after the file is gone (a
    // stale pin is usually a deleted or renamed file), so the candidates are
    // built WITHOUT the existence gate canonicalArtifactPath uses to pick a
    // base: the workspace base and, when the agent's cwd differs, its cwd base.
    // When the two bases name two DIFFERENT pinned artifacts the call is
    // ambiguous → 409 naming both (removeAgentArtifact decides that under the
    // lock, on the array on disk); the absolute path `ls` prints never is.
    const cands = canonicalCandidates(value, resolveAgentCwd(sessions.get(id)));
    const base = matches;
    const matchesCand = (stored, c) => base(stored, c) || resolveFilePath(stored) === resolveFilePath(c);
    matches = (stored, given) => base(stored, given) || cands.some((c) => matchesCand(stored, c));
  }
  const out = await removeAgentArtifact(id, byValue ? null : index, value, matches);
  if (!out) return res.status(404).json({ error: "agent file not found" });
  if (out.missing) return res.status(404).json({ error: `no artifact pinned at ${value}` });
  if (out.ambiguous) return res.status(409).json({ error: `${value} names two pinned artifacts (${out.ambiguous.join(" and ")}) — unpin by the absolute path hadron artifacts ls prints` });
  if (out.conflict) return res.status(409).json({ error: "artifact index/value mismatch — refetch and retry" });
  sessions.get(id).artifacts = out.data.artifacts;
  res.json({ ok: true, artifacts: resolvedSession(sessions.get(id)).artifacts });
});

// ── Handoff between backends (C3) ──────────────────────────────────────────
// POST /api/sessions/:id/handoff {to: "cursor"|"codex"|"claude", launchCommand?}:
// "Continue in Cursor" when claude hits its usage limit, "Continue in Claude"
// on the way back. The handoff is written mechanically (server/handoff.js) —
// the source agent spends nothing on it — saved under .hadron/handoff/, and
// delivered as the first message of the linked peer agent (same cwd), created
// or revived and launched as needed. The source is parked and its queued
// messages move into the handoff (nothing is pasted into it any more).
const HANDOFF_WAIT_MS = Number(process.env.HADRON_HANDOFF_WAIT_MS) || 120000;
const handoffLocks = new Set();      // ids inside the route
const handoffPending = new Set();    // peers whose waiter is still running
const HANDOFF_BACKENDS = ["claude", "cursor", "codex"];
const HANDOFF_PROGRAM = { claude: "claude", cursor: "cursor-agent", codex: "codex" };
function backendOf(s) {
  if (s.backend === "cursor" || s.backend === "codex") return s.backend;
  return getLaunchers()[s.launchCommand || "claude"]?.kind === "claude" ? "claude" : null;
}
function handoffLauncher(to, asked) {
  const launchers = getLaunchers();
  if (asked !== undefined) {
    if (typeof asked !== "string" || launchers[asked]?.kind !== to) return { error: `launchCommand must name a ${to} launcher` };
    return { name: asked };
  }
  if (to === "cursor") {
    if (CURSOR_AGENT_PATH) return { name: "cursor" };
    const own = Object.keys(launchers).find((n) => n !== "cursor" && launchers[n]?.kind === "cursor");
    return own ? { name: own } : { error: "cursor-agent is not installed on this machine (`hadron doctor` has the row)", status: 409 };
  }
  if (to === "codex") {
    if (CODEX_PATH) return { name: "codex" };
    const own = Object.keys(launchers).find((n) => n !== "codex" && launchers[n]?.kind === "codex");
    return own ? { name: own } : { error: "codex is not installed on this machine (`hadron doctor` has the row)", status: 409 };
  }
  const def = getDefaultLaunchCommand();
  return { name: launchers[def]?.kind === "claude" ? def : "claude" };
}
// The backends a handoff from `from` would be accepted to — the route's own
// launcher lookup, memoised 2 s (it reads the workspace config) for the list.
let handoffAvail = { at: 0, list: [] };
function handoffTargets(from) {
  if (!from) return [];
  if (Date.now() - handoffAvail.at > 2000) handoffAvail = { at: Date.now(), list: HANDOFF_BACKENDS.filter((to) => !handoffLauncher(to).error) };
  return handoffAvail.list.filter((to) => to !== from);
}
// A handoff that did not arrive: on the record (doctor row) and once in the log.
// A peer whose handoff has not been queued yet (its program is still starting):
// every message to it waits, so the handoff text is always the first thing it
// reads (the phone sends the message typed with a handoff right after it).
const handoffWaiting = (s) => s?.handoff?.pending === true && s.handoff.dir === "in";
function handoffFailed(p, msg) {
  p.handoff = { ...p.handoff, error: msg.slice(0, 300) };
  delete p.handoff.pending;
  saveAgentLocked(p).catch(() => {});
  warnOnce(`handoff:${p.id}:${msg.slice(0, 40)}`, `[handoff] ${p.id}: ${msg}`);
}
// A holder of the peer id linked to another agent of this one's family
// (alpha-codex made from alpha takes alpha-cursor's handoff) — only in the same
// folder, and only when that agent links back into the family.
function familyLinked(holder, id, cwd) {
  const other = holder.handoff?.peer;
  if (!other || !isValidId(other) || handoffFamily(other) !== handoffFamily(id)) return false;
  if (realCwd(holder.cwd) !== cwd) return false;
  const o = sessions.get(other) || loadAgent(other);
  const back = o?.handoff?.peer;
  return !!back && (back === holder.id || back === id || handoffFamily(back) === handoffFamily(id));
}
function realCwd(p) { try { return realpathSync(p); } catch { return null; } }
// The live peers a handoff from s would reuse (the route's own matching), for
// the token-bearing list: whether the peer's CLI runs and the codex model it
// was launched with. A parked codex peer may still run codex.
function handoffPeersOf(s) {
  const from = backendOf(s);
  if (!from || !s.handoff?.peer) return [];
  const out = [];
  for (const to of HANDOFF_BACKENDS) {
    if (to === from) continue;
    const linked = isValidId(s.handoff.peer) ? (sessions.get(s.handoff.peer) || loadAgent(s.handoff.peer)) : null;
    const peerId = linked && backendOf(linked) === to ? s.handoff.peer : peerIdFor(s.id, to);
    const holder = isValidId(peerId) && peerId !== s.id ? sessions.get(peerId) : null;
    if (!holder || holder.archived || backendOf(holder) !== to) continue;
    if (holder.handoff?.peer !== s.id && !familyLinked(holder, s.id, realCwd(s.cwd))) continue;
    // The detector's foreground command (read every second in one batch): no tmux call per poll.
    const cmd = monitors.get(peerId)?.lastCmd;
    out.push({ backend: to, id: peerId, running: !!cmd && !isShellCmd(cmd), model: holder.codexModel || null, effort: holder.codexEffort || null });
  }
  return out;
}
// The handoff itself — the route's and the queued handoff's one code path.
// Returns { status, json } (+ busy: true when only the moment is wrong: a turn
// running, a delivery in flight, the peer mid-turn, a handoff in progress —
// a queued handoff waits on those; peer on success).
async function performHandoff(s, { to, launchCommand, model, effort } = {}) {
  const id = s.id;
  if (!HANDOFF_BACKENDS.includes(to)) return { status: 400, json: { error: "to must be \"claude\", \"cursor\" or \"codex\"" } };
  if ((model !== undefined || effort !== undefined) && to !== "codex") return { status: 400, json: { error: "model and effort are taken only with to: \"codex\"" } };
  if (effort !== undefined && model === undefined) return { status: 400, json: { error: "effort is taken only together with a model" } };
  if (model !== undefined) {
    // codex fails on an unknown model or level only at its first API call: both
    // must be in codex's own list (models_cache.json) before anything launches.
    if (typeof model !== "string" || !CODEX_MODEL_ID_RE.test(model)) return { status: 400, json: { error: "model must be 1-64 letters, digits, . _ : - (starting with a letter or digit)" } };
    const listed = readCodexModels().find((m) => m.id === model);
    if (!listed) return { status: 400, json: { error: `${model} is not in codex's model list` } };
    if (effort !== undefined && (typeof effort !== "string" || !listed.efforts.includes(effort))) return { status: 400, json: { error: `effort must be one of ${model}'s levels: ${listed.efforts.join(", ") || "(none listed)"}` } };
  }
  const from = backendOf(s);
  if (!from) return { status: 409, json: { error: "only a claude, cursor or codex agent can hand off" } };
  if (from === to) return { status: 400, json: { error: `this agent already runs ${to}` } };
  if (s.state === "working" || staleSettled(id)) return { status: 409, json: { error: "the agent is in the middle of a turn — let it finish or stop it first" }, busy: true };
  const launcher = handoffLauncher(to, launchCommand);
  if (launcher.error) return { status: launcher.status || 400, json: { error: launcher.error } };
  if (Array.isArray(s.outbox) && s.outbox.some((e) => e.state === "sending")) return { status: 409, json: { error: "a message is being delivered to this agent right now — try again in a moment" }, busy: true };
  const cwdOk = validateCwd(s.cwd);
  if (cwdOk.error) return { status: 409, json: { error: `this agent's folder cannot be used: ${cwdOk.error}` } };
  // The peer: the agent the last handoff linked when it runs `to` (a claude agent
  // that went to cursor and now goes to codex gets a codex peer of its own),
  // else <base>-cursor / <base>-codex / the base id.
  // An agent already holding that id (live or closed) is taken only when its
  // record links back to this one or to another of its family (alpha-codex made
  // from alpha takes a handoff from alpha-cursor) — never an unrelated agent of
  // the same name.
  const linked = s.handoff?.peer && isValidId(s.handoff.peer) ? (sessions.get(s.handoff.peer) || loadAgent(s.handoff.peer)) : null;
  const peerId = linked && backendOf(linked) === to ? s.handoff.peer : peerIdFor(id, to);
  if (!isValidId(peerId) || peerId === id) return { status: 409, json: { error: "this agent's id is too long to name a linked agent" } };
  const holder = sessions.get(peerId) || loadAgent(peerId);
  if (holder && holder.handoff?.peer !== id && !familyLinked(holder, id, cwdOk.cwd)) return { status: 409, json: { error: `an agent named ${peerId} already exists and is not linked to this one — close or rename it first` } };
  // A live peer that moved to another CLI since (backend-follow) is not the
  // target any more — a handoff for cursor must never be pasted into Pi.
  if (holder && !holder.archived && sessions.has(peerId) && backendOf(holder) !== to) return { status: 409, json: { error: `${peerId} now runs ${holder.backend || "another program"}, not ${HANDOFF_PROGRAM[to]} — close it or hand off from it first` } };
  if (holder && !holder.archived && sessions.has(peerId) && (holder.state === "working" || staleSettled(peerId))) return { status: 409, json: { error: `${peerId} is in the middle of a turn — let it finish first` }, busy: true };
  // codex takes its model at launch: a live codex peer cannot switch to another.
  if (model !== undefined && holder && !holder.archived && sessions.has(peerId) && (model !== holder.codexModel || (effort || null) !== (holder.codexEffort || null)) && !paneShellCheck(tmuxSessionName(peerId))()) {
    const running = holder.codexModel ? `${holder.codexModel}${holder.codexEffort ? ` (${holder.codexEffort})` : ""}` : "its default model";
    return { status: 409, json: { error: `${holder.name || peerId} is already running Codex with ${running} — hand off without a model, or close it first` } };
  }
  if (handoffLocks.has(id) || handoffLocks.has(peerId) || handoffPending.has(peerId)) return { status: 409, json: { error: "a handoff for this agent is already in progress" }, busy: true };
  handoffLocks.add(id); handoffLocks.add(peerId);
  // The queued messages leave the source now, before anything awaits — the
  // dispatcher must not paste one into the source while the handoff is built.
  // A stale entry (written for an earlier conversation) stays on the source.
  const curConv = currentConversationId(s);
  const queuedEntries = (Array.isArray(s.outbox) ? s.outbox : []).filter((e) => e.state === "queued" && !outboxEntryStale(e, curConv));
  const outboxBefore = s.outbox;
  if (queuedEntries.length) { s.outbox = s.outbox.filter((e) => !queuedEntries.includes(e)); if (!s.outbox.length) delete s.outbox; }
  let committed = false;
  try {
    // What the source was doing: its last exchanges, git's picture, its queue.
    let exchanges = [];
    if (from === "claude") {
      try { exchanges = exchangesFromItems(conversationFor(s)?.conv.items || []); } catch {}
    } else if (from === "codex") {
      try { exchanges = exchangesFromItems(codexHandoffItems(s, cwdOk.cwd)); } catch {}
    } else if (cursorStoreFor(s).dialect === "grok") {
      // Grok Build: the session the checkpoint names, else the newest one in
      // this folder with a turn in the agent's lifetime, through `grok export`.
      const since = Date.parse(s.handoff?.dir === "in" && s.handoff.at ? s.handoff.at : s.autostartedAt || "") || 0;
      const store = cursorStoreFor(s);
      const sid = (UUID_RE.test(String(s.runtime?.sessionId || "")) && store.meta(cwdOk.cwd, s.runtime.sessionId) ? s.runtime.sessionId : null)
        || store.newest(cwdOk.cwd, since ? since - 60_000 : 0)?.chatId;
      const md = sid ? await grokExport(cursorLauncherArgv(s)[0], sid, cwdOk.cwd) : null;
      if (md) exchanges = exchangesFromGrokExport(md);
    } else {
      // The chat the checkpoint names; without one, the newest written in the
      // cursor agent's own lifetime.
      const since = Date.parse(s.handoff?.dir === "in" && s.handoff.at ? s.handoff.at : s.autostartedAt || "") || 0;
      const file = (s.runtime?.sessionId && cursorTranscriptFor(cwdOk.cwd, s.runtime.sessionId, cursorProjectSlug(cwdOk.cwd))) || newestCursorTranscript(cwdOk.cwd, since ? since - 60_000 : 0);
      if (file) exchanges = exchangesFromCursorTranscript(file);
    }
    let changes = null;
    try { changes = await changesFor(s); } catch {}
    const at = new Date().toISOString();
    const dir = join(WORKSPACE, ".hadron", "handoff");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `${id}-${at.replace(/[:.]/g, "-")}.md`);
    const reason = s.state === "blocked" && s.blockReason ? s.blockReason : null;
    // The file holds the whole handoff, queued messages unclipped; the text
    // pasted into the peer is capped at HANDOFF_TEXT_MAX and points at it.
    // A clipped paste is kept beside it (<file>.paste.md) so a delivery
    // resumed after a restart pastes the same text.
    const hopts = { source: s, from, to, reason, exchanges, changes, queued: queuedEntries.map((e) => e.text), file, at };
    const text = handoffText(hopts), whole = handoffText({ ...hopts, whole: true });
    writeFileSync(file, whole + "\n", { mode: 0o600 });
    if (text !== whole) writeFileSync(pasteFile(file), text + "\n", { mode: 0o600 });

    // The peer: a live one is unparked (and relaunched if its pane is a shell);
    // otherwise it is created — or its closed record revived, with a fresh
    // conversation (no auto-resume racing the launch) — in the same cwd.
    let peer = sessions.get(peerId);
    let fresh = false;
    if (!peer || peer.archived) {
      const made = await createAgentSession({ id: peerId, name: holder?.name || peerId, group: s.group, task: s.task || null, cwd: cwdOk.cwd, launchCommand: launcher.name, relatedAgents: [id], seedArtifacts: s.artifacts || [], freshConversation: true });
      peer = made.session;
      fresh = true;
      if (!made.tmuxOk) throw Object.assign(new Error("tmux did not answer — the linked agent was saved but not started; try again"), { status: 503 });
    }
    // Link both ways, park the source.
    const link = (a, b, dir) => {
      a.handoff = { peer: b.id, dir, at, file };
      if (!Array.isArray(a.relatedAgents)) a.relatedAgents = [];
      if (!a.relatedAgents.includes(b.id)) a.relatedAgents.push(b.id);
    };
    link(s, peer, "out");
    link(peer, s, "in");
    peer.handoff.pending = true;
    delete peer.parked;
    // The codex model (and effort) picked for this handoff: on the peer's record,
    // passed as -m / -c model_reasoning_effort at its launch and at every resume
    // (launchLine, resumeScreenAgent).
    if (model !== undefined) { peer.codexModel = model; if (effort !== undefined) peer.codexEffort = effort; else delete peer.codexEffort; }
    s.parked = true;
    committed = true;
    await saveAgentLocked(s);
    await saveAgentLocked(peer);
    handoffDeliver(peer.id, launcher.name, text);
    console.log(`[handoff] ${id} → ${peer.id} (${from} → ${to})${queuedEntries.length ? `, ${queuedEntries.length} queued message(s) moved` : ""}`);
    return { status: 200, json: { ok: true, peer: resolvedSession(peer), file: relative(WORKSPACE, file), moved: queuedEntries.length, created: fresh }, peer };
  } catch (e) {
    if (!committed && queuedEntries.length) {
      // Put the queued messages back where they were (nothing moved).
      const now = Array.isArray(s.outbox) ? s.outbox : [];
      s.outbox = [...(outboxBefore || []).filter((e) => queuedEntries.includes(e) || now.includes(e)), ...now.filter((e) => !(outboxBefore || []).includes(e))];
      saveAgentLocked(s).catch(() => {});
    }
    console.error(`[handoff] ${id}: ${e.message}`);
    return { status: e.status || 500, json: { error: e.message } };
  } finally {
    handoffLocks.delete(id); handoffLocks.delete(peerId);
  }
}
app.post("/api/sessions/:id/handoff", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const { id } = req.params;
  const s = sessions.get(id);
  if (!isValidId(id) || !s || s.archived) return res.status(404).json({ error: "agent not found" });
  const body = req.body || {};
  const { to, launchCommand, model, effort, when, message } = body;
  if (when === undefined) {
    if (message !== undefined) return res.status(400).json({ error: "message is taken only with when: \"idle\"" });
    const r = await performHandoff(s, { to, launchCommand, model, effort });
    return res.status(r.status).json(r.json);
  }
  if (when !== "idle") return res.status(400).json({ error: "when must be \"idle\"" });
  const v = validateOutboxEntry({ text: message?.text, requestId: message?.requestId });
  if (!message || typeof message !== "object" || v.error) return res.status(400).json({ error: `message: ${v.error || "{text, requestId} required"}` });
  const r = await queueHandoff(s, { to, launchCommand, model, effort }, v.entry);
  res.status(r.status).json(r.json);
});

// A handoff that waits for the source's turn (POST …/handoff with when:"idle"):
// the phone's "next message goes to Codex" sent while claude works. Kept on the
// record as `handoffQueued` (persisted) and fired by the outbox dispatcher once
// performHandoff no longer answers busy; its messages then follow the handoff
// text in the peer's outbox, in order.
function handoffQueuedOpts(q) {
  return { to: q.to, ...(q.launchCommand ? { launchCommand: q.launchCommand } : {}), ...(q.model ? { model: q.model } : {}), ...(q.effort ? { effort: q.effort } : {}) };
}
// The messages into the peer's outbox, behind the handoff (handoffWaiting holds
// them until the handoff text is at the head). An id already there is skipped.
async function queueOnPeer(peer, messages) {
  if (!Array.isArray(peer.outbox)) peer.outbox = [];
  for (const m of messages) {
    if (peer.outbox.some((e) => e.id === m.requestId)) continue;
    const v = validateOutboxEntry({ text: m.text, requestId: m.requestId });
    if (v.error || !outboxMakeRoom(peer.outbox)) { console.error(`[handoff] ${peer.id}: a queued message was not passed on: ${v.error || "the outbox is full"}`); continue; }
    peer.outbox.push(v.entry);
  }
  if (!peer.outbox.length) delete peer.outbox;
  await saveAgentLocked(peer);
}
function handoffQueuedReply(s, extra = {}) {
  return { ok: true, queued: true, handoffQueued: handoffQueuedWire(s.handoffQueued), ...extra };
}
async function queueHandoff(s, opts, entry) {
  const msg = { text: entry.text, requestId: entry.id, at: entry.at };
  const q = s.handoffQueued;
  if (q) {
    if (q.to !== opts.to) return { status: 409, json: { error: `a handoff to ${HANDOFF_PROGRAM[q.to] || q.to} is already waiting — cancel it first` } };
    const replay = q.messages.some((m) => m.requestId === msg.requestId);
    if (!replay && q.messages.length >= OUTBOX_MAX) return { status: 429, json: { error: `${OUTBOX_MAX} messages already wait for this handoff` } };
    if (!replay) q.messages.push(msg);
    delete q.error; // a send on a handoff that failed at fire time is the retry
    await saveAgentLocked(s);
    return { status: 202, json: handoffQueuedReply(s, replay ? { replay: true } : {}) };
  }
  // Already fired: the message is in the peer's outbox.
  const peer = s.handoff?.dir === "out" && isValidId(s.handoff.peer) ? sessions.get(s.handoff.peer) : null;
  const there = peer && Array.isArray(peer.outbox) ? peer.outbox.find((e) => e.id === msg.requestId) : null;
  if (there) return { status: 200, json: { ok: true, replay: true, peer: resolvedSession(peer), entry: there } };
  // Handed off to that program already (a send that had not yet followed the
  // source to its peer): the message joins the peer's outbox, no second handoff.
  const fired = handedOffTo(s, opts.to);
  if (fired) {
    await queueOnPeer(fired, [msg]);
    const entry = (fired.outbox || []).find((e) => e.id === msg.requestId);
    if (!entry) return { status: 429, json: { error: `the outbox of ${fired.id} is full` } };
    return { status: 200, json: { ok: true, peer: resolvedSession(fired), entry } };
  }
  const r = await performHandoff(s, opts);
  if (r.busy) {
    s.handoffQueued = { ...handoffQueuedOpts(opts), messages: [msg], at: new Date().toISOString() };
    try { await saveAgentLocked(s); } catch (e) {
      delete s.handoffQueued;
      return { status: 500, json: { error: `could not save the record (${e.code || "error"}) — not queued` } };
    }
    console.log(`[handoff] ${s.id}: queued until the turn ends (→ ${opts.to})`);
    return { status: 202, json: handoffQueuedReply(s) };
  }
  if (r.status !== 200) return r;
  await queueOnPeer(r.peer, [msg]);
  return { status: 200, json: { ...r.json, peer: resolvedSession(r.peer) } };
}
// The live peer `s` was handed off to, when it runs `to` and the source is
// parked by that handoff (made at or after `since`, when given) — else null.
function handedOffTo(s, to, since) {
  if (s.handoff?.dir !== "out" || !s.parked || !isValidId(s.handoff.peer)) return null;
  if (since && !(typeof s.handoff.at === "string" && s.handoff.at >= since)) return null;
  const peer = sessions.get(s.handoff.peer);
  return peer && !peer.archived && backendOf(peer) === to ? peer : null;
}
// The queue's messages onto the peer, then the queue off the source. A peer
// that cannot be saved keeps the queue (error on it → doctor note, warned once).
async function passQueuedOn(s, q, peer) {
  const messages = s.handoffQueued?.messages || q.messages;
  try { await queueOnPeer(peer, messages); } catch (e) {
    delete q.started;
    q.error = `the messages could not be passed on to ${peer.id} (${e.code || "error"})`;
    warnOnce(`handoff-queued:${s.id}`, `[handoff] ${s.id}: the queued handoff was made but ${q.error}`);
    await saveAgentLocked(s);
    return;
  }
  delete s.handoffQueued;
  await saveAgentLocked(s);
  console.log(`[handoff] ${s.id}: queued handoff made, ${messages.length} message(s) passed on`);
}
// One tick of the dispatcher: fire every queued handoff whose moment has come.
const handoffFiring = new Set();
const handoffCalm = new Map();
const HANDOFF_CALM_TICKS = 3;
// A fire that keeps answering busy (the peer stuck in a turn): warned once and
// a doctor note after HANDOFF_BUSY_WARN_MS.
const handoffBusy = new Map();
const HANDOFF_BUSY_WARN_MS = Number(process.env.HADRON_HANDOFF_BUSY_WARN_MS) || 60000;
function handoffBusyFor(s) {
  const b = handoffBusy.get(s.id);
  if (!b || !s.handoffQueued) return null;
  const ms = Date.now() - b.since;
  return ms >= HANDOFF_BUSY_WARN_MS ? { ms, reason: b.reason } : null;
}
function fireQueuedHandoffs() {
  for (const s of sessions.values()) {
    const q = s.handoffQueued;
    if (!q) { handoffCalm.delete(s.id); handoffBusy.delete(s.id); continue; }
    if (q.error || s.archived || handoffFiring.has(s.id) || handoffLocks.has(s.id)) continue;
    // Made already (a crash between the handoff and dropping the queue):
    // only the messages are passed on, never a second handoff.
    const done = handedOffTo(s, q.to, q.at);
    if (done) {
      handoffFiring.add(s.id);
      passQueuedOn(s, q, done).catch((e) => console.error(`[handoff] ${s.id}: ${e.message}`)).finally(() => handoffFiring.delete(s.id));
      continue;
    }
    // The state reads idle right after a boot until the detector's verdict
    // lands: fire only after HANDOFF_CALM_TICKS ticks in a row read the pane
    // out of a turn (a handoff fired mid-turn would park a working agent) —
    // idle / done, or a block a switch is the way out of; never a dialog.
    const calm = monitors.get(s.id)?.verdictSeen && outboxSwitchable(s) && !staleSettled(s.id);
    const n = calm ? (handoffCalm.get(s.id) || 0) + 1 : 0;
    handoffCalm.set(s.id, n);
    if (!calm) handoffBusy.delete(s.id);
    if (n < HANDOFF_CALM_TICKS) continue;
    handoffFiring.add(s.id);
    (async () => {
      q.started = true;
      const r = await performHandoff(s, handoffQueuedOpts(q));
      if (r.busy) {
        delete q.started;
        const b = handoffBusy.get(s.id) || { since: Date.now() };
        b.reason = String(r.json?.error || "busy").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200);
        handoffBusy.set(s.id, b);
        if (Date.now() - b.since >= HANDOFF_BUSY_WARN_MS) warnOnce(`handoff-busy:${s.id}`, `[handoff] ${s.id}: the queued handoff has waited over ${Math.round(HANDOFF_BUSY_WARN_MS / 1000)} s — ${b.reason}`);
        return;
      }
      handoffBusy.delete(s.id);
      if (r.status !== 200) {
        delete q.started;
        q.error = String(r.json?.error || "the handoff failed").replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 300);
        warnOnce(`handoff-queued:${s.id}`, `[handoff] ${s.id}: the queued handoff was not made — ${q.error}`);
        await saveAgentLocked(s);
        return;
      }
      // Messages sent while it fired came along (read inside, after the await):
      // onto the peer first, the queue dropped only once they are there.
      await passQueuedOn(s, q, r.peer);
    })().catch((e) => console.error(`[handoff] ${s.id}: ${e.message}`)).finally(() => handoffFiring.delete(s.id));
  }
}
app.delete("/api/sessions/:id/handoff/queued", async (req, res) => {
  if (!tokenPresent(req)) return res.status(401).json({ error: "invalid or missing token" });
  const s = sessions.get(req.params.id);
  if (!isValidId(req.params.id) || !s || s.archived) return res.status(404).json({ error: "agent not found" });
  const q = s.handoffQueued;
  if (!q) return res.status(404).json({ error: "no handoff is waiting" });
  if (q.started || handoffFiring.has(s.id)) return res.status(409).json({ error: "the handoff has started — it can no longer be cancelled" });
  delete s.handoffQueued;
  await saveAgentLocked(s);
  res.json({ ok: true, texts: q.messages.map((m) => m.text) });
});

// Launch the peer if its pane is a shell, wait until its agent process is up
// and the detector has read it, then queue the handoff at the head of its
// outbox. For claude it is an idle-only entry: pasted only at claude's empty
// prompt, never mid-turn, and let through a "Usage limit" / "Model
// unavailable" block like a model switch (typing there is how the block is
// left). For cursor an ordinary entry — cursor-agent queues follow-ups and the
// dispatcher never pastes into its approval box. Never arrives → said on the
// record (doctor row) + once in the log. `handoff.pending` on the record lets a
// restart pick the delivery up again (resumeHandoffDeliveries).
function handoffDeliver(peerId, launchName, text) {
  if (handoffPending.has(peerId)) return;
  handoffPending.add(peerId);
  const tmuxName = tmuxSessionName(peerId);
  (async () => {
    const shellCheck = paneShellCheck(tmuxName);
    const launcher = getLaunchers()[launchName];
    const until = Date.now() + HANDOFF_WAIT_MS;
    let launched = false;
    while (Date.now() < until) {
      const p = sessions.get(peerId);
      if (!p || p.archived) return;
      if (shellCheck()) {
        if (!launched && launcher && !launchLocks.has(peerId)) {
          launched = true;
          launchLocks.add(peerId);
          try {
            await tmuxAsync(["send-keys", "-t", tmuxName, "--", await launchLine(peerId, launcher), "Enter"]);
            p.autostartedAt = new Date().toISOString();
            await saveAgentLocked(p);
          } catch (e) { console.error(`[handoff] ${peerId}: launch failed: ${e.message}`); }
          finally { launchLocks.delete(peerId); }
        }
      } else if (monitors.get(peerId)?.verdictSeen && (!p.backend || p.cursorProc === true)) {
        const v = validateOutboxEntry({ text, requestId: `handoff-${Date.now().toString(36)}`, idleOnly: !p.backend });
        if (v.error) return handoffFailed(p, `handoff not queued: ${v.error}`);
        if (!Array.isArray(p.outbox)) p.outbox = [];
        if (!outboxMakeRoom(p.outbox)) return handoffFailed(p, "handoff not queued: the outbox is full");
        const cur = currentConversationId(p);
        if (cur) v.entry.conversationId = cur;
        p.outbox.unshift(v.entry);
        if (p.handoff) { delete p.handoff.error; delete p.handoff.pending; }
        try { await saveAgentLocked(p); } catch (e) { console.error(`[handoff] ${peerId}: could not save: ${e.message}`); }
        monitors.get(peerId)?.wake({ input: false }); // queued only: the dispatcher's paste wakes with input
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    const p = sessions.get(peerId);
    if (p && !p.archived) handoffFailed(p, `the ${HANDOFF_PROGRAM[p.backend || "claude"] || p.backend} process did not come up within ${Math.round(HANDOFF_WAIT_MS / 1000)} s — the handoff was not sent; it is saved in ${p.handoff?.file || ".hadron/handoff/"}`);
  })().catch((e) => console.error(`[handoff] ${peerId}: ${e.message}`)).finally(() => handoffPending.delete(peerId));
}
// A codex agent's conversation for the handoff: the rollout its checkpoint
// names, else (codex has no id until a turn is seen in a folder of its own) the
// newest interactive rollout of its folder written in its own lifetime — only
// while no other codex agent works in that folder (its rollout would be newer).
function codexHandoffItems(s, cwd) {
  // A session id on the record names the conversation: that one or nothing.
  if (s.runtime?.sessionId) return conversationFor(s)?.conv.items || [];
  // No id yet (codex correlates after a turn, never in a shared folder): the
  // folder's newest interactive rollout since this agent began — only when no
  // other codex agent (parked ones too: their pane still runs) works there,
  // and never without a start time (an old session or a hand-run codex).
  if ([...sessions.values()].some((o) => o.id !== s.id && !o.archived && o.backend === "codex" && realCwd(o.cwd) === cwd)) return [];
  const since = Date.parse(s.handoff?.dir === "in" && s.handoff.at ? s.handoff.at : s.autostartedAt || "") || 0;
  if (!since) return [];
  const store = codexStore();
  const n = store.newest(cwd, since - 60_000);
  const file = n && store.file(cwd, n.chatId);
  if (!file) return [];
  const conv = createConversation({ dialect: "codex" });
  for (let i = 0; i < 64 && !conv.complete; i++) {
    const before = conv.offset, gen = conv.generation;
    if (!readConversation(file, conv) || (conv.offset === before && conv.generation === gen)) break;
  }
  return conv.items;
}
// After a restart: deliveries whose waiter was still running go on, the text
// read back from the saved paste (a clipped handoff) or the handoff file.
const pasteFile = (file) => file.replace(/\.md$/, ".paste.md");
function resumeHandoffDeliveries() {
  for (const p of sessions.values()) {
    if (p.archived || !p.handoff?.pending || p.handoff.dir !== "in") continue;
    let text = null;
    const f = p.handoff.file;
    try {
      if (typeof f === "string" && f.endsWith(".md") && f.startsWith(join(WORKSPACE, ".hadron", "handoff") + "/")) {
        text = existsSync(pasteFile(f)) ? readFileSync(pasteFile(f), "utf-8").replace(/\n$/, "") : capHandoff(readFileSync(f, "utf-8").replace(/\n$/, ""), f);
      }
    } catch {}
    if (!text) { handoffFailed(p, `the handoff file is gone — the handoff was not sent`); continue; }
    handoffDeliver(p.id, p.launchCommand || p.backend || "claude", text);
  }
}

app.post("/api/sessions/:id/related", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  if (!sessions.has(id)) return res.status(404).json({ error: "session not found" });
  const related = req.body.related ?? req.body.agentId;
  if (!related || typeof related !== "string") return res.status(400).json({ error: "related (string) required" });
  if (related === id) return res.status(400).json({ error: "cannot relate an agent to itself" });
  const updated = await appendAgentField(id, "relatedAgents", related);
  if (updated) sessions.get(id).relatedAgents = updated.relatedAgents;
  // Links are mutual: if the other agent exists, add this id back so both decks show the relationship.
  if (sessions.has(related)) {
    const back = await appendAgentField(related, "relatedAgents", id);
    if (back) sessions.get(related).relatedAgents = back.relatedAgents;
  }
  res.json(sessions.get(id));
});

app.post("/api/sessions/reorder", (req, res) => {
  const { order } = req.body;
  if (!Array.isArray(order)) return res.status(400).json({ error: "order array required" });
  for (const item of order) {
    const session = sessions.get(item.id);
    if (!session) continue;
    session.sortOrder = item.sortOrder;
    if (item.group !== undefined) session.group = item.group;
    saveAgent(session);
  }
  res.json({ ok: true });
});

app.delete("/api/sessions/:id", async (req, res) => {
  const { id } = req.params;
  if (!sessions.has(id)) {
    return res.status(404).json({ error: "session not found" });
  }
  const session = sessions.get(id);
  if (session.deletable === false) {
    return res.status(400).json({ error: "this agent is marked as non-deletable" });
  }
  const force = req.query.force === "true";
  if (force) {
    // marked before anything else: a save still in flight on this object must
    // not write the record back (agent-store saveAgent skips a deleted one)
    session.archived = true; session.archivedAt = new Date().toISOString();
    resumeHolds.delete(id); resumeReleases.delete(id);
    piControl.drop(id); piControlMissingSince.delete(id);
    sessions.delete(id);
    launchLocks.delete(id); // a waiting autostart sees its agent gone and stops
    stopMonitor(id);
    killTmuxSession(id);
    dropRunTabs(id);
    await deleteAgent(id, session);
  } else {
    const session = sessions.get(id);
    session.archived = true;
    session.archivedAt = new Date().toISOString(); // a late saveAgent keeps it
    resumeHolds.delete(id); resumeReleases.delete(id);   // archiveAgent drops runtime.resumeHeld on disk: the pane it was for is killed
    delete session.resumeRefused;
    piControl.drop(id); piControlMissingSince.delete(id);
    sessions.delete(id);
    launchLocks.delete(id);
    stopMonitor(id);
    killTmuxSession(id);
    dropRunTabs(id);
    // Persist before answering: `hadron close` followed by a restart must not
    // resurrect the agent, and a reader of the JSON right after the 200 must
    // see archived:true (test-agent-ops raced this).
    await archiveAgent(id);
  }
  res.json({ ok: true });
});

// ═══ SHELL CLEANUP API ═══
app.delete("/api/sessions/:id/shells/:shellName", (req, res) => {
  const { id, shellName } = req.params;
  if (!isValidId(id) || !SHELL_NAME_RE.test(shellName)) {
    return res.status(400).json({ error: "invalid id or shell name" });
  }
  const tmuxName = `${TMUX_PREFIX}-${id}-${shellName}`;
  tmuxSafe(["kill-session", "-t", `=${tmuxName}`]); // exact: never a longer name that starts with it
  if (RUN_SHELL_NAME_RE.test(shellName)) dropRunTab(id, shellName);
  res.json({ ok: true });
});

// ▷ Run from the chat view (server/shell-run.js): type a shell-language code
// block into a RUN TAB of the agent and press Enter — never into the agent's own
// pane, never into a tab the operator (or another device) opened. A run tab is
// an sh<N> session this route created itself, remembered here per agent with
// the identity tmux gave it (#{session_id}, #{pane_id}, the shell's pid) —
// runtime only: after a restart a leftover sh<N> is an ordinary tab and Run
// opens a new one. A session of the same name with another identity (the run
// tab was closed or exited and the operator's "+" or a reconnect made a new
// one) is forgotten, never typed into; so is a tab whose pipe-pane watcher is
// not running (#{pane_pipe} != 1). At most RUN_TABS_MAX per agent.
//
// When the server's default-shell is bash (and no default-command is set) a
// run tab's bash starts with Hadron's --rcfile (bashRunRc): its prompt prints
// OSC 133;A with a per-tab nonce, every command start (PS0) OSC 133;C. The
// watcher keeps the last marker; the tab is "integrated" once it saw the
// prompt marker. It is typed into only when its shell is at its prompt:
//   - the foreground command is a shell, no alternate screen, no copy mode;
//   - the pane's own shell owns the terminal (ps tpgid == pane_pid);
//   - the cursor row is a prompt with nothing typed after it (promptRowOk),
//     the same over two reads 150 ms apart;
//   - integrated: the last marker is the prompt with the tab's nonce (a `read`
//     run by the shell itself, a child bash reading in its process group, any
//     command still running: the last marker is a command start);
//     not integrated (dash, zsh, fish, a default-command): the shell has no
//     child process — one line only;
//   - the shell has not switched bracketed paste off since its last prompt.
// Several lines go only to an integrated tab whose bash switched bracketed
// paste on, and only as confirmed: the dry run answers { shell, cwd, created }
// and the real run sends { shell, cwd } (or { expectNew: true, cwd }) back —
// typed only into that tab, or a new one in the agent's cwd, and only while
// the tab's cwd is the confirmed one, else 409 { changed }. One line into a
// tab whose cwd is not the agent's → 409 { confirm, shell, cwd } until sent
// bound. After Enter the pane lock is held (≤ 1 s) until the command took the
// terminal or the prompt came back, so a second Run is never typeahead behind
// the first. Logs name the agent and the tab, never the text.
const RUN_TABS_MAX = 3;
const runTabs = new Map(); // agent id → Map<shell, { stateFile, prompts: Set, creating?, integrated, ident }>
let runTabDir = null;
const RUN_DIR_RE = /^hadron-run-(\d+)-[A-Za-z0-9]{6}$/;
function runTabFiles() {
  if (!runTabDir) {
    runTabDir = mkdtempSync(join(tmpdir(), `hadron-run-${process.pid}-`)); // 0700
    writeFileSync(join(runTabDir, "watch.pl"), `${PASTE_WATCH_PERL}\n`, { mode: 0o600 });
    process.on("exit", () => { try { rmSync(runTabDir, { recursive: true, force: true }); } catch {} });
  }
  return runTabDir;
}
// Boot: remove the run dirs of servers that are gone (killed before their exit
// handler ran). Only our own uid's real directories whose name parses, whose
// pid is not ours and no longer exists (ESRCH) — never a live instance's.
function sweepRunDirs() {
  let names = [];
  try { names = readdirSync(tmpdir()); } catch { return; }
  for (const n of names) {
    const m = RUN_DIR_RE.exec(n);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const p = join(tmpdir(), n);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) continue;
    } catch { continue; }
    try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== "ESRCH") continue; }
    try { rmSync(p, { recursive: true, force: true }); console.log(`[shell-run] removed ${n} (its server is gone)`); } catch {}
  }
}
sweepRunDirs();
// Boot: a run tab that outlived the previous server still has its pipe-pane
// watcher writing into a removed directory. The pipe is turned off (pipe-pane
// with no command, by pane id) only when it is provably a gone server's
// watcher of a run tab of THIS workspace — prod and staging share one tmux
// server, and a workspace "ws-x" names its sessions with "ws"'s prefix too:
//   - the session is <prefix>-<id>-sh<N> and <id> is an agent record here;
//   - the session has exactly one pane with a pipe;
//   - exactly one process under the tmux server is that tab's watcher: argv
//     `perl <tmp>/hadron-run-<pid>-XXXXXX/watch.pl <same dir>/<id>-sh<N>-<hex>
//     <same dir>/<id>-sh<N>-<hex>.n` (the stem names the tab, so another
//     workspace's watcher never matches);
//   - <pid> is not a live Hadron server (ESRCH, or reused by another program).
// Anything else (a user's logging pipe, a watcher that cannot be told apart)
// is left alone and logged once. The session itself always stays.
const RUN_WATCH_ARGS_RE = /^perl (.+\/hadron-run-(\d+)-[A-Za-z0-9]{6})\/watch\.pl \1\/(([A-Za-z0-9_.-]+-sh\d+)-[0-9a-f]{8}) \1\/\3\.n$/;
function stopLeftoverRunWatchers() {
  const out = tmuxSafe(["list-panes", "-a", "-F", "#{session_name}\t#{pane_id}\t#{pane_pipe}"]) || "";
  const pipes = new Map(); // session → panes with a pipe
  const cand = [];
  for (const ln of out.split("\n")) {
    const [name, pane, pipe] = ln.split("\t");
    if (pipe !== "1" || !name || !/^%\d+$/.test(pane || "")) continue;
    pipes.set(name, (pipes.get(name) || 0) + 1);
    if (!name.startsWith(`${TMUX_PREFIX}-`)) continue;
    const rest = name.slice(TMUX_PREFIX.length + 1);
    const m = /^(.+)-sh\d+$/.exec(rest);
    if (!m || agentIdTaken(rest) || !agentIdTaken(m[1])) continue;
    cand.push({ name, pane, rest });
  }
  if (!cand.length) return;
  const leave = (name, why) => warnOnce(`shell-run-leftover:${name}`, `[shell-run] ${name}: a pipe is open on it (${why}) — left alone`);
  const tmuxPid = (tmuxSafe(["display-message", "-p", "#{pid}"]) || "").trim();
  const procs = new Map();
  try {
    for (const ln of execFileSync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(ln);
      if (m) procs.set(m[1], { ppid: m[2], args: m[3].trim() });
    }
  } catch {}
  if (!/^\d+$/.test(tmuxPid) || !procs.size) { for (const c of cand) leave(c.name, "the tmux server's processes could not be read"); return; }
  // tmux runs the pipe command with `sh -c "exec perl …"`: perl is the tmux
  // server's child (or its sh's, where sh does not exec)
  const underTmux = (p) => p.ppid === tmuxPid || (procs.get(p.ppid)?.ppid === tmuxPid && /^(\S*\/)?sh -c /.test(procs.get(p.ppid).args));
  const watchers = new Map(); // "<id>-sh<N>" → server pids in the watchers' dir names
  for (const p of procs.values()) {
    const m = RUN_WATCH_ARGS_RE.exec(p.args);
    if (!m || !underTmux(p)) continue;
    if (!watchers.has(m[4])) watchers.set(m[4], []);
    watchers.get(m[4]).push(Number(m[2]));
  }
  const liveServer = (pid) => {
    if (pid === process.pid) return true;
    try { process.kill(pid, 0); } catch (e) { return e.code !== "ESRCH"; }
    const a = procs.get(String(pid))?.args || "";
    return !a || /index\.js|hadron/.test(a); // a pid reused by another program is not a server
  };
  for (const c of cand) {
    if (pipes.get(c.name) !== 1) { leave(c.name, "more than one pane has a pipe"); continue; }
    const w = watchers.get(c.rest) || [];
    if (w.length !== 1) { leave(c.name, w.length ? "more than one watcher process names it" : "not a Hadron run-tab watcher"); continue; }
    if (liveServer(w[0])) continue;
    if (tmuxSafe(["pipe-pane", "-t", c.pane]) !== null) console.log(`[shell-run] ${c.name}: watcher of a previous server stopped (the tab stays)`);
  }
}
function dropRunTab(id, shell) {
  const tabs = runTabs.get(id);
  const t = tabs && tabs.get(shell);
  if (!t) return;
  tabs.delete(shell);
  if (!tabs.size) runTabs.delete(id);
  for (const f of [t.stateFile, t.nonceFile, t.rcFile]) if (f) { try { rmSync(f, { force: true }); } catch {} }
}
function dropRunTabs(id) {
  for (const sh of [...(runTabs.get(id)?.keys() || [])]) dropRunTab(id, sh);
}
// Silent-failure rule: a watcher that is not running disables the paste and
// prompt checks — warn once per agent, count it for the doctor row.
function noteRunWatchFail(id, sh) {
  const s = sessions.get(id);
  if (s) s.runWatchFails = (s.runWatchFails || 0) + 1;
  warnOnce(`shell-run-watch:${id}`, `[shell-run] ${id}: the watcher of run tab ${sh} is not running (perl missing, or its pipe closed) — Run refuses that tab`);
}
const execPs = (cmd, args) => new Promise((ok, fail) => execFileCb(cmd, args, { timeout: 2000, encoding: "utf-8" }, (e, out) => (e ? fail(e) : ok(out))));
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const sameDir = (a, b) => {
  if (!a || !b) return false;
  if (a === b) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
};

// One look at the tab: { prompt, row, x, line, cwd, paste, mark, child } or
// { busy: reason } (+ gone: the session is not the run tab, or its watcher
// stopped — forget it; + watch: that was the watcher).
// Once the tab's identity is recorded every tmux call targets its pane id (%N
// — never reused within a tmux server), so a look, the paste and the Enter can
// only ever reach the pane Run opened; before that, the exact session name.
const runTarget = (tmuxName, tab) => (tab.ident ? tab.ident.paneId : tmuxName);
async function runTabLook(tmuxName, tab) {
  const target = runTarget(tmuxName, tab);
  let f;
  try {
    f = (await tmuxAsync(["display-message", "-t", target, "-p", "#{pane_pid}\t#{pane_current_command}\t#{cursor_x}\t#{cursor_y}\t#{alternate_on}\t#{pane_in_mode}\t#{history_size}\t#{pane_current_path}\t#{session_id}\t#{pane_id}\t#{pane_pipe}"], { timeout: 2000 })).replace(/\n$/, "").split("\t");
  } catch { return { busy: "the tab could not be read" }; }
  const [pid, cmd, cx, cy, alt, mode, hist, cwd, sid, paneId, pipe] = f;
  if (tab.ident && (sid !== tab.ident.sid || paneId !== tab.ident.paneId || pid !== tab.ident.pid)) return { busy: "it is not the tab Run opened", gone: true };
  if (pipe !== "1") return { busy: "its watcher is not running", gone: true, watch: true };
  if (!isShellCmd(cmd)) return { busy: `running ${cmd || "(unknown)"}` };
  if (alt === "1") return { busy: "a full-screen program is up" };
  if (mode === "1") return { busy: "in copy mode" };
  const own = await terminalOwner(pid, execPs);
  if (!own.owns) {
    let self = "", prog = "";
    try { self = (await execPs("ps", ["-o", "comm=", "-p", String(pid)])).trim(); } catch {}
    if (!isShellCmd(basename(self))) return { busy: "the tab's shell is not in the foreground of its terminal" };
    if (own.tpgid > 0) { try { prog = (await execPs("ps", ["-o", "comm=", "-p", String(own.tpgid)])).trim(); } catch {} }
    return { busy: `${basename(prog) || "a program"} is reading the terminal` };
  }
  let row = "";
  try { row = (await tmuxAsync(["capture-pane", "-p", "-t", target, "-S", cy, "-E", cy], { timeout: 2000 })).replace(/\n$/, ""); }
  catch { return { busy: "the tab could not be read" }; }
  const x = Number(cx);
  const prompt = promptRowOk(row, x, tab.prompts);
  let st = watchStateOf("");
  try { st = watchStateOf(readFileSync(tab.stateFile, "utf-8")); } catch {}
  // child: the shell has a child process; fgChild: one in the shell's own
  // process group. fgChild matters only with job control off (`set +m`: a
  // child stays in the shell's group and the shell still "owns" the
  // terminal); under job control terminalOwner above already reads busy.
  let child = false, fgChild = false;
  try {
    for (const ln of (await execPs("ps", ["-A", "-o", "ppid=,pgid="])).split("\n")) {
      const [pp, pg] = ln.trim().split(/\s+/);
      if (pp !== pid) continue;
      child = true;
      if (pg === pid) fgChild = true;
    }
  } catch { return { busy: "the tab could not be read" }; }
  // Integration: the nonce prompt marker integrates a tab Hadron's rcfile
  // started. From then on the last marker decides: C (a command started —
  // Hadron's or the operator's, or a builtin reader such as `read -e` that
  // draws no prompt) is busy until the next A. A tab whose bash stopped
  // drawing the marker altogether (PROMPT_COMMAND and PS1 both replaced)
  // reads busy for good; Run opens another tab.
  if (tab.rcFile && st.mark === "prompt" && !tab.integrated) tab.integrated = true;
  return { prompt, row, x, line: Number(hist) + Number(cy), cwd, paste: st.paste, mark: st.mark, child, fgChild };
}
// cwdWant: the cwd the tab must be in (the confirmed one), or null.
function runTabVerdict(l, tab, multiline, cwdWant) {
  if (l.busy) return l;
  if (!l.prompt) return { busy: "not at an empty prompt" };
  if (tab.integrated ? l.mark !== "prompt" || l.fgChild : l.child) return { busy: "a command is running in it" };
  if (l.paste === "off") return { busy: "the shell is not at its line editor" };
  if (multiline && !(tab.integrated && l.paste === "on")) return { multiline: true, cwd: l.cwd };
  if (cwdWant && !sameDir(cwdWant, l.cwd)) return { cwdDiffers: true, cwd: l.cwd };
  return { ok: true, ...l };
}
async function runTabReady(tmuxName, tab, multiline, cwdWant) {
  const a = await runTabLook(tmuxName, tab);
  const va = runTabVerdict(a, tab, multiline, cwdWant);
  if (!va.ok) return va;
  await sleepMs(150);
  const b = await runTabLook(tmuxName, tab);
  const vb = runTabVerdict(b, tab, multiline, cwdWant);
  if (!vb.ok) return vb;
  if (b.row !== a.row || b.x !== a.x || b.line !== a.line) return { busy: "not at an empty prompt" };
  return vb;
}
// After Enter: hold until the command owns the terminal or a prompt is back on
// a later line (bounded).
async function runTabSettle(tmuxName, tab, line) {
  for (const t0 = Date.now(); Date.now() - t0 < 1000; await sleepMs(50)) {
    const l = await runTabLook(tmuxName, tab);
    if (l.busy || (l.prompt && l.line !== line)) return;
  }
}

app.post("/api/sessions/:id/shell-run", async (req, res) => {
  const { id } = req.params;
  if (!isValidId(id)) return res.status(400).json({ error: "invalid id" });
  const s = sessions.get(id);
  if (!s) return res.status(404).json({ error: "session not found" });
  const { text, shell: hint, dryRun, cwd: boundCwd, expectNew } = req.body || {};
  const bad = shellRunError(text);
  if (bad) return res.status(400).json({ error: bad });
  if (hint !== undefined && (typeof hint !== "string" || !RUN_SHELL_NAME_RE.test(hint))) return res.status(400).json({ error: "shell must be a shell tab name (sh1, sh2, …)" });
  if (expectNew !== undefined && typeof expectNew !== "boolean") return res.status(400).json({ error: "expectNew must be a boolean" });
  if (boundCwd !== undefined && (typeof boundCwd !== "string" || !boundCwd.startsWith("/") || boundCwd.length > 4096 || /[\0\n]/.test(boundCwd))) return res.status(400).json({ error: "cwd must be an absolute path" });
  // Bound = what a confirm row showed: { shell, cwd } or { expectNew: true, cwd }.
  const bound = typeof boundCwd === "string";
  if (bound && !expectNew && !hint) return res.status(400).json({ error: "a confirmed run names its tab (shell) or expectNew" });
  if (expectNew && !bound) return res.status(400).json({ error: "expectNew needs the confirmed cwd" });
  const multiline = text.includes("\n");
  if (multiline && !dryRun && !bound) return res.status(400).json({ error: "several lines run only as confirmed: send the dry run's shell and cwd back" });
  const agentCwd = resolveAgentCwd(s) || WORKSPACE;
  const cwdWant = dryRun ? null : bound ? boundCwd : agentCwd;
  const nameOf = (sh) => `${TMUX_PREFIX}-${id}-${sh}`;
  const changed = (why) => {
    console.log(`[shell-run] ${id}: confirmed run refused — ${why}`);
    return res.status(409).json({ error: `${why} — changed since you confirmed — confirm again`, changed: true });
  };
  const deliver = async (sh, tab, ready) => {
    const tmuxName = nameOf(sh);
    let watchDown = false;
    // Re-read right before the paste: a command started in the tab between
    // the check and the buffer landing gets nothing typed into it.
    const guard = async () => {
      const l = await runTabLook(tmuxName, tab);
      if (l.watch) watchDown = true;
      const v = runTabVerdict(l, tab, multiline, cwdWant);
      if (v.ok && process.env.HADRON_TEST_RUN_GAP === "1") await tmuxSafeAsync(["kill-session", "-t", tmuxName]); // tests: the tab dies after the check
      return v.ok ? null : v.busy || (v.multiline ? "several lines need the shell's line editor" : `its cwd is now ${v.cwd}`);
    };
    // Re-read before Enter: still the same pane, the same shell at its line
    // editor (the row holds the pasted text now, so it is not compared).
    const beforeEnter = async () => {
      const l = await runTabLook(tmuxName, tab);
      if (l.busy) return l.busy;
      if (tab.integrated ? l.mark !== "prompt" || l.fgChild || l.paste !== "on" : l.child || l.paste === "off") return "the shell left its prompt";
      return null;
    };
    try { await deliverToPane(runTarget(tmuxName, tab), text, true, guard, beforeEnter); }
    catch (e) {
      if (e.shell) return { busy: e.shell, watch: watchDown, gone: watchDown };
      if (e.enterHeld) return { unsent: true, why: String(e.message).replace(/^the text was pasted but Enter was not sent: /, "").replace(/ — Primary shows.*$/, "") };
      throw e;
    }
    await runTabSettle(tmuxName, tab, ready.line);
    return { ok: true, cwd: ready.cwd };
  };
  const answer = (sh, created, r) => {
    console.log(`[shell-run] ${id}: ${dryRun ? "dry run →" : `typed ${text.split("\n").length} line(s) into`} ${sh}${created ? " (new run tab)" : ""}`);
    res.json({ ok: true, shell: sh, created, cwd: r.cwd || agentCwd, ...(dryRun ? { dryRun: true } : {}) });
  };
  const multilineRefusal = (sh) => {
    console.log(`[shell-run] ${id}: ${sh} is not a bash with Hadron's prompt marker and bracketed paste — several lines refused`);
    res.status(409).json({ error: "multi-line runs only in a run tab whose bash Hadron started (bash 4.4 or later, bracketed paste + prompt marker) — run the lines one at a time", multiline: true, shell: sh });
  };
  const unsentAnswer = (sh, why) => {
    console.log(`[shell-run] ${id}: pasted into ${sh}, Enter held (${why})`);
    res.status(409).json({ error: `the text is in ${sh} unsent: ${why} — press Enter there, or clear it`, pasted: true, unsent: true, shell: sh });
  };
  // One tab's outcome → a response (true) or try the next (false).
  const settle = (sh, created, r, why) => {
    if (r.unsent) return unsentAnswer(sh, r.why), true;
    if (r.multiline) return multilineRefusal(sh), true;
    if (r.cwdDiffers) {
      if (bound) return changed(`${sh} is in ${r.cwd}`), true;
      console.log(`[shell-run] ${id}: ${sh} is outside the agent's folder — asking to confirm`);
      return res.status(409).json({ error: `${sh} is in ${r.cwd} — confirm to run there`, confirm: true, shell: sh, cwd: r.cwd }), true;
    }
    if (r.ok) return answer(sh, created, r), true;
    if (r.watch) noteRunWatchFail(id, sh);
    if (r.gone) dropRunTab(id, sh);
    why.push(`${sh} ${r.busy}`);
    return false;
  };
  try {
    const why = [];
    if (!expectNew) {
      const tabs = runTabs.get(id);
      let order = tabs ? [...tabs.keys()].filter((sh) => !tabs.get(sh).creating && !agentIdTaken(`${id}-${sh}`)) : [];
      if (bound) order = order.filter((sh) => sh === hint);
      else if (hint && order.includes(hint)) order.splice(order.indexOf(hint), 1), order.unshift(hint);
      for (const sh of order) {
        const tab = runTabs.get(id)?.get(sh); // a concurrent run may have dropped it
        if (!tab) continue;
        const r = await withPaneLock(nameOf(sh), async () => {
          const ready = await runTabReady(nameOf(sh), tab, multiline, cwdWant);
          if (!ready.ok || dryRun) return ready;
          return deliver(sh, tab, ready);
        });
        if (settle(sh, false, r, why)) return;
      }
      if (bound) return changed(why[0] || `${hint} is not a run tab any more`);
    } else if (!sameDir(boundCwd, agentCwd)) {
      return changed(`the agent's folder is now ${agentCwd}`);
    }
    const count = runTabs.get(id)?.size || 0;
    if (count >= RUN_TABS_MAX) {
      console.log(`[shell-run] ${id}: all ${count} run tabs are busy — nothing typed`);
      return res.status(409).json({ error: `all ${count} run tabs are busy (${why.join("; ") || "opening"}) — close one (×) to open a new run tab`, busy: true });
    }
    // A new run tab: the lowest sh<N> with no tmux session that is no agent's
    // own id. Reserved before the first await, so two Runs at once get two tabs.
    const taken = new Set(((await tmuxSafeAsync(["ls", "-F", "#{session_name}"])) || "").split("\n"));
    const pick = () => {
      const mine = runTabs.get(id);
      for (let n = 1; n < 1000; n++) {
        const sh = `sh${n}`;
        if (!taken.has(nameOf(sh)) && !(mine && mine.has(sh)) && !agentIdTaken(`${id}-${sh}`)) return sh;
      }
      return null;
    };
    if (dryRun) {
      const sh = pick();
      if (!sh) return res.status(409).json({ error: "no free shell tab name", busy: true });
      return answer(sh, true, { cwd: agentCwd });
    }
    if ((runTabs.get(id)?.size || 0) >= RUN_TABS_MAX) return res.status(409).json({ error: `all ${RUN_TABS_MAX} run tabs are busy`, busy: true });
    // bash (and no default-command) → Hadron's rcfile with the prompt marker.
    const defShell = ((await tmuxSafeAsync(["show-options", "-gv", "default-shell"])) || "").trim();
    const defCmd = ((await tmuxSafeAsync(["show-options", "-gv", "default-command"])) || "").trim();
    const integrate = defShell.startsWith("/") && basename(defShell) === "bash" && !defCmd;
    for (let attempt = 0; attempt < 3; attempt++) {
      const sh = pick();
      if (!sh) return res.status(409).json({ error: "no free shell tab name", busy: true });
      const tmuxName = nameOf(sh);
      const dir = runTabFiles();
      const stem = join(dir, `${id}-${sh}-${randomBytes(4).toString("hex")}`);
      const tab = { agentId: id, shell: sh, stateFile: stem, nonceFile: `${stem}.n`, rcFile: integrate ? `${stem}.rc` : null, prompts: new Set(), creating: true, integrated: false, ident: null };
      if (!runTabs.has(id)) runTabs.set(id, new Map());
      runTabs.get(id).set(sh, tab);
      const r = await withPaneLock(tmuxName, async () => {
        try { await createTmuxSessionAsync(tmuxName, agentCwd); }
        catch (e) {
          // Someone else's session by that name appeared meanwhile: it is not a
          // run tab (never ours) — pick another name.
          if (/duplicate session/i.test(String(e.message))) return { duplicate: true };
          return { error: e };
        }
        const nonce = randomBytes(16).toString("hex");
        writeFileSync(tab.stateFile, "--", { mode: 0o600 });
        writeFileSync(tab.nonceFile, nonce, { mode: 0o600 });
        if (tab.rcFile) writeFileSync(tab.rcFile, bashRunRc(nonce, tab.rcFile), { mode: 0o600 });
        const watchCmd = process.env.HADRON_TEST_RUN_WATCH_FAIL === "1" ? "exit 1" : shellQuoteArgv(["exec", "perl", join(dir, "watch.pl"), tab.stateFile, tab.nonceFile]);
        await tmuxSafeAsync(["pipe-pane", "-O", "-t", tmuxName, watchCmd]);
        // The rcfile deletes itself once bash read it; the server removes it
        // after the wait below in any case.
        await applyAgentEnvAsync(tmuxName, agentCwd, tab.rcFile ? [defShell, "--rcfile", tab.rcFile, "-i"] : []);
        const idf = ((await tmuxSafeAsync(["display-message", "-t", tmuxName, "-p", "#{session_id}\t#{pane_id}\t#{pane_pid}"])) || "").replace(/\n$/, "").split("\t");
        if (idf.length === 3 && idf.every(Boolean)) tab.ident = { sid: idf[0], paneId: idf[1], pid: idf[2] };
        await tmuxSafeAsync(["set-window-option", "-t", tmuxName, "window-size", "smallest"]);
        tab.creating = false;
        if (!tab.ident) return { busy: "the tab could not be read", gone: true };
        // Wait (bounded) for the fresh shell's prompt; once its line editor
        // switched bracketed paste on, the row it drew is its prompt. An
        // integrating bash is waited for until its prompt marker arrived.
        tab.learning = true;
        let ready = { busy: "the shell did not reach its prompt" };
        try {
          for (const t0 = Date.now(); Date.now() - t0 < 5000; await sleepMs(100)) {
            const l = await runTabLook(tmuxName, tab);
            if (l.watch) return l;
            if (!l.busy && l.paste === "on" && l.row.trim() && !l.prompt) {
              const [before, after] = splitAtCell(l.row, l.x);
              if (!after.trim() && before.trim()) tab.prompts.add(before.trimEnd());
            }
            ready = await runTabReady(tmuxName, tab, multiline, cwdWant);
            if (ready.watch) return ready;
            const waitMark = integrate && !tab.integrated && Date.now() - t0 < 3000;
            if (waitMark) continue;
            if (ready.ok) break;
            // a shell that has not switched paste on yet may still do so
            if (ready.multiline && Date.now() - t0 > 1500) break;
          }
        } finally { tab.learning = false; }
        if (!ready.ok) return ready;
        return deliver(sh, tab, ready);
      });
      if (tab.rcFile) { try { rmSync(tab.rcFile, { force: true }); } catch {} }
      if (r.duplicate) { dropRunTab(id, sh); taken.add(tmuxName); continue; }
      if (r.error) { dropRunTab(id, sh); return res.status(503).json({ error: isTmuxTimeout(r.error) ? "tmux is busy — try again" : "the shell tab could not be opened" }); }
      if (r.watch) {
        noteRunWatchFail(id, sh);
        dropRunTab(id, sh);
        await tmuxSafeAsync(["kill-session", "-t", `=${tmuxName}`]);
        return res.status(409).json({ error: "the run tab's watcher is not running (perl missing?) — nothing typed", watch: true });
      }
      if (r.unsent) return unsentAnswer(sh, r.why);
      if (r.multiline) return multilineRefusal(sh);
      if (r.ok) return answer(sh, true, r);
      if (r.gone) dropRunTab(id, sh);
      console.log(`[shell-run] ${id}: new run tab ${sh} not ready (${r.busy || "cwd"}) — nothing typed`);
      return res.status(409).json({ error: `${sh}: ${r.busy || `its cwd is ${r.cwd}`}`, busy: true, shell: sh });
    }
    return res.status(503).json({ error: "the shell tab could not be opened" });
  } catch (e) {
    console.warn(`[shell-run] ${id}: typing failed (${e.pasted ? "after the paste" : "before the paste"})`);
    res.status(500).json({ error: e.pasted ? "the command was pasted but Enter may not have landed — the shell tab shows where it is" : "the command could not be typed", ...(e.pasted ? { pasted: true } : {}) });
  }
});

// ═══ FILE READ API ═══
// Opaque per-file revision for conditional writes (editor draft model). mtime
// alone is not a reliable revision (coarse resolution, restorable) — fold in
// size too. Callers must treat it as opaque.
function fileRevision(stat) {
  return `${stat.mtimeMs}-${stat.size}`;
}

app.head("/api/file", (req, res) => {
  const raw = req.query.path;
  if (!raw || typeof raw !== "string" || /^https?:\/\//.test(raw)) return res.status(400).end();
  const jail = fileJail(raw, "read");
  if (!jail.ok) return res.status(403).end();
  const filePath = jail.canonical;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return res.status(400).end(); // a folder, FIFO, socket or device
    if (linkDenied(stat, WORKSPACE)) return res.status(403).end();
    readOnlyHeader(res, jail);
    res.set("Cache-Control", "no-store");
    res.set("X-File-Mtime", String(stat.mtimeMs));
    res.set("X-File-Revision", fileRevision(stat));
    res.set("X-Content-Type-Options", "nosniff");
    if (ACTIVE_MIMES.has(fileMime(filePath))) res.set("Content-Security-Policy", FILE_SANDBOX_CSP);
    res.status(200).end();
  } catch { res.status(404).end(); }
});

// Images need their real mime (and bytes, not utf-8) so markdown previews can
// reference them through this endpoint (relative <img src> in .md files).
// Served as bytes with an image type (an <img> in a markdown preview, the
// image viewer). The viewer's IMAGE_EXTS in client/artifacts.js is this list
// minus svg: an svg artifact is an authored text file and opens in the editor,
// while an svg referenced from markdown is still served as a picture.
const IMAGE_MIMES = { svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon", bmp: "image/bmp", avif: "image/avif" };
// Agent-written markup that a browser would run: served with a CSP sandbox
// (no allow-same-origin), so its scripts run in an opaque origin — never on
// Hadron's, where they could read the token and drive every pane. Applies to
// the artifact iframe, a direct navigation and a new tab alike.
const ACTIVE_MIMES = new Set(["text/html", "image/svg+xml"]);
function fileMime(filePath) {
  const ext = filePath.split(".").pop().toLowerCase();
  return IMAGE_MIMES[ext] || (ext === "html" || ext === "htm" ? "text/html" : "text/plain");
}
const FILE_SANDBOX_CSP = "sandbox allow-scripts allow-popups allow-forms allow-downloads; frame-ancestors 'self'";

// X-File-Read-Only: the file reads but the file API will not write it —
// "readonly" (outside the workspace) or "hadron" (.hadron internals). The
// editor opens such a file read-only and says why, instead of failing at Save.
function readOnlyHeader(res, jail) {
  const w = judge(jail.lexical, { mode: "write", workspace: WORKSPACE, agents: jailAgents });
  if (!w.ok) res.set("X-File-Read-Only", w.reason === "hadron" ? "hadron" : "readonly");
}

// Every path goes through the file jail first (fileJail): a refusal is a 403
// whose `error` says why and what to do, which the client shows in the tab.
// The file is read at the real path the jail judged, and that path must still
// be its own real path after the read — a folder swapped for a symlink in
// between is refused, never served.
app.get("/api/file", (req, res) => {
  const raw = req.query.path;
  if (!raw || typeof raw !== "string") return res.status(400).json({ error: "path is required" });
  if (/^https?:\/\//.test(raw)) return res.status(400).json({ error: "not a file path" });
  const jail = fileJail(raw, "read");
  if (!jail.ok) return res.status(403).json({ error: jail.error });
  const filePath = jail.canonical;
  const stillReal = () => { try { return realpathSync(filePath) === filePath; } catch { return false; } };
  let fd;
  try {
    // Read from one open descriptor whose device + inode match the file the
    // jail judged: a name swapped between the judgement and the open is
    // refused, and the bytes come from the file that was checked. openRegular
    // refuses anything but a regular file before it opens (a FIFO would block
    // the event loop), opens non-blocking with O_NOFOLLOW, and caps the size.
    const judged = statSync(filePath);
    let stat;
    try { ({ fd, stat } = openRegular(filePath)); } catch (e) {
      if (e.code === "ENOTREG") return res.status(400).json({ error: refusalText(raw, "notfile", "read") });
      if (e.code === "ETOOBIG") return res.status(413).json({ error: `${raw} is ${Math.round(e.size / 1048576)} MB — the panel opens files up to ${FILE_READ_MAX / 1048576} MB; open it in the terminal`, size: e.size });
      throw e;
    }
    // Linux: the descriptor's own path must be the path the jail judged.
    let fdPath = null;
    if (process.platform === "linux") { try { fdPath = realpathSync(`/proc/self/fd/${fd}`); } catch {} }
    if (stat.dev !== judged.dev || stat.ino !== judged.ino || (fdPath !== null && fdPath !== filePath)) {
      console.warn(`[file] a path changed between the jail's check and the open — answered 403`);
      return res.status(403).json({ error: refusalText(raw, "changed", "read") });
    }
    const linked = linkDenied(stat, WORKSPACE);
    if (linked) {
      warnOnce(`file-jail:link-${linked}:-`, `[file] refused a read of a hard link ${linked === "token" ? "to a .hadron token" : linked === "hadron" ? "to a file in .hadron" : linked === "credential" ? "to a credential store" : "that could not be checked against the credential stores"} — answered 403`);
      return res.status(403).json({ error: refusalText(raw, linked, "read") });
    }
    const ext = filePath.split(".").pop().toLowerCase();
    // no-store: artifact content must always be served fresh. With heuristic
    // caching (Last-Modified, no Cache-Control) the browser could revalidate
    // into a 304 that resurrects a stale cached body — the editor's preview
    // toggle then rendered old file content (flaky M7 repro). The same URL is
    // also HEAD-polled with different headers, which corrupts cache validators.
    res.set("Cache-Control", "no-store");
    res.set("Last-Modified", stat.mtime.toUTCString());
    res.set("X-File-Mtime", String(stat.mtimeMs));
    res.set("X-File-Revision", fileRevision(stat));
    res.set("X-Content-Type-Options", "nosniff");
    const mime = fileMime(filePath);
    if (ACTIVE_MIMES.has(mime)) res.set("Content-Security-Policy", FILE_SANDBOX_CSP);
    readOnlyHeader(res, jail);
    const body = IMAGE_MIMES[ext] ? readFileSync(fd) : readFileSync(fd, "utf-8");
    if (!stillReal()) {
      console.warn(`[file] read of a path whose folder changed during the read — answered 403`);
      return res.status(403).json({ error: `${raw} changed while it was read — open it again` });
    }
    res.type(mime).send(body);
  } catch (e) {
    res.status(404).json({ error: "file not found" });
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
});

// Write API — edits an *existing* file in place. Restricted to regular files that
// already exist (so it can't be used to create arbitrary new files anywhere the
// server user can write); token + host + origin are already enforced by requireAuth.
//
// Conditional write: when the body carries `baseRevision` (the revision the
// editor's draft is based on), a mismatch with the file's CURRENT revision
// means someone (usually an agent) wrote the file since — refuse with 409 and
// hand back the current content so the client can offer Compare/Overwrite.
// Callers that omit baseRevision keep the old unconditional semantics.
// The write itself is temp+rename: a concurrent reader sees the old content or
// the new, never half of it.
app.post("/api/file", (req, res) => {
  const raw = req.body && req.body.path;
  if (!raw || typeof raw !== "string") return res.status(400).json({ error: "path is required" });
  const content = req.body && req.body.content;
  if (typeof content !== "string") return res.status(400).json({ error: "content (string) is required" });
  const baseRevision = req.body && req.body.baseRevision;
  // The jail's write rule (file-jail.js): inside the workspace only — a pin,
  // an agent's folder or a transcript outside it opens read-only. .hadron internals are
  // control surfaces, not documents: config.json defines launcher argv (command
  // execution), agents/*.json and token gate auth — the jail refuses any path
  // with a .hadron component, judged on the real path, so a symlinked detour
  // into .hadron is caught too.
  const jail = fileJail(raw, "write");
  if (!jail.ok) return res.status(403).json({ error: jail.error });
  const filePath = jail.lexical;
  let stat;
  try { stat = statSync(filePath); } catch { return res.status(404).json({ error: "file not found" }); }
  if (!stat.isFile()) return res.status(400).json({ error: "not a regular file" });
  // A file with more than one hard link is refused: its other names may be
  // anywhere — .hadron/config.json, a credential store — and the jail judged
  // only this one. A rename would also split the names onto two inodes.
  if (stat.nlink > 1) return res.status(409).json({ error: `${raw} has several hard links — edit it in the terminal` });
  let canonical;
  try { canonical = realpathSync(filePath); } catch { return res.status(404).json({ error: "file not found" }); }
  if (canonical !== jail.canonical) return res.status(409).json({ error: "the file's folder changed during the write" });
  if (baseRevision !== undefined && fileRevision(stat) !== baseRevision) {
    let currentContent = null;
    try { currentContent = readRegular(canonical, { encoding: "utf-8" }); } catch {}
    return res.status(409).json({
      error: "revision_conflict",
      currentRevision: fileRevision(stat),
      currentContent,
    });
  }
  // The write lands on the file the path names after symlinks (the realpath
  // checked above): a symlinked artifact keeps its link, and the target is
  // replaced. The temp file is created beside the target with the target's
  // mode bits, so an executable script or a 0600 file stays what it was.
  // After the rename the parent directory is resolved again — when it
  // is no longer the one validated above (a directory swapped for a symlink
  // in between), the write went somewhere else: logged and answered 409.
  const parentBefore = dirname(canonical);
  let tmp = null;
  try {
    if (process.env.HADRON_TEST_SWAP_PARENT_BEFORE_WRITE === "1" && basename(canonical).includes(".swap-me.")) testSwapParent(parentBefore);
    tmp = `${canonical}.hadron-write-${process.pid}-${Date.now()}`;
    const mode = stat.mode & 0o7777;
    writeFileSync(tmp, content, { encoding: "utf-8", mode, flag: "wx" });
    chmodSync(tmp, mode); // the umask trimmed the create mode
    renameSync(tmp, canonical);
    tmp = null;
    let parentAfter = null;
    try { parentAfter = realpathSync(parentBefore); } catch {}
    if (parentAfter !== parentBefore) {
      console.warn(`[file] write to ${canonical}: its folder resolved to ${parentAfter || "(gone)"} after the rename — answered 409`);
      return res.status(409).json({ error: "the file's folder changed during the write" });
    }
    const newStat = statSync(canonical);
    res.set("X-File-Mtime", String(newStat.mtimeMs));
    res.set("X-File-Revision", fileRevision(newStat));
    res.json({ ok: true, mtime: newStat.mtimeMs, revision: fileRevision(newStat) });
  } catch (e) {
    if (tmp) { try { unlinkSync(tmp); } catch {} }
    res.status(500).json({ error: "write failed" });
  }
});

// Test hook (HADRON_TEST_SWAP_PARENT_BEFORE_WRITE=1, files named *.swap-me.*):
// the folder a write was validated in is swapped for a symlink to a sibling
// folder before the temp file is created — the race the post-rename check catches.
function testSwapParent(dir) {
  const elsewhere = `${dir}.elsewhere`;
  mkdirSync(elsewhere, { recursive: true });
  renameSync(dir, `${dir}.moved`);
  symlinkSync(elsewhere, dir);
}

app.get("/api/files/suggest", (req, res) => {
  // Same jail contract as /api/files/browse: the SERVER owns the start dir — the
  // agent's cwd (via agentId), else the workspace root. The old client-supplied
  // `cwd` param is gone: it let any caller point recursive enumeration at an
  // arbitrary directory. Canonical (realpath) containment in the workspace root;
  // anything outside clamps to the root.
  const rawAgentId = String(req.query.agentId || "");
  let root;
  try { root = realpathSync(WORKSPACE); } catch { return res.status(500).json({ error: "workspace root unavailable" }); }
  let cwd = resolveAgentCwd(rawAgentId && isValidId(rawAgentId) ? sessions.get(rawAgentId) : null);
  try { cwd = realpathSync(cwd); } catch { cwd = root; }
  if (cwd !== root && !cwd.startsWith(root + "/")) cwd = root;
  const agentId = rawAgentId.toLowerCase();
  const PATTERNS = /\.(md|py|ipynb|csv|sql|js|ts|jsx|tsx|yaml|yml|json|sh|go|rs|rb|java|toml|html|css|txt)$/i;
  const IGNORE = /^(node_modules|\.git|__pycache__|\.venv|\.env|\.hadron|\.cache|\.next|dist|build|\.tox)$/;
  const HUMAN_EXT = /\.(md|html|htm|csv|ipynb)$/i;
  const SOURCE_EXT = /\.(js|ts|jsx|tsx|py|go|rs|java|rb|sh)$/i;
  const CONFIG_EXT = /\.(json|yaml|yml|toml|css)$/i;
  const OUTPUT_KW = /output|report|review|summary|result|spike|notes|doc/i;
  const OUTPUT_DIR = /^(docs|output|reports|results|reviews)\//i;
  const MAX_FILES = 80;
  const results = [];

  // Jail contract at EVERY level (check → read → recheck), not just the root: a
  // real subdir can be swapped for an external symlink between the parent readdir
  // and the recursive descent. Each scan() requires its dir to still BE the
  // canonical jail-contained path it was derived as (the parent chain starts at
  // the realpathed scan root, so `realpath(dir) === dir` implies both identity and
  // containment), reads via that canonical path, and re-verifies after the read —
  // a mismatch discards that subtree only. Symlinked dirs are never followed:
  // Dirent.isDirectory() is false for symlinks — keep it that way.
  function scan(dir, depth) {
    if (depth > 3 || results.length >= MAX_FILES) return;
    let canon;
    try { canon = realpathSync(dir); } catch { return; }
    if (canon !== dir) return; // a component was swapped since the parent read
    if (canon !== root && !canon.startsWith(root + "/")) return;
    let entries;
    try { entries = readdirSync(canon, { withFileTypes: true }); } catch { return; }
    // recheck: discard the subtree if the dir was swapped during the read.
    try { if (realpathSync(dir) !== canon) return; } catch { return; }
    for (const entry of entries) {
      if (results.length >= MAX_FILES) break;
      if (IGNORE.test(entry.name)) continue;
      const fullPath = join(canon, entry.name); // canonical child path
      if (entry.isDirectory()) { // false for symlinks — never descends a symlinked dir
        scan(fullPath, depth + 1);
      } else if (PATTERNS.test(entry.name)) {
        const relPath = fullPath.slice(cwd.length + 1);
        results.push({ path: relPath, name: entry.name });
      }
    }
  }

  scan(cwd, 0);

  const scored = results.map(f => {
    let score = 0;
    const nameLower = f.name.toLowerCase();
    if (agentId && nameLower.includes(agentId)) score += 50;
    if (nameLower === "readme.md") score += 30;
    if (HUMAN_EXT.test(f.name)) score += 20;
    if (OUTPUT_KW.test(nameLower)) score += 15;
    if (OUTPUT_DIR.test(f.path)) score += 10;
    if (SOURCE_EXT.test(f.name)) score -= 10;
    if (CONFIG_EXT.test(f.name)) score -= 15;
    if (f.name.startsWith(".")) score -= 15;
    return { ...f, score };
  });

  const filtered = scored.filter(f => f.score > -15);
  filtered.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  // `base` = the resolved scan root the server ACTUALLY used (realpathed, possibly
  // clamped). Clients must join/de-dupe result paths against it — guessing from the
  // lexical session.cwd disagrees with it for symlinked or clamped cwds.
  res.json({ base: cwd, files: filtered });
});

// Directory listing for the add-artifact popover and dir-artifact groups. The jail
// is the WORKSPACE root (server-owned — the client never supplies a base dir), and
// containment is checked on CANONICAL paths (realpathSync of both sides) so a
// symlink inside the workspace pointing outside can't escape it — a textual
// startsWith on the raw path could. The client sends agentId + a workspace-relative
// `path`; omitting `path` entirely means "the agent's start dir" (resolveAgentCwd),
// whose workspace-relative prefix comes back as `rel` so the breadcrumb can show
// where browsing started. ".." navigation works up to the root, never above.
// `hidden=1` adds dotfiles; the bulky-dir IGNORE list (which includes .git and
// .hadron — always hidden) applies in BOTH modes.
app.get("/api/files/browse", (req, res) => {
  const IGNORE = /^(node_modules|\.git|__pycache__|\.venv|\.env|\.hadron|\.cache|\.next|dist|build|\.tox)$/;
  const showHidden = req.query.hidden === "1";

  let root;
  try { root = realpathSync(WORKSPACE); } catch { return res.status(500).json({ error: "workspace root unavailable" }); }

  let target;
  if (req.query.path === undefined) {
    const agent = req.query.agentId && isValidId(req.query.agentId) ? sessions.get(req.query.agentId) : null;
    target = resolveAgentCwd(agent); // falls back to WORKSPACE
  } else {
    target = resolve(root, String(req.query.path));
  }
  try { target = realpathSync(target); } catch { return res.status(404).json({ error: "directory not found" }); }
  if (target !== root && !target.startsWith(root + "/")) {
    return res.status(403).json({ error: "path outside workspace" });
  }

  let entries;
  try { entries = readdirSync(target, { withFileTypes: true }); } catch { return res.status(404).json({ error: "directory not found" }); }

  const dirs = [];
  const files = [];
  for (const entry of entries) {
    if (IGNORE.test(entry.name)) continue;
    if (!showHidden && entry.name.startsWith(".")) continue;
    if (entry.isDirectory()) {
      // Non-recursive child count: dir-artifact groups show subdirs as inert rows
      // with a count instead of recursing (v1). The count read gets its OWN
      // check → read → recheck: the child can be swapped for an external symlink
      // after the Dirent snapshot, and rechecking only `target` wouldn't catch it —
      // the count would leak an outside dir's entry count. Any escape, swap or
      // ENOENT just omits the count (null); one racy child never fails the listing.
      let count = null;
      try {
        const childPath = join(target, entry.name);
        const canon = realpathSync(childPath);
        if (canon === root || canon.startsWith(root + "/")) {
          const n = readdirSync(canon).length;
          if (realpathSync(childPath) === canon) count = n;
        }
      } catch {}
      dirs.push({ name: entry.name, type: "dir", count });
    } else {
      files.push({ name: entry.name, type: "file" });
    }
  }
  // Jail contract: check → read → recheck. `target` was canonical and contained
  // before the reads, but a path component can be swapped for a symlink between the
  // containment check and the readdir calls (realpath-to-use race). Re-canonicalize
  // after ALL reads and discard the listing unless the path still resolves to the
  // same jailed target. (Portable revalidate-around-use — no /proc fd tricks.)
  try {
    if (realpathSync(target) !== target) return res.status(403).json({ error: "path outside workspace" });
  } catch { return res.status(404).json({ error: "directory not found" }); }

  dirs.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => a.name.localeCompare(b.name));
  res.json({ entries: [...dirs, ...files], rel: target === root ? "" : target.slice(root.length + 1) });
});

// ═══ TERMINAL PATH RESOLUTION ═══
// Clickable terminal paths: the client matches path-ish tokens in xterm output and
// asks here whether a token resolves to a real file. A relative token (./x, src/x.py)
// is meaningless without a base, so we resolve it against the agent's *pane* cwd —
// what the agent actually printed it relative to — not the static agent.cwd. Absolute
// and ~/ paths resolve through the same resolveFilePath policy as every other file
// read. Returns the canonical path only when it's an existing regular file, so the
// link only lights up for something openable. GET (no mutation) — auth allows reads.
app.get("/api/resolve-path", (req, res) => {
  const raw = req.query.path;
  if (!raw || typeof raw !== "string") return res.status(400).json({ error: "path is required" });
  const id = req.query.session;
  // Pane cwd for relative tokens. tmux exposes the live foreground cwd of the pane;
  // fall back to the agent's configured cwd, then the workspace root.
  let paneCwd = null;
  if (isValidId(id)) {
    paneCwd = tmuxSafe(["display-message", "-p", "-t", tmuxSessionName(id), "-F", "#{pane_current_path}"]);
    if (!paneCwd) paneCwd = resolveAgentCwd(sessions.get(id));
  }
  const base = paneCwd || WORKSPACE;

  let abs;
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return res.status(400).json({ error: "not a file path" });
  } else if (raw.startsWith("/") || raw.startsWith("~")) {
    abs = resolveFilePath(raw); // absolute / ~ → same policy as every other file read
  } else {
    abs = resolve(base, raw); // relative → resolve against the pane's cwd
  }

  // Only a path the jail would serve or let be pinned lights up (a click pins
  // it, which opens it): elsewhere the answer is 404 whether the file exists or
  // not, so this is no existence probe outside the folders Hadron opens.
  const lexical = resolve(abs);
  if (!judge(lexical, { mode: "read", workspace: WORKSPACE, agents: jailAgents }).ok && pinVerdict(lexical, { workspace: WORKSPACE })) {
    return res.status(404).json({ error: "file not found" });
  }
  try {
    const stat = statSync(abs);
    if (!stat.isFile()) return res.status(404).json({ error: "not a regular file" });
    res.json({ path: abs });
  } catch {
    res.status(404).json({ error: "file not found" });
  }
});

// ═══ KERNEL CONFIG API ═══
function getKernelConfig() {
  const configPath = join(getWorkspaceDir(), ".hadron", "config.json");
  try {
    const config = JSON.parse(readFileSync(configPath, "utf-8"));
    return config.kernels || {};
  } catch {
    return {};
  }
}

app.get("/api/kernels", (req, res) => {
  const kernels = getKernelConfig();
  res.json(kernels);
});

// config.json is the workspace's launcher and kernel definition: written
// through a temp file + rename, so a crash or a concurrent reader never sees
// it torn (a torn config drops every launcher until it is repaired by hand).
function writeConfigAtomic(configPath, config) {
  const tmp = `${configPath}.${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(config, null, 2));
    renameSync(tmp, configPath);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}
// The kernel map: runtime name → env directory (strings only).
function validKernelMap(v) {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
}

app.put("/api/kernels", (req, res) => {
  if (!validKernelMap(req.body)) return res.status(400).json({ error: "kernels must be an object of runtime → env path strings" });
  const out = updateWorkspaceConfig((config) => { config.kernels = req.body; });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  res.json(out.config.kernels);
});

// PATCH = atomic partial update. A client-side GET→merge→PUT loses updates when
// two callers race (each PUTs its own stale snapshot); merging HERE — inside one
// synchronous handler on node's single thread — cannot interleave.
app.patch("/api/kernels", (req, res) => {
  if (!validKernelMap(req.body)) return res.status(400).json({ error: "kernels must be an object of runtime → env path strings" });
  const out = updateWorkspaceConfig((config) => { config.kernels = { ...(config.kernels || {}), ...req.body }; });
  if (out.error) return res.status(out.status || 500).json({ error: out.error });
  res.json(out.config.kernels);
});

function resolveKernelEnv(runtime) {
  const kernels = getKernelConfig();
  const envPath = kernels[runtime];
  if (!envPath) return null;
  const resolved = envPath.replace(/^~/, process.env.HOME);
  if (!existsSync(join(resolved, "bin", "python3"))) return null;
  return resolved;
}

// ═══ MARIMO LAUNCHER + PROXY ═══
const marimoProcesses = new Map(); // filePath -> { process, port }
let nextMarimoPort = 7860;

function isPortInUse(port) {
  try {
    const out = execSync(`lsof -nP -iTCP:${port} -sTCP:LISTEN 2>/dev/null`, { encoding: "utf-8", timeout: 2000 }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

function findFreePort() {
  for (let i = 0; i < 100; i++) {
    const port = nextMarimoPort++;
    if (!isPortInUse(port)) return port;
  }
  throw new Error("No free marimo ports in range");
}

function killOrphanedMarimos() {
  // Only kill marimos on ports in our managed range (7860+), not user's own notebooks
  try {
    const lines = execSync("ps ax -o pid=,args= 2>/dev/null", { encoding: "utf-8", timeout: 3000 }).trim().split("\n");
    for (const line of lines) {
      if (!line.includes("marimo") || !line.includes("edit")) continue;
      const portMatch = line.match(/--port\s+(\d+)/);
      if (!portMatch) continue;
      const port = parseInt(portMatch[1]);
      if (port < 7860 || port > 7959) continue;
      const pid = parseInt(line.trim());
      if (!pid || isNaN(pid)) continue;
      console.log(`[marimo] Killing orphaned marimo process ${pid} (port ${port})`);
      try { process.kill(pid); } catch {}
    }
  } catch {}
}

killOrphanedMarimos();

app.post("/api/marimo/start", (req, res) => {
  if (typeof req.body.filePath !== "string" || !req.body.filePath) return res.status(400).json({ error: "filePath required" });
  const filePath = resolveFilePath(req.body.filePath);
  // A notebook server edits the file it opens: the jail's write rule.
  const jail = fileJail(req.body.filePath, "write");
  if (!jail.ok) return res.status(403).json({ error: jail.error });
  if (!existsSync(filePath)) return res.status(404).json({ error: "file not found" });

  const existing = marimoProcesses.get(filePath);
  if (existing) {
    return res.json({ port: existing.port, proxyBase: `/marimo-proxy/${existing.port}` });
  }

  try {
    const port = findFreePort();
    const kernelEnv = resolveKernelEnv("marimo");
    const venvDir = kernelEnv || join(__dirname, "..", ".venv");
    const marimoCmd = join(venvDir, "bin", "marimo");
    const marimoExe = existsSync(marimoCmd) ? marimoCmd : "marimo";
    const venvEnv = {
      ...process.env,
      VIRTUAL_ENV: venvDir,
      PATH: `${join(venvDir, "bin")}:${process.env.PATH}`,
    };
    const proc = cpSpawn(
      marimoExe, ["edit", filePath, "--port", String(port), "--headless", "--no-token", "--host", "127.0.0.1", "--watch"],
      { stdio: "pipe", env: venvEnv }
    );
    proc.on("error", (err) => {
      console.error(`Marimo failed to start: ${err.message}`);
      marimoProcesses.delete(filePath);
    });
    proc.on("exit", () => {
      console.log(`Marimo process exited for ${filePath}`);
      marimoProcesses.delete(filePath);
    });
    marimoProcesses.set(filePath, { process: proc, port });
    console.log(`[marimo] Starting on port ${port} for ${filePath}`);

    // Wait for marimo to be ready (poll until it responds)
    let attempts = 0;
    const checkReady = () => {
      attempts++;
      const checkReq = http.get(`http://127.0.0.1:${port}/`, (r) => {
        r.resume();
        res.json({ port, proxyBase: `/marimo-proxy/${port}` });
      });
      checkReq.on("error", () => {
        if (attempts < 15) setTimeout(checkReady, 500);
        else res.json({ port, proxyBase: `/marimo-proxy/${port}` });
      });
      checkReq.setTimeout(1000, () => { checkReq.destroy(); });
    };
    setTimeout(checkReady, 1000);
  } catch (e) {
    res.status(500).json({ error: `Failed to start marimo: ${e.message}` });
  }
});

app.post("/api/marimo/stop", (req, res) => {
  const filePath = resolveFilePath(req.body.filePath);
  const entry = marimoProcesses.get(filePath);
  if (entry) {
    try { entry.process.kill(); } catch {}
    marimoProcesses.delete(filePath);
  }
  res.json({ ok: true });
});

// ═══ JUPYTER SERVER ═══
const jupyterProcesses = new Map();
let nextJupyterPort = 7900;

app.post("/api/jupyter/start", (req, res) => {
  if (typeof req.body.filePath !== "string" || !req.body.filePath) return res.status(400).json({ error: "filePath required" });
  const filePath = resolveFilePath(req.body.filePath);
  // A notebook server edits the file it opens: the jail's write rule.
  const jail = fileJail(req.body.filePath, "write");
  if (!jail.ok) return res.status(403).json({ error: jail.error });
  if (!existsSync(filePath)) return res.status(404).json({ error: "file not found" });

  const existing = jupyterProcesses.get(filePath);
  if (existing) {
    return res.json({ port: existing.port, proxyBase: `/jupyter-proxy/${existing.port}` });
  }

  try {
    const port = findFreePort();
    const kernelEnv = resolveKernelEnv("jupyter");
    const venvDir = kernelEnv || join(__dirname, "..", ".venv");
    const jupyterCmd = join(venvDir, "bin", "jupyter");
    const jupyterExe = existsSync(jupyterCmd) ? jupyterCmd : "jupyter";
    const venvEnv = {
      ...process.env,
      VIRTUAL_ENV: venvDir,
      PATH: `${join(venvDir, "bin")}:${process.env.PATH}`,
    };
    const notebookDir = filePath.substring(0, filePath.lastIndexOf("/"));
    const baseUrl = `/jupyter-proxy/${port}/`;
    const proc = cpSpawn(
      jupyterExe,
      ["notebook", "--no-browser", "--port", String(port), "--ip", "127.0.0.1",
       "--ServerApp.token=", "--ServerApp.password=", "--ServerApp.disable_check_xsrf=True",
       "--ServerApp.allow_origin=*", `--ServerApp.base_url=${baseUrl}`,
       "--notebook-dir", notebookDir],
      { stdio: "pipe", env: venvEnv }
    );
    proc.stderr.on("data", (d) => console.error(`[jupyter] ${d}`));
    proc.on("error", (err) => {
      console.error(`Jupyter failed to start: ${err.message}`);
      jupyterProcesses.delete(filePath);
    });
    proc.on("exit", (code) => {
      console.log(`Jupyter process exited for ${filePath} (code ${code})`);
      jupyterProcesses.delete(filePath);
    });
    jupyterProcesses.set(filePath, { process: proc, port, notebookDir });
    console.log(`Starting Jupyter on port ${port} for ${filePath}`);

    let attempts = 0;
    const fileName = filePath.substring(filePath.lastIndexOf("/") + 1);
    const checkReady = () => {
      // Spawn failed or exited (e.g. jupyter not installed): say so now, so the
      // client falls back to the static preview instead of iframing a dead proxy.
      if (!jupyterProcesses.has(filePath)) return res.json({ error: "jupyter unavailable" });
      attempts++;
      const checkReq = http.get(`http://127.0.0.1:${port}${baseUrl}api/status`, (r) => {
        r.resume();
        res.json({ port, proxyBase: `/jupyter-proxy/${port}`, fileName });
      });
      checkReq.on("error", () => {
        if (attempts < 20) return setTimeout(checkReady, 500);
        // Never came up: kill it and say so — handing the client a proxyBase
        // to a dead server would iframe a blank pane over the static preview.
        const entry = jupyterProcesses.get(filePath);
        if (entry) {
          try { process.kill(-entry.process.pid); } catch {}
          try { entry.process.kill(); } catch {}
          jupyterProcesses.delete(filePath);
        }
        res.json({ error: "jupyter did not become ready" });
      });
      checkReq.setTimeout(1000, () => { checkReq.destroy(); });
    };
    setTimeout(checkReady, 1500);
  } catch (e) {
    res.status(500).json({ error: `Failed to start Jupyter: ${e.message}` });
  }
});

app.post("/api/jupyter/stop", (req, res) => {
  const { filePath } = req.body;
  const entry = jupyterProcesses.get(filePath);
  if (entry) {
    try { process.kill(-entry.process.pid); } catch {}
    try { entry.process.kill(); } catch {}
    jupyterProcesses.delete(filePath);
  }
  res.json({ ok: true });
});

// ═══ BACKGROUND STATE MONITORS ═══
const monitors = new Map();
const runtimeTrackers = new Map();

// Throttled checkpoint persistence: transitions (tombstone, new session id)
// flush immediately; heartbeat-only refreshes ride a 30s trailing write.
const runtimeSaveTimers = new Map();
// The one place a checkpoint reaches disk. Stamps lastPersistedAt so `hadron
// doctor` can tell a live-but-throttled checkpoint (fine) from one whose durable
// write never happened (a reboot would lose it). Durability, not just liveness.
// (RUNTIME_SAVE_INTERVAL_MS is defined earlier, beside the doctor threshold.)
// Input typed into an agent's PRIMARY pane acks everything raised so far (a
// shell tab is another tmux session — typing there says nothing about the
// agent's own screen). Only ever moves ackRev up to the current attentionRev.
// What counts as a keystroke and as typing: server/terminal-input.js.
function ackByInput(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return;
  const rev = s.attentionRev || 0;
  if (rev <= (s.ackRev || 0)) return;
  s.ackRev = rev;
  s.ackAt = new Date().toISOString();
  saveAgentLocked(s).catch((e) => console.error(`[attention] ${sessionId}: ${e.message}`));
}

function clearAutostartPending(sessionId) {
  const s = sessions.get(sessionId);
  if (!s?.autostartPending) return;
  delete s.autostartPending;
  saveAgentLocked(s).catch((e) => console.error(`[autostart] ${sessionId}: ${e.message}`));
}

function persistCheckpoint(session) {
  if (session.runtime) session.runtime.lastPersistedAt = new Date().toISOString();
  saveAgent(session);
}
function saveRuntimeCheckpoint(session, urgent) {
  if (urgent) {
    clearTimeout(runtimeSaveTimers.get(session.id));
    runtimeSaveTimers.delete(session.id);
    persistCheckpoint(session);
    return;
  }
  if (runtimeSaveTimers.has(session.id)) return;
  runtimeSaveTimers.set(session.id, setTimeout(() => {
    runtimeSaveTimers.delete(session.id);
    persistCheckpoint(session);
  }, RUNTIME_SAVE_INTERVAL_MS));
}

// Does any OTHER agent share this agent's cwd right now? Unknown cwd → true
// (conservative: a transcript can't be attributed without a cwd). This is the
// single source of truth for the tracker's scrape refusal AND the doctor's
// shared-cwd finding, so the two can never disagree.
function isCwdShared(sessionId) {
  const me = sessions.get(sessionId);
  if (!me || !me.cwd) return true;
  return [...sessions.values()].some((s) => s.id !== sessionId && s.cwd === me.cwd);
}

// The tracker's (and doctor's) view into claude's session registry for one
// agent: records must name this agent's tmux session AND its active pane
// exactly. `-t <name>` resolves (via exactTarget) to the same active pane the
// state detector reads, so the registry can never attribute a split pane's or
// a shell tab's claude to the agent. The tmux spawn only happens when a record
// names the session at all (see findRegistrySession). Pid reuse is guarded by
// the record's procStart (kernel start time: clock ticks on Linux, the `ps
// lstart` date on macOS) — see session-registry.js.
function registryLookupFor(sessionId, registry = null) {
  const tmuxName = tmuxSessionName(sessionId);
  return () => findRegistrySession({
    tmuxSession: tmuxName,
    paneTarget: () => tmuxSafe(["display-message", "-t", tmuxName, "-p", "#{window_id}.#{pane_id}"]),
    registry,
  });
}

// An agent on a custom launcher (cc-kimi …) while .hadron/config.json does
// not parse: its launcher cannot be resolved, and the fallback (bare claude,
// the builtin cursor) would resume the conversation under another provider.
// The resume is HELD instead — only when decideResume says it would fire
// (nothing to hold otherwise, nothing to warn about): runtime.resumeHeld
// {generation, at, launcher, paneHash?, paneId?, panePid?, path?, children?}
// is saved on the checkpoint, the pane is left at its fresh shell, warnOnce +
// a red `hadron doctor` row say so. A held resume is released ONLY into a pane
// nobody touched:
//  - the baseline is taken once, right after the pane is created: the shell's
//    screen read alike for a second (paneSnapshot: pane id, pane pid, cwd,
//    the shell's reaped-children counter, the screen's hash). A program in the
//    foreground before that (an rc file running one, a hand-started claude)
//    or no stable screen within RESUME_BASELINE_MS drops the hold — a baseline
//    is never taken later, on a screen someone may have cleared;
//  - a keystroke on the agent's own terminal WS (not a terminal-query reply)
//    drops the hold for good (operatorTypedInPane);
//  - typed some other way (a direct `tmux attach`): every 3-s poll
//    (retryHeldResumes), the release's check right before the paste and again
//    right before the Enter (resumeDeliver, under the pane lock, against the
//    pane id `%N`) require the same pane id and pid, the same cwd, the shell
//    as the tty's foreground process group (a nested shell, su, sudo -s fail
//    it), the same reaped-children counter (Linux /proc: any program the shell
//    ran — `ls`, `clear` — moves it) and the same screen. Not detectable: a
//    shell builtin (`export X=1`) cleared with Ctrl+L, in the same shell and
//    cwd — no program, nothing left on screen; on macOS (no /proc) also a
//    program run and then `clear`ed.
// A drop or a refusal sets runtime-only resumeRefused {why, at} (yellow
// doctor row while the pane is at a shell) + warnOnce("resume-refused:<id>").
// Every pane this boot creates starts a FRESH hold or none; archiving drops
// it. A server restart while held (same machine boot, the pane still there)
// keeps the hold only if its baseline was recorded; a hold from an earlier
// boot is dropped — that boot's own resume decision replaces it.
const resumeHolds = new Map(); // agent id → { baselining } while the hold lasts
const resumeReleases = new Map(); // agent id → { held, used } from a hold's release to its first delivery
const RESUME_BASELINE_MS = 15000;
const NOT_RESUMED = "not resumed — start the conversation in the pane yourself";
const launcherNeedsConfig = (session) => {
  const name = session.launchCommand;
  return !!name && !Object.hasOwn(BUILTIN_LAUNCHERS, name) && !getLaunchers()[name];
};
const resumeRuntimeName = (session) => (session.backend === "pi" ? "pi" : session.backend === "codex" ? "codex" : isScreenBackend(session.backend) ? "cursor" : "claude");
const safeLauncherName = (name) => (typeof name === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(name) ? name : null);
// A pane this boot created: a fresh hold, or none (an earlier hold's record
// and screen belong to a pane that is gone).
function holdResumeForConfig(sessionId, session) {
  const hold = launcherNeedsConfig(session) && !!workspaceConfigProblem()
    && decideResume(session.runtime, { runtimeName: resumeRuntimeName(session) }).resume;
  if (!hold) {
    if (session.runtime?.resumeHeld || resumeHolds.has(sessionId)) dropResumeHold(sessionId, session, null);
    return false;
  }
  delete session.resumeRefused;
  session.runtime.resumeHeld = { generation: BOOT.id, at: new Date().toISOString(), launcher: safeLauncherName(session.launchCommand) };
  saveRuntimeCheckpoint(session, true);
  const mem = { baselining: true };
  resumeHolds.set(sessionId, mem);
  warnOnce(`resume-config:${sessionId}`, `[resume] ${sessionId}: resume held — its launcher "${safeLauncherName(session.launchCommand) || "?"}" is defined in .hadron/config.json, which does not parse; it resumes by itself once the file parses (if nobody uses the pane meanwhile)`);
  takeResumeBaseline(sessionId, session, mem).catch((e) => dropResumeHold(sessionId, session, `its screen could not be recorded (${e.message}); ${NOT_RESUMED}`));
  return true;
}
// A tmux session that already existed at boot (the server restarted, the
// machine did not): keep this boot's hold when its baseline was recorded,
// drop it otherwise (the current screen is no proof nobody used the pane),
// drop an older boot's.
function carryResumeHold(sessionId, session) {
  const held = session.runtime?.resumeHeld;
  if (!held) { resumeHolds.delete(sessionId); return; }
  if (held.generation !== BOOT.id) { dropResumeHold(sessionId, session, null); return; }
  if (!held.paneHash || !held.paneId) { dropResumeHold(sessionId, session, `could not confirm the pane is untouched (the server restarted before its screen was recorded); ${NOT_RESUMED}`); return; }
  resumeHolds.set(sessionId, {});
}
// why: a reason the operator should see (a doctor row + a log line), or null
// (the hold simply has no pane any more, or the resume goes ahead).
function dropResumeHold(sessionId, session, why) {
  resumeHolds.delete(sessionId);
  if (session?.runtime?.resumeHeld) { delete session.runtime.resumeHeld; saveRuntimeCheckpoint(session, true); }
  if (why) resumeRefusedFor(sessionId, session, why);
}
// A refusal of the resume itself is history once the agent's program has been
// seen up in the pane for as many polls as the runtime tracker needs to settle
// (the operator started it by hand): the yellow row does not come back after
// it exits. A kept-back resumeCommand is not cleared this way — claude being
// up is exactly when that line is missing.
const REFUSAL_CLEAR_POLLS = 3;
function refusalClearer(session, isUp) {
  let n = 0;
  return (cmd) => {
    if (!isUp(cmd)) { n = 0; return; }
    if (++n >= REFUSAL_CLEAR_POLLS && session.resumeRefused && session.resumeRefused.what !== "resumeCommand") delete session.resumeRefused;
  };
}
// what: "held" (a held resume dropped or refused) or "resume" (a boot resume
// whose line was not sent).
function resumeRefusedFor(sessionId, session, why, what = "held") {
  if (session) session.resumeRefused = { why, at: new Date().toISOString(), what };
  const line = what === "resume" ? `[resume] ${sessionId}: resume not sent — ${why}` : `[resume] ${sessionId}: resume hold dropped — ${why}`;
  if (!warnOnce(`resume-refused:${sessionId}`, line)) console.log(line);
}
// A keystroke on the agent's own terminal WS (index.js onInput, terminal
// replies excluded): a held resume is never typed after it — unless the pane
// is in copy mode, where tmux takes the keys (q leaves it; the screen check
// still catches anything that reached the shell). It also acknowledges a
// kept-back resumeCommand (its doctor row goes).
function operatorTypedInPane(sessionId) {
  const session = sessions.get(sessionId);
  if (session?.resumeRefused?.what === "resumeCommand") delete session.resumeRefused;
  const rel = resumeReleases.get(sessionId);
  if (!rel && !resumeHolds.has(sessionId)) return;
  const target = rel?.held?.paneId || resumeHolds.get(sessionId) && session?.runtime?.resumeHeld?.paneId || tmuxSessionName(sessionId);
  if (paneInMode(target) === true) return;
  if (rel) rel.used = true;
  if (resumeHolds.has(sessionId)) dropResumeHold(sessionId, session, `the pane was used (a key was typed in its terminal); ${NOT_RESUMED}`);
}
// Is the pane in a tmux mode (copy mode — a mouse wheel turn with tmux `mouse
// on` enters it — or another mode)? Keys typed then go to the mode's key
// table, not the program: an Enter there is lost. null when tmux does not answer.
const PANE_IN_MODE = "the pane is in copy mode (scrolled back) — press q in it";
function paneInMode(target) {
  const out = tmuxSafe(["display-message", "-t", target, "-p", "#{pane_in_mode}"]);
  return out == null ? null : out.trim() === "1";
}
// Wait (bounded) for the pane to leave copy mode. null once it is out (or
// tmux does not answer — the delivery's own checks decide), else PANE_IN_MODE.
const RESUME_MODE_WAIT_MS = Math.min(Number(process.env.HADRON_TEST_RESUME_MODE_WAIT_MS) || 60000, 120000);
async function waitOutOfMode(target, ms = RESUME_MODE_WAIT_MS) {
  const t0 = Date.now();
  while (paneInMode(target) === true) {
    if (Date.now() - t0 >= ms) return PANE_IN_MODE;
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}
// The pane's text: the last 200 history lines and the screen, wrapped lines
// joined (-J), blank rows dropped, trailing whitespace trimmed, and a row that
// is a strict prefix of the next one dropped (readline redraws its prompt on a
// resize narrower than the prompt and leaves the cut first row behind) — a
// window resize (the agent opened in the dashboard, a narrow split) reads
// alike; anything typed or run does not.
function paneRows(target, info = {}) {
  const out = tmuxRead(["capture-pane", "-t", target, "-p", "-J", "-S", "-200"], info);
  if (out == null) return null;
  const all = out.split("\n").map((l) => l.replace(/\s+$/, "")).filter(Boolean);
  return all.filter((r, i) => !(i + 1 < all.length && all[i + 1].length > r.length && all[i + 1].startsWith(r)));
}
const rowsHash = (rows) => createHash("sha1").update(rows.join("\n")).digest("hex").slice(0, 16);
// The shell's reaped-children counter (cminflt, /proc/<pid>/stat field 11):
// it moves whenever the shell waited for a program it ran; a resize, an idle
// prompt or a builtin leave it alone. null without /proc (macOS).
function reapedChildren(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const n = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[7]);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}
// Is the shell the tty's foreground process group? (a nested shell, su,
// sudo -s or any program own it otherwise). null when ps does not answer.
function shellInForeground(pid) {
  try { return Number(execFileSync("ps", ["-o", "tpgid=", "-p", String(pid)], { encoding: "utf-8", timeout: 2000 }).trim()) === pid; }
  catch { return null; }
}
// A synchronous tmux read: null on failure, and info.timedOut set when tmux
// did not answer in time (a stalled server) rather than answering with an error.
function tmuxRead(args, info) {
  try { return tmux(args); }
  catch (e) { if (isTmuxTimeout(e)) info.timedOut = true; return null; }
}
// One synchronous read of the pane (no await inside: a check built on it runs
// right before the paste). null when tmux does not answer (info.timedOut: it
// timed out).
function paneSnapshot(target, info = {}) {
  const out = tmuxRead(["display-message", "-t", target, "-p", "#{pane_id}\t#{pane_pid}\t#{session_name}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_in_mode}"], info);
  if (out == null) return null;
  const [paneId, pid, session, cmd, path, mode] = out.replace(/\n$/, "").split("\t");
  const panePid = Number(pid);
  if (!/^%\d+$/.test(paneId || "") || !Number.isInteger(panePid) || panePid <= 0) return null;
  const rows = paneRows(paneId, info);
  if (rows == null) return null;
  return { paneId, panePid, session, cmd: (cmd || "").trim(), path, inMode: mode === "1", rows, fg: shellInForeground(panePid), children: reapedChildren(panePid) };
}
// Is the pane still the one the hold recorded, untouched? null = yes, else
// what changed. pasted: the resume line sits on the prompt (the check before
// the Enter) — the last row must end with it, and without it the screen must
// read as recorded.
// The hold's pane no longer in the agent's session, by tmux's own answer:
// true = gone (killed, split away, moved, the session recreated), false = still
// there, null = tmux did not answer (ask again next poll).
function heldPaneGone(sessionId, paneId) {
  let out;
  try { out = tmux(["list-panes", "-a", "-F", "#{pane_id}\t#{session_name}"]); } catch { return null; }
  const name = tmuxSessionName(sessionId);
  return !out.split("\n").some((l) => l === `${paneId}\t${name}`);
}
const PANE_UNREADABLE = "the pane could not be read";
const PANE_GONE = "the held pane is gone (killed, split away or recreated)";
// PANE_IN_MODE: not a change — the operator scrolled back; asked again later
// (the hold is kept, nothing typed: an Enter would go to copy mode).
function paneUntouched(sessionId, held, { pasted = null, used = false, info = {} } = {}) {
  if (used) return "a key was typed in its terminal";
  const snap = paneSnapshot(held.paneId, info);
  if (!snap || snap.session !== tmuxSessionName(sessionId)) {
    // A stalled tmux (timed out) would stall the gone-check too: ask next poll.
    if (!snap && info.timedOut) return PANE_UNREADABLE;
    const gone = heldPaneGone(sessionId, held.paneId);
    return gone ? PANE_GONE : PANE_UNREADABLE;
  }
  if (snap.panePid !== held.panePid) return "its shell was replaced";
  if (snap.inMode) return PANE_IN_MODE;
  if (!isShellCmd(snap.cmd)) return "a program runs in it";
  if (snap.fg !== true) return "its shell is not in the foreground (a nested shell, su or sudo?)";
  if (snap.path !== held.path) return "its working directory changed";
  if (held.children != null && snap.children !== held.children) return "its shell ran a command";
  let rows = snap.rows;
  if (pasted != null) {
    const last = rows[rows.length - 1] || "";
    if (!last.endsWith(pasted)) return "the line it was typed on changed";
    rows = [...rows.slice(0, -1), last.slice(0, last.length - pasted.length).replace(/\s+$/, "")].filter(Boolean);
    rows = rows.filter((r, i) => !(i + 1 < rows.length && rows[i + 1].length > r.length && rows[i + 1].startsWith(r)));
  }
  if (rowsHash(rows) !== held.paneHash) return "the pane's screen changed since it was created (typed in, or the shell printed something late)";
  return null;
}
// The baseline, once, right after the pane was created: the fresh shell in the
// foreground with a non-empty screen, read alike for a second.
async function takeResumeBaseline(sessionId, session, mem) {
  const t0 = Date.now();
  let prev = null, since = 0, seen = false;
  while (resumeHolds.get(sessionId) === mem) {
    if (Date.now() - t0 > RESUME_BASELINE_MS) {
      const why = seen ? "the prompt keeps redrawing" : "the pane could not be read";
      dropResumeHold(sessionId, session, `its fresh shell's screen could not be recorded within ${RESUME_BASELINE_MS / 1000} s (${why}); ${NOT_RESUMED}`);
      return;
    }
    const snap = paneSnapshot(tmuxSessionName(sessionId));
    if (snap) {
      seen = true;
      if (!isShellCmd(snap.cmd) || snap.fg === false) { dropResumeHold(sessionId, session, `the pane ran a program before its screen could be recorded; ${NOT_RESUMED}`); return; }
      const key = snap.fg && snap.rows.length ? JSON.stringify([snap.paneId, snap.panePid, snap.path, snap.children, rowsHash(snap.rows)]) : null;
      if (key && key === prev) {
        if (Date.now() - since >= 1000) {
          const held = session.runtime?.resumeHeld;
          if (!held || resumeHolds.get(sessionId) !== mem) return;
          Object.assign(held, { paneHash: rowsHash(snap.rows), paneId: snap.paneId, panePid: snap.panePid, path: snap.path, children: snap.children });
          saveRuntimeCheckpoint(session, true);
          mem.baselining = false;
          return;
        }
      } else { prev = key; since = Date.now(); }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}
// A tmux that timed out on a hold's read (stalled: every synchronous call
// blocks the server up to TMUX_TIMEOUT_MS) is not asked again for the other
// holds this poll, nor on the next polls for HELD_STALL_BACKOFF_MS — the 3-s
// tick would otherwise run the next blocking read before anything else.
const HELD_STALL_BACKOFF_MS = 15000;
let heldStallUntil = 0;
function retryHeldResumes() {
  if (!resumeHolds.size || Date.now() < heldStallUntil) return;
  let problem; // read once per poll, only once a pane passed its check
  for (const [id, mem] of [...resumeHolds]) {
    const s = sessions.get(id);
    const held = s?.runtime?.resumeHeld;
    if (!s || s.archived || !held || held.generation !== BOOT.id || !monitors.has(id)) { dropResumeHold(id, s, null); continue; }
    if (mem.baselining) continue;
    if (launchLocks.has(id) || handoffLocks.has(id) || handoffPending.has(id)) continue;
    const info = {};
    const changed = paneUntouched(id, held, { info });
    if (info.timedOut) { heldStallUntil = Date.now() + HELD_STALL_BACKOFF_MS; break; } // stalled: back off
    if (changed === PANE_UNREADABLE) continue; // tmux did not answer: next poll
    if (changed === PANE_IN_MODE) { mem.inMode = true; continue; } // scrolled back: next poll (doctor says so)
    mem.inMode = false;
    if (changed === PANE_GONE) { dropResumeHold(id, s, `${PANE_GONE}; ${NOT_RESUMED}`); continue; }
    if (changed) { dropResumeHold(id, s, `the pane changed while .hadron/config.json did not parse (${changed}); ${NOT_RESUMED}`); continue; }
    if (problem === undefined) problem = !!workspaceConfigProblem();
    if (problem) continue;
    if (launcherNeedsConfig(s)) { dropResumeHold(id, s, `.hadron/config.json parses again but defines no launcher "${safeLauncherName(s.launchCommand) || "?"}"; not resumed`); continue; }
    const release = { held: { ...held }, used: false };
    dropResumeHold(id, s, null);
    resumeReleases.set(id, release);
    console.log(`[resume] ${id}: .hadron/config.json parses again — resuming the held session`);
    resumeAgent(id, s, { release });
  }
}
// Tests only: HADRON_TEST_RESUME_RELEASE_DELAY_MS waits between a hold's
// release and its check before the paste, HADRON_TEST_RESUME_ENTER_DELAY_MS
// between the paste and the check before the Enter — the windows an operator
// could type in.
const testDelayMs = (name) => Math.min(Number(process.env[name]) || 0, 30000);
const RESUME_RELEASE_TEST_DELAY_MS = testDelayMs("HADRON_TEST_RESUME_RELEASE_DELAY_MS");
const RESUME_ENTER_TEST_DELAY_MS = testDelayMs("HADRON_TEST_RESUME_ENTER_DELAY_MS");
// performResume's deliveries, all under the pane lock and never into a pane
// in copy mode (paneInMode: a mouse wheel turn with tmux `mouse on` enters it
// and an Enter would go to copy mode's key table): each waits (bounded) for
// the pane to leave it, re-checks right before the paste and again before the
// Enter, and refuses when it stays — the operator's copy mode is never
// cancelled for them.
// - A released hold guards the FIRST one (the resume line): the buffer is
//   loaded, then paneUntouched runs synchronously right before the paste
//   (deliverToPane's guard — nothing awaits between them) and again before the
//   Enter, all against the pane id. A pane found in copy mode before the paste
//   is "not now": { refused, retry } — performResume rolls the attempt back and
//   logResumeResult puts the hold back (retryHeldResumes asks again).
// - The resumeCommand (followUp) goes into the program the resume started: it
//   waits until claude's prompt is on screen — the ❯ input line, empty, under
//   the box (atClaudePrompt, the outbox's proof) — then, right before the paste
//   and before the Enter, a fresh read must show claude still in the foreground
//   and the pane out of copy mode (resumeFollowUpGuard). A process named claude
//   that stopped reading its input (exiting) never shows the prompt: nothing is
//   typed — the line would sit in the tty and run at the shell prompt.
// - The plain boot resume line: the copy-mode wait and checks only.
const RESUME_PROMPT_WAIT_MS = Math.min(Number(process.env.HADRON_TEST_RESUME_PROMPT_WAIT_MS) || 20000, 120000);
function resumeFollowUpGuard(tmuxName, { isUp, program = "claude" }) {
  return () => {
    const out = tmuxSafe(["display-message", "-t", tmuxName, "-p", "#{pane_current_command}\t#{pane_in_mode}"]);
    if (out === null) return "the pane could not be read";
    const [cmd, mode] = out.replace(/\n$/, "").split("\t");
    if (!isUp((cmd || "").trim())) return `${program} is no longer running`;
    if (mode === "1") return PANE_IN_MODE;
    return null;
  };
}
// Wait until the follow-up may go: null, or why not. The prompt wait counts
// only time out of copy mode; copy mode has its own bound.
async function followUpReady(tmuxName, follow, check) {
  let promptWaited = 0, modeWaited = 0, last = Date.now();
  for (;;) {
    const why = check();
    const now = Date.now(), dt = now - last;
    last = now;
    if (why === PANE_IN_MODE) {
      modeWaited += dt;
      if (modeWaited >= RESUME_MODE_WAIT_MS) return `${PANE_IN_MODE} (it stayed in copy mode for ${Math.round(RESUME_MODE_WAIT_MS / 1000)} s)`;
    } else if (why) return why;
    else {
      promptWaited += dt;
      if (await atClaudePrompt(tmuxName)) return null;
      if (promptWaited >= RESUME_PROMPT_WAIT_MS) return `${follow.program || "claude"}'s prompt did not show within ${Math.round(RESUME_PROMPT_WAIT_MS / 1000)} s (a dialog on screen, or it is not reading its input)`;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}
const resumeDeliver = (sessionId, release) => {
  let first = true;
  return async (tmuxName, text, enter, follow = null) => {
    const guarded = !!release && first;
    first = false;
    if (follow?.followUp && typeof follow.isUp === "function") {
      const check = resumeFollowUpGuard(tmuxName, follow);
      const notReady = await followUpReady(tmuxName, follow, check);
      if (notReady) return { refused: notReady };
      return withPaneLock(sessionId, async () => {
        if (!(await atClaudePrompt(tmuxName))) return { refused: check() || `${follow.program || "claude"}'s prompt left the screen` };
        try { await deliverToPane(tmuxName, text, enter, check, async () => (await waitOutOfMode(tmuxName)) || check()); }
        catch (e) {
          if (e.enterHeld) return { refused: `${check() || "the pane changed"} — the line was typed but Enter was not sent; Primary shows it` };
          if (e.shell && !e.pasted) return { refused: e.shell };
          throw e;
        }
        return undefined;
      });
    }
    if (!guarded) {
      const stayed = await waitOutOfMode(tmuxName);
      if (stayed) return { refused: `${stayed} (it stayed in copy mode for ${Math.round(RESUME_MODE_WAIT_MS / 1000)} s); ${NOT_RESUMED}` };
      const modeCheck = () => (paneInMode(tmuxName) === true ? PANE_IN_MODE : null);
      return withPaneLock(sessionId, async () => {
        try { await deliverToPane(tmuxName, text, enter, modeCheck, async () => (await waitOutOfMode(tmuxName)) || modeCheck()); }
        catch (e) {
          if (e.enterHeld) return { refused: `${PANE_IN_MODE} — the resume line was typed but Enter was not sent; Primary shows the line — ${NOT_RESUMED}` };
          if (e.shell && !e.pasted) return { refused: `${e.shell}; ${NOT_RESUMED}` };
          throw e;
        }
        return undefined;
      });
    }
    if (RESUME_RELEASE_TEST_DELAY_MS) await new Promise((r) => setTimeout(r, RESUME_RELEASE_TEST_DELAY_MS));
    const usedAfterFix = (what) => `the pane changed after .hadron/config.json was fixed (${what}); ${NOT_RESUMED}`;
    return withPaneLock(sessionId, async () => {
      let enterHeld = null;
      try {
        await deliverToPane(release.held.paneId, text, enter,
          () => paneUntouched(sessionId, release.held, { used: release.used }),
          async () => {
            if (RESUME_ENTER_TEST_DELAY_MS) await new Promise((r) => setTimeout(r, RESUME_ENTER_TEST_DELAY_MS));
            enterHeld = (await waitOutOfMode(release.held.paneId)) || paneUntouched(sessionId, release.held, { pasted: text, used: release.used });
            return enterHeld;
          });
      } catch (e) {
        if (e.enterHeld && enterHeld) return { refused: `the pane changed after .hadron/config.json was fixed (${enterHeld}) — the resume line was typed but Enter was not sent; Primary shows the line — ${NOT_RESUMED}` };
        if (e.shell === PANE_IN_MODE && !e.pasted) return { refused: PANE_IN_MODE, retry: true };
        if (e.shell && !e.pasted) return { refused: usedAfterFix(e.shell) };
        throw e;
      } finally {
        if (resumeReleases.get(sessionId) === release) resumeReleases.delete(sessionId);
      }
      return undefined;
    });
  };
};
const logResumeResult = (sessionId, session, release = null) => (r) => {
  if (r.retry && release && !session.archived && monitors.has(sessionId)) {
    // A released hold whose pane went into copy mode before the paste: no
    // attempt spent, the hold is back as it was (retryHeldResumes asks again).
    session.runtime.resumeHeld = { ...release.held };
    saveRuntimeCheckpoint(session, true);
    resumeHolds.set(sessionId, { inMode: true });
    console.log(`[resume] ${sessionId}: ${PANE_IN_MODE} — the resume stays held until it leaves copy mode`);
    return;
  }
  if (session.resumeRefused?.what === "resumeCommand" && r.resume && r.ready && !r.followUpRefused) delete session.resumeRefused;
  if (r.followUpRefused) {
    // The resume itself ran; its resumeCommand was kept back (resume.js logged
    // the "not sent" line). A doctor note, warned once per agent.
    session.resumeRefused = { why: r.followUpRefused, at: new Date().toISOString(), what: "resumeCommand" };
    warnOnce(`resume-command:${sessionId}`, `[resume] ${sessionId}: resumeCommand not sent — ${r.followUpRefused}`);
  } else if (r.refused) resumeRefusedFor(sessionId, session, r.refused, release ? "held" : "resume");
  else if (r.reason) console.log(`[resume] ${sessionId}: skip — ${r.reason}`);
};
// A resume that will not start now: say so, once per call (a released hold
// that cannot go is a refusal the operator sees).
function resumeNotStarted(sessionId, session, release, why) {
  if (release) {
    if (resumeReleases.get(sessionId) === release) resumeReleases.delete(sessionId);
    resumeRefusedFor(sessionId, session, `${why}; ${NOT_RESUMED}`);
  } else console.log(`[resume] ${sessionId}: ${why}`);
}

// decideResume's verdict carried out: performResume under launchLocks (held
// for the whole resume, and only when one will happen).
function startResume(sessionId, session, decision, release, opts) {
  if (!decision.resume) { resumeNotStarted(sessionId, session, release, `skip — ${decision.reason}`); return; }
  if (launchLocks.has(sessionId) || handoffPending.has(sessionId)) { resumeNotStarted(sessionId, session, release, "not resumed — a launch or a handoff is already under way in this pane"); return; }
  launchLocks.add(sessionId);
  // A new attempt: an earlier kept-back resumeCommand is no longer the news.
  if (session.resumeRefused?.what === "resumeCommand") delete session.resumeRefused;
  performResume(session, tmuxSessionName(sessionId), { deliver: resumeDeliver(sessionId, release), save: (s) => saveAgent(s), ...opts, ...(release ? { settleMs: 0 } : {}) })
    .then(logResumeResult(sessionId, session, release))
    .catch((e) => { if (release) resumeRefusedFor(sessionId, session, `the resume failed: ${e.message}`); else console.error(`[resume] ${sessionId}: ${e.message}`); })
    .finally(() => { launchLocks.delete(sessionId); if (resumeReleases.get(sessionId) === release) resumeReleases.delete(sessionId); });
}

// The checkpointed conversation back in a pane this boot created (or one a
// resume hold left at its shell — release, see resumeDeliver): through the
// agent's own launcher. launchLocks is held for the whole resume, and only
// when one will happen (a new agent's autostart and a pending handoff
// delivery check it: a second launch typed into the fresh pane).
function resumeAgent(sessionId, session, { release = null } = {}) {
  if (isScreenBackend(session.backend)) return resumeScreenAgent(sessionId, session, { release });
  // Resume through the agent's own claude-kind launcher (cc-* wrappers carry
  // the provider config); non-claude/unknown launchers fall back to bare claude.
  const launcher = getLaunchers()[session.launchCommand];
  const launchArgv = launcher?.kind === "claude" ? launcher.argv : ["claude"];
  const decision = decideResume(session.runtime, { runtimeName: "claude" });
  startResume(sessionId, session, decision, release, { launchArgv });
}

// ensured: the caller already ran ensureTmuxSessionByName and passes its
// `created` (the terminal-connect path) — no second, synchronous has-session.
function startMonitor(sessionId, { ensured = null } = {}) {
  if (monitors.has(sessionId)) return;
  const session = sessions.get(sessionId);
  if (!session) return;

  const created = ensured === null ? ensureTmuxSession(sessionId, resolveAgentCwd(session)) : ensured;
  const detector = new StateDetector(tmuxSessionName(sessionId), session);
  detector.onAttention = (s) => saveAgentLocked(s).catch((e) => console.error(`[attention] ${sessionId}: ${e.message}`));
  detector.onBackendSeen = (prog) => followBackend(sessionId, detector, prog);
  monitors.set(sessionId, detector);

  if (isScreenBackend(session.backend)) { startCursorTracking(sessionId, session, detector, created); return; }
  const tracker = new RuntimeTracker(session, {
    save: saveRuntimeCheckpoint,
    // Shared-cwd agents can't be told apart by transcript scraping (the jsonl
    // head proves the cwd, not the owner) — the tracker refuses to scrape there.
    cwdShared: () => isCwdShared(sessionId),
    registry: registryLookupFor(sessionId),
  });
  runtimeTrackers.set(sessionId, tracker);
  const clearRefusal = refusalClearer(session, isClaudeCmd);
  detector.onCmd = (cmd) => { tracker.observe(cmd); clearRefusal(cmd); };

  console.log(`Monitor started for session: ${sessionId}`);
  if (!created) { carryResumeHold(sessionId, session); return; }
  if (!holdResumeForConfig(sessionId, session)) resumeAgent(sessionId, session);
}

// A cursor agent's launcher argv (its own cursor-kind launcher, else the
// builtin) and the chat store of the CLI it runs (classic cursor-agent or
// Grok Build — cursor-state.js launcherDialect).
function cursorLauncherArgv(session) {
  const own = getLaunchers()[session.launchCommand];
  return own?.kind === "cursor" ? own.argv : getLaunchers().cursor.argv;
}
const cursorStoreFor = (session) => cursorStore(launcherDialect(cursorLauncherArgv(session)));
// A Pi agent's launcher argv (its own pi-kind launcher, else the builtin).
function piLauncherArgv(session) {
  const own = getLaunchers()[session.launchCommand];
  return own?.kind === "pi" ? own.argv : getLaunchers().pi.argv;
}
const screenStoreFor = (session) => (session.backend === "pi" ? piStore() : session.backend === "codex" ? codexStore() : cursorStoreFor(session));
// A codex agent's launcher argv (its own codex-kind launcher, else the builtin).
function codexLauncherArgv(session) {
  const own = getLaunchers()[session.launchCommand];
  return own?.kind === "codex" ? own.argv : getLaunchers().codex.argv;
}

// Another agent at work in this cwd? Any backend: a claude agent can run
// `cursor-agent -p` from its Bash tool and write a chat into the same folder.
// A parked or archived agent is not at work (a handoff source is parked while
// its cursor peer runs). Unknown cwd → true.
function isCursorCwdShared(sessionId) {
  const me = sessions.get(sessionId);
  if (!me || !me.cwd) return true;
  return [...sessions.values()].some((s) => s.id !== sessionId && !s.archived && !s.parked && s.cwd === me.cwd);
}
// The cursor agent's checkpoint (cursor-resume.js) and, on a tmux session this
// boot had to create, its resume through the agent's own cursor launcher.
function startCursorTracking(sessionId, session, detector, created) {
  const pi = session.backend === "pi";
  const codex = session.backend === "codex";
  const store = screenStoreFor(session);
  const runtime = pi ? "pi" : codex ? "codex" : "cursor";
  const isUp = pi ? piIsUp : codex ? codexIsUp : cursorIsUp;
  const tracker = new CursorRuntimeTracker(session, { save: saveRuntimeCheckpoint, cwdShared: () => isCursorCwdShared(sessionId), chatMeta: store.meta, newestChat: store.newest, where: store.where, runtime, isUp, label: pi ? "Pi agent" : codex ? "codex agent" : "cursor agent" });
  runtimeTrackers.set(sessionId, tracker);
  const clearRefusal = refusalClearer(session, (cmd) => isUp(cmd, session));
  detector.onCmd = (cmd) => { tracker.observe(cmd); clearRefusal(cmd); };
  console.log(`Monitor started for session: ${sessionId} (${runtime})`);
  if (!created) { carryResumeHold(sessionId, session); return; }
  if (!holdResumeForConfig(sessionId, session)) resumeScreenAgent(sessionId, session);
}
function resumeScreenAgent(sessionId, session, { release = null } = {}) {
  const pi = session.backend === "pi";
  const codex = session.backend === "codex";
  const store = screenStoreFor(session);
  const runtime = pi ? "pi" : codex ? "codex" : "cursor";
  const isUp = pi ? piIsUp : codex ? codexIsUp : cursorIsUp;
  const argv = pi ? piLauncherArgv(session) : codex ? codexLauncherArgv(session) : cursorLauncherArgv(session);
  // Grok Build resumes inline like it was launched (launchLine); Pi resumes
  // with the flags it was launched with (--session-id opens the cwd's session).
  // codex resumes with the model and effort it was launched with
  // (`codex -m <model> -c model_reasoning_effort=<level> resume <id>`).
  const launchArgv = pi ? [...argv, ...PI_LAUNCH_FLAGS, "-e", PI_EXTENSION] : store.dialect === "grok" ? [...argv, "--no-alt-screen"] : codex ? [...argv, ...codexLaunchFlags(session, sessionId)] : argv;
  const cursor = { fileExists: store.exists, isUp: (cmd) => isUp(cmd, session), where: store.where, runtime, ...(pi ? { program: "Pi", resumeFlag: "--session-id" } : codex ? { program: "codex", resumeFlag: "resume" } : {}) };
  // Held for the whole resume — and only when one will happen (a new agent's
  // autostart checks the same lock): a pending handoff delivery
  // (resumeHandoffDeliveries) sees the fresh pane's shell too and would type a
  // second launch into it.
  const decision = decideResume(session.runtime, { runtimeName: runtime });
  startResume(sessionId, session, decision, release, { launchArgv, cursor });
}

// The operator quit the agent's program and started another backend's in its
// pane (the detector saw it for BACKEND_FOLLOW_POLLS polls, in a session of ONE
// pane): the record moves to that backend — as a respawn on it would
// (createAgentSession): the old conversation's identity, draft and queued
// messages stay behind (counted in the log line) — and the monitor restarts
// with that backend's reader and resume tracking. Nothing is launched (the
// program already runs). The launcher: the one this record last used for that
// kind (launchersByKind — a cc-kimi wrapper survives a round trip through
// cursor-agent), else the builtin of that kind. Never during a handoff or a
// launch (the detector asks again next poll). A save that fails leaves the
// monitor running on the new backend and says so (warnOnce + doctor row).
function followBackend(sessionId, detector, prog) {
  const s = sessions.get(sessionId);
  if (!s || s.archived || monitors.get(sessionId) !== detector) return;
  if (handoffLocks.has(sessionId) || handoffPending.has(sessionId) || launchLocks.has(sessionId)) return;
  const from = s.backend || "claude";
  if (from === prog || !(prog === "claude" || isScreenBackend(prog))) return;
  const launchers = getLaunchers();
  const byKind = { ...(s.launchersByKind || {}) };
  const curKind = launchers[s.launchCommand]?.kind;
  if (curKind === from) byKind[from] = s.launchCommand;
  const prevLauncher = s.launchCommand || "shell";
  if (curKind !== prog) s.launchCommand = launchers[byKind[prog]]?.kind === prog ? byKind[prog] : prog;
  s.launchersByKind = byKind;
  if (prog === "claude") delete s.backend; else s.backend = prog;
  const dropped = [];
  if (Array.isArray(s.outbox) && s.outbox.some((e) => e.state === "queued")) dropped.push(`${s.outbox.filter((e) => e.state === "queued").length} queued message(s)`);
  if (s.draft?.text) dropped.push("the composer draft");
  delete s.runtime; delete s.draft; delete s.outbox; delete s.backendFollowError;
  for (const k of ["cursorProc", "cursorUnknownSince", "piEvent", "piEventMismatch", "piEventsMissing", "dialog", "dialogMisses", "contextPct", "substatus", "usageWindow"]) delete s[k];
  clearUsage(s);
  if (from === "pi") piControl.drop(sessionId);
  piControlMissingSince.delete(sessionId);
  console.log(`[backend] ${sessionId}: the pane now runs ${prog === "cursor" ? "cursor-agent" : prog} — the agent follows (${from} → ${prog}), launcher ${prevLauncher} → ${s.launchCommand}${dropped.length ? `; dropped ${dropped.join(" and ")} of the ${from} conversation` : ""}; not launched by Hadron, so no resume id until one is seen`);
  try { stopMonitor(sessionId); } finally { startMonitorSafe(sessionId, { ensured: false }); }
  saveAgentLocked(s).catch((e) => {
    s.backendFollowError = { from, to: prog, at: new Date().toISOString(), error: String(e.code || e.message).slice(0, 120) };
    warnOnce(`backend-follow:${sessionId}`, `[backend] ${sessionId}: followed ${from} → ${prog} but the record could not be saved (${e.code || e.message}) — the file on disk still says ${from}; \`hadron doctor\` has the note`);
  });
}

function stopMonitor(sessionId) {
  const detector = monitors.get(sessionId);
  if (detector) {
    detector.dispose();
    monitors.delete(sessionId);
  }
  runtimeTrackers.delete(sessionId);
  clearTimeout(runtimeSaveTimers.get(sessionId));
  runtimeSaveTimers.delete(sessionId);
  transcriptCaches.delete(sessionId);
}

// ── Transcript summaries (last prompt / last reply / activity) ─────────────
// Read from claude's own transcript for every monitored agent whose session id
// the resume machinery correlated or the operator adopted (session.runtime.
// sessionId — never attributed by cwd alone; see server/transcript.js). Served
// as `transcript` on the wire form, never persisted, no session id inside.
// One stat per agent per poll; the tail is re-read only when the file changed.
const TRANSCRIPT_POLL_MS = 3000;
const transcriptCaches = new Map(); // agent id -> { file, size, mtimeMs, summary, files* }
// Catching up on long transcripts (the files reader, ~6 ms/MB) is spread over
// polls: this many bytes per tick across ALL agents, so a boot with twenty
// 100 MB sessions costs ~100 ms per tick for a while, never one long stall.
const FILES_POLL_BUDGET = 16 * 1024 * 1024;
// A slice under this is not offered to the files reader (it would only wait
// on it); the walk starts one agent later each tick so catch-up is fair, not
// positional — with N long transcripts at boot every agent gets a full chunk
// within N/2 ticks.
const FILES_MIN_CHUNK = 1024 * 1024;
let filesPollStart = 0;
function pollTranscripts() {
  let budget = FILES_POLL_BUDGET;
  const ids = [...monitors.keys()];
  const first = ids.length ? filesPollStart++ % ids.length : 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[(first + i) % ids.length];
    const s = sessions.get(id);
    if (!s) { transcriptCaches.delete(id); continue; }
    const sid = s.runtime?.sessionId;
    // A cursor agent's id names a cursor chat / Grok session, never a claude transcript.
    if (s.archived || !s.cwd || isScreenBackend(s.backend) || typeof sid !== "string" || !UUID_RE.test(sid)) {
      delete s.transcript;
      delete s.files;
      writtenCanonical.delete(id);
      transcriptCaches.delete(id);
      continue;
    }
    const file = transcriptPath(s.cwd, sid);
    let c = transcriptCaches.get(id);
    if (!c || c.file !== file) { c = { file }; transcriptCaches.set(id, c); }
    const summary = readTranscriptSummary(file, c);
    // Files the session touched (Changed section of the file panel) — same
    // file, same cache object, runtime-only like `transcript`, its own reader
    // (a null summary and a null files list both mean "unreadable").
    if (budget >= FILES_MIN_CHUNK) {
      const before = c.filesOffset || 0;
      const files = readTranscriptFiles(file, c, { chunkBytes: Math.min(FILES_CHUNK_BYTES, budget) });
      budget -= (c.filesOffset || 0) - before;
      if (files) s.files = files; else delete s.files;
      if (files) noteWritten(s); else writtenCanonical.delete(id);
      // Silent-failure rule: a record too long to read is skipped, the list
      // is a floor from then on (`truncated` on the wire) — say so once.
      if (files && files.skipped) warnOnce(`transcript-files:${id}`, `[${id}] a transcript record longer than ${FILES_MAX_LINE >> 20} MB was skipped — the Changed list is a floor`);
    } // budget spent: the last picture stands until the next poll
    if (summary) { s.transcript = summary; continue; }
    delete s.transcript;
    // Silent-failure rule: a checkpointed session whose transcript can't be read
    // (deleted/rotated, cwd mapping to another claude project dir, EACCES) turns
    // the preview off without breaking anything — warn once per agent and let
    // `hadron doctor` show it (transcriptPreview on the row). No session id in
    // the message: the directory is enough to look.
    warnOnce(`transcript:${id}`, `[${id}] transcript for the checkpointed session is unreadable under ${dirname(file)} — last-reply preview off`);
  }
}
// For `hadron doctor`: "ok" | "unreadable" | null (no checkpointed session).
function transcriptPreviewStatus(session) {
  const c = transcriptCaches.get(session.id);
  if (!c) return null;
  return session.transcript ? "ok" : "unreadable";
}
const transcriptTimer = setInterval(() => { pollTranscripts(); retryHeldResumes(); }, TRANSCRIPT_POLL_MS);
transcriptTimer.unref();

// ═══ WebSocket server ═══
const wss = new WebSocketServer({ noServer: true });

// Every live terminal pty, tracked module-level: the only other reference is a
// connection-closure local, so an orphaned pty would otherwise be unreachable
// for the rest of the process lifetime (the macOS ptmx exhaustion incident —
// kern.tty.ptmx_max is 511 system-wide and not adjustable at runtime).
const livePtys = new Set();
const PTY_WARN_THRESHOLD = 128; // well under macOS's 511 cap; Linux default is 4096

// node-pty's kill() only SIGHUPs the child — it never touches the master fd.
// destroy() is what actually releases it, and must run even when kill throws,
// otherwise a child that survives SIGHUP (or is already unkillable) leaks the
// fd permanently.
function reapPty(pty) {
  if (!livePtys.delete(pty)) return; // already reaped (close + onExit both call this)
  try { pty.kill(); } catch {}
  try { pty.destroy(); } catch {}
}

// Heartbeat: without ping/pong a half-open socket (laptop sleep, network drop)
// never fires "close", so its pty lives forever — while the client side happily
// reconnects every second and spawns a fresh pty each time (~6/min measured).
const WS_HEARTBEAT_MS = Number(process.env.HADRON_WS_HEARTBEAT_MS) || 30_000; // env: tests shrink it to exercise the half-open path
const wsHeartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; } // terminate → "close" → reapPty
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, WS_HEARTBEAT_MS);
wsHeartbeat.unref();

server.on("upgrade", (request, socket, head) => {
  let url;
  try { url = new URL(request.url, `http://${request.headers.host}`); } catch { socket.destroy(); return; }

  // Proxy WebSocket for marimo / Jupyter: the same guard as the HTTP proxy —
  // host + origin, the token (the cookie the notebook page carries), a port
  // Hadron started a kernel on — and Hadron's credentials stripped upstream.
  const marimoMatch = url.pathname.match(/^\/marimo-proxy\/(\d+)(\/.*)?$/);
  const jupyterMatch = marimoMatch ? null : url.pathname.match(/^\/jupyter-proxy\/(\d+)(\/.*)?$/);
  const nbMatch = marimoMatch || jupyterMatch;
  if (nbMatch) {
    const refuse = (line) => { socket.write(`HTTP/1.1 ${line}\r\n\r\n`); socket.destroy(); };
    if (!isAllowedHost(request.headers.host) || !isAllowedOrigin(request.headers.origin)) return refuse("403 Forbidden");
    // The real token (?token= or the header) opens it; the session cookie only
    // with an Origin naming this host and Sec-Fetch-Site absent or
    // same-origin — the WebSocket a notebook page opens from inside its iframe.
    const tok = url.searchParams.get("token") || request.headers["x-hadron-token"] || "";
    const site = request.headers["sec-fetch-site"];
    const viaToken = !!AUTH_TOKEN && secretEqual(String(tok), AUTH_TOKEN);
    const viaCookie = !viaToken && cookieMatches(request) && sameHostOrigin(request) && (site === undefined || site === "same-origin");
    if (!viaToken && !viaCookie) return refuse("401 Unauthorized");
    const targetPort = Number(nbMatch[1]);
    if (!kernelPortAllowed(targetPort)) return refuse("404 Not Found");
    url.searchParams.delete("token");
    const search = url.searchParams.toString() ? `?${url.searchParams}` : "";
    const targetPath = marimoMatch
      ? (nbMatch[2] || "/") + search
      : `/jupyter-proxy/${targetPort}${nbMatch[2] || "/"}${search}`;
    // Rewrite the raw HTTP upgrade request to the target path/host
    const upstream = netConnect(targetPort, "127.0.0.1", () => {
      const hdrs = { ...upstreamHeaders(request.headers, targetPort), origin: `http://127.0.0.1:${targetPort}` };
      let raw = `GET ${targetPath} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(hdrs)) raw += `${k}: ${v}\r\n`;
      raw += "\r\n";
      upstream.write(raw);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
    return;
  }

  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  // The WS carries terminal input straight into the pane — guard it like a mutating route.
  if (!isAllowedHost(request.headers.host) || !isAllowedOrigin(request.headers.origin)
      || !AUTH_TOKEN || !secretEqual(String(url.searchParams.get("token") || ""), AUTH_TOKEN)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  const shellParam = url.searchParams.get("shell") || null;
  if (shellParam && !SHELL_NAME_RE.test(shellParam)) {
    const sid = url.searchParams.get("session") || "planner";
    console.warn(`[ws] refusing terminal upgrade for ${isValidId(sid) ? sid : "<invalid id>"}: invalid shell name`);
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
  // A well-formed tab name can still name another agent's OWN session: agent
  // "foo sh1" has the id foo-sh1, its session is hadron-<ws>-foo-sh1 — exactly
  // foo's tab sh1. Refused while that id is a live agent or a record on disk.
  if (shellParam && agentIdTaken(`${url.searchParams.get("session") || "planner"}-${shellParam}`)) {
    const sid = url.searchParams.get("session") || "planner";
    console.warn(`[ws] refusing terminal upgrade for ${isValidId(sid) ? sid : "<invalid id>"}: tab ${shellParam} is another agent's session`);
    socket.write("HTTP/1.1 409 Conflict\r\n\r\n");
    socket.destroy();
    return;
  }
  // An editor pane (vim-<ts>) names its file on the URL; the server starts vim
  // on it from an argv (handleTerminalConnection) — nothing is ever typed into
  // a shell, so a file name is never a command line.
  let editorFile = null;
  if (shellParam && shellParam.startsWith("vim-")) {
    const v = editorFileFor(url.searchParams.get("file"));
    if (v.status) {
      console.warn(`[ws] refusing editor upgrade: ${v.why}`);
      socket.write(`HTTP/1.1 ${v.status} ${{ 400: "Bad Request", 403: "Forbidden", 404: "Not Found" }[v.status]}\r\n\r\n`);
      socket.destroy();
      return;
    }
    editorFile = v.path;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    ws.sessionId = url.searchParams.get("session") || "planner";
    ws.shellName = shellParam;
    ws.editorFile = editorFile;
    ws.ptySize = ptySizeFromQuery(url.searchParams);
    wss.emit("connection", ws, request);
  });
});

// The file an editor WS opens: a name without control characters (C0, DEL,
// C1 — a readline key or a terminal escape in a name), readable through the
// jail, an existing regular file. Returns { path } (the canonical absolute
// path) or { status, why }.
function editorFileFor(raw) {
  if (typeof raw !== "string" || !raw) return { status: 400, why: "no file named" };
  if (CONTROL_CHARS_RE.test(raw)) return { status: 400, why: "a control character in the file name" };
  const jail = fileJail(raw, "read");
  if (!jail.ok) return { status: 403, why: "the jail refuses the file" };
  let st;
  try { st = statSync(jail.canonical); } catch { return { status: 404, why: "no such file" }; }
  if (!st.isFile()) return { status: 400, why: "not a regular file" };
  return { path: jail.canonical };
}

// Initial pty size for a terminal WS, from the client's fitted xterm. Bounded
// integers only; anything else is the historical 80x24 (the client's first
// resize message then corrects it). Starting the pty at the real size matters
// because the window follows the smallest attached client: 80x24 → real size
// was two window resizes and two full re-renders of the program in the pane
// (seconds for Claude Code on a long session) on every agent switch.
const PTY_DEFAULT_SIZE = { cols: 80, rows: 24 };
// WS close code for "no such live agent" — application range (4000-4999);
// client/terminal.js stops reconnecting on it instead of retrying forever.
const WS_CLOSE_AGENT_GONE = 4404;
// WS close code for "tmux did not answer": the client keeps its backoff
// reconnect (the tmux server is usually back within seconds) and shows why.
const WS_CLOSE_TMUX_BUSY = 4503;
let tmuxBusyRefusals = 0;

// tmux server health (server/tmux-health.js): latency from the state
// detector's own per-second batch, RSS/swap from /proc every 30 s. Started in
// boot stage 2. The ntfy push is opt-in per workspace (config.tmuxAlerts.ntfy,
// View menu); the topic comes from ~/.ntfy_topic_log at send time and is never
// on any payload or log line.
function tmuxAlertsEnabled() {
  try { return JSON.parse(readFileSync(join(getWorkspaceDir(), ".hadron", "config.json"), "utf-8")).tmuxAlerts?.ntfy === true; } catch { return false; }
}
const tmuxHealth = createTmuxHealth({
  isNotifyEnabled: tmuxAlertsEnabled,
  notify: ({ level, summary }) => sendNtfy({
    title: `Hadron ${WS_NAME}: tmux ${level === "ok" ? "recovered" : level === "down" ? "not answering" : "degraded"}`,
    body: `${summary}. Nothing was killed or restarted — run \`hadron doctor\`.`,
    priority: level === "down" ? "high" : level === "warn" ? "default" : "low",
    tags: [level === "ok" ? "white_check_mark" : "warning", "hadron"],
  }).then(() => console.log(`[tmux-health] ntfy push sent (${level})`)),
});
setProbeObserver((ms, failed, timedOut) => tmuxHealth.noteProbe(ms, failed, timedOut));
// The two file reads (config.json, the topic file) are cached for a few
// seconds: every open tab polls /api/health for the pill.
let ntfyStatusCache = { at: 0, value: null };
function tmuxReport() {
  if (Date.now() - ntfyStatusCache.at > 5000) ntfyStatusCache = { at: Date.now(), value: { enabled: tmuxAlertsEnabled(), topicReadable: readNtfyTopic() !== null } };
  return { ...tmuxStats(), busyRefusals: tmuxBusyRefusals, historyCapFailures, ...tmuxHealth.snapshot(), ntfy: { ...ntfyStatusCache.value } };
} // /api/health
// Resize messages are bounded like the URL size (10–1000 × 5–1000); a shape that
// is not two integers is ignored, never clamped into existence.
function clampPtySize(cols, rows) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null;
  return { cols: Math.min(Math.max(cols, 10), 1000), rows: Math.min(Math.max(rows, 5), 1000) };
}
// Input buffered before the pty exists is capped by BYTES (a message has no
// bounded size), and the listener comes off on every refusal path too.
const EARLY_INPUT_MAX_BYTES = 8192;
let earlyInputDropped = 0; // /api/health + a yellow doctor row
function ptySizeFromQuery(params) {
  // Clamp rather than reject an out-of-range value: a 25%-zoomed browser on a
  // wide monitor asks for >1000 cols, and falling back to 80x24 there would
  // silently reinstate the double-resize on exactly the widest clients.
  const n = (k) => {
    const v = params.get(k);
    return v != null && /^\d{1,5}$/.test(v) ? Number(v) : null;
  };
  return clampPtySize(n("cols"), n("rows")) || { ...PTY_DEFAULT_SIZE };
}

// The whole connect path is async (tmux answers off the event loop) and
// nothing in it may escape: a throw here used to be process-fatal.
wss.on("connection", (ws) => {
  handleTerminalConnection(ws).catch((e) => {
    console.error(`[ws] terminal connect failed for ${isValidId(ws.sessionId) ? ws.sessionId : "<invalid id>"}: ${e.message}`);
    try { if (ws.readyState === ws.OPEN) ws.close(1011, "internal error"); } catch {}
  });
});
async function handleTerminalConnection(ws) {
  const connectedAt = Date.now();
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  const sessionId = ws.sessionId || "planner";
  const shellName = ws.shellName || null;
  const isShell = !!shellName;
  const effectiveTmuxName = isShell ? `${TMUX_PREFIX}-${sessionId}-${shellName}` : tmuxSessionName(sessionId);

  // Messages that arrive before the pty exists. The real handler is registered
  // only after tmux has answered has-session/new-session (100–300 ms on a loaded
  // server) and the pty is spawned; the client's first fit after `open` fires
  // ~30 ms in. Anything sent in that window used to be dropped on the floor —
  // and the client's same-size suppression (lastSentSize) never re-sent a lost
  // resize, so the pty stayed at the URL's size while xterm had already moved on:
  // a 269-column pane wrapped into a 134-column xterm until a reload (prod
  // 2026-11-08, Mac, agent in a vsplit). Keep the last resize as the pty's spawn
  // size and replay input in order once the pty is up.
  const early = { size: null, input: [], bytes: 0, dropped: 0 };
  const earlyListener = (msg) => {
    try {
      const m = JSON.parse(msg.toString());
      if (m.type === "resize") {
        const sz = clampPtySize(m.cols, m.rows);
        if (sz) early.size = sz;
      } else if (m.type === "input" && typeof m.data === "string") {
        if (early.bytes + m.data.length <= EARLY_INPUT_MAX_BYTES) { early.input.push(m.data); early.bytes += m.data.length; } else early.dropped++;
      }
    } catch {}
  };
  ws.on("message", earlyListener);
  const refuse = () => ws.off("message", earlyListener); // every path that returns without a pty

  console.log(`WebSocket connected for session: ${sessionId}${isShell ? ` (shell: ${shellName})` : ""}`);

  ensureDefaults();
  if (!sessions.has(sessionId)) {
    // Never mint an agent from a terminal connect. A dashboard left open on an
    // agent that was later archived (`hadron close`) reconnects its terminal
    // after a server restart; minting here resurrected the agent AND blanked
    // its stored record (name, group, artifacts → defaults). Refuse with a
    // close code the client recognises (4404) so it stops reconnecting.
    const onDisk = isValidId(sessionId) ? loadAgent(sessionId) : null;
    const reason = onDisk?.archived ? "archived" : "unknown";
    console.warn(`[ws] refusing terminal for ${reason} agent ${sessionId}${isShell ? ` (shell: ${shellName})` : ""} — not minting`);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data: `\r\n\x1b[33mThis agent is ${reason === "archived" ? "archived" : "not on this server"} — terminal closed.\x1b[0m\r\n` }));
      ws.close(WS_CLOSE_AGENT_GONE, reason);
    }
    refuse();
    return;
  }

  // Create the tmux session (agent or shell tab) if it doesn't exist. A tmux
  // that does not answer closes THIS connection with 4503 — the client retries
  // with its backoff and says "tmux busy" — and nothing else: the pre-fix
  // synchronous has-session → new-session pair threw out of this handler and
  // took the whole server down (prod 2026-10-05, twice in 18 s).
  let created = false;
  try {
    created = await ensureTmuxSessionByName(effectiveTmuxName, resolveAgentCwd(sessions.get(sessionId)) || WORKSPACE);
  } catch (e) {
    const busy = isTmuxTimeout(e);
    if (busy) tmuxBusyRefusals++;
    console.warn(`[ws] tmux ${busy ? `did not answer within ${TMUX_TIMEOUT_MS} ms` : `failed (${e.message})`} for ${sessionId}${isShell ? ` (shell: ${shellName})` : ""} — terminal refused with ${WS_CLOSE_TMUX_BUSY}, client will retry`);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data: `\r\n\x1b[33mtmux is busy — ${busy ? `no answer within ${Math.round(TMUX_TIMEOUT_MS / 1000)} s` : e.message}; retrying…\x1b[0m\r\n` }));
      ws.close(WS_CLOSE_TMUX_BUSY, "tmux busy");
    }
    refuse();
    return;
  }
  // The client may have left while tmux was answering (an editor closed
  // before its first paint, a tab switched away). No pty for a dead socket —
  // and an editor session created for it is reaped here, since the close
  // handler below was never registered to do it.
  const isEditor = isShell && shellName.startsWith("vim-");
  if (ws.readyState !== ws.OPEN) {
    if (isEditor && created) await tmuxSafeAsync(["kill-session", "-t", effectiveTmuxName]);
    console.log(`WebSocket closed before attach for ${sessionId}${isShell ? ` (${isEditor ? "editor" : "shell"}: ${shellName})` : ""}${isEditor && created ? " — vim tmux session killed" : ""}`);
    refuse();
    return;
  }
  if (!sessions.has(sessionId)) { // archived meanwhile: archive killed its sessions, do not leave one we just created
    if (created) await tmuxSafeAsync(["kill-session", "-t", effectiveTmuxName]);
    try { ws.close(WS_CLOSE_AGENT_GONE, "unknown"); } catch {}
    refuse();
    return;
  }
  // A new editor pane runs vim on the file from an argv: the path is "$1" of a
  // fixed sh script, after `--` (a name like "+!cmd" is a file, never an ex
  // command). The loop reopens vim after :q, as the typed line used to.
  if (isEditor && created && ws.editorFile) {
    try {
      await tmuxAsync(["respawn-pane", "-k", "-t", effectiveTmuxName, "sh", "-c", 'while :; do vim -n -- "$1"; done', "sh", ws.editorFile]);
    } catch (e) {
      console.warn(`[ws] could not start the editor for ${sessionId} (${e.message})`);
      await tmuxSafeAsync(["kill-session", "-t", effectiveTmuxName]);
      try { ws.close(WS_CLOSE_TMUX_BUSY, "editor failed"); } catch {}
      refuse();
      return;
    }
  }

  let pty;
  try {
    // -u: tmux only emits UTF-8 when the attaching CLIENT opts in ($TMUX set, a
    // UTF-8 LC_ALL/LC_CTYPE/LANG, or -u); without it every wide/non-ASCII cell is
    // written as "_" (claude-hud bars → "__________", "⏵⏵ auto mode" → "__ auto
    // mode"). The server process is not inside tmux and, under launchd on macOS,
    // has no LANG at all — on Linux/systemd it happened to inherit LANG=C.UTF-8,
    // which is why the bug only ever showed on the Mac. (A LANG default here would
    // reach only this client, not the pane's processes — they predate the attach
    // and the default update-environment excludes LANG — so -u is the whole fix.)
    pty = spawn(
      "tmux",
      tmuxArgv(["-u", "attach-session", "-t", effectiveTmuxName]),
      {
        name: "xterm-256color",
        cols: (early.size || ws.ptySize || PTY_DEFAULT_SIZE).cols,   // a resize that beat the pty wins over the URL
        rows: (early.size || ws.ptySize || PTY_DEFAULT_SIZE).rows,
        cwd: resolveAgentCwd(sessions.get(sessionId)),
        env: {
          ...process.env,
          TERM: "xterm-256color",
        },
      }
    );
  } catch (err) {
    // node-pty can throw synchronously (e.g. a non-executable prebuilt
    // spawn-helper → "posix_spawnp failed"). Fail just this terminal — never let
    // it bubble out of the connection handler and crash the whole server, which
    // would take down every other agent's monitor with it.
    console.error(`PTY spawn failed for session ${sessionId}: ${err.message}`);
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data: `\r\n\x1b[31mFailed to start terminal: ${err.message}\x1b[0m\r\n` }));
      ws.close();
    }
    return;
  }

  // Track + register the cleanup handlers BEFORE anything else that can throw
  // (startMonitor below) — a pty with no reachable reference and no handlers is
  // a guaranteed fd leak.
  livePtys.add(pty);
  if (livePtys.size >= PTY_WARN_THRESHOLD) {
    console.warn(`[pty] ${livePtys.size} live ptys — approaching the OS pty cap (macOS ptmx_max=511); check for leaked/half-open terminal connections`);
  }

  let firstByteAt = null;
  pty.onData((data) => {
    if (firstByteAt === null) {
      firstByteAt = Date.now();
      perfLog.record("ws", { agent: sessionId, shell: shellName, ms: firstByteAt - connectedAt });
    }
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data }));
    }
  });

  pty.onExit(({ exitCode }) => {
    console.log(`PTY exited for session ${sessionId}${isShell ? ` (shell: ${shellName})` : ""} with code ${exitCode}`);
    reapPty(pty); // exit alone doesn't free the master fd — destroy() does
    if (ws.readyState === ws.OPEN) {
      ws.close();
    }
  });

  const onInput = (data) => {
    pty.write(data);
    monitors.get(sessionId)?.wake({ input: !isShell && isKeystroke(data) });   // keystrokes: end any capture backoff
    if (!isShell && isKeystroke(data)) {
      ackByInput(sessionId); // typing into the agent's pane = you have seen it
      clearAutostartPending(sessionId); // …and an untyped autostart task is the operator's now
      if (isOperatorTyping(data)) operatorTypedInPane(sessionId);   // and a held resume is never typed after it
    }
  };
  ws.on("message", (msg) => {
    try {
      const message = JSON.parse(msg.toString());
      if (message.type === "input") {
        onInput(message.data);
      } else if (message.type === "resize") {
        // Resize the pty only — tmux gets SIGWINCH and refits the window to this client
        // (window-size smallest, set in fitWindowToClients). Do NOT call `tmux resize-window`:
        // it pins window-size to manual and freezes the size, causing right-edge clipping.
        // Same contract as the URL and the early buffer; a bad shape is ignored (node-pty
        // throws on 0x0, and the catch below would type the JSON into the pane).
        const sz = clampPtySize(message.cols, message.rows);
        if (sz) pty.resize(sz.cols, sz.rows);
      }
    } catch {
      pty.write(msg.toString());
    }
  });
  // The real handler is on; hand over. Both registrations are synchronous, so
  // no message can land between them. Input that arrived early goes in now, in
  // order; the early resize was already the spawn size.
  ws.off("message", earlyListener);
  for (const data of early.input) onInput(data);
  if (early.dropped) {
    earlyInputDropped += early.dropped;
    warnOnce(`early-input-dropped:${sessionId}`, `[ws] ${sessionId}${isShell ? ` (shell: ${shellName})` : ""}: ${early.dropped} input message(s) arrived before the terminal was ready and were dropped (buffer ${EARLY_INPUT_MAX_BYTES} bytes) — keystrokes typed into a terminal that had not attached yet are lost; \`hadron doctor\` counts them`);
  }

  ws.on("close", () => {
    reapPty(pty);
    // vim editor shells never reconnect (each open is a fresh vim-<ts>), so a
    // closed WS means the editor is gone — kill its tmux session to avoid an
    // orphan from reload/tab-close/crash. Main terminal + persistent shells are
    // deliberately preserved so they survive a reload.
    if (isEditor) {
      tmuxSafe(["kill-session", "-t", effectiveTmuxName]);
      console.log(`WebSocket disconnected for ${sessionId} (editor: ${shellName}) — vim tmux session killed`);
    } else {
      console.log(
        `WebSocket disconnected for session ${sessionId}${isShell ? ` (shell: ${shellName})` : ""} — tmux session preserved`
      );
    }
  });

  // State monitor last, and never fatal to this connection: it runs shell
  // commands (ensureTmuxSession/execFileSync) that can throw, and before this
  // ordering a throw here orphaned a handler-less pty.
  if (!isShell) startMonitorSafe(sessionId, { ensured: created });
}

// A tmux that does not answer (busy, paging, wedged) is a degraded agent, never
// a crashed server: log, leave no monitor (so the next connect/boot retries),
// return false. Every HTTP and boot caller goes through here; the terminal WS
// path has its own async ensure and passes `ensured`.
function startMonitorSafe(sessionId, opts) {
  try {
    startMonitor(sessionId, opts);
    return true;
  } catch (e) {
    console.error(`[monitor] ${sessionId}: tmux did not answer (${e.message}) — monitor not started, will retry on the next connect`);
    return false;
  }
}

const PORT = process.env.PORT || 3000;
const HADRON_HOST = process.env.HADRON_HOST || "127.0.0.1";
const WORKSPACE = resolve(process.argv[2] || process.env.HADRON_WORKSPACE || process.cwd());
const WS_NAME = basename(WORKSPACE).replace(/[^a-zA-Z0-9_-]/g, "");
const TMUX_PREFIX = `hadron-${WS_NAME}`;

function resolveFilePath(p) {
  if (!p) return p;
  if (p.startsWith("http://") || p.startsWith("https://")) return p;
  if (p.startsWith("/") || p.startsWith("~")) return p.replace(/^~/, process.env.HOME);
  return resolve(WORKSPACE, p);
}

// Validate a user-supplied cwd at agent-creation time. Returns { cwd } on success
// or { error } on failure — never silently falls back. The dir must resolve under
// the workspace root and exist (Hadron is local-code-execution software, but a
// per-agent cwd shouldn't silently widen that to anywhere the server user can read).
function validateCwd(rawCwd) {
  if (rawCwd === undefined || rawCwd === null || rawCwd === "") return { cwd: undefined };
  const expanded = String(rawCwd).replace(/^~/, process.env.HOME || "");
  const abs = resolve(WORKSPACE, expanded);
  // Containment is decided on CANONICAL paths (same jail contract as
  // /api/files/browse). This is not only about symlink escapes: the state
  // detector rewrites session.cwd to the pane's kernel-reported path every
  // poll, and that path is canonical. On macOS a workspace under /var or /tmp
  // is really /private/var or /private/tmp, so a raw prefix compare against
  // the workspace as typed rejected the agent's OWN cwd once the detector had
  // polled — and resolveAgentCwd silently fell back to the workspace root
  // (browse, suggest and respawn all started in the wrong directory).
  let root;
  try { root = realpathSync(WORKSPACE); } catch { root = resolve(WORKSPACE); }
  let canon;
  try {
    canon = realpathSync(abs);
    if (!statSync(canon).isDirectory()) return { error: `cwd is not a directory: ${abs}` };
  } catch {
    return { error: `cwd does not exist: ${abs}` };
  }
  if (canon !== root && !canon.startsWith(root + "/")) {
    return { error: `cwd must be inside the workspace (${root})` };
  }
  return { cwd: abs };
}

// Runtime resolution for tmux/pty spawn — trusts an already-validated session.cwd,
// falls back to WORKSPACE if absent or no longer valid.
function resolveAgentCwd(session) {
  if (!session || !session.cwd) return WORKSPACE;
  const { cwd } = validateCwd(session.cwd);
  return cwd || WORKSPACE;
}


// Express 4 does not catch a rejected async handler — the rejection reaches
// process-level unhandledRejection (the crash guard logs it) and the request
// hangs open with no reply. Every async route/middleware handler registered
// above is wrapped so a rejection becomes next(err) → the 500 below, and the
// client gets an answer. Applied once, after every route is registered.
// (The WebSocket twin is handleTerminalConnection(ws).catch(...) in the wss
// 'connection' handler — any new async emitter handler needs its own catch.)
// app._router is Express-4-private (package.json pins ^4); on a dependency
// bump that removes it, degrade to unwrapped handlers with a loud warning
// rather than a boot crash.
function guardAsyncRoutes() {
  let wrapped = 0;
  const wrap = (layer) => {
    const h = layer.handle;
    // arity 4 = an error middleware, deliberately left alone (it must keep 4 args)
    if (typeof h !== "function" || h.constructor.name !== "AsyncFunction" || h.length > 3) return;
    layer.handle = function (req, res, next) { return h.call(this, req, res, next).catch(next); };
    wrapped++;
  };
  const stack = app._router?.stack;
  if (!Array.isArray(stack)) { warnOnce("async-route-guard", "[http] app._router.stack not found — async route rejections are NOT guarded (express version?)"); return; }
  for (const layer of stack) {
    if (layer.route) for (const l of layer.route.stack) wrap(l);
    else wrap(layer);
  }
  console.log(`[http] async-route guard wrapped ${wrapped} handlers`);
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status >= 500) console.error(`[http] ${req.method} ${req.path}: ${err && err.stack ? err.stack : err}`);
    if (res.headersSent) return next(err);
    res.status(status).json({ error: status >= 500 ? "internal error" : (err.expose && err.message) || "bad request" });
  });
}
guardAsyncRoutes();

server.listen(PORT, HADRON_HOST, () => {
  const config = initWorkspace(WORKSPACE);
  // Mirror the console into <workspace>/.hadron/server.log (0600, 2 MB, one
  // rotation) so a restart reason or an orphan notice is recoverable later.
  initServerLog(join(WORKSPACE, ".hadron", "server.log"));
  readWorkspaceConfig();   // a config.json that does not parse is warned about now, into server.log too
  AUTH_TOKEN = loadOrCreateToken();
  writeRuntimeFile();
  writeServerRecord();
  // Silent-failure rule: a HADRON_PIN_ROOTS entry that is not an absolute,
  // existing folder other than `/` opens nothing — say so, and doctor shows it.
  if (pinRoots().bad.length) warnOnce("pin-roots:-", `[file] ${pinRoots().bad.length} HADRON_PIN_ROOTS entr${pinRoots().bad.length === 1 ? "y is" : "ies are"} not usable (relative, missing, /, HOME or a folder above it, or a system folder) — ignored; files there stay closed to the panel`);
  // A previous server that was SIGKILLed (by the watchdog, say) left its last
  // beat on disk; drop it so it can't be judged against THIS pid while we boot.
  try { unlinkSync(join(getWorkspaceDir(), ".hadron", "heartbeat")); } catch {}
  PROVENANCE = { ...collectProvenance(dirname(__dirname)), bootIdSource: BOOT.source };
  console.log(`[resume] boot generation ${BOOT.id} (source: ${BOOT.source})`);
  probeClaudeCaps(); // warm the capability cache before any autostart needs it
  // Additive self-heal: link any not-yet-linked operation skills into ~/.claude/skills/
  // so a new skill appears after `git pull` + restart. Additive only (never prune or
  // re-point) → safe with multiple servers / checkouts. Full reconcile is `hadron skills sync`.
  try {
    const s = syncSkills(dirname(__dirname));
    if (s.linked) console.log(`Skills: linked ${s.linked} new skill(s) into ~/.claude/skills/`);
  } catch {}
  console.log(`Workspace: ${WORKSPACE} (${config.name})`);
  if (HADRON_HOST !== "127.0.0.1") {
    console.log(`⚠ Binding ${HADRON_HOST} — API is reachable beyond localhost. Token + Origin guard active.`);
  }

  const loaded = loadAgents({ recover: true });
  let activeCount = 0;
  let archivedCount = 0;
  for (const [id, agent] of loaded) {
    if (agent.archived) {
      archivedCount++;
      continue;
    }
    agent.tmuxSession = tmuxSessionName(id);
    // A `sending` entry at boot is the restart case: the paste may have landed.
    const hq = safeHandoffQueued(agent.handoffQueued);
    if (hq) agent.handoffQueued = hq; else delete agent.handoffQueued;
    const ob = safeOutbox(agent.outbox, { boot: true });
    if (ob.length) agent.outbox = ob; else delete agent.outbox;
    if (takeRecordedCwd(agent)) saveAgent(agent);
    sessions.set(id, agent);
    activeCount++;
  }
  console.log(`Loaded ${activeCount} active agents, ${archivedCount} archived`);
  startOutboxDispatcher();
  migrateFolderPins();
  ensureDefaults();
  detectOrphanedTmuxSessions();
  stopLeftoverRunWatchers();
  bootMonitors().then(() => bootStage2(), (e) => { console.error(`[boot] ${e.message}`); bootStage2(); }).finally(() => resumeHandoffDeliveries());
});

// Records written before folders pinned as `type: "file"` were coerced on the
// write paths (prod 2026-10-09: an agent's `hadron artifacts pin retros` made an
// inert row whose click tried to open a directory as a document) carry such pins
// still; at boot each one inside the workspace becomes the folder listing a
// fresh pin would make, and the record is saved once. Outside the workspace it
// is left alone (a listing there is refused by the jail).
// Mutates the record in place and returns how many pins changed; the caller
// saves. Runs before any handler at boot (the listen callback completes before
// a request is served) and on restore for an archived record — both places
// hold the record exclusively, so the plain saveAgent there is not a race.
function migrateFolderPinsOn(s) {
  if (!Array.isArray(s.artifacts)) return 0;
  let fixed = 0;
  for (const a of s.artifacts) {
    if (!a || a.type !== "file" || typeof a.value !== "string") continue;
    let isDir = false;
    try { isDir = statSync(resolveFilePath(a.value)).isDirectory(); } catch {}
    if (!isDir || !insideWorkspace(resolveFilePath(a.value))) continue;
    a.type = "dir";
    fixed++;
  }
  // A folder pinned as a file beside its own folder pin is now the same pin
  // twice — merge them (first wins, missing label/open filled from the other).
  if (fixed) { const d = dedupeArtifacts(s.artifacts); if (d.dropped) s.artifacts = d.out; }
  return fixed;
}
// De-duplicate on type + value, first entry wins; a `label` or `open` the
// survivor lacks is taken from the dropped twin so nothing the user set is lost.
function dedupeArtifacts(arr) {
  const seen = new Map();
  const out = [];
  let dropped = 0;
  for (const a of arr) {
    const key = a && typeof a === "object" && typeof a.value === "string" ? `${a.type ?? "file"}:${a.value}` : JSON.stringify(a);
    const first = seen.get(key);
    if (first) {
      dropped++;
      if (first.label === undefined && a.label !== undefined) first.label = a.label;
      if (first.open === undefined && a.open !== undefined) first.open = a.open;
      continue;
    }
    seen.set(key, a);
    out.push(a);
  }
  return { out, dropped };
}
// Records written before canonical storage (1530faf, 2026-07-23) hold absolute
// paths for files under the workspace, and a folder pinned twice in two
// spellings; the panel keys its grouping on the stored form, so such a record
// drew one folder twice (prod 2026-10-09). At boot and on restore every file/dir
// artifact value goes through canonicalArtifactPath — the same rule as a fresh
// pin, the agent's cwd as the fallback base — and the array is de-duplicated on
// type + canonical value, first entry wins, its missing label/open taken from the
// twin; a record
// without `type` is stamped file/url. Idempotent:
// a canonical record changes nothing and is not saved. Mutates in place; the
// caller saves. Returns { rewritten, dropped }.
function canonicalizeArtifactsOn(s) {
  if (!Array.isArray(s.artifacts)) return { rewritten: 0, dropped: 0 };
  let cwd = null;
  try { cwd = resolveAgentCwd(s); } catch (e) { warnOnce(`artifact-canon-cwd:${s.id}`, `[agents] ${s.id}: artifact canonicalisation falls back to the workspace root — cwd could not be resolved (${e.message})`); }
  let rewritten = 0;
  for (const a of s.artifacts) {
    if (!a || typeof a !== "object") continue;
    // A record from before `type` existed is a file pin (or a url by its value):
    // stamp it so the panel's dir claim, the folder migration and pinCoverage —
    // all of which test the type exactly — see it.
    if (!a.type && typeof a.value === "string") { a.type = /^https?:/.test(a.value) ? "url" : "file"; rewritten++; }
    const type = a.type ?? "file";
    if ((type === "file" || type === "dir") && typeof a.value === "string" && a.value && !/^https?:/.test(a.value)) {
      let canon = a.value;
      try { canon = canonicalArtifactPath(a.value, cwd); } catch (e) { warnOnce(`artifact-canon:${s.id}`, `[agents] ${s.id}: an artifact path could not be canonicalised and is kept as stored (${e.message}) — the panel may draw its folder twice`); }
      if (canon !== a.value) { a.value = canon; rewritten++; }
    }
  }
  // Keyed on type + value: file:X and dir:X are two pins here (migrateFolderPinsOn
  // merges them when X is a directory).
  const { out, dropped } = dedupeArtifacts(s.artifacts);
  if (dropped) s.artifacts = out;
  return { rewritten, dropped };
}
function migrateFolderPins() {
  let fixed = 0;
  for (const s of sessions.values()) {
    const c = canonicalizeArtifactsOn(s);
    const n = migrateFolderPinsOn(s);
    if (c.rewritten || c.dropped) console.log(`[agents] ${s.id}: artifact paths canonicalised (${c.rewritten} rewritten, ${c.dropped} duplicate(s) dropped)`);
    if (!n && !c.rewritten && !c.dropped) continue;
    fixed += n;
    try { saveAgent(s); } catch (e) { console.error(`[agents] ${s.id}: could not save the artifact migration (${e.message})`); }
  }
  if (fixed) console.log(`[agents] ${fixed} folder(s) pinned as files became folder listings`);
}

// Boot, stage 1: one monitor per agent, sequentially, with the async ensure —
// N agents × a slow tmux stays bounded per call and the port already serves
// (health, the dashboard's first GET) while it runs.
async function bootMonitors() {
  for (const s of sessions.values()) {
    const tmuxName = tmuxSessionName(s.id);
    let ensured;
    try {
      ensured = await ensureTmuxSessionByName(tmuxName, resolveAgentCwd(s));
    } catch (e) {
      console.error(`[monitor] ${s.id}: tmux did not answer (${e.message}) — monitor not started, will retry on the next connect`);
      continue;
    }
    if (!sessions.has(s.id)) continue; // archived while tmux answered
    startMonitorSafe(s.id, { ensured });
  }
}

// Boot, stage 2: everything that must wait for the monitors.
function bootStage2() {
  // Watch agent JSON files for external edits (e.g. Claude agents editing their own config)
  const agentsDir = join(getWorkspaceDir(), ".hadron", "agents");
  try {
    fsWatch(agentsDir, (eventType, filename) => {
      if (!filename || !filename.endsWith(".json")) return;
      const id = filename.replace(/\.json$/, "");
      // Ignore our own writes — otherwise the watcher races server-side mutations
      // (e.g. an append) and can revert them.
      if (isSelfWrite(id)) return;
      const session = sessions.get(id);
      if (!session) return;
      try {
        const fresh = loadAgent(id);
        if (!fresh || fresh.archived) return;
        for (const key of ["name", "group", "task", "artifacts", "relatedAgents", "notes", "icon", "sortOrder", "deletable"]) {
          if (fresh[key] !== undefined) session[key] = fresh[key];
        }
      } catch {}
    });
  } catch {}

  // Start beating only now: the loop above is sequential sync tmux work (bounded
  // per call, but N agents × a slow tmux can take a minute). No heartbeat file
  // while booting reads as "booting" to `hadron watchdog` (exit 3, never a kill);
  // a beat that started and then froze is the only thing it treats as a wedge.
  heartbeat = startHeartbeat(join(getWorkspaceDir(), ".hadron", "heartbeat"), {
    intervalMs: Number(process.env.HADRON_HEARTBEAT_INTERVAL_MS) > 0 ? Number(process.env.HADRON_HEARTBEAT_INTERVAL_MS) : undefined, // test hook
  });
  installCrashGuard();
  tmuxHealth.start();
  console.log(`Hadron server running on http://localhost:${PORT}`);
}

// Process-level last line of defence. Hadron's value is the agents in tmux;
// a server that exits on one bad code path drops every terminal and monitor
// while the agents keep running unobserved (prod 2026-10-05: one uncaught
// tmux timeout → exit 1 → systemd restart → every dashboard reconnected, twice).
// An error that reaches here is logged with its stack, counted on /api/health
// and `hadron doctor` (yellow: the server has a bug, go read server.log), and
// the process keeps serving. Installed only once the server is listening — a
// boot-time error (EADDRINUSE, unreadable workspace) must still exit so the
// supervisor and the operator see it, not a live pid that serves nothing.
const crashGuard = { uncaught: 0, unhandledRejections: 0, lastAt: null, lastError: null };
function installCrashGuard() {
  const note = (kind, err) => {
    crashGuard[kind]++;
    crashGuard.lastAt = new Date().toISOString();
    crashGuard.lastError = String(err && err.message ? err.message : err).slice(0, 200);
    console.error(`[guard] ${kind === "uncaught" ? "uncaught exception" : "unhandled rejection"} (server kept running): ${err && err.stack ? err.stack : err}`);
  };
  process.on("uncaughtException", (err) => note("uncaught", err));
  process.on("unhandledRejection", (reason) => note("unhandledRejections", reason));
  if (process.env.HADRON_TEST_THROW_UNCAUGHT) { // test hook: prove the guard, never set in service units
    setTimeout(() => { throw new Error("HADRON_TEST_THROW_UNCAUGHT"); }, 300);
    setTimeout(() => { Promise.reject(new Error("HADRON_TEST_THROW_UNCAUGHT rejection")); }, 400);
  }
}

// A throttled checkpoint save still waiting when the server is told to stop
// (SIGTERM / SIGINT — a deploy restart) is written now: the next boot's
// auto-resume and `hadron doctor` read what the agent was last seen running.
function flushRuntimeSaves() {
  for (const [id, timer] of [...runtimeSaveTimers]) {
    clearTimeout(timer);
    runtimeSaveTimers.delete(id);
    const s = sessions.get(id);
    if (!s) continue;
    try { persistCheckpoint(s); } catch (e) { console.error(`[resume] ${id}: checkpoint not written at shutdown — ${e.message}`); }
  }
}
function cleanupSubprocesses() {
  flushRuntimeSaves();
  perfLog.stop(); // flush the buffered samples — the last minute before a restart is the one that matters
  for (const pty of [...livePtys]) reapPty(pty); // release every master fd on shutdown
  for (const [, entry] of marimoProcesses) {
    try { entry.process.kill(); } catch {}
  }
  marimoProcesses.clear();
  for (const [, entry] of jupyterProcesses) {
    try { entry.process.kill(); } catch {}
  }
  jupyterProcesses.clear();
  if (heartbeat) { heartbeat.stop(); heartbeat = null; }
  removeRuntimeFile();
}
process.on("exit", cleanupSubprocesses);
process.on("SIGINT", () => { cleanupSubprocesses(); process.exit(0); });
process.on("SIGTERM", () => { cleanupSubprocesses(); process.exit(0); });
