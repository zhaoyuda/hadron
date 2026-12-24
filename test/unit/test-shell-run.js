/**
 * ▷ Run from the chat view — POST /api/sessions/:id/shell-run {text, shell?}
 * types a shell-language code block into one of the agent's shell tabs
 * (tmux sub-session <prefix>-<id>-sh<N>, cwd = the agent's) and presses
 * Enter. It never types into the agent's own pane, refuses a tab whose
 * foreground is not a shell at its prompt (409 busy), and checks the text
 * with server/shell-run.js — the same character rule the client offers Run
 * by (client/chat.js CHAT_RUN_CHAR; this suite fails when the two differ).
 *
 * Private tmux server (HADRON_TMUX_SOCKET, TMUX unset); the agent is a plain
 * shell agent. What reached each pane is read back with capture-pane, and a
 * fixture NAMED bash logs the raw bytes it is typed (one bracketed paste).
 *
 * Run: node test/unit/test-shell-run.js
 * Requires: tmux on PATH.
 */
import "./hadron-home.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { RUN_CHAR, shellRunError, SHELL_RUN_MAX_CHARS, SHELL_RUN_MAX_LINES } from "../../server/shell-run.js";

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

console.log("1. the rule — server and client agree");
{
  const src = readFileSync(join(REPO, "client", "chat.js"), "utf-8");
  const m = src.match(/^const CHAT_RUN_CHAR = "((?:[^"\\]|\\.)*)";$/m);
  const clientChar = m ? JSON.parse(`"${m[1]}"`) : null;
  ok(clientChar !== null && clientChar === RUN_CHAR, "client/chat.js CHAT_RUN_CHAR is server/shell-run.js RUN_CHAR character for character");
  ok(shellRunError("ls -la") === null && shellRunError("grep 你好 文件。txt") === null, "plain ASCII and CJK commands pass");
  ok(shellRunError("cd /tmp\nls -la\n\necho done") === null, "several lines pass (an empty line too)");
  for (const [bad, why] of [["", "empty"], ["   ", "blank"], ["ls\u0007", "a control character"], ["ls\u2028rm x", "U+2028"], ["ls  -la", "two spaces in a row"],
    ["\tls", "a tab"], [" ls", "a leading space"], ["ls\u200b", "a zero-width space"], ["ls \u3164", "a Hangul filler"], ["x".repeat(SHELL_RUN_MAX_CHARS + 1), `over ${SHELL_RUN_MAX_CHARS} chars`],
    [Array.from({ length: SHELL_RUN_MAX_LINES + 1 }, (_, i) => `echo ${i}`).join("\n"), `over ${SHELL_RUN_MAX_LINES} lines`], [42, "not a string"]]) {
    ok(typeof shellRunError(bad) === "string", `refused: ${why}`);
  }
}

