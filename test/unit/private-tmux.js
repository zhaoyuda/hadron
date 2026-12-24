// A private tmux server for a test's Hadron server, and its teardown.
//
// Every suite and e2e module that spawns server/index.js runs it on its own
// tmux server: privateTmux(dir) names the socket <dir>/tmux.sock, `env` goes
// into the server's environment (HADRON_TMUX_SOCKET + TMUX=""), and `tmux()` is
// how the test itself reads or drives the agents' sessions (always `-S <sock>`,
// TMUX unset — an inherited $TMUX makes a bare `tmux` hit the shared server).
//
// The private server is killed on every way out: `kill()` from the suite's own
// teardown, and from process exit (normal, uncaught exception) and
// SIGINT/SIGTERM/SIGHUP. Children passed to trackChild() (the Hadron servers)
// are SIGKILLed first, so the order is server → tmux kill-server. Removing the
// workspace stays the suite's job.
//
// kill-server is only ever issued here, as `tmux -S <a socket privateTmux
// created> kill-server` with TMUX="" in the environment.
import { execFileSync, spawnSync } from "child_process";
import { basename, dirname, isAbsolute, join } from "path";

// sun_path is 108 bytes on Linux, 104 on macOS (both counting the NUL).
export const SOCKET_PATH_MAX = 100;

const sockets = new Set();
const children = new Set();
let handlersInstalled = false;

const tmuxEnv = (extra = {}) => ({ ...process.env, ...extra, TMUX: "" });

export function privateTmux(dir) {
  if (!dir || !isAbsolute(dir)) throw new Error(`privateTmux: an absolute directory is required (got ${dir})`);
  const sock = join(dir, "tmux.sock");
  if (Buffer.byteLength(sock) > SOCKET_PATH_MAX) {
    throw new Error(`privateTmux: socket path is ${Buffer.byteLength(sock)} bytes, over ${SOCKET_PATH_MAX} — use a shorter mkdtemp dir: ${sock}`);
  }
  if (basename(dirname(sock)).startsWith("tmux-")) throw new Error(`privateTmux: ${sock} sits in a tmux socket dir — refusing`);
  sockets.add(sock);
  installHandlers();
  const tmux = (args, opts = {}) => execFileSync("tmux", ["-S", sock, ...args], {
    encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], ...opts, env: tmuxEnv(opts.env),
  });
  const tmuxSafe = (args, opts) => { try { return tmux(args, opts).trim(); } catch { return null; } };
  return {
    sock,
    env: { TMUX: "", HADRON_TMUX_SOCKET: sock },
    tmux,
    tmuxSafe,
    sessions: () => (tmuxSafe(["list-sessions", "-F", "#{session_name}"]) || "").split("\n").filter(Boolean),
    kill: () => killPrivate(sock),
  };
}

// A child (the Hadron server) to SIGKILL before the tmux server goes, should
// the test process die without its own teardown.
export function trackChild(proc) {
  children.add(proc);
  proc.once?.("exit", () => children.delete(proc));
  return proc;
}

function killPrivate(sock) {
  if (!sockets.has(sock)) return;
  sockets.delete(sock);
  try { spawnSync("tmux", ["-S", sock, "kill-server"], { stdio: "ignore", env: tmuxEnv(), timeout: 5000, killSignal: "SIGKILL" }); } catch {}
}

function cleanupAll() {
  for (const c of children) { try { c.kill("SIGKILL"); } catch {} }
  children.clear();
  for (const s of [...sockets]) killPrivate(s);
}

function installHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", cleanupAll);
  for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    process.once(sig, () => { cleanupAll(); process.exit(code); });
  }
}

// The session names on the tmux server the AMBIENT environment points at (the
// shared one when run from a pane or a plain shell). Read-only; [] when no
// server answers. The runners diff it around a run.
export function sharedSessionNames() {
  const r = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
}

// Test workspaces are mkdtemp dirs named hadron-<suite>-XXXXXX, so their
// agents' sessions are hadron-hadron-<suite>-XXXXXX-<agent>.
export const TEST_SESSION_RE = /^hadron-hadron-/;

// Prints a loud FAIL naming every test-shaped session that appeared on the
// shared server between two snapshots; returns true when the run leaked.
export function reportSharedLeaks(before, after, label) {
  const had = new Set(before);
  const appeared = after.filter((n) => !had.has(n));
  const leaked = appeared.filter((n) => TEST_SESSION_RE.test(n));
  if (leaked.length) {
    process.stdout.write(`\nFAIL: ${label} left ${leaked.length} session(s) on the SHARED tmux server (a test server without HADRON_TMUX_SOCKET):\n${leaked.map((n) => `  ${n}`).join("\n")}\n`);
  }
  return leaked.length > 0;
}
