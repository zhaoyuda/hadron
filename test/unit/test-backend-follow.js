/**
 * The agent follows the program in its pane — state-detector.js paneProgram /
 * _followBackend + index.js followBackend. The operator quits the agent's
 * program and starts another backend's in the same pane (claude → cursor-agent,
 * cursor-agent → claude, Pi …): after BACKEND_FOLLOW_POLLS polls the record's
 * backend + launcher move to it, the old runtime/draft/outbox stay behind, the
 * monitor restarts with that backend's reader, and nothing is launched.
 *
 * Pure: paneProgram reads the pane's process and its DIRECT children only —
 * a cursor-agent run by claude's Bash tool (a grandchild) is not the pane's.
 * Live, at the REAL tmux boundary (private socket): an agent on a claude-kind
 * wrapper launcher whose pane (at a shell) starts a process NAMED cursor-agent
 * painting cursor-agent's composer, then a process NAMED claude — the wrapper is
 * its launcher again; claude run in a split is never followed.
 *
 * Run: node test/unit/test-backend-follow.js      Requires: tmux on PATH.
 */
import "./hadron-home.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { paneProgram, CLAUDE_ARGS_RE } from "../../server/state-detector.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 100) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(step); }
}

console.log("1. paneProgram (pure)");
{
  const ps = (...rows) => rows.map(([p, pp, a]) => `${String(p).padStart(7)} ${String(pp).padStart(7)} ${a}`).join("\n");
  const CUR = "/home/u/.local/bin/cursor-agent --use-system-ca /home/u/.local/share/cursor-agent/versions/2026.12.04-3564be9/index.js";
  ok(paneProgram(ps([100, 1, "-zsh"], [200, 100, CUR]), 100) === "cursor", "cursor-agent started at the pane's shell → cursor");
  ok(paneProgram(ps([100, 1, "-zsh"], [200, 100, "claude -r"]), 100) === "claude", "claude -r → claude");
  ok(paneProgram(ps([100, 1, "claude --session-id x"]), 100) === "claude", "the pane's own process is claude (launched by Hadron) → claude");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 100, "/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js"]), 100) === "claude", "node running claude-code's cli.js → claude");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 100, "pi --tui-mode regular -e /x/hadron.ts"]), 100) === "pi", "pi → pi");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 100, "agent-host --no-alt-screen"]), 100) === "cursor", "Grok Build (agent-host) → cursor");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 100, "claude"], [300, 200, "/bin/bash -c cursor-agent -p hi"], [400, 300, "cursor-agent -p hi"]), 100) === "claude", "cursor-agent run by claude's Bash tool (a grandchild) is not the pane's → claude");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 100, "vim notes.md"]), 100) === null, "vim → null");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 100, "claude"], [201, 100, CUR]), 100) === null, "two different programs at the shell → null");
  ok(paneProgram(ps([100, 1, "-bash"], [200, 999, "claude"]), 100) === null, "another pane's claude → null");
  ok(paneProgram("", 100) === null && paneProgram(null, 100) === null, "empty table → null");
  ok(!CLAUDE_ARGS_RE.test("claudette run") && !CLAUDE_ARGS_RE.test("/usr/bin/grep claude"), "claude regex: not a prefix, not an argument");
}

