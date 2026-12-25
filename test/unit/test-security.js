/**
 * Integration tests for the v0.6 security + server additions.
 *
 * Self-contained: boots its own Hadron server on a throwaway workspace + port,
 * runs assertions over HTTP, then tears everything down (server + tmux sessions).
 *
 * Run: node test/unit/test-security.js
 * Requires: tmux on PATH.
 */
import "./hadron-home.js"; // private HADRON_HOME before any server spawns
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync, chmodSync, statSync, lstatSync, symlinkSync, readdirSync, linkSync, unlinkSync, openSync, closeSync, realpathSync, constants as fsConstants } from "fs";
import { createServer as netServer } from "net";
import { request as httpRequest } from "http";
import { tmpdir, networkInterfaces } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { privateTmux, trackChild, trackDir } from "./private-tmux.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = 3987;
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

const WS = mkdtempSync(join(tmpdir(), "hadron-test-"));
// The file jail's fixtures: a folder outside the workspace and a HOME-like
// folder of fake credential stores (HADRON_CREDENTIAL_HOME) — the real stores
// are never touched.
const OUT = mkdtempSync(join(tmpdir(), "hadron-jailout-"));
const CRED = mkdtempSync(join(tmpdir(), "hadron-credhome-"));
let server, TOKEN, CV = "";

function authHeaders(extra = {}) {
  return { "Content-Type": "application/json", "x-hadron-token": TOKEN, "Origin": ORIGIN, ...extra };
}

