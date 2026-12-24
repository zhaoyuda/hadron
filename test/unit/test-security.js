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
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync, chmodSync, statSync, lstatSync, symlinkSync, readdirSync } from "fs";
import { createServer as netServer } from "net";
import { request as httpRequest } from "http";
import { tmpdir, networkInterfaces } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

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
let server, TOKEN;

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
const SOCK = join(WS, "tmux.sock");
function killTmux(sock = SOCK) {
  try { execFileSync("tmux", ["-S", sock, "kill-server"], { env: { ...process.env, TMUX: "" }, stdio: "ignore" }); } catch {}
}
// A raw HTTP request (fetch may not send an arbitrary Host header).
function rawGet(path, headers = {}, port = PORT) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}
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

async function main() {
  server = spawn("node", [join(__dirname, "..", "..", "server", "index.js"), WS], {
    env: { ...process.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1", TMUX: "", HADRON_TMUX_SOCKET: SOCK },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stderr.on("data", (d) => process.env.DEBUG && console.error(`[server] ${d}`));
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
    ok(r.status === 200, "GET / on an allowed Host → 200");
    ok(cookie.startsWith(`hadron_token_${PORT}=${TOKEN};`) && /;\s*HttpOnly/i.test(cookie) && /;\s*SameSite=Strict/i.test(cookie) && /;\s*Path=\//.test(cookie) && !/Secure/i.test(cookie),
      "GET / sets hadron_token_<port>: HttpOnly; SameSite=Strict; Path=/ (no Secure over http)");
    r = await rawGet("/", { Host: `localhost:${PORT}`, "X-Forwarded-Proto": "https" });
    ok([].concat(r.headers["set-cookie"] || []).some((c) => /;\s*Secure/i.test(c)), "behind an https proxy the cookie is Secure");
    const ck = `other=1; hadron_token_${PORT}=${TOKEN}`;
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`);
    ok(r.status === 401, `GET /api/file without token → 401 (${r.status})`);
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { "x-hadron-token": TOKEN });
    ok(r.status === 200 && r.body === "top secret\n", "GET /api/file with the header → 200");
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { Cookie: ck });
    ok(r.status === 200 && r.body === "top secret\n", "GET /api/file with the session cookie → 200");
    r = await rawGet(`/api/file?path=${encodeURIComponent(secretFile)}`, { Cookie: `hadron_token_${PORT + 7}=${TOKEN}` });
    ok(r.status === 401, "another port's cookie name is not this instance's cookie (401)");
    const hd = await fetch(`${BASE}/api/file?path=${encodeURIComponent(secretFile)}`, { method: "HEAD" });
    ok(hd.status === 401, `HEAD /api/file without token → 401 (${hd.status})`);
    const hd2 = await fetch(`${BASE}/api/file?path=${encodeURIComponent(secretFile)}`, { method: "HEAD", headers: { Cookie: ck } });
    ok(hd2.status === 200 && hd2.headers.get("x-file-mtime"), "HEAD /api/file with the cookie → 200 + X-File-Mtime");
    // The cookie authenticates reads only: a mutating request needs the token itself.
    const w = await fetch(`${BASE}/api/file`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: ck }, body: JSON.stringify({ path: secretFile, content: "x" }) });
    ok(w.status === 401 && readFileSync(secretFile, "utf-8") === "top secret\n", `POST /api/file with only the cookie → 401, file untouched (${w.status})`);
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
      r = await fetch(`${BASE}/jupyter-proxy/${bp}/api`, { headers: { Cookie: `hadron_token_${PORT}=${TOKEN}` } });
      ok(r.status === 404, `jupyter-proxy (cookie) to that port → 404 (${r.status})`);
      r = await fetch(`${BASE}/jupyter-proxy/${bp}/api`, { method: "POST", headers: { Origin: ORIGIN, "x-hadron-token": TOKEN }, body: "{}" });
      ok(r.status === 404, `jupyter-proxy POST to that port → 404 (${r.status})`);
      const u1 = await rawUpgrade(`/marimo-proxy/${bp}/ws?token=${TOKEN}`, { Origin: ORIGIN });
      ok(u1 === 404, `marimo WS upgrade to that port → 404 (${u1})`);
      const u2 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Origin: ORIGIN });
      ok(u2 === 401, `jupyter WS upgrade without token → 401 (${u2})`);
      const u3 = await rawUpgrade(`/jupyter-proxy/${bp}/api/kernels/x/channels`, { Origin: ORIGIN, Cookie: `hadron_token_${PORT}=${TOKEN}` });
      ok(u3 === 404, `jupyter WS upgrade (cookie) to that port → 404 (${u3})`);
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
      const RWS = mkdtempSync(join(tmpdir(), "hadron-rtest-"));
      const rsrv = spawn("node", [join(__dirname, "..", "..", "server", "index.js"), RWS], {
        env: { ...process.env, PORT: String(RPORT), HADRON_HOST: "0.0.0.0", TMUX: "", HADRON_TMUX_SOCKET: join(RWS, "tmux.sock") },
        stdio: ["ignore", "pipe", "pipe"],
      });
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
    const r = await fetch(`${BASE}/api/sessions`);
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

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(() => {
    if (server) try { server.kill("SIGKILL"); } catch {}
    killTmux();
    try { rmSync(WS, { recursive: true, force: true }); } catch {}
    process.exit(failed === 0 ? 0 : 1);
  });