// ── live ────────────────────────────────────────────────────────────────────
const T = mkdtempSync(join(tmpdir(), "hadron-follow-"));
const PORT = await new Promise((res, rej) => {
  const srv = createServer(); srv.on("error", rej);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;
const SOCK = join(T, "tmux.sock");
const HOME = join(T, "home");
const FIX = join(T, "bin");
const WS = join(T, "ws");
const PROJ = join(WS, "proj");
const LOG = join(T, "input.log");
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
for (const d of [HOME, FIX, PROJ, join(WS, ".hadron")]) mkdirSync(d, { recursive: true });
writeFileSync(join(HOME, ".profile"), `export PATH="${FIX}:$PATH"\n`);
writeFileSync(join(HOME, ".bashrc"), `export PATH="${FIX}:$PATH"\nPS1='$ '\n`);
const CUR = join(T, "screens");
mkdirSync(CUR);
writeFileSync(join(CUR, "idle.txt"), readFileSync(new URL("./fixtures/cursor/02-idle.txt", import.meta.url), "utf-8").replace(/\n+$/, "\n"));
// Named after the program it plays (argv[0]): tmux and ps see cursor-agent / claude.
writeFileSync(join(FIX, "cursor-fix"), `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a cursor-agent bash "$0" "$@"; fi
paint() { printf '\\e[2J\\e[H'; cat "${CUR}/idle.txt"; }
paint
while IFS= read -r line; do [ "$line" = quit ] && exit 0; printf 'CURSOR %s\\n' "$line" >> "${LOG}"; paint; done
`);
writeFileSync(join(FIX, "claude-fix"), `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a claude bash "$0" "$@"; fi
printf '\\n❯ \\n'
while IFS= read -r line; do [ "$line" = quit ] && exit 0; printf 'CLAUDE %s\\n' "$line" >> "${LOG}"; printf '\\n❯ \\n'; done
`);
chmodSync(join(FIX, "cursor-fix"), 0o755); chmodSync(join(FIX, "claude-fix"), 0o755);
// cc-wrap: a claude-kind wrapper (a provider wrapper like cc-kimi) — the agent's own launcher.
writeFileSync(join(WS, ".hadron", "config.json"), JSON.stringify({ name: "follow", groups: ["Workers"], launchers: { "cc-wrap": { argv: [join(FIX, "claude-fix")], kind: "claude" } } }, null, 2));

const tenv = { ...process.env, PATH: `${FIX}:${process.env.PATH}`, HOME };
delete tenv.TMUX;
function tmuxSafe(args) { try { return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tenv }).trim(); } catch { return null; } }
const paneOf = (id) => `hadron-${WS_NAME}-${id}`;
const paneCmd = (id) => tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_current_command}"]);
const type = (id, text) => { tmuxSafe(["send-keys", "-t", paneOf(id), "-l", text]); tmuxSafe(["send-keys", "-t", paneOf(id), "Enter"]); };
const read = (f) => (existsSync(f) ? readFileSync(f, "utf-8") : "");

