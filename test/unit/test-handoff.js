/**
 * Handoff between backends (C3) — server/handoff.js + POST /api/sessions/:id/handoff.
 *
 * Pure: the handoff text (checkpoint, git changes, exchanges, queued messages,
 * control characters stripped, clipped), exchanges from Hadron's conversation
 * items and from a cursor-agent transcript, the cursor project slug, peer ids.
 *
 * Live, at the REAL tmux boundary (private socket): a process NAMED claude
 * (cc-fix) hands off to a process NAMED cursor-agent painting cursor-agent's
 * composer (cur-fix) — the linked peer is created in the same cwd, the handoff
 * file is written 0600, the source is parked with its queued messages moved
 * into the handoff, and the handoff reaches the cursor fixture as its first
 * message; the way back unparks the source and carries the cursor transcript's
 * exchanges. Refusals: 401 / 400 / 404 / 409 while working.
 *
 * Cursor identity (cursor-resume.js): the peer's cursor-agent is launched with
 * --resume <uuid Hadron picked> (authoritative, doctor green), the way back
 * reads that chat's transcript (not the newest in the folder), a revive opens
 * a fresh chat, a reboot recreates the pane and relaunches --resume <same
 * chat>, an operator exit leaves a clean-exit tombstone.
 *
 * Run: node test/unit/test-handoff.js      Requires: tmux, git on PATH.
 */
import "./hadron-home.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, readdirSync, rmSync, statSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { claudeProjectDir } from "../../server/resume.js";
import { handoffText, exchangesFromItems, exchangesFromCursorTranscript, newestCursorTranscript, cursorProjectSlug, peerIdFor, handoffFamily, HANDOFF_TEXT_MAX } from "../../server/handoff.js";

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

const T = mkdtempSync(join(tmpdir(), "hadron-handoff-"));

