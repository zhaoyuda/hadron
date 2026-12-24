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
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync, readdirSync, statSync, realpathSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { RUN_CHAR, shellRunError, SHELL_RUN_MAX_CHARS, SHELL_RUN_MAX_LINES, paneOwnsTerminal, promptRowOk, watchStateOf, PASTE_WATCH_PERL, bashRunRc, BASH_OK_FN } from "../../server/shell-run.js";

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
  // one line is one command LINE — and it must be complete
  ok(shellRunError("cd /tmp && ls; echo $(pwd)") === null && shellRunError("cat <<< hi") === null, "a full command line (`&&`, `;`, `$(…)`) and a `<<<` here-string pass");
  for (const [bad, why] of [["echo a \\", "a trailing backslash"], ["cat <<EOF", "a heredoc start"], ["cat <<-EOF > x", "a `<<-` heredoc start"], ["cat<<'X'", "a quoted heredoc start"]]) {
    const e = shellRunError(bad);
    ok(typeof e === "string" && /not a complete command line: it contains << \(heredoc\) or ends in \\ — run it as a block in an integrated tab or type it in the terminal/.test(e), `refused as not a complete command line: ${why} (${e})`);
  }
  // `<<` as arithmetic shift inside $(( … )) / (( … )) is complete; nested parens → unsure → refused
  ok(shellRunError("echo $((1<<3))") === null && shellRunError("(( x = 1 << 2 ))") === null, "a << shift inside $(( … )) / (( … )) passes");
  ok(typeof shellRunError("echo $(( (1)<<3 ))") === "string", "…a << inside nested parens is refused (a simple scan cannot tell)");
  // `^old^new` is quick substitution (history expansion) at a line's start
  ok(/history/.test(shellRunError("^a^b") || "") && /history/.test(shellRunError("echo x\n^a^b") || ""), "a line starting with ^ (quick substitution) is refused");
  ok(shellRunError("echo a^b") === null, "…a ^ elsewhere passes");
  ok(shellRunError("cat <<EOF\nhi\nEOF") === null, "…a heredoc as several lines goes the confirmed multi-line path");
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

console.log("\n1d. the watcher's state: paste switch + last prompt marker");
{
  ok(JSON.stringify(watchStateOf("hA")) === JSON.stringify({ paste: "on", mark: "prompt" }), "\"hA\" → paste on, at the prompt");
  ok(watchStateOf("lC").paste === "off" && watchStateOf("lC").mark === "command", "\"lC\" → paste off, a command started");
  ok(watchStateOf("").paste === "unknown" && watchStateOf("").mark === "none" && watchStateOf("--").mark === "none", "nothing seen → unknown / none");
}

console.log("\n1e. the watcher itself (perl): current state only, markers count only with the nonce");
{
  const D = mkdtempSync(join(tmpdir(), "hadron-watch-"));
  try {
    const nonce = "0123456789abcdef0123456789abcdef";
    const feed = (input) => {
      const sf = join(D, "state"), nf = join(D, "nonce");
      writeFileSync(sf, "", { mode: 0o600 }); writeFileSync(nf, nonce, { mode: 0o600 });
      execFileSync("perl", ["-e", PASTE_WATCH_PERL, sf, nf], { input });
      return { state: readFileSync(sf, "utf-8"), nonceLeft: existsSync(nf) };
    };
    const A = `\x1b]133;A;${nonce}\x07`, C = `\x1b]133;C;${nonce}\x07`;
    let r = feed(`${A}\x1b[?2004h$ `);
    ok(r.state === "hA", `prompt marker + paste on → "hA" (${JSON.stringify(r.state)})`);
    ok(!r.nonceLeft, "the nonce file is unlinked once read");
    ok(feed(`${A}\x1b[?2004h$ ls\x1b[?2004l${C}`).state === "lC", "Enter: paste off, command marker → \"lC\"");
    ok(feed(`${C}\x1b[?2004h\x1b]133;A;ffffffffffffffffffffffffffffffff\x07`).state === "hC", "a prompt marker with another nonce is never a prompt");
    ok(feed(`${C}\x1b]133;A\x07\x1b[?2004h`).state === "hC", "…nor one with no nonce");
    // a terminal's own shell integration in ~/.bashrc (VS Code, WezTerm, iTerm2,
    // kitty): bare 133;A/B/C/D around the prompt and the command move nothing
    ok(feed(`${A}\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07\x1b[?2004h`).state === "hA", "bare 133;A/B/D after the tab's prompt marker leave it at the prompt");
    ok(feed(`${A}\x1b[?2004h\x1b]133;C\x07`).state === "hA", "…and a bare 133;C is no command start");
    ok(feed(`${A}\x1b]133;B;${nonce}\x07`).state === "-A", "only A and C carry a meaning, with the nonce too");
    ok(feed(`${C}${"x".repeat(4086)}${A}\x1b[?2004h`).state === "hA" && feed(`${A}${"x".repeat(4090)}${C}`).state === "-C", "a marker split across two 4096-byte reads is seen");
    const big = "\x1b[?2004h\x1b[?2004l".repeat(150000) + `${A}\x1b[?2004h`;
    r = feed(big);
    ok(r.state === "hA" && r.state.length === 2, `300 000 toggles → still 2 bytes (${r.state.length})`);
  } finally { rmSync(D, { recursive: true, force: true }); }
}

