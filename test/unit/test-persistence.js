/**
 * Persistence across a server restart — what an acknowledged write promises.
 *
 *  1. .hadron/config.json that does not parse (a hand-edit typo): every config
 *     write (PATCH /api/workspace, PUT/PATCH /api/kernels) is refused 409 and
 *     the file is left byte for byte — before, it was replaced by
 *     {"name":"workspace", …}, wiping launchers, kernels and groups. The doctor
 *     payload carries `configProblem`, `hadron doctor` a yellow row; fixing the
 *     file by hand clears both without a restart. Writes leave no temp file.
 *     `[]`, `"x"` and `null` count as not parsing; GET /api/workspace names a
 *     workspace whose config.json is broken or missing by its folder.
 *  2. A 0-byte config.json at boot: the server comes up on the built-in
 *     defaults (before: initWorkspace threw inside listen's callback and the
 *     process died) and the file is left as it was. An agent on a custom
 *     launcher with a resumable checkpoint is HELD (runtime.resumeHeld, red
 *     doctor row, nothing launched), the hold survives a server restart in the
 *     same boot, and the hand fix resumes it once through its launcher (its
 *     resumeCommand follows, unguarded); a held resume goes only into a pane
 *     nobody touched: a keystroke on the agent's own terminal WS drops it (a
 *     terminal-query reply does not); typed with tmux send-keys (not through
 *     Hadron), `echo`, `ls /` + `clear`, `cd /tmp; export FOO=1; clear` and
 *     `bash` + `clear` drop it — while held or between the release and the
 *     paste (pane id, pane pid, cwd, the shell as the foreground process
 *     group, the shell's reaped-children counter and the screen, checked under
 *     the pane lock right before the paste) — and text typed between the paste
 *     and the Enter keeps the Enter back; a pane that runs a program before its
 *     screen is recorded drops the hold; every drop is a yellow doctor row;
 *     a window resize is not a use; archive removes the hold and a restore
 *     starts a fresh one; a carried hold whose screen was never recorded is
 *     dropped; an agent with no checkpoint is not held; a healthy boot resumes
 *     through the launcher exactly once.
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
import { randomUUID } from "crypto";
import { claudeProjectDir } from "../../server/resume.js";
import WebSocket from "ws";
import { isKeystroke, isOperatorTyping } from "../../server/terminal-input.js";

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
// pz's shell runs a program before its first prompt (before its screen can be
// recorded) — from PROMPT_COMMAND, where job control is on and tmux reports the
// program as the pane's foreground (a program run by .profile itself stays in
// the shell's process group and reads as the shell).
writeFileSync(join(HOME, ".profile"), `export PATH="${FIX}:$PATH"\ncase "$PWD" in */pz) PROMPT_COMMAND="PROMPT_COMMAND=; sleep 6";; esac\n`);
writeFileSync(join(HOME, ".bashrc"), `export PATH="${FIX}:$PATH"\n`);
writeFileSync(join(WS, "docs", "a.md"), "# a\n");
const ARGV_LOG = join(T, "argv.log");
// A process NAMED claude that records its argv (a resume is `<launcher argv> --resume <id>`).
writeFileSync(join(FIX, "claude"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${ARGV_LOG}'\nexec -a claude sleep 300\n`);
chmodSync(join(FIX, "claude"), 0o755);
// A process named claude that exits after 3 s (inside the resume's 6-s wait
// before its resumeCommand): the pane is back at bash when that line is due.
writeFileSync(join(FIX, "claude-brief"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${ARGV_LOG}'\nexec -a claude sleep 3\n`);
chmodSync(join(FIX, "claude-brief"), 0o755);
// A process named claude that paints claude's empty ❯ input line and logs each
// line it is typed (RC_LOG) — a resumeCommand goes only into that prompt.
const RC_LOG = join(T, "rc.log");
writeFileSync(join(FIX, "claude-prompt"), `#!/usr/bin/env bash
if [ "$1" != "--serve" ]; then printf '%s\\n' "$*" >> '${ARGV_LOG}'; exec -a claude bash "$0" --serve; fi
while :; do printf '\\n❯ \\n'; IFS= read -r line || exit 0; printf '%s\\n' "$line" >> '${RC_LOG}'; done
`);
chmodSync(join(FIX, "claude-prompt"), 0o755);
// A process named claude that never reads its input (an exiting claude): a
// line pasted into it would sit in the tty and run at bash once it exits.
writeFileSync(join(FIX, "claude-mute"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${ARGV_LOG}'
exec -a claude sleep 40
`);
chmodSync(join(FIX, "claude-mute"), 0o755);
const MARK = join(T, "rcran.marker");

const SEED = {
  name: "persist", groups: ["Workers", "Ops"],
  launchers: { "cc-x": { argv: ["claude-prompt", "--x"], kind: "claude" }, "cc-brief": { argv: ["claude-brief", "--brief"], kind: "claude" }, "cc-mute": { argv: ["claude-mute", "--mute"], kind: "claude" } },
  kernels: { py: { python: "/usr/bin/python3" } },
};
writeFileSync(CONFIG, JSON.stringify(SEED, null, 2));

let server = null, TOKEN = "", serverLog = "";
function boot(bootId = "persist", extraEnv = {}) {
  const env = {
    ...process.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1", HOME, SHELL: "/bin/bash",
    PATH: `${FIX}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(HOME, ".claude"),
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: bootId, HADRON_RESUME_READY_POLLS: "5", INVOCATION_ID: "", XPC_SERVICE_NAME: "",
    ...extraEnv,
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
  // ── 0. terminal input: mouse reports are not typing ───────────────────
  console.log("\n0. a mouse report on the terminal WS is not typing (a held resume stays held); it still acks");
  for (const [m, what] of [["\x1b[<64;10;5M", "SGR wheel up"], ["\x1b[<65;1;1M\x1b[<65;1;1M", "two SGR wheel-down reports"], ["\x1b[<0;3;4M\x1b[<0;3;4m", "SGR click press + release"], ["\x1b[<35;80;24M", "SGR motion"], ["\x1b[M`!!", "X10 wheel"], ["\x1b[M #$", "X10 click"], ["\x1b[96;10;5M", "urxvt wheel"]]) {
    ok(!isOperatorTyping(m) && isKeystroke(m), `${what}: not typing, still input that acks`);
  }
  for (const [k, what] of [["l", "a letter"], ["\x1b[A", "arrow up"], ["\x1bOA", "arrow up (application mode)"], ["\x1b[200~ls\x1b[201~", "bracketed paste"], ["\x1b[<64;10;5Mx", "a mouse report followed by a letter"], ["\r", "Enter"]]) {
    ok(isOperatorTyping(k), `${what}: typing`);
  }
  for (const r of ["\x1b[?1;2c", "\x1b[12;40R", "\x1b[I", "\x1b]11;rgb:0/0/0\x07"]) ok(!isKeystroke(r) && !isOperatorTyping(r), `terminal reply ${JSON.stringify(r)}: neither`);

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

  let ws;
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
  ws = await (await call("GET", "/api/workspace")).json();
  ok(ws.configProblem === true && ws.name === WS_NAME, `GET /api/workspace over a broken config: configProblem true, the folder's name (${ws.name})`);
  // JSON that parses to something other than an object is broken too.
  for (const text of ["[]", '"x"', "null"]) {
    writeFileSync(CONFIG, text);
    ws = await (await call("GET", "/api/workspace")).json();
    r = await call("PATCH", "/api/workspace", { landing: "chat" });
    ok(ws.configProblem === true && ws.name === WS_NAME && r.status === 409 && readFileSync(CONFIG, "utf-8") === text, `config.json = ${text}: GET says configProblem, PATCH 409, file untouched (${r.status})`);
  }
  writeFileSync(CONFIG, BROKEN);

  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));   // fixed by hand
  doc = await (await call("GET", "/api/doctor")).json();
  ok(!doc.configProblem, "fixed by hand → the finding clears without a restart");
  r = await call("PATCH", "/api/workspace", { landing: "chat" });
  ok(r.status === 200 && JSON.parse(readFileSync(CONFIG, "utf-8")).landing === "chat", "writes accepted again");
  // A config removed while the server runs: GET names the workspace by its
  // folder, the next write creates it with that name.
  rmSync(CONFIG);
  ws = await (await call("GET", "/api/workspace")).json();
  ok(ws.name === WS_NAME && !ws.configProblem, `GET /api/workspace with no config.json: the folder's name, no problem (${JSON.stringify(ws.name)})`);
  r = await call("PATCH", "/api/workspace", { landing: "terminal" });
  const recreated = JSON.parse(readFileSync(CONFIG, "utf-8"));
  ok(r.status === 200 && recreated.name === WS_NAME && recreated.landing === "terminal", `a write onto a missing config.json carries the name (${JSON.stringify(recreated)})`);
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
  await stop("SIGKILL");

  // ── 2. 0-byte config at boot ──────────────────────────────────────────
  console.log("\n2. a 0-byte config.json does not stop the server; a custom-launcher resume is held, then resumed");
  writeFileSync(CONFIG, "");
  // Agents on a custom launcher (defined in the config that is now empty), each
  // with a resumable checkpoint (authoritative id, fresh, transcript on disk):
  // pc is resumed once the file is fixed, pu's pane is used meanwhile (hold
  // dropped, nothing typed), pn has no checkpoint (nothing to hold, no warning).
  const argvLines = () => (existsSync(ARGV_LOG) ? readFileSync(ARGV_LOG, "utf-8").split("\n").filter(Boolean) : []);
  const seedAgent = (id, withCheckpoint, extra = {}) => {
    const cwd = join(WS, id); mkdirSync(cwd, { recursive: true });
    const rec = { id, name: id, group: "Workers", cwd, launchCommand: "cc-x", artifacts: [], ...extra };
    if (withCheckpoint) {
      const sid = randomUUID();
      const pdir = join(HOME, ".claude", "projects", claudeProjectDir(cwd));
      mkdirSync(pdir, { recursive: true });
      writeFileSync(join(pdir, `${sid}.jsonl`), JSON.stringify({ type: "user", sessionId: sid, cwd, message: { role: "user", content: "hi" } }) + "\n");
      const now = new Date().toISOString();
      rec.runtime = { desiredRuntime: "claude", observedRuntime: "claude", sessionId: sid, confidence: "authoritative", lastObservedAt: now, lastPersistedAt: now };
      rec._sid = sid;
    }
    const { _sid, ...disk } = rec;
    writeFileSync(join(HD, "agents", `${id}.json`), JSON.stringify(disk));
    return _sid;
  };
  // pc: resumed once fixed, its resumeCommand "/rc" follows. pu / pw / pr / pd /
  // pb / pe: used in different ways (below). pz: ran a program at startup.
  const SID_PC = seedAgent("pc", true, { resumeCommand: "/rc" }), SID_PU = seedAgent("pu", true), SID_PR = seedAgent("pr", true);
  const SID_PW = seedAgent("pw", true), SID_PD = seedAgent("pd", true), SID_PB = seedAgent("pb", true), SID_PE = seedAgent("pe", true), SID_PZ = seedAgent("pz", true);
  // pk: its pane split, then the original killed. pj: its session killed and
  // made again under the same name. px: claude exits inside the wait before
  // its resumeCommand ("echo RCSENT-INTO-SHELL").
  const SID_PK = seedAgent("pk", true), SID_PJ = seedAgent("pj", true);
  const SID_PX = seedAgent("px", true, { launchCommand: "cc-brief", resumeCommand: "echo RCSENT-INTO-SHELL" });
  // pf: its claude never shows a prompt nor reads input; its resumeCommand
  // would write MARK if bash ever ran it. pm: its pane is in copy mode (a
  // wheel turn) when the file is fixed; pg: it goes into copy mode between the
  // release and the paste. pv: a command run (with Enter) while held.
  const SID_PF = seedAgent("pf", true, { launchCommand: "cc-mute", resumeCommand: `echo RCRAN > ${MARK}` });
  const SID_PM = seedAgent("pm", true), SID_PG = seedAgent("pg", true), SID_PV = seedAgent("pv", true);
  const USED = ["pu", "pw", "pr", "pd", "pb", "pe", "pk", "pj", "pm", "pg", "pv"];
  seedAgent("pa", true);
  // Temp files a killed writer left (config.json.<pid>.tmp): a dead pid's is
  // removed at boot, a live process's is not touched.
  const deadPid = spawnSync("true").pid;
  const DEAD_TMP = `${CONFIG}.${deadPid}.tmp`, LIVE_TMP = `${CONFIG}.${process.pid}.tmp`;
  writeFileSync(DEAD_TMP, "{"); writeFileSync(LIVE_TMP, "{");
  seedAgent("pn", false);
  const resumesOf = (sid) => argvLines().filter((l) => l === `--x --resume ${sid}`).length;
  const waitFor = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await sleep(250); } return pred(); };
  const docRow = async (id) => (((await (await call("GET", "/api/doctor")).json()).agents || []).find((a) => a.id === id) || {}).finding;
  serverLog = "";
  boot();
  const up = await waitUp();
  ok(up, `server boots (exit ${server.exitCode ?? "-"}${up ? "" : `; log: ${serverLog.split("\n").filter((l) => /Error|config/.test(l)).slice(0, 2).join(" | ")}`})`);
  if (up) {
    ok(readFileSync(CONFIG, "utf-8") === "", "the 0-byte file is left as it is");
    ok(!existsSync(DEAD_TMP) && existsSync(LIVE_TMP), "boot removed a dead writer's config.json.<pid>.tmp, kept a live one's");
    rmSync(LIVE_TMP, { force: true });
    doc = await (await call("GET", "/api/doctor")).json();
    ok(/is empty \(0 bytes\)/.test(doc.configProblem?.error || ""), "doctor payload says it is empty");
    r = await call("PATCH", "/api/workspace", { landing: "terminal" });
    ok(r.status === 409 && readFileSync(CONFIG, "utf-8") === "", "writes refused while it is empty");
    const fileLog = (() => { try { return readFileSync(join(HD, "server.log"), "utf-8"); } catch { return ""; } })();
    ok(/\[config\] \.hadron\/config\.json is empty \(0 bytes\)/.test(fileLog), "the boot-time warning is in .hadron/server.log");
    ok(await waitFor(() => /\[resume\] pc: resume held — its launcher "cc-x"/.test(serverLog), 5000), "pc: resume held (logged)");
    ok(/\[resume\] pu: resume held/.test(serverLog), "pu: resume held (logged)");
    ok(!/\[resume\] pn: resume held/.test(serverLog), "pn (no checkpoint): no hold, no warning");
    ok(onDisk("pc").runtime?.resumeHeld?.generation === "boot-persist", "the hold is on the checkpoint (this boot)");
    const row = await docRow("pc");
    ok(row?.level === "red" && /^resume held: its launcher "cc-x" is defined in \.hadron\/config\.json/.test(row?.message || ""), `doctor row for pc: red "resume held" (${row?.level}: ${row?.message})`);
    ok(await waitFor(() => ["pc", "pa", ...USED].every((id) => onDisk(id).runtime?.resumeHeld?.paneHash), 15000), "the fresh shell's screen is recorded for every hold");
    const base = onDisk("pc").runtime?.resumeHeld || {};
    ok(/^%\d+$/.test(base.paneId || "") && Number.isInteger(base.panePid) && base.path === join(WS, "pc"), `the hold records the pane's identity with its screen (${JSON.stringify({ paneId: base.paneId, path: base.path })})`);
    ok(await waitFor(() => /\[resume\] pz: resume hold dropped — the pane ran a program before its screen could be recorded/.test(serverLog), 15000) && !onDisk("pz").runtime?.resumeHeld, "pz: a program in the foreground before the screen was recorded → hold dropped (logged), never baselined later");
    ok(resumesOf(SID_PC) === 0 && resumesOf(SID_PU) === 0, "nothing launched while the config is broken");

    // A held pane that is gone, by tmux's own answer: the hold is dropped (never
    // "could not be read" forever), and nothing is typed into the pane after it.
    const PK = `hadron-${WS_NAME}-pk`, PJ = `hadron-${WS_NAME}-pj`;
    const pkOrig = onDisk("pk").runtime.resumeHeld.paneId;
    tmuxS(["split-window", "-d", "-t", PK, "-c", join(WS, "pk")]);
    tmuxS(["kill-pane", "-t", pkOrig]);
    tmuxS(["kill-session", "-t", PJ]);
    try { tmuxS(["new-session", "-d", "-s", PJ, "-c", join(WS, "pj")]); } catch {}   // (or the server made it again first)
    for (const [id, what] of [["pk", "split, original pane killed"], ["pj", "session killed and made again under its name"]]) {
      ok(await waitFor(() => new RegExp(`\\[resume\\] ${id}: resume hold dropped — the held pane is gone \\(killed, split away or recreated\\)`).test(serverLog), 8000) && !onDisk(id).runtime?.resumeHeld, `${id}: ${what} → hold dropped, says the held pane is gone`);
      const row = await docRow(id);
      ok(row?.level === "yellow" && /resume was held and not sent — the held pane is gone/.test(row?.message || ""), `doctor row for ${id}: yellow, the held pane is gone (${row?.level}: ${row?.message})`);
    }

    // pw: the operator's terminal on the dashboard. A terminal-query reply (the
    // browser answering tmux's DA request on attach) is not a use; a keystroke is.
    const pwWs = new WebSocket(`ws://127.0.0.1:${PORT}/ws?session=pw&token=${encodeURIComponent(TOKEN)}`);
    const pwOpen = await new Promise((res) => { pwWs.once("open", () => res(true)); pwWs.once("error", () => res(false)); setTimeout(() => res(false), 5000); });
    ok(pwOpen, "pw: terminal WS open");
    pwWs.send(JSON.stringify({ type: "input", data: "\x1b[?1;2c" }));
    await sleep(4000);
    ok(onDisk("pw").runtime?.resumeHeld?.paneHash && !/\[resume\] pw: resume hold dropped/.test(serverLog), "pw: a terminal-query reply on the WS keeps the hold");
    // Mouse reports: xterm.js sends them only when the pane asked for mouse
    // tracking — tmux `mouse on` (then tmux takes them, SGR encoding). Wheel
    // down, a click press + release, motion; wheel up is left out (it opens
    // tmux's copy mode). The encodings themselves are pinned in section 0.
    tmuxS(["set-option", "-t", `hadron-${WS_NAME}-pw`, "mouse", "on"]);
    await sleep(300);
    for (const m of ["\x1b[<65;10;5M", "\x1b[<65;10;5M\x1b[<65;10;5M", "\x1b[<0;3;4M\x1b[<0;3;4m", "\x1b[<32;4;4M"]) pwWs.send(JSON.stringify({ type: "input", data: m }));
    await sleep(3000);
    ok(onDisk("pw").runtime?.resumeHeld?.paneHash && !/\[resume\] pw: resume hold dropped/.test(serverLog), "pw: mouse wheel / click reports on the WS keep the hold");
    pwWs.send(JSON.stringify({ type: "input", data: "l" }));
    ok(await waitFor(() => /\[resume\] pw: resume hold dropped — the pane was used/.test(serverLog), 3000) && !onDisk("pw").runtime?.resumeHeld, "pw: one keystroke on the agent's terminal WS → hold dropped (logged)");
    pwWs.close();
    const pwRow = await docRow("pw");
    ok(pwRow?.level === "yellow" && /resume was held and not sent — the pane was used/.test(pwRow?.message || "") && !pwRow.message.includes(SID_PW), `doctor row for pw: yellow, says why (${pwRow?.level}: ${pwRow?.message})`);
    ok((readFileSync(join(HD, "server.log"), "utf-8").match(/\[resume\] pw: resume hold dropped/g) || []).length === 1, "pw: one line in .hadron/server.log (warnOnce)");

    // Archived while held: the hold goes with the pane; restored (config still
    // broken): a fresh hold for the new pane — no screen recorded yet.
    r = await call("DELETE", "/api/sessions/pa");
    ok(r.status === 200 && onDisk("pa").archived && !onDisk("pa").runtime?.resumeHeld, `archive drops the hold from the record (${JSON.stringify(onDisk("pa").runtime?.resumeHeld || null)})`);
    r = await call("POST", "/api/sessions/pa/restore");
    const paHeld = onDisk("pa").runtime?.resumeHeld;
    ok(r.status === 200 && paHeld?.generation === "boot-persist" && !paHeld.paneHash, `restore while broken: a fresh hold, no screen carried over (${JSON.stringify(paHeld ? Object.keys(paHeld) : null)})`);
    ok(await waitFor(() => onDisk("pa").runtime?.resumeHeld?.paneHash, 15000), "pa: the new pane's screen is recorded");

    // A restart while held (same boot, panes still there): the hold carries on.
    // pq: a hold whose screen was never recorded, its pane already there → dropped.
    await stop("SIGKILL");
    mkdirSync(join(WS, "pq"), { recursive: true });
    seedAgent("pq", true);
    const pq = onDisk("pq"); pq.runtime.resumeHeld = { generation: "boot-persist", at: new Date().toISOString(), launcher: "cc-x" };
    writeFileSync(join(HD, "agents", "pq.json"), JSON.stringify(pq));
    tmuxS(["new-session", "-d", "-s", `hadron-${WS_NAME}-pq`, "-c", join(WS, "pq")]);
    serverLog = "";
    boot("persist", { HADRON_TEST_RESUME_RELEASE_DELAY_MS: "3000", HADRON_TEST_RESUME_ENTER_DELAY_MS: "3000", HADRON_TEST_RESUME_PROMPT_WAIT_MS: "3000" });
    ok(await waitUp(), "server restarted while held");
    await sleep(1000);
    // pc's window resized (the agent opened in the dashboard, then a narrow
    // split): the text reflows, rows move into history — the same text.
    tmuxS(["resize-window", "-t", `hadron-${WS_NAME}-pc`, "-x", "200", "-y", "50"]);
    await sleep(1500);
    tmuxS(["resize-window", "-t", `hadron-${WS_NAME}-pc`, "-x", "30", "-y", "6"]);
    await sleep(4000);
    ok(onDisk("pc").runtime?.resumeHeld?.paneHash && resumesOf(SID_PC) === 0, "restart while held: hold kept, nothing launched");
    ok(!/\[resume\] pc: resume hold dropped/.test(serverLog), "a window resize does not count as using the pane");
    ok((await docRow("pc"))?.message?.startsWith("resume held"), "doctor row still says the resume is held");
    ok(/\[resume\] pq: resume hold dropped — could not confirm the pane is untouched/.test(serverLog) && !onDisk("pq").runtime?.resumeHeld, "a carried hold with no recorded screen is dropped (logged), never baselined on the current screen");
    const typeInto = (id, line) => { tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-${id}`, "-l", "--", line]); tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-${id}`, "Enter"]); };
    // pu's pane is typed into meanwhile (no Enter: the screen changes, no command runs).
    tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-pu`, "-l", "--", "echo typed-by-hand"]);
    ok(await waitFor(() => /\[resume\] pu: resume hold dropped — the pane changed while \.hadron\/config\.json did not parse \(the pane's screen changed since it was created \(typed in, or the shell printed something late\)\)/.test(serverLog), 10000), "pu: typed into → hold dropped, worded as a screen change (logged)");
    // pv: a command RUN while held (typed + Enter): the shell ran a program.
    typeInto("pv", "echo ran-by-hand");
    ok(await waitFor(() => /\[resume\] pv: resume hold dropped — the pane changed while \.hadron\/config\.json did not parse \((its shell ran a command|the pane's screen changed since it was created[^)]*\))\)/.test(serverLog), 10000), "pv: a command run while held → hold dropped (logged)");
    // pm: a mouse wheel turn up on its terminal (tmux `mouse on`) puts the pane
    // in copy mode — not a use, but nothing may be typed into it.
    tmuxS(["set-option", "-t", `hadron-${WS_NAME}-pm`, "mouse", "on"]);
    tmuxS(["set-option", "-t", `hadron-${WS_NAME}-pg`, "mouse", "on"]);
    const wsOf = async (id) => { const w = new WebSocket(`ws://127.0.0.1:${PORT}/ws?session=${id}&token=${encodeURIComponent(TOKEN)}`); await new Promise((res) => { w.once("open", res); w.once("error", res); setTimeout(res, 5000); }); return w; };
    const inMode = (id) => tmuxS(["display-message", "-t", `hadron-${WS_NAME}-${id}`, "-p", "#{pane_in_mode}"]).trim() === "1";
    const pmWs = await wsOf("pm"), pgWs = await wsOf("pg");
    await sleep(1500);
    pmWs.send(JSON.stringify({ type: "input", data: "\x1b[<64;10;5M" }));
    ok(await waitFor(() => inMode("pm"), 5000), "pm: wheel up on the terminal WS → the pane is in copy mode");

    writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));   // fixed by hand
    const heldRow = await docRow("pc");
    ok(!/does not parse/.test(heldRow?.message || ""), `doctor: once the file parses no row says it does not (${heldRow?.message})`);
    // Typed with tmux send-keys (not through Hadron's WS) between the release
    // and the paste: each leaves the screen as the hold recorded it.
    ok(await waitFor(() => /\[resume\] pr: \.hadron\/config\.json parses again/.test(serverLog), 10000), "pr: hold released");
    if (/\[resume\] pg: \.hadron\/config\.json parses again/.test(serverLog)) pgWs.send(JSON.stringify({ type: "input", data: "\x1b[<64;10;5M" }));
    typeInto("pr", "ls /"); typeInto("pd", "cd /tmp; export FOO=1; clear"); typeInto("pb", "bash");
    await sleep(400);
    typeInto("pr", "clear"); typeInto("pb", "clear");
    for (const [id, what] of [["pr", "ls / + clear"], ["pd", "cd /tmp; export FOO=1; clear"], ["pb", "bash + clear"]]) {
      ok(await waitFor(() => new RegExp(`\\[resume\\] ${id}: resume hold dropped — the pane changed after \\.hadron/config\\.json was fixed`).test(serverLog), 10000), `${id}: ${what} between release and paste → nothing typed (logged)`);
    }
    // pe: text typed between the paste and the Enter → the Enter is kept back.
    const pePane = () => tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-pe`, "-p", "-J"]);
    ok(await waitFor(() => /--resume/.test(pePane()), 10000), "pe: the resume line is pasted");
    tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-pe`, "-l", "--", " #gap"]);
    ok(await waitFor(() => /\[resume\] pe: resume hold dropped — .*Enter was not sent/.test(serverLog), 10000), "pe: typed between the paste and the Enter → Enter not sent (logged)");
    await sleep(2500);
    ok(resumesOf(SID_PR) + resumesOf(SID_PD) + resumesOf(SID_PB) + resumesOf(SID_PE) === 0, "pr / pd / pb / pe: nothing launched");
    for (const id of ["pr", "pd", "pb"]) {
      const pane = tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-${id}`, "-p", "-J"]);
      ok(!/--resume/.test(pane) && !onDisk(id).runtime?.restoreAttempt && !onDisk(id).runtime?.resumeHeld, `${id}: nothing typed, no restore attempt counted, no hold left`);
    }
    for (const id of ["pu", "pr", "pd", "pb", "pe"]) {
      const row = await docRow(id);
      ok(row?.level === "yellow" && /resume was held and not sent/.test(row?.message || ""), `doctor row for ${id}: yellow "resume was held and not sent" (${row?.level}: ${row?.message})`);
    }
    ok(await waitFor(() => resumesOf(SID_PC) === 1, 15000), "fixed by hand → pc resumed automatically through its launcher (--x --resume <id>)");
    ok(/\[resume\] pc: \.hadron\/config\.json parses again — resuming the held session/.test(serverLog), "log says the held session is resumed");
    ok(await waitFor(() => onDisk("pc").runtime?.restoreAttempt?.state === "ready", 15000), `pc: restoreAttempt ready (${onDisk("pc").runtime?.restoreAttempt?.state})`);
    ok(!onDisk("pc").runtime?.resumeHeld, "the hold is gone from the checkpoint");
    // Its resumeCommand follows through the same delivery, unguarded (claude owns the pane by then).
    ok(await waitFor(() => /\/rc/.test(tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-pc`, "-p", "-J"])), 15000), "pc: the resumeCommand reached the pane after the resume");
    ok(await waitFor(() => /\[resume\] pc: sent resumeCommand "\/rc"/.test(serverLog), 5000) && !/\[resume\] pc: resume hold dropped/.test(serverLog) && !/\[resume\] pc: resumeCommand .*not sent/.test(serverLog), "pc: logged as sent, never refused");
    await sleep(1000);
    ok(resumesOf(SID_PC) === 1 && resumesOf(SID_PU) === 0, "exactly one launch for pc, none for pu");
    for (const id of ["pk", "pj"]) ok(!/--resume/.test(tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-${id}`, "-p", "-J"])) && resumesOf(id === "pk" ? SID_PK : SID_PJ) === 0, `${id}: nothing typed into the pane that replaced the held one`);
    ok(readFileSync(RC_LOG, "utf-8").split("\n").includes("/rc"), "pc: its claude (painting the ❯ prompt) read the line /rc");
    // pf: its claude never shows the prompt → the resumeCommand is refused,
    // nothing typed: bash never runs it after that claude exits.
    ok(await waitFor(() => /\[resume\] pf: resumeCommand .* not sent — claude's prompt did not show within 3 s/.test(serverLog), 30000), "pf: no claude prompt on screen → resumeCommand not sent (logged)");
    const pfCmd = () => tmuxS(["display-message", "-t", `hadron-${WS_NAME}-pf`, "-p", "#{pane_current_command}"]).trim();
    await sleep(4500);   // past the 3 polls that clear a refusal of the resume itself
    let pfRow = await docRow("pf");
    ok(pfCmd() === "claude" && pfRow?.level === "yellow" && /^resumeCommand was not sent — claude's prompt did not show/.test(pfRow?.message || ""), `doctor row for pf while its claude is up: yellow "resumeCommand was not sent" (${pfCmd()}; ${pfRow?.level}: ${pfRow?.message})`);
    ok(await waitFor(() => pfCmd() === "bash", 45000), "pf: its claude exited, the pane is at bash");
    await sleep(1500);
    ok(!existsSync(MARK) && !/RCRAN/.test(tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-pf`, "-p", "-J", "-S", "-200"])), "pf: the resumeCommand never reached the tty (no marker, not on screen)");
    ok(/^resumeCommand was not sent/.test((await docRow("pf"))?.message || ""), "pf: the row stays after claude ran and exited");
    const pfWs = await wsOf("pf");
    pfWs.send(JSON.stringify({ type: "input", data: "x" }));
    await sleep(1000);
    ok(!/resumeCommand was not sent/.test((await docRow("pf"))?.message || ""), "pf: a key typed in the agent's terminal acknowledges it — the row goes");
    pfWs.close();
    // pm: still in copy mode — the hold stays, nothing typed, no attempt spent,
    // the doctor says to press q; copy mode is never cancelled for the operator.
    ok(inMode("pm") && onDisk("pm").runtime?.resumeHeld?.paneHash && resumesOf(SID_PM) === 0 && !onDisk("pm").runtime?.restoreAttempt, "pm: in copy mode after the fix → hold kept, nothing launched, no attempt counted, copy mode left alone");
    ok(!/--resume/.test(tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-pm`, "-p", "-J"])), "pm: nothing typed into the pane");
    const pmRow = await docRow("pm");
    ok(pmRow?.level === "yellow" && /resume held: .*the pane is in copy mode \(scrolled back\) — press q in it/.test(pmRow?.message || ""), `doctor row for pm: yellow, copy mode — press q (${pmRow?.level}: ${pmRow?.message})`);
    // pg: copy mode entered between the release and the paste → not now: the
    // hold is back, no attempt spent.
    ok(await waitFor(() => /\[resume\] pg: the pane is in copy mode \(scrolled back\) — press q in it — the resume stays held until it leaves copy mode/.test(serverLog), 10000), "pg: copy mode between the release and the paste → the resume stays held (logged)");
    ok(inMode("pg") && onDisk("pg").runtime?.resumeHeld?.paneHash && resumesOf(SID_PG) === 0 && !onDisk("pg").runtime?.restoreAttempt, "pg: hold back on the checkpoint, nothing launched, no attempt counted");
    // q (here: tmux's cancel) leaves copy mode → each resumes once.
    for (const [id, sid] of [["pm", SID_PM], ["pg", SID_PG]]) {
      tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-${id}`, "-X", "cancel"]);
      ok(await waitFor(() => resumesOf(sid) === 1, 15000) && await waitFor(() => onDisk(id).runtime?.restoreAttempt?.state === "ready", 15000), `${id}: out of copy mode → resumed once, restoreAttempt ready`);
    }
    pmWs.close(); pgWs.close();
    // px: resumed, its claude exits after 3 s — inside the wait before the
    // resumeCommand. The pane is at bash by then: nothing is typed into it.
    const pxPane = () => tmuxS(["capture-pane", "-t", `hadron-${WS_NAME}-px`, "-p", "-J", "-S", "-200"]);
    ok(await waitFor(() => argvLines().includes(`--brief --resume ${SID_PX}`), 15000), "px: resumed through its launcher");
    ok(await waitFor(() => /\[resume\] px: resumeCommand "echo RCSENT-INTO-SHELL" not sent — claude is no longer running/.test(serverLog), 20000), "px: claude exited inside the wait → resumeCommand not sent (logged)");
    await sleep(1500);
    ok(!/RCSENT-INTO-SHELL/.test(pxPane()) && !/\[resume\] px: sent resumeCommand/.test(serverLog), "px: nothing typed at the bash prompt, never logged as sent");
    const pxRow = await docRow("px");
    ok(pxRow?.level === "yellow" && /resumeCommand was not sent — claude is no longer running/.test(pxRow?.message || ""), `doctor row for px: yellow, the resumeCommand was not sent (${pxRow?.level}: ${pxRow?.message})`);
    // pu: the operator starts claude by hand after the refusal; once it is seen
    // up, the refusal is history — its row does not come back after claude exits.
    ok(/resume was held and not sent/.test((await docRow("pu"))?.message || ""), "pu: refusal row before claude is started by hand");
    tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-pu`, "C-u"]);   // the line typed earlier, unsent
    typeInto("pu", "claude");
    ok(await waitFor(() => /^claude/.test(tmuxS(["display-message", "-t", `hadron-${WS_NAME}-pu`, "-p", "#{pane_current_command}"]).trim()), 5000), "pu: claude runs in the pane");
    await sleep(5000);
    tmuxS(["send-keys", "-t", `hadron-${WS_NAME}-pu`, "C-c"]);
    ok(await waitFor(() => tmuxS(["display-message", "-t", `hadron-${WS_NAME}-pu`, "-p", "#{pane_current_command}"]).trim() === "bash", 5000), "pu: back at bash");
    const puRow = await docRow("pu");
    ok(!/resume was held and not sent/.test(puRow?.message || ""), `pu: no refusal row after claude ran by hand and exited (${puRow?.level}: ${puRow?.message})`);
    ok(![SID_PC, SID_PU, SID_PR, SID_PW, SID_PD, SID_PB, SID_PE, SID_PZ, SID_PK, SID_PJ, SID_PX, SID_PF, SID_PM, SID_PG, SID_PV].some((sid) => serverLog.includes(sid)), "server log never carries a session id");
    ok(!((await docRow("pc"))?.message || "").startsWith("resume held"), "doctor row no longer says held");
  }
  await stop("SIGKILL");
  // A healthy boot (next machine boot: panes gone) resumes through the custom launcher once.
  for (const id of ["pc", "pu", "pn", "pr", "pa", "pq", "pw", "pd", "pb", "pe", "pz", "pk", "pj", "px", "pf", "pm", "pg", "pv"]) { try { tmuxS(["kill-session", "-t", `hadron-${WS_NAME}-${id}`]); } catch {} }
  for (const id of ["pu", "pn", "pr", "pa", "pq", "pw", "pd", "pb", "pe", "pz", "pk", "pj", "px", "pf", "pm", "pg", "pv"]) rmSync(join(HD, "agents", `${id}.json`), { force: true });
  serverLog = "";
  boot("persist-2");
  ok(await waitUp(), "healthy boot (new boot id)");
  ok(await waitFor(() => resumesOf(SID_PC) === 2, 15000), "healthy boot: pc resumed through cc-x");
  await sleep(3000);
  ok(resumesOf(SID_PC) === 2 && !/resume held/.test(serverLog), "exactly one launch on the healthy boot, no hold");
  await stop("SIGKILL");
  rmSync(join(HD, "agents", "pc.json"), { force: true });
  try { tmuxS(["kill-session", "-t", `hadron-${WS_NAME}-pc`]); } catch {}

  // A held pane while tmux does not answer (the server SIGSTOPped): the hold's
  // poll asks once (a timeout) and waits for the next poll — never a second
  // synchronous tmux call after a timeout (each blocks the server up to 5 s).
  console.log("\n2b. a held resume while tmux does not answer stalls the server one tmux timeout at most");
  writeFileSync(CONFIG, "");
  seedAgent("ph", true);
  serverLog = "";
  boot("persist-3");
  ok(await waitUp(), "server up (broken config, one held agent)");
  ok(await waitFor(() => onDisk("ph").runtime?.resumeHeld?.paneHash, 15000), "ph: held, its screen recorded");
  await sleep(3500);
  const tmuxPid = Number(tmuxS(["display-message", "-p", "#{pid}"]).trim());
  let worst = 0;
  try {
    process.kill(tmuxPid, "SIGSTOP");
    const t0 = Date.now();
    while (Date.now() - t0 < 14000) {
      const s0 = Date.now();
      try { await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(20000) }); } catch {}
      worst = Math.max(worst, Date.now() - s0);
      await sleep(100);
    }
  } finally { process.kill(tmuxPid, "SIGCONT"); }
  ok(worst < 7500, `the server answered within one tmux timeout throughout (worst /api/health ${worst} ms)`);
  ok(await waitFor(() => onDisk("ph").runtime?.resumeHeld?.paneHash && !/\[resume\] ph: resume hold dropped/.test(serverLog), 8000), "ph: still held once tmux answers again (a stall is not a use)");
  await stop("SIGKILL");
  rmSync(join(HD, "agents", "ph.json"), { force: true });
  try { tmuxS(["kill-session", "-t", `hadron-${WS_NAME}-ph`]); } catch {}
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