// ── pure ────────────────────────────────────────────────────────────────────
console.log("1. handoff text");
{
  const source = { name: "alpha", cwd: "/w/proj", task: "port the parser", checkpoint: { goal: "parser in rust", next: "fix the lexer test", outputs: ["src/lex.rs"] } };
  const changes = { root: "/w/proj", branch: "feat-x", files: [{ path: "src/lex.rs", status: "modified", add: 12, del: 3 }, { path: "new.txt", status: "untracked", add: 1, del: 0 }], total: 2 };
  const text = handoffText({ source, from: "claude", to: "cursor", reason: "Usage limit", exchanges: [{ user: "do the lexer", reply: "Done, one test left" }], changes, queued: ["also update the README"], file: "/w/.hadron/handoff/a.md", at: "2026-11-23T00:00:00.000Z" });
  ok(/^# Handoff from Claude Code — agent "alpha"/.test(text), "title names the source backend and agent");
  ok(text.includes("it stopped: Usage limit") && text.includes("mechanically"), "says why it stopped and that it was written mechanically");
  ok(text.includes("- Working folder: /w/proj") && text.includes("- Task: port the parser"), "working folder + task");
  ok(text.includes("- Goal: parser in rust") && text.includes("- Next: fix the lexer test") && text.includes("- Outputs: src/lex.rs"), "checkpoint");
  ok(text.includes("branch feat-x") && text.includes("- modified src/lex.rs +12 −3") && text.includes("- untracked new.txt +1 −0"), "git changes with +/−");
  ok(text.includes("**User:**\ndo the lexer") && text.includes("**Claude:**\nDone, one test left"), "the exchange, labelled by backend");
  ok(text.includes("## Messages the user had queued") && text.includes("also update the README") && /starting with the queued messages/.test(text), "queued messages + told to start with them");
  ok(text.includes("saved at /w/.hadron/handoff/a.md"), "names the saved copy");
  const back = handoffText({ source, from: "cursor", to: "claude", exchanges: [{ user: "q", reply: "" }] });
  ok(back.includes("**Cursor:**") && back.includes("(no text reply"), "from cursor: Cursor label; an empty reply says so");
  ok(!back.includes("## Uncommitted") && !back.includes("## Messages the user"), "no git section without a repo, no queue section without messages");
  const clean = handoffText({ source: { name: "a", cwd: "/x" }, from: "claude", to: "cursor", changes: { root: "/x", branch: "main", files: [], total: 0 } });
  ok(clean.includes("the working tree is clean"), "a clean tree says so");
  const dirty = handoffText({ source: { name: "a\x1b[31m", cwd: "/x", task: "t\x07" }, from: "claude", to: "cursor", exchanges: [{ user: "a\x00b\tc", reply: "r" }] });
  ok(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(dirty) && dirty.includes("ab\tc"), "control characters stripped, tab kept (the outbox would refuse them)");
  const huge = handoffText({ source: { name: "a", cwd: "/x" }, from: "claude", to: "cursor", file: "/f.md", exchanges: Array.from({ length: 6 }, () => ({ user: "u".repeat(5000), reply: "r".repeat(5000) })), queued: Array.from({ length: 30 }, () => "q".repeat(3000)) });
  ok(huge.length <= HANDOFF_TEXT_MAX + 200 && huge.endsWith("the whole text is in /f.md]"), `clipped to HANDOFF_TEXT_MAX with a pointer to the file (${huge.length})`);
  ok(handoffText({ source: { name: "a", cwd: "/x" }, from: "claude", to: "cursor", exchanges: [{ user: "x".repeat(4000), reply: "y" }] }).includes("[… 2500 more chars]"), "a long prompt is clipped with a count");
  // Queued messages: whole while the text fits; clipped (and said so, naming the file) only past the cap.
  const qlong = "Q".repeat(5000);
  const fits = handoffText({ source: { name: "a", cwd: "/x" }, from: "claude", to: "cursor", file: "/f.md", queued: [qlong] });
  ok(fits.includes(qlong) && !/clipped/.test(fits), "a 5000-char queued message goes in whole while the text fits");
  const qopts = { source: { name: "a", cwd: "/x" }, from: "claude", to: "cursor", file: "/f.md", queued: Array.from({ length: 8 }, (_, i) => `${i}`.repeat(4000)) };
  const capped = handoffText(qopts);
  ok(capped.length <= HANDOFF_TEXT_MAX && !capped.includes("0".repeat(4000)) && capped.includes("(Queued messages over 1500 chars are clipped here — they are whole in /f.md.)"), `past the cap each queued message is clipped and the text says so, naming the file (${capped.length})`);
  const whole = handoffText({ ...qopts, whole: true });
  ok(qopts.queued.every((q) => whole.includes(q)) && !/clipped/.test(whole), "whole: true (the saved file) holds every queued message unclipped");
}

console.log("\n2. exchanges, slug, peer ids");
{
  const items = [
    { kind: "user", text: "first" }, { kind: "assistant", blocks: [{ type: "thinking", text: "hm" }, { type: "text", text: "one" }] },
    { kind: "command", name: "/model" }, { kind: "assistant", blocks: [{ type: "tool_use", name: "Bash" }, { type: "text", text: "two" }] },
    { kind: "user", text: "  " }, { kind: "user", text: "second" }, { kind: "assistant", blocks: [{ type: "text", text: "three" }] },
  ];
  const ex = exchangesFromItems(items);
  ok(ex.length === 2 && ex[0].user === "first" && ex[0].reply === "one\n\ntwo" && ex[1].reply === "three", `user + the text blocks after it, thinking/tools left out (${JSON.stringify(ex)})`);
  ok(exchangesFromItems(items, 1).length === 1 && exchangesFromItems(items, 1)[0].user === "second", "the last n");
  ok(exchangesFromItems([{ kind: "assistant", blocks: [{ type: "text", text: "orphan" }] }]).length === 0, "a reply with no prompt before it is dropped");
  ok(cursorProjectSlug("/home/u/work/my_proj.v2") === "home-u-work-my-proj-v2", "cursor slug: / . _ → -, leading - dropped");
  ok(peerIdFor("alpha", "cursor") === "alpha-cursor" && peerIdFor("alpha-cursor", "claude") === "alpha", "alpha ↔ alpha-cursor");
  ok(peerIdFor("beta", "claude") === "beta-claude", "a cursor agent with no -cursor suffix → <id>-claude");
  ok(peerIdFor("alpha", "codex") === "alpha-codex" && peerIdFor("alpha-codex", "claude") === "alpha", "alpha ↔ alpha-codex");
  ok(peerIdFor("alpha-cursor", "codex") === "alpha-codex" && peerIdFor("alpha-codex", "cursor") === "alpha-cursor", "cursor ↔ codex peers share the base id");
  ok(peerIdFor("beta-claude", "codex") === "beta-codex" && peerIdFor("beta-claude", "cursor") === "beta-cursor" && peerIdFor("alpha-claude", "claude") === "alpha-claude-claude", "a -claude peer hands to its family's codex/cursor peer");
  ok(handoffFamily("alpha-codex") === "alpha" && handoffFamily("beta-claude") === "beta" && handoffFamily("alpha") === "alpha" && handoffFamily("al-cursor-x") === "al-cursor-x", "handoffFamily strips one backend suffix");

  const home = join(T, "purehome");
  const dir = join(home, ".cursor", "projects", cursorProjectSlug("/w/p"), "agent-transcripts");
  const mk = (chat, lines, mtime) => {
    mkdirSync(join(dir, chat), { recursive: true });
    const f = join(dir, chat, `${chat}.jsonl`);
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    utimesSync(f, mtime / 1000, mtime / 1000);
    return f;
  };
  const now = Date.now();
  const u = (q) => ({ role: "user", message: { content: [{ type: "text", text: `<timestamp>Sunday</timestamp>\n<user_query>\n${q}\n</user_query>` }] } });
  const a = (t) => ({ role: "assistant", message: { content: [{ type: "text", text: t }] } });
  mk("old-chat", [u("old"), a("old reply")], now - 3600_000);
  const fnew = mk("new-chat", [u("fix it"), a("looking"), { type: "turn_ended", status: "success" }, a("fixed"), u("now tests"), a("green")], now - 1000);
  ok(newestCursorTranscript("/w/p", 0, home) === fnew, "newest chat in the cwd's project");
  ok(newestCursorTranscript("/w/p", now + 60_000, home) === null, "none written since → null");
  ok(newestCursorTranscript("/w/other", 0, home) === null, "another cwd → null");
  const cx = exchangesFromCursorTranscript(fnew);
  ok(cx.length === 2 && cx[0].user === "fix it" && cx[0].reply === "looking\n\nfixed" && cx[1].user === "now tests" && cx[1].reply === "green", `user_query unwrapped, replies joined (${JSON.stringify(cx)})`);
  ok(exchangesFromCursorTranscript(join(dir, "nope.jsonl")).length === 0, "a missing file → []");
}

// ── live ────────────────────────────────────────────────────────────────────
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
const LOG = join(T, "claude-input.log");
const CLOG = join(T, "cursor-input.log");
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
for (const d of [HOME, FIX, PROJ, join(WS, ".hadron")]) mkdirSync(d, { recursive: true });
writeFileSync(join(HOME, ".profile"), `export PATH="${FIX}:$PATH"\n`);
writeFileSync(join(HOME, ".bashrc"), `export PATH="${FIX}:$PATH"\n`);
const FIXTURE = join(FIX, "claude");
// DIALOG: claude's Bash permission dialog (blocked "Needs input") until IDLE or WORK.
const DIALOG = join(T, "dialog.txt");
writeFileSync(DIALOG, ["", "● Bash(rm -f zz.txt)", "  ⎿  Waiting…", "", "─".repeat(60), " Bash command", " rm -f zz.txt", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel · Tab to amend", ""].join("\n"));
writeFileSync(FIXTURE, `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a claude bash "$0" "$@"; fi
LOG="$1"; shift
case "$LOG" in /*) printf 'ARGS %s\\n' "$*" >> "$LOG" ;; esac   # \`claude --help\` (a capability probe) is no launch
printf '\\n❯ \\n'
while IFS= read -r line; do
  # WORK: a turn (a ticking spinner) until IDLE — typed with tmux send-keys, never logged.
  if [ -n "$SPIN" ] && { [ "$line" = WORK ] || [ "$line" = IDLE ] || [ "$line" = DIALOG ]; }; then kill "$SPIN" 2>/dev/null; wait "$SPIN" 2>/dev/null; SPIN=; fi
  if [ "$line" = WORK ]; then ( i=1; while :; do printf '\\e[2J\\e[H\\n✻ Thinking… (%ss · 12 tokens)\\n\\n❯ \\n' "$i"; i=$((i+1)); sleep 0.3; done ) & SPIN=$!; continue; fi
  if [ "$line" = IDLE ]; then printf '\\e[2J\\e[H\\n❯ \\n'; continue; fi
  if [ "$line" = DIALOG ]; then printf '\\e[2J\\e[H'; cat "${DIALOG}"; continue; fi
  printf '%s\\n' "$line" >> "$LOG"; printf '\\n❯ \\n'
done
`);
chmodSync(FIXTURE, 0o755);
const CUR = join(T, "cursor-screens");
mkdirSync(CUR);
writeFileSync(join(CUR, "idle.txt"), readFileSync(new URL("./fixtures/cursor/02-idle.txt", import.meta.url), "utf-8").replace(/\n+$/, "\n"));
const CFIXTURE = join(FIX, "cursor-fix");
writeFileSync(CFIXTURE, `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a cursor-agent bash "$0" "$@"; fi
LOG="$1"; D="$2"
# --resume <id>: cursor-agent opens (or creates) that chat under ~/.cursor/chats/<md5(cwd)>/<id>/
C=""
meta() { printf '{"schemaVersion":1,"createdAtMs":%s000,"hasConversation":%s,"updatedAtMs":%s000,"cwd":"%s"}' "$T0" "$1" "$(date +%s)" "$PWD" > "$C/meta.json"; }
if [ "$3" = "--resume" ]; then
  T0=$(date +%s); C="$HOME/.cursor/chats/$(printf %s "$PWD" | md5sum | cut -c1-32)/$4"; mkdir -p "$C"
  [ -f "$C/meta.json" ] || meta false
  printf 'RESUME %s\\n' "$4" >> "$LOG"
fi
paint() { printf '\\e[2J\\e[H'; cat "$D/$1.txt"; }
paint idle
while IFS= read -r line; do
  [ -n "$C" ] && meta true
  if [ -z "$line" ]; then printf '<ENTER>\\n' >> "$LOG"; else printf '%s\\n' "$line" >> "$LOG"; fi
  paint idle
done
`);
chmodSync(CFIXTURE, 0o755);
// Grok Build (cursor-agent's successor): a binary named agent-host. --session-id
// <id> starts a NEW session, --resume <id> opens an existing one; both write the
// session store under ~/.grok/agent-host/sessions/<id>/; `export <id>` prints the
// conversation as Markdown.
// Grok draws to the pane's width; the 190-column capture is narrowed to fit an 80-column pane.
writeFileSync(join(CUR, "grok-idle.txt"), readFileSync(new URL("./fixtures/cursor/grok-idle.txt", import.meta.url), "utf-8").replace(/\n+$/, "\n").split("\n").map((l) => l.replace(/([─ ])\1{29,}/g, (m) => m.slice(0, 30)).slice(0, 78)).join("\n"));
const GFIXTURE = join(FIX, "agent-host");
writeFileSync(GFIXTURE, `#!/usr/bin/env bash
if [ "$1" = "export" ]; then printf '## User\\n\\nwrite c()\\n\\n## Assistant\\n\\nOn it.\\n\\n## Tools\\n\\n- Execute: cargo test\\n\\n## Assistant\\n\\nc() written, grok says green\\n'; exit 0; fi
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a agent-host bash "$0" "$@"; fi
LOG="$1"; D="$2"; shift 2
S=""; MODE=""
while [ $# -gt 0 ]; do case "$1" in --session-id) MODE=NEW; S="$2"; shift;; --resume) MODE=RESUME; S="$2"; shift;; --no-alt-screen) printf 'INLINE\\n' >> "$LOG";; esac; shift; done
G="$HOME/.grok/agent-host/sessions/$S"
if [ -n "$S" ]; then
  if [ "$MODE" = RESUME ] && [ ! -f "$G/meta.json" ]; then printf 'NO SESSION %s\\n' "$S" >> "$LOG"; exit 1; fi
  mkdir -p "$G"; T0=$(date +%s)
  printf '{"schemaVersion":1,"sessionId":"%s","createdAtMs":%s000,"updatedAtMs":%s000,"isArchived":false,"workspacePaths":["%s"]}' "$S" "$T0" "$T0" "$PWD" > "$G/meta.json"
  printf '%s %s\\n' "$MODE" "$S" >> "$LOG"
fi
paint() { printf '\\e[2J\\e[H'; cat "$D/$1.txt"; }
paint grok-idle
while IFS= read -r line; do
  [ -n "$S" ] && printf '{"session":{"turnCount":1}}' > "$G/usage.json"
  if [ -z "$line" ]; then printf '<ENTER>\\n' >> "$LOG"; else printf '%s\\n' "$line" >> "$LOG"; fi
  paint grok-idle
done
`);
chmodSync(GFIXTURE, 0o755);
const GLOG = join(T, "grok-input.log");
// codex CLI: a process named codex painting codex's composer (captures narrowed
// to an 80-column pane). No session id at launch; on Enter it paints a turn for
// 2 s and writes an interactive rollout (session_meta source "cli", this cwd)
// under CODEX_HOME — what the folder lookup finds after its first turn.
const narrow = (f) => readFileSync(new URL(`./fixtures/codex/${f}`, import.meta.url), "utf-8").replace(/\n+$/, "").split("\n").filter((l, i, a) => l.trim() || i > a.length - 22).map((l) => l.replace(/─{30,}/g, "─".repeat(78)).slice(0, 78)).join("\n") + "\n";
writeFileSync(join(CUR, "codex-idle.txt"), narrow("idle-fresh.txt"));
writeFileSync(join(CUR, "codex-working.txt"), narrow("working.txt"));
const XFIXTURE = join(FIX, "codex-fix");
writeFileSync(XFIXTURE, `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a codex bash "$0" "$@"; fi
LOG="$1"; D="$2"; shift 2
printf 'ARGS %s\\n' "$*" >> "$LOG"
for a in "$@"; do [ -n "$RS" ] && { printf 'RESUME %s\\n' "$a" >> "$LOG"; break; }; [ "$a" = "resume" ] && RS=1; done
paint() { printf '\\e[2J\\e[H'; cat "$D/$1.txt"; }
R=""
stty -echo; printf '\\e[?2004h'
paint codex-idle
P=0  # inside a bracketed paste its newlines are text; the Enter after the paste's end is the submit
while IFS= read -r line; do
  case "$line" in *$'\\e[200~'*) P=1;; esac
  E=0; case "$line" in *$'\\e[201~'*) P=0; E=1;; esac
  [ -n "$line" ] && printf '%s\\n' "$line" >> "$LOG"
  if [ $P = 1 ] || { [ -n "$line" ] && [ $E = 0 ]; }; then continue; fi
  printf '<ENTER>\\n' >> "$LOG"
  paint codex-working; sleep 2
  if [ -z "$R" ]; then
    ID=$(cat /proc/sys/kernel/random/uuid); DIR="\${CODEX_HOME:-$HOME/.codex}/sessions/$(date -u +%Y/%m/%d)"; mkdir -p "$DIR"
    R="$DIR/rollout-$(date -u +%Y-%m-%dT%H-%M-%S)-$ID.jsonl"; TS=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
    { printf '{"timestamp":"%s","type":"session_meta","payload":{"id":"%s","cwd":"%s","originator":"codex_cli_rs","source":"cli"}}\\n' "$TS" "$ID" "$PWD"
      printf '{"timestamp":"%s","type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"write d()"}]}}}\\n' "$TS"
      printf '{"timestamp":"%s","type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","id":"c1","command":["/bin/bash","-lc","cargo test"],"status":"completed","exit_code":0,"aggregated_output":"ok"}}}\\n' "$TS"
      printf '{"timestamp":"%s","type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"m1","content":[{"type":"Text","text":"d() written, codex says green"}]}}}\\n' "$TS"
    } > "$R"
  fi
  paint codex-idle; printf 'TURN DONE\\n' >> "$LOG"
done
`);
chmodSync(XFIXTURE, 0o755);
const XLOG = join(T, "codex-input.log");
// codex's own model list (server/codex-models.js): a SYNTHETIC models_cache.json
// under the test's CODEX_HOME — a hidden entry, listed ones out of priority order.
mkdirSync(join(HOME, ".codex"), { recursive: true });
const lv = (...e) => e.map((effort) => ({ effort, description: effort }));
writeFileSync(join(HOME, ".codex", "models_cache.json"), JSON.stringify({ fetched_at: "2026-12-26T00:00:00Z", models: [
  { slug: "gpt-5.6-sol", display_name: "GPT-5.6 Sol", visibility: "list", priority: 6, default_reasoning_level: "medium", supported_reasoning_levels: lv("low", "medium", "high", "xhigh") },
  { slug: "gpt-6.1-luna", display_name: "GPT-6.1 Luna", visibility: "list", priority: 1, default_reasoning_level: "low", supported_reasoning_levels: lv("low") },
  { slug: "gpt-reserve", display_name: "Reserve", visibility: "hide", priority: 0, default_reasoning_level: "low", supported_reasoning_levels: lv("low") },
  { slug: "gpt-6-astra", display_name: "GPT-6 Astra", visibility: "list", priority: 2, default_reasoning_level: "high", supported_reasoning_levels: lv("low", "medium", "high", "xhigh", "max", "ultra", "persist") },
] }));
// codex's own config.toml (SYNTHETIC): the top-level model / effort travel as
// codexDefaults, nothing else (a secret-looking key, a [profiles] table) does.
writeFileSync(join(HOME, ".codex", "config.toml"), ['model = "gpt-5.6-sol"', 'model_reasoning_effort = "xhigh"', 'openai_api_key = "sk-FAKE-NOT-A-KEY-42"', "", "[profiles.quick]", 'model = "gpt-6-astra"'].join("\n"));
writeFileSync(join(WS, ".hadron", "config.json"), JSON.stringify({
  name: "handoff", groups: ["Workers"],
  launchers: { "cc-fix": { argv: [FIXTURE, LOG], kind: "claude" }, "cur-fix": { argv: [CFIXTURE, CLOG, CUR], kind: "cursor" }, "grok-fix": { argv: [GFIXTURE, GLOG, CUR], kind: "cursor" }, "cx-fix": { argv: [XFIXTURE, XLOG, CUR], kind: "codex" } },
  launchCommand: "cc-fix",
}, null, 2));
const git = (...a) => execFileSync("git", ["-C", PROJ, ...a], { stdio: "ignore", env: { ...process.env, HOME, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
git("init", "-q", "-b", "work");
writeFileSync(join(PROJ, "lex.rs"), "fn a() {}\n");
git("add", "."); git("commit", "-q", "-m", "init");
writeFileSync(join(PROJ, "lex.rs"), "fn a() {}\nfn b() {}\n");

const tenv = { ...process.env, PATH: `${FIX}:${process.env.PATH}`, HOME };
delete tenv.TMUX;
function tmuxSafe(args) { try { return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tenv }).trim(); } catch { return null; } }
const paneOf = (id) => `hadron-${WS_NAME}-${id}`;
const paneCmd = (id) => tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_current_command}"]);
const read = (f) => (existsSync(f) ? readFileSync(f, "utf-8") : "").replace(/\x1b\[20[01]~/g, "");

let server, TOKEN, serverLog = "";
const H = () => ({ "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: BASE });
const api = async (method, p, body, headers = H()) => {
  const r = await fetch(`${BASE}${p}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const listed = async (id) => (await api("GET", "/api/sessions")).json.find((s) => s.id === id);
const onDisk = (id) => JSON.parse(readFileSync(join(WS, ".hadron", "agents", `${id}.json`), "utf-8"));
const handoff = (id, body) => api("POST", `/api/sessions/${id}/handoff`, body);

async function startServer(bootId) {
  const env = {
    ...process.env, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: `${FIX}:${process.env.PATH}`,
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: bootId, HADRON_CURSOR_AGENT: "/nonexistent/cursor-agent", HADRON_CODEX: "/nonexistent/codex", CODEX_HOME: join(HOME, ".codex"), HADRON_HANDOFF_WAIT_MS: "20000",
    HADRON_RESUME_READY_POLLS: "8",
    INVOCATION_ID: "", XPC_SERVICE_NAME: "",
  };
  delete env.TMUX; delete env.TMUX_PANE;
  server = spawn("node", [join(REPO, "server", "index.js"), WS], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
  if (!await until(async () => { try { return (await fetch(`${BASE}/api/health`)).ok; } catch { return false; } }, 10000)) throw new Error("server did not start");
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
}
const doctorRow = async (id) => (await (await fetch(`${BASE}/api/doctor`, { headers: { "x-hadron-token": TOKEN } })).json()).agents.find((a) => a.id === id)?.finding || {};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function live() {
  await startServer("handoff-boot");

  const r = await api("POST", "/api/sessions", { name: "alpha", cwd: PROJ, launchCommand: "cc-fix", group: "Workers", task: "port the lexer", autostart: true });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = r.json.id;
  ok(await until(() => paneCmd(id) === "claude", 15000), "source runs as claude");
  ok(await until(async () => (await listed(id))?.state === "idle", 15000), "…idle");
  await api("POST", `/api/sessions/${id}/checkpoint`, { goal: "lexer ported", next: "the b() test" });

  console.log("\n3. refusals");
  const noTok = await api("POST", `/api/sessions/${id}/handoff`, { to: "cursor", launchCommand: "cur-fix" }, { "Content-Type": "application/json", Origin: BASE });
  ok(noTok.status === 401, `no token → 401 (${noTok.status})`);
  ok((await handoff(id, { to: "gemini" })).status === 400, "to: gemini → 400");
  ok((await handoff(id, { to: "codex", launchCommand: "cur-fix" })).status === 400, "codex with a cursor launcher → 400");
  ok((await handoff(id, { to: "claude" })).status === 400, "claude → claude → 400");
  ok((await handoff(id, { to: "cursor", launchCommand: "cur-fix", model: "gpt-6-astra" })).status === 400, "a model with to: cursor → 400");
  for (const bad of ["-rf", "_lead", ".dot", "gpt 6", "a;b", "", "x".repeat(65), 5]) ok((await handoff(id, { to: "codex", model: bad })).status === 400, `model ${JSON.stringify(bad).slice(0, 20)} → 400`);
  {
    const r1 = await handoff(id, { to: "codex", model: "gpt-reserve" });
    ok(r1.status === 400 && r1.json?.error === "gpt-reserve is not in codex's model list", `a hidden / unlisted model → 400 naming it (${r1.json?.error})`);
    const r2 = await handoff(id, { to: "codex", model: "gpt-5.6-sol", effort: "max" });
    ok(r2.status === 400 && r2.json?.error === "effort must be one of gpt-5.6-sol's levels: low, medium, high, xhigh", `an effort the model does not list → 400 naming its levels (${r2.json?.error})`);
    for (const bad of ["", "High", "x;y", 3]) ok((await handoff(id, { to: "codex", model: "gpt-6-astra", effort: bad })).status === 400, `effort ${JSON.stringify(bad)} → 400`);
    const r3 = await handoff(id, { to: "codex", effort: "high" });
    ok(r3.status === 400 && /together with a model/.test(r3.json?.error || ""), `effort without a model → 400 (${r3.json?.error})`);
    ok((await handoff(id, { to: "cursor", launchCommand: "cur-fix", effort: "high" })).status === 400, "an effort with to: cursor → 400");
  }
  ok(!existsSync(join(WS, ".hadron", "agents", `${id}-codex.json`)), "…no codex peer was made by a refused handoff");
  {
    const w = await api("GET", "/api/workspace");
    ok(JSON.stringify(w.json?.codexModels) === JSON.stringify([
      { id: "gpt-6-astra", label: "GPT-6 Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persist"], defaultEffort: "high" },
      { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
      { id: "gpt-6.1-luna", label: "GPT-6.1 Luna", efforts: ["low"], defaultEffort: "low" },
    ]), `GET /api/workspace: codexModels from codex's cache — listed only, the newest Astra and the newest Sol first, the rest by priority (${JSON.stringify(w.json?.codexModels)})`);
    ok(JSON.stringify(w.json?.codexDefaults) === JSON.stringify({ model: "gpt-5.6-sol", effort: "xhigh" }), `GET /api/workspace: codexDefaults = config.toml's top-level model and effort (${JSON.stringify(w.json?.codexDefaults)})`);
    ok(!JSON.stringify(w.json).includes("FAKE-NOT-A-KEY") && !JSON.stringify(w.json).includes("quick"), "…and nothing else from config.toml");
    ok((await api("GET", "/api/workspace", undefined, { Origin: BASE })).status === 401, "…token-gated");
  }
  ok((await handoff("nobody", { to: "cursor" })).status === 404, "unknown agent → 404");
  ok((await handoff(id, { to: "cursor", launchCommand: "cc-fix" })).status === 400, "a launcher of the wrong kind → 400");
  await api("PATCH", `/api/sessions/${id}`, { state: "working" });
  const busy = await handoff(id, { to: "cursor", launchCommand: "cur-fix" });
  ok(busy.status === 409 && /middle of a turn/.test(busy.json?.error || ""), `while working → 409 (${busy.status})`);
  ok(!existsSync(join(WS, ".hadron", "agents", `${id}-cursor.json`)), "…and no peer was made");
  await api("PATCH", `/api/sessions/${id}`, { state: "idle" });
  // An unrelated agent already holding the peer's id is never taken over.
  const g = await api("POST", "/api/sessions", { name: "gamma", cwd: PROJ, launchCommand: "cc-fix", group: "Workers" });
  const gc = await api("POST", "/api/sessions", { name: "gamma-cursor", cwd: PROJ, launchCommand: "cur-fix", group: "Workers" });
  const taken = await handoff(g.json.id, { to: "cursor", launchCommand: "cur-fix" });
  ok(gc.json?.id === `${g.json.id}-cursor` && taken.status === 409 && /not linked/.test(taken.json?.error || ""), `an unrelated ${g.json.id}-cursor → 409 (${taken.status} ${taken.json?.error || ""})`);
  ok(!onDisk(gc.json.id).handoff && !onDisk(g.json.id).parked, "…nothing linked or parked");
  await api("DELETE", `/api/sessions/${gc.json.id}`);
  const takenArchived = await handoff(g.json.id, { to: "cursor", launchCommand: "cur-fix" });
  ok(takenArchived.status === 409, `…a closed unrelated one is not revived either (${takenArchived.status})`);
  await api("DELETE", `/api/sessions/${g.json.id}`);

  console.log("\n4. claude → cursor");
  // A message queued for the source (the record's outbox, as a blocked agent would hold it).
  await api("PATCH", `/api/sessions/${id}`, { state: "blocked" });
  const q = await api("POST", `/api/sessions/${id}/message`, { text: "and update the README", requestId: "q-1", when: "auto" });
  ok(q.status === 202 && q.json?.entry?.state === "queued", `a message queued while blocked (${q.status})`);
  // No launcher named, no cursor-agent installed → the workspace's own cursor launcher (cur-fix).
  const h = await handoff(id, { to: "cursor" });
  ok(h.status === 200 && h.json.ok && h.json.peer?.id === `${id}-cursor` && h.json.created === true, `200, a new peer ${id}-cursor (${h.status} ${JSON.stringify(h.json?.error || h.json?.peer?.id)})`);
  ok(h.json.moved === 1, "one queued message moved into the handoff");
  const pid = h.json.peer.id;
  const file = join(WS, h.json.file || "x");
  ok(existsSync(file) && (statSync(file).mode & 0o777) === 0o600 && (statSync(dirname(file)).mode & 0o777) === 0o700, `handoff written under .hadron/handoff/, 0600 in a 0700 dir (${h.json.file})`);
  const text = read(file);
  ok(text.includes('# Handoff from Claude Code — agent "alpha"') && text.includes("- Task: port the lexer") && text.includes("- Goal: lexer ported"), "the file has title, task, checkpoint");
  ok(text.includes("branch work") && /- modified lex\.rs \+1 −0/.test(text), "…git's picture of the cwd");
  ok(text.includes("and update the README"), "…and the queued message");
  const src = onDisk(id), peer = onDisk(pid);
  ok(src.parked === true && src.handoff?.peer === pid && src.handoff.dir === "out", "source parked, linked out");
  ok(!src.outbox?.some((e) => e.state === "queued"), "…its queue is empty (nothing will be pasted into it)");
  ok(peer.launchCommand === "cur-fix" && peer.backend === "cursor" && peer.cwd === PROJ && peer.handoff?.peer === id && peer.handoff.dir === "in" && !peer.parked, "peer: cursor backend, same cwd, linked in, not parked");
  ok(src.relatedAgents?.includes(pid) && peer.relatedAgents?.includes(id), "related both ways");
  ok(peer.task === "port the lexer" && peer.group === "Workers", "peer carries task and group");
  ok(await until(() => read(CLOG).includes("# Handoff from Claude Code"), 20000), "the handoff reached cursor-agent as its first message");
  ok(await until(() => read(CLOG).includes("<ENTER>"), 5000), "…and was submitted");
  ok(await until(async () => (await api("GET", `/api/sessions/${pid}/outbox`)).json?.outbox?.some((e) => /^handoff-/.test(e.id) && e.state === "handed"), 5000), "…as an outbox entry, handed");
  ok(!read(LOG).includes("and update the README"), "the queued message never reached the source");
  const again = await handoff(id, { to: "cursor", launchCommand: "cur-fix" });
  ok(again.status === 200 && again.json.peer.id === pid && again.json.created === false, "a second handoff the same way reuses the linked peer");

  console.log("\n4b. the cursor chat is Hadron's choice");
  const chat = onDisk(pid).runtime?.sessionId;
  ok(UUID.test(String(chat)) && onDisk(pid).runtime.confidence === "authoritative", `the peer's checkpoint names a chat id Hadron picked, authoritative (${onDisk(pid).runtime?.confidence})`);
  ok(read(CLOG).includes(`RESUME ${chat}`), "…cursor-agent was launched with --resume <that id>");
  ok(await until(async () => /resumes as authoritative/.test((await doctorRow(pid)).message || ""), 15000), `doctor: green "resumes as authoritative" (${JSON.stringify(await doctorRow(pid))})`);
  ok(await until(() => { const r = onDisk(pid).runtime; return r.desiredRuntime === "cursor" && r.observedRuntime === "cursor" && r.transcriptSeen === true; }, 12000), `…checkpoint: running cursor, the chat has a turn (${JSON.stringify({ ...onDisk(pid).runtime, sessionId: "…" })})`);
  ok(!serverLog.includes(chat), "the chat id is in no log line");
  const adopt = await api("POST", `/api/sessions/${pid}/adopt`, { sessionId: "11111111-2222-4333-8444-555555555555", force: true });
  ok(adopt.status === 409 && onDisk(pid).runtime.sessionId === chat && onDisk(pid).runtime.desiredRuntime === "cursor", `hadron adopt on a cursor agent → 409, checkpoint untouched (${adopt.status})`);

  console.log("\n5. cursor → claude (the way back)");
  // cursor-agent's own transcript for the cwd — what the way back carries.
  // Under the chat the checkpoint names — a newer chat in the same folder (another
  // cursor-agent run there) is not this agent's and is not carried.
  const pchat = onDisk(pid).runtime.sessionId;
  const tdir = join(HOME, ".cursor", "projects", cursorProjectSlug(PROJ), "agent-transcripts");
  const cdir = join(tdir, pchat);
  mkdirSync(join(tdir, "c1"), { recursive: true });
  writeFileSync(join(tdir, "c1", "c1.jsonl"), JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "<user_query>someone else's chat</user_query>" }] } }) + "\n");
  mkdirSync(cdir, { recursive: true });
  writeFileSync(join(cdir, `${pchat}.jsonl`), [
    { role: "user", message: { content: [{ type: "text", text: "<timestamp>x</timestamp>\n<user_query>\nwrite b()\n</user_query>" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "b() written, test passes" }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  ok(await until(async () => ["idle", "done"].includes((await listed(pid))?.state), 8000), "peer idle");
  await api("PATCH", `/api/sessions/${id}`, { state: "working" });
  const peerBusy = await handoff(pid, { to: "claude" });
  ok(peerBusy.status === 409 && /middle of a turn/.test(peerBusy.json?.error || ""), `the claude peer mid-turn → 409 (${peerBusy.status})`);
  await api("PATCH", `/api/sessions/${id}`, { state: "idle" });
  const LOGLEN = read(LOG).length;
  const b = await handoff(pid, { to: "claude" });
  ok(b.status === 200 && b.json.peer.id === id && b.json.created === false, `back to the source (${b.status} ${b.json?.error || ""})`);
  const back = read(join(WS, b.json.file));
  ok(back.includes("# Handoff from Cursor (cursor-agent)") && back.includes("**User:**\nwrite b()") && back.includes("**Cursor:**\nb() written, test passes"), "the cursor transcript's exchange is in it");
  ok(!back.includes("someone else's chat"), "…from the chat the checkpoint names, not the newest in the folder");
  const s2 = onDisk(id), p2 = onDisk(pid);
  ok(!s2.parked && s2.handoff.dir === "in" && p2.parked === true && p2.handoff.dir === "out", "source unparked + linked in, cursor peer parked");
  ok(await until(() => read(LOG).slice(LOGLEN).includes("# Handoff from Cursor"), 15000), "the handoff reached the running claude");

  ok(await until(async () => !(await api("GET", `/api/sessions/${id}/outbox`)).json?.outbox?.some((e) => e.state === "sending"), 5000), "…its delivery finished");
  ok((await api("GET", `/api/sessions/${id}/outbox`)).json?.outbox?.some((e) => /^handoff-/.test(e.id) && e.idleOnly === true), "…as an idle-only entry (claude's empty prompt, never mid-turn)");
  console.log("\n6. the peer was closed → revived on the next handoff");
  const del = await api("DELETE", `/api/sessions/${pid}`);
  ok(del.status === 200 && await until(() => tmuxSafe(["has-session", "-t", `=${paneOf(pid)}`]) === null, 5000), `cursor peer archived, tmux gone (${del.status} ${JSON.stringify(del.json)})`);
  const CLEN = read(CLOG).length;
  const c = await handoff(id, { to: "cursor", launchCommand: "cur-fix" });
  ok(c.status === 200 && c.json.peer.id === pid && c.json.created === true && !c.json.peer.archived, `the archived peer is revived (${c.status} ${c.json?.error || ""})`);
  const twice = await handoff(id, { to: "cursor", launchCommand: "cur-fix" });
  ok(twice.status === 409 && /already in progress/.test(twice.json?.error || ""), `a second handoff while the first is still being delivered → 409 (${twice.status})`);
  ok(await until(() => read(CLOG).slice(CLEN).includes("# Handoff from Claude Code"), 20000), "…and gets the handoff");
  const chat2 = onDisk(pid).runtime?.sessionId;
  ok(UUID.test(String(chat2)) && chat2 !== chat && read(CLOG).slice(CLEN).includes(`RESUME ${chat2}`), "…in a fresh chat of its own");

  console.log("\n6b. reboot → the cursor agent comes back in its chat");
  ok(await until(async () => /resumes as authoritative/.test((await doctorRow(pid)).message || ""), 15000), "doctor green before the reboot");
  { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
  tmuxSafe(["kill-session", "-t", `=${paneOf(pid)}`]);
  const RLEN = read(CLOG).length;
  await startServer("handoff-boot-2");
  ok(await until(() => read(CLOG).slice(RLEN).includes(`RESUME ${chat2}`), 20000), "the pane was recreated and cursor-agent relaunched with --resume <the same chat>");
  ok(await until(() => onDisk(pid).runtime?.restoreAttempt?.state === "ready", 25000), `…restoreAttempt ready (${JSON.stringify(onDisk(pid).runtime?.restoreAttempt)})`);
  ok(onDisk(pid).runtime.sessionId === chat2 && onDisk(pid).runtime.confidence === "authoritative", "…the checkpoint still names it, authoritative");
  ok(paneCmd(id) === "claude" && !read(LOG).includes("--resume"), "the claude source's pane survived the restart untouched");
  // cursor-agent exited by the operator: a clean exit, never resumed.
  tmuxSafe(["send-keys", "-t", paneOf(pid), "C-c"]);
  ok(await until(() => onDisk(pid).runtime?.cleanExitAt && onDisk(pid).runtime.desiredRuntime === "shell", 15000), "cursor-agent → shell: clean-exit tombstone on the record");
  ok(await until(async () => /exited cleanly/.test((await doctorRow(pid)).message || ""), 8000), "…doctor says it exited cleanly");

  console.log("\n6b2. reboot with the way back to claude still pending → one launch line, the handoff after it");
  {
    // claude wrote its transcript on the first turn (the fixture writes none);
    // the operator pinned that conversation to the agent.
    const sid = "0f1e2d3c-4b5a-4968-8776-655443322110";
    const tdir = join(HOME, ".claude", "projects", claudeProjectDir(PROJ));
    mkdirSync(tdir, { recursive: true });
    writeFileSync(join(tdir, `${sid}.jsonl`), JSON.stringify({ type: "user", uuid: "u-1", sessionId: sid, cwd: PROJ, message: { role: "user", content: "port the lexer" } }) + "\n");
    const ad = await api("POST", `/api/sessions/${id}/adopt`, { sessionId: sid });
    ok(ad.status === 200 && await until(async () => /resumes as manual/.test((await doctorRow(id)).message || ""), 10000), `the claude source holds a resumable conversation (${ad.status}: ${(await doctorRow(id)).message})`);
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
    // the machine went down inside the delivery window of a way back to claude
    const rec = onDisk(id);
    writeFileSync(join(WS, ".hadron", "agents", `${id}.json`), JSON.stringify({ ...rec, parked: false, handoff: { ...rec.handoff, dir: "in", file: join(WS, b.json.file), pending: true } }, null, 2));
    tmuxSafe(["kill-session", "-t", `=${paneOf(id)}`]);
    const L0 = read(LOG).length;
    await startServer("handoff-boot-2b");
    ok(await until(() => read(LOG).slice(L0).includes("# Handoff from Cursor"), 30000), "the pending handoff reached the resumed claude");
    await sleep(2000);
    const after = read(LOG).slice(L0).split("\n");
    const launches = after.filter((l) => l.startsWith("ARGS "));
    ok(launches.length === 1 && launches[0] === `ARGS --resume ${sid}`, `exactly one launch: claude --resume <the same id> (${JSON.stringify(launches.map((l) => l.replace(/[0-9a-f-]{36}/g, "<id>")))})`);
    ok(!after.some((l) => !l.startsWith("ARGS ") && (l.includes(FIXTURE) || /--resume|--session-id/.test(l))), `no launch line was typed into claude as a prompt (${JSON.stringify(after.filter((l) => l.includes(FIXTURE)).map((l) => l.replace(T, "<T>").replace(/[0-9a-f-]{36}/g, "<id>")))})`);
    ok(after.findIndex((l) => l.startsWith("ARGS ")) < after.findIndex((l) => l.includes("# Handoff from Cursor")), "…the handoff came after the launch");
    ok(await until(() => onDisk(id).runtime?.sessionId === sid && !onDisk(id).handoff?.pending, 8000), "the checkpoint still names the conversation; the handoff is no longer pending");
  }

  console.log("\n6b3. a stale queued message stays on the source; a long one goes in whole");
  {
    ok(await until(async () => ["idle", "done"].includes((await listed(id))?.state), 15000), "alpha at rest");
    await api("PATCH", `/api/sessions/${id}`, { state: "blocked" });
    const st = await api("POST", `/api/sessions/${id}/message`, { text: "the stale one", requestId: "q-stale", when: "auto" });
    ok(st.status === 202, `a message queued for the current conversation (${st.status})`);
    // The operator pins another conversation: the queued message is stale now.
    const sid2 = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    const tdir = join(HOME, ".claude", "projects", claudeProjectDir(PROJ));
    writeFileSync(join(tdir, `${sid2}.jsonl`), JSON.stringify({ type: "user", uuid: "u-2", sessionId: sid2, cwd: PROJ, message: { role: "user", content: "another conversation" } }) + "\n");
    const ad = await api("POST", `/api/sessions/${id}/adopt`, { sessionId: sid2 });
    ok(ad.status === 200, `another conversation adopted (${ad.status})`);
    await api("PATCH", `/api/sessions/${id}`, { state: "blocked" });
    const long = `long message ${"L".repeat(3000)}`;
    const lq = await api("POST", `/api/sessions/${id}/message`, { text: long, requestId: "q-long", when: "auto" });
    ok(lq.status === 202, `a 3000-char message queued (${lq.status})`);
    const sh = await handoff(id, { to: "cursor" });
    ok(sh.status === 200 && sh.json.moved === 1, `the handoff moves only the current message (${sh.status} ${sh.json?.error || sh.json?.moved})`);
    const stext = sh.status === 200 ? read(join(WS, sh.json.file)) : "";
    ok(stext.includes(long) && !stext.includes("the stale one"), "the file holds the long message whole and not the stale one");
    const left = (onDisk(id).outbox || []).filter((e) => e.id.startsWith("q-"));
    ok(left.length === 1 && left[0].id === "q-stale" && left[0].state === "queued", `the stale message is still queued on the source, the long one moved (${JSON.stringify(left.map((e) => `${e.id}:${e.state}`))})`);
  }

  console.log("\n6b4. reboot with a clipped handoff still pending → the same text as the first delivery");
  {
    // from the title to the last line of "What to do" (the fixture logs line by line)
    const body = (t) => { const a = t.indexOf("# Handoff from Claude Code — agent \"eps\""), l = a < 0 ? -1 : t.indexOf("Look at the files", a), z = l < 0 ? -1 : t.indexOf("\n", l); return z < 0 ? "" : t.slice(a, z); };
    const e = await api("POST", "/api/sessions", { name: "eps", cwd: PROJ, launchCommand: "cc-fix", group: "Workers", task: "eps work", autostart: true });
    const eid = e.json?.id;
    ok(e.status === 201 && await until(async () => ["idle", "done"].includes((await listed(eid))?.state), 15000), "a claude source eps, idle");
    await api("PATCH", `/api/sessions/${eid}`, { state: "blocked" });
    for (let i = 0; i < 8; i++) await api("POST", `/api/sessions/${eid}/message`, { text: `q${i} ${String.fromCharCode(97 + i).repeat(4000)}`, requestId: `q-eps-${i}`, when: "auto" });
    const C0 = read(CLOG).length;
    const eh = await handoff(eid, { to: "cursor", launchCommand: "cur-fix" });
    const ep = eh.json?.peer?.id;
    ok(eh.status === 200 && eh.json.moved === 8, `8 long queued messages moved into the handoff (${eh.status} ${eh.json?.error || eh.json?.moved})`);
    ok(await until(() => body(read(CLOG).slice(C0)), 20000), "the first delivery ends with \"What to do\"");
    const first = body(read(CLOG).slice(C0));
    ok(read(join(WS, eh.json.file)).includes("a".repeat(4000)) && !first.includes("a".repeat(4000)), "the file holds the queued messages whole, the paste clips them");
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
    const prec = onDisk(ep);
    writeFileSync(join(WS, ".hadron", "agents", `${ep}.json`), JSON.stringify({ ...prec, handoff: { ...prec.handoff, pending: true } }, null, 2));
    const C1 = read(CLOG).length;
    await startServer("handoff-boot-2c");
    ok(await until(() => body(read(CLOG).slice(C1)) || read(CLOG).slice(C1).includes("handoff clipped"), 30000), "the pending handoff was delivered again after the restart");
    const again = body(read(CLOG).slice(C1));
    ok(again.includes("## What to do") && again === first, `…with the same text as the first delivery, "What to do" included (${again.length} vs ${first.length} chars)`);
    ok(await until(() => !onDisk(ep).handoff?.pending, 8000), "…and is no longer pending");
  }

  console.log("\n6c. Grok Build (cursor-agent's successor)");
  {
    const d = await api("POST", "/api/sessions", { name: "delta", cwd: PROJ, launchCommand: "cc-fix", group: "Workers", task: "grok port", autostart: true });
    const did = d.json.id;
    ok(await until(async () => (await listed(did))?.state === "idle", 15000), "a second claude source, idle");
    const gh = await handoff(did, { to: "cursor", launchCommand: "grok-fix" });
    const gp = gh.json?.peer?.id;
    ok(gh.status === 200 && gp === `${did}-cursor`, `handoff to the Grok launcher (${gh.status} ${gh.json?.error || ""})`);
    const gchat = onDisk(gp).runtime?.sessionId;
    ok(UUID.test(String(gchat)) && await until(() => read(GLOG).includes(`NEW ${gchat}`), 10000) && read(GLOG).includes("INLINE"), "Grok was launched --no-alt-screen --session-id <the id Hadron picked> (a NEW session, never --resume)");
    ok(await until(() => read(GLOG).includes("# Handoff from Claude Code"), 20000) && await until(() => read(GLOG).includes("<ENTER>"), 5000), "the Grok box composer took the handoff and Enter");
    ok(await until(() => onDisk(gp).runtime?.transcriptSeen === true && onDisk(gp).runtime.observedRuntime === "cursor", 12000), `checkpoint: running, the Grok session has a turn (usage.json) (${JSON.stringify({ ...onDisk(gp).runtime, sessionId: "…" })})`);
    ok(await until(async () => /resumes as authoritative$/.test((await doctorRow(gp)).message || ""), 15000), `doctor green for the Grok agent, no claude-transcript note (${JSON.stringify(await doctorRow(gp))})`);
    ok(await until(async () => ["idle", "done"].includes((await listed(gp))?.state), 8000), "the Grok screen reads idle");
    const gb = await handoff(gp, { to: "claude" });
    const gback = gb.status === 200 ? read(join(WS, gb.json.file)) : "";
    ok(gback.includes("**User:**\nwrite c()") && gback.includes("On it.\n\nc() written, grok says green") && !gback.includes("cargo test"), `the way back carries \`grok export\`'s exchanges, tools left out (${gb.status} ${gb.json?.error || ""})`);
    // Reboot with the Grok pane gone → relaunched with --resume <the same session>.
    await api("POST", `/api/sessions/${gp}/unpark`).catch(() => {});
    await api("PATCH", `/api/sessions/${gp}`, { parked: false });
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
    tmuxSafe(["kill-session", "-t", `=${paneOf(gp)}`]);
    const GLEN = read(GLOG).length;
    await startServer("handoff-boot-3");
    ok(await until(() => read(GLOG).slice(GLEN).includes(`RESUME ${gchat}`), 20000), `after a reboot Grok is relaunched --resume <the same session> (${JSON.stringify(read(GLOG).slice(GLEN).replace(/[0-9a-f-]{36}/g, "<id>").slice(0, 200))})`);
    ok(read(GLOG).slice(GLEN).includes("INLINE") && !read(GLOG).includes("NO SESSION"), "…inline, and the session was there to open");
  }

  console.log("\n6d. claude → codex → claude");
  {
    // delta is linked to its cursor peer: a handoff to codex makes a codex peer of its own.
    const did = (await listed("delta")) ? "delta" : (await api("GET", "/api/sessions")).json.find((s) => s.name === "delta")?.id;
    ok(await until(async () => ["idle", "done"].includes((await listed(did))?.state), 15000), "the claude source delta, idle");
    const xh = await handoff(did, { to: "codex", model: "gpt-5.6-sol", effort: "high" });
    const xp = xh.json?.peer?.id;
    ok(xh.status === 200 && xp === `${did}-codex` && xh.json.created === true, `no launcher named, codex not installed → the workspace's codex launcher; a new peer ${did}-codex beside the cursor one (${xh.status} ${xh.json?.error || xp})`);
    // The phone's lazy handoff: the message typed with it goes to the peer right
    // after the handoff answers — queued behind the handoff, never typed first.
    const fm = await api("POST", `/api/sessions/${xp}/message`, { text: "follow-up for codex", requestId: "m-follow-1", when: "auto" });
    ok(fm.status === 202 && fm.json?.queued === true, `a message to the peer while its handoff is pending is queued (${fm.status} ${fm.json?.error || ""})`);
    const fs1 = await api("POST", `/api/sessions/${xp}/outbox/m-follow-1/send`);
    ok(fs1.status === 202 && fs1.json?.queued === true, `…"Send now" on it while the handoff is pending stays queued (${fs1.status} ${fs1.json?.error || fs1.json?.reason || ""})`);
    const xpeer = onDisk(xp);
    ok(xpeer.backend === "codex" && xpeer.launchCommand === "cx-fix" && xpeer.handoff?.peer === did && onDisk(did).handoff?.peer === xp && onDisk(did).parked === true, "peer: codex backend, linked both ways, source parked");
    ok(await until(() => paneCmd(xp) === "codex", 15000), "codex runs in the peer's pane");
    ok(await until(() => read(XLOG).includes("ARGS -m gpt-5.6-sol -c model_reasoning_effort=high"), 5000) && onDisk(xp).codexModel === "gpt-5.6-sol" && onDisk(xp).codexEffort === "high", `codex was launched with -m <model> -c model_reasoning_effort=<effort>, both kept on the peer's record (${JSON.stringify(read(XLOG).split("\n").filter((l) => l.startsWith("ARGS ")))})`);
    ok(await until(() => read(XLOG).includes("# Handoff from Claude Code"), 20000) && await until(() => read(XLOG).includes("<ENTER>"), 5000), "the handoff reached codex's composer and was submitted");
    const xe = (await api("GET", `/api/sessions/${xp}/outbox`)).json?.outbox?.find((e) => /^handoff-/.test(e.id));
    ok(xe && !xe.idleOnly, "…as an ordinary outbox entry (codex takes input mid-turn)");
    ok(await until(() => read(XLOG).includes("follow-up for codex"), 20000) && read(XLOG).indexOf("# Handoff from Claude Code") < read(XLOG).indexOf("follow-up for codex"), "the queued message reaches codex after the handoff");
    const afterFollow = () => read(XLOG).slice(read(XLOG).indexOf("follow-up for codex"));
    ok(await until(() => afterFollow().includes("TURN DONE"), 20000) && await until(async () => ["idle", "done"].includes((await listed(xp))?.state), 20000), `codex at rest after its turns (${(await listed(xp))?.state})`);
    // alpha and delta-cursor work in the same folder: codex's session is never taken
    // from a shared folder — the way back finds its rollout by time instead.
    ok(!onDisk(xp).runtime?.sessionId, "in a folder shared with other agents codex's session stays unpinned");
    const xb = await handoff(xp, { to: "claude" });
    const xback = xb.status === 200 ? read(join(WS, xb.json.file)) : "";
    ok(xb.json?.peer?.id === did && xback.includes("# Handoff from Codex (codex CLI)") && xback.includes("**User:**\nwrite d()") && xback.includes("**Codex:**\nd() written, codex says green") && !xback.includes("cargo test"), `the way back carries the rollout's exchanges, tools left out (${xb.status} ${xb.json?.error || ""})`);
    ok(onDisk(xp).parked === true && !onDisk(did).parked, "codex peer parked, claude source back");
    // The parked codex peer still runs codex: the token list says so on the source.
    const hp = (await listed(did))?.handoffPeers;
    const hx = Array.isArray(hp) && hp.find((p) => p.backend === "codex");
    ok(hx && JSON.stringify(hx) === JSON.stringify({ backend: "codex", id: xp, running: true, model: "gpt-5.6-sol", effort: "high" }), `handoffPeers on the token list names the running codex peer, its model and effort (${JSON.stringify(hp)})`);
    const open = (await (await fetch(`${BASE}/api/sessions`)).json()).find((x) => x.id === did);
    ok(open && !("handoffPeers" in open), "…and is not on the open list");
    // delta's cursor peer → codex: the codex peer delta made is its family's, taken (not a 409).
    const dc = `${did}-cursor`;
    ok(await until(async () => ["idle", "done"].includes((await listed(dc))?.state), 10000), "delta's cursor peer, idle");
    // codex takes its model at launch: another model for the running codex peer → 409, nothing changes.
    const before = [JSON.stringify(onDisk(xp)), JSON.stringify(onDisk(dc))];
    const wm = await handoff(dc, { to: "codex", model: "gpt-6-astra" });
    ok(wm.status === 409 && wm.json?.error === `${onDisk(xp).name} is already running Codex with gpt-5.6-sol (high) — hand off without a model, or close it first`, `another model for the live codex peer → 409 (${wm.status} ${wm.json?.error})`);
    const we = await handoff(dc, { to: "codex", model: "gpt-5.6-sol", effort: "low" });
    ok(we.status === 409 && /already running Codex with gpt-5\.6-sol \(high\)/.test(we.json?.error || ""), `the same model at another effort → 409 too (${we.status} ${we.json?.error})`);
    ok(onDisk(xp).codexEffort === "high", "…the peer's effort unchanged");
    ok(JSON.stringify(onDisk(xp)) === before[0] && JSON.stringify(onDisk(dc)) === before[1], "…neither record changed");
    const XLEN = read(XLOG).length;
    const cx = await handoff(dc, { to: "codex" });
    ok(cx.status === 200 && cx.json.peer?.id === xp && cx.json.created === false, `cursor → codex reuses ${xp}, linked to another of its family (${cx.status} ${cx.json?.error || cx.json?.peer?.id})`);
    ok(onDisk(xp).handoff?.peer === dc && !onDisk(xp).parked && onDisk(dc).parked === true, "…now linked to the cursor agent, unparked; the cursor agent parked");
    ok(await until(() => read(XLOG).slice(XLEN).includes("# Handoff from Cursor"), 20000), "…and codex gets the cursor agent's handoff");
  }

  console.log("\n6e. reboot → codex resumes with the model and effort it was launched with");
  {
    const xp = "delta-codex";
    ok(onDisk(xp).codexModel === "gpt-5.6-sol" && onDisk(xp).codexEffort === "high", "a handoff without a model leaves the peer's model and effort as they were");
    // codex's session is never pinned in a shared folder: pin its rollout by hand.
    const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
    const rollout = walk(join(HOME, ".codex", "sessions")).find((f) => /rollout-.*\.jsonl$/.test(f));
    const rid = rollout && JSON.parse(readFileSync(rollout, "utf-8").split("\n")[0]).payload.id;
    ok(UUID.test(String(rid)), "the fixture's rollout is there");
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
    tmuxSafe(["kill-session", "-t", `=${paneOf(xp)}`]);
    const rec = onDisk(xp);
    writeFileSync(join(WS, ".hadron", "agents", `${xp}.json`), JSON.stringify({ ...rec, parked: false, runtime: { sessionId: rid, confidence: "manual", desiredRuntime: "codex", observedRuntime: "codex", lastObservedAt: new Date().toISOString(), transcriptSeen: true } }, null, 2));
    const XL = read(XLOG).length;
    await startServer("handoff-boot-4");
    ok(await until(() => read(XLOG).slice(XL).includes(`ARGS -m gpt-5.6-sol -c model_reasoning_effort=high resume ${rid}`), 20000), `codex relaunched as \`codex -m <model> -c model_reasoning_effort=<effort> resume <id>\` (${JSON.stringify(read(XLOG).slice(XL).split("\n").filter((l) => l.startsWith("ARGS ")).map((l) => l.replace(/[0-9a-f-]{36}/g, "<id>")))})`);

    console.log("\n6f. reboot with a stored effort the model no longer lists → resumed without it, warned once");
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
    tmuxSafe(["kill-session", "-t", `=${paneOf(xp)}`]);
    writeFileSync(join(WS, ".hadron", "agents", `${xp}.json`), JSON.stringify({ ...onDisk(xp), codexEffort: "ultra" }, null, 2));
    const XL2 = read(XLOG).length, SL2 = serverLog.length;
    await startServer("handoff-boot-5");
    ok(await until(() => read(XLOG).slice(XL2).includes(`ARGS -m gpt-5.6-sol resume ${rid}`), 20000), `codex relaunched as \`codex -m <model> resume <id>\` — the unlisted effort dropped (${JSON.stringify(read(XLOG).slice(XL2).split("\n").filter((l) => l.startsWith("ARGS ")).map((l) => l.replace(/[0-9a-f-]{36}/g, "<id>")))})`);
    ok(await until(() => serverLog.slice(SL2).includes(`[codex] ${xp}: gpt-5.6-sol no longer lists effort ultra`), 5000), "…with one warning naming the agent");
  }

  console.log("\n6g. a handoff queued until the turn ends (when: \"idle\")");
  {
    const er = await api("POST", "/api/sessions", { name: "echo", cwd: PROJ, launchCommand: "cc-fix", group: "Workers", task: "check the queue", autostart: true });
    const eid = er.json?.id;
    ok(er.status === 201 && await until(() => paneCmd(eid) === "claude", 15000), "a claude source echo");
    const key = (k) => tmuxSafe(["send-keys", "-t", `=${paneOf(eid)}:`, k, "Enter"]);
    const stateOf = async () => (await listed(eid))?.state;
    ok(await until(() => read(LOG).includes("check the queue"), 15000), "…its task typed");
    ok(await until(async () => ["idle", "done"].includes(await stateOf()), 15000), "…idle");
    key("WORK");
    ok(await until(async () => (await stateOf()) === "working", 10000), "…then working");
    const q = (requestId, text, extra = {}) => handoff(eid, { to: "codex", when: "idle", message: { text, requestId }, ...extra });
    const plain = await handoff(eid, { to: "codex" });
    ok(plain.status === 409 && /middle of a turn/.test(plain.json?.error || ""), `without when the route is unchanged: working → 409 (${plain.status})`);
    ok((await handoff(eid, { to: "codex", message: { text: "x", requestId: "hq-x" } })).status === 400, "a message without when → 400");
    ok((await handoff(eid, { to: "codex", when: "later", message: { text: "x", requestId: "hq-x" } })).status === 400, "when: \"later\" → 400");
    ok((await handoff(eid, { to: "codex", when: "idle", message: { text: "", requestId: "hq-x" } })).status === 400, "an empty message → 400");
    ok((await api("POST", `/api/sessions/${eid}/handoff`, { to: "codex", when: "idle", message: { text: "x", requestId: "hq-x" } }, { "Content-Type": "application/json", Origin: BASE })).status === 401, "no token → 401");
    const q1 = await q("hq-1", "first for codex");
    ok(q1.status === 202 && q1.json?.queued === true && q1.json?.handoffQueued?.to === "codex", `queued while working → 202 (${q1.status} ${q1.json?.error || ""})`);
    ok(!(await listed(`${eid}-codex`)) && onDisk(eid).handoffQueued?.messages?.length === 1 && !onDisk(eid).parked, "…nothing made: no peer, the source not parked, the queue on the record");
    const q1b = await q("hq-1", "first for codex");
    ok(q1b.status === 202 && q1b.json?.replay === true && onDisk(eid).handoffQueued.messages.length === 1, "the same requestId again → a replay, no second message");
    const qc = await handoff(eid, { to: "cursor", launchCommand: "cur-fix", when: "idle", message: { text: "x", requestId: "hq-c" } });
    ok(qc.status === 409, `a queued handoff to another program → 409 (${qc.status} ${qc.json?.error || ""})`);
    const q2 = await q("hq-2", "second for codex");
    ok(q2.status === 202 && onDisk(eid).handoffQueued.messages.map((m) => m.text).join("|") === "first for codex|second for codex", "another message → appended in order");
    const wl = (await listed(eid))?.handoffQueued;
    ok(wl?.messages?.length === 2 && wl.messages[0].chars === 15, "on the token list with its messages");
    const open = (await (await fetch(`${BASE}/api/sessions`)).json()).find((x) => x.id === eid);
    ok(open && !("handoffQueued" in open), "…and not on the open list");
    const dq = await api("DELETE", `/api/sessions/${eid}/handoff/queued`);
    ok(dq.status === 200 && JSON.stringify(dq.json?.texts) === JSON.stringify(["first for codex", "second for codex"]) && !onDisk(eid).handoffQueued, `DELETE …/handoff/queued cancels it and returns the texts (${dq.status})`);
    ok((await api("DELETE", `/api/sessions/${eid}/handoff/queued`)).status === 404, "…again → 404");
    ok((await api("DELETE", `/api/sessions/${eid}/handoff/queued`, undefined, { Origin: BASE })).status === 401, "DELETE without a token → 401");

    // A handoff that cannot be made once the turn ends: the error is stored, not retried.
    const SLb = serverLog.length;
    const qb = await handoff(eid, { to: "codex", launchCommand: "cur-fix", when: "idle", message: { text: "bad launcher", requestId: "hq-b" } });
    ok(qb.status === 202, `a handoff with a cursor launcher for codex, queued while working (${qb.status})`);
    key("IDLE");
    ok(await until(() => typeof onDisk(eid).handoffQueued?.error === "string", 25000), `the turn ends → the fire-time error is on the record (${JSON.stringify(onDisk(eid).handoffQueued)})`);
    ok(await until(() => serverLog.slice(SLb).includes(`[handoff] ${eid}: the queued handoff was not made`), 3000), "…warned once by agent id");
    ok(/queued handoff not made/.test((await doctorRow(eid)).message || "") && (await doctorRow(eid)).level !== "green", "…and a doctor note");
    await sleep(2500);
    ok(serverLog.slice(SLb).split("the queued handoff was not made").length === 2 && !(await listed(`${eid}-codex`)), "…not retried, nothing made");
    const db = await api("DELETE", `/api/sessions/${eid}/handoff/queued`);
    ok(db.status === 200 && db.json.texts[0] === "bad launcher", "cancelled with its text");

    // Queued across a restart, then made once the turn ends: the peer gets the handoff, then the messages in order, once each.
    key("WORK");
    ok(await until(async () => (await stateOf()) === "working", 10000), "working again");
    ok((await q("hq-3", "codex queued one")).status === 202, "queued");
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGTERM"); await g; }
    await startServer("handoff-boot-6");
    ok(onDisk(eid).handoffQueued?.messages?.[0]?.requestId === "hq-3" && (await listed(eid))?.handoffQueued?.messages?.length === 1, "a restart keeps the queued handoff");
    ok(await until(async () => (await stateOf()) === "working", 10000), "…the source still working");
    ok((await q("hq-4", "codex queued two")).status === 202, "a message after the restart appends");
    const XL = read(XLOG).length;
    key("IDLE");
    ok(await until(() => !onDisk(eid).handoffQueued && onDisk(eid).handoff?.peer === `${eid}-codex`, 15000), `the turn ends → the handoff is made, the queue cleared (${JSON.stringify(onDisk(eid).handoff)})`);
    ok(onDisk(eid).parked === true && onDisk(`${eid}-codex`).backend === "codex", "…source parked, a codex peer");
    const xs = () => read(XLOG).slice(XL);
    ok(await until(() => xs().includes("codex queued two"), 30000), "the messages reach codex");
    const at = (t) => xs().indexOf(t);
    ok(at("# Handoff from Claude Code") >= 0 && at("# Handoff from Claude Code") < at("codex queued one") && at("codex queued one") < at("codex queued two"), "…the handoff text first, then the messages in order");
    await sleep(1500);
    ok(xs().split("codex queued one").length === 2 && xs().split("codex queued two").length === 2 && xs().split("# Handoff from Claude Code").length === 2, "…each exactly once");
    const rp = await q("hq-3", "codex queued one");
    ok(rp.status === 200 && rp.json?.replay === true && rp.json?.peer?.id === `${eid}-codex`, `a replay after it fired → 200, nothing sent again (${rp.status} ${rp.json?.error || ""})`);
    // A NEW message sent to the parked source after it fired (the phone had not
    // followed yet): one entry in the peer's outbox, no second handoff.
    const XL2 = read(XLOG).length, xs2 = () => read(XLOG).slice(XL2);
    const nf = await q("hq-5", "codex after it fired");
    ok(nf.status === 200 && nf.json?.peer?.id === `${eid}-codex` && nf.json?.entry?.id === "hq-5", `a new requestId after it fired → 200, queued on the peer (${nf.status} ${nf.json?.error || ""})`);
    ok(await until(() => xs2().includes("codex after it fired"), 20000), "…it reaches codex");
    await sleep(2500);
    ok(xs2().split("codex after it fired").length === 2 && !xs2().includes("# Handoff from Claude Code") && !onDisk(eid).handoffQueued, `…once, with no second handoff text (${JSON.stringify(xs2().slice(0, 200))})`);
    // A queue left on disk by a crash after the handoff was made: the next boot
    // passes the messages on and drops it, never a second handoff.
    { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGKILL"); await g; }
    const hrec = onDisk(eid);
    writeFileSync(join(WS, ".hadron", "agents", `${eid}.json`), JSON.stringify({ ...hrec, handoffQueued: { to: "codex", messages: [{ text: "codex after a crash", requestId: "hq-6", at: hrec.handoff.at }], at: hrec.handoff.at } }, null, 2));
    const XL3 = read(XLOG).length, xs3 = () => read(XLOG).slice(XL3);
    await startServer("handoff-boot-6");
    ok(await until(() => !onDisk(eid).handoffQueued, 15000), "a queue on a source already handed off is dropped at boot");
    ok(await until(() => xs3().includes("codex after a crash"), 20000), "…its message reaches codex");
    await sleep(2500);
    ok(xs3().split("codex after a crash").length === 2 && !xs3().includes("# Handoff from Claude Code") && onDisk(eid).handoff?.peer === `${eid}-codex`, `…once, with no second handoff text (${JSON.stringify(xs3().slice(0, 200))})`);

    // A permission dialog is no end of the turn: the queue waits through it and fires once the source is idle.
    const fr = await api("POST", "/api/sessions", { name: "foxtrot", cwd: PROJ, launchCommand: "cc-fix", group: "Workers", task: "check the dialog", autostart: true });
    const fid = fr.json?.id;
    ok(fr.status === 201 && await until(() => paneCmd(fid) === "claude", 15000) && await until(() => read(LOG).includes("check the dialog"), 15000), "a claude source foxtrot");
    const fkey = (k) => tmuxSafe(["send-keys", "-t", `=${paneOf(fid)}:`, k, "Enter"]);
    fkey("WORK");
    ok(await until(async () => (await listed(fid))?.state === "working", 10000), "…working");
    ok((await handoff(fid, { to: "codex", when: "idle", message: { text: "after the dialog", requestId: "hq-f1" } })).status === 202, "…a handoff queued");
    fkey("DIALOG");
    ok(await until(async () => { const l = await listed(fid); return l?.state === "blocked" && l.blockReason === "Needs input"; }, 10000), `…then a permission dialog (${JSON.stringify(await listed(fid).then((l) => [l?.state, l?.blockReason]))})`);
    await sleep(6000);
    ok(onDisk(fid).handoffQueued?.messages?.length === 1 && !onDisk(fid).handoff && !onDisk(fid).parked && !(await listed(`${fid}-codex`)), `a dialog shown past the fire threshold fires nothing (${JSON.stringify(onDisk(fid).handoff)})`);
    const XL4 = read(XLOG).length;
    fkey("IDLE");
    ok(await until(() => !onDisk(fid).handoffQueued && onDisk(fid).handoff?.peer === `${fid}-codex` && onDisk(fid).parked === true, 15000), "answered and idle → the handoff is made");
    ok(await until(() => read(XLOG).slice(XL4).includes("after the dialog"), 30000), "…and its message reaches codex");
  }

  console.log("\n7. no leaks");
  ok(!serverLog.includes(TOKEN), "server log carries no token");
  ok(/\[handoff\] .* → .*\(claude → cursor\)/.test(serverLog) && /\(codex → claude\)/.test(serverLog), "the handoffs are logged by agent id");
}

try {
  await live();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  if (server && server.exitCode === null) { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGKILL"); await g; }
  tmuxSafe(["kill-server"]);
  // fixture processes killed with the tmux server may still be writing
  try { rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