console.log("\n1f. the run tab's bash rcfile");
{
  const rc = bashRunRc("0123456789abcdef0123456789abcdef", "/tmp/hadron-run-1-abc/rc-x");
  ok(rc.startsWith("command rm -f -- '/tmp/hadron-run-1-abc/rc-x'"), "deletes itself first");
  ok(/PROMPT_COMMAND/.test(rc) && /PS0/.test(rc) && /export -n/.test(rc), "adds the prompt + command markers, unexported");
  let threw = false; try { bashRunRc("not-a-nonce", "/tmp/x"); } catch { threw = true; }
  ok(threw, "a nonce that is not 32 hex digits is refused");
  // the version gate (PS0 is bash 4.4's): the predicate with faked versions
  const okFor = (a, b) => execFileSync("bash", ["-c", `${BASH_OK_FN}; __hadron_bash_ok ${a} ${b} && echo yes || echo no`], { encoding: "utf-8" }).trim();
  ok(okFor(3, 2) === "no" && okFor(4, 3) === "no" && okFor(4, 4) === "yes" && okFor(5, 2) === "yes" && okFor(10, 0) === "yes", "markers only on bash ≥ 4.4 (3.2 no, 4.3 no, 4.4 / 5.2 / 10.0 yes)");
  ok(rc.includes(BASH_OK_FN) && /\nif __hadron_bash_ok; then\n[\s\S]*PS0[\s\S]*\nfi\n/.test(rc), "the marker setup sits inside the version gate");
  ok(/\nif __hadron_bash_ok; then\n[\s\S]*PS1\+='\\\[\\e\]133;A;0123456789abcdef0123456789abcdef\\a\\\]'[\s\S]*\nfi\n/.test(rc), "PS1 carries the prompt marker too (a block that clears PROMPT_COMMAND keeps the tab integrated)");
  ok(/\.profile; fi\nset \+H\n/.test(rc), "history expansion is off in a run tab, after the login files");
  // the rcfile run by this box's bash with a fake HOME: login files as a login
  // bash reads them, and the gate faked shut → no markers at all
  const D = mkdtempSync(join(tmpdir(), "hadron-rc-"));
  try {
    const H = join(D, "home"); mkdirSync(H);
    writeFileSync(join(H, ".profile"), "PATH=/x/from-profile:$PATH\n[ -f ~/.bashrc ] && . ~/.bashrc\n");
    writeFileSync(join(H, ".bashrc"), "BRC=$((${BRC:-0}+1))\n");
    const shot = (text) => {
      const f = join(D, "rc"); writeFileSync(f, text);
      return execFileSync("bash", ["-c", `. ${f}; printf '%s|%s|%s|%s' "$PATH" "$BRC" "$(declare -p PROMPT_COMMAND 2>/dev/null)" "$(type -t __hadron_bash_ok)"`], { encoding: "utf-8", env: { HOME: H, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });  // stdin a socket → bash reads ~/.bashrc itself (its rshd rule)
    };
    let [path, brc, pc, fn] = shot(bashRunRc("0123456789abcdef0123456789abcdef", join(D, "rc"))).split("|");
    ok(path.split(":")[0] === "/x/from-profile", `~/.profile's PATH entry is there (${path.split(":")[0]})`);
    ok(brc === "1", `~/.bashrc read once, through ~/.profile (${brc})`);
    ok(/__hadron_prompt/.test(pc) && fn === "", "this bash (≥ 4.4) gets the prompt marker; the gate function is gone afterwards");
    ok(!existsSync(join(D, "rc")), "the rcfile deleted itself");
    writeFileSync(join(H, ".bash_profile"), "PATH=/x/from-bash-profile:$PATH\n");
    [path, brc, pc] = shot(bashRunRc("0123456789abcdef0123456789abcdef", join(D, "rc")).replace("\nif __hadron_bash_ok; then\n", "\nif false; then\n")).split("|");
    ok(path.split(":")[0] === "/x/from-bash-profile" && !path.includes("/x/from-profile"), `~/.bash_profile first, then nothing else (${path})`);
    ok(!/__hadron_prompt/.test(pc), `gate shut (bash < 4.4) → no prompt marker (${pc || "PROMPT_COMMAND unset"})`);
  } finally { rmSync(D, { recursive: true, force: true }); }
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
// a login bash's files, as Ubuntu's: ~/.profile reads ~/.bashrc and adds PATH.
// ~/foreign133 switches on a terminal's own shell integration (bare 133 marks).
writeFileSync(join(HOME, ".bashrc"), "PS1='$ '\n[ -f ~/foreign133 ] && PS1='\\[\\e]133;A\\a\\]$ \\[\\e]133;B\\a\\]'\n");
writeFileSync(join(HOME, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\nPATH=/x/hadron-profile-bin:$PATH\n");
// Logs the raw bytes it is typed, with bracketed paste switched on (what bash's
// readline asks for); run as `exec -a bash` so tmux names it a shell.
const RAWFIX = join(FIX, "rawlog.py");
// Hadron starts a run tab's bash as `bash --rcfile <rc> -i`: the fixture reads
// the nonce out of the rcfile (and deletes it, as the rcfile does) and draws
// the prompt marker the rcfile's PROMPT_COMMAND would.
writeFileSync(RAWFIX, `import os, re, sys, tty
tty.setraw(0)
mark = b""
if "--rcfile" in sys.argv:
    rc = sys.argv[sys.argv.index("--rcfile") + 1]
    m = re.search(r"133;A;([0-9a-f]{32})", open(rc).read())
    os.unlink(rc)
    if m: mark = b"\\x1b]133;A;" + m.group(1).encode() + b"\\x07"
os.write(1, mark + b"\\x1b[?2004h$ ")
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
let server, server2, TOKEN, serverLog = "";
function bootServer(extra = {}) {
  const env = {
    ...process.env, ...extra, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: process.env.PATH,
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
      [Array.from({ length: SHELL_RUN_MAX_LINES + 1 }, (_, i) => `echo ${i}`).join("\n"), "over the line cap"], ["echo X!!", "a `!`"], ["$ ls\nrm -rf build", "a line starting \"$ \""], ["cat <<EOF", "an unterminated heredoc start"], ["echo a \\", "a trailing backslash"], ["^a^b", "a ^ quick substitution"]]) {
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

  const RTN = sessOf(id, RT);
  const runDirs = () => readdirSync(T).filter((n) => n.startsWith("hadron-run-"));
  console.log("\n10b. a reader in the run tab's own shell is never a prompt (bash: Hadron's prompt marker)");
  {
    await atPrompt(RTN);
    const dry = await run(id, { text: "echo X", shell: RT, dryRun: true });
    ok(dry.json?.shell === RT, `dry run names ${RT} (${JSON.stringify(dry.json)})`);
    const probes = [["read -e -p '$ ' y", "`read -e -p '$ '` (readline, bracketed paste on)"],
      ["printf '\\033[?2004h'; read -p '$ ' x", "printf \\e[?2004h; `read -p '$ '`"],
      ["set +m; bash -c \"read -e -p '\\$ ' z\"", "set +m; a child bash reading in the shell's own process group"]];
    for (const [i, [probe, why]] of probes.entries()) {
      await atPrompt(RTN);
      tmuxS(["send-keys", "-t", RTN, "-l", probe]); tmuxS(["send-keys", "-t", RTN, "Enter"]);
      await sleep(700);
      const r = await run(id, { text: `echo PROBE_LEAK_${i}`, shell: RT, cwd: dry.json?.cwd });
      ok(r.status === 409, `${why} → 409 (${r.status} ${JSON.stringify(r.json)})`);
      await sleep(400);
      ok(!new RegExp(`PROBE_LEAK_${i}`).test(cap(RTN)), "…nothing typed into it");
      tmuxS(["send-keys", "-t", RTN, "C-c", ""]);
      await sleep(200);
      if (/set \+m/.test(probe)) tmuxS(["send-keys", "-t", RTN, "set -m", "Enter"]);
      await atPrompt(RTN);
    }
    await sleep(300);
    const after = await run(id, { text: "echo BACK_AT_PROMPT", shell: RT, cwd: dry.json?.cwd });
    ok(after.status === 200 && after.json.shell === RT, `back at its prompt → typed again (${after.status} ${after.json?.shell})`);
  }

  console.log("\n10c. what was confirmed is where it runs");
  {
    await atPrompt(RTN);
    const A1 = join(WS, "a1");
    const dry = await run(id, { text: "echo CF_1\necho CF_2", shell: RT, dryRun: true });
    ok(dry.status === 200 && dry.json.shell === RT, `dry run → ${RT} (${JSON.stringify(dry.json)})`);
    tmuxS(["send-keys", "-t", RTN, "cd /tmp", "Enter"]);
    await sleep(300); await atPrompt(RTN); await sleep(200);
    const moved = await run(id, { text: "echo CF_1\necho CF_2", shell: RT, cwd: dry.json.cwd });
    ok(moved.status === 409 && moved.json?.changed === true && /confirm again/.test(moved.json.error || ""), `the tab moved to /tmp after the confirm → 409 changed (${moved.status} ${JSON.stringify(moved.json)})`);
    await sleep(300);
    ok(!/CF_1/.test(cap(RTN).split("cd /tmp").pop()), "…nothing typed");
    const one = await run(id, { text: "echo CWD_ONE", shell: RT });
    ok(one.status === 409 && one.json?.confirm === true && one.json.shell === RT && one.json.cwd === realpathSync("/tmp"), `one line into a tab outside the agent's folder → 409 confirm naming it (${one.status} ${JSON.stringify(one.json)})`);
    await sleep(300);
    ok(!/CWD_ONE/.test(cap(RTN)), "…nothing typed");
    const yes = await run(id, { text: "echo CWD_ONE", shell: RT, cwd: one.json?.cwd });
    ok(yes.status === 200 && yes.json.shell === RT, `confirmed → typed (${yes.status} ${JSON.stringify(yes.json)})`);
    ok(await until(() => count(cap(RTN), "CWD_ONE") === 2, 5000), "…once (the command and its output)");
    await atPrompt(RTN);
    tmuxS(["send-keys", "-t", RTN, `cd ${A1}`, "Enter"]);
    await sleep(300); await atPrompt(RTN);
    const unbound = await run(id, { text: "echo U_1\necho U_2" });
    ok(unbound.status === 400, `several lines without the dry run's tab and cwd → 400 (${unbound.status})`);
    ok((await run(id, { text: "echo X", cwd: A1 })).status === 400, "cwd without shell or expectNew → 400");
    ok((await run(id, { text: "echo X", cwd: A1, expectNew: "yes" })).status === 400, "expectNew not a boolean → 400");
    const nid = await mkAgent("sr-bind");
    const nd = await run(nid, { text: "echo NEW_1\necho NEW_2", dryRun: true });
    ok(nd.status === 200 && nd.json.created === true, `dry run on a fresh agent → a new tab (${JSON.stringify(nd.json)})`);
    const subs = () => (tmuxSafe(["ls", "-F", "#{session_name}"]) || "").split("\n").filter((n) => n.startsWith(`${sessOf(nid)}-`));
    const wrong = await run(nid, { text: "echo NEW_1\necho NEW_2", expectNew: true, cwd: "/tmp" });
    ok(wrong.status === 409 && wrong.json?.changed === true && subs().length === 0, `expectNew with another cwd → 409 changed, no tab (${wrong.status}, ${subs().length})`);
    const right = await run(nid, { text: "echo NEW_$((1+2))\necho NEW_B", expectNew: true, cwd: nd.json.cwd });
    ok(right.status === 200 && right.json.created === true, `expectNew with the confirmed cwd → a new tab (${right.status} ${JSON.stringify(right.json)})`);
    ok(await until(() => count(cap(sessOf(nid, right.json?.shell)), "NEW_3") === 1, 6000), "…both lines ran there");
    await atPrompt(sessOf(nid, right.json?.shell));
    const again = await run(nid, { text: "echo X\necho Y", expectNew: true, cwd: nd.json.cwd });
    ok(again.status === 200 && again.json.shell !== right.json.shell, `expectNew never reuses a tab (${again.json?.shell})`);
  }

  console.log("\n10d. the watcher keeps one state, not a log");
  {
    await atPrompt(RTN);
    tmuxS(["send-keys", "-t", RTN, "-l", "for i in $(seq 1 20000); do printf '\\033[?2004h\\033[?2004l'; done; echo TOGGLED_$((40+2))"]);
    tmuxS(["send-keys", "-t", RTN, "Enter"]);
    ok(await until(() => count(cap(RTN), "TOGGLED_42") === 1, 20000), "40 000 toggles printed");
    await atPrompt(RTN); await sleep(500);
    const files = runDirs().flatMap((d) => readdirSync(join(T, d)).filter((f) => f !== "watch.pl").map((f) => join(T, d, f)));
    const sizes = files.map((f) => statSync(f).size);
    ok(files.length > 0 && sizes.every((n) => n <= 16), `every state file stays a few bytes (${sizes.join(",")})`);
    const r = await run(id, { text: "echo AFTER_TOGGLES", shell: RT, cwd: join(WS, "a1") });
    ok(r.status === 200 && r.json.shell === RT, `…and the tab is ready again (${r.status} ${JSON.stringify(r.json)})`);
  }

  console.log("\n10e. a run tab closed and an operator's tab under its name is never typed into");
  {
    const iid = await mkAgent("sr-ident");
    for (const how of ["killed", "closed with ×"]) {
      const a = await run(iid, { text: `echo IDENT_FIRST_${how.length}` });
      ok(a.status === 200 && a.json.created === true, `Run opens ${a.json?.shell}`);
      const sh = a.json.shell, name = sessOf(iid, sh);
      await atPrompt(name);
      if (how === "killed") tmuxS(["kill-session", "-t", `=${name}`]);
      else ok((await api("DELETE", `/api/sessions/${iid}/shells/${sh}`)).status === 200, "DELETE /shells/" + sh);
      await until(() => !live(name), 3000);
      tmuxS(["new-session", "-d", "-s", name, "-c", join(WS, "a1")]);
      await atPrompt(name);
      const b = await run(iid, { text: `echo IDENT_LEAK_${how.length}`, shell: sh });
      ok(b.status === 200 && b.json.shell !== sh && b.json.created === true, `${how}, then a new session named ${sh} → Run opens another tab (${b.status} ${JSON.stringify(b.json)})`);
      await sleep(500);
      ok(!/IDENT_LEAK/.test(cap(name)), "…nothing typed into the operator's tab");
      tmuxSafe(["kill-session", "-t", `=${name}`]);
      tmuxSafe(["kill-session", "-t", `=${sessOf(iid, b.json?.shell)}`]);
    }
  }

  console.log("\n10f. a run tab whose watcher stopped is not used");
  {
    const wid = await mkAgent("sr-unpipe");
    const a = await run(wid, { text: "echo UNPIPE_FIRST" });
    const name = sessOf(wid, a.json?.shell);
    await atPrompt(name);
    tmuxS(["pipe-pane", "-t", name]); // closes the pipe
    await sleep(300);
    const b = await run(wid, { text: "echo UNPIPE_LEAK", shell: a.json?.shell });
    ok(b.status === 200 && b.json.shell !== a.json.shell, `the unwatched tab is passed over (${b.status} ${JSON.stringify(b.json)})`);
    await sleep(400);
    ok(!/UNPIPE_LEAK/.test(cap(name)), "…nothing typed into it");
    ok(/shell-run-watch|watcher of run tab/.test(serverLog), "…and the server log says the watcher was not running");
  }

  console.log("\n11. multi-line needs a shell that turns on bracketed paste");
  {
    tmuxS(["set-option", "-g", "default-shell", "/bin/dash"]);
    const did = await mkAgent("sr-dash");
    const one = await run(did, { text: "echo DASH_$((2*3))" });
    ok(one.status === 200, `single line into dash works (${one.status} ${JSON.stringify(one.json)})`);
    ok(await until(() => count(cap(sessOf(did, one.json?.shell)), "DASH_6") === 1, 6000), "…and ran");
    await atPrompt(sessOf(did, one.json?.shell));
    const m = await run(did, { text: "read x\necho LINE2_RAN", shell: one.json?.shell, cwd: one.json?.cwd });
    ok(m.status === 409 && m.json?.multiline === true && /multi-line/.test(m.json.error || ""), `two lines into dash → 409 multiline (${m.status} ${JSON.stringify(m.json)})`);
    await sleep(500);
    ok(!/LINE2_RAN|read x/.test(cap(sessOf(did, one.json?.shell))), "…nothing typed");
    tmuxS(["set-option", "-g", "default-shell", "/bin/bash"]);
  }

  console.log("\n12. several lines arrive as one bracketed paste, then Enter");
  {
    // A run tab whose "shell" is a fixture NAMED bash that switches bracketed
    // paste on and logs the raw bytes it is typed.
    const wrap = join(FIX, "bash");
    writeFileSync(wrap, `#!/bin/bash\nexec -a bash /usr/bin/python3 ${RAWFIX} ${KEYLOG} "$@"\n`);
    chmodSync(wrap, 0o755);
    const fid = await mkAgent("sr-raw");
    tmuxS(["set-option", "-g", "default-shell", wrap]);
    const d = await run(fid, { text: "cd /tmp\necho 第二行\nls -la", dryRun: true });
    const m = await run(fid, { text: "cd /tmp\necho 第二行\nls -la", expectNew: true, cwd: d.json?.cwd });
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

  console.log("\n13b. a terminal's own shell integration in ~/.bashrc (bare 133;A/B) does not stop the tab integrating");
  {
    writeFileSync(join(HOME, "foreign133"), "");
    const xid = await mkAgent("sr-foreign");
    const d = await run(xid, { text: "echo FOREIGN_1\necho FOREIGN_$((1+1))", dryRun: true });
    const m = await run(xid, { text: "echo FOREIGN_1\necho FOREIGN_$((1+1))", expectNew: true, cwd: d.json?.cwd });
    rmSync(join(HOME, "foreign133"));
    ok(m.status === 200 && m.json.created === true, `two lines into a tab whose PS1 carries bare 133;A/B → 200 (${m.status} ${JSON.stringify(m.json)})`);
    ok(await until(() => count(cap(sessOf(xid, m.json?.shell)), "FOREIGN_2") === 1, 6000), "…both lines ran");
    await atPrompt(sessOf(xid, m.json?.shell)); await sleep(300);
    const again = await run(xid, { text: "echo FOREIGN_AGAIN", shell: m.json?.shell, cwd: m.json?.cwd });
    ok(again.status === 200 && again.json.shell === m.json?.shell, `…and the tab is at its prompt again, not "busy" (${again.status} ${JSON.stringify(again.json)})`);
  }

  console.log("\n13c. PROMPT_COMMAND replaced by a block: PS1 still draws the prompt marker — the tab stays integrated");
  {
    const pid0 = await mkAgent("sr-pcmd");
    const a = await run(pid0, { text: "PROMPT_COMMAND=" });
    ok(a.status === 200 && a.json.created === true, `a block clears PROMPT_COMMAND in ${a.json?.shell} (${a.status})`);
    const name = sessOf(pid0, a.json?.shell);
    await atPrompt(name); await sleep(2600);
    const one = await run(pid0, { text: "echo PC_ONE_$((1+1))", shell: a.json?.shell });
    ok(one.status === 200 && one.json.shell === a.json?.shell, `a later single line goes to that tab (${one.status} ${JSON.stringify(one.json)})`);
    ok(await until(() => count(cap(name), "PC_ONE_2") === 1, 6000), "…and ran");
    await atPrompt(name); await sleep(300);
    const two = await run(pid0, { text: "echo PC_A\necho PC_B", shell: a.json?.shell, cwd: a.json?.cwd });
    ok(two.status === 200 && two.json.shell === a.json?.shell, `several lines still go to that tab (${two.status} ${JSON.stringify(two.json)})`);
    ok(await until(() => count(cap(name), "PC_B") >= 2, 6000), "…and ran");
    // PS1 replaced too: no marker at all — the tab reads busy for good, the next Run opens a new tab
    await atPrompt(name); await sleep(300);
    const both = await run(pid0, { text: "PROMPT_COMMAND=; PS1='$ '", shell: a.json?.shell });
    ok(both.status === 200 && both.json.shell === a.json?.shell, `a block clears PROMPT_COMMAND and PS1 (${both.status})`);
    await atPrompt(name); await sleep(2600);
    const next = await run(pid0, { text: "echo PC_NEXT_$((2+2))" });
    ok(next.status === 200 && next.json.shell !== a.json?.shell && next.json.created === true, `the next Run opens a new run tab (${next.status} ${JSON.stringify(next.json)})`);
    await sleep(400);
    ok(!/PC_NEXT/.test(cap(name)), "…nothing typed into the tab without markers");
    const bound = await run(pid0, { text: "echo PC_BOUND", shell: a.json?.shell, cwd: a.json?.cwd });
    ok(bound.status === 409 && /a command is running in it/.test(bound.json?.error || ""), `a confirmed Run naming that tab → 409 busy (${bound.status} ${JSON.stringify(bound.json)})`);
  }

  console.log("\n13f. a builtin reader at a prompt-like row is never typed into (read -e, select)");
  {
    const rid = await mkAgent("sr-reader");
    const a = await run(rid, { text: "echo READER_FIRST" });
    const name = sessOf(rid, a.json?.shell);
    await atPrompt(name); await sleep(300);
    const r1 = await run(rid, { text: 'read -e -p "$ " X; echo GOT_[$X]', shell: a.json?.shell });
    ok(r1.status === 200 && r1.json.shell === a.json?.shell, `read -e runs in the tab (${r1.status})`);
    await sleep(2600);
    const p = await run(rid, { text: "echo PROBE_READ", shell: a.json?.shell });
    ok(p.status !== 200 || p.json.shell !== a.json?.shell, `the probe is not typed into the tab (${p.status} ${JSON.stringify(p.json)})`);
    await sleep(500);
    ok(!/GOT_\[echo PROBE_READ\]/.test(cap(name)) && !/PROBE_READ/.test(cap(name)), "…read got nothing");
    const pb = await run(rid, { text: "echo PROBE_BOUND", shell: a.json?.shell, cwd: a.json?.cwd });
    ok(pb.status === 409, `a confirmed Run naming the tab → 409 (${pb.status} ${JSON.stringify(pb.json)})`);
    tmuxS(["send-keys", "-t", name, "C-c", ""]);
    await atPrompt(name); await sleep(400);
    const r2 = await run(rid, { text: "PS3='$ '; select x in a b; do echo SEL_$x; break; done", shell: a.json?.shell });
    ok(r2.status === 200 && r2.json.shell === a.json?.shell, `select runs in the tab (${r2.status} ${JSON.stringify(r2.json)})`);
    await sleep(2600);
    const p2 = await run(rid, { text: "echo PROBE_SEL", shell: a.json?.shell });
    ok(p2.status !== 200 || p2.json.shell !== a.json?.shell, `the probe is not typed into select (${p2.status} ${JSON.stringify(p2.json)})`);
    await sleep(500);
    ok(!/PROBE_SEL/.test(cap(name)) && !/SEL_/.test(cap(name).replace(/echo SEL_\$x/g, "")), "…select got nothing");
    tmuxS(["send-keys", "-t", name, "C-c", ""]);
  }

  console.log("\n13g. history expansion is off in a run tab");
  {
    const hid = await mkAgent("sr-hist");
    const a = await run(hid, { text: "echo FLAGS_$-" });
    const m = await until(() => cap(sessOf(hid, a.json?.shell)).match(/FLAGS_([A-Za-z]+)/), 6000);
    ok(a.status === 200 && m && !m[1].includes("H") && m[1].includes("i"), `$- of the run tab's shell has no H (${m && m[1]})`);
  }

  console.log("\n13d. a forged prompt marker over a running child is refused (integrated tabs check children too)");
  {
    const gid = await mkAgent("sr-forge");
    const a = await run(gid, { text: "echo FORGE_FIRST" });
    const name = sessOf(gid, a.json?.shell);
    await atPrompt(name);
    // the tab's own function prints the nonce prompt marker; bracketed paste
    // on and a "$ " row; then a child in the shell's own process group (set +m)
    tmuxS(["send-keys", "-t", name, "-l", "set +m; __hadron_prompt; printf '\\033[?2004h$ '; sleep 30"]);
    tmuxS(["send-keys", "-t", name, "Enter"]);
    // set +m keeps sleep in the shell's own process group: the pane's foreground stays "bash"
    const shellPid = tmuxSafe(["display-message", "-t", name, "-p", "#{pane_pid}"]);
    ok(await until(() => { try { return execFileSync("ps", ["-o", "comm=", "--ppid", shellPid], { encoding: "utf-8" }).includes("sleep"); } catch { return false; } }, 5000), "sleep runs under a forged prompt");
    await sleep(400);
    const r = await run(gid, { text: "echo FORGE_LEAK", shell: a.json?.shell, cwd: a.json?.cwd });
    ok(r.status !== 200 || r.json.shell !== a.json?.shell, `not typed into the tab (${r.status} ${JSON.stringify(r.json)})`);
    await sleep(400);
    ok(!/FORGE_LEAK/.test(cap(name)), "…nothing typed as typeahead behind sleep");
    tmuxS(["send-keys", "-t", name, "C-c", ""]);
  }

  console.log("\n13e. a run tab reads the login files (PATH from ~/.profile)");
  {
    const lid = await mkAgent("sr-login");
    const a = await run(lid, { text: "echo LOGIN_PATH=$PATH" });
    ok(a.status === 200, `200 (${a.status})`);
    ok(await until(() => /LOGIN_PATH=\/x\/hadron-profile-bin:/.test(cap(sessOf(lid, a.json?.shell))), 6000), "~/.profile's PATH entry is first in the run tab's PATH");
  }

  console.log("\n14. after a restart a leftover tab is not a run tab");
  {
    const archId = await mkAgent("sr-arch-run");
    const ar = await run(archId, { text: "echo ARCH_RUN" });
    const stateOf = () => runDirs().flatMap((d) => readdirSync(join(T, d))).filter((f) => f.startsWith(`${archId}-`));
    ok(ar.status === 200 && stateOf().length === 1, `a run tab of the agent has its state file (${stateOf().length})`);
    await api("DELETE", `/api/sessions/${archId}`);
    ok(stateOf().length === 0, "closing the agent drops its run tabs' state files");
    const oldPid = server.pid;
    const mine = runDirs().filter((d) => d.startsWith(`hadron-run-${oldPid}-`));
    ok(mine.length === 1, `the run dir carries the server's pid (${runDirs().join(",")})`);
    mkdirSync(join(T, "hadron-run-notapid-abcdef"));
    // another Hadron on the same tmux server whose workspace name extends this
    // one ("ws-x": its sessions start with this server's prefix too) — its live
    // watcher is never this server's to stop
    const WSX = `${WS}-x`;
    mkdirSync(join(WSX, ".hadron"), { recursive: true }); mkdirSync(join(WSX, "b1"));
    writeFileSync(join(WSX, ".hadron", "config.json"), JSON.stringify({ name: "shellrun-x", groups: ["Workers"] }, null, 2));
    const PORT2 = await new Promise((res, rej) => { const srv = createServer(); srv.on("error", rej); srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); }); });
    const BASE2 = `http://127.0.0.1:${PORT2}`;
    const env2 = { ...process.env, PORT: String(PORT2), HOME, SHELL: "/bin/bash", PATH: process.env.PATH, HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "shellrun-boot", INVOCATION_ID: "", XPC_SERVICE_NAME: "", TMPDIR: T };
    delete env2.TMUX; delete env2.TMUX_PANE;
    server2 = spawn("node", [join(REPO, "server", "index.js"), WSX], { env: env2, stdio: ["ignore", "ignore", "ignore"] });
    let up2 = false;
    for (let i = 0; i < 100 && !up2; i++) { try { const h = await (await fetch(`${BASE2}/api/health`)).json(); up2 = h.pid === server2.pid; } catch {} if (!up2) await sleep(100); }
    const TOK2 = readFileSync(join(WSX, ".hadron", "token"), "utf-8").trim();
    const H2 = { "Content-Type": "application/json", "x-hadron-token": TOK2, Origin: BASE2 };
    const api2 = async (method, pth, body) => { const r = await fetch(`${BASE2}${pth}`, { method, headers: H2, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }); let json = null; try { json = await r.json(); } catch {} return { status: r.status, json }; };
    const bx = await api2("POST", "/api/sessions", { name: "b", cwd: join(WSX, "b1"), launchCommand: "shell", group: "Workers" });
    const bid = bx.json?.id;
    const xName = (sh) => `hadron-ws-x-${bid}-${sh}`;
    const xr = await api2("POST", `/api/sessions/${bid}/shell-run`, { text: "echo X_FIRST" });
    ok(up2 && bx.status === 201 && xr.status === 200 && xName(xr.json?.shell).startsWith(`${sessOf("")}`), `a second server (workspace ws-x) has a run tab on the same tmux server (${bx.status} ${xr.status} ${xName(xr.json?.shell)})`);
    // an operator's own logging pipe on a session named like a leftover run tab
    tmuxS(["new-session", "-d", "-s", sessOf(id, "sh7"), "-c", join(WS, "a1")]);
    tmuxS(["pipe-pane", "-t", `=${sessOf(id, "sh7")}:`, "cat >/dev/null"]);
    await killServer();
    bootServer();
    await waitForServer();
    await sleep(500);
    ok(tmuxSafe(["display-message", "-t", `=${xName(xr.json?.shell)}:`, "-p", "#{pane_pipe}"]) === "1", "the other server's live watcher survives this server's boot");
    ok(tmuxSafe(["display-message", "-t", `=${sessOf(id, "sh7")}:`, "-p", "#{pane_pipe}"]) === "1", "an operator's own pipe (cat) on a matching session survives too");
    await until(async () => (await api2("POST", `/api/sessions/${bid}/shell-run`, { text: "echo X_WAIT", dryRun: true })).json?.shell === xr.json?.shell, 6000);
    const xr2 = await api2("POST", `/api/sessions/${bid}/shell-run`, { text: "echo X_SECOND", shell: xr.json?.shell });
    ok(xr2.status === 200 && xr2.json.shell === xr.json?.shell && xr2.json.created === false, `…and its next Run uses the same tab (${xr2.status} ${JSON.stringify(xr2.json)})`);
    server2.kill("SIGKILL");
    ok(!existsSync(join(T, mine[0])), "a dead server's run dir is swept at boot");
    ok(existsSync(join(T, "hadron-run-notapid-abcdef")), "…a dir whose name does not parse is left alone");
    ok(await until(() => tmuxSafe(["display-message", "-t", `=${sessOf(id, RT)}:`, "-p", "#{pane_pipe}"]) === "0", 3000), "the leftover run tab's watcher pipe is turned off at boot");
    ok(live(sessOf(id, RT)), "…and the tab itself is left running");
    ok(/watcher of a previous server stopped/.test(serverLog), "…said in the server log");
    await atPrompt(sessOf(id, RT));
    const r = await run(id, { text: "echo AFTER_RESTART", shell: RT });
    ok(r.status === 200 && r.json.shell !== RT && r.json.created === true, `a new run tab is made (${r.status} ${r.json?.shell}, leftover ${RT})`);
    await sleep(500);
    ok(!/AFTER_RESTART/.test(cap(sessOf(id, RT))), "…nothing typed into the leftover");
  }

  console.log("\n15. a watcher that cannot run: refused, said, a doctor finding");
  {
    await killServer();
    bootServer({ HADRON_TEST_RUN_WATCH_FAIL: "1" });
    await waitForServer();
    const fid = await mkAgent("sr-nowatch");
    const r = await run(fid, { text: "echo NOWATCH" });
    ok(r.status === 409 && r.json?.watch === true && /watcher is not running/.test(r.json.error || ""), `409 "watcher is not running" (${r.status} ${JSON.stringify(r.json)})`);
    ok(!(tmuxSafe(["ls", "-F", "#{session_name}"]) || "").split("\n").some((n) => n.startsWith(`${sessOf(fid)}-`)), "…the tab it opened is gone again");
    ok(/watcher of run tab/.test(serverLog), "…a warning in the server log");
    const doc = await api("GET", "/api/doctor");
    const row = (doc.json?.agents || []).find((a) => a.id === fid)?.finding;
    ok(row && row.level === "yellow" && /watcher/.test(row.message || ""), `…and a yellow doctor row (${row && row.level}: ${row && row.message})`);
  }

  console.log("\n16. the run tab dies after its check: nothing reaches a session whose name starts with it");
  {
    await killServer();
    bootServer({ HADRON_TEST_RUN_GAP: "1" });
    await waitForServer();
    const gid = await mkAgent("sr-gap");
    // raw tmux would resolve a bare "…-sh1" to one of these once sh1 is gone
    for (const n of ["sh1x", "sh10"]) tmuxS(["new-session", "-d", "-s", sessOf(gid, n), "-c", join(WS, "a1")]);
    await atPrompt(sessOf(gid, "sh1x")); await atPrompt(sessOf(gid, "sh10"));
    const r = await run(gid, { text: "echo GAP_LEAK_$((2+2))" });
    ok(r.status !== 200, `the paste fails once the tab is gone (${r.status} ${JSON.stringify(r.json)})`);
    ok(!live(sessOf(gid, "sh1")), "…the run tab sh1 is gone (the test hook killed it between the check and the paste)");
    await sleep(600);
    ok(!/GAP_LEAK/.test(cap(sessOf(gid, "sh1x"))) && !/GAP_LEAK/.test(cap(sessOf(gid, "sh10"))) && !/GAP_LEAK/.test(cap(sessOf(gid))), "…nothing typed into …-sh1x, …-sh10 or the agent's pane");
    // DELETE /shells/sh1 with sh1 absent: the longer names survive
    ok((await api("DELETE", `/api/sessions/${gid}/shells/sh1`)).status === 200, "DELETE /shells/sh1 with no sh1 → 200");
    ok(live(sessOf(gid, "sh1x")) && live(sessOf(gid, "sh10")), "……-sh1x and …-sh10 survive");
  }
}

try {
  await main();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  await killServer();
  if (server2 && server2.exitCode === null && server2.signalCode === null) { const g = new Promise((r) => server2.once("exit", r)); server2.kill("SIGKILL"); await g; }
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
