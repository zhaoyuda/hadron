/**
 * Shared harness for Hadron end-to-end module tests.
 *
 * bootWorkspace() scaffolds a throwaway workspace (with the sample agent),
 * starts a real server on a free loopback port, and waits until it answers.
 * Script checks hit the returned baseUrl directly; browser checks (Playwright)
 * drive the same instance. Call stop() to kill the server + its tmux sessions
 * and remove the temp dir.
 *
 * This is convention, not a framework: each e2e/m*.js file is a plain node
 * script that boots a workspace, asserts, and exits non-zero on failure.
 */
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(dirname(__dirname));
export const SCREENSHOT_DIR = join(__dirname, "screenshots");

export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
    s.on("error", rej);
  });
}

// `seed(ws)` runs after the workspace scaffold and before the server boots —
// for records that must already be on disk at load time (an agent whose
// timestamps are days old, say). Boot never autostarts agents, so a seeded
// agent gets a plain shell pane.
// `landing` is the workspace's landing tab (.hadron/config.json `landing`).
// The product default is "chat"; the modules here were written against the
// terminal-first layout (they type into Primary, time its paint, dwell on it
// for the ack), so the harness pins "terminal" unless a module asks for
// "chat" or `null` (no key: the server's default — M32 proves it is chat).
// `privateTmux: true` boots the server on its own tmux server
// (HADRON_TMUX_SOCKET=<ws>/tmux.sock, TMUX unset) — stop() then kills that
// server and nothing on the shared one; `tmuxSocket` is its path (null
// otherwise). `restart({ signal })` stops the server with SIGTERM (default) or
// SIGKILL, waits for the exit and starts it again on the same port and
// workspace; the tmux sessions live on, as in a real restart.
// HADRON_E2E_PRIVATE_TMUX=1 makes privateTmux the default — for a module that
// only reaches tmux through the server (no direct `tmux` calls of its own).
export async function bootWorkspace({ name = "e2e", seed, landing = "terminal", privateTmux = process.env.HADRON_E2E_PRIVATE_TMUX === "1", env: extraEnv = {} } = {}) {
  const ws = mkdtempSync(join(tmpdir(), "hadron-e2e-"));
  execFileSync("node", [join(REPO, "scripts", "setup-workspace.js"), ws, "--name", name], { stdio: "ignore" });
  if (landing !== null) {
    const cfgPath = join(ws, ".hadron", "config.json");
    writeFileSync(cfgPath, JSON.stringify({ ...JSON.parse(readFileSync(cfgPath, "utf-8")), landing }, null, 2) + "\n");
  }
  if (seed) await seed(ws);

  const port = await freePort();
  const tmuxSocket = privateTmux ? join(ws, "tmux.sock") : null;
  const home = process.env.HADRON_HOME || mkdtempSync(join(tmpdir(), "hadron-home-"));
  const baseUrl = `http://127.0.0.1:${port}`;
  let proc = null;
  async function start() {
    proc = spawn("node", [join(REPO, "server", "index.js"), ws], {
      env: { ...process.env, PORT: String(port), HADRON_HOST: "127.0.0.1", HADRON_HOME: home, ...(tmuxSocket ? { TMUX: "", HADRON_TMUX_SOCKET: tmuxSocket } : {}), ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stderr.on("data", (d) => process.env.DEBUG && console.error(`[server] ${d}`));
    proc.stdout.on("data", (d) => process.env.DEBUG && console.error(`[server] ${d}`));
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`${baseUrl}/api/sessions`); if (r.ok) { ready = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!ready) { try { proc.kill("SIGKILL"); } catch {} throw new Error("e2e server did not start"); }
  }
  await start();

  const token = readFileSync(join(ws, ".hadron", "token"), "utf-8").trim();
  const wsName = ws.split("/").pop();

  // Stop the server (and, with downMs, keep it down that long) then start it again.
  async function restart({ signal = "SIGTERM", downMs = 0 } = {}) {
    const old = proc;
    const exited = new Promise((r) => { if (old.exitCode !== null || old.signalCode !== null) r(); else old.once("exit", r); });
    try { old.kill(signal); } catch {}
    await exited;
    if (downMs) await new Promise((r) => setTimeout(r, downMs));
    await start();
  }

  function stop() {
    try { proc.kill("SIGKILL"); } catch {}
    if (tmuxSocket) {
      try { execFileSync("tmux", ["-S", tmuxSocket, "kill-server"], { stdio: "ignore", env: { ...process.env, TMUX: "" } }); } catch {}
      try { rmSync(ws, { recursive: true, force: true }); } catch {}
      return;
    }
    try {
      const names = execFileSync("tmux", ["ls", "-F", "#{session_name}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] })
        .trim().split("\n").filter((n) => n.includes(`hadron-${wsName}`));
      for (const n of names) try { execFileSync("tmux", ["kill-session", "-t", n]); } catch {}
    } catch {}
    try { rmSync(ws, { recursive: true, force: true }); } catch {}
  }

  return { baseUrl, token, ws, wsName, get proc() { return proc; }, tmuxSocket, restart, stop };
}

// Server is loopback-bound with no Origin (node fetch sends none), so token alone gates.
export function authHeaders(token, extra = {}) {
  return { "Content-Type": "application/json", "x-hadron-token": token, ...extra };
}

export function screenshotDir() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  return SCREENSHOT_DIR;
}

export function reporter(title) {
  if (title) console.log(`\n# ${title}`);
  let passed = 0, failed = 0;
  return {
    ok(cond, msg) {
      if (cond) { passed++; console.log(`  ✓ ${msg}`); }
      else { failed++; console.error(`  ✗ ${msg}`); }
    },
    fail(msg) { failed++; console.error(`  ✗ ${msg}`); },
    finish() {
      console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} passed, ${failed} failed`);
      return failed === 0;
    },
  };
}

// A terminal connect that has to CREATE an agent's tmux session runs a chain —
// new-session → scrollback-cap chain (new-window + kill-window) → set-environment
// ×2 → `respawn-pane -k` — and `has-session` answers after the first step. Keys
// typed into the pane before the respawn land in a shell that is about to be
// killed (M33 2026-11-08: on a paging tmux the chain took seconds and the fixture
// claude died with that shell, so the send step pasted into bash). The shell
// that stays is the respawned one, the only one born with HADRON_TOKEN in its
// environment — wait for that before typing anything into a fresh session.
export async function waitPaneProvisioned(tmuxName, timeoutMs = 20000, tmuxSocket = null) {
  const t0 = Date.now();
  const tmux = (args) => execFileSync("tmux", tmuxSocket ? ["-S", tmuxSocket, ...args] : args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TMUX: undefined } }).trim();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const pid = tmux(["display-message", "-p", "-t", tmuxName, "#{pane_pid}"]);
      if (/^\d+$/.test(pid) && paneShellHasToken(pid)) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}
// Linux reads the pane shell's environment from /proc. Elsewhere (macOS `ps -E`
// shows another process's environment only to root) the proxy is a pane pid that
// has held still for a second — the respawn replaces the pid, so a stable one is
// past the chain. Slower but never a false FAIL.
let lastPanePid = null, lastPanePidAt = 0;
function paneShellHasToken(pid) {
  if (process.platform === "linux") {
    try { return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").some((e) => e.startsWith("HADRON_TOKEN=")); } catch { return false; }
  }
  if (pid !== lastPanePid) { lastPanePid = pid; lastPanePidAt = Date.now(); return false; }
  return Date.now() - lastPanePidAt >= 1000;
}
