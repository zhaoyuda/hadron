// A private tmux server for a test's Hadron server, and its teardown.
//
// Every suite and e2e module that spawns server/index.js runs it on its own
// tmux server: privateTmux(dir) names the socket <dir>/tmux.sock, `env` goes
// into the server's environment (HADRON_TMUX_SOCKET + TMUX="", and every
// HADRON_* name test-env.js dropped set to undefined), and `tmux()` is how the
// test itself reads or drives the agents' sessions (always `-S <sock>`, TMUX
// unset — an inherited $TMUX makes a bare `tmux` hit the shared server).
//
// Teardown runs on every way out: `kill()` from the suite's own teardown, and
// cleanupAll() from process exit (normal, process.exit, uncaught exception)
// and from SIGINT/SIGTERM/SIGHUP. cleanupAll SIGKILLs the children passed to
// trackChild() (the Hadron servers), then `tmux -S <sock> kill-server` for each
// private socket, then SIGKILLs any tmux process still running with `-S` under
// that socket's dir (found by pid in /proc or ps), then removes the dirs passed
// to trackDir() and every privateTmux dir (they are the caller's mkdtemp dirs).
//
// Signals: when this module's handler is the only listener for the signal, it
// runs cleanupAll and exits 128+signo. When the suite has its own listener,
// this one does nothing — the suite's handler decides, and the exit hook still
// cleans up once it calls process.exit.
//
// kill-server is only ever issued here, as `tmux -S <a socket privateTmux
// created> kill-server` with TMUX="" in the environment.
import "./test-env.js";
import { clearedEnv } from "./test-env.js";
import { execFileSync, spawnSync } from "child_process";
import { readdirSync, readFileSync, realpathSync, rmSync } from "fs";
import { basename, dirname, isAbsolute, join } from "path";

// sun_path is 108 bytes on Linux, 104 on macOS (both counting the NUL).
export const SOCKET_PATH_MAX = 100;

const sockets = new Map(); // sock → dir
const children = new Set();
const dirs = new Set();
let handlersInstalled = false;

const tmuxEnv = (extra = {}) => ({ ...process.env, ...clearedEnv(), ...extra, TMUX: "" });

export function privateTmux(dir) {
  if (!dir || !isAbsolute(dir)) throw new Error(`privateTmux: an absolute directory is required (got ${dir})`);
  const sock = join(dir, "tmux.sock");
  if (Buffer.byteLength(sock) > SOCKET_PATH_MAX) {
    throw new Error(`privateTmux: socket path is ${Buffer.byteLength(sock)} bytes, over ${SOCKET_PATH_MAX} — use a shorter mkdtemp dir: ${sock}`);
  }
  if (basename(dirname(sock)).startsWith("tmux-")) throw new Error(`privateTmux: ${sock} sits in a tmux socket dir — refusing`);
  sockets.set(sock, dir);
  dirs.add(dir);
  installHandlers();
  const tmux = (args, opts = {}) => execFileSync("tmux", ["-S", sock, ...args], {
    encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], ...opts, env: tmuxEnv(opts.env),
  });
  const tmuxSafe = (args, opts) => { try { return tmux(args, opts).trim(); } catch { return null; } };
  return {
    sock,
    env: { ...clearedEnv(), TMUX: "", HADRON_TMUX_SOCKET: sock },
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
  installHandlers();
  proc.once?.("exit", () => children.delete(proc));
  return proc;
}

// A temp dir this process made, removed on exit and on a signal. Returns it.
export function trackDir(dir) {
  if (!dir || !isAbsolute(dir) || dir === "/") throw new Error(`trackDir: an absolute temp dir is required (got ${dir})`);
  dirs.add(dir);
  installHandlers();
  return dir;
}

function killPrivate(sock) {
  if (!sockets.has(sock)) return;
  const dir = sockets.get(sock);
  sockets.delete(sock);
  try { spawnSync("tmux", ["-S", sock, "kill-server"], { stdio: "ignore", env: tmuxEnv(), timeout: 5000, killSignal: "SIGKILL" }); } catch {}
  // A server that did not answer kill-server (stopped, wedged): by pid.
  for (const p of tmuxProcessesUnder(dir)) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
}

export function cleanupAll() {
  for (const c of children) { try { c.kill("SIGKILL"); } catch {} }
  children.clear();
  for (const s of [...sockets.keys()]) killPrivate(s);
  for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch {} }
  dirs.clear();
}

