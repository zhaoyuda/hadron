/**
 * The composer's outbox (chat view, G3) at the REAL tmux boundary:
 * POST /api/sessions/:id/message with a requestId — idempotent, serialised per
 * pane, pasted at once while working (claude queues it), queued while blocked, handed/failed/uncertain on
 * the record — plus GET/DELETE …/outbox and the list wire form.
 *
 * Private tmux server (HADRON_TMUX_SOCKET) + a process actually NAMED claude:
 * the fixture reads lines from its tty into a log and prints `❯ ` so the state
 * detector reads idle. What reached "claude" is what is in the log.
 *
 * Run: node test/unit/test-outbox.js
 * Requires: tmux on PATH.
 */
import "./hadron-home.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { quotaResetAt, trackUsageLimit, usageReady, usageWire, usageLimitBlock, usageDueAt, markUsageTry, usageStopReason, usageSwitchHold, USAGE_GRACE_MS, USAGE_RETRY_MS } from "../../server/outbox.js";
import { detectState, usageWindowHead } from "../../server/state-detector.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
const PORT = await new Promise((res, rej) => {
  const srv = createServer(); srv.on("error", rej);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;
const TTL_MS = 4000; // handed entries are forgotten after this (HADRON_OUTBOX_HANDED_TTL_MS)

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

const T = mkdtempSync(join(tmpdir(), "hadron-outbox-"));
const SOCK = join(T, "tmux.sock");
const HOME = join(T, "home");
const FIX = join(T, "bin");
const WS = join(T, "ws");
const LOG = join(T, "claude-input.log");
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
// The server's TMPDIR: its hadron-msg-* paste dirs land here, so the leak check
// sees this server's and no other run's.
const STMP = join(T, "stmp");
for (const d of [HOME, FIX, WS, STMP, join(WS, "a1"), join(WS, ".hadron")]) mkdirSync(d, { recursive: true });
writeFileSync(join(HOME, ".profile"), `export PATH="${FIX}:$PATH"\nunset HISTFILE\n`); // no .bash_history written into T while the cleanup removes it
writeFileSync(join(HOME, ".bashrc"), `export PATH="${FIX}:$PATH"\nunset HISTFILE\n`); // no .bash_history written into T while the cleanup removes it
const FIXTURE = join(FIX, "claude");
const DLG = join(T, "dialog.txt");
// claude refusing a turn at its empty prompt / a block claude is still retrying (state-detector fixtures).
for (const [to, from] of [["model.txt", "blocked-model-issue.txt"], ["ratelim.txt", "blocked-retry-banner-dot-in-message.txt"], ["usage.txt", "blocked-out-of-credits.txt"], ["usageretry.txt", "blocked-retry-banner-truncated-head.txt"]]) {
  writeFileSync(join(T, to), readFileSync(new URL(`./fixtures/state-detector/${from}`, import.meta.url), "utf-8").split("\n").filter((l) => l.trim()).slice(-14).join("\n") + "\n");
}
// The subscription window's usage limit at claude's empty prompt (the goal-paused
// fixture's head with claude's "usage limit reached · send a message after it
// resets …" wording — test-state-eval's string, the variant claude does not get
// past by itself), the same with a draft in the box, and the same screen with a
// login error in its place.
{
  const gp = readFileSync(new URL("./fixtures/state-detector/blocked-goal-paused-rate-limited.txt", import.meta.url), "utf-8").split("\n").filter((l) => l.trim()).slice(-14).join("\n") + "\n";
  writeFileSync(join(T, "window.txt"), gp.replace("the request was rate limited · send a message to retry", "usage limit reached · send a message after it resets to continue automatic retries"));
  writeFileSync(join(T, "windowdraft.txt"), gp.replace("the request was rate limited · send a message to retry", "usage limit reached · send a message after it resets to continue automatic retries").replace(/^❯[ \u00a0]$/m, "❯ half-typed thought"));
  writeFileSync(join(T, "login.txt"), gp.replace(/^.*Goal paused.*$/m, "● Please run /login · API Error: 401"));
  // claude's "You've hit your session limit · resets …" screen (test-state-eval fixture),
  // its reply quoting a permission menu: a menu above claude's box is transcript,
  // no dialog — the reset delivery is not held for it.
  writeFileSync(join(T, "session.txt"), readFileSync(new URL("./fixtures/state-detector/blocked-session-limit.txt", import.meta.url), "utf-8").split("\n").filter((l) => l.trim()).slice(-14)
    .flatMap((l) => l === "● Reading the module first." ? [l, "  The menu showed:", "  ❯ 1. Yes", "    2. No", "  Esc to cancel"] : [l]).join("\n") + "\n");
}
// claude's Bash permission dialog (the blocked-dialog-bash-v2 shape) — what the
// fixture paints on a DIALOG line, pinned at the bottom like claude does.
writeFileSync(DLG, `──────────────────────────────────────────────────────────────────────────────────────────────────────────────
 Bash command
 Remove zz.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 rm -f zz.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to
      /home/user/proj
      from this project
   3. No

 Esc to cancel · Tab to amend
`);
// A process named claude (exec -a) that logs every line typed at it and shows
// a ❯ prompt — enough for pane_current_command, the shell guard and the state
// detector. Bracketed-paste markers arrive as bytes in the line; stripped below.
writeFileSync(FIXTURE, `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a claude bash "$0" "$@"; fi
# Launched as the builtin \`claude\` (no argv): the paths come from the env.
case "$1" in -*|"") LOG="$HADRON_FIX_LOG"; DLG="$HADRON_FIX_DLG" ;; *) LOG="$1"; DLG="$2" ;; esac
LIMITED=
printf '\\n❯ \\n'
while IFS= read -r line; do
  if [ -n "$SPIN" ] && { [ "$line" = DIALOG ] || [ "$line" = IDLE ] || [ "$line" = WORK ] || [ "$line" = STALE ] || [ "$line" = STALEOLD ]; }; then kill "$SPIN" 2>/dev/null; wait "$SPIN" 2>/dev/null; SPIN=; fi
  if [ "$line" = DIALOG ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$DLG"; continue; fi
  if [ "$line" = IDLE ]; then printf '\\e[2J\\e[H\\n❯ \\n'; continue; fi
  if [ "$line" = WORK ]; then ( i=1; while :; do printf '\\e[2J\\e[H\\n✻ Thinking… (%ss · 12 tokens)\\n\\n❯ \\n' "$i"; i=$((i+1)); sleep 0.3; done ) & SPIN=$!; continue; fi
  if [ "$line" = EDITOR ]; then printf '\\e[?1049h\\e[2J\\e[Hsome notes in an editor\\n'; continue; fi
  if [ "$line" = NOEDITOR ]; then printf '\\e[?1049l\\e[2J\\e[H\\n❯ \\n'; continue; fi
  if [ "$line" = DRAFT ]; then printf '\\e[2J\\e[H\\n❯ half-typed thought\\n'; continue; fi
  if [ "$line" = DRAFT2 ]; then printf '\\e[2J\\e[H\\n────────\\n❯ \\n  second line of a draft\\n────────\\n  footer text\\n'; continue; fi
  if [ "$line" = DRAFT3 ]; then printf '\\e[2J\\e[H\\n❯ \\e[38;2;170;180;190mcoloured draft\\e[0m\\n'; continue; fi
  if [ "$line" = BOXED ]; then printf '\\e[2J\\e[H\\n────────\\n❯\\302\\240\\n────────\\n  footer text\\n'; continue; fi
  if [ "$line" = HINT ]; then printf '\\e[2J\\e[H\\n❯\\302\\240\\e[2mtry this\\e[0m\\n'; continue; fi
  if [ "$line" = MODELERR ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/model.txt"; continue; fi
  if [ "$line" = RATELIM ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/ratelim.txt"; continue; fi
  if [ "$line" = USAGE ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/usage.txt"; continue; fi
  if [ "$line" = WINDOW ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/window.txt"; continue; fi
  if [ "$line" = WINDOWDRAFT ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/windowdraft.txt"; continue; fi
  if [ "$line" = LOGIN ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/login.txt"; continue; fi
  # LIMITED: every turn typed lands back on the session limit (that screen is
  # drawn again instead of the prompt) until UNLIMITED.
  if [ "$line" = LIMITED ]; then LIMITED=1; printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/session.txt"; continue; fi
  if [ "$line" = UNLIMITED ]; then LIMITED=; printf '\\e[2J\\e[H\\n❯ \\n'; continue; fi
  if [ "$line" = USAGERETRY ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/usageretry.txt"; continue; fi
  if [ "$line" = NOPROMPT ]; then printf '\\e[2J\\e[Hplain output, no prompt\\n'; continue; fi
  if [ "$line" = STALE ]; then printf '\\e[2J\\e[H\\n✻ Thinking… (3s · 12 tokens)\\n\\n❯ \\n'; continue; fi
  if [ "$line" = STALEOLD ]; then printf '\\e[2J\\e[H\\n✻ Pondering… (9s · 40 tokens)\\n\\n❯ \\n'; continue; fi
  printf '%s\\n' "$line" >> "$LOG"
  if [ -n "$LIMITED" ]; then printf '\\e[2J\\e[H'; yes '' | head -n 40; cat "$(dirname "$DLG")/session.txt"; else printf '\\n❯ \\n'; fi
done
`);
chmodSync(FIXTURE, 0o755);
// A process named cursor-agent painting real cursor-agent screens
// (fixtures/cursor): the composer, the approval box, a draft in the box, a
// running turn. Every line it reads is logged and the empty composer comes back.
const CLOG = join(T, "cursor-input.log");
const CUR = join(T, "cursor-screens");
mkdirSync(CUR);
for (const [to, from] of [["idle", "02-idle"], ["approval", "12-perm-1"], ["typed", "04-typed"], ["work", "05-run-1"]]) {
  writeFileSync(join(CUR, `${to}.txt`), readFileSync(new URL(`./fixtures/cursor/${from}.txt`, import.meta.url), "utf-8").replace(/\n+$/, "\n"));
}
const CFIXTURE = join(FIX, "cursor-fix");
writeFileSync(CFIXTURE, `#!/usr/bin/env bash
if [ -z "$HADRON_FIX_REEXEC" ]; then HADRON_FIX_REEXEC=1 exec -a cursor-agent bash "$0" "$@"; fi
LOG="$1"; D="$2"
paint() { printf '\\e[2J\\e[H'; cat "$D/$1.txt"; }
paint idle
while IFS= read -r line; do
  case "$line" in
    C_IDLE) paint idle ;; C_APPROVAL) paint approval ;; C_TYPED) paint typed ;; C_WORK) paint work ;;
    # C_ARM: the next paste is read raw up to its bracketed end, then the
    # approval box comes up — between the paste and the Enter that follows it.
    C_ARM) paint idle; stty -icanon -echo min 1; printf '\\e[?2004h'; buf=""
      while IFS= read -r -d '~' chunk; do buf+="$chunk~"; case "$buf" in *$'\\e[201~') break ;; esac; done
      printf 'ARMED:%s\\n' "$buf" >> "$LOG"; paint approval; printf '\\e[?2004l'; stty icanon echo ;;
    "") printf '<ENTER>\\n' >> "$LOG"; paint idle ;;
    *) printf '%s\\n' "$line" >> "$LOG"; paint idle ;;
  esac
done
`);
chmodSync(CFIXTURE, 0o755);
writeFileSync(join(WS, ".hadron", "config.json"), JSON.stringify({
  name: "outbox", groups: ["Workers"],
  launchers: { "cc-fix": { argv: [FIXTURE, LOG, DLG], kind: "claude" }, "cur-fix": { argv: [CFIXTURE, CLOG, CUR], kind: "cursor" } },
}, null, 2));

const tenv = { ...process.env, PATH: `${FIX}:${process.env.PATH}`, HOME };
delete tenv.TMUX;
function tmuxS(args) { return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tenv }); }
function tmuxSafe(args) { try { return tmuxS(args).trim(); } catch { return null; } }
const paneOf = (id) => `hadron-${WS_NAME}-${id}`;
const paneCmd = (id) => tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_current_command}"]);
const typed = () => (existsSync(LOG) ? readFileSync(LOG, "utf-8") : "").replace(/\x1b\[20[01]~/g, "").split("\n").filter(Boolean);
const listBuffers = () => tmuxSafe(["list-buffers", "-F", "#{buffer_name}"]) || "";
const tmpLeaks = () => readdirSync(STMP).filter((n) => n.startsWith("hadron-msg-"));
const PICK_HOLD = join(T, "usage-pick-hold");

let server, TOKEN, serverLog = "";
function bootServer() {
  const env = {
    ...process.env, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: `${FIX}:${process.env.PATH}`,
    HADRON_TMUX_SOCKET: SOCK, TMPDIR: STMP, HADRON_BOOT_ID: "outbox-boot", HADRON_OUTBOX_HANDED_TTL_MS: String(TTL_MS),
    HADRON_STALE_SETTLE_POLLS: "8", HADRON_TEST_ENTER_FAIL: "ENTER-FAIL-MARK", HADRON_OUTBOX_HOLD_WARN_MS: "2000",
    INVOCATION_ID: "", XPC_SERVICE_NAME: "",
    // the builtin `claude` launcher runs the fixture (on PATH) with these paths
    HADRON_FIX_LOG: LOG, HADRON_FIX_DLG: DLG,
    // usage-limit timing scaled down: grace after the reset, the one retry, the "held long" note
    HADRON_USAGE_GRACE_MS: "1000", HADRON_USAGE_RETRY_MS: "4000", HADRON_USAGE_HOLD_WARN_MS: "1500",
    HADRON_TEST_USAGE_PICK_HOLD: PICK_HOLD,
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
const api = async (method, p, body) => {
  const r = await fetch(`${BASE}${p}`, { method, headers: H(), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const msg = (id, body) => api("POST", `/api/sessions/${id}/message`, body);
const setState = (id, state) => api("PATCH", `/api/sessions/${id}`, { state });
const outbox = async (id) => (await api("GET", `/api/sessions/${id}/outbox`)).json.outbox;
const listed = async (id) => (await api("GET", "/api/sessions")).json.find((s) => s.id === id);
const onDisk = (id) => JSON.parse(readFileSync(join(WS, ".hadron", "agents", `${id}.json`), "utf-8"));
let seq = 0;
const rid = () => `t-${Date.now().toString(36)}-${++seq}`;

// claude's statusline receipt (server/quota.js) in the server's config dir
// (HOME/.claude — the server's CLAUDE_CONFIG_DIR default under the test HOME).
const RECEIPT = join(HOME, ".claude", "hadron-quota.json");
// at_limit as the sink writes it: claude's own percentage ≥ 100.
const rlWindow = (w) => (w && w.used_percentage >= 100 ? { ...w, at_limit: true } : w);
function writeReceipt(fiveHour, sevenDay) {
  mkdirSync(dirname(RECEIPT), { recursive: true });
  writeFileSync(RECEIPT, JSON.stringify({ at: new Date().toISOString(), rate_limits: { five_hour: rlWindow(fiveHour), ...(sevenDay ? { seven_day: rlWindow(sevenDay) } : {}) } }));
}

function pureUsage() {
  console.log("\n0. usage-limit reset (pure): quotaResetAt / trackUsageLimit / usageReady");
  const now = 1_800_000_000_000;
  const at = new Date(now).toISOString();
  const q = (...w) => ({ at, windows: w });
  const full = (key, resetsAt) => ({ key, usedPct: 100, atLimit: true, resetsAt });
  ok(quotaResetAt(null, now) === null && quotaResetAt(q(), now) === null, "no receipt / no windows → unknown");
  ok(quotaResetAt(q({ key: "five_hour", usedPct: 80, resetsAt: now / 1000 + 600 }), now) === null, "a window under 100 % says nothing about the block");
  ok(quotaResetAt(q({ key: "five_hour", usedPct: 100, resetsAt: now / 1000 + 600 }), now) === null, "a window the widget rounds to 100 % (claude's number 99.5) is not at the limit — atLimit decides");
  ok(quotaResetAt(q(full("five_hour", now / 1000 - 5)), now) === null, "a reset already passed is no reset to wait for");
  const both = q(full("five_hour", now / 1000 + 600), full("seven_day", now / 1000 + 9000));
  ok(quotaResetAt(both, now) === now + 9000 * 1000, "a head naming no window (goal paused), two windows used up → the LATER reset");
  ok(quotaResetAt(q(full("five_hour", now / 1000 + 600), { key: "seven_day", usedPct: 80, atLimit: false, resetsAt: now / 1000 + 9000 }), now, { window: "five_hour" }) === now + 600 * 1000,
    "a session / 5-hour head → the five_hour window's reset (the weekly window not used up)");
  ok(quotaResetAt(both, now, { window: "five_hour" }) === now + 9000 * 1000,
    "…the weekly window used up too, resetting LATER → that later reset (a paste at the five_hour reset would meet the weekly limit)");
  ok(quotaResetAt(q(full("five_hour", now / 1000 + 9000), full("seven_day", now / 1000 + 600)), now, { window: "five_hour" }) === now + 9000 * 1000,
    "…another used-up window resetting EARLIER → the five_hour reset");
  ok(quotaResetAt(q(full("seven_day", now / 1000 + 9000)), now, { window: "five_hour" }) === null, "…and only five_hour: a used-up weekly window alone is no reset for a session head");
  // The receipt's own `at` is no test: the sink rewrites an unchanged picture
  // only every 5 min, and a restart during the block moves usageSince.
  {
    const early = { at: new Date(now - 3 * 60000).toISOString(), windows: [full("five_hour", now / 1000 + 600)] };
    ok(quotaResetAt(early, now, { window: "five_hour", since: now }) === now + 600 * 1000, "a receipt written 3 min before the block, its window at the limit with a reset to come → that reset");
    const later = now + 20 * 60000; // Hadron restarted 20 min into the block: usageSince = the restart
    const longer = { at: early.at, windows: [full("five_hour", now / 1000 + 3600)] };
    ok(quotaResetAt(longer, later, { window: "five_hour", since: later }) === now + 3600 * 1000, "a restart during the block (usageSince = the restart) → the same receipt arms again");
    const gone = { at: new Date(now - 4 * 3600000).toISOString(), windows: [full("five_hour", now / 1000 - 60)] };
    ok(quotaResetAt(gone, now, { since: now }) === null, "a receipt whose window reset before the block began → nothing");
    ok(quotaResetAt(q(full("five_hour", now / 1000 + 600)), now, { since: now + 600 * 1000 }) === null, "a reset not after the block's start is not this block's reset");
    const t = { state: "blocked", blockReason: "Usage limit", usageWindow: "five_hour", usageSince: now };
    trackUsageLimit(t, early, now + 1000, { armed: true });
    ok(t.usageResetAt === now + 600 * 1000, "trackUsageLimit arms from a receipt written before the block");
    const r = { state: "blocked", blockReason: "Usage limit", usageWindow: "five_hour" };
    trackUsageLimit(r, longer, later, { armed: true });
    ok(r.usageSince === later && r.usageResetAt === now + 3600 * 1000, "…and after a restart (a fresh session picture) from the same receipt");
  }
  const s = { state: "blocked", blockReason: "Usage limit", usageWindow: "five_hour" };
  ok(usageLimitBlock(s) && !usageLimitBlock({ ...s, backend: "cursor" }) && !usageLimitBlock({ ...s, dialog: { key: "x" } }) && !usageLimitBlock({ ...s, blockReason: "Model unavailable" }),
    "usageLimitBlock: claude only, no dialog, Usage limit only");
  const window = q(full("five_hour", now / 1000 + 60));
  // armed = the window head on screen + the builtin claude launcher (index.js decides)
  trackUsageLimit(s, window, now, { armed: false });
  ok(!s.usageResetAt && !usageReady(s, now + 3600000) && usageWire(s).resetsAt === null && s.usageSince === now, "not armed (credits, a model's limit, a wrapper launcher …) → the receipt is not applied, reset unknown; the block's start is noted");
  trackUsageLimit(s, null, now, { armed: true });
  ok(!s.usageResetAt && !usageReady(s, now) && usageWire(s).resetsAt === null, "armed, no receipt at 100 % → unknown reset, not ready");
  trackUsageLimit(s, q(full("five_hour", now / 1000 + 60), { key: "seven_day", usedPct: 40, atLimit: false, resetsAt: now / 1000 + 9000 }), now, { armed: true });
  const first = now + 60000 + USAGE_GRACE_MS;
  ok(USAGE_GRACE_MS === 90000 && s.usageResetAt === now + 60000 && usageDueAt(s, "e1") === first, "known reset (the session head's own window) → due at reset + 90 s grace");
  ok(!usageReady(s, now + 60000, "e1") && !usageReady(s, first - 1, "e1") && usageReady(s, first, "e1"), "…not ready at the reset itself, ready after the grace");
  ok(usageWire(s, now).resetsAt === new Date(now + 60000).toISOString() && usageWire(s, now).sendAt === new Date(first).toISOString() && !usageWire(s, now).retry, "…the wire carries the reset and the send time as ISO");
  // An attempt that failed before the paste: counted, the SAME entry once more.
  markUsageTry(s, "e1", false, first + 5);
  const second = first + 5 + USAGE_RETRY_MS;
  ok(USAGE_RETRY_MS === 900000 && usageDueAt(s, "e1") === second && !usageReady(s, second - 1, "e1") && usageReady(s, second, "e1"), "an attempt that failed before the paste → ONE more attempt 15 min later, for the same entry");
  ok(usageDueAt(s, "e2") === null && !usageReady(s, second, "e2"), "…never for the next entry (the first one gone from the head of the queue)");
  s.outbox = [{ id: "e1", state: "queued" }];
  ok(usageWire(s, first + 10).retry === true && usageWire(s, first + 10).sendAt === new Date(second).toISOString(), "…the wire says it is the retry");
  // A stale entry (written for an earlier conversation) ahead of it is not the
  // head — the dispatcher skips it, and so does the wire.
  s.outbox = [{ id: "old", state: "queued", conversationId: "conv-a" }, { id: "e1", state: "queued", conversationId: "conv-b" }];
  ok(usageWire(s, first + 10, "conv-b").retry === true && !usageWire(s, first + 10, "conv-b").gaveUp && usageDueAt(s, undefined, "conv-b") === second && usageStopReason(s, undefined, "conv-b") === null,
    "a stale queued entry ahead of the one the attempt was for → still the retry, not \"no longer first\"");
  s.outbox = [{ id: "e1", state: "queued" }];
  trackUsageLimit(s, q(full("five_hour", (now + 60000) / 1000)), first + 10, { armed: true });
  ok(usageDueAt(s, "e1") === second, "the same reset read again changes nothing");
  markUsageTry(s, "e1", false, second);
  ok(usageDueAt(s, "e1") === null && !usageReady(s, second + 99 * 3600000, "e1") && usageWire(s).gaveUp === true && usageWire(s).sendAt === null && /both attempts failed/.test(usageWire(s).stopReason),
    "two attempts → no third, ever, for this reset (gaveUp + stopReason on the wire)");
  // A paste that landed and claude back on the same limit: nothing more, not the next entry either.
  trackUsageLimit(s, q(full("five_hour", (second + 600000) / 1000)), second + 1000, { armed: true });
  const third = second + 600000 + USAGE_GRACE_MS;
  ok(usageDueAt(s, "e1") === third && !usageWire(s, second + 1000).retry, "a LATER reset → attempts start again (reset + grace)");
  markUsageTry(s, "e1", true, third);
  s.outbox = [{ id: "e2", state: "queued" }];
  ok(usageDueAt(s, "e2") === null && usageDueAt(s, "e1") === null && usageWire(s).gaveUp === true && /met the limit again/.test(usageWire(s).stopReason),
    "the first attempt's paste landed and claude is back on the limit → no retry, the NEXT entry is not sent (gaveUp, the reason on the wire)");
  trackUsageLimit(s, q(full("five_hour", (third + 600000) / 1000)), third + 1000, { armed: true });
  const fourth = third + 600000 + USAGE_GRACE_MS;
  ok(usageDueAt(s, "e2") === fourth, "…a later reset after that → the next entry goes then");
  s.usageHold = { reason: "a dialog is on screen", since: 0 };
  ok(!usageWire(s, fourth + 1000).holdReason, "a hold just after the due time is not said yet");
  ok(usageWire(s, fourth + 5 * 60000 + 1).holdReason === "a dialog is on screen", "…held more than 5 min past due → holdReason on the wire");
  // A switch (/model, /effort — idle-only) is the dispatcher's next while the head
  // message is due: nothing is sent while it waits, and that is said like a held paste.
  delete s.usageHold;
  const sw = { id: "sw1", state: "queued", idleOnly: true, text: "/model opus" };
  ok(usageSwitchHold(s, sw, "e2", fourth - 1) === null && !s.usageHold, "a queued switch ahead before the due time → no hold");
  ok(usageSwitchHold(s, sw, "e2", fourth + 1000) === fourth && /\/model opus/.test(s.usageHold?.reason || ""), `…past due → usageHold names the switch (${s.usageHold?.reason})`);
  ok(/\/model opus/.test(usageWire(s, fourth + 5 * 60000 + 1).holdReason || ""), "…held more than 5 min past due → the wire's holdReason names it");
  ok(usageSwitchHold(s, { id: "e2", state: "queued", text: "hi" }, "e2", fourth + 2000) === null && !s.usageHold, "the switch gone (an ordinary entry next) → the hold is cleared");
  s.usageHold = { reason: "a dialog is on screen", since: 0 };
  usageSwitchHold(s, { id: "e2", state: "queued", text: "hi" }, "e2", fourth + 2000);
  ok(s.usageHold?.reason === "a dialog is on screen", "…a hold the paste itself set is not cleared by it");
  const w = { ...s, state: "working" }; trackUsageLimit(w, null, now, { armed: false });
  ok(w.usageResetAt === s.usageResetAt && w.usageArmed && w.usageHold, "a turn in flight (the attempt's own) keeps what is known");
  const known = s.usageResetAt;
  trackUsageLimit(s, window, now, { armed: false });
  ok(usageWire(s).resetsAt === null && usageDueAt(s) === null && !usageReady(s, known + 99 * 3600000) && !s.usageHold, "the block's head changes to one the receipt does not describe → unknown on the wire, never sent");
  trackUsageLimit(s, null, now, { armed: true });
  ok(s.usageResetAt === known && usageDueAt(s, "e2") === known + USAGE_GRACE_MS, "…the window head back in the same block (the receipt has dropped the passed window) → the reset learned before still counts");
  s.state = "idle"; s.usageResetAt = 1; s.usageTry = { for: 1, n: 1, at: 1 }; trackUsageLimit(s, null, now);
  ok(s.usageResetAt === undefined && s.usageTry === undefined && s.usageSince === undefined && usageWire(s) === undefined, "a turn that ends normally → everything forgotten, nothing on the wire");

  console.log("\n0b. which full screens arm the timed send (detectState → usageWindow)");
  const usageFix = (name) => readFileSync(new URL(`./fixtures/state-detector/${name}.txt`, import.meta.url), "utf-8").split("\n");
  // Arm: the subscription-window heads claude does not retry itself.
  for (const [name, kind] of [
    ["blocked-session-limit", "five_hour"],            // "You've hit your session limit · resets …"
    ["blocked-5hour-limit", "five_hour"],              // "You've hit your 5-hour limit · resets …"
    ["blocked-goal-paused-usage-limit-send", "any"],   // "Goal paused · usage limit reached · send a message after it resets …"
  ]) {
    const v = detectState(usageFix(name));
    ok(v.state === "blocked" && v.blockReason === "Usage limit" && v.usageWindow === kind, `arms    ${name} → usageWindow ${kind} (${v.state} ${v.blockReason} ${v.usageWindow})`);
    ok(usageWindowHead(usageFix(name).find((l) => /hit your|Goal paused/.test(l))) === kind, `…usageWindowHead on its line → ${kind}`);
  }
  // Block, never arm: a model's own limit, credits, spend caps, budgets, rate limits, retry banners,
  // and the goal notice that says claude continues by itself at the reset.
  for (const name of ["blocked-goal-paused-usage-limit", "blocked-fable-limit", "blocked-usage-limit-bare", "blocked-out-of-credits", "blocked-org-out-of-credits", "blocked-org-credit-cap",
    "blocked-shared-budget", "blocked-goal-paused-rate-limited", "blocked-goal-paused-wrapped-45", "blocked-retry-banner-dot-in-message", "blocked-retry-banner-truncated-head"]) {
    const v = detectState(usageFix(name));
    ok(v.state === "blocked" && v.blockReason === "Usage limit" && !v.usageWindow, `no arm  ${name} (blocked Usage limit, usageWindow ${v.usageWindow})`);
  }
  // A reply quoting the line, and the line above a later prompt: not blocked at all.
  // Nor the words without claude's bullet: a reply's continuation line, a lone reply line, a draft in the box.
  for (const name of ["idle-session-limit-quoted", "idle-session-limit-answered", "idle-session-limit-continuation", "idle-usage-limit-reply-line", "idle-session-limit-draft"]) {
    const v = detectState(usageFix(name));
    ok(v.state !== "blocked" && !v.usageWindow, `no block ${name} (${v.state})`);
  }
  // Heads with no evidence of claude printing them never arm (and model limits never do).
  for (const line of ["● Session limit reached · resets 5pm", "● Weekly limit reached · resets Fri 5pm", "● Opus limit reached", "● You've hit your Opus limit · resets 1am (UTC). /model to switch models.", "✻ Session limit reached · Retrying in 3s (5pm) · attempt 3/10",
    "∴ Goal paused · usage limit reached · continues automatically when it resets", "∴ Goal paused · usage limit reached", "● Usage limit reached · set to continue automatically 5pm",
    "  You've hit your session limit · resets 4pm"])
    ok(usageWindowHead(line) === null, `no arm  ${line.slice(0, 70)}`);
}

async function main() {
  pureUsage();
  bootServer();
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
  const r = await api("POST", "/api/sessions", { name: "ob-a1", cwd: join(WS, "a1"), launchCommand: "cc-fix", group: "Workers", autostart: true });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = r.json.id;
  tmuxSafe(["resize-window", "-t", paneOf(id), "-x", "120", "-y", "30"]);
  ok(await until(() => paneCmd(id) === "claude", 15000), `fixture runs in the pane as "claude" (${paneCmd(id)})`);
  ok(await until(async () => (await listed(id))?.state === "idle", 15000), "state detector reads the fixture's ❯ prompt as idle");

  console.log("\n1. immediate delivery with a requestId → handed, idempotent replay");
  let id1 = rid();
  let a = await msg(id, { text: "你好，第一条", requestId: id1, when: "auto", deviceId: "dev-A" });
  ok(a.status === 200 && a.json.ok === true && a.json.entry?.state === "handed" && a.json.entry.handedAt, `200 handed (${a.status} ${a.json?.entry?.state})`);
  ok(a.json.entry?.deviceId === "dev-A" && a.json.entry.id === id1, "entry carries requestId + deviceId");
  ok(await until(() => typed().includes("你好，第一条"), 5000), "the fixture received the line");
  let b = await msg(id, { text: "你好，第一条", requestId: id1, when: "auto" });
  ok(b.status === 200 && b.json.replay === true && b.json.entry?.state === "handed", `same requestId again → replay of the handed entry (${b.status})`);
  await sleep(600);
  ok(typed().filter((l) => l === "你好，第一条").length === 1, "…and the line was pasted exactly once");
  ok((await outbox(id)).some((e) => e.id === id1 && e.state === "handed"), "GET /outbox lists the handed entry");
  ok(onDisk(id).outbox?.some((e) => e.id === id1), "…and it is on the record");

  console.log("\n2. working: pasted at once (claude queues it for its next step)");
  await setState(id, "working");
  const idw = rid();
  a = await msg(id, { text: "干活时也发", requestId: idw, when: "auto" });
  ok(a.status === 200 && a.json.entry?.state === "handed", `200 handed while working (${a.status})`);
  ok(await until(() => typed().includes("干活时也发"), 2000), "…and the fixture received it at once");
  ok(a.json.entry.handedWhile === "working" && (await outbox(id)).find((e) => e.id === idw)?.handedWhile === "working", "…stamped handedWhile: working, on the wire too (the chat view does not wait for a bubble)");
  await setState(id, "idle");

  console.log("\n2b. queued while blocked, delivered once the dialog is gone");
  await setState(id, "blocked");
  const idq = rid();
  a = await msg(id, { text: "等一下再发", requestId: idq, when: "auto" });
  ok(a.status === 202 && a.json.queued === true && a.json.entry?.state === "queued", `202 queued while blocked (${a.status})`);
  b = await msg(id, { text: "等一下再发", requestId: idq, when: "auto" });
  ok(b.status === 202 && b.json.replay === true, "replay of a queued entry is 202 again");
  await sleep(1500);
  ok(!typed().includes("等一下再发") && (await outbox(id)).find((e) => e.id === idq)?.state === "queued", "nothing pasted into the dialog; entry still queued");
  ok((await listed(id)).outbox?.find((e) => e.id === idq)?.state === "queued", "the sessions list carries the queued entry");
  await setState(id, "idle");
  ok(await until(async () => (await outbox(id)).find((e) => e.id === idq)?.state === "handed", 4000), "handed within a few seconds of idle");
  ok(await until(() => typed().includes("等一下再发"), 2000), "…and the fixture received it");

  console.log("\n2c. a dialog on the screen the detector has not read yet: auto holds, nothing goes into its field");
  // The fixture paints the dialog this instant; the detector's verdict follows
  // within a tick. The POST lands in that window (most runs — the pane is read
  // again under the pane lock, so the entry is held either way), and whichever
  // path held it, the field never gets the text: that is the contract.
  tmuxS(["send-keys", "-t", paneOf(id), "DIALOG", "Enter"]);
  const idd = rid();
  a = await msg(id, { text: "别进对话框", requestId: idd, when: "auto" });
  ok(a.status === 202 && a.json.queued === true && a.json.entry?.state === "queued", `202 queued with the dialog on screen (${a.status}, ${a.json.entry?.state})`);
  // A quiet pane is captured only every 5th tick and blocked latches after two
  // snaps: up to ~10 s during which only the under-lock read protects the field.
  ok(await until(async () => (await listed(id))?.state === "blocked", 15000), "the detector reads the dialog as blocked (quiet-pane throttle + hysteresis: up to 10 s)");
  await new Promise((r) => setTimeout(r, 1500));
  ok(!typed().includes("别进对话框") && (await outbox(id)).find((e) => e.id === idd)?.state === "queued", "…nothing typed into the dialog, the entry is still queued");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("别进对话框"), 8000), "…delivered once the dialog is gone");
  ok(await until(async () => (await listed(id))?.state === "idle", 5000), "the detector reads the prompt again");

  console.log("\n2d. a dialog hold that cannot be saved is not queued either (same rule as 12)");
  tmuxS(["send-keys", "-t", paneOf(id), "DIALOG", "Enter"]);
  await until(async () => (await listed(id))?.state === "blocked", 15000);
  await setState(id, "idle"); // the detector's verdict says prompt; only the under-lock read sees the dialog
  chmodSync(join(WS, ".hadron", "agents"), 0o500);
  const idhs = rid();
  const hs = await msg(id, { text: "HOLD-SAVE-FAIL", requestId: idhs, when: "auto" });
  chmodSync(join(WS, ".hadron", "agents"), 0o755);
  ok(hs.status === 500 && /not queued/.test(hs.json.error) && !hs.json.error.includes(WS), `→ 500 "${hs.json.error}", no path echoed`);
  ok(!(await outbox(id)).some((e) => e.id === idhs), "…the entry is not on the record");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  await until(async () => (await listed(id))?.state === "idle", 8000);
  await sleep(2500);
  ok(!typed().includes("HOLD-SAVE-FAIL"), "…and it is never delivered");

  console.log("\n2e. when:idle (the composer bar's /model): never pasted mid-turn, whatever the cached state says");
  tmuxS(["send-keys", "-t", paneOf(id), "WORK", "Enter"]); // a turn on screen: the detector reads working on its own after the override
  await sleep(300);
  await setState(id, "working");
  const idi = rid();
  a = await msg(id, { text: "/model sonnet", requestId: idi, when: "idle" });
  ok(a.status === 202 && a.json.entry?.state === "queued" && a.json.entry.idleOnly === true, `202 queued while working, idleOnly on the entry (${a.status})`);
  ok(onDisk(id).outbox?.find((e) => e.id === idi)?.idleOnly === true, "…idleOnly persisted on the record");
  const idAfter = rid();
  b = await msg(id, { text: "after-the-switch", requestId: idAfter, when: "auto" });
  ok(b.status === 202 && b.json.entry?.state === "queued", `an ordinary message behind it queues too — order kept (${b.status})`);
  const sni = await api("POST", `/api/sessions/${id}/outbox/${idi}/send`);
  ok(sni.status === 202 && sni.json.entry?.state === "queued", `"Send now" cannot force it mid-turn (${sni.status} ${sni.json?.entry?.state})`);
  await sleep(1500);
  ok(!typed().includes("/model sonnet") && !typed().includes("after-the-switch"), "nothing pasted while working");
  // The screen says working, the (manual) verdict says idle: only the under-lock read holds it.
  await setState(id, "idle");
  await sleep(1500);
  ok(!typed().includes("/model sonnet") && ["queued", "sending"].includes((await outbox(id)).find((e) => e.id === idi)?.state), "the screen shows a turn running → held under the lock though the verdict says idle");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("/model sonnet"), 10000), "delivered once claude is at its prompt");
  ok(await until(() => typed().includes("after-the-switch"), 8000), "…and the message behind it follows");
  const tl = typed();
  ok(tl.indexOf("/model sonnet") < tl.indexOf("after-the-switch"), "…in that order");
  // A paste handed a moment ago may have started a turn the detector has not read.
  await until(async () => (await listed(id))?.state === "idle", 8000);
  const idps = rid(), idm = rid();
  a = await msg(id, { text: "prompt-just-sent", requestId: idps, when: "auto" });
  b = await msg(id, { text: "/effort high", requestId: idm, when: "idle" });
  ok(a.status === 200 && b.status === 202, `right after a handed paste → held (${a.status}/${b.status})`);
  ok(await until(() => typed().includes("/effort high"), 10000), "…and delivered once the settle window passed");
  // A leftover spinner line above the prompt (claude leaves one after a turn):
  // the screen never moves, so it is not a turn — the pick goes.
  tmuxS(["send-keys", "-t", paneOf(id), "STALE", "Enter"]);
  await sleep(3500);
  await setState(id, "idle");
  const idst = rid();
  a = await msg(id, { text: "/model haiku", requestId: idst, when: "idle" });
  ok(a.status === 200 && a.json.entry?.state === "handed", `a static leftover spinner is not a turn → handed (${a.status} ${a.json?.entry?.state})`);
  // A pick that is being judged (the 1.1-s second look) while a message is posted
  // behind it: the pick goes back to queued, the message must not overtake it.
  tmuxS(["send-keys", "-t", paneOf(id), "WORK", "Enter"]);
  await sleep(3500); // past the settle window of the pick handed above: the pick reaches the lock
  await setState(id, "idle"); // verdict says idle, the screen animates a turn
  const idr1 = rid(), idr2 = rid();
  const p1 = msg(id, { text: "/model opus", requestId: idr1, when: "idle" });
  await sleep(150);
  const p2 = msg(id, { text: "after-opus", requestId: idr2, when: "auto" });
  const [r1, r2] = await Promise.all([p1, p2]);
  ok(r1.status === 202 && r2.status === 202, `both held while the turn runs (${r1.status}/${r2.status} ${r2.json?.entry?.state})`);
  await sleep(1000);
  ok(!typed().includes("after-opus") && !typed().includes("/model opus"), "…nothing typed mid-turn, the message did not overtake the pick");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("after-opus"), 12000), "…both delivered once at the prompt");
  const tl2 = typed();
  ok(tl2.indexOf("/model opus") !== -1 && tl2.indexOf("/model opus") < tl2.indexOf("after-opus"), "…the pick first");
  // Only at claude's own ❯ prompt: a screen without one (verdict idle — an
  // inconclusive screen keeps it) holds the pick, and so does a full-screen editor.
  tmuxS(["send-keys", "-t", paneOf(id), "NOPROMPT", "Enter"]);
  await sleep(3500);
  await setState(id, "idle");
  const idnp = rid();
  a = await msg(id, { text: "/model noprompt", requestId: idnp, when: "idle" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `no ❯ prompt on screen → held under the lock (${a.status} ${a.json?.entry?.state})`);
  await sleep(1500);
  ok(!typed().includes("/model noprompt"), "…nothing typed");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("/model noprompt"), 10000), "…delivered once the prompt is back");
  tmuxS(["send-keys", "-t", paneOf(id), "EDITOR", "Enter"]);
  await sleep(3500);
  await setState(id, "idle");
  const ided = rid();
  a = await msg(id, { text: "/model ineditor", requestId: ided, when: "idle" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `a full-screen editor in the pane → held (${a.status} ${a.json?.entry?.state})`);
  await sleep(1500);
  ok(!typed().includes("/model ineditor"), "…nothing typed into the editor");
  tmuxS(["send-keys", "-t", paneOf(id), "NOEDITOR", "Enter"]);
  await setState(id, "idle");
  ok(await until(() => typed().includes("/model ineditor"), 10000), "…delivered once the editor is closed");
  // A draft the operator left in claude's input box: the pick would join it and
  // Enter submit both — held until the box is empty. claude's own dim suggestion
  // in an empty box is no draft.
  tmuxS(["send-keys", "-t", paneOf(id), "DRAFT", "Enter"]);
  await sleep(3500);
  await setState(id, "idle");
  const iddr = rid();
  a = await msg(id, { text: "/model ondraft", requestId: iddr, when: "idle" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `text in claude's input box → held (${a.status} ${a.json?.entry?.state})`);
  await sleep(1500);
  ok(!typed().includes("/model ondraft"), "…nothing typed onto the draft");
  tmuxS(["send-keys", "-t", paneOf(id), "DRAFT2", "Enter"]);
  await sleep(1500);
  ok(!typed().includes("/model ondraft"), "…a draft on the box's second row holds it too");
  tmuxS(["send-keys", "-t", paneOf(id), "DRAFT3", "Enter"]);
  await sleep(1500);
  ok(!typed().includes("/model ondraft"), "…and a truecolour draft (38;2;… is a colour, not dim)");
  tmuxS(["send-keys", "-t", paneOf(id), "HINT", "Enter"]);
  ok(await until(() => typed().includes("/model ondraft"), 10000), "…delivered once the box is empty (a dim suggestion is no draft)");
  // claude's real layout: ──── / empty ❯ / ──── / footer — the footer is outside the box.
  tmuxS(["send-keys", "-t", paneOf(id), "BOXED", "Enter"]);
  await sleep(3500);
  await setState(id, "idle");
  a = await msg(id, { text: "/model boxed", requestId: rid(), when: "idle" });
  ok(a.status === 200 && a.json.entry?.state === "handed", `an empty box between ──── borders with a footer below → handed (${a.status} ${a.json?.entry?.state})`);
  // "Model unavailable" at claude's empty prompt: a switch is the way out — it goes.
  // A usage limit claude is still retrying on its own is a turn — held.
  tmuxS(["send-keys", "-t", paneOf(id), "RATELIM", "Enter"]);
  ok(await until(async () => (await listed(id))?.blockReason === "Usage limit", 8000), "a retrying usage-limit screen reads blocked · Usage limit");
  await sleep(3500);
  const idrl = rid();
  a = await msg(id, { text: "/model whileretry", requestId: idrl, when: "idle" });
  await sleep(1500);
  ok(a.status === 202 && !typed().includes("/model whileretry"), `…a switch is held while claude retries (${a.status})`);
  // a dispatcher pass holds it as `sending` while it re-reads the screen (DELETE → 409 then): ask until it settles
  ok(await until(async () => (await api("DELETE", `/api/sessions/${id}/outbox/${idrl}`)).status === 200, 3000) && !typed().includes("/model whileretry"), "…and can be cancelled");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  await until(async () => (await listed(id))?.state !== "blocked", 8000);
  tmuxS(["send-keys", "-t", paneOf(id), "MODELERR", "Enter"]);
  ok(await until(async () => (await listed(id))?.blockReason === "Model unavailable", 8000), "the model-issue screen reads blocked · Model unavailable");
  a = await msg(id, { text: "/model recover", requestId: rid(), when: "idle" });
  ok(a.status === 200 && a.json.entry?.state === "handed" && await until(() => typed().includes("/model recover"), 3000), `…a model switch goes through that block (${a.status} ${a.json?.entry?.state})`);
  b = await msg(id, { text: "ordinary-while-blocked", requestId: rid(), when: "auto" });
  ok(b.status === 202 || (await listed(id))?.state !== "blocked", `…an ordinary message still waits out a block (${b.status})`);
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("ordinary-while-blocked"), 10000), "…delivered once the block is gone");
  await until(async () => ["idle", "done"].includes((await listed(id))?.state), 8000);
  // The other order: a message queued during the block, THEN a switch — the switch
  // goes past it (the message waits on the block the switch ends), the message after.
  tmuxS(["send-keys", "-t", paneOf(id), "MODELERR", "Enter"]);
  ok(await until(async () => (await listed(id))?.blockReason === "Model unavailable", 8000), "model-issue screen again");
  b = await msg(id, { text: "ordinary-first", requestId: rid(), when: "auto" });
  ok(b.status === 202, `…an ordinary message queues behind the block (${b.status})`);
  await sleep(3500); // past the settle window of the last handed entry
  a = await msg(id, { text: "/model overtake", requestId: rid(), when: "idle" });
  ok(a.status === 200 && a.json.entry?.state === "handed" && typed().includes("/model overtake") && !typed().includes("ordinary-first"),
    `…a switch after it goes past it (${a.status} ${a.json?.entry?.state})`);
  // claude answers the switch with the error again (that model is unavailable too):
  // the typed switch above is superseded text, the block is the screen drawn again
  tmuxS(["send-keys", "-t", paneOf(id), "MODELERR", "Enter"]);
  a = await msg(id, { text: "/model second", requestId: rid(), when: "idle" });
  ok(a.status === 202, `…a second switch inside the settle window queues (${a.status})`);
  ok(await until(() => typed().includes("/model second"), 10000) && !typed().includes("ordinary-first"), "…and the dispatcher takes it past the message too, the block still up");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("ordinary-first"), 10000) && typed().includes("/model overtake") && typed().indexOf("/model overtake") < typed().indexOf("ordinary-first"),
    "…and the message is delivered after the switch, once the block is gone");
  await until(async () => ["idle", "done"].includes((await listed(id))?.state), 8000);
  const v1 = await msg(id, { text: "x", requestId: rid(), when: "later" });
  ok(v1.status === 400 && /idle/.test(v1.json.error), `when:"later" → 400 naming the choices (${v1.status})`);

  console.log("\n2e2. a hold that outlasts HADRON_OUTBOX_HOLD_WARN_MS is said: log line + doctor note");
  tmuxS(["send-keys", "-t", paneOf(id), "DIALOG", "Enter"]);
  await until(async () => (await listed(id))?.state === "blocked", 15000);
  await setState(id, "idle"); // the verdict says prompt; only the under-lock read sees the dialog
  const idlong = rid();
  a = await msg(id, { text: "LONG-HOLD", requestId: idlong, when: "auto" });
  ok(a.status === 202, `held (${a.status})`);
  // The verdict is kept at "prompt" (a misreading detector): the dispatcher
  // keeps trying, the under-lock read keeps holding.
  const holdLogged = await until(async () => { await setState(id, "idle"); return new RegExp(`${id}: a queued message has been held for over 2 s — claude is showing a dialog`).test(serverLog); }, 12000, 500);
  ok(holdLogged, "…a warning in the server log once the hold passed the threshold, with the reason");
  // The note is up while the hold goes on (the misreading verdict kept at prompt).
  let row = null;
  await until(async () => {
    await setState(id, "idle");
    row = ((await api("GET", "/api/doctor")).json.agents || []).find((x) => x.id === id);
    return /queued chat message has been held/.test(row?.finding?.message || "");
  }, 10000, 700);
  ok(row && /queued chat message has been held since .* — claude is showing a dialog/.test(row.finding?.message) && row.finding?.level !== "green", `…and a doctor note, at least yellow (this fixture's row is red already) (${row?.finding?.level}: ${String(row?.finding?.message).slice(-160)})`);
  ok(!typed().includes("LONG-HOLD"), "…nothing typed into the dialog");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("LONG-HOLD"), 8000), "…delivered once the dialog is gone");
  await until(async () => (await listed(id))?.state === "idle", 8000);

  console.log("\n2g. usage limit: the queue goes out after the receipt's reset (+ grace) — builtin claude, subscription window only");
  await until(async () => ["idle", "done"].includes((await listed(id))?.state), 8000);
  const g_sAt = await listed(id);
  ok(Array.isArray(g_sAt.handoffTo) && g_sAt.handoffTo.includes("cursor") && !g_sAt.handoffTo.includes("claude"),
    `handoffTo lists the backends the route would accept (${JSON.stringify(g_sAt.handoffTo)})`);
  const g_anonAt = (await (await fetch(`${BASE}/api/sessions`)).json()).find((x) => x.id === id);
  ok(g_anonAt && !("handoffTo" in g_anonAt), "…token-bearing list only: the open GET has no handoffTo");
  ok(g_sAt.usageLimit === undefined, "no usageLimit on the wire at the prompt");
  rmSync(RECEIPT, { force: true });
  // ob-a1 runs a workspace launcher (cc-fix): the receipt is not about its account.
  tmuxS(["send-keys", "-t", paneOf(id), "WINDOW", "Enter"]);
  ok(await until(async () => (await listed(id))?.blockReason === "Usage limit", 8000), "the window screen reads blocked · Usage limit");
  await sleep(3500); // past the settle window of the last handed entry
  const g_w1 = rid();
  a = await msg(id, { text: "wrapper-usage", requestId: g_w1, when: "auto" });
  writeReceipt({ used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) + 3 });
  await sleep(4500);
  ok(a.status === 202 && !typed().includes("wrapper-usage") && (await listed(id)).usageLimit?.resetsAt === null,
    `a custom launcher (cc-fix) → the receipt is not applied: reset unknown, nothing sent (${a.status})`);
  ok((await api("DELETE", `/api/sessions/${id}/outbox/${g_w1}`)).status === 200, "…the held entry can be cancelled");
  rmSync(RECEIPT, { force: true });
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  await until(async () => ["idle", "done"].includes((await listed(id))?.state), 8000);

  // ob-g_u1 runs the builtin `claude` launcher (the fixture is `claude` on PATH).
  mkdirSync(join(WS, "u1"), { recursive: true });
  const g_cu = await api("POST", "/api/sessions", { name: "ob-u1", cwd: join(WS, "u1"), launchCommand: "claude", group: "Workers", autostart: true });
  ok(g_cu.status === 201, `an agent on the builtin claude launcher (${g_cu.status})`);
  const g_uid = g_cu.json.id;
  ok(await until(() => paneCmd(g_uid) === "claude", 15000), "…its pane runs the fixture as claude");
  ok(await until(async () => ["idle", "done"].includes((await listed(g_uid))?.state), 10000), "…and reads idle");
  // A usage-limit head the receipt does not describe (out of credits): never armed.
  tmuxS(["send-keys", "-t", paneOf(g_uid), "USAGE", "Enter"]);
  ok(await until(async () => (await listed(g_uid))?.blockReason === "Usage limit", 8000), "the out-of-credits screen reads blocked · Usage limit");
  await sleep(1000);
  const g_c1 = rid();
  a = await msg(g_uid, { text: "u-credits", requestId: g_c1, when: "auto" });
  writeReceipt({ used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) + 3 });
  await sleep(4500);
  ok(a.status === 202 && !typed().includes("u-credits") && (await listed(g_uid)).usageLimit?.resetsAt === null,
    `out of credits (not the subscription window) → the receipt is not applied, nothing sent (${a.status})`);
  ok((await api("DELETE", `/api/sessions/${g_uid}/outbox/${g_c1}`)).status === 200, "…cancelled");
  rmSync(RECEIPT, { force: true });

  tmuxS(["send-keys", "-t", paneOf(g_uid), "WINDOW", "Enter"]);
  ok(await until(async () => (await listed(g_uid))?.blockReason === "Usage limit", 8000), "the subscription-window screen (Goal paused · usage limit reached) reads blocked · Usage limit");
  const g_u1 = rid(), g_u2 = rid();
  a = await msg(g_uid, { text: "u-first", requestId: g_u1, when: "auto" });
  b = await msg(g_uid, { text: "u-second", requestId: g_u2, when: "auto" });
  ok(a.status === 202 && b.status === 202, `ordinary messages queue on the usage limit (${a.status} ${b.status})`);
  let g_sl = await listed(g_uid);
  ok(g_sl.usageLimit && g_sl.usageLimit.resetsAt === null, `no receipt → usageLimit.resetsAt null (${JSON.stringify(g_sl.usageLimit)})`);
  let g_doc;
  await until(async () => /no quota receipt exists/.test((g_doc = (await api("GET", "/api/doctor")).json?.agents?.find((x) => x.id === g_uid))?.finding?.message || ""), 6000);
  ok(g_doc && /no quota receipt exists/.test(g_doc.finding?.message) && g_doc.finding?.level !== "green", `doctor: waiting on a usage limit with no receipt → a note (${g_doc?.finding?.level})`);
  const g_anon = (await (await fetch(`${BASE}/api/sessions`)).json()).find((x) => x.id === g_uid);
  ok(g_anon && g_anon.usageLimit === undefined && !("usageResetAt" in g_anon), "the open GET carries no usageLimit");
  writeReceipt({ used_percentage: 60, resets_at: Math.floor(Date.now() / 1000) + 2 });
  await sleep(3500);
  ok(!typed().includes("u-first") && (await listed(g_uid)).usageLimit?.resetsAt === null, "a receipt under 100 % → reset unknown, nothing sent");
  g_doc = (await api("GET", "/api/doctor")).json?.agents?.find((x) => x.id === g_uid);
  ok(g_doc && !/no quota receipt exists/.test(g_doc.finding?.message), "…a receipt exists: no doctor note about it");
  // The withdrawal race, made deterministic: the dispatcher picks the entry at
  // the reset and waits inside the pane lock (PICK_HOLD) while the pane's block
  // becomes a login error; released, it must put the entry back, nothing typed.
  writeFileSync(PICK_HOLD, "");
  let g_resetAt = Math.floor(Date.now() / 1000) + 2;
  writeReceipt({ used_percentage: 100, resets_at: g_resetAt });
  ok(await until(async () => (await listed(g_uid))?.usageLimit?.resetsAt === new Date(g_resetAt * 1000).toISOString(), 3000), "a used-up window → the wire says when it resets");
  g_sl = await listed(g_uid);
  ok(g_sl.usageLimit?.sendAt === new Date(g_resetAt * 1000 + 1000).toISOString(), `…and when it sends: the reset + the grace (${g_sl.usageLimit?.sendAt})`);
  ok(!onDisk(g_uid).usageResetAt && !onDisk(g_uid).usageTry && !onDisk(g_uid).usageLimit, "…runtime only — nothing about it on the record");
  ok(await until(async () => (await outbox(g_uid)).find((e) => e.id === g_u1)?.state === "sending", 10000), "past reset + grace → the head entry is picked (held in the lock by the test)");
  tmuxS(["send-keys", "-t", paneOf(g_uid), "LOGIN", "Enter"]);
  ok(await until(async () => (await listed(g_uid))?.blockReason === "Login needed", 8000), "…meanwhile the pane's block became Login needed");
  rmSync(PICK_HOLD, { force: true });
  ok(await until(async () => (await outbox(g_uid)).find((e) => e.id === g_u1)?.state === "queued", 5000), "released → the entry is back to queued");
  await sleep(2000);
  ok(!typed().includes("u-first"), "…nothing typed into the login-blocked pane");
  // A draft in claude's box at the reset: held, nothing joined to it, the hold said.
  tmuxS(["send-keys", "-t", paneOf(g_uid), "WINDOWDRAFT", "Enter"]);
  ok(await until(async () => (await listed(g_uid))?.blockReason === "Usage limit", 8000), "back on the usage limit, a draft in claude's box");
  ok(await until(async () => /draft/.test((await listed(g_uid))?.usageLimit?.holdReason || ""), 10000), `…held, the wire names why (${(await listed(g_uid))?.usageLimit?.holdReason})`);
  ok(!typed().includes("u-first") && !typed().some((l) => /half-typed/.test(l)), "…nothing typed, nothing joined to the draft");
  g_doc = (await api("GET", "/api/doctor")).json?.agents?.find((x) => x.id === g_uid);
  ok(g_doc && /still held — .*draft/.test(g_doc.finding?.message) && g_doc.finding?.level !== "green", "…doctor has the held-after-reset note");
  ok(/usage limit has reset but the queued message is still held/.test(serverLog), "…and server.log the warnOnce");
  // claude's session-limit screen ("You've hit your session limit · resets …"), and
  // every turn lands back on it (LIMITED): the first attempt's paste lands, claude is
  // back on the same limit → no retry, and the NEXT entry is not sent either.
  tmuxS(["send-keys", "-t", paneOf(g_uid), "LIMITED", "Enter"]);
  ok(await until(() => typed().includes("u-first"), 10000), "the session-limit screen, the reset passed → the head entry is delivered");
  await sleep(1500);
  ok(typed().filter((l) => l === "u-first").length === 1 && !typed().includes("u-second"), "…exactly once, the next entry waits (claude is back on the limit)");
  ok(await until(async () => (await listed(g_uid))?.usageLimit?.gaveUp === true, 3000), "…the wire says Hadron gave up on this reset");
  ok(/met the limit again/.test((await listed(g_uid)).usageLimit?.stopReason || ""), `…and why (${(await listed(g_uid)).usageLimit?.stopReason})`);
  g_doc = (await api("GET", "/api/doctor")).json?.agents?.find((x) => x.id === g_uid);
  ok(g_doc && /nothing more is sent after the usage-limit reset — .*met the limit again.*queued messages go when claude is back at its prompt/.test(g_doc.finding?.message) && g_doc.finding?.level !== "green",
    `…doctor has the gave-up note (${g_doc?.finding?.level})`);
  const g_u3 = rid();
  a = await msg(g_uid, { text: "u-third", requestId: g_u3, when: "auto" });
  await sleep(6000);
  ok(a.status === 202 && !typed().includes("u-second") && !typed().includes("u-third"), `past the retry interval: neither the next entry nor a later one is sent (${a.status})`);
  // Only the five_hour window says when a session limit resets: a used-up weekly window is no reset for it.
  writeReceipt({ used_percentage: 60, resets_at: Math.floor(Date.now() / 1000) + 3 }, { used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) + 3 });
  await sleep(6000);
  ok(!typed().includes("u-second") && (await listed(g_uid)).usageLimit?.gaveUp === true, "a receipt whose only used-up window is the weekly one → nothing sent on the session-limit screen");
  const g_later = Math.floor(Date.now() / 1000) + 3;
  writeReceipt({ used_percentage: 100, resets_at: g_later });
  ok(await until(() => typed().includes("u-second"), 10000), "a LATER five_hour reset → attempts start again: the head entry is delivered");
  await sleep(1500);
  ok(!typed().includes("u-third"), "…and only it — claude back on the limit, the next one waits");
  // The weekly window used up too, resetting later than the five_hour one: a paste at
  // the five_hour reset would meet the weekly limit — the wait is for the later reset.
  const g_r5 = Math.floor(Date.now() / 1000) + 3, g_r7 = Math.floor(Date.now() / 1000) + 3600;
  writeReceipt({ used_percentage: 100, resets_at: g_r5 }, { used_percentage: 100, resets_at: g_r7 });
  ok(await until(async () => (await listed(g_uid))?.usageLimit?.resetsAt === new Date(g_r7 * 1000).toISOString(), 5000),
    `five_hour and weekly both used up, the weekly resetting later → the wire waits for the weekly reset (${(await listed(g_uid))?.usageLimit?.resetsAt})`);
  await sleep(5000);
  ok(!typed().includes("u-third"), "…nothing sent at the five_hour reset");
  // claude still retrying on its own ("✻ … · Retrying in"): not the window head — never armed.
  tmuxS(["send-keys", "-t", paneOf(g_uid), "UNLIMITED", "Enter"]);
  await until(async () => ["idle", "done"].includes((await listed(g_uid))?.state), 8000);
  ok((await listed(g_uid)).usageLimit === undefined, "a turn that ends normally → the usage picture is gone");
  ok(await until(() => typed().includes("u-third"), 10000), "…and the entry still queued goes out at the prompt as usual");
  await until(async () => ["idle", "done"].includes((await listed(g_uid))?.state) && !(await outbox(g_uid)).some((e) => e.state === "queued"), 8000);
  await sleep(3500); // past the settle window of that hand-off
  tmuxS(["send-keys", "-t", paneOf(g_uid), "USAGERETRY", "Enter"]);
  ok(await until(async () => (await listed(g_uid))?.blockReason === "Usage limit", 8000), "the retry-banner screen reads blocked · Usage limit");
  await sleep(3500);
  const g_u4 = rid();
  a = await msg(g_uid, { text: "u-retrying", requestId: g_u4, when: "auto" });
  writeReceipt({ used_percentage: 100, resets_at: Math.floor(Date.now() / 1000) + 3 });
  await sleep(5000);
  ok(a.status === 202 && !typed().includes("u-retrying") && (await outbox(g_uid)).find((e) => e.id === g_u4)?.state === "queued",
    "claude's retry banner (it retries itself) → never armed, held, nothing typed");
  // A dialog on screen: the block is "Needs input", no usage-limit delivery.
  tmuxS(["send-keys", "-t", paneOf(g_uid), "DIALOG", "Enter"]);
  ok(await until(async () => (await listed(g_uid))?.dialog, 8000), "a dialog replaces the usage block");
  g_sl = await listed(g_uid);
  ok(g_sl.usageLimit === undefined && !typed().includes("u-retrying"), "…no usageLimit on the wire, nothing typed into the dialog");
  ok((await api("DELETE", `/api/sessions/${g_uid}/outbox/${g_u4}`)).status === 200, "…the held entry can be cancelled");
  rmSync(RECEIPT, { force: true });
  tmuxS(["send-keys", "-t", paneOf(g_uid), "IDLE", "Enter"]);
  await until(async () => ["idle", "done"].includes((await listed(g_uid))?.state), 8000);
  ok((await api("DELETE", `/api/sessions/${g_uid}`)).status < 300, "ob-g_u1 closed");

  console.log("\n2f. /interrupt — Escape only into a running turn, judged under the lock");
  await until(async () => ["idle", "done"].includes((await listed(id))?.state), 8000);
  let it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 409 && ["idle", "done"].includes(it.json.state), `at the prompt → 409 nothing to stop (${it.status} ${it.json?.state})`);
  tmuxS(["send-keys", "-t", paneOf(id), "DIALOG", "Enter"]);
  await sleep(300);
  await setState(id, "working"); // the verdict lags the dialog
  it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 409 && /dialog/.test(it.json.error), `a dialog on screen while the verdict says working → 409, no Escape (${it.status} ${it.json?.error})`);
  tmuxS(["send-keys", "-t", paneOf(id), "WORK", "Enter"]);
  await sleep(300);
  await setState(id, "working");
  const before = typed().length;
  it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 200 && it.json.ok === true, `working → 200 (${it.status})`);
  tmuxS(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => typed().slice(before).some((l) => l.includes("\x1b")), 3000), "…the pane got the Escape");
  // two ■ at once, serialised by the pane lock: one Escape (re-check of 7d5bae7 #5)
  await sleep(3200); // past the first Escape's grace
  const before2 = typed().length;
  const [i1, i2] = await Promise.all([api("POST", `/api/sessions/${id}/interrupt`), api("POST", `/api/sessions/${id}/interrupt`)]);
  ok([i1.status, i2.status].sort().join() === "200,409", `two concurrent /interrupt → one 200, one 409 (${i1.status} ${i2.status} ${i1.json?.error || i2.json?.error || ""})`);
  tmuxS(["send-keys", "-t", paneOf(id), "Enter"]);
  await until(() => typed().length > before2, 3000);
  const escs = typed().slice(before2).join("").split("\x1b").length - 1;
  ok(escs === 1, `…exactly one Escape reached the pane (${escs})`);
  // the verdict says working, the screen shows the prompt: nothing to stop
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  await sleep(300);
  await setState(id, "working");
  it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 409 && /no running turn/.test(it.json?.error || ""), `a prompt on screen while the verdict says working → 409 (${it.status} ${it.json?.error || ""})`);
  await until(async () => (await listed(id))?.state === "idle", 8000);
  ok(!typed().slice(before).some((l) => /DIALOG/.test(l)), "no stray keys");

  console.log("\n2h. a done read from a frozen spinner (stale settle, HADRON_STALE_SETTLE_POLLS=8): the turn may still run");
  tmuxS(["send-keys", "-t", paneOf(id), "STALE", "Enter"]);
  ok(await until(async () => (await listed(id))?.state === "done", 30000), "the frozen thinking row settles to done");
  const idss = rid();
  a = await msg(id, { text: "/model afterstale", requestId: idss, when: "idle" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `an idleOnly entry is held after a stale settle (${a.status} ${a.json?.entry?.state})`);
  await sleep(1500);
  ok(!typed().includes("/model afterstale"), "…nothing typed");
  const hs2 = await api("POST", `/api/sessions/${id}/handoff`, { to: "cursor" });
  ok(hs2.status === 409 && /middle of a turn/.test(hs2.json?.error || ""), `a handoff is refused with 409 (${hs2.status})`);
  await sleep(1500);
  ok(!typed().includes("/model afterstale") && (await outbox(id)).find((e) => e.id === idss)?.state === "queued", "…the refused handoff ends nothing: the entry is still held");
  // ■ after a stale settle: a frozen screen gets no Escape (a second look 1.1 s
  // later shows the same row); a ticking one does
  let beforeEsc = typed().length;
  it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 409, `the frozen screen after a stale settle: /interrupt → 409 (${it.status} ${it.json?.error || ""})`);
  await sleep(500);
  ok(!typed().slice(beforeEsc).some((l) => l.includes("\x1b")), "…no Escape typed");
  // a redraw during the second look drops the row and shows an older leftover
  // (another label): the evidence moved, nothing ticked → 409 (re-check of 7d5bae7 #3)
  const pOld = api("POST", `/api/sessions/${id}/interrupt`);
  await sleep(400);
  tmuxS(["send-keys", "-t", paneOf(id), "STALEOLD", "Enter"]);
  it = await pOld;
  ok(it.status === 409, `an older leftover drawn during the second look: /interrupt → 409 (${it.status} ${it.json?.error || ""})`);
  await sleep(500);
  ok(!typed().slice(beforeEsc).some((l) => l.includes("\x1b")), "…no Escape typed");
  tmuxS(["send-keys", "-t", paneOf(id), "WORK", "Enter"]);
  await sleep(400);
  beforeEsc = typed().length;
  it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 200 && it.json.ok === true, `the spinner ticks again: /interrupt → 200 (${it.status} ${it.json?.error || ""})`);
  tmuxS(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => typed().slice(beforeEsc).some((l) => l.includes("\x1b")), 3000), "…the pane got the Escape");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  ok(await until(() => typed().includes("/model afterstale"), 15000), "…the held entry goes once claude is at a clean prompt");
  ok(await until(async () => ["idle", "done"].includes((await listed(id))?.state), 10000), "back at the prompt");
  it = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(it.status === 409, `at a clean prompt → 409 nothing to stop (${it.status})`);

  console.log("\n3. `when: now` does not wait for the dialog");
  await setState(id, "blocked");
  const idb = rid();
  a = await msg(id, { text: "blocked-wait", requestId: idb, when: "auto" });
  ok(a.status === 202, "202 queued while blocked");
  const idn = rid();
  b = await msg(id, { text: "now-please", requestId: idn, when: "now" });
  ok(b.status === 200 && b.json.entry?.state === "handed", "when:now with a requestId delivers at once");
  await sleep(300);
  ok(typed().includes("now-please") && !typed().includes("blocked-wait"), "now-please typed, blocked-wait not");
  await setState(id, "idle");
  ok(await until(() => typed().includes("blocked-wait"), 4000), "blocked-wait delivered after idle");

  console.log("\n4. five concurrent sends land in order, paste + Enter never interleave");
  const names = [1, 2, 3, 4, 5].map((n) => `并发-${n}`);
  const rs = await Promise.all(names.map((t) => msg(id, { text: t + "\nsecond line", requestId: rid(), when: "auto" })));
  ok(rs.every((x) => x.status === 200 && x.json.entry?.state === "handed"), "all five handed");
  await sleep(500);
  const got = typed().filter((l) => l.startsWith("并发-"));
  ok(JSON.stringify(got) === JSON.stringify(names), `received in order: ${got.join(" ")}`);
  const sec = typed().filter((l) => l === "second line").length;
  ok(sec === 5, `each multiline paste kept its second line (${sec})`);

  console.log("\n5. cancel: a queued entry DELETEd never goes out; a sending/handed one is reported");
  await setState(id, "blocked");
  const idc = rid();
  await msg(id, { text: "cancel-me", requestId: idc, when: "auto" });
  let d = await api("DELETE", `/api/sessions/${id}/outbox/${idc}`);
  ok(d.status === 200 && d.json.removed === "queued", `DELETE queued → 200 (${d.status})`);
  d = await api("DELETE", `/api/sessions/${id}/outbox/${idc}`);
  ok(d.status === 404, "DELETE again → 404");
  await setState(id, "idle");
  await sleep(2500);
  ok(!typed().includes("cancel-me"), "cancelled entry never delivered");
  const idh = rid();
  await msg(id, { text: "dismiss-me", requestId: idh, when: "auto" });
  d = await api("DELETE", `/api/sessions/${id}/outbox/${idh}`);
  ok(d.status === 200 && d.json.removed === "handed", "a handed entry can be dismissed");

  console.log("\n5b. send now: a queued entry goes out at the operator's word mid-turn, never into a dialog");
  await setState(id, "blocked");
  const idsn = rid();
  await msg(id, { text: "马上发", requestId: idsn, when: "auto" });
  let sn = await api("POST", `/api/sessions/${id}/outbox/nope/send`);
  ok(sn.status === 404, `send of an unknown entry → 404 (${sn.status})`);
  sn = await api("POST", `/api/sessions/${id}/outbox/${idsn}/send`);
  ok(sn.status === 200 && sn.json.entry?.state === "handed" && sn.json.entry.handedWhile === "prompt", `send now while blocked → 200 handed (${sn.status}, ${sn.json.entry?.state})`);
  ok(await until(() => typed().includes("马上发"), 2000), "…and the fixture received it");
  sn = await api("POST", `/api/sessions/${id}/outbox/${idsn}/send`);
  ok(sn.status === 409 && /handed/.test(sn.json.error), "send of a handed entry → 409");
  // A dialog on screen: Send now overrides only the wait for the turn.
  tmuxS(["send-keys", "-t", paneOf(id), "DIALOG", "Enter"]);
  await sleep(300);
  await setState(id, "blocked");
  const idsd = rid();
  await msg(id, { text: "别在对话框里发", requestId: idsd, when: "auto" });
  sn = await api("POST", `/api/sessions/${id}/outbox/${idsd}/send`);
  ok(sn.status === 202 && sn.json.entry?.state === "queued" && /dialog/.test(sn.json.error || ""), `send now with a dialog on screen → 202 still queued, the reason said (${sn.status} "${sn.json.error}")`);
  await sleep(500);
  ok(!typed().includes("别在对话框里发"), "…nothing typed into the dialog");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  await setState(id, "idle");
  ok(await until(() => typed().includes("别在对话框里发"), 8000), "…delivered once the dialog is gone");
  // when:"now" (the default with a requestId) is the operator's word too: it
  // skips the wait for the turn, never the dialog check.
  tmuxS(["send-keys", "-t", paneOf(id), "DIALOG", "Enter"]);
  await sleep(300);
  await setState(id, "idle");
  const idnw = rid();
  sn = await msg(id, { text: "现在发但有对话框", requestId: idnw });
  ok(sn.status === 202 && sn.json.entry?.state === "queued" && /dialog/.test(sn.json.error || ""), `a requestId POST without \`when\` while a dialog is up → 202 queued, the reason said (${sn.status} "${sn.json.error}")`);
  await sleep(500);
  ok(!typed().includes("现在发但有对话框"), "…nothing typed into the dialog");
  ok((await outbox(id)).find((e) => e.id === idnw)?.state === "queued", "…the entry is queued on the record");
  tmuxS(["send-keys", "-t", paneOf(id), "IDLE", "Enter"]);
  await setState(id, "idle");
  ok(await until(() => typed().includes("现在发但有对话框"), 8000), "…delivered once the dialog is gone");

  console.log("\n6. validation");
  const bad = [
    [{ text: "x", requestId: "bad id!" }, "requestId"],
    [{ text: "x", requestId: "r1", when: "later" }, "when"],
    [{ text: "x", requestId: "r2", enter: false }, "enter"],
    [{ text: "x", requestId: "r3", force: true }, "force"],
    [{ text: "a\x07b", requestId: "r4" }, "control"],
    [{ text: "x", requestId: "r5", deviceId: "dev id" }, "deviceId"],
    [{ text: "", requestId: "r6" }, "empty text"],
  ];
  for (const [body, what] of bad) {
    const x = await msg(id, body);
    ok(x.status === 400, `${what} → 400 (${x.status})`);
  }
  ok(typed().filter((l) => l === "x").length === 0, "nothing pasted by the refused requests");

  console.log("\n7. cap + wire clipping + auth");
  await setState(id, "blocked");
  const big = "字".repeat(600);
  const idbig = rid();
  a = await msg(id, { text: big, requestId: idbig, when: "auto" });
  ok(a.status === 202, "a 600-char message queues");
  const w = (await listed(id)).outbox?.find((e) => e.id === idbig);
  ok(w && w.text.length === 500 && w.chars === 600 && w.truncated === true, "sessions list clips the text to 500 chars + chars/truncated");
  ok((await outbox(id)).find((e) => e.id === idbig)?.text === big, "GET /outbox has the whole text");
  const open = await (await fetch(`${BASE}/api/sessions`)).json();
  ok(!("outbox" in open.find((s) => s.id === id)), "the open (unauthenticated) list has no outbox");
  ok((await fetch(`${BASE}/api/sessions/${id}/outbox`)).status === 401, "GET /outbox without the token → 401");
  ok((await fetch(`${BASE}/api/sessions/${id}/outbox/${idbig}`, { method: "DELETE" })).status === 401, "DELETE without the token → 401");
  const ids = [];
  for (;;) {
    const x = await msg(id, { text: "fill", requestId: rid(), when: "auto" });
    if (x.status !== 202) { ok(x.status === 429, `the 21st entry → 429 (${x.status})`); break; }
    ids.push(x.json.entry.id);
    if (ids.length > 25) { ok(false, "no cap"); break; }
  }
  // At the cap, a failed/uncertain entry gives way to a new send; a live one never does.
  const { makeRoom, pruneOutbox, entryStale, OUTBOX_MAX } = await import("../../server/outbox.js");
  const full = Array.from({ length: OUTBOX_MAX }, (_, i) => ({ id: `f${i}`, state: i === 3 ? "failed" : "queued", at: new Date().toISOString() }));
  ok(makeRoom(full) === true && full.length === OUTBOX_MAX - 1 && !full.some((e) => e.id === "f3"), "makeRoom evicts the oldest failed/uncertain entry at the cap");
  full.push({ id: "x", state: "queued" });
  ok(makeRoom(full) === false && full.length === OUTBOX_MAX, "…and refuses when every entry is live");
  const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
  ok(pruneOutbox([{ id: "a", state: "failed", at: old }, { id: "b", state: "uncertain", at: old }, { id: "c", state: "queued", at: old }, { id: "d", state: "failed", at: new Date().toISOString() }]).map((e) => e.id).join() === "c,d", "failed/uncertain entries are pruned after a day, queued never");
  ok(entryStale({ conversationId: "aaaa" }, "bbbb") && !entryStale({ conversationId: "aaaa" }, "aaaa") && !entryStale({}, "bbbb") && !entryStale({ conversationId: "aaaa" }, null), "entryStale: only a known, different conversation");
  for (const e of [...ids, idbig]) await api("DELETE", `/api/sessions/${id}/outbox/${e}`);
  ok((await outbox(id)).every((e) => e.state !== "queued"), "queued entries cancelled");
  await setState(id, "idle");
  await sleep(1500);
  ok(typed().filter((l) => l === "fill").length === 0 && !typed().some((l) => l.startsWith("字字")), "none of them were delivered");

  console.log("\n8. handed entries are pruned after the TTL");
  const idt = rid();
  await msg(id, { text: "ttl-me", requestId: idt, when: "auto" });
  ok((await outbox(id)).some((e) => e.id === idt), "handed entry present");
  ok(await until(async () => !(await outbox(id)).some((e) => e.id === idt), TTL_MS + 3000, 250), "…and gone after the TTL");
  ok(await until(() => !onDisk(id).outbox?.some((e) => e.id === idt), 2000, 250), "…on disk too");

  console.log("\n9. restart: queued survives, a `sending` entry becomes uncertain and is never delivered");
  await setState(id, "blocked");
  const idq2 = rid();
  await msg(id, { text: "after-restart", requestId: idq2, when: "auto" });
  await killServer();
  const rec = onDisk(id);
  rec.outbox.push({ id: "seeded-sending", text: "was-in-flight", at: new Date().toISOString(), state: "sending" });
  rec.outbox.push({ id: "bad entry", text: "garbage", at: "x", state: "queued" });
  rec.outbox.push({ id: "bad-state", text: "garbage", at: "x", state: "flying" });
  writeFileSync(join(WS, ".hadron", "agents", `${id}.json`), JSON.stringify(rec, null, 2));
  bootServer();
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
  let ob = await outbox(id);
  const unc = ob.find((e) => e.id === "seeded-sending");
  ok(unc?.state === "uncertain" && /restarted/.test(unc.error), `sending → uncertain with the restart reason (${unc?.state})`);
  ok(!ob.some((e) => e.id === "bad entry" || e.id === "bad-state"), "malformed entries dropped at boot");
  ok(await until(async () => (await outbox(id)).find((e) => e.id === idq2)?.state === "handed", 8000), "the queued entry is delivered once the agent is idle after boot");
  ok(await until(() => typed().includes("after-restart"), 2000), "…and reached the fixture");
  await sleep(1500);
  ok(!typed().includes("was-in-flight"), "the uncertain entry was never delivered on its own");
  d = await api("DELETE", `/api/sessions/${id}/outbox/seeded-sending`);
  ok(d.status === 200 && d.json.removed === "uncertain", "an uncertain entry can be dismissed");

  console.log("\n10. a dead agent process fails the entry instead of pasting into the shell");
  tmuxS(["send-keys", "-t", paneOf(id), "C-d"]);
  ok(await until(() => paneCmd(id) !== "claude", 5000), `pane is a shell now (${paneCmd(id)})`);
  const idf = rid();
  a = await msg(id, { text: "echo pwned", requestId: idf, when: "now" });
  ok(a.status === 409 && a.json.entry?.state === "failed" && /prompt/.test(a.json.error), `409 failed (${a.status}: ${a.json?.error})`);
  b = await msg(id, { text: "echo pwned", requestId: idf, when: "now" });
  ok(b.status === 409 && b.json.replay === true && b.json.entry?.state === "failed", "replay of a failed entry is 409 with the entry");
  await setState(id, "blocked");
  const idf2 = rid();
  await msg(id, { text: "echo queued-pwned", requestId: idf2, when: "auto" });
  await setState(id, "idle");
  ok(await until(async () => (await outbox(id)).find((e) => e.id === idf2)?.state === "failed", 5000), "a queued entry dispatched into a shell pane fails");
  await sleep(300);
  const pane = tmuxSafe(["capture-pane", "-t", paneOf(id), "-p"]) || "";
  ok(!/pwned/.test(pane), "nothing pasted into the shell");

  console.log("\n11. the step after the paste fails → uncertain, never \"not delivered\" (a retry would paste it twice)");
  tmuxS(["send-keys", "-t", paneOf(id), `exec ${FIXTURE} ${LOG}`, "Enter"]);
  ok(await until(() => paneCmd(id) === "claude", 10000), `the fixture runs in the pane again (${paneCmd(id)})`);
  ok(await until(async () => (await listed(id))?.state === "idle", 15000), "…and reads idle");
  // HADRON_TEST_ENTER_FAIL: a text carrying the marker finds the step after its
  // paste failing: the pre-Enter read (every claude outbox path reads the
  // screen before its Enter, when:"now" included).
  const idp = rid();
  const pres = await msg(id, { text: "ENTER-FAIL-MARK now", requestId: idp });
  ok(pres.status === 409 && pres.json.entry?.state === "uncertain" && /could not be read before Enter/.test(pres.json.entry.error), `when:"now", the pre-Enter read fails → 409 uncertain "${pres.json.entry?.error}" (${pres.status} ${pres.json.entry?.state})`);
  ok(!typed().includes("ENTER-FAIL-MARK now"), "…claude got no submitted line (the text sits in its input box)");
  tmuxS(["send-keys", "-t", paneOf(id), "Enter"]); // the operator presses Enter in Primary
  ok(await until(() => typed().filter((l) => l === "ENTER-FAIL-MARK now").length === 1, 3000), "…and the operator's Enter in Primary submits exactly that text once");
  await api("DELETE", `/api/sessions/${id}/outbox/${idp}`);
  await until(async () => (await listed(id))?.state === "idle", 8000);
  const idp2 = rid();
  const pres2 = await msg(id, { text: "ENTER-FAIL-MARK auto", requestId: idp2, when: "auto" });
  ok(pres2.status === 409 && pres2.json.entry?.state === "uncertain" && /could not be read before Enter/.test(pres2.json.entry.error), `the pre-Enter read fails → 409 uncertain "${pres2.json.entry?.error}"`);
  ok(!typed().includes("ENTER-FAIL-MARK auto"), "…no Enter was sent");
  tmuxS(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => typed().filter((l) => l === "ENTER-FAIL-MARK auto").length === 1, 3000), "…the operator's Enter submits it once");
  await api("DELETE", `/api/sessions/${id}/outbox/${idp2}`);
  const lgf = await msg(id, { text: "ENTER-FAIL-MARK legacy" });
  ok(lgf.status === 409 && lgf.json.pasted === true && lgf.json.uncertain === true && /could not be read before Enter/.test(lgf.json.error), `legacy /message, the pre-Enter read fails → 409 {pasted, uncertain} (${lgf.status})`);
  tmuxS(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => typed().filter((l) => l === "ENTER-FAIL-MARK legacy").length === 1, 3000), "…submitted once by the operator's Enter");

  console.log("\n12. a record that cannot be saved is not queued (a 500 is never followed by a delivery)");
  await setState(id, "blocked");
  chmodSync(join(WS, ".hadron", "agents"), 0o500);
  const idsf = rid();
  const sf = await msg(id, { text: "SAVE-FAIL", requestId: idsf, when: "auto" });
  chmodSync(join(WS, ".hadron", "agents"), 0o755);
  ok(sf.status === 500 && /not queued/.test(sf.json.error) && !sf.json.error.includes(WS), `→ 500 "${sf.json.error}", no path echoed`);
  ok(!(await outbox(id)).some((e) => e.id === idsf), "…the entry is not on the record");
  await setState(id, "idle");
  await sleep(2500);
  ok(!typed().includes("SAVE-FAIL"), "…and it is never delivered");

  console.log("\n12b. cursor agent: a paste waits while the approval box is up or the box holds text");
  const cr = await api("POST", "/api/sessions", { name: "ob-cur", cwd: join(WS, "a1"), launchCommand: "cur-fix", group: "Workers", autostart: true });
  ok(cr.status === 201, `cursor agent created (${cr.status})`);
  const cid = cr.json.id;
  ok(onDisk(cid).backend === "cursor", "launcher kind cursor → backend: \"cursor\" on the record");
  tmuxSafe(["resize-window", "-t", paneOf(cid), "-x", "200", "-y", "50"]);
  ok(await until(() => paneCmd(cid) === "cursor-agent", 15000), `fixture runs in the pane as "cursor-agent" (${paneCmd(cid)})`);
  const ctyped = () => (existsSync(CLOG) ? readFileSync(CLOG, "utf-8") : "").replace(/\x1b\[20[01]~/g, "").split("\n").filter(Boolean);
  const paint = (scr) => tmuxS(["send-keys", "-t", paneOf(cid), `C_${scr}`, "Enter"]);
  // A new agent reads "idle" before the detector's first verdict (its startup
  // ticks are skipped): a running turn painted and read as working proves the
  // cursor reader is driving the state.
  ok(await until(async () => (await listed(cid))?.cursorProc === true, 15000), "the detector found cursor-agent in the pane");
  paint("WORK");
  ok(await until(async () => (await listed(cid))?.state === "working", 15000), "\"ctrl+c to stop\" on the composer row → working");
  const c1 = rid();
  a = await msg(cid, { text: "mid-turn follow-up", requestId: c1, when: "auto" });
  ok(a.status === 200 && a.json.entry?.state === "handed", `a running turn with an empty box → pasted at once (${a.status}) — cursor-agent queues follow-ups`);
  ok(await until(() => ctyped().includes("mid-turn follow-up"), 4000), "…and cursor-agent received it");

  paint("APPROVAL");
  const c2 = rid();
  a = await msg(cid, { text: "NOT-INTO-APPROVAL", requestId: c2, when: "auto" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `approval box on screen → 202 queued (${a.status}, ${a.json.entry?.state}) — Enter would answer it`);
  ok(await until(async () => (await listed(cid))?.state === "blocked", 15000), "the detector reads the approval box as blocked");
  const lg = await msg(cid, { text: "LEGACY-INTO-APPROVAL" });
  ok(lg.status === 409, `legacy /message (no requestId) with the approval box up → 409 (${lg.status})`);
  const lf = await msg(cid, { text: "FORCE-INTO-APPROVAL", force: true });
  ok(lf.status === 409 && !/force/.test(lf.json?.error || ""), `…with force too → 409, and the error does not suggest force (${lf.status}: ${lf.json?.error})`);
  const csn = await api("POST", `/api/sessions/${cid}/outbox/${c2}/send`);
  ok(csn.status === 202 && csn.json?.entry?.state === "queued" && /cursor-agent/.test(csn.json?.error || ""), `"Send now" with the approval box up → 202 still queued, a cursor reason (${csn.status}: ${csn.json?.error})`);
  await sleep(1500);
  ok(!ctyped().some((l) => /INTO-APPROVAL/.test(l)), "…nothing typed into the approval box");
  paint("IDLE");
  ok(await until(() => ctyped().includes("NOT-INTO-APPROVAL"), 15000), "box gone → the queued entry is delivered");

  paint("TYPED");
  await until(async () => /Fix the bug/.test(tmuxSafe(["capture-pane", "-p", "-t", paneOf(cid)]) || ""), 3000);
  const c3 = rid();
  a = await msg(cid, { text: "NOT-INTO-DRAFT", requestId: c3, when: "auto" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `a draft in the box → 202 queued (${a.status}) — the paste would join it`);
  await sleep(2500);
  // each dispatcher pass flips it to `sending` for its re-read, then back: wait for the settled state
  let c3state;
  await until(async () => (c3state = (await outbox(cid)).find((e) => e.id === c3)?.state) === "queued", 3000);
  ok(!ctyped().includes("NOT-INTO-DRAFT") && c3state === "queued", `…held while the draft is there (the dispatcher re-reads the box) (${c3state})`);
  paint("IDLE");
  ok(await until(() => ctyped().includes("NOT-INTO-DRAFT"), 15000), "box empty again → delivered");

  // Grok's title says an approval waits while the screen shows the empty box
  // (a dialog not drawn yet / one the reader cannot parse): every gate reads
  // the title beside the screen — the paste waits.
  tmuxS(["select-pane", "-t", paneOf(cid), "-T", "⚠ Action required - ⠋ - Remove d.txt… - grok"]);
  const c5 = rid();
  a = await msg(cid, { text: "NOT-UNDER-TITLE", requestId: c5, when: "auto" });
  ok(a.status === 202 && a.json.entry?.state === "queued", `empty box + title "Action required" → 202 queued (${a.status}, ${a.json.entry?.state})`);
  const lt = await msg(cid, { text: "LEGACY-UNDER-TITLE" });
  ok(lt.status === 409 && /approval/.test(lt.json?.error || ""), `legacy /message under that title → 409, an approval reason (${lt.status}: ${lt.json?.error})`);
  ok(await until(async () => (await listed(cid))?.state === "blocked", 15000), "the detector reads the title as blocked over the empty box");
  await sleep(1500);
  ok(!ctyped().some((l) => /UNDER-TITLE/.test(l)), "…nothing typed while the title says an approval waits");
  tmuxS(["select-pane", "-t", paneOf(cid), "-T", "Fix the tests - grok"]);
  ok(await until(() => ctyped().includes("NOT-UNDER-TITLE"), 15000), "title back to the session name → the queued entry is delivered");

  // The approval box comes up between the paste and the Enter: the screen is
  // read again before Enter, which would otherwise answer it ("Run (once)").
  paint("ARM");
  await sleep(500);
  const c4 = rid();
  a = await msg(cid, { text: "PASTED-THEN-BOX", requestId: c4, when: "auto" });
  ok(await until(() => ctyped().includes("ARMED:PASTED-THEN-BOX"), 5000), "the paste went in while the box was still the composer");
  await sleep(1500);
  ok(!ctyped().includes("<ENTER>"), "…the box came up before the Enter → no Enter sent");
  const e4 = (await outbox(cid)).find((e) => e.id === c4);
  ok(e4?.state === "uncertain" && /Enter was not sent/.test(e4?.error || ""), `…the entry is uncertain, saying Enter was held (${e4?.state}: ${e4?.error})`);
  await api("DELETE", `/api/sessions/${cid}/outbox/${c4}`);
  paint("IDLE");

  const sw = await msg(cid, { text: "/model gpt-5", requestId: rid(), when: "idle" });
  ok(sw.status === 400, `when:idle (model/effort switch) → 400 for a cursor agent (${sw.status})`);
  const st = await api("POST", `/api/sessions/${cid}/interrupt`);
  ok(st.status === 409 && /cursor/.test(st.json?.error || ""), `interrupt → 409 for a cursor agent (${st.status})`);

  console.log("\n13. no leaks");
  ok(listBuffers() === "", `no tmux buffers left (${JSON.stringify(listBuffers())})`);
  ok(tmpLeaks().length === 0, "no hadron-msg-* temp dirs");
  ok(!serverLog.includes(TOKEN), "server log carries no token");
}

try {
  await main();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  await killServer();
  tmuxSafe(["kill-server"]);
  rmSync(T, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