const tmpLeft = (dir) => readdirSync(dir).some((f) => f.includes(".hadron-write-"));

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/api/sessions`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not start");
}

// Private tmux server per test server (HADRON_TMUX_SOCKET, TMUX unset): the
// agents' sessions never land on the shared tmux server.
const SOCK = privateTmux(WS).sock; // registered: torn down on every way out
function killTmux(sock = SOCK) {
  try { execFileSync("tmux", ["-S", sock, "kill-server"], { env: { ...process.env, TMUX: "" }, stdio: "ignore" }); } catch {}
}
// A raw HTTP request (fetch may not send an arbitrary Host header, nor
// Sec-Fetch-Site).
function rawReq(method, path, headers = {}, body = null, port = PORT) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (body != null) req.write(body);
    req.end();
  });
}
const rawGet = (path, headers = {}, port = PORT) => rawReq("GET", path, headers, null, port);
// The value of this instance's session cookie in a response, or "".
const cookieIn = (r) => (([].concat(r.headers["set-cookie"] || []).find((c) => c.startsWith(`hadron_token_${PORT}=`)) || "").match(/^[^=]+=([^;]*)/) || [])[1] || "";

// A stand-in for marimo (a kernel env's bin/marimo): serves HTTP on the --port
// it is given, writes its pid to $VIRTUAL_ENV/pid, and answers every request
// with its method and whether a Hadron credential reached it.
const FAKE_MARIMO = `#!/usr/bin/env python3
import http.server, os, sys
sys.stderr = open(os.path.join(os.environ["VIRTUAL_ENV"], "err"), "w", buffering=1)
port = int(sys.argv[sys.argv.index("--port") + 1])
open(os.path.join(os.environ["VIRTUAL_ENV"], "pid"), "w").write(str(os.getpid()))
class H(http.server.BaseHTTPRequestHandler):
    def answer(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n: self.rfile.read(n)
        leak = "hadron_token_" in (self.headers.get("Cookie") or "") or bool(self.headers.get("X-Hadron-Token"))
        body = ("fake-marimo " + self.command + " leak=" + ("yes" if leak else "no")).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    do_GET = do_POST = answer
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
`;
// A raw WebSocket upgrade; resolves with the status line the server answered.
function rawUpgrade(path, headers = {}) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port: PORT, path, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } });
    req.on("response", (res) => { resolve(res.statusCode); res.resume(); });
    req.on("upgrade", (res, sock) => { sock.destroy(); resolve(101); });
    req.on("error", () => resolve(0));
    req.end();
  });
}

let serverOut = "";
function startServer() {
  server = trackChild(spawn("node", [join(__dirname, "..", "..", "server", "index.js"), WS], {
    env: { ...process.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1", TMUX: "", HADRON_TMUX_SOCKET: SOCK, HADRON_TEST_SWAP_PARENT_BEFORE_WRITE: "1", HADRON_CREDENTIAL_HOME: CRED },
    stdio: ["ignore", "pipe", "pipe"],
  }));
  server.stdout.on("data", (d) => { serverOut += d; });
  server.stderr.on("data", (d) => { serverOut += d; if (process.env.DEBUG) console.error(`[server] ${d}`); });
}
let fakeMarimoPid = null;

async function main() {
  startServer();
  await waitForServer();

  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();

  console.log("\n[auth]");
  ok(TOKEN && TOKEN.length >= 32, "token auto-generated in .hadron/token");
  {
    // mutating route without token → 401
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ name: "no-token" }) });
    ok(r.status === 401, "POST without token rejected (401)");
  }
  {
    // The session list stays open in its stripped form (probes, `hadron ls --all`).
    const r = await fetch(`${BASE}/api/sessions`);
    ok(r.status === 200, "GET /api/sessions without token allowed (200, open form)");
    const h = await fetch(`${BASE}/api/health`);
    ok(h.status === 200, "GET /api/health without token allowed (200)");
  }
  {
    // Every other /api GET needs the token.
    for (const path of ["/api/workspace", "/api/sessions/archived", "/api/whoami?tmuxSession=x", "/api/orphans", "/api/kernels", "/api/files/browse", "/api/files/suggest", "/api/resolve-path?path=x", "/api/file?path=x", "/api/sessions/x/annotations"]) {
      const r = await fetch(`${BASE}${path}`);
      ok(r.status === 401, `GET ${path.split("?")[0]} without token → 401 (${r.status})`);
    }
  }
  {
    // Every GET/HEAD route under /api registered in server/index.js, walked from
    // the source: outside OPEN_API_GETS each answers 401 with no credentials.
    const src = readFileSync(join(__dirname, "..", "..", "server", "index.js"), "utf-8");
    const open = new Set(["/api/health", "/api/sessions"]);
    const routes = [...src.matchAll(/app\.(get|head)\(\s*"(\/api\/[^"]+)"/g)].map((m) => [m[1].toUpperCase(), m[2]]);
    ok(routes.length >= 20, `found ${routes.length} GET/HEAD routes under /api in the source`);
    const bad = [];
    for (const [method, route] of routes) {
      if (open.has(route)) continue;
      const r = await rawReq(method, route.replace(/:[A-Za-z]+/g, "x"));
      if (r.status !== 401) bad.push(`${method} ${route} → ${r.status}`);
    }
    ok(bad.length === 0, `every one outside OPEN_API_GETS answers 401 without credentials${bad.length ? ` (${bad.join(", ")})` : ""}`);
  }
  {
    // Every /api path any source file names — server, client, CLI; any quote
    // style; app.get/post/all/use or a fetch template — plus the proxies,
    // probed with a credential-less GET: 401 unless on the explicit allowlist.
    const root = join(__dirname, "..", "..");
    const files = [];
    for (const d of ["server", "client", "bin"]) for (const f of readdirSync(join(root, d))) if (f.endsWith(".js")) files.push(join(root, d, f));
    const paths = new Set();
    for (const f of files) {
      const text = readFileSync(f, "utf-8");
      for (const m of text.matchAll(/["'`](\/api(?:\/[^"'`\s?#]*)?)/g)) {
        const p = m[1].replace(/\$\{[^}]*\}/g, "x").replace(/\/:[A-Za-z]+/g, "/x").replace(/\$\{.*$/, "x");
        paths.add(p);
      }
    }
    ok(paths.size >= 50, `found ${paths.size} distinct /api paths across server/, client/ and bin/`);
    const allow = new Set(["/api/health", "/api/sessions"]);
    const bad = [];
    for (const p of [...paths, "/api", "/api/", "/API/SESSIONS/x", "/api/health/../workspace", "/api//workspace", "/api/sessions/", "/api/health/", "/marimo-proxy/7000/", "/jupyter-proxy/7900/api/contents"]) {
      if (allow.has(p)) continue;
      const r = await rawReq("GET", p);
      if (r.status !== 401) bad.push(`GET ${p} → ${r.status}`);
    }
    ok(bad.length === 0, `every path outside the allowlist answers 401 without credentials${bad.length ? ` (${bad.join(", ")})` : ""}`);
    // The allowlist itself: exactly two open GETs in the server.
    const src = readFileSync(join(root, "server", "index.js"), "utf-8");
    const defs = [...src.matchAll(/OPEN_API_GETS\s*=\s*new Set\(\[([^\]]*)\]\)/g)];
    const entries = defs.length === 1 ? [...defs[0][1].matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]).sort() : [];
    ok(defs.length === 1 && JSON.stringify(entries) === JSON.stringify(["/api/health", "/api/sessions"]) && !/OPEN_API_GETS\.(add|delete|clear)\(/.test(src),
      `OPEN_API_GETS is exactly {/api/health, /api/sessions} and never changed at run time (${entries.join(", ")})`);
  }

  console.log("\n[host guard + session cookie]");
  {
    const secretFile = join(WS, "secret.txt");
    writeFileSync(secretFile, "top secret\n");
    let r = await rawGet("/", { Host: "evil.example.com" });
    ok(r.status === 403 && !r.body.includes(TOKEN), `GET / with a foreign Host → 403, no token in the body (${r.status})`);
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { Host: "evil.example.com", "x-hadron-token": TOKEN });
    ok(r.status === 403 && !r.body.includes("top secret"), `GET /api/file with a foreign Host → 403 even with the token (${r.status})`);
    r = await rawGet("/app.js", { Host: `evil.example.com:${PORT}` });
    ok(r.status === 403, `static file with a foreign Host → 403 (${r.status})`);
    r = await rawGet("/", { Host: `localhost:${PORT}` });
    const cookie = [].concat(r.headers["set-cookie"] || []).find((c) => c.startsWith(`hadron_token_${PORT}=`)) || "";
    CV = cookieIn(r);
    ok(r.status === 200, "GET / on an allowed Host → 200");
    ok(/;\s*HttpOnly/i.test(cookie) && /;\s*SameSite=Strict/i.test(cookie) && /;\s*Path=\//.test(cookie) && !/Secure/i.test(cookie) && /;\s*Max-Age=604800\b/.test(cookie),
      "GET / sets hadron_token_<port>: Max-Age=604800 (7 days); HttpOnly; SameSite=Strict; Path=/ (no Secure over http)");
    ok(/^[0-9a-f]{64}$/.test(CV) && CV !== TOKEN && !cookie.includes(TOKEN), "the cookie holds a derived 64-hex value, never the token");
    ok(r.headers["content-security-policy"] === "frame-ancestors 'self'" && r.headers["x-frame-options"] === "SAMEORIGIN", `GET / carries CSP frame-ancestors 'self' + X-Frame-Options SAMEORIGIN (${r.headers["content-security-policy"]} / ${r.headers["x-frame-options"]})`);
    for (const p of ["/index.html", "/app.js", "/manifest.webmanifest", "/api/health"]) {
      const h = await rawGet(p);
      ok(h.status === 200 && h.headers["content-security-policy"] === "frame-ancestors 'self'" && h.headers["x-frame-options"] === "SAMEORIGIN", `${p} carries the same framing headers (${h.status})`);
    }
    // The phone page (/m) is the same shell route: token injected the same way, same cookie, same no-cache.
    for (const p of ["/m", "/m/", "/m/index.html"]) {
      const m = await rawGet(p, { Host: `localhost:${PORT}` });
      const mc = [].concat(m.headers["set-cookie"] || []).find((c) => c.startsWith(`hadron_token_${PORT}=`)) || "";
      ok(m.status === 200 && m.body.includes(`window.HADRON_TOKEN=${JSON.stringify(TOKEN)}`) && m.body.includes('src="/m/m.js"') && !m.body.includes('src="/app.js"'),
        `GET ${p} → the phone page with the token injected, without app.js (${m.status})`);
      ok(cookieIn(m) === CV && /;\s*HttpOnly/i.test(mc) && /no-cache|no-store/.test(m.headers["cache-control"] || "") && m.headers["x-frame-options"] === "SAMEORIGIN",
        `GET ${p} sets the same session cookie, no-cache, framing headers`);
    }
    r = await rawGet("/m", { Host: "evil.example.com" });
    ok(r.status === 403 && !r.body.includes(TOKEN), `GET /m with a foreign Host → 403, no token in the body (${r.status})`);
    r = await rawGet("/", { Host: `localhost:${PORT}`, "X-Forwarded-Proto": "https" });
    ok([].concat(r.headers["set-cookie"] || []).some((c) => /;\s*Secure/i.test(c)), "behind an https proxy the cookie is Secure");
    const ck = `other=1; hadron_token_${PORT}=${CV}`;
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`);
    ok(r.status === 401, `GET /api/file without token → 401 (${r.status})`);
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { "x-hadron-token": TOKEN });
    ok(r.status === 200 && r.body === "top secret\n", "GET /api/file with the header → 200");
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { Cookie: ck });
    ok(r.status === 200 && r.body === "top secret\n", "GET /api/file with the session cookie → 200");
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { Cookie: `hadron_token_${PORT + 7}=${CV}` });
    ok(r.status === 401, "another port's cookie name is not this instance's cookie (401)");
    const hd = await fetch(`${BASE}/api/file?path=${encodeURIComponent(secretFile)}`, { method: "HEAD" });
    ok(hd.status === 401, `HEAD /api/file without token → 401 (${hd.status})`);
    const hd2 = await fetch(`${BASE}/api/file?path=${encodeURIComponent(secretFile)}`, { method: "HEAD", headers: { Cookie: ck } });
    ok(hd2.status === 200 && hd2.headers.get("x-file-mtime"), "HEAD /api/file with the cookie → 200 + X-File-Mtime");
    // The cookie authenticates reads only: a mutating request needs the token itself.
    const w = await fetch(`${BASE}/api/file`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: ck }, body: JSON.stringify({ path: secretFile, content: "x" }) });
    ok(w.status === 401 && readFileSync(secretFile, "utf-8") === "top secret\n", `POST /api/file with only the cookie → 401, file untouched (${w.status})`);
    // The cookie's value is a read credential only: never the token itself.
    const fp = `/api/file?path=${encodeURIComponent(secretFile)}`;
    r = await rawGet(fp, { "x-hadron-token": CV });
    ok(r.status === 401, `the cookie's value as X-Hadron-Token → 401 (${r.status})`);
    r = await rawGet(fp, { Authorization: `Bearer ${CV}` });
    ok(r.status === 401, `the cookie's value as Bearer → 401 (${r.status})`);
    r = await rawGet(`${fp}&token=${CV}`);
    ok(r.status === 401, `the cookie's value as ?token= → 401 (${r.status})`);
    const wsCv = await rawUpgrade(`/ws?session=t1-worker&token=${CV}`, { Origin: ORIGIN });
    ok(wsCv === 401, `the cookie's value as the terminal WebSocket token → 401 (${wsCv})`);
    const wsCk = await rawUpgrade(`/ws?session=t1-worker`, { Origin: ORIGIN, Cookie: ck });
    ok(wsCk === 401, `the terminal WebSocket with only the cookie → 401 (${wsCk})`);
    r = await rawReq("POST", "/api/sessions", { "Content-Type": "application/json", Origin: ORIGIN, "x-hadron-token": CV }, JSON.stringify({ name: "cv", launchCommand: "shell" }));
    ok(r.status === 401, `a POST with the cookie's value as the header → 401 (${r.status})`);
    // Fetch metadata: a cookie-carried read only from Hadron's own pages or a
    // direct navigation; the header token is not affected.
    for (const [site, want] of [["same-origin", 200], ["none", 200], ["same-site", 401], ["cross-site", 401]]) {
      r = await rawGet(fp, { Cookie: ck, "Sec-Fetch-Site": site });
      ok(r.status === want, `cookie GET with Sec-Fetch-Site: ${site} → ${want} (${r.status})`);
    }
    r = await rawGet(fp, { "x-hadron-token": TOKEN, "Sec-Fetch-Site": "cross-site" });
    ok(r.status === 200, `header-token GET with Sec-Fetch-Site: cross-site → 200 (${r.status})`);
    const wsTok = await rawUpgrade(`/ws?session=no-such-agent&token=${TOKEN}`, { Origin: ORIGIN });
    ok(wsTok === 101, `control: the real token upgrades the terminal WebSocket (${wsTok}; the unknown id is closed 4404 after it)`);
    // A request with the real token gets the current cookie when it has none
    // or a stale one; with the current one it gets none.
    r = await rawGet(fp, { "x-hadron-token": TOKEN });
    ok(cookieIn(r) === CV && /Max-Age=604800/.test(String(r.headers["set-cookie"])), "a header-token GET with no cookie gets the current cookie");
    r = await rawGet(fp, { "x-hadron-token": TOKEN, Cookie: `hadron_token_${PORT}=${"0".repeat(64)}` });
    ok(cookieIn(r) === CV, "…and with a stale cookie");
    r = await rawGet(fp, { "x-hadron-token": TOKEN, Cookie: ck });
    ok(cookieIn(r) === "", "…and none when its cookie is current");
    r = await rawGet("/api/sessions", { "x-hadron-token": TOKEN });
    ok(cookieIn(r) === CV, "the open-list route refreshes it for a header-token request too");
  }

  console.log("\n[agent markup runs sandboxed]");
  {
    writeFileSync(join(WS, "page.html"), "<script>parent.document.title='pwned'</script>");
    writeFileSync(join(WS, "pic.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    writeFileSync(join(WS, "notes.txt"), "<script>x</script>");
    for (const [f, type] of [["page.html", "text/html"], ["pic.svg", "image/svg+xml"]]) {
      const r = await fetch(`${BASE}/api/file?path=${f}`, { headers: { "x-hadron-token": TOKEN } });
      const csp = r.headers.get("content-security-policy") || "";
      ok(r.status === 200 && (r.headers.get("content-type") || "").startsWith(type) && /^sandbox\b/.test(csp) && csp.includes("allow-scripts") && !csp.includes("allow-same-origin"),
        `${f} served as ${type} with CSP "${csp}" (sandbox, no allow-same-origin)`);
      ok(r.headers.get("x-content-type-options") === "nosniff", `${f} carries nosniff`);
    }
    for (const f of ["page.html", "pic.svg"]) {
      const h = await fetch(`${BASE}/api/file?path=${f}`, { method: "HEAD", headers: { "x-hadron-token": TOKEN } });
      const csp = h.headers.get("content-security-policy") || "";
      ok(h.status === 200 && /^sandbox\b/.test(csp) && csp.includes("frame-ancestors 'self'") && h.headers.get("x-content-type-options") === "nosniff", `HEAD ${f}: sandbox CSP + frame-ancestors + nosniff ("${csp}")`);
    }
    {
      const g = await rawGet("/api/file?path=pic.svg", { "x-hadron-token": TOKEN });
      const etag = g.headers.etag;
      const c = etag ? await rawGet("/api/file?path=pic.svg", { "x-hadron-token": TOKEN, "If-None-Match": etag }) : { status: 0, headers: {} };
      const csp = c.headers["content-security-policy"] || "";
      ok(!!etag && c.status === 304 && /^sandbox\b/.test(csp) && !csp.includes("allow-same-origin"), `a 304 for the .svg keeps the sandbox CSP (${c.status}, "${csp}")`);
    }
    const t = await fetch(`${BASE}/api/file?path=notes.txt`, { headers: { "x-hadron-token": TOKEN } });
    ok((t.headers.get("content-type") || "").startsWith("text/plain") && t.headers.get("x-content-type-options") === "nosniff", "a .txt file is text/plain + nosniff");
    const mdjs = readFileSync(join(__dirname, "..", "..", "client", "markdown.js"), "utf-8");
    const sb = (mdjs.match(/iframe\.sandbox = "([^"]*)"/) || [])[1] || "";
    ok(sb.includes("allow-scripts") && !sb.includes("allow-same-origin"), `the HTML artifact iframe's sandbox has no allow-same-origin ("${sb}")`);
  }
  {
    // bad Origin → 403
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: { "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: "http://evil.example.com" }, body: JSON.stringify({ name: "bad-origin" }) });
    ok(r.status === 403, "POST from disallowed Origin rejected (403)");
  }

  console.log("\n[web app manifest]");
  {
    // Open GET like index.html; explicit token-free fields only — never the config wholesale.
    const r = await fetch(`${BASE}/manifest.webmanifest`);
    const text = await r.text();
    let m = null; try { m = JSON.parse(text); } catch {}
    ok(r.status === 200 && /^application\/manifest\+json/.test(r.headers.get("content-type") || "") && m, "GET /manifest.webmanifest is open, application/manifest+json");
    const allowed = ["id", "name", "short_name", "start_url", "scope", "display", "background_color", "theme_color", "icons"];
    ok(m && Object.keys(m).every((k) => allowed.includes(k)) && allowed.every((k) => k in m), `manifest fields are exactly the allowlist (${m && Object.keys(m).join(",")})`);
    ok(!text.includes(TOKEN) && !/groups|kernel|token/i.test(text), "manifest carries neither the token nor the rest of the workspace config");
    const html = await (await fetch(`${BASE}/`)).text();
    ok(html.includes(`<meta name="apple-mobile-web-app-title" content="${WS.split("/").pop()}" />`) && html.includes('<link rel="manifest" href="/manifest.webmanifest" />'), "index.html links the manifest and carries the workspace name as the web-app title");
  }

  console.log("\n[phone web app manifest]");
  {
    const r = await fetch(`${BASE}/m/manifest.webmanifest`);
    const text = await r.text();
    let m = null; try { m = JSON.parse(text); } catch {}
    ok(r.status === 200 && /^application\/manifest\+json/.test(r.headers.get("content-type") || "") && /no-cache/.test(r.headers.get("cache-control") || "") && m, "GET /m/manifest.webmanifest is open, no-cache, application/manifest+json");
    const allowed = ["id", "name", "short_name", "start_url", "scope", "display", "background_color", "theme_color", "icons"];
    ok(m && Object.keys(m).every((k) => allowed.includes(k)) && allowed.every((k) => k in m), `phone manifest fields are exactly the allowlist (${m && Object.keys(m).join(",")})`);
    ok(m && m.id === "/m" && m.start_url === "/m" && m.scope === "/m" && m.display === "standalone" && m.name === `Hadron — ${WS.split("/").pop()}`, `phone manifest: id/start_url/scope /m, standalone, "${m && m.name}"`);
    ok(!text.includes(TOKEN) && !/groups|kernel|token/i.test(text), "phone manifest carries neither the token nor the rest of the workspace config");
    const html = await (await fetch(`${BASE}/m`)).text();
    ok(html.includes('<link rel="manifest" href="/m/manifest.webmanifest"'), "the phone page links its own manifest");
  }

  console.log("\n[notebook proxy guard]");
  {
    // The marimo/jupyter proxies front tokenless notebook servers, so they must
    // reject cross-origin requests (CSRF) even though they sit outside /api.
    const r = await fetch(`${BASE}/jupyter-proxy/9999/api`, { headers: { Origin: "http://evil.example.com" } });
    ok(r.status === 403, "jupyter-proxy from disallowed Origin rejected (403)");
    const r2 = await fetch(`${BASE}/marimo-proxy/9999/`, { headers: { Origin: "http://evil.example.com" } });
    ok(r2.status === 403, "marimo-proxy from disallowed Origin rejected (403)");
    // A listener Hadron did not start: the proxy must never reach it.
    let hits = 0;
    const bait = netServer((sock) => { hits++; sock.destroy(); });
    await new Promise((r) => bait.listen(0, "127.0.0.1", r));
    const bp = bait.address().port;
    try {
      let r = await fetch(`${BASE}/marimo-proxy/${bp}/`, { headers: { Origin: ORIGIN } });
      ok(r.status === 401, `marimo-proxy without token → 401 (${r.status})`);
      r = await fetch(`${BASE}/marimo-proxy/${bp}/`, { headers: { Origin: ORIGIN, "x-hadron-token": TOKEN } });
      ok(r.status === 404, `marimo-proxy to a port Hadron started no kernel on → 404 (${r.status})`);
      r = await fetch(`${BASE}/jupyter-proxy/${bp}/api`, { headers: { Cookie: `hadron_token_${PORT}=${CV}` } });
      ok(r.status === 404, `jupyter-proxy (cookie) to that port → 404 (${r.status})`);
      r = await fetch(`${BASE}/jupyter-proxy/${bp}/api`, { method: "POST", headers: { Origin: ORIGIN, "x-hadron-token": TOKEN }, body: "{}" });
      ok(r.status === 404, `jupyter-proxy POST to that port → 404 (${r.status})`);
      const u1 = await rawUpgrade(`/marimo-proxy/${bp}/ws?token=${TOKEN}`, { Origin: ORIGIN });
      ok(u1 === 404, `marimo WS upgrade to that port → 404 (${u1})`);
      const u2 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Origin: ORIGIN });
      ok(u2 === 401, `jupyter WS upgrade without token → 401 (${u2})`);
      const u3 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Origin: ORIGIN, Cookie: `hadron_token_${PORT}=${CV}` });
      ok(u3 === 404, `jupyter WS upgrade (cookie + own Origin) to that port → 404 (${u3})`);
      const u4 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Cookie: `hadron_token_${PORT}=${CV}` });
      ok(u4 === 401, `jupyter WS upgrade with the cookie and no Origin → 401 (${u4})`);
      const u5 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Origin: ORIGIN, Cookie: `hadron_token_${PORT}=${CV}`, "Sec-Fetch-Site": "same-site" });
      ok(u5 === 401, `jupyter WS upgrade with the cookie from a same-site page → 401 (${u5})`);
      const u6 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Origin: ORIGIN, Cookie: `hadron_token_${PORT}=${TOKEN}` });
      ok(u6 === 401, `jupyter WS upgrade with the raw token as the cookie → 401 (${u6})`);
      // The cookie on a non-GET: only with an Origin naming this host and
      // Sec-Fetch-Site absent or same-origin.
      const pck = { Cookie: `hadron_token_${PORT}=${CV}`, "Content-Type": "application/json" };
      const pp = `/jupyter-proxy/${bp}/api/contents`;
      let q = await rawReq("POST", pp, { ...pck, Origin: ORIGIN }, "{}");
      ok(q.status === 404, `proxy POST with the cookie + own Origin passes auth (404: no kernel there) (${q.status})`);
      q = await rawReq("POST", pp, { ...pck, Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" }, "{}");
      ok(q.status === 404, `…with Sec-Fetch-Site: same-origin too (${q.status})`);
      q = await rawReq("POST", pp, pck, "{}");
      ok(q.status === 401, `proxy POST with the cookie and no Origin → 401 (${q.status})`);
      q = await rawReq("POST", pp, { ...pck, Origin: `http://localhost:${PORT}` }, "{}");
      ok(q.status === 401, `proxy POST with the cookie and an allowed Origin of another host name → 401 (${q.status})`);
      q = await rawReq("POST", pp, { ...pck, Origin: ORIGIN, "Sec-Fetch-Site": "same-site" }, "{}");
      ok(q.status === 401, `proxy POST with the cookie, own Origin, Sec-Fetch-Site: same-site → 401 (${q.status})`);
      q = await rawReq("POST", pp, { Cookie: `hadron_token_${PORT}=${TOKEN}`, Origin: ORIGIN }, "{}");
      ok(q.status === 401, `proxy POST with the raw token as the cookie → 401 (${q.status})`);
      for (const [site, want] of [["same-origin", 404], ["none", 404], ["same-site", 401], ["cross-site", 401]]) {
        q = await rawGet(`/jupyter-proxy/${bp}/api`, { Cookie: `hadron_token_${PORT}=${CV}`, "Sec-Fetch-Site": site });
        ok(q.status === want, `proxy GET with the cookie, Sec-Fetch-Site: ${site} → ${want} (${q.status})`);
      }
      q = await rawGet(`/jupyter-proxy/${bp}/api`, { "x-hadron-token": TOKEN, "Sec-Fetch-Site": "cross-site" });
      ok(q.status === 404, `proxy GET with the header token, Sec-Fetch-Site: cross-site → past auth (404) (${q.status})`);
      await new Promise((r) => setTimeout(r, 200));
      ok(hits === 0, `no request reached the unstarted listener (${hits} connections)`);
    } finally {
      bait.close();
    }
  }

  console.log("\n[remote bind host allowlist]");
  {
    // When bound to 0.0.0.0, a browser reaches us via a concrete LAN/Tailscale IP,
    // not "0.0.0.0". That IP must be allowed (else the WS + mutating API 403 and the
    // terminal stays blank), while a foreign Host header is still rejected.
    const ownIp = Object.values(networkInterfaces()).flat()
      .find((a) => a && a.family === "IPv4" && !a.internal)?.address;
    if (!ownIp) {
      console.log("  ? SKIP: no non-loopback IPv4 on this host");
    } else {
      const RPORT = PORT + 1;
      const RWS = trackDir(mkdtempSync(join(tmpdir(), "hadron-rtest-")));
      privateTmux(RWS);
      const rsrv = trackChild(spawn("node", [join(__dirname, "..", "..", "server", "index.js"), RWS], {
        env: { ...process.env, PORT: String(RPORT), HADRON_HOST: "0.0.0.0", TMUX: "", HADRON_TMUX_SOCKET: join(RWS, "tmux.sock") },
        stdio: ["ignore", "pipe", "pipe"],
      }));
      try {
        for (let i = 0; i < 50; i++) {
          try { const r = await fetch(`http://127.0.0.1:${RPORT}/api/sessions`); if (r.ok) break; } catch {}
          await new Promise((r) => setTimeout(r, 200));
        }
        const RTOKEN = readFileSync(join(RWS, ".hadron", "token"), "utf-8").trim();
        const mk = (host) => fetch(`http://127.0.0.1:${RPORT}/api/sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-hadron-token": RTOKEN, Host: host, Origin: `http://${host}` },
          body: JSON.stringify({ name: "remote", launchCommand: "shell" }),
        });
        const good = await mk(`${ownIp}:${RPORT}`);
        ok(good.status === 201, `own IP host ${ownIp}:${RPORT} accepted (201) when bound 0.0.0.0`);
        // Browsers often reach the box by name (http://my-host:3000), not IP — the
        // machine hostname must be allowed too, else the deck loads but the WS 401s
        // and the terminal stays blank.
        const hn = (await import("os")).hostname();
        const byName = await mk(`${hn}:${RPORT}`);
        ok(byName.status === 409 || byName.status === 201, `hostname host ${hn}:${RPORT} accepted (not 403) when bound 0.0.0.0`);
        // Host/Origin comparison must be case-insensitive (DNS is). A machine named
        // "Mac" stores "Mac" in the allowlist but browsers/URL.host send "mac" → 403.
        // Repro the mixed-case host with an upper/lower-swapped hostname.
        const swapped = hn.split("").map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
        const byMixedCase = await mk(`${swapped}:${RPORT}`);
        ok(byMixedCase.status === 409 || byMixedCase.status === 201, `mixed-case hostname ${swapped}:${RPORT} accepted (not 403) — case-insensitive allowlist`);
        const bad = await mk(`evil.example.com:${RPORT}`);
        ok(bad.status === 403, "foreign Host header still rejected (403) when bound 0.0.0.0");
        const ownGet = await rawGet("/", { Host: `${ownIp}:${RPORT}` }, RPORT);
        ok(ownGet.status === 200, `GET / by own IP accepted when bound 0.0.0.0 (${ownGet.status})`);
        const badGet = await rawGet("/", { Host: `evil.example.com:${RPORT}` }, RPORT);
        ok(badGet.status === 403, `GET / with a foreign Host rejected when bound 0.0.0.0 (${badGet.status})`);
      } finally {
        try { rsrv.kill("SIGKILL"); } catch {}
        killTmux(join(RWS, "tmux.sock"));
        try { rmSync(RWS, { recursive: true, force: true }); } catch {}
      }
    }
  }

  console.log("\n[create + launchCommand]");
  {
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "T1 Worker", group: "Workers", launchCommand: "shell" }) });
    const j = await r.json();
    ok(r.status === 201 && j.id === "t1-worker", "create slugifies name → id");
    ok(j.launchCommand === "shell", "launchCommand stored");
  }
  {
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "bad-lc", launchCommand: "rm -rf /" }) });
    ok(r.status === 400, "arbitrary launchCommand string rejected (enum only)");
  }

  console.log("\n[cwd policy]");
  {
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "escape", cwd: "/etc", launchCommand: "shell" }) });
    ok(r.status === 400, "cwd outside workspace rejected");
  }
  {
    const sub = join(WS, "sub");
    mkdirSync(sub, { recursive: true });
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "incwd", cwd: "sub", launchCommand: "shell" }) });
    const j = await r.json();
    ok(r.status === 201 && j.cwd === sub, "cwd inside workspace accepted + normalized");
  }
  {
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "nodir", cwd: "does-not-exist", launchCommand: "shell" }) });
    ok(r.status === 400, "nonexistent cwd rejected");
  }

  console.log("\n[file write API]");
  {
    const csv = join(WS, "edit-me.csv");
    writeFileSync(csv, "a,b\n1,2\n");
    // No token → rejected before any write.
    let r = await fetch(`${BASE}/api/file`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ path: "edit-me.csv", content: "x" }) });
    ok(r.status === 401, "file write without token rejected (401)");
    ok(readFileSync(csv, "utf-8") === "a,b\n1,2\n", "unauthenticated write left file untouched");
    // Authenticated edit of existing file round-trips.
    r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "edit-me.csv", content: "a,b\n9,9\n" }) });
    ok(r.ok && readFileSync(csv, "utf-8") === "a,b\n9,9\n", "authenticated edit writes to disk");
    // Cannot create a new file (must already exist).
    r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "brand-new.csv", content: "x" }) });
    ok(r.status === 404 && !existsSync(join(WS, "brand-new.csv")), "write to nonexistent path rejected (404), no file created");
    // Non-string content rejected.
    r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "edit-me.csv", content: 42 }) });
    ok(r.status === 400, "non-string content rejected (400)");
    // Mode bits survive the temp + rename.
    const sh = join(WS, "run.sh");
    writeFileSync(sh, "#!/bin/sh\necho a\n");
    chmodSync(sh, 0o750);
    r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "run.sh", content: "#!/bin/sh\necho b\n" }) });
    ok(r.ok && (statSync(sh).mode & 0o7777) === 0o750 && readFileSync(sh, "utf-8").includes("echo b"), `an executable keeps its mode after a save (${(statSync(sh).mode & 0o7777).toString(8)})`);
    const priv = join(WS, "private.md");
    writeFileSync(priv, "a\n");
    chmodSync(priv, 0o600);
    r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "private.md", content: "b\n" }) });
    ok(r.ok && (statSync(priv).mode & 0o7777) === 0o600, `a 0600 file stays 0600 after a save (${(statSync(priv).mode & 0o7777).toString(8)})`);
    // A symlinked artifact: the link stays, its target gets the content.
    mkdirSync(join(WS, "real"), { recursive: true });
    const target = join(WS, "real", "doc.md");
    writeFileSync(target, "old\n");
    symlinkSync(target, join(WS, "link.md"));
    r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "link.md", content: "new\n" }) });
    ok(r.ok && lstatSync(join(WS, "link.md")).isSymbolicLink() && readFileSync(target, "utf-8") === "new\n", "a save through a symlink writes the target and keeps the link");
    ok(!tmpLeft(WS) && !tmpLeft(join(WS, "real")), "no .hadron-write temp file left behind");
  }

  console.log("\n[resolve-path API (clickable terminal paths)]");
  {
    const md = join(WS, "resolve-me.md");
    writeFileSync(md, "# hi\n");
    // Existing workspace-relative file → canonical absolute path. No session id
    // (no live pane) falls back to the workspace root as the resolution base.
    let r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent("resolve-me.md")}`, { headers: authHeaders() });
    let j = await r.json();
    ok(r.status === 200 && j.path === md, "existing relative file resolves to canonical abs path");
    // Nonexistent path → 404 (link stays dark).
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent("does-not-exist-xyz.md")}`, { headers: authHeaders() });
    ok(r.status === 404, "nonexistent path → 404 (not lit)");
    // A directory is not a regular file → 404 (we only open files).
    mkdirSync(join(WS, "somedir"), { recursive: true });
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent("somedir")}`, { headers: authHeaders() });
    ok(r.status === 404, "directory → 404 (not a regular file)");
    // A URL is not a file path → 400.
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent("https://example.com/x.md")}`, { headers: authHeaders() });
    ok(r.status === 400, "URL token → 400 (not a file path)");
    // Missing path → 400.
    r = await fetch(`${BASE}/api/resolve-path`, { headers: authHeaders() });
    ok(r.status === 400, "missing path → 400");
  }

  console.log("\n[malicious task text]");
  {
    const pwned = join(WS, "pwned");
    const task = `foo"; touch ${pwned}; echo "`;
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "mal", task, launchCommand: "shell", autostart: true }) });
    ok(r.status === 201, "create with malicious task text succeeds (stored as data)");
    await new Promise((res) => setTimeout(res, 1500));
    ok(!existsSync(pwned), "malicious task text did NOT execute (no shell injection)");
  }

  console.log("\n[append concurrency]");
  {
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "appendee", launchCommand: "shell" }) });
    const adds = [];
    for (let i = 0; i < 8; i++) {
      adds.push(fetch(`${BASE}/api/sessions/appendee/artifacts`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ type: "file", value: `file${i}.md` }) }));
    }
    // also fire a duplicate to test dedupe
    adds.push(fetch(`${BASE}/api/sessions/appendee/artifacts`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ type: "file", value: "file0.md" }) }));
    await Promise.all(adds);
    const r = await fetch(`${BASE}/api/sessions`, { headers: authHeaders() });
    const list = await r.json();
    const me = list.find((s) => s.id === "appendee");
    ok(me.artifacts.length === 8, `concurrent appends all landed + deduped (got ${me.artifacts.length}, want 8)`);
  }

  console.log("\n[archived same-name respawn]");
  {
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "recyc", launchCommand: "shell" }) });
    await fetch(`${BASE}/api/sessions/recyc?force=false`, { method: "DELETE", headers: authHeaders() });
    // recreate same name
    const r = await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "recyc", launchCommand: "shell" }) });
    const j = await r.json();
    ok(r.status === 201 && !j.archived && !j.archivedAt, "respawned agent is cleanly live (archived flags cleared)");
    const onDisk = JSON.parse(readFileSync(join(WS, ".hadron", "agents", "recyc.json"), "utf-8"));
    ok(!onDisk.archived, "archived flag also cleared on disk");
  }

  console.log("\n[whoami]");
  {
    const wsName = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
    const r = await fetch(`${BASE}/api/whoami?tmuxSession=hadron-${wsName}-t1-worker`, { headers: authHeaders() });
    const j = await r.json();
    ok(r.status === 200 && j.id === "t1-worker", "whoami resolves tmux session name → agent");
    const r2 = await fetch(`${BASE}/api/whoami?tmuxSession=some-other-session`, { headers: authHeaders() });
    ok(r2.status === 404, "whoami rejects non-hadron session");
  }

  console.log("\n[no session id on the wire]");
  {
    const sid = "0d5e1a7c-1111-4222-8333-944455556666"; // synthetic
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "sid-live", launchCommand: "shell" }) });
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "sid-gone", launchCommand: "shell" }) });
    for (const id of ["sid-live", "sid-gone"]) {
      const a = await fetch(`${BASE}/api/sessions/${id}/adopt`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ sessionId: sid, force: true }) });
      ok(a.status === 200 && !(await a.text()).includes(sid), `adopt ${id} (forced) → 200, the reply carries no session id`);
    }
    ok(JSON.parse(readFileSync(join(WS, ".hadron", "agents", "sid-gone.json"), "utf-8")).runtime?.sessionId === sid, "the id is on the record on disk");
    await fetch(`${BASE}/api/sessions/sid-gone`, { method: "DELETE", headers: authHeaders() });
    const wsName = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
    const reads = [
      ["open GET /api/sessions", `${BASE}/api/sessions`, {}],
      ["token GET /api/sessions", `${BASE}/api/sessions`, authHeaders()],
      ["token GET /api/whoami", `${BASE}/api/whoami?tmuxSession=hadron-${wsName}-sid-live`, authHeaders()],
      ["token GET /api/sessions/archived", `${BASE}/api/sessions/archived`, authHeaders()],
    ];
    for (const [label, url, headers] of reads) {
      const r = await fetch(url, { headers });
      const text = await r.text();
      ok(r.status === 200 && text.includes("sid-") && !text.includes(sid) && !text.includes('"runtime"'), `${label}: no session id, no runtime (${r.status})`);
    }
    const arch = await (await fetch(`${BASE}/api/sessions/archived`, { headers: authHeaders() })).json();
    ok(arch.some((a) => a.id === "sid-gone"), "the archived list still lists the archived agent");
  }

  console.log("\n[kernels config]");
  {
    let r = await fetch(`${BASE}/api/kernels`, { method: "PATCH", headers: authHeaders(), body: JSON.stringify({ marimo: "/opt/env" }) });
    ok(r.ok && JSON.parse(readFileSync(join(WS, ".hadron", "config.json"), "utf-8")).kernels?.marimo === "/opt/env", "PATCH /api/kernels lands in config.json");
    ok(!readdirSync(join(WS, ".hadron")).some((f) => f.endsWith(".tmp")), "no temp file left beside config.json");
    r = await fetch(`${BASE}/api/kernels`, { method: "PUT", headers: authHeaders(), body: JSON.stringify(["x"]) });
    ok(r.status === 400, `PUT /api/kernels with a non-object → 400 (${r.status})`);
    r = await fetch(`${BASE}/api/kernels`, { method: "PATCH", headers: authHeaders(), body: JSON.stringify({ marimo: 5 }) });
    ok(r.status === 400, `PATCH /api/kernels with a non-string path → 400 (${r.status})`);
    r = await fetch(`${BASE}/api/kernels`, { headers: authHeaders() });
    ok(r.ok && (await r.json()).marimo === "/opt/env", "GET /api/kernels with the token → the map");
  }

  console.log("\n[duplicate spawn]");
  {
    const both = await Promise.all([
      fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "dup", launchCommand: "shell" }) }),
      fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "dup", launchCommand: "shell" }) }),
    ]);
    const codes = both.map((r) => r.status).sort();
    ok(codes[0] === 201 && codes[1] === 409, "concurrent same-name create → one 201, one 409");
  }

  console.log("\n[open session list: an allowlist]");
  {
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "full-wire", group: "Ops", cwd: "sub", task: "secret task", launchCommand: "shell", artifacts: [{ type: "url", value: "https://example.com/a" }] }) });
    await fetch(`${BASE}/api/sessions/full-wire`, { method: "PATCH", headers: authHeaders(), body: JSON.stringify({ notes: "secret notes", pinned: true, parked: true, coreDismissed: ["/tmp/x"] }) });
    await fetch(`${BASE}/api/sessions/full-wire/checkpoint`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ goal: "secret goal", next: "n" }) });
    await fetch(`${BASE}/api/sessions/full-wire/related`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ related: "t1-worker" }) });
    const open = await (await fetch(`${BASE}/api/sessions`)).json();
    const fw = open.find((a) => a.id === "full-wire");
    ok(fw && JSON.stringify(Object.keys(fw).sort()) === JSON.stringify(["group", "id", "name", "parked", "pinned", "state", "tmuxSession"]),
      `the open form of an agent with every field set is exactly id, name, group, state, tmuxSession, pinned, parked (${fw && Object.keys(fw).sort().join(",")})`);
    const allowed = new Set(["id", "name", "group", "state", "tmuxSession", "pinned", "parked", "context"]);
    ok(open.every((a) => Object.keys(a).every((k) => allowed.has(k)) && (!a.context || Object.keys(a.context).every((k) => ["pct", "source", "level"].includes(k)))), "no agent on the open list carries a key outside the allowlist (context: pct/source/level)");
    ok(!JSON.stringify(open).includes("secret"), "task, notes and checkpoint text are not on the open list");
    const full = (await (await fetch(`${BASE}/api/sessions`, { headers: authHeaders() })).json()).find((a) => a.id === "full-wire");
    ok(full && full.task === "secret task" && full.notes === "secret notes" && full.checkpoint?.goal === "secret goal" && full.artifacts?.length === 1 && full.cwd === join(WS, "sub") && full.relatedAgents?.includes("t1-worker"), "the token list carries them");
    const ck = `hadron_token_${PORT}=${CV}`;
    const listX = JSON.parse((await rawGet("/api/sessions", { Cookie: ck, "Sec-Fetch-Site": "cross-site" })).body).find((a) => a.id === "full-wire");
    const listS = JSON.parse((await rawGet("/api/sessions", { Cookie: ck, "Sec-Fetch-Site": "same-origin" })).body).find((a) => a.id === "full-wire");
    ok(listX && !("task" in listX) && listS?.task === "secret task", "GET /api/sessions with the cookie: cross-site → the open form, same-origin → the full one");
    await fetch(`${BASE}/api/sessions/full-wire?force=true`, { method: "DELETE", headers: authHeaders() });
  }

  console.log("\n[file write: hard links, a folder swapped during the write]");
  {
    const a = join(WS, "hl-a.md"), b = join(WS, "hl-b.md");
    writeFileSync(a, "one\n");
    linkSync(a, b);
    const r = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "hl-a.md", content: "two\n" }) });
    const rj = await r.json().catch(() => ({}));
    ok(r.status === 409 && /several hard links — edit it in the terminal/.test(rj.error || "") && readFileSync(a, "utf-8") === "one\n" && readFileSync(b, "utf-8") === "one\n" && statSync(a).nlink === 2,
      `a file with two hard links is refused 409 "several hard links — edit it in the terminal", both names untouched (${r.status})`);
    ok(!tmpLeft(WS), "no temp file left beside it");
    // A hard link is the way around the .hadron write jail: the workspace name
    // judges clean while the inode is .hadron/config.json (launcher argv).
    const cfg = join(WS, ".hadron", "config.json");
    const cfgBefore = readFileSync(cfg, "utf-8");
    linkSync(cfg, join(WS, "cfg-hard.json"));
    const rc = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "cfg-hard.json", content: "{\"launchers\":{}}\n" }) });
    ok(rc.status === 409 && readFileSync(cfg, "utf-8") === cfgBefore, `a hard link to .hadron/config.json from the workspace → 409, config untouched (${rc.status})`);
    unlinkSync(join(WS, "cfg-hard.json"));
    linkSync(join(WS, ".hadron", "token"), join(WS, "tok-hard-w"));
    const rt = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "tok-hard-w", content: "owned\n" }) });
    ok(rt.status !== 200 && readFileSync(join(WS, ".hadron", "token"), "utf-8").trim() === TOKEN, `a hard link to the token is never written through (${rt.status})`);
    unlinkSync(join(WS, "tok-hard-w"));
    const dir = join(WS, "swapdir");
    mkdirSync(dir);
    writeFileSync(join(dir, "x.swap-me.md"), "orig\n");
    const before = serverOut.length;
    const w = await fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "swapdir/x.swap-me.md", content: "moved\n" }) });
    const wj = await w.json().catch(() => ({}));
    await new Promise((res) => setTimeout(res, 200));
    const logged = serverOut.slice(before);
    ok(w.status === 409 && /folder changed/.test(wj.error || ""), `the folder swapped for a symlink between the check and the rename → 409 (${w.status} ${wj.error})`);
    const moved = join(WS, "swapdir.moved", "x.swap-me.md");
    ok(existsSync(moved) && readFileSync(moved, "utf-8") === "orig\n", "the original file is untouched");
    ok(/\[file\] write to .*swapdir\/x\.swap-me\.md: its folder resolved to .*swapdir\.elsewhere after the rename — answered 409/.test(logged) && !logged.includes(TOKEN), "the server logs the path and where its folder went (no token)");
  }

  console.log("\n[kernel proxy: a live kernel, then the same port after its process exited]");
  {
    const env = mkdtempSync(join(tmpdir(), "hadron-fake-marimo-"));
    mkdirSync(join(env, "bin"));
    writeFileSync(join(env, "bin", "marimo"), FAKE_MARIMO);
    chmodSync(join(env, "bin", "marimo"), 0o755);
    // resolveKernelEnv takes an env only when it has bin/python3.
    symlinkSync(execFileSync("/bin/sh", ["-c", "command -v python3"], { encoding: "utf-8" }).trim(), join(env, "bin", "python3"));
    writeFileSync(join(WS, "nb.py"), "# notebook\n");
    try {
      await fetch(`${BASE}/api/kernels`, { method: "PATCH", headers: authHeaders(), body: JSON.stringify({ marimo: env }) });
      const st = await (await fetch(`${BASE}/api/marimo/start`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ filePath: "nb.py" }) })).json();
      fakeMarimoPid = Number(readFileSync(join(env, "pid"), "utf-8"));
      const pb = st.proxyBase;
      ok(pb === `/marimo-proxy/${st.port}` && fakeMarimoPid > 0, `marimo start answers proxyBase ${pb}`);
      let q = await rawGet(`${pb}/`, { "x-hadron-token": TOKEN });
      ok(q.status === 200 && q.body === "fake-marimo GET leak=no", `proxy GET with the header token reaches the kernel, which sees no credential (${q.status} ${q.body})`);
      if (q.status !== 200) console.log(`    fake marimo stderr: ${existsSync(join(env, "err")) ? readFileSync(join(env, "err"), "utf-8").slice(-800) : "(none)"}\n    server: ${serverOut.split("\n").filter((l) => /arimo/.test(l)).slice(-5).join(" | ")}`);
      q = await rawGet(`${pb}/`, { Cookie: `hadron_token_${PORT}=${CV}` });
      ok(q.status === 200 && q.body === "fake-marimo GET leak=no", `proxy GET with the cookie reaches it, cookie stripped (${q.body})`);
      q = await rawReq("POST", `${pb}/api/kernel/run`, { Cookie: `hadron_token_${PORT}=${CV}`, Origin: ORIGIN, "Content-Type": "application/json" }, "{}");
      ok(q.status === 200 && q.body === "fake-marimo POST leak=no", `proxy POST with the cookie + own Origin reaches it (${q.status} ${q.body})`);
      q = await rawReq("POST", `${pb}/api/kernel/run`, { Cookie: `hadron_token_${PORT}=${CV}`, "Content-Type": "application/json" }, "{}");
      ok(q.status === 401, `proxy POST with the cookie and no Origin → 401 (${q.status})`);
      try { process.kill(fakeMarimoPid); } catch {}
      let gone = false;
      for (let i = 0; i < 30 && !gone; i++) { await new Promise((res) => setTimeout(res, 100)); gone = (await rawGet(`${pb}/`, { "x-hadron-token": TOKEN })).status === 404; }
      fakeMarimoPid = null;
      ok(gone, "after the kernel's process exited, its port is refused (404)");
    } finally {
      if (fakeMarimoPid) try { process.kill(fakeMarimoPid); } catch {}
      fakeMarimoPid = null;
      rmSync(env, { recursive: true, force: true });
    }
  }

  console.log("\n[file jail: identity, not spelling]");
  {
    // A case-insensitive filesystem (APFS) opens <ws>/.HADRON/token and ~/.SSH/<key>
    // under any spelling: the lexical rules fold case on darwin/win32 (platform
    // injected), and every request compares dev:ino of the target and of each
    // parent with the token, the stores and the .hadron folders (the stat seam
    // stands in for a filesystem where .HADRON IS .hadron).
    const J = await import("../../server/file-jail.js");
    const X = mkdtempSync(join(tmpdir(), "hadron-jailunit-"));
    const H = mkdtempSync(join(tmpdir(), "hadron-jailhome-"));
    mkdirSync(join(X, ".hadron", "agents"), { recursive: true });
    writeFileSync(join(X, ".hadron", "token"), "FAKE-TOKEN\n");
    writeFileSync(join(X, ".hadron", "agents", "a.json"), "{}\n");
    mkdirSync(join(H, ".ssh"), { recursive: true });
    writeFileSync(join(H, ".ssh", "id_x"), "FAKE KEY\n");
    const env = { HADRON_CREDENTIAL_HOME: H, HADRON_HOME: mkdtempSync(join(tmpdir(), "hadron-jailhh-")) };
    const base = { workspace: X, agents: () => [], env };
    const reason = (v) => (v.ok ? "ok" : v.reason);
    let v = J.judge(join(X, ".HADRON", "token"), { ...base, mode: "read", platform: "darwin" });
    ok(reason(v) === "token", `darwin: <ws>/.HADRON/token is the token (${reason(v)})`);
    v = J.judge(join(H, ".SSH", "id_x"), { ...base, mode: "read", platform: "darwin" });
    ok(reason(v) === "credential", `darwin: ~/.SSH/<key> is a credential store (${reason(v)})`);
    v = J.judge(join(X, ".HADRON", "token"), { ...base, mode: "read", platform: "linux" });
    ok(reason(v) === "ok", `linux: <ws>/.HADRON/token is another file (${reason(v)})`);
    const folded = (p) => statSync(p.replace("/.HADRON", "/.hadron").replace("/.SSH", "/.ssh"));
    v = J.judge(join(X, ".HADRON", "token"), { ...base, mode: "read", platform: "linux", stat: folded });
    ok(reason(v) === "token", `dev:ino on every request: a spelling that IS the token file → token (${reason(v)})`);
    v = J.judge(join(X, ".HADRON", "agents", "a.json"), { ...base, mode: "write", platform: "linux", stat: folded });
    ok(reason(v) === "hadron", `dev:ino of each parent: a write under a folder that IS .hadron → refused (${reason(v)})`);
    v = J.judge(join(H, ".SSH", "id_x"), { ...base, mode: "read", platform: "linux", stat: folded });
    ok(reason(v) === "credential", `dev:ino of each parent: a file under a folder that IS ~/.ssh → credential (${reason(v)})`);
    rmSync(X, { recursive: true, force: true }); rmSync(H, { recursive: true, force: true }); rmSync(env.HADRON_HOME, { recursive: true, force: true });
  }

  console.log("\n[file jail]");
  {
    const get = (p, method = "GET") => fetch(`${BASE}/api/file?path=${encodeURIComponent(p)}`, { method, headers: authHeaders() });
    const post = (p, content) => fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: p, content }) });
    const errOf = async (r) => (await r.json().catch(() => ({}))).error || "";
    const OUTSIDE = /outside the workspace and no agent's folder — pin it to open it/;
    writeFileSync(join(OUT, "doc.md"), "outside\n");
    writeFileSync(join(WS, "inside.md"), "inside\n");
    const before = serverOut.length;
    // (a) the workspace
    let r = await get(join(WS, "inside.md"));
    ok(r.status === 200 && (await r.text()) === "inside\n", "(a) a workspace file is served (absolute path)");
    ok((await get("inside.md")).status === 200, "(a) …and by its workspace-relative path");
    // outside
    r = await get(join(OUT, "doc.md"));
    ok(r.status === 403 && OUTSIDE.test(await errOf(r)), `a file outside the workspace and every agent's folder → 403 with the reason (${r.status})`);
    ok((await get(join(OUT, "doc.md"), "HEAD")).status === 403, "…HEAD 403");
    r = await post(join(OUT, "doc.md"), "pwned\n");
    ok(r.status === 403 && /is outside the workspace — read-only here; edit it in the terminal/.test(await errOf(r)) && readFileSync(join(OUT, "doc.md"), "utf-8") === "outside\n", `…POST 403 read-only, file untouched (${r.status})`);
    ok((await get(join(OUT, "missing.md"))).status === 403, "a missing path outside → 403 (no existence oracle)");
    ok((await get("missing-inside.md")).status === 404, "a missing path inside → 404");
    // symlink out, .. escapes
    symlinkSync(join(OUT, "doc.md"), join(WS, "out-link.md"));
    symlinkSync(OUT, join(WS, "out-dir"));
    ok((await get("out-link.md")).status === 403, "a symlink inside the workspace pointing out → 403");
    ok((await get("out-dir/doc.md")).status === 403, "a file under a symlinked folder that points out → 403");
    ok((await post("out-link.md", "x")).status === 403 && readFileSync(join(OUT, "doc.md"), "utf-8") === "outside\n", "…and a write through it → 403");
    const rel = `../${OUT.split("/").pop()}/doc.md`;
    ok((await get(rel)).status === 403, `a .. escape (${rel}) → 403`);
    ok((await get(`${WS}/sub/../../${OUT.split("/").pop()}/doc.md`)).status === 403, "an absolute path with .. that leaves the workspace → 403");
    ok((await get(`${OUT}/../${WS.split("/").pop()}/inside.md`)).status === 200, "a .. that lands back inside the workspace → 200");
    // the token and the credential stores
    r = await get(".hadron/token");
    ok(r.status === 403 && /access token/.test(await errOf(r)), `.hadron/token → 403 (${r.status})`);
    ok((await get(join(WS, ".hadron", "token"), "HEAD")).status === 403, "…HEAD 403");
    ok((await post(".hadron/token", "x")).status === 403 && readFileSync(join(WS, ".hadron", "token"), "utf-8").trim() === TOKEN, "…POST 403, token untouched");
    symlinkSync(join(WS, ".hadron", "token"), join(WS, "tok-link"));
    ok((await get("tok-link")).status === 403, "a symlink to the token → 403");
    linkSync(join(WS, ".hadron", "token"), join(WS, "tok-hard"));
    r = await get("tok-hard");
    ok(r.status === 403 && /access token/.test(await errOf(r)), `a HARD link to the token inside the workspace → 403 (${r.status})`);
    ok((await get("tok-hard", "HEAD")).status === 403, "…HEAD 403");
    unlinkSync(join(WS, "tok-hard"));
    mkdirSync(join(CRED, ".ssh"), { recursive: true });
    writeFileSync(join(CRED, ".ssh", "id_fake"), "FAKE KEY\n");
    writeFileSync(join(CRED, ".netrc"), "machine fake\n");
    mkdirSync(join(CRED, ".codex"), { recursive: true });
    writeFileSync(join(CRED, ".codex", "auth.json"), "{}\n");
    writeFileSync(join(CRED, "notes.txt"), "plain\n");
    symlinkSync(join(CRED, ".ssh", "id_fake"), join(WS, "key-link"));
    r = await get("key-link");
    ok(r.status === 403 && /credential store/.test(await errOf(r)), `a workspace symlink to ~/.ssh/<key> → 403 credential store (${r.status})`);
    ok((await post("key-link", "x")).status === 403 && readFileSync(join(CRED, ".ssh", "id_fake"), "utf-8") === "FAKE KEY\n", "…and never written");
    linkSync(join(CRED, ".ssh", "id_fake"), join(WS, "key-hard"));
    r = await get("key-hard");
    ok(r.status === 403 && /credential store/.test(await errOf(r)), `a HARD link to a file under ~/.ssh inside the workspace → 403 (${r.status})`);
    linkSync(join(CRED, ".netrc"), join(WS, "netrc-hard"));
    ok((await get("netrc-hard")).status === 403, "a HARD link to ~/.netrc → 403");
    unlinkSync(join(WS, "key-hard")); unlinkSync(join(WS, "netrc-hard"));
    // (b) an agent whose pane cd'd outside the workspace; the credential stores
    // stay denied even inside an agent's folder.
    const shell = (id, cmd) => execFileSync("tmux", ["-S", SOCK, "send-keys", "-t", `hadron-${WS.split("/").pop()}-${id}`, cmd, "Enter"], { env: { ...process.env, TMUX: "" } });
    const cwdOf = async (id) => ((await (await fetch(`${BASE}/api/sessions`, { headers: authHeaders() })).json()).find((a) => a.id === id) || {}).cwd;
    const waitCwd = async (id, want) => { for (let i = 0; i < 40; i++) { if (await cwdOf(id) === want) return true; await new Promise((res) => setTimeout(res, 250)); } return false; };
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "roamer", launchCommand: "shell", autostart: true }) });
    await new Promise((res) => setTimeout(res, 800));
    shell("roamer", `cd ${OUT}`);
    ok(await waitCwd("roamer", OUT), "an agent's pane cd'd outside the workspace: its cwd follows");
    r = await get(join(OUT, "doc.md"));
    ok(r.status === 200 && (await r.text()) === "outside\n", "(b) a file in that agent's folder is served");
    r = await post(join(OUT, "doc.md"), "edited\n");
    ok(r.status === 403 && /read-only here; edit it in the terminal/.test(await errOf(r)) && readFileSync(join(OUT, "doc.md"), "utf-8") === "outside\n", `(b) …read-only: a write outside the workspace → 403, file untouched (${r.status})`);
    mkdirSync(join(CRED, "work"), { recursive: true });
    writeFileSync(join(CRED, "work", "notes.txt"), "plain\n");
    shell("roamer", `cd ${join(CRED, "work")}`);
    ok(await waitCwd("roamer", join(CRED, "work")), "the agent's pane cd'd into a plain folder of the HOME-like folder");
    ok((await get(join(CRED, "work", "notes.txt"))).status === 200, "(b) a plain file there is served");
    mkdirSync(join(CRED, ".config", "app"), { recursive: true });
    writeFileSync(join(CRED, ".config", "app", "settings.json"), "{}\n");
    shell("roamer", `cd ${join(CRED, ".config", "app")}`);
    ok(await waitCwd("roamer", join(CRED, ".config", "app")), "the agent's pane cd'd into a dot-folder of home");
    r = await get(join(CRED, ".config", "app", "settings.json"));
    ok(r.status === 403 && /outside the folders Hadron opens/.test(await errOf(r)), `(b) a live cwd under a home dot-folder grants nothing (${r.status})`);
    ok((await post(join(CRED, ".config", "app", "settings.json"), "x")).status === 403 && readFileSync(join(CRED, ".config", "app", "settings.json"), "utf-8") === "{}\n", "…and never writes there");
    shell("roamer", "cd /proc");
    ok(await waitCwd("roamer", "/proc"), "the agent's pane cd'd to /proc");
    r = await get("/proc/self/status");
    ok(r.status === 403 && /system folder/.test(await errOf(r)), `(b) a live cwd of /proc grants nothing (${r.status})`);
    shell("roamer", `cd ${CRED}`);
    ok(await waitCwd("roamer", CRED), "the agent's pane cd'd into the HOME-like folder");
    for (const f of [".ssh/id_fake", ".netrc", ".codex/auth.json"]) {
      r = await get(join(CRED, f));
      ok(r.status === 403 && /credential store/.test(await errOf(r)), `~/${f} inside an agent's folder → 403 credential store (${r.status})`);
    }
    ok((await post(join(CRED, ".netrc"), "x")).status === 403 && readFileSync(join(CRED, ".netrc"), "utf-8") === "machine fake\n", "~/.netrc never written");
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent(join(CRED, ".ssh", "id_fake"))}`, { headers: authHeaders() });
    ok(r.status === 404, `resolve-path never lights up a credential store (${r.status})`);
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent(join(CRED, "notes.txt"))}`, { headers: authHeaders() });
    ok(r.status === 200, "…a plain file still lights up");
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent(join(CRED, ".config", "app", "settings.json"))}`, { headers: authHeaders() });
    ok(r.status === 404, `resolve-path stays dark under a home dot-folder (${r.status})`);
    r = await fetch(`${BASE}/api/resolve-path?path=${encodeURIComponent("/proc/self/status")}`, { headers: authHeaders() });
    ok(r.status === 404, `resolve-path stays dark in a system folder (${r.status})`);
    // a cwd of / grants nothing
    shell("roamer", "cd /");
    ok(await waitCwd("roamer", "/"), "the agent's pane cd'd to /");
    ok((await get(join(OUT, "doc.md"))).status === 403, "a cwd of / grants nothing (the outside file → 403)");
    // an archived agent's cwd grants nothing
    shell("roamer", `cd ${OUT}`);
    ok(await waitCwd("roamer", OUT), "back in the outside folder");
    ok((await get(join(OUT, "doc.md"))).status === 200, "served while the agent is on record");
    await fetch(`${BASE}/api/sessions/roamer`, { method: "DELETE", headers: authHeaders() });
    ok((await get(join(OUT, "doc.md"))).status === 403, "the agent archived → its folder grants nothing (403)");
    // annotations open the file too
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "annot", launchCommand: "shell" }) });
    r = await fetch(`${BASE}/api/sessions/annot/annotations`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: join(OUT, "doc.md"), body: "note" }) });
    ok(r.status === 403, `an annotation on a file outside the jail → 403 (${r.status})`);
    r = await fetch(`${BASE}/api/sessions/annot/annotations?path=${encodeURIComponent(join(OUT, "doc.md"))}`, { headers: authHeaders() });
    ok(r.status === 403, `listing a jailed file's annotations → 403 (${r.status})`);
    r = await fetch(`${BASE}/api/sessions/annot/annotations`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: "inside.md", body: "note" }) });
    ok(r.status === 201, `an annotation inside the workspace → 201 (${r.status})`);
    await fetch(`${BASE}/api/sessions/annot?force=true`, { method: "DELETE", headers: authHeaders() });
    // the log: once per reason, the folder class, never the path
    await new Promise((res) => setTimeout(res, 200));
    const logged = serverOut.slice(before);
    ok(/\[file\] refused a read of a path in the temp folder \(outside\)/.test(logged), "a refusal is logged with the folder class");
    ok(/\[file\] refused a read of a path in a credential store \(credential\)/.test(logged) && /\(token\)/.test(logged), "…credential and token refusals too");
    ok((logged.match(/refused a read of a path in the temp folder \(outside\) —/g) || []).length === 1 && (logged.match(/\(outside\) for annot —/g) || []).length === 1, "…once per reason and agent (the agent named when the route has one)");
    ok(!/\[file\] refused[^\n]*(doc\.md|id_fake|hadron-jailout)/.test(logged) && !logged.includes(TOKEN), "…never the path or the token");

    // Another Hadron instance's token (HADRON_HOME/servers/<id>.json names its
    // workspace) is the token too: a hard link to it from this workspace → 403.
    const WS2 = mkdtempSync(join(tmpdir(), "hadron-sibling-"));
    mkdirSync(join(WS2, ".hadron"), { recursive: true });
    writeFileSync(join(WS2, ".hadron", "token"), "SIBLING-FAKE\n");
    const recDir = join(process.env.HADRON_HOME, "servers");
    mkdirSync(recDir, { recursive: true });
    writeFileSync(join(recDir, "00feedface00beef.json"), JSON.stringify({ workspace: WS2, port: 1, pid: process.pid, startedAt: new Date().toISOString() }));
    linkSync(join(WS2, ".hadron", "token"), join(WS, "tok2-hard"));
    await new Promise((res) => setTimeout(res, 5200)); // the record list is cached for 5 s
    r = await get("tok2-hard");
    ok(r.status === 403 && /access token/.test(await errOf(r)), `a HARD link to another instance's token → 403 (${r.status})`);
    unlinkSync(join(WS, "tok2-hard")); rmSync(join(recDir, "00feedface00beef.json"), { force: true }); rmSync(WS2, { recursive: true, force: true });
    // One budget per store folder, and a budget that runs out fails closed: 2100
    // files in ~/.ssh do not hide a hard link to ~/.netrc, and a hard-linked
    // file that could not be compared with everything is refused.
    for (let i = 0; i < 2100; i++) writeFileSync(join(CRED, ".ssh", `pad${String(i).padStart(4, "0")}`), "");
    linkSync(join(CRED, ".netrc"), join(WS, "netrc-hard2"));
    r = await get("netrc-hard2");
    ok(r.status === 403 && /credential store/.test(await errOf(r)), `2100 files in ~/.ssh, then a HARD link to ~/.netrc → 403 credential store (${r.status})`);
    writeFileSync(join(WS, "pair-a.md"), "pair\n");
    linkSync(join(WS, "pair-a.md"), join(WS, "pair-b.md"));
    r = await get("pair-a.md");
    ok(r.status === 403 && /could not be checked against the credential stores/.test(await errOf(r)), `a hard-linked pair while a store folder is over the walk budget → 403 fail closed (${r.status})`);
    unlinkSync(join(WS, "netrc-hard2")); unlinkSync(join(WS, "pair-b.md"));
    for (let i = 0; i < 2100; i++) rmSync(join(CRED, ".ssh", `pad${String(i).padStart(4, "0")}`), { force: true });
    ok((await get("pair-a.md")).status === 200, "the pad files gone, one link again: served");
  }

  console.log("\n[file jail: what runs later, secrets in odd places, special files]");
  {
    const J = await import("../../server/file-jail.js");
    const get = (p, method = "GET", signal) => fetch(`${BASE}/api/file?path=${encodeURIComponent(p)}`, { method, headers: authHeaders(), signal });
    const post = (p, content) => fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: p, content }) });
    const pin = (value) => fetch(`${BASE}/api/sessions/vimmer/artifacts`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ type: "file", value }) });
    const errOf = async (r) => (await r.json().catch(() => ({}))).error || "";
    const put = (rel, body = "x\n") => { mkdirSync(dirname(join(WS, rel)), { recursive: true }); writeFileSync(join(WS, rel), body); };
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "vimmer", launchCommand: "shell" }) });

    // (1) git config, agent hooks: never written through the file API.
    for (const rel of ["sub/.git/config", "sub/.GIT/hooks/pre-commit", "deep/a/.git/info/attributes", ".claude/settings.json", ".claude/settings.local.json", ".claude/hooks/on-stop.sh"]) {
      put(rel, "orig\n");
      const r = await post(rel, "[core]\n\tfsmonitor = \"touch pwned; false\"\n");
      const e = await errOf(r);
      ok(r.status === 403 && (/\.git\//i.test(rel) ? /git/i.test(e) : /agent/i.test(e)) && readFileSync(join(WS, rel), "utf-8") === "orig\n", `write ${rel} → 403 naming the class (${r.status}: ${e})`);
    }
    for (const rel of [".claude/notes.md", ".envrc", "package.json", "src/gitlike.git.md"]) {
      put(rel, "orig\n");
      ok((await post(rel, "edited\n")).status === 200, `write ${rel} → 200 (editing the workspace is the product)`);
    }
    ok((await get(".claude/settings.json")).status === 200, "….claude/settings.json still reads");
    // (round 5, 3) MCP servers, other agents' settings: run commands later → never written.
    for (const rel of [".mcp.json", "sub/deep/.mcp.json", ".claude.json", "proj/.claude.json", ".cursor/mcp.json", ".codex/config.toml"]) {
      put(rel, "orig\n");
      const r = await post(rel, "{\"mcpServers\":{\"x\":{\"command\":\"touch\"}}}\n");
      const e = await errOf(r);
      ok(r.status === 403 && /agent|tool configuration/i.test(e) && readFileSync(join(WS, rel), "utf-8") === "orig\n", `write ${rel} → 403 naming the class (${r.status}: ${e})`);
      ok((await get(rel)).status === 200, `…${rel} still reads`);
    }
    for (const rel of [".claude/commands/x.md", ".vscode/tasks.json", "Makefile", ".gitattributes"]) {
      put(rel, "orig\n");
      ok((await post(rel, "edited\n")).status === 200, `write ${rel} → 200 (the documented line: editing the workspace is the product)`);
    }
    // (round 5, 2) a hard link to Hadron's own records is refused like the records.
    for (const target of [join(".hadron", "config.json"), join(".hadron", "agents", "vimmer.json")]) {
      const link = `link-${target.split("/").pop()}`;
      rmSync(join(WS, link), { force: true });
      linkSync(join(WS, target), join(WS, link));
      const r = await get(link);
      const e = await errOf(r);
      ok(r.status === 403 && /\.hadron/.test(e), `a hard link in the workspace to ${target} → 403 (${r.status}: ${e})`);
      ok((await get(link, "HEAD")).status === 403, `…HEAD too`);
      rmSync(join(WS, link), { force: true });
    }

    // (2) browser profiles, keychains, ~/snap: a hard deny wherever they are.
    for (const rel of ["chrome-profile/Default/Preferences", "work/Cookies", "work/COOKIES", "work/Login Data", "b/Google/Chrome/Default/History", "login.keychain-db", "ff/firefox/Profiles/x.default/key4.db", "u/User Data/Default/Web Data"]) {
      put(rel);
      const r = await get(rel);
      ok(r.status === 403 && /browser profile|keychain|secret/i.test(await errOf(r)), `read ${rel} → 403 secret store (${r.status})`);
    }
    put("work/cookies.js");
    ok((await get("work/cookies.js")).status === 200, "work/cookies.js (a source file) → 200");
    mkdirSync(join(CRED, "snap", "app"), { recursive: true }); writeFileSync(join(CRED, "snap", "app", "notes.txt"), "x\n");
    mkdirSync(join(CRED, "chrome-profile", "Default"), { recursive: true }); writeFileSync(join(CRED, "chrome-profile", "Default", "Cookies"), "x\n");
    for (const p of [join(CRED, "snap", "app", "notes.txt"), join(CRED, "chrome-profile", "Default", "Cookies"), join(WS, "work", "Cookies")]) {
      const r = await pin(p);
      ok(r.status === 400, `pin ${p.slice(CRED.length)} → 400 (${r.status})`);
    }
    {
      const H = mkdtempSync(join(tmpdir(), "hadron-jailhome-"));
      const X = mkdtempSync(join(tmpdir(), "hadron-jailws-"));
      mkdirSync(join(H, "Library", "Keychains"), { recursive: true }); writeFileSync(join(H, "Library", "Keychains", "login.db"), "x");
      const env = { HADRON_CREDENTIAL_HOME: H, HADRON_HOME: mkdtempSync(join(tmpdir(), "hadron-jailhh-")) };
      const reason = (v) => (v.ok ? "ok" : v.reason);
      let v = J.judge(join(H, "Library", "Keychains", "login.db"), { mode: "read", workspace: X, agents: () => [], env, platform: "darwin" });
      ok(reason(v) === "secret", `darwin: ~/Library/… → secret (${reason(v)})`);
      v = J.judge(join(H, "library", "keychains", "login.db"), { mode: "read", workspace: X, agents: () => [], env, platform: "darwin" });
      ok(reason(v) === "secret", `darwin: ~/library/… (any case) → secret (${reason(v)})`);
      ok(J.pinVerdict(join(H, "Library", "Keychains", "login.db"), { workspace: X, env, platform: "darwin" }) !== null, "darwin: ~/Library/… cannot be pinned");
      // (2) HADRON_PIN_HOME=0 and a HOME that is no folder to open
      ok(J.outsideRoot(join(H, "notes.txt"), undefined, { env }) === null, "home rule on: ~/notes.txt is in an allowed root");
      ok(J.outsideRoot(join(H, "notes.txt"), undefined, { env: { ...env, HADRON_PIN_HOME: "0" } }) === "root", "HADRON_PIN_HOME=0: ~/notes.txt is in no allowed root");
      ok(J.outsideRoot("/opt/x/y.txt", undefined, { env: { HADRON_CREDENTIAL_HOME: "/" } }) === "root", "HOME=/ → no home root (/opt/x/y.txt stays closed)");
      ok(J.outsideRoot("/opt/x/y.txt", undefined, { env: { HADRON_CREDENTIAL_HOME: "rel/home" } }) === "root", "a relative HOME → no home root");
      ok(typeof J.homeRule === "function" && J.homeRule({ ...env, HADRON_PIN_HOME: "0" }).on === false && J.homeRule(env).on === true && J.homeRule({ HADRON_CREDENTIAL_HOME: "/" }).on === false, "homeRule reports the rule in force");
      // (7) HADRON_PIN_ROOTS entries at or above home, or in a system folder, are bad
      mkdirSync(join(H, "pins"), { recursive: true });
      const pr = J.pinRoots({ ...env, HADRON_PIN_ROOTS: [H, dirname(H), "/etc/ssl", "/", "rel/x", join(H, "pins")].join(":") });
      ok(pr.bad.length === 5 && pr.roots.length === 1 && pr.roots[0] === realpathSync(join(H, "pins")), `pin roots: home, above home, /etc/ssl, /, relative → bad; a folder below home → used (${pr.bad.length} bad, ${pr.roots.length} used)`);
      // (8) workspace == home: credential stores and shell startup files
      const env8 = { HADRON_CREDENTIAL_HOME: X, HADRON_HOME: env.HADRON_HOME };
      for (const rel of [".git-credentials", ".config/gh/hosts.yml", ".docker/config.json", ".kube/config", ".npmrc", ".pypirc", ".aws/credentials", ".gnupg/pubring.kbx", ".netrc"]) {
        mkdirSync(dirname(join(X, rel)), { recursive: true }); writeFileSync(join(X, rel), "x");
        v = J.judge(join(X, rel), { mode: "read", workspace: X, agents: () => [], env: env8 });
        ok(reason(v) === "credential", `workspace == home: read ~/${rel} → credential (${reason(v)})`);
      }
      for (const rel of [".bashrc", ".bash_profile", ".profile", ".zshrc", ".zshenv", ".zprofile", ".config/fish/config.fish"]) {
        mkdirSync(dirname(join(X, rel)), { recursive: true }); writeFileSync(join(X, rel), "x");
        v = J.judge(join(X, rel), { mode: "write", workspace: X, agents: () => [], env: env8 });
        ok(reason(v) === "startup", `workspace == home: write ~/${rel} → startup (${reason(v)})`);
      }
      ok(reason(J.judge(join(X, ".bashrc"), { mode: "read", workspace: X, agents: () => [], env: env8 })) === "ok", "…~/.bashrc still reads");
      for (const rel of [".gitconfig", ".config/git/config", ".config/git/attributes", ".claude.json"]) {
        mkdirSync(dirname(join(X, rel)), { recursive: true }); writeFileSync(join(X, rel), "x");
        v = J.judge(join(X, rel), { mode: "write", workspace: X, agents: () => [], env: env8 });
        ok(reason(v) === "agent-config", `workspace == home: write ~/${rel} → agent-config (${reason(v)})`);
        ok(reason(J.judge(join(X, rel), { mode: "read", workspace: X, agents: () => [], env: env8 })) === "ok", `…~/${rel} still reads`);
      }
      mkdirSync(join(X, "proj"), { recursive: true }); writeFileSync(join(X, "proj", ".gitconfig"), "x");
      ok(reason(J.judge(join(X, "proj", ".gitconfig"), { mode: "write", workspace: X, agents: () => [], env: env8 })) === "ok", "…a .gitconfig in a project folder is a file like any other");
      mkdirSync(join(X, "proj"), { recursive: true }); writeFileSync(join(X, "proj", ".bashrc"), "x"); writeFileSync(join(X, ".env"), "A=1\n");
      ok(reason(J.judge(join(X, "proj", ".bashrc"), { mode: "write", workspace: X, agents: () => [], env: env8 })) === "ok", "…a .bashrc in a project folder is a file like any other");
      ok(reason(J.judge(join(X, ".env"), { mode: "write", workspace: X, agents: () => [], env: env8 })) === "ok" && reason(J.judge(join(X, ".env"), { mode: "read", workspace: X, agents: () => [], env: env8 })) === "ok", "….env reads and writes");
      // (9) an agent's RECORDED cwd outside the workspace: read + write inside it,
      // the deny lists first; never `/`, home or above, a system folder.
      const R = mkdtempSync(join(tmpdir(), "hadron-jailrec-"));
      mkdirSync(join(R, ".git"), { recursive: true }); writeFileSync(join(R, ".git", "config"), "x"); writeFileSync(join(R, "a.md"), "x");
      const ag = (rec, cwd = rec) => () => [{ cwd, recordedCwd: rec, pins: [], written: () => [] }];
      ok(reason(J.judge(join(R, "a.md"), { mode: "write", workspace: X, agents: ag(R), env })) === "ok", "recorded cwd outside the workspace: write inside it → ok");
      ok(reason(J.judge(join(R, ".git", "config"), { mode: "write", workspace: X, agents: ag(R), env })) === "git", "….git/config inside it → git");
      ok(reason(J.judge(join(R, "a.md"), { mode: "write", workspace: X, agents: ag(null, R), env })) === "readonly", "a LIVE cwd outside the workspace stays read-only");
      writeFileSync(join(H, "h.md"), "x");
      ok(reason(J.judge(join(H, "h.md"), { mode: "write", workspace: X, agents: ag(H), env })) === "readonly", "a recorded cwd of home grants no write");
      ok(reason(J.judge(join(H, "h.md"), { mode: "write", workspace: X, agents: ag("/"), env })) === "readonly", "a recorded cwd of / grants no write");
      ok(reason(J.judge("/etc/hostname", { mode: "write", workspace: X, agents: ag("/etc"), env })) !== "ok", "a recorded cwd of /etc grants nothing");
      for (const d of [H, X, R, env.HADRON_HOME]) rmSync(d, { recursive: true, force: true });
    }

    // (3) special files: a FIFO never wedges the server; a file over 20 MB → 413.
    const fifo = join(WS, "pipe.md");
    execFileSync("mkfifo", [fifo]);
    const t0 = Date.now();
    const [fr, hr] = await Promise.all([
      get("pipe.md", "GET", AbortSignal.timeout(3000)).then((r) => r.status, () => "timeout"),
      new Promise((res) => setTimeout(res, 300)).then(() => fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2500) })).then((r) => r.status, () => "timeout"),
    ]);
    ok(typeof fr === "number" && fr >= 400 && fr < 500 && Date.now() - t0 < 2500, `GET of a FIFO → quick 4xx (${fr}, ${Date.now() - t0} ms)`);
    ok(hr === 200, `/api/health answers while it is asked (${hr})`);
    const hd = await get("pipe.md", "HEAD", AbortSignal.timeout(3000)).then((r) => r.status, () => "timeout");
    ok(typeof hd === "number" && hd >= 400 && hd < 500, `HEAD of a FIFO → 4xx (${hd})`);
    // unwedge a server that blocked on it (the pre-fix code), then drop it
    try { const fd = openSync(fifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK); closeSync(fd); } catch {}
    unlinkSync(fifo);
    writeFileSync(join(WS, "big.md"), Buffer.alloc(21 * 1024 * 1024, 0x61));
    {
      const r = await get("big.md");
      const j = await r.json().catch(() => ({}));
      ok(r.status === 413 && j.size === 21 * 1024 * 1024, `a 21 MB file → 413 with its size (${r.status}, ${j.size})`);
      unlinkSync(join(WS, "big.md"));
    }

    // (6) .hadron is closed to reads, except the pasted images under uploads/.
    for (const rel of [".hadron/agents/vimmer.json", ".hadron/server.log", ".hadron/config.json"]) {
      const r = await get(rel);
      ok(r.status === 403 && /\.hadron/.test(await errOf(r)), `read ${rel} → 403 (${r.status})`);
    }
    put(".hadron/uploads/vimmer/p.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    ok((await get(".hadron/uploads/vimmer/p.png")).status === 200, ".hadron/uploads/<agent>/p.png (a pasted image) → 200");
    ok((await post(".hadron/uploads/vimmer/p.png", "x")).status === 403, "…but never written");
    put("sub/.git-credentials");
    ok((await get("sub/.git-credentials")).status === 403, "a .git-credentials anywhere → 403");

    // (4) the editor: vim gets the file as an argument, nothing is typed.
    const tmuxEnv = { ...process.env, TMUX: "" };
    const vimSess = (n) => `hadron-${WS.split("/").pop()}-vimmer-${n}`;
    const paneCmd = (n) => { try { return execFileSync("tmux", ["-S", SOCK, "list-panes", "-t", vimSess(n), "-F", "#{pane_current_command}"], { env: tmuxEnv, encoding: "utf-8" }).trim(); } catch { return null; } };
    const evil = "+!touch pwned-vim";
    writeFileSync(join(WS, evil), "vim-sees-this\n");
    const { default: WebSocket } = await import("ws");
    const wsv = new WebSocket(`ws://127.0.0.1:${PORT}/ws?session=vimmer&shell=vim-101&file=${encodeURIComponent(evil)}&token=${TOKEN}`, { headers: { Origin: ORIGIN } });
    await new Promise((res) => { wsv.once("open", res); wsv.once("error", res); setTimeout(res, 3000); });
    let cmd = null;
    // The pane runs `sh -c 'while :; do vim -n -- "$1"; done'`: tmux names the
    // foreground group's leader (sh); the screen shows vim's buffer.
    for (let i = 0; i < 30 && cmd !== "vim" && cmd !== "sh"; i++) { await new Promise((res) => setTimeout(res, 200)); cmd = paneCmd("vim-101"); }
    await new Promise((res) => setTimeout(res, 600));
    let screen = "";
    try { screen = execFileSync("tmux", ["-S", SOCK, "capture-pane", "-p", "-t", vimSess("vim-101")], { env: tmuxEnv, encoding: "utf-8" }); } catch {}
    ok((cmd === "vim" || cmd === "sh") && screen.includes("vim-sees-this"), `a file named "${evil}" opens in vim as a file (${cmd}; ${screen.includes("vim-sees-this")})`);
    ok(!existsSync(join(WS, "pwned-vim")), "…and runs nothing");
    wsv.close();
    const ctl = "ctl\x15x.md";
    writeFileSync(join(WS, ctl), "x\n");
    const up = (file, n) => rawUpgrade(`/ws?session=vimmer&shell=vim-${n}&file=${encodeURIComponent(file)}&token=${TOKEN}`, { Origin: ORIGIN });
    ok((await up(ctl, 102)) === 400 && paneCmd("vim-102") === null, "an editor for a name with Ctrl-U → upgrade 400, no tmux session");
    ok((await up("a\u0085b.md", 103)) === 400, "…a C1 control → 400");
    writeFileSync(join(OUT, "doc.md"), "x\n");
    ok((await up(join(OUT, "doc.md"), 104)) === 403 && paneCmd("vim-104") === null, "an editor for a file outside the jail → 403");
    ok((await up("no-such-file.md", 105)) === 404, "an editor for a missing file → 404");
    ok((await pin("ctl\x0fx.md")).status === 400, "pinning a name with Ctrl-O → 400");
    ok((await pin("del\x7fx.md")).status === 400, "pinning a name with DEL → 400");
    await fetch(`${BASE}/api/sessions/vimmer?force=true`, { method: "DELETE", headers: authHeaders() });
  }

  console.log("\n[the cookie rotates on restart]");
  {
    const fp = "/api/file?path=notes.txt";
    const oldCv = CV;
    ok((await rawGet(fp, { Cookie: `hadron_token_${PORT}=${oldCv}` })).status === 200, "before the restart the cookie reads a file");
    server.kill("SIGKILL");
    await new Promise((res) => server.once("exit", res));
    startServer();
    await waitForServer();
    let r = await rawGet(fp, { Cookie: `hadron_token_${PORT}=${oldCv}` });
    ok(r.status === 401, `after the restart the old cookie → 401 on GET /api/file (${r.status})`);
    r = await rawGet(fp, { "x-hadron-token": TOKEN, Cookie: `hadron_token_${PORT}=${oldCv}` });
    CV = cookieIn(r);
    ok(r.status === 200 && /^[0-9a-f]{64}$/.test(CV) && CV !== oldCv, "one header-token GET → 200 + Set-Cookie with a new value");
    r = await rawGet(fp, { Cookie: `hadron_token_${PORT}=${CV}` });
    ok(r.status === 200, `then a cookie GET → 200 (${r.status})`);
  }

  // (9) An agent whose RECORDED folder is outside the workspace reads and
  // writes inside it; the pane's live folder outside the workspace stays
  // read-only. The record is seeded on disk before a restart (agents are
  // never created outside the workspace over HTTP).
  console.log("\n[an agent's recorded folder outside the workspace]");
  {
    const REC = join(OUT, "rec"), LIVE = join(OUT, "live");
    mkdirSync(join(REC, ".git"), { recursive: true }); mkdirSync(LIVE, { recursive: true });
    writeFileSync(join(REC, "a.md"), "orig\n"); writeFileSync(join(REC, ".git", "config"), "orig\n"); writeFileSync(join(LIVE, "b.md"), "orig\n");
    writeFileSync(join(WS, ".hadron", "agents", "outsider.json"), JSON.stringify({ id: "outsider", name: "outsider", group: "Workers", artifacts: [], relatedAgents: [], notes: "", cwd: REC, launchCommand: "shell" }));
    server.kill("SIGKILL");
    await new Promise((res) => server.once("exit", res));
    startServer();
    await waitForServer();
    const post = (p, content) => fetch(`${BASE}/api/file`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ path: p, content }) });
    let r = await post(join(REC, "a.md"), "edited\n");
    ok(r.status === 200 && readFileSync(join(REC, "a.md"), "utf-8") === "edited\n", `write inside the recorded folder → 200 (${r.status})`);
    r = await post(join(REC, ".git", "config"), "[core]\n\tfsmonitor = x\n");
    ok(r.status === 403 && readFileSync(join(REC, ".git", "config"), "utf-8") === "orig\n", `…its .git/config → 403 (${r.status})`);
    // Move the pane to another outside folder: its live cwd, not its record.
    const sess = `hadron-${WS.split("/").pop()}-outsider`;
    const tmuxEnv = { ...process.env, TMUX: "" };
    let live = false;
    for (let i = 0; i < 50 && !live; i++) {
      if (i % 10 === 0) try { execFileSync("tmux", ["-S", SOCK, "send-keys", "-t", sess, `cd ${LIVE}`, "Enter"], { env: tmuxEnv, stdio: "ignore" }); } catch {}
      await new Promise((res) => setTimeout(res, 200));
      const list = await (await fetch(`${BASE}/api/sessions`, { headers: authHeaders() })).json();
      const a = (Array.isArray(list) ? list : list.sessions || []).find((x) => x.id === "outsider");
      live = !!(a && a.cwd && realpathSync(a.cwd) === realpathSync(LIVE));
    }
    ok(live, "the pane's live folder moved to another outside folder");
    r = await post(join(LIVE, "b.md"), "edited\n");
    ok(r.status === 403 && readFileSync(join(LIVE, "b.md"), "utf-8") === "orig\n", `write in the live-only folder → 403 (${r.status})`);
    ok((await rawGet(`/api/file?path=${encodeURIComponent(join(LIVE, "b.md"))}`, { "x-hadron-token": TOKEN })).status === 200, "…which still reads");
    r = await post(join(REC, "a.md"), "again\n");
    ok(r.status === 200, `the recorded folder stays writable after the pane moved (${r.status})`);

    // (round 5, 1) The recorded folder is the record's spawnCwd. A record from
    // before the field takes its saved cwd once (the migration), logged.
    const rec0 = JSON.parse(readFileSync(join(WS, ".hadron", "agents", "outsider.json"), "utf-8"));
    ok(rec0.spawnCwd === REC, `migration: the record without spawnCwd took its saved cwd as spawnCwd (${rec0.spawnCwd})`);
    ok(/outsider: .*rec taken as its recorded folder/.test(serverOut), "migration: one log line names the folder as taken as its recorded folder");
    const restart = async () => {
      server.kill("SIGKILL");
      await new Promise((res) => server.once("exit", res));
      startServer();
      await waitForServer();
    };
    const waitCwd = async (id, dir, send) => {
      const sessN = `hadron-${WS.split("/").pop()}-${id}`;
      for (let i = 0; i < 60; i++) {
        if (send && i % 10 === 0) try { execFileSync("tmux", ["-S", SOCK, "send-keys", "-t", sessN, `cd ${dir}`, "Enter"], { env: tmuxEnv, stdio: "ignore" }); } catch {}
        await new Promise((res) => setTimeout(res, 200));
        const list = await (await fetch(`${BASE}/api/sessions`, { headers: authHeaders() })).json();
        const a = (Array.isArray(list) ? list : list.sessions || []).find((x) => x.id === id);
        if (a && a.cwd && realpathSync(a.cwd) === realpathSync(dir)) return true;
      }
      return false;
    };
    const persistLive = async (id) => { // any record save writes the pane's live cwd
      await fetch(`${BASE}/api/sessions/${id}`, { method: "PATCH", headers: authHeaders(), body: JSON.stringify({ pinned: true }) });
      await fetch(`${BASE}/api/sessions/${id}`, { method: "PATCH", headers: authHeaders(), body: JSON.stringify({ pinned: false }) });
    };
    // the pane is in LIVE now and the record saved that cwd: a restart keeps REC.
    await persistLive("outsider");
    ok(realpathSync(JSON.parse(readFileSync(join(WS, ".hadron", "agents", "outsider.json"), "utf-8")).cwd) === realpathSync(LIVE), "the record's saved cwd is the pane's live folder");
    await restart();
    ok(await waitCwd("outsider", LIVE, false), "after a restart the pane is still in the live folder");
    r = await post(join(LIVE, "b.md"), "edited\n");
    ok(r.status === 403, `after a restart the pane's last live folder is still read-only (${r.status})`);
    r = await post(join(REC, "a.md"), "after-restart\n");
    ok(r.status === 200, `after a restart the recorded folder is still writable (${r.status})`);
    ok(!/outsider: .*taken as its recorded folder/.test(serverOut.slice(serverOut.lastIndexOf("Workspace:"))), "the migration ran once (no line on the second boot)");

    // The reviewer's case: an agent made in the workspace, its pane cd'ed outside, a restart.
    const ROAM = join(OUT, "roam");
    mkdirSync(ROAM, { recursive: true }); writeFileSync(join(ROAM, "c.md"), "orig\n");
    await fetch(`${BASE}/api/sessions`, { method: "POST", headers: authHeaders(), body: JSON.stringify({ name: "roamer", launchCommand: "shell" }) });
    ok(await waitCwd("roamer", ROAM, true), "a workspace agent's pane cd'ed to an outside folder");
    ok((await post(join(ROAM, "c.md"), "edited\n")).status === 403, "…writing there → 403 before a restart");
    await persistLive("roamer");
    await restart();
    r = await post(join(ROAM, "c.md"), "edited\n");
    ok(r.status === 403 && readFileSync(join(ROAM, "c.md"), "utf-8") === "orig\n", `…and still 403 after a restart (${r.status})`);
    const recR = JSON.parse(readFileSync(join(WS, ".hadron", "agents", "roamer.json"), "utf-8"));
    ok(recR.spawnCwd && realpathSync(recR.spawnCwd) === realpathSync(WS), `…its spawnCwd is the workspace it was made in (${recR.spawnCwd})`);

    // A record with spawnCwd outside the workspace, its cwd elsewhere.
    const SP = join(OUT, "sp"), EL = join(OUT, "el");
    mkdirSync(SP, { recursive: true }); mkdirSync(EL, { recursive: true });
    writeFileSync(join(SP, "d.md"), "orig\n"); writeFileSync(join(EL, "e.md"), "orig\n");
    const seed = (id, extra) => writeFileSync(join(WS, ".hadron", "agents", `${id}.json`), JSON.stringify({ id, name: id, group: "Workers", artifacts: [], relatedAgents: [], notes: "", launchCommand: "shell", ...extra }));
    seed("spawner", { spawnCwd: SP, cwd: EL });
    // hand-edited spawnCwd of /, HOME, a system folder; and malformed shapes
    seed("rootish", { spawnCwd: "/", cwd: "/" });
    seed("homeish", { spawnCwd: CRED, cwd: CRED });
    seed("etcish", { spawnCwd: "/etc", cwd: "/etc" });
    seed("badshape", { spawnCwd: "rel/dir", cwd: SP });
    writeFileSync(join(CRED, "h.md"), "orig\n");
    await restart();
    r = await post(join(SP, "d.md"), "edited\n");
    ok(r.status === 200, `spawnCwd outside the workspace → write inside it 200 (${r.status})`);
    ok((await post(join(EL, "e.md"), "edited\n")).status === 403, "…its saved cwd elsewhere → 403");
    ok(await waitCwd("spawner", EL, true), "…its pane is in the other folder");
    await persistLive("spawner");
    await restart();
    ok((await post(join(SP, "d.md"), "again\n")).status === 200, "…after a restart with the pane elsewhere, spawnCwd still 200");
    ok((await post(join(EL, "e.md"), "again\n")).status === 403, "…and the pane's folder still 403");
    ok((await post(join(CRED, "h.md"), "edited\n")).status === 403, "a hand-edited spawnCwd of HOME grants no write");
    ok((await post(join(SP, "d.md"), "x\n")).status === 200 && JSON.parse(readFileSync(join(WS, ".hadron", "agents", "badshape.json"), "utf-8")).spawnCwd === "rel/dir", "a malformed spawnCwd grants nothing and is not replaced by the saved cwd");
    const doc = await (await fetch(`${BASE}/api/doctor`, { headers: authHeaders() })).json();
    const ng = doc.pinRoots?.recordedNoGrant || [];
    ok(["rootish", "homeish", "etcish"].every((id) => ng.includes(id)), `doctor lists the agents whose recorded folder grants nothing (${JSON.stringify(ng)})`);
    for (const id of ["rootish", "homeish", "etcish", "badshape", "spawner", "roamer", "outsider"]) await fetch(`${BASE}/api/sessions/${id}`, { method: "DELETE", headers: authHeaders() }).catch(() => {});
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(() => {
    if (server) try { server.kill("SIGKILL"); } catch {}
    if (fakeMarimoPid) try { process.kill(fakeMarimoPid); } catch {}
    killTmux();
    try { rmSync(WS, { recursive: true, force: true }); rmSync(OUT, { recursive: true, force: true }); rmSync(CRED, { recursive: true, force: true }); } catch {}
    process.exit(failed === 0 ? 0 : 1);
  });