let server, TOKEN, serverLog = "";
const H = () => ({ "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: BASE });
const api = async (method, p, body) => {
  const r = await fetch(`${BASE}${p}`, { method, headers: H(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const listed = async (id) => (await api("GET", "/api/sessions")).json.find((s) => s.id === id);
const onDisk = (id) => JSON.parse(readFileSync(join(WS, ".hadron", "agents", `${id}.json`), "utf-8"));

async function live() {
  const env = {
    ...process.env, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: `${FIX}:${process.env.PATH}`,
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "follow-boot", HADRON_CURSOR_AGENT: "/nonexistent/cursor-agent",
    INVOCATION_ID: "", XPC_SERVICE_NAME: "",
  };
  delete env.TMUX; delete env.TMUX_PANE;
  server = spawn("node", [join(REPO, "server", "index.js"), WS], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
  if (!await until(async () => { try { return (await fetch(`${BASE}/api/health`)).ok; } catch { return false; } }, 10000)) throw new Error("server did not start");
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();

  const r = await api("POST", "/api/sessions", { name: "alpha", cwd: PROJ, launchCommand: "cc-wrap", group: "Workers", autostart: false });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = r.json.id;
  // The terminal WS would create the session; here tmux does it the way Hadron names it.
  await until(() => paneCmd(id), 3000);
  if (!paneCmd(id)) tmuxSafe(["new-session", "-d", "-s", paneOf(id), "-c", PROJ, "bash", "--rcfile", join(HOME, ".bashrc"), "-i"]);
  ok(await until(() => /bash/.test(paneCmd(id) || ""), 10000), `agent pane runs a shell (${paneCmd(id)})`);
  await api("PATCH", `/api/sessions/${id}/draft`, { text: "a draft for claude", revision: 0, deviceId: "dev-1" });
  ok(!onDisk(id).backend && onDisk(id).draft?.text === "a draft for claude", "the record starts as a claude agent with a draft");

  console.log("\n2. claude agent → cursor-agent started in the pane");
  type(id, "cursor-fix");
  if (!await until(() => paneCmd(id) === "cursor-agent", 10000)) {
    console.log(`  - skip: tmux reports ${paneCmd(id)} for the fixture (kernel name, not argv[0])`);
    return;
  }
  ok(await until(() => onDisk(id).backend === "cursor", 15000), "the record follows: backend cursor");
  const d1 = onDisk(id);
  ok(d1.launchCommand === "cursor", `…launcher = the builtin cursor (${d1.launchCommand})`);
  ok(d1.launchersByKind?.claude === "cc-wrap", "…the claude launcher it had is remembered");
  ok(!d1.draft && !d1.outbox, "…the claude conversation's draft stays behind");
  ok(/\[backend\] .*: the pane now runs cursor-agent .*\(claude → cursor\), launcher cc-wrap → cursor; dropped the composer draft/.test(serverLog), "…logged by agent id, with the launcher change and what was dropped");
  ok(await until(async () => (await listed(id))?.state === "idle", 10000), "…and its state is read with cursor-agent's reader (idle at the composer)");
  ok(paneCmd(id) === "cursor-agent" && !read(LOG).includes("CURSOR"), "nothing was launched or typed into it");

  console.log("\n3. a one-off program in a cursor agent's pane changes nothing");
  type(id, "quit");
  ok(await until(() => /bash/.test(paneCmd(id) || ""), 8000), "cursor-agent quit → shell");
  type(id, "sleep 3");
  await sleep(3500);
  ok(onDisk(id).backend === "cursor", "a `sleep` in the pane keeps the backend");
  // claude tried in a split next to the agent's pane: the session has two panes → never followed.
  const split = tmuxSafe(["split-window", "-P", "-F", "#{pane_id}", "-t", paneOf(id), "-c", PROJ, join(FIX, "claude-fix")]);
  ok(await until(() => paneCmd(id) === "claude", 8000), "a split's active pane runs claude");
  await sleep(4500);
  ok(onDisk(id).backend === "cursor" && !/\(cursor → claude\)/.test(serverLog), "…a session with two panes is never followed");
  tmuxSafe(["kill-pane", "-t", split]);
  ok(await until(() => /bash/.test(paneCmd(id) || ""), 8000), "split closed → the agent's shell again");

  console.log("\n4. cursor agent → claude started in the pane");
  type(id, "claude-fix");
  ok(await until(() => paneCmd(id) === "claude", 10000), "pane runs claude");
  ok(await until(() => !onDisk(id).backend, 15000), "the record follows back: no backend (claude)");
  ok(onDisk(id).launchCommand === "cc-wrap", `…launcher = its own cc-wrap again (${onDisk(id).launchCommand})`);
  ok(/\(cursor → claude\)/.test(serverLog), "…logged");
  ok(await until(async () => (await listed(id))?.state === "idle", 10000), "…state read by the claude reader (idle at ❯)");
  ok((serverLog.match(/\[backend\]/g) || []).length === 2, "exactly two follows logged");

  if (failed) console.log(serverLog.split("\n").filter((l) => /backend|state|error/i.test(l)).slice(-20).join("\n"));
  console.log("\n5. no leaks");
  ok(!serverLog.includes(TOKEN), "server log carries no token");
}

try {
  await live();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  if (server && server.exitCode === null) { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGKILL"); await g; }
  tmuxSafe(["kill-server"]);
  try { rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
