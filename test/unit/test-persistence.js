/**
 * Persistence across a server restart — what an acknowledged write promises.
 *
 *  1. .hadron/config.json that does not parse (a hand-edit typo): every config
 *     write (PATCH /api/workspace, PUT/PATCH /api/kernels) is refused 409 and
 *     the file is left byte for byte — before, it was replaced by
 *     {"name":"workspace", …}, wiping launchers, kernels and groups. The doctor
 *     payload carries `configProblem`, `hadron doctor` a yellow row; fixing the
 *     file by hand clears both without a restart. Writes leave no temp file.
 *  2. A 0-byte config.json at boot: the server comes up on the built-in
 *     defaults (before: initWorkspace threw inside listen's callback and the
 *     process died) and the file is left as it was.
 *  3. Every 2xx write is on disk across SIGKILL and SIGTERM: agent fields
 *     (name, task, notes, group, icon, pinned, parked, coreDismissed, artifacts
 *     incl. a dir pin, related), checkpoint, composer draft, workspace landing
 *     and groups, kernels — read back over the wire after the restart.
 *  4. A throttled runtime checkpoint (lastObservedAt of a live claude, saved
 *     at most every 30 s) is written at SIGTERM — before, a deploy restart lost
 *     up to 30 s of it. Fixture: a process named claude on a private tmux.
 *
 * Private tmux server (HADRON_TMUX_SOCKET, TMUX unset), private HOME and
 * CLAUDE_CONFIG_DIR, free port. Run: node test/unit/test-persistence.js
 */
