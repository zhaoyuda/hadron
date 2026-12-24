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
import { RUN_CHAR, shellRunError, SHELL_RUN_MAX_CHARS, SHELL_RUN_MAX_LINES, paneOwnsTerminal, promptRowOk, pasteModeOf } from "../../server/shell-run.js";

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
  ok(shellRunError("ls -la") === null && shellRunError("grep 你好 文件。txt") === null && shellRunError("echo 한국어") === null, "plain ASCII, CJK and Hangul syllables pass");
  ok(shellRunError("cd /tmp\nls -la\n\necho done") === null, "several lines pass (an empty line too)");
  for (const [bad, why] of [["", "empty"], ["   ", "blank"], ["ls\u0007", "a control character"], ["ls\u2028rm x", "U+2028"], ["ls  -la", "two spaces in a row"],
    ["\tls", "a tab"], [" ls", "a leading space"], ["ls\u200b", "a zero-width space"], ["ls \u3164", "a Hangul filler"], ["x".repeat(SHELL_RUN_MAX_CHARS + 1), `over ${SHELL_RUN_MAX_CHARS} chars`],
    [Array.from({ length: SHELL_RUN_MAX_LINES + 1 }, (_, i) => `echo ${i}`).join("\n"), `over ${SHELL_RUN_MAX_LINES} lines`], [42, "not a string"],
    // history expansion: `!!`, `!$`, `!-1` re-run or splice an earlier command
    ["echo X!!", "a `!` (history expansion)"], ["!ls", "a leading `!`"],
    // a console block's output line run as a command
    ["$ ls\nrm -rf build", "a line starting \"$ \" (a console prompt left in)"],
    // combining marks / conjoining jamo draw on the character before them
    ["ls \u302e", "U+302E (Hangul tone mark)"], ["ls \u302f", "U+302F"], ["ls 中\u{16ff0}", "U+16FF0 (combining, Han script)"], ["ls 中\u{16ff1}", "U+16FF1"],
    ["ls \u1100\u1161", "a conjoining vowel jamo U+1161"], ["ls \u11a8", "a trailing jamo U+11A8"], ["ls \ud7b0", "U+D7B0 (jamo extended-B)"], ["ls \ud7fb", "U+D7FB"]]) {
    ok(typeof shellRunError(bad) === "string", `refused: ${why}`);
  }
}

console.log("\n1b. the pane's own shell owns the terminal (ps tpgid == pid), injectable exec");
{
  const fake = (out, fail) => async (cmd, args) => { fake.last = [cmd, ...args]; if (fail) throw new Error("ps failed"); return out; };
  ok(await paneOwnsTerminal(4242, fake("  4242  4242\n")) === true, "tpgid == pid → the shell owns it");
  ok(fake.last && fake.last[0] === "ps" && fake.last.join(" ").includes("tpgid=") && fake.last.join(" ").includes("4242"), `asks ps for tpgid of that pid (${fake.last && fake.last.join(" ")})`);
  ok(await paneOwnsTerminal(4242, fake("  5150  4242\n")) === false, "tpgid of a child (`bash s.sh`, su, a nested shell) → not owned");
  ok(await paneOwnsTerminal(4242, fake("")) === false, "no answer → not owned");
  ok(await paneOwnsTerminal(4242, fake("", true)) === false, "ps failing → not owned (fails closed)");
  ok(await paneOwnsTerminal("4242; rm", fake("4242 4242")) === false, "a non-numeric pid is never asked");
}

console.log("\n1c. the cursor row is a prompt with nothing typed after it");
{
  ok(promptRowOk("ubuntu@host:~/x$ ", 17, null) === true, "\"…$ \" with the cursor at its end → a prompt");
  ok(promptRowOk("% ", 2, null) === true && promptRowOk("root# ", 6, null) === true && promptRowOk("❯ ", 2, null) === true, "%, #, ❯ prompts");
  ok(promptRowOk("$ partial", 9, null) === false, "typed-but-unsent text after the prompt → not a prompt");
  ok(promptRowOk("$ partial", 2, null) === false, "…also with the cursor moved back over it");
  ok(promptRowOk("Password: ", 10, null) === false, "`read -p \"Password: \"` → not a prompt");
  ok(promptRowOk("", 0, null) === false, "an empty row (`read` with no prompt) → not a prompt");
  const learned = new Set(["➜  proj"]);
  ok(promptRowOk("➜  proj ", 8, learned) === true && promptRowOk("➜  proj ", 8, null) === false, "a prompt the tab showed after one of Run's own commands is learned");
  ok(promptRowOk("$ 中文", 6, null) === false && promptRowOk("中文$ ", 6, null) === true, "wide characters count as two cells");
}