const SIGNALS = [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]];
function installHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", cleanupAll);
  for (const [sig, code] of SIGNALS) {
    process.on(sig, function onSignal() {
      if (process.listeners(sig).some((l) => l !== onSignal)) return;
      cleanupAll();
      process.exit(code);
    });
  }
}

// ── tmux processes by socket ─────────────────────────────────────────────
// The socket a tmux argv names with -S (`-S path`, `-Spath`, `-uS path`).
export function socketOfArgv(argv) {
  if (!argv.length || basename(argv[0]) !== "tmux") return null;
  for (let i = 1; i < argv.length; i++) {
    const m = /^-[a-z]*S(.*)$/.exec(argv[i]);
    if (m) return m[1] || argv[i + 1] || null;
  }
  return null;
}

function processTable() {
  try {
    const out = [];
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      let raw;
      try { raw = readFileSync(`/proc/${name}/cmdline`, "utf-8"); } catch { continue; }
      if (!raw) continue;
      let ppid = null;
      try { ppid = Number(/^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${name}/status`, "utf-8"))?.[1]); } catch {}
      out.push({ pid: Number(name), ppid, argv: raw.replace(/\0$/, "").split("\0") });
    }
    return out;
  } catch {
    const r = spawnSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
    if (r.status !== 0) return [];
    return r.stdout.split("\n").map((l) => l.trim().split(/\s+/)).filter((f) => f.length >= 3)
      .map((f) => ({ pid: Number(f[0]), ppid: Number(f[1]), argv: f.slice(2) }));
  }
}

const under = (p, prefixes) => prefixes.some((x) => p === x || p.startsWith(x + "/"));
const prefixesOf = (prefix) => { const s = new Set([prefix]); try { s.add(realpathSync(prefix)); } catch {} return [...s]; };

// Every live tmux process (server or client) whose -S socket lies under
// `prefix`: [{pid, ppid, sock}]. Read-only.
export function tmuxProcessesUnder(prefix) {
  if (!prefix || !isAbsolute(prefix)) return [];
  const px = prefixesOf(prefix);
  const out = [];
  for (const p of processTable()) {
    if (p.pid === process.pid) continue;
    const sock = socketOfArgv(p.argv);
    if (sock && isAbsolute(sock) && under(sock, px)) out.push({ pid: p.pid, ppid: p.ppid, sock });
  }
  return out;
}

// ── the shared server, read-only ─────────────────────────────────────────
// The sessions on the tmux server the AMBIENT environment points at (the
// shared one when run from a pane or a plain shell), each with the directory
// it was created in (#{session_path}). Read-only; [] when no server answers.
export function sharedSessions() {
  const r = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}\t#{session_path}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
  if (r.status !== 0) return [];
  return r.stdout.split("\n").filter(Boolean).map((l) => { const i = l.indexOf("\t"); return { name: l.slice(0, i), path: l.slice(i + 1) }; });
}

// A session is this run's leak when it appeared on the shared server between
// the two snapshots AND was created in a directory under the run's temp prefix
// (every test makes its dirs with mkdtemp under os.tmpdir(), which the runner
// points at that prefix). Prints a loud FAIL naming each; true when any.
export function reportSharedLeaks(before, after, label, runDir) {
  if (!runDir) throw new Error("reportSharedLeaks: the run dir is required");
  const px = prefixesOf(runDir);
  const had = new Set(before.map((s) => `${s.name}\t${s.path}`));
  const leaked = after.filter((s) => !had.has(`${s.name}\t${s.path}`) && under(s.path, px));
  if (leaked.length) {
    process.stdout.write(`\nFAIL: ${label} left ${leaked.length} session(s) on the SHARED tmux server (a test server without HADRON_TMUX_SOCKET):\n${leaked.map((s) => `  ${s.name}  (${s.path})`).join("\n")}\n`);
  }
  return leaked.length > 0;
}

// tmux processes under the run dir that a suite left running: those in `after`
// that were not in `before`. Prints a FAIL naming each socket, SIGKILLs them by
// pid, and returns true when any. Other runs' servers are under other prefixes
// and never listed.
export function reportLeftoverServers(before, label, runDir) {
  const had = new Set(before.map((p) => p.pid));
  const left = tmuxProcessesUnder(runDir).filter((p) => !had.has(p.pid));
  if (left.length) {
    process.stdout.write(`\nFAIL: ${label} left ${left.length} tmux process(es) running on its private socket(s) — killed:\n${left.map((p) => `  pid ${p.pid}${p.ppid === 1 ? " (server)" : ""}  -S ${p.sock}`).join("\n")}\n`);
    for (const p of left) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  }
  return left.length > 0;
}