// ── the real boundary ──
const PORT = await new Promise((res, rej) => {
  const srv = createServer(); srv.on("error", rej);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;
const T = mkdtempSync(join(tmpdir(), "hadron-shellrun-"));
const SOCK = join(T, "tmux.sock");
const HOME = join(T, "home");
const FIX = join(T, "bin");
const WS = join(T, "ws");
const KEYLOG = join(T, "paste.log");
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
for (const d of [HOME, FIX, WS, join(WS, "a1"), join(WS, ".hadron")]) mkdirSync(d, { recursive: true });
writeFileSync(join(HOME, ".bashrc"), "PS1='$ '\n");
// Logs the raw bytes it is typed, with bracketed paste switched on (what bash's
// readline asks for); run as `exec -a bash` so tmux names it a shell.
const RAWFIX = join(FIX, "rawlog.py");
writeFileSync(RAWFIX, `import os, sys, tty
tty.setraw(0)
os.write(1, b"\\x1b[?2004h$ ")
with open(sys.argv[1], "ab", buffering=0) as f:
    while True:
        b = os.read(0, 4096)
        if not b: break
        f.write(b)
`);
chmodSync(RAWFIX, 0o755);
writeFileSync(join(WS, ".hadron", "config.json"), JSON.stringify({ name: "shellrun", groups: ["Workers"] }, null, 2));
const tenv = { ...process.env, HOME };
delete tenv.TMUX;
function tmuxS(args) { return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tenv }); }
function tmuxSafe(args) { try { return tmuxS(args).trim(); } catch { return null; } }
const sessOf = (id, sh) => `hadron-${WS_NAME}-${id}${sh ? `-${sh}` : ""}`;
const cap = (name) => tmuxSafe(["capture-pane", "-t", name, "-p", "-S", "-200"]) || "";
const count = (hay, needle) => hay.split(needle).length - 1;
let server, TOKEN, serverLog = "";
function bootServer() {
  const env = {
    ...process.env, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: process.env.PATH,
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "shellrun-boot", INVOCATION_ID: "", XPC_SERVICE_NAME: "",
  };
  delete env.TMUX; delete env.TMUX_PANE;
  server = spawn("node", [join(REPO, "server", "index.js"), WS], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
}
async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) { const h = await r.json(); if (h.pid === server.pid) return h; throw new Error(`port ${PORT} is owned by pid ${h.pid}`); }
    } catch (e) { if (/owned by/.test(e.message)) throw e; }
    await sleep(100);
  }
  throw new Error("server did not come up");
}
async function killServer() {
  if (!server || server.exitCode !== null) return;
  const gone = new Promise((r) => server.once("exit", r));
  server.kill("SIGKILL");
  await gone;
}
const H = () => ({ "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: BASE });
const api = async (method, p, body, headers = H()) => {
  const r = await fetch(`${BASE}${p}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const run = (id, body) => api("POST", `/api/sessions/${id}/shell-run`, body);

async function main() {
  bootServer();
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
  const r = await api("POST", "/api/sessions", { name: "sr-a1", cwd: join(WS, "a1"), launchCommand: "shell", group: "Workers" });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = r.json.id;
  ok(await until(() => tmuxSafe(["has-session", "-t", sessOf(id)]) !== null, 8000), "the agent's own tmux session is up");

  console.log("\n2. refusals");
  {
    const noTok = await api("POST", `/api/sessions/${id}/shell-run`, { text: "ls", shell: "sh1" }, { "Content-Type": "application/json", Origin: BASE });
    ok(noTok.status === 401, `no token → 401 (${noTok.status})`);
    ok((await run("no-such-agent", { text: "ls", shell: "sh1" })).status === 404, "unknown agent → 404");
    for (const [text, why] of [["ls\u001b[2J", "a control character"], ["ls\u2028rm -rf x", "U+2028"], ["x".repeat(SHELL_RUN_MAX_CHARS + 1), "over the length cap"],
      [Array.from({ length: SHELL_RUN_MAX_LINES + 1 }, (_, i) => `echo ${i}`).join("\n"), "over the line cap"]]) {
      const b = await run(id, { text, shell: "sh9" });
      ok(b.status === 400 && typeof b.json?.error === "string", `${why} → 400 (${b.status})`);
    }
    for (const shell of ["vim-1", "sh0", "../x", 7]) ok((await run(id, { text: "ls", shell })).status === 400, `shell ${JSON.stringify(shell)} → 400`);
    ok(tmuxSafe(["has-session", "-t", sessOf(id, "sh9")]) === null, "no tab was opened for a refused text");
  }

  console.log("\n3. typed into the shell tab, once, never into the agent's pane");
  {
    const t0 = Date.now();
    const a = await run(id, { text: "echo RUN_$((6*7))_MARK", shell: "sh1" });
    ok(a.status === 200 && a.json?.ok && a.json.shell === "sh1" && a.json.created === true, `200, sh1 opened by the route (${a.status} ${JSON.stringify(a.json)}, ${Date.now() - t0} ms)`);
    const out = await until(() => { const c = cap(sessOf(id, "sh1")); return count(c, "RUN_42_MARK") >= 1 ? c : null; }, 8000);
    ok(out && count(out, "RUN_42_MARK") === 1 && count(out, "echo RUN_$((6*7))_MARK") === 1, "the shell ran it: the command once, its output once");
    ok(tmuxSafe(["display-message", "-t", sessOf(id, "sh1"), "-p", "#{pane_current_path}"]) === join(WS, "a1"), "the tab's cwd is the agent's");
    await sleep(400);
    ok(!/RUN_/.test(cap(sessOf(id))), "nothing reached the agent's own pane");
    const again = await run(id, { text: "echo SECOND_$((1+1))", shell: "sh1" });
    ok(again.status === 200 && again.json.created === false, "the same tab is reused while it is at its prompt");
    ok(await until(() => count(cap(sessOf(id, "sh1")), "SECOND_2") === 1, 6000), "…and the second command ran there");
  }

  console.log("\n4. a tab running something is busy");
  {
    tmuxS(["send-keys", "-t", sessOf(id, "sh1"), "sleep 30", "Enter"]);
    ok(await until(() => tmuxSafe(["display-message", "-t", sessOf(id, "sh1"), "-p", "#{pane_current_command}"]) === "sleep", 5000), "sh1's foreground is sleep");
    const b = await run(id, { text: "echo BUSY_MARK", shell: "sh1" });
    ok(b.status === 409 && b.json?.busy === true && b.json.command === "sleep" && b.json.shell === "sh1", `409 busy naming the command (${b.status} ${JSON.stringify(b.json)})`);
    await sleep(400);
    ok(!/BUSY_MARK/.test(cap(sessOf(id, "sh1"))), "nothing was typed into the busy tab");
    const c = await run(id, { text: "echo OTHER_$((2+3))", shell: "sh2" });
    ok(c.status === 200 && c.json.shell === "sh2", `another tab name works (${c.status})`);
    ok(await until(() => count(cap(sessOf(id, "sh2")), "OTHER_5") === 1, 6000), "…and ran there");
    const d = await run(id, { text: "echo AUTO_MARK" });
    ok(d.status === 200 && d.json.shell === "sh3", `no shell named → the lowest free tab (${d.json?.shell})`);
    tmuxS(["send-keys", "-t", sessOf(id, "sh1"), "C-c", ""]);
  }

  console.log("\n5. several lines arrive as one bracketed paste, then Enter");
  {
    const name = sessOf(id, "sh7");
    tmuxS(["new-session", "-d", "-s", name, "-c", join(WS, "a1"), `exec -a bash /usr/bin/python3 ${RAWFIX} ${KEYLOG}`]);
    ok(await until(() => tmuxSafe(["display-message", "-t", name, "-p", "#{pane_current_command}"]) === "bash", 5000), "the fixture runs as \"bash\"");
    await until(() => cap(name).includes("$"), 3000);
    const m = await run(id, { text: "cd /tmp\necho 第二行\nls -la", shell: "sh7" });
    ok(m.status === 200 && m.json.created === false, `200 (${m.status})`);
    const log = await until(() => { const b = existsSync(KEYLOG) ? readFileSync(KEYLOG) : Buffer.alloc(0); return b.includes(Buffer.from("\r")) && b.includes(Buffer.from("\x1b[201~")) ? b : null; }, 5000);
    const want = Buffer.concat([Buffer.from("\x1b[200~cd /tmp\recho 第二行\rls -la\x1b[201~"), Buffer.from("\r")]);
    const wantLf = Buffer.concat([Buffer.from("\x1b[200~cd /tmp\necho 第二行\nls -la\x1b[201~"), Buffer.from("\r")]);
    ok(log && (log.equals(want) || log.equals(wantLf)), `exactly one paste of the three lines, then one Enter (${log ? JSON.stringify(log.toString("utf-8")) : "nothing"})`);
  }

  console.log("\n6. logs");
  ok(/\[shell-run\] .*sh1/.test(serverLog), "the route logs what it did, naming the agent and tab");
  ok(!/RUN_\$|SECOND_|OTHER_|第二行|BUSY_MARK/.test(serverLog) && !serverLog.includes(TOKEN), "no command text and no token in the server log");
}

try {
  await main();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  await killServer();
  tmuxSafe(["kill-server"]);
  for (let end = Date.now() + 5000; ;) {
    try { rmSync(T, { recursive: true, force: true, maxRetries: 5 }); break; } catch (e) {
      if (Date.now() > end) { console.warn(`  (could not remove ${T}: ${e.code})`); break; }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