console.log("\n1d. the shell's bracketed-paste switch, as it last set it");
{
  ok(pasteModeOf("hlh") === "on" && pasteModeOf("hl") === "off" && pasteModeOf("") === "unknown", "last toggle wins, none → unknown");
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
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "shellrun-boot", INVOCATION_ID: "", XPC_SERVICE_NAME: "", TMPDIR: T,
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

const fg = (name) => tmuxSafe(["display-message", "-t", name, "-p", "#{pane_current_command}"]);
const live = (name) => tmuxSafe(["has-session", "-t", `=${name}`]) !== null;
async function mkAgent(name, extra = {}) {
  const r = await api("POST", "/api/sessions", { name, cwd: join(WS, "a1"), launchCommand: "shell", group: "Workers", ...extra });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = r.json.id;
  await until(() => live(sessOf(id)), 8000);
  return id;
}
// a run tab's shell is back at its prompt (cursor row "$ ")
const atPrompt = (name) => until(() => { const c = (tmuxSafe(["capture-pane", "-t", name, "-p"]) || "").trimEnd().split("\n"); return /\$\s*$/.test(c[c.length - 1] || ""); }, 6000);

async function main() {
  bootServer();
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
  const id = await mkAgent("sr-a1");
  ok(live(sessOf(id)), "the agent's own tmux session is up");

  console.log("\n2. refusals");
  {
    const noTok = await api("POST", `/api/sessions/${id}/shell-run`, { text: "ls" }, { "Content-Type": "application/json", Origin: BASE });
    ok(noTok.status === 401, `no token → 401 (${noTok.status})`);
    ok((await run("no-such-agent", { text: "ls" })).status === 404, "unknown agent → 404");
    for (const [text, why] of [["ls\u001b[2J", "a control character"], ["ls\u2028rm -rf x", "U+2028"], ["x".repeat(SHELL_RUN_MAX_CHARS + 1), "over the length cap"],
      [Array.from({ length: SHELL_RUN_MAX_LINES + 1 }, (_, i) => `echo ${i}`).join("\n"), "over the line cap"], ["echo X!!", "a `!`"], ["$ ls\nrm -rf build", "a line starting \"$ \""]]) {
      const b = await run(id, { text });
      ok(b.status === 400 && typeof b.json?.error === "string", `${why} → 400 (${b.status})`);
    }
    for (const shell of ["vim-1", "sh0", "../x", 7]) ok((await run(id, { text: "ls", shell })).status === 400, `shell ${JSON.stringify(shell)} → 400`);
    ok(!(tmuxSafe(["ls", "-F", "#{session_name}"]) || "").split("\n").some((n) => n.startsWith(`${sessOf(id)}-`)), "no tab was opened for a refused request");
    const arch = await mkAgent("sr-arch");
    await api("DELETE", `/api/sessions/${arch}`);
    const ar = await run(arch, { text: "echo ARCH" });
    ok(ar.status === 404, `archived agent → 404 (${ar.status})`);
    ok(!(tmuxSafe(["ls", "-F", "#{session_name}"]) || "").split("\n").some((n) => n.startsWith(sessOf(arch))), "…and no tmux session was made for it");
  }

  let RT; // the agent's first run tab
  console.log("\n3. typed into a run tab, once, never into the agent's pane");
  {
    const t0 = Date.now();
    const a = await run(id, { text: "echo RUN_$((6*7))_MARK" });
    RT = a.json?.shell;
    ok(a.status === 200 && a.json?.ok && /^sh\d+$/.test(RT || "") && a.json.created === true, `200, a run tab opened by the route (${a.status} ${JSON.stringify(a.json)}, ${Date.now() - t0} ms)`);
    ok(a.json?.cwd === join(WS, "a1"), `the answer names the cwd it ran in (${a.json?.cwd})`);
    const out = await until(() => { const c = cap(sessOf(id, RT)); return count(c, "RUN_42_MARK") >= 1 ? c : null; }, 8000);
    ok(out && count(out, "RUN_42_MARK") === 1 && count(out, "echo RUN_$((6*7))_MARK") === 1, "the shell ran it: the command once, its output once");
    ok(tmuxSafe(["display-message", "-t", sessOf(id, RT), "-p", "#{pane_current_path}"]) === join(WS, "a1"), "the tab's cwd is the agent's");
    await sleep(400);
    ok(!/RUN_/.test(cap(sessOf(id))), "nothing reached the agent's own pane");
    await atPrompt(sessOf(id, RT));
    const again = await run(id, { text: "echo SECOND_$((1+1))", shell: RT });
    ok(again.status === 200 && again.json.shell === RT && again.json.created === false, `the same run tab is reused while it is at its prompt (${JSON.stringify(again.json)})`);
    ok(await until(() => count(cap(sessOf(id, RT)), "SECOND_2") === 1, 6000), "…and the second command ran there");
    const dry = await run(id, { text: "echo DRY_MARK\necho TWO", dryRun: true });
    ok(dry.status === 200 && dry.json.dryRun === true && dry.json.shell === RT && dry.json.cwd === join(WS, "a1"), `dryRun names the tab and its live cwd (${JSON.stringify(dry.json)})`);
    await sleep(300);
    ok(!/DRY_MARK/.test(cap(sessOf(id, RT))), "…and types nothing");
  }

  console.log("\n4. a run tab running something is never typed into");
  {
    await atPrompt(sessOf(id, RT));
    tmuxS(["send-keys", "-t", sessOf(id, RT), "sleep 30", "Enter"]);
    ok(await until(() => fg(sessOf(id, RT)) === "sleep", 5000), "the run tab's foreground is sleep");
    const b = await run(id, { text: "echo BUSY_$((1+4))", shell: RT });
    ok(b.status === 200 && b.json.shell !== RT, `busy → another run tab (${b.status} ${JSON.stringify(b.json)})`);
    await sleep(400);
    ok(!/BUSY_/.test(cap(sessOf(id, RT))), "nothing was typed into the busy tab");
    ok(await until(() => count(cap(sessOf(id, b.json.shell)), "BUSY_5") === 1, 6000), "…it ran in the other one");
    tmuxS(["send-keys", "-t", sessOf(id, RT), "C-c", ""]);
    await atPrompt(sessOf(id, RT));
  }

  console.log("\n5. a program of the shell reading the terminal (gate: the pane's shell owns it)");
  {
    // `bash -c 'read -p …'`: pane_current_command is "bash", a shell — the old
    // gate typed the command into the password prompt.
    tmuxS(["send-keys", "-t", sessOf(id, RT), "bash -c 'read -p \"Password: \" x; echo GOT=[$x]'", "Enter"]);
    ok(await until(() => /Password: $/.test(cap(sessOf(id, RT)).trimEnd() + " "), 5000), "a nested bash shows \"Password: \" in the run tab");
    const r = await run(id, { text: "echo LEAK_ONE", shell: RT });
    ok(r.status !== 200 || r.json.shell !== RT, `not typed into the tab whose nested shell reads a password (${r.status} ${r.json?.shell})`);
    await sleep(500);
    ok(!/LEAK_ONE/.test(cap(sessOf(id, RT))), "…the password prompt got nothing");
    tmuxS(["send-keys", "-t", sessOf(id, RT), "C-c", ""]);
    await atPrompt(sessOf(id, RT));
    // the `read` builtin in the pane's own shell: tpgid == pid, but the row is
    // "Password: " — not a prompt
    tmuxS(["send-keys", "-t", sessOf(id, RT), "read -p 'Password: ' x", "Enter"]);
    ok(await until(() => /Password:\s*$/.test(cap(sessOf(id, RT)).trimEnd()), 5000), "the shell's own `read` shows \"Password: \"");
    const r2 = await run(id, { text: "echo LEAK_TWO", shell: RT });
    ok(r2.status !== 200 || r2.json.shell !== RT, `not typed into the shell's own \`read\` (${r2.status} ${r2.json?.shell})`);
    await sleep(500);
    ok(!/LEAK_TWO/.test(cap(sessOf(id, RT))), "…the `read` got nothing");
    tmuxS(["send-keys", "-t", sessOf(id, RT), "C-c", ""]);
    await atPrompt(sessOf(id, RT));
  }

  console.log("\n6. text typed at the prompt and not sent");
  {
    tmuxS(["send-keys", "-t", sessOf(id, RT), "-l", "partial"]);
    await until(() => /\$ partial\s*$/.test(cap(sessOf(id, RT)).trimEnd()), 3000);
    const r = await run(id, { text: "echo JOINED", shell: RT });
    ok(r.status !== 200 || r.json.shell !== RT, `not typed after the operator's unsent text (${r.status} ${r.json?.shell})`);
    await sleep(500);
    ok(!/partialecho|JOINED/.test(cap(sessOf(id, RT))), "…the row still holds only \"partial\"");
    tmuxS(["send-keys", "-t", sessOf(id, RT), "C-u", ""]);
  }

  console.log("\n7. only tabs Run opened itself — never an operator's tab");
  {
    const opName = sessOf(id, "sh9");
    tmuxS(["new-session", "-d", "-s", opName, "-c", join(WS, "a1")]);
    await atPrompt(opName);
    const r = await run(id, { text: "echo OPERATOR_TAB", shell: "sh9" });
    ok(r.status === 200 && r.json.shell !== "sh9", `a tab the operator opened is not a run tab (${r.status} ${r.json?.shell})`);
    await sleep(500);
    ok(!/OPERATOR_TAB/.test(cap(opName)), "…nothing typed into it");
    tmuxSafe(["kill-session", "-t", `=${opName}`]);
  }

  console.log("\n8. at most 3 run tabs per agent");
  {
    const cid = await mkAgent("sr-cap");
    const names = [];
    for (let i = 0; i < 3; i++) {
      const r = await run(cid, { text: "sleep 30" });
      ok(r.status === 200 && r.json.created === true, `run tab ${i + 1} (${r.status} ${r.json?.shell})`);
      names.push(r.json?.shell);
      await until(() => fg(sessOf(cid, r.json?.shell)) === "sleep", 5000);
    }
    const r4 = await run(cid, { text: "echo FOURTH" });
    ok(r4.status === 409 && r4.json?.busy === true, `all three busy → 409 busy (${r4.status} ${JSON.stringify(r4.json)})`);
    const subs = (tmuxSafe(["ls", "-F", "#{session_name}"]) || "").split("\n").filter((n) => n.startsWith(`${sessOf(cid)}-`));
    ok(subs.length === 3, `…and no fourth tab was opened (${subs.length})`);
    for (const n of names) tmuxSafe(["kill-session", "-t", `=${sessOf(cid, n)}`]);
  }

  console.log("\n9. a tab name that is another agent's own session");
  {
    const base = await mkAgent("sr-col");
    const other = await mkAgent("sr-col sh1");
    ok(other === `${base}-sh1`, `agent "sr-col sh1" → id ${other}`);
    await atPrompt(sessOf(other));
    const r = await run(base, { text: "echo COLLIDE_$((3*3))", shell: "sh1" });
    ok(r.status === 200 && r.json.shell !== "sh1", `never sr-col's "sh1" = sr-col-sh1's own pane (${r.status} ${r.json?.shell})`);
    await sleep(500);
    ok(!/COLLIDE_/.test(cap(sessOf(other))), "…nothing typed into agent sr-col-sh1's pane");
    // archived (record on disk, session gone): the name is still skipped
    const base2 = await mkAgent("sr-col2");
    const other2 = await mkAgent("sr-col2 sh1");
    await api("DELETE", `/api/sessions/${other2}`);
    await until(() => !live(sessOf(other2)), 3000);
    const r2 = await run(base2, { text: "echo SKIP" });
    ok(r2.status === 200 && r2.json.shell !== "sh1", `an archived agent's id is skipped too (${r2.json?.shell})`);
    ok(!live(sessOf(other2)), "…no session under the archived agent's name");
  }

  console.log("\n10. two Runs at once");
  {
    const eid = await mkAgent("sr-conc");
    const [x, y] = await Promise.all([run(eid, { text: "echo CONC_A_$((1+1))" }), run(eid, { text: "echo CONC_B_$((2+2))" })]);
    ok(x.status === 200 && y.status === 200, `both answered 200 on a fresh agent (${x.status} ${y.status})`);
    const all = async () => (tmuxSafe(["ls", "-F", "#{session_name}"]) || "").split("\n").filter((n) => n.startsWith(`${sessOf(eid)}-`)).map(cap).join("\n");
    ok(await until(async () => count(await all(), "CONC_A_2") === 1 && count(await all(), "CONC_B_4") === 1, 8000), "…each ran exactly once");
    // on an existing tab: the second waits for the first to be running, then
    // goes elsewhere — never typeahead behind a command in flight
    await atPrompt(sessOf(eid, x.json.shell));
    const [p, q] = await Promise.all([run(eid, { text: "sleep 2; echo SLOW_DONE", shell: x.json.shell }), run(eid, { text: "echo FAST_$((5+5))", shell: x.json.shell })]);
    ok(p.status === 200 && q.status === 200 && p.json.shell !== q.json.shell, `the second went to another tab (${p.json?.shell} / ${q.json?.shell})`);
    ok(await until(async () => count(await all(), "FAST_10") === 1, 6000), "…and ran there once");
  }

  console.log("\n11. multi-line needs a shell that turns on bracketed paste");
  {
    tmuxS(["set-option", "-g", "default-shell", "/bin/dash"]);
    const did = await mkAgent("sr-dash");
    const one = await run(did, { text: "echo DASH_$((2*3))" });
    ok(one.status === 200, `single line into dash works (${one.status} ${JSON.stringify(one.json)})`);
    ok(await until(() => count(cap(sessOf(did, one.json?.shell)), "DASH_6") === 1, 6000), "…and ran");
    await atPrompt(sessOf(did, one.json?.shell));
    const m = await run(did, { text: "read x\necho LINE2_RAN" });
    ok(m.status === 409 && m.json?.multiline === true && /bracketed paste/.test(m.json.error || ""), `two lines into dash → 409 multiline (${m.status} ${JSON.stringify(m.json)})`);
    await sleep(500);
    ok(!/LINE2_RAN|read x/.test(cap(sessOf(did, one.json?.shell))), "…nothing typed");
    tmuxS(["set-option", "-g", "default-shell", "/bin/bash"]);
  }

  console.log("\n12. several lines arrive as one bracketed paste, then Enter");
  {
    // A run tab whose "shell" is a fixture NAMED bash that switches bracketed
    // paste on and logs the raw bytes it is typed.
    const wrap = join(FIX, "bash");
    writeFileSync(wrap, `#!/bin/bash\nexec -a bash /usr/bin/python3 ${RAWFIX} ${KEYLOG}\n`);
    chmodSync(wrap, 0o755);
    const fid = await mkAgent("sr-raw");
    tmuxS(["set-option", "-g", "default-shell", wrap]);
    const m = await run(fid, { text: "cd /tmp\necho 第二行\nls -la" });
    tmuxS(["set-option", "-g", "default-shell", "/bin/bash"]);
    ok(m.status === 200 && m.json.created === true, `200 (${m.status} ${JSON.stringify(m.json)})`);
    const log = await until(() => { const b = existsSync(KEYLOG) ? readFileSync(KEYLOG) : Buffer.alloc(0); return b.includes(Buffer.from("\r")) && b.includes(Buffer.from("\x1b[201~")) ? b : null; }, 5000);
    const want = Buffer.concat([Buffer.from("\x1b[200~cd /tmp\recho 第二行\rls -la\x1b[201~"), Buffer.from("\r")]);
    const wantLf = Buffer.concat([Buffer.from("\x1b[200~cd /tmp\necho 第二行\nls -la\x1b[201~"), Buffer.from("\r")]);
    ok(log && (log.equals(want) || log.equals(wantLf)), `exactly one paste of the three lines, then one Enter (${log ? JSON.stringify(log.toString("utf-8")) : "nothing"})`);
  }

  console.log("\n13. logs");
  ok(/\[shell-run\] sr-a1: /.test(serverLog), "the route logs what it did, naming the agent");
  ok(!/RUN_\$|SECOND_|BUSY_|第二行|LEAK_|JOINED|OPERATOR_TAB|COLLIDE_|CONC_|DASH_/.test(serverLog) && !serverLog.includes(TOKEN), "no command text and no token in the server log");

  console.log("\n14. after a restart a leftover tab is not a run tab");
  {
    await killServer();
    bootServer();
    await waitForServer();
    await atPrompt(sessOf(id, RT));
    const r = await run(id, { text: "echo AFTER_RESTART", shell: RT });
    ok(r.status === 200 && r.json.shell !== RT && r.json.created === true, `a new run tab is made (${r.status} ${r.json?.shell}, leftover ${RT})`);
    await sleep(500);
    ok(!/AFTER_RESTART/.test(cap(sessOf(id, RT))), "…nothing typed into the leftover");
  }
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