import "./hadron-home.js";
import { spawn, execFileSync, spawnSync } from "child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, chmodSync, statSync, lstatSync, symlinkSync, renameSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
const CLI = join(REPO, "bin", "hadron.js");
const PORT = await new Promise((res, rej) => {
  const srv = createServer();
  srv.on("error", rej);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const T = mkdtempSync(join(tmpdir(), "hadron-persist-"));
const SOCK = join(T, "tmux.sock");
const HOME = join(T, "home");
const FIX = join(T, "bin");
const WS = join(T, "ws");
const WS_NAME = "ws";
const HD = join(WS, ".hadron");
const CONFIG = join(HD, "config.json");
for (const d of [HOME, FIX, WS, HD, join(WS, "docs")]) mkdirSync(d, { recursive: true });
writeFileSync(join(HOME, ".profile"), `export PATH="${FIX}:$PATH"\n`);
writeFileSync(join(HOME, ".bashrc"), `export PATH="${FIX}:$PATH"\n`);
writeFileSync(join(WS, "docs", "a.md"), "# a\n");
writeFileSync(join(FIX, "claude"), "#!/usr/bin/env bash\nexec -a claude sleep 300\n");
chmodSync(join(FIX, "claude"), 0o755);

const SEED = {
  name: "persist", groups: ["Workers", "Ops"],
  launchers: { "cc-x": { argv: ["claude", "--x"], kind: "claude" } },
  kernels: { py: { python: "/usr/bin/python3" } },
};
writeFileSync(CONFIG, JSON.stringify(SEED, null, 2));

let server = null, TOKEN = "", serverLog = "";
function boot() {
  const env = {
    ...process.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1", HOME, SHELL: "/bin/bash",
    PATH: `${FIX}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(HOME, ".claude"),
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "persist", INVOCATION_ID: "", XPC_SERVICE_NAME: "",
  };
  delete env.TMUX; delete env.TMUX_PANE;
  server = spawn("node", [join(REPO, "server", "index.js"), WS], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
}
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) return false;
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok && (await r.json()).pid === server.pid) { TOKEN = readFileSync(join(HD, "token"), "utf-8").trim(); return true; } } catch {}
    await sleep(100);
  }
  return false;
}
async function stop(signal) {
  if (!server || server.exitCode !== null || server.signalCode) return;
  const gone = new Promise((r) => server.once("exit", r));
  server.kill(signal);
  await gone;
}
const H = () => ({ "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: BASE });
const call = (method, p, body) => fetch(`${BASE}${p}`, { method, headers: H(), body: body === undefined ? undefined : JSON.stringify(body) });
const tmuxEnv = { ...process.env, HOME, PATH: `${FIX}:${process.env.PATH}` };
delete tmuxEnv.TMUX;
const tmuxS = (args) => execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tmuxEnv });
const onDisk = (id) => JSON.parse(readFileSync(join(HD, "agents", `${id}.json`), "utf-8"));
const tmpLeft = () => readdirSync(HD).filter((f) => f.endsWith(".tmp"));
function runCli(args) {
  try {
    return { code: 0, out: execFileSync("node", [CLI, ...args], { cwd: WS, env: { ...process.env, HOME, HADRON_PORT: String(PORT), HADRON_TOKEN: TOKEN }, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) { return { code: e.status ?? 1, out: `${e.stdout || ""}${e.stderr || ""}` }; }
}

try {
  // ── 1. unparseable config.json ────────────────────────────────────────
  console.log("\n1. config.json that does not parse is never overwritten");
  boot();
  ok(await waitUp(), "server up");
  let r = await call("PATCH", "/api/workspace", { landing: "terminal" });
  ok(r.status === 200, `PATCH /api/workspace on a good config → 200 (${r.status})`);
  let cfg = JSON.parse(readFileSync(CONFIG, "utf-8"));
  ok(cfg.landing === "terminal" && cfg.launchers?.["cc-x"] && cfg.kernels?.py && cfg.groups?.length === 2, "landing written, launchers / kernels / groups kept");
  ok(tmpLeft().length === 0, "no temp file left in .hadron");
  chmodSync(CONFIG, 0o600);
  r = await call("PATCH", "/api/workspace", { landing: "chat" });
  ok(r.status === 200 && (statSync(CONFIG).mode & 0o777) === 0o600, `a 0600 config stays 0600 across a write (${(statSync(CONFIG).mode & 0o777).toString(8)})`);
  // A symlinked config is written through to its target; the link stays.
  const SHARED = join(T, "shared-config.json");
  renameSync(CONFIG, SHARED);
  symlinkSync(SHARED, CONFIG);
  r = await call("PATCH", "/api/workspace", { landing: "terminal" });
  ok(r.status === 200 && lstatSync(CONFIG).isSymbolicLink(), "a symlinked config.json is still a symlink after a write");
  ok(JSON.parse(readFileSync(SHARED, "utf-8")).landing === "terminal", "the write reached the link's target");
  ok(readdirSync(T).every((f) => !f.endsWith(".tmp")), "no temp file left beside the target");
  rmSync(CONFIG); renameSync(SHARED, CONFIG);
  cfg = JSON.parse(readFileSync(CONFIG, "utf-8"));

  const BROKEN = JSON.stringify(cfg, null, 2).replace(/,\n  "kernels"/, ",,\n  \"kernels\"");   // a hand-edit typo
  writeFileSync(CONFIG, BROKEN);
  r = await call("PATCH", "/api/workspace", { landing: "chat" });
  const body = await r.json().catch(() => ({}));
  ok(r.status === 409, `PATCH /api/workspace over a broken config → 409 (${r.status})`);
  ok(/config\.json is not valid JSON/.test(body.error || ""), `error names the file and the problem (${body.error})`);
  ok(readFileSync(CONFIG, "utf-8") === BROKEN, "config.json left byte for byte (launchers, kernels, groups not wiped)");
  r = await call("PATCH", "/api/kernels", { r: { r: "/usr/bin/R" } });
  ok(r.status === 409, `PATCH /api/kernels → 409 (${r.status})`);
  r = await call("PUT", "/api/kernels", {});
  ok(r.status === 409, `PUT /api/kernels → 409 (${r.status})`);
  ok(readFileSync(CONFIG, "utf-8") === BROKEN, "config.json still byte for byte after the kernel writes");
  r = await call("GET", "/api/workspace");
  ok(r.status === 200, "GET /api/workspace still answers");
  r = await call("GET", "/api/doctor");
  let doc = await r.json();
  ok(doc.configProblem && /config\.json is not valid JSON/.test(doc.configProblem.error), "doctor payload: configProblem names the file");
  let cli = runCli(["doctor"]);
  ok(/workspace config: \.hadron\/config\.json is not valid JSON/.test(cli.out), "`hadron doctor` has the yellow workspace config row");
  ok(/\[config\] \.hadron\/config\.json is not valid JSON/.test(serverLog), "server.log line (warnOnce)");

  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));   // fixed by hand
  doc = await (await call("GET", "/api/doctor")).json();
  ok(!doc.configProblem, "fixed by hand → the finding clears without a restart");
  r = await call("PATCH", "/api/workspace", { landing: "chat" });
  ok(r.status === 200 && JSON.parse(readFileSync(CONFIG, "utf-8")).landing === "chat", "writes accepted again");
  await stop("SIGKILL");

  // ── 2. 0-byte config at boot ──────────────────────────────────────────
  console.log("\n2. a 0-byte config.json does not stop the server");
  writeFileSync(CONFIG, "");
  // An agent on a custom launcher (defined in the config that is now empty):
  // its pane is created at boot, and auto-resume must not fall back to bare claude.
  writeFileSync(join(HD, "agents", "pc.json"), JSON.stringify({ id: "pc", name: "pc", group: "Workers", cwd: WS, launchCommand: "cc-x", artifacts: [] }));
  serverLog = "";
  boot();
  const up = await waitUp();
  ok(up, `server boots (exit ${server.exitCode ?? "-"}${up ? "" : `; log: ${serverLog.split("\n").filter((l) => /Error|config/.test(l)).slice(0, 2).join(" | ")}`})`);
  if (up) {
    ok(readFileSync(CONFIG, "utf-8") === "", "the 0-byte file is left as it is");
    doc = await (await call("GET", "/api/doctor")).json();
    ok(/is empty \(0 bytes\)/.test(doc.configProblem?.error || ""), "doctor payload says it is empty");
    r = await call("PATCH", "/api/workspace", { landing: "terminal" });
    ok(r.status === 409 && readFileSync(CONFIG, "utf-8") === "", "writes refused while it is empty");
    const fileLog = (() => { try { return readFileSync(join(HD, "server.log"), "utf-8"); } catch { return ""; } })();
    ok(/\[config\] \.hadron\/config\.json is empty \(0 bytes\)/.test(fileLog), "the boot-time warning is in .hadron/server.log");
    let waited = false;
    for (let i = 0; i < 50 && !waited; i++) { waited = /\[resume\] pc: not resumed — its launcher "cc-x"/.test(serverLog); if (!waited) await sleep(100); }
    ok(waited, "custom-launcher agent: auto-resume waits for the config (logged)");
    ok(!/\[resume\] pc: (skip|launch|resum)/i.test(serverLog), "no resume attempt for it");
  }
  await stop("SIGKILL");
  rmSync(join(HD, "agents", "pc.json"), { force: true });
  try { tmuxS(["kill-session", "-t", `hadron-${WS_NAME}-pc`]); } catch {}
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));

  // ── 3. acknowledged writes survive SIGKILL and SIGTERM ────────────────
  for (const signal of ["SIGKILL", "SIGTERM"]) {
    console.log(`\n3. every 2xx write is on disk across ${signal}`);
    boot();
    ok(await waitUp(), "server up");
    const name = `keep-${signal.toLowerCase()}`;
    r = await call("POST", "/api/sessions", { name, launchCommand: "shell", group: "Workers", cwd: WS });
    const id = (await r.json()).id;
    ok(r.status === 201 && id, `agent created (${r.status})`);
    const other = (await (await call("POST", "/api/sessions", { name: `${name}-b`, launchCommand: "shell", cwd: WS })).json()).id;
    const writes = [
      ["PATCH", `/api/sessions/${id}`, { task: "the task 任务", notes: "notes\nline 2", group: "Ops", icon: "🚀", pinned: true, parked: true, coreDismissed: ["docs/x.md"] }],
      ["POST", `/api/sessions/${id}/artifacts`, { type: "file", value: "docs/a.md", label: "A doc" }],
      ["POST", `/api/sessions/${id}/artifacts`, { type: "dir", value: "docs" }],
      ["POST", `/api/sessions/${id}/artifacts`, { type: "url", value: "https://example.com/x", label: "X" }],
      ["POST", `/api/sessions/${id}/related`, { agentId: other }],
      ["POST", `/api/sessions/${id}/checkpoint`, { goal: "g", next: "n", outputs: ["docs/a.md"] }],
      ["PATCH", `/api/sessions/${id}/draft`, { text: "草稿 draft", revision: 0, deviceId: "dev-1" }],
      ["PATCH", "/api/workspace", { landing: signal === "SIGKILL" ? "terminal" : "chat", groups: ["Workers", "Ops", signal] }],
      ["PATCH", "/api/kernels", { [signal]: { python: "/x" } }],
    ];
    let allOk = true;
    for (const [m, p, b] of writes) {
      const w = await call(m, p, b);
      if (!w.ok) { allOk = false; console.error(`    ${m} ${p} → ${w.status} ${await w.text()}`); }
    }
    ok(allOk, `${writes.length} writes answered 2xx`);
    const before = (await (await call("GET", "/api/sessions")).json()).find((s) => s.id === id);
    await stop(signal);   // right after the last response
    ok(tmpLeft().length === 0 && readdirSync(join(HD, "agents")).every((f) => !f.endsWith(".tmp")), "no temp file left after the kill");
    boot();
    ok(await waitUp(), "server back on the same port and workspace");
    const after = (await (await call("GET", "/api/sessions")).json()).find((s) => s.id === id);
    ok(!!after, "agent listed after the restart");
    if (after) {
      for (const k of ["name", "task", "notes", "group", "icon", "pinned", "parked"]) ok(JSON.stringify(after[k]) === JSON.stringify(before[k]), `${k} = ${JSON.stringify(before[k])}`);
      ok(JSON.stringify(after.coreDismissed) === JSON.stringify(before.coreDismissed), "coreDismissed kept");
      ok(JSON.stringify(after.artifacts) === JSON.stringify(before.artifacts) && after.artifacts.length === 3, `artifacts identical in order, label and type (${after.artifacts.map((a) => a.type).join(",")})`);
      ok((after.relatedAgents || []).includes(other), "related link kept");
      ok(after.checkpoint?.goal === "g" && after.checkpoint?.next === "n" && after.checkpoint?.outputs?.[0] === "docs/a.md", "checkpoint kept");
    }
    const draft = (await (await call("GET", `/api/sessions/${id}/draft`)).json()).draft || {};
    ok(draft.text === "草稿 draft" && draft.revision === 1, `draft kept with its revision (${draft.revision})`);
    const ws = await (await call("GET", "/api/workspace")).json();
    ok(ws.landing === (signal === "SIGKILL" ? "terminal" : "chat") && ws.groups.includes(signal), "workspace landing + groups kept");
    ok(ws.launchers?.["cc-x"], "launchers kept");
    const k = await (await call("GET", "/api/kernels")).json();
    ok(k[signal]?.python === "/x" && k.py, "kernels kept (merged entry + the seeded one)");
    await stop("SIGKILL");
  }

  // ── 4. throttled runtime checkpoint flushed at SIGTERM ────────────────
  console.log("\n4. a throttled runtime checkpoint is written at SIGTERM");
  boot();
  ok(await waitUp(), "server up");
  mkdirSync(join(WS, "rt"), { recursive: true });
  r = await call("POST", "/api/sessions", { name: "rt", launchCommand: "shell", cwd: join(WS, "rt") });
  const rid = (await r.json()).id;
  let pane = null;
  for (let i = 0; i < 50 && !pane; i++) { try { tmuxS(["has-session", "-t", `hadron-${WS_NAME}-${rid}`]); pane = `hadron-${WS_NAME}-${rid}`; } catch { await sleep(200); } }
  ok(!!pane, "agent pane up on the private tmux");
  await sleep(1500);
  tmuxS(["send-keys", "-t", pane, "-l", "--", "claude"]);
  tmuxS(["send-keys", "-t", pane, "Enter"]);
  let settled = null;
  for (let i = 0; i < 60; i++) { try { const a = onDisk(rid); if (a.runtime?.observedRuntime === "claude" && a.runtime?.lastObservedAt) { settled = a.runtime.lastObservedAt; break; } } catch {} await sleep(250); }
  ok(!!settled, "settle persisted at once (urgent save)");
  await sleep(4000);   // the detector moves lastObservedAt every poll; the save is throttled to 30 s
  ok(onDisk(rid).runtime.lastObservedAt === settled, "lastObservedAt on disk still the settle's (save throttled)");
  await stop("SIGTERM");
  const flushed = onDisk(rid).runtime?.lastObservedAt;
  ok(flushed && Date.parse(flushed) >= Date.parse(settled) + 3000, `SIGTERM wrote the pending checkpoint (${settled} → ${flushed})`);
} catch (e) {
  failed++;
  console.error("  ✗ suite threw:", e);
} finally {
  await stop("SIGKILL").catch(() => {});
  spawnSync("tmux", ["-S", SOCK, "kill-server"], { env: tmuxEnv, stdio: "ignore" });
  try { rmSync(T, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
