/**
 * State Detector — polls tmux pane to detect agent state.
 *
 * Simple approach: grab the last few non-chrome lines from the pane
 * and pattern-match to determine what the agent is doing right now.
 *
 * States: idle, working, done, blocked
 */

import { parseDialog, optionBlock, DIALOG_HINT_SRC } from "./dialog.js";
import { findComposer, editorChromeRows, dialogHintRows, hasRulePair, footerPicker } from "./composer.js";
import { tmuxAsync, isTmuxTimeout } from "./tmux.js";
import { warnOnce } from "./log.js";
import { clipRow, clipRows } from "./pane-rows.js";
import { detectCursorState, grokTitleHold, grokHoldApplies, CURSOR_CMD_RE, CURSOR_ARGS_RE, cursorCmdCandidate, cursorUnderPid, psTable } from "./cursor-state.js";
import { detectPiState, PI_CMD_RE, PI_ARGS_RE, piCmdCandidate, reconcilePiEvent } from "./pi.js";
import { detectCodexState, CODEX_CMD_RE, CODEX_ARGS_RE, codexCmdCandidate } from "./codex-state.js";

// Backends whose state is read from their own screen (not claude's): how the
// agent process is recognised and what it is called in log lines. The pane
// record's runtime-only `cursorProc` / `cursorUnknownSince` serve both.
const SCREEN_BACKENDS = {
  cursor: { cmdRe: CURSOR_CMD_RE, argsRe: CURSOR_ARGS_RE, candidate: cursorCmdCandidate, label: "cursor agent", program: "cursor-agent" },
  pi: { cmdRe: PI_CMD_RE, argsRe: PI_ARGS_RE, candidate: piCmdCandidate, label: "Pi agent", program: "pi" },
  codex: { cmdRe: CODEX_CMD_RE, argsRe: CODEX_ARGS_RE, candidate: codexCmdCandidate, label: "codex agent", program: "codex" },
};
export const PI_MISMATCH_POLLS = 10;
export const isScreenBackend = (b) => Object.hasOwn(SCREEN_BACKENDS, String(b));

// An answered dialog still on the same screen this long after the keystroke
// is a dialog claude never took the answer for — answerable again.
export const DIALOG_ANSWER_GRACE_MS = Number(process.env.HADRON_DIALOG_ANSWER_GRACE_MS) || 10000;

// Processes that indicate an agent (Claude) is running
const AGENT_PROCESS_RE = /^(claude[-_]?code|claude|node|npx|bun|deno|\d+\.\d+\.\d+)(\.exe)?$/i;

// Shell processes that indicate claude has exited
// Broad on purpose: the message guard fails closed on any of these.
const SHELL_RE = /^(zsh|bash|sh|dash|ash|ksh|mksh|csh|tcsh|fish|nu|xonsh|elvish|pwsh|powershell)(\.exe)?$/i;
export const isShellCmd = (cmd) => SHELL_RE.test(String(cmd || "").trim());

// ── Pane probe parsing (pure; unit-tested without tmux) ──────────────────────
// display-message prints one line ending in "\n". Strip ONLY that newline —
// never .trim(): a trailing space in a command name or path is data, not noise.
export const stripLine = (out) => String(out ?? "").replace(/\r?\n$/, "");

// Format for the atomic state-driving read. The separator MUST be printable
// ASCII: tmux >= 3.5 rewrites every control character in display-message
// output to "_" (TAB, LF, US, SOH all become "_"), so a "\t"-packed format
// collapses into one garbage field on tmux 3.6a (macOS/Homebrew) — cmd never
// matches an agent, every state freezes and no resume checkpoint is written.
// tmux 3.4 (Ubuntu) preserves TAB, which is why this only surfaced on macOS.
//
// alternate_on goes FIRST because it is exactly one char ("0"/"1") and can
// never contain the separator, so everything after the first "|" is the
// command — intact even if the process name itself contains "|". Two unbounded
// fields can never share one delimited string unambiguously, which is why the
// path is read separately (see _poll).
export const CMD_PROBE_FORMAT = "#{alternate_on}|#{pane_current_command}";
export function parseCmdProbe(out) {
  const line = stripLine(out);
  const i = line.indexOf("|");
  if (i < 0) return { altScreen: false, cmd: line };   // no separator: whole line is the cmd
  return { altScreen: line.slice(0, i) === "1", cmd: line.slice(i + 1) };
}

// ── Batched pane probe (ONE tmux spawn for every agent per tick) ─────────────
// Per-pane display-message costs a process per agent per field per second; on
// macOS each spawn is also an endpoint-security policy evaluation (2026-09-23
// field report: 57 agents → ~185 tmux spawns/s → 1.45 cores of Cyberhaven).
// `list-panes -a` lists EVERY pane on the tmux server in one process; each
// line starts with the session name, and detectors look their own name up.
// The two flag chars ("<window_active><pane_active>") select the session's
// active pane — the same pane a `-t <session>` target resolves to — so a
// user-split agent window still reads the pane the agent runs in. No %N pane
// id is read or reused (see paneTarget in the constructor).
//
// Same rules as the single-pane probe: printable separators only (tmux >= 3.5
// rewrites control characters), and never two unbounded fields in one line —
// the command line ends in the cmd probe (alternate_on first, then the whole
// remainder is the command), the path line ends in the path. Hadron's own
// session names can't contain "|" (workspace basename is sanitised, ids are
// slugs), but a FOREIGN session on the same tmux server can be named
// `hadron-ws-x|11` and its line would then parse as a second active pane of
// agent x. One session has exactly one active pane, so a name that shows up
// twice is dropped as ambiguous (and warned about, below) rather than letting
// either line win.
export const BATCH_CMD_FORMAT = "#{session_name}|#{window_active}#{pane_active}|" + CMD_PROBE_FORMAT;
export const BATCH_PATH_FORMAT = "#{session_name}|#{window_active}#{pane_active}|#{pane_current_path}";
// The pane title is a third unbounded field, so it is its own line too — read
// only on ticks where a cursor-backend detector is live (Grok states its state
// in the title, cursor-state.js grokTitle): a claude-only server keeps two
// spawns per tick. tmux drops C0 controls inside an OSC title, so a title never
// holds a newline and cannot forge another session's line.
export const BATCH_TITLE_FORMAT = "#{session_name}|#{window_active}#{pane_active}|#{pane_title}";
const ACTIVE_FLAGS = "11|";

function eachActivePane(out, fn) {
  for (const line of String(out ?? "").split("\n")) {
    const i = line.indexOf("|");
    if (i < 0) continue;
    const rest = line.slice(i + 1);
    if (!rest.startsWith(ACTIVE_FLAGS)) continue;   // not the session's active pane
    fn(line.slice(0, i), rest.slice(ACTIVE_FLAGS.length));
  }
}

// Pure: `list-panes` output (cmd lines, path lines) → Map session name →
// { altScreen, cmd, path }. A session with a cmd line but no path line gets
// path null (the path read is non-fatal, as it always was); a path line for a
// session without a cmd line is ignored.
export function parsePaneList(cmdOut, pathOut, titleOut) {
  const panes = new Map();
  const seen = new Set();
  eachActivePane(cmdOut, (name, rest) => {
    if (seen.has(name)) { panes.set(name, { ambiguous: true }); return; }
    seen.add(name);
    panes.set(name, { ...parseCmdProbe(rest), path: null });
  });
  eachActivePane(pathOut, (name, rest) => {
    const p = panes.get(name);
    if (p && !p.ambiguous) p.path = rest || null;
  });
  if (titleOut != null) eachActivePane(titleOut, (name, rest) => {
    const p = panes.get(name);
    if (p && !p.ambiguous) p.title = rest;
  });
  return panes;
}

// One in-flight batch is shared by every detector that asks while it is
// running: the shared ticker calls every detector's _poll() in one synchronous
// loop, so a tick costs exactly two tmux spawns (cmd list + path list) for ALL
// agents instead of two per agent. A cmd-list failure rejects (every caller
// returns without a state update, like a failed display-message did); a
// path-list failure yields null paths (non-fatal, feeds only session.cwd).
// The two reads run one after the other, not in parallel: a wedged tmux then
// holds ONE batch client (and no capture-pane ever starts behind it), so a
// stuck server costs one process, not one per read or per agent
// (test-terminal-ws pins that peak).
let probeInflight = null;
let lastBatchSize = 0;     // active panes seen by the previous successful batch
let emptyStreak = 0;
// The batch's wall time is the tmux latency probe (server/tmux-health.js):
// one observer, set by the server, gets (ms, failed, timedOut) per batch — no
// extra spawn. A refused call (no tmux server) and a killed one (tmux not
// answering) are different diagnoses, so the kind travels with the failure.
let probeObserver = null;
export function setProbeObserver(fn) { probeObserver = typeof fn === "function" ? fn : null; }
export function probePanes() {
  if (probeInflight) return probeInflight;
  probeInflight = (async () => {
    const t0 = Date.now();
    let cmdOut;
    try {
      cmdOut = await tmuxAsync(["list-panes", "-a", "-F", BATCH_CMD_FORMAT], { timeout: 2000 });
    } catch (e) {
      try { probeObserver?.(Date.now() - t0, true, isTmuxTimeout(e)); } catch {}
      probeInflight = null;
      throw e;
    }
    try { probeObserver?.(Date.now() - t0, false, false); } catch {}
    try {
      // A failed title read is no title (title undefined): the screen alone decides, as before.
      const [pathOut, titleOut] = await Promise.all([
        tmuxAsync(["list-panes", "-a", "-F", BATCH_PATH_FORMAT], { timeout: 2000 }).catch(() => ""),
        titlesWanted() ? tmuxAsync(["list-panes", "-a", "-F", BATCH_TITLE_FORMAT], { timeout: 2000 }).catch(() => null) : null,
      ]);
      const panes = parsePaneList(cmdOut, pathOut, titleOut);
      // Seen once on prod (2026-09-25 12:23:59): a batch with no active pane at
      // all while every session was alive — the next tick was normal. One such
      // read is a glitch, not "all agents gone": treat it like a failed probe
      // (tick skipped, no warnings) unless it repeats. A dead tmux server errors
      // out above instead, and a genuinely empty server reads empty twice.
      if (panes.size === 0 && lastBatchSize > 0 && emptyStreak++ === 0) {
        console.warn(`[state] batch probe returned no active pane (${String(cmdOut).length} bytes, ${String(cmdOut).split("\n").length} lines) right after seeing ${lastBatchSize} — skipping this tick`);
        throw new Error("empty batch");
      }
      emptyStreak = 0;
      lastBatchSize = panes.size;
      return panes;
    } finally {
      probeInflight = null;
    }
  })();
  return probeInflight;
}

// ── Shared ticker ────────────────────────────────────────────────────────────
// One interval for all detectors (rather than one per detector at a random
// phase) is what makes the batch above coalesce: every _poll() of a tick runs
// in the same synchronous loop and joins the same probePanes() promise.
export const POLL_INTERVAL_MS = 1000;
const liveDetectors = new Set();
let tickTimer = null;
function registerDetector(d) {
  liveDetectors.add(d);
  if (!tickTimer) tickTimer = setInterval(() => { for (const det of liveDetectors) det._poll(); }, POLL_INTERVAL_MS);
}
function unregisterDetector(d) {
  liveDetectors.delete(d);
  if (liveDetectors.size === 0 && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}
export const livePollerCount = () => liveDetectors.size;
function titlesWanted() {
  for (const d of liveDetectors) if (d.session?.backend === "cursor" || d.session?.backend === "codex") return true;
  return false;
}

// ── capture-pane backoff for quiet panes ─────────────────────────────────────
// capture-pane is the one per-agent spawn left. A pane whose content has not
// changed for QUIET_AFTER_POLLS consecutive captures (an idle prompt, a done
// agent, a bare shell, a blocked dialog waiting on the user) is captured only
// every CAPTURE_BACKOFF_POLLS ticks; the cmd/altScreen probe still runs every
// tick (free, it's in the batch) and any of these wakes the pane back to full
// rate at once: the foreground command changed, content changed on a backoff
// capture, input was delivered (hadron message, terminal keystrokes) or the
// state was set by hand (wake()). A "working" pane never backs off — its
// quiet stretch IS the settle window the reducer counts down (working → idle
// needs settleThreshold consecutive quiet polls), and a working agent redraws
// its spinner every second anyway, so there is nothing to save there.
export const QUIET_AFTER_POLLS = 3;
// Captures of an unknown cursor screen before it is reported (startup frames are brief).
export const CURSOR_UNKNOWN_POLLS = 15;
export const CAPTURE_BACKOFF_POLLS = 5;

// Chrome / status bar lines to strip before analysis
const CHROME_RE = /ctx \[|⏵⏵|Remote Control|Auto-update|^[─━]+$/i;

// Lines that are chrome ONLY when they don't appear inside a selection prompt (❯ N.)
const CHROME_SOFT_RE = /bypass permissions|shift\+tab/i;

// Slash command autocomplete suggestions (e.g. "/clear   Start a new session...")
const AUTOCOMPLETE_RE = /^\s*\/\w+\s{2,}\S/;

// ── Working indicators ──

// claude's spinner: one frame of "·✢✳✶✻✽" (darwin) / "·✢*✶✻✽" (elsewhere) drawn
// at column 0. Every spinner-shaped indicator below is anchored to it, so a
// reply line ("  - next: deploy…", "  ⎿  Building project…") is never one.
const SPIN = "[·✢✳✶✻✽*]";

// Spinner rows, read by scanning instead of one regex (a backtracking
// `\S.*…\s*\(` took 920 ms on one hostile row, review 2026-12-24):
//   thinking  <spinner> <description>… (<duration> · <tokens> tokens [· extra info])
//             the description can be multi-word ("Landing ds 2026-05-26 scoring…");
//             of several "…" the LAST one whose "(" field reads as a duration wins
//   bare      <spinner> <description>…   (just started, no duration yet)
//   any       <spinner> <description>… (   (broad fallback)
// spinnerHead → the index of the description's first character, or -1.
const SPIN_CHARS = "·✢✳✶✻✽*";
// The first index at or after `i` that is not a blank (\s), by native trimStart.
const skipBlanks = (line, i) => line.length - line.slice(i).trimStart().length;
const SPIN_DURATION_RE = /(\d+[smh][\dsmh ]*)\s*(?:·\s*[↓↑]?\s*([\d.]+k?)\s*tokens?)?/y;
function spinnerHead(line) {
  if (!line || !SPIN_CHARS.includes(line[0])) return -1;
  let f = 1;
  f = skipBlanks(line, f);
  return f > 1 && f < line.length ? f : -1;
}
// { duration, tokens } for the thinking form, else null.
function thinkingRow(line) {
  const f = spinnerHead(line);
  if (f < 0) return null;
  let close = -1; // nearest ")" at or after the current position, scanning right to left
  for (let j = line.length - 1; j > f; j--) {
    if (line[j] === ")") { close = j; continue; }
    if (line[j] !== "…" || close < 0) continue;
    let k = j + 1;
    k = skipBlanks(line, k);
    if (line[k] !== "(" || k > close) continue;
    SPIN_DURATION_RE.lastIndex = k + 1;
    const m = SPIN_DURATION_RE.exec(line);
    if (m) return { duration: durationShape(m[1]), tokens: m[2] || null };
  }
  return null;
}
const thinkingBare = (line) => { const f = spinnerHead(line); const t = line.trimEnd(); return f >= 0 && t.length - 1 > f && t.endsWith("…"); };
function thinkingAny(line) {
  const f = spinnerHead(line);
  if (f < 0) return false;
  let open = false; // a "(" after only blanks from the current position on
  for (let j = line.length - 1; j > f; j--) {
    const c = line[j];
    if (c === "(") open = true;
    else if (c === "…" && open) return true;
    else if (!/\s/.test(c)) open = false;
  }
  return false;
}

// ⎿  Waiting… = tool currently executing
const TOOL_WAITING_RE = /⎿\s+Waiting…/;

// ⎿  Running… (42s · timeout 2m) = long-running tool (Bash) still executing
const TOOL_RUNNING_RE = /⎿\s+Running…\s*\(/;

// Tool call header: ● Tool( or indented known-tool-name(
const TOOL_CALL_RE = /^●\s+(\w+)\(/;
const TOOL_CALL_INDENT_RE = /^\s+(Read|Edit|Write|Bash|Agent|Skill|NotebookEdit|WebFetch|WebSearch|Update|LSP)\s*\(/;

// Waiting for background agents or dynamic workflows: claude's own row, the
// whole row ("✻ Waiting for 2 background agents to finish", optionally with a
// "… (…)" or "· …" suffix), right above the input box (see liveRowsAboveBox) —
// the same words mid-sentence or ending in a full stop are prose.
const BACKGROUND_AGENTS_RE = new RegExp("^(?:" + SPIN + "\\s{1,4}|\\s{0,4})Waiting for \\d{1,4} (?:background agents?|dynamic workflows?) to finish(?:…)?(?:\\s+\\(.*\\)|\\s+·.*)?$");
// While agents are out claude redraws the row at the bottom, under every
// report it prints; a finished wait stays in the scrollback with the reports
// under it, so only a row in the run right above the box is live (prod
// 2026-10-28: a session read "working · agents" for 20 h; fixtures
// idle-waiting-line-agent-finished and working-agents-narration-finished).

// Background shell(s) still running — claude's own row, near the left edge,
// right above the input box (see liveRowsAboveBox)
const SHELL_RUNNING_RE = /^\s{0,4}(\d{1,4}) shells? still running(?:\s+·.*)?$/;

// Chrome status bar: "· 2 shells" (persistent indicator after message scrolls away)
const SHELL_CHROME_RE = /·\s*(\d+)\s+shells?\b/;

// Local agent(s) still running — same place as the shell row
const LOCAL_AGENT_RE = /^\s{0,4}(\d{1,4}) local agents? still running(?:\s+·.*)?$/;

// Chrome status bar: "· 1 local agent"
const LOCAL_AGENT_CHROME_RE = /·\s*(\d+)\s+local agents?\b/;

// Task progress row under the input box: "◯ task-name ... N/M agents done · time · ↓ tokens".
// Two linear tests (the row's head, then the count anywhere in it).
// The row can carry the footer's selection mark ("❯ ◯ review …" — the task list
// takes focus with ↓), and on a narrow pane its count wraps onto an indented
// continuation row (chromeTaskRow joins the two).
const TASK_ROW_RE = /^\s{0,4}(?:❯\s{1,3})?◯\s+\S/;
const TASK_DONE_RE = /(?<!\d)\d{1,6}\/\d{1,6}\s+agents?\s+done\b/;

// Propagating… (streaming response to screen); spinner optional, at column 0
const PROPAGATING_RE = new RegExp("^(?:" + SPIN + "\\s+)?Propagating…\\s*\\(([^()]+)\\)");

// Compacting conversation… (with or without duration — /compact shows progress bar, no parens)
const COMPACTING_RE = new RegExp("^(?:" + SPIN + "\\s+)?Compacting\\s+\\w+…");
// A substatus duration is a time read off the spinner ("42s", "1m 30s", "2h 3m"):
// only that shape is carried — the pane is text anyone's output can draw.
const DURATION_SHAPE_RE = /^\d+[smh](?: ?\d+[smh]){0,2}$/;
function durationShape(v) {
  const t = typeof v === "string" ? v.trim() : "";
  return t.length <= 16 && DURATION_SHAPE_RE.test(t) ? t : null;
}

// API retry in progress: "Retrying in 3s · attempt 2/10" — a transient API
// failure the agent is auto-recovering from. Real-time work, and crucially the
// "thinking" timer above it often freezes while the call is blocked, so without
// this an actively-retrying agent reads as idle.
// API retry banner. v2.1.269 renders it as a fixed "✻" (error colour) at column 0
// followed by "<head> · Retrying in 3s · attempt 2/10" — the delay comes from the
// duration formatter: "8s" under a minute, "1m 30s" under five, then the most
// significant unit only ("5m", "1h", "1d" — long Retry-After delays are allowed with the
// retry watchdog) — or "No response from the API after 30s · retrying, waiting up to 1m ·
// attempt 2/10" (final attempt: "· retrying once, waiting up to 1m", no attempt count).
// The same renderer draws the stalled-connection form "Waiting for API response · will
// retry in 1m · check your network" and the lower-priority wait "Working at lower
// priority · waiting for capacity · next try in 5m · attempt 2 · esc to interrupt".
// Older builds put it under the message as "⎿  Retrying in 0s · attempt 1/10" with
// nothing in between. All forms are line-anchored on their exact layout, so the banner
// quoted in the agent's prose or echoed in tool output ("  ⎿  529 … · Retrying in 3s")
// does not count. Known tradeoff: a tool that prints exactly "Retrying in 3s · attempt
// 3/10" as its first output line is indistinguishable from the legacy banner (→ retrying).
const RETRY_DELAY = "(?:\\d+d|\\d+h|\\d+m(?: \\d+s)?|\\d+(?:\\.\\d)?s)";
const RETRYING_RE = new RegExp(
  "^(?:✻\\s+(?:(?=\\S).*?·\\s*)?(?:(?:Retrying in|will retry in|next try in) " + RETRY_DELAY + "\\b" +
  "|retrying(?: once)?, waiting up to)" +
  "| {0,2}⎿\\s+Retrying in " + RETRY_DELAY + "\\b)",
);

// ── Blocked indicators ──

// Claude Code renders an API failure as an assistant message whose text STARTS
// with "API Error" (its own isApiErrorMessage test is `text.startsWith("API Error")`,
// plus a few fixed client-composed messages). On screen that is a line beginning
// with the message bullet — "●" (Linux/Windows) or "⏺" (macOS, v2.1.269:
// `M()==="macos"?"\u23FA":"\u25CF"`) — or "⚠", a /goal notice's spinner frame
// (∴ ∷ ∵ — "∷ Goal paused · the request was rate limited · …"), or the 2-space indent.
// Anchoring to the line start (and matching case-sensitively, as the client
// composes these strings) is what stops most of the false positives that pinned
// finished agents to blocked: "DVMM-429" in a catalogue id, "API Error: 429"
// quoted mid-sentence in an answer, "overloaded" in a credit-card summary (prod,
// 2026-09-12: 26 API-error flips in 14 days, none real). The residual risk is a
// continuation line of the agent's own prose that itself begins with one of these
// exact strings at the 2-space indent; accepted. Each head therefore includes its
// delimiter ("API Error: ", "Not logged in(?: ·|$)") so "● API Error handling is done" in a
// summary does not count. The renderer wraps long messages at spaces (text width is
// columns − 10), so where the delimiter follows a space, end-of-line stands in for it:
// "● There's an issue with the selected model" / "  (claude-…). It may not exist…" on
// a 50-column pane is still the error. Matched per line (or per re-joined message
// block, see findApiError), never on the whole tail joined into one string.
const API_ERROR_LINE_RE = new RegExp(
  "^(?:[●⏺⚠∴∷∵]\uFE0F? ?| {0,2})(?:" +
  [
    // "API Error: 429 {…}" — the renderer rewrites even a bare "API Error" message to
    // "API Error: Please wait a moment and try again.", so the colon is always there
    "API Error: ",
    "Please run /login(?: ·|$)",
    "Not logged in(?: ·|$)",
    "OAuth token revoked(?: ·|$)",
    "Login expired(?: ·|$)",
    "Credit balance too low(?: ·|$)",
    "Invalid API key(?: ·|$)",
    "Authentication error(?: ·|$)",
    // SDK timeout: the message text is exactly "Request timed out", drawn verbatim
    // (plus " (API_TIMEOUT_MS=…ms, try increasing it)" when that env var is set)
    "Request timed out(?: \\(API_TIMEOUT_MS=|$)",
    "We are experiencing high demand(?: for |$)",
    "The model is currently overloaded\\.",
    "There's an issue with the selected model(?: \\(|\\.|$)",
    "The model \\S+ is not available on your \\S+ deployment(?:\\.|$)",   // "… your bedrock deployment. Try /model …"
    "(?:Error: )?no healthy deployments\\b",
    "You've hit your (?:channel's )?(?:fast|monthly spend) limit(?: ·|\\.|$)",
    "You've hit your team's shared budget(?: ·|\\.|$)",
    "You're out of usage credits(?: ·|\\.|$)",
    "Your organization is out of usage credits(?: ·|\\.|$)",
    "Your organization's usage credit cap is reached(?: for |$)",
    // /goal notice (prefixed by a goal-spinner frame ∴ ∷ ∵): only the API-caused pauses
    "Goal paused ·(?: (?:usage limit reached|the request was rate limited|the API rejected the last request)|\\s*$)",
    "Goal paused after \\d+ automatic retries ·",
    "AWS (?:credentials expired or invalid|authentication failed)(?: ·|\\.|$)",
    "Google Cloud (?:credentials expired or invalid|authentication failed)(?: ·|\\.|$)",
    // Same family (2.1.284 bundle, the "auth from the environment" messages, each
    // rendered as the head then " · credentials are managed by this environment —
    // retry, or contact your administrator"). "OAuth authentication failed" in the
    // same bundle is an MCP server's OAuth callback error — a tool result, never a
    // block — so it is deliberately NOT here.
    "Microsoft Foundry authentication failed(?: ·|\\.|$)",
    "Gateway refused the request(?: ·|$)",   // no `\.`: this one is ordinary English — a reply ending "Gateway refused the request." must not match
  ].join("|") + ")",
);
// The retry banner's head carries the error. v2.1.269 picks it in exactly three ways:
// rate-limit metadata → "<Type> limit reached" (session/weekly/Opus/Sonnet/Fable/usage
// credit/usage, truncated to ≥10 chars with "…" on narrow panes); otherwise the first
// two attempts → the generic "API error"; from attempt 3 (or network-down / SSL) → the
// formatted error, which is "<status> <message>" when the HTTP status is known ("529
// Overloaded", "429 …rate_limit_error…" — the message may itself contain "·") but just
// the message for a mid-stream (SSE) failure that has no status ("Overloaded"). So the
// rule is by exclusion: a ✻ retry banner whose head is anything other than the generic
// "API error" is the block step 5d should own; "API error · Retrying …", the
// "No response from the API … retrying" form and the legacy "⎿  Retrying in 0s ·
// attempt 1/10" stay working.
const RETRY_ERROR_LINE_RE = new RegExp(
  "^✻\\s+(?!API error\\s*·)(?!No response from the API\\b)\\S.*?·\\s*Retrying in " + RETRY_DELAY,
);
// The context-window error is local (claude refuses the turn itself, the
// transcript gets a "<synthetic>" assistant record) and is drawn as a tool-result
// style line — "  ⎿  Context limit reached · /compact or /clear to continue" — or
// as the synthetic message's text ("Prompt is too long"). Nothing claude does
// on its own gets past it: the operator has to /compact or /clear, so it is a
// block with its own reason, "Context full" (prod 2026-10-28, issue: a stopped
// session showed "agent running" for 20 h). The ⎿ form is admitted ONLY with
// claude's full "· /compact or /clear" suffix — a ⎿ line is otherwise tool
// output (findApiError excludes it for that reason), and the same bytes in an
// agent's grep over its logs must not block a healthy agent; the bullet forms
// carry the bullet, like every other head above.
const CONTEXT_FULL_RE = /^(?:[●⏺⚠]\uFE0F? ?(?:Context limit reached(?: ·|$)|Prompt is too long(?: ·|\.|$))| {0,2}⎿\s+Context limit reached · \/compact or \/clear\b)/;
const isApiErrorLine = (l) => API_ERROR_LINE_RE.test(l) || RETRY_ERROR_LINE_RE.test(l) || CONTEXT_FULL_RE.test(l);
// A message wraps at spaces on narrow panes (text width is columns − 10), so on a
// 45-column pane the head itself splits: "● There's an issue with the selected" /
// "  model (claude-…)". Re-join each bullet line with its 2-space continuation lines
// (up to a blank line, a tool-result "⎿" or the next bullet) and test the head against
// the joined block — the anchor stays the bullet, so prose is no more exposed than a
// single line is.
//
// findApiError returns the LATEST API-error line (or re-joined wrapped message block) in `lines`,
// or null. Scanned from the bottom, line and block interleaved by position: the
// tail can still hold an earlier "API Error: 500" above a later "Login expired",
// and the reason shown must be the current one (Opus review of the split).
// The ⎿ form of CONTEXT_FULL_RE is the one head that reads 2-indented text, so
// it is the one an agent can trip by echoing claude's own bytes (cat of a
// fixture, grep over server.log): under a tool-call bullet it is that tool's
// output, not the banner — the real banner sits under "› Message from @…" or a
// report line, never under "● Bash(".
function underToolCall(lines, i) {
  for (let j = i - 1; j >= 0; j--) {
    if (/^[●⏺›✻✶✢✳✽·]/.test(lines[j]) || /^❯/.test(lines[j].trim())) return TOOL_CALL_RE.test(lines[j]) || TOOL_CALL_INDENT_RE.test(lines[j]);
  }
  return false;
}
// claude's subscription / model limits, drawn as "● You've hit your session limit ·
// resets 4:50pm (UTC)" (isApiErrorMessage records of claude 2.1.170-2.1.304), "…your
// 5-hour limit · resets 6:30am (UTC)" (2.1.323), "…your Fable limit · resets Nov 25,
// 1am (UTC). /model to switch models." (2.1.323-2.1.333); "Opus limit" / "Sonnet
// limit" and "You've hit your usage limit" / "…your limit" are strings of the 2.1.357
// bundle beside them. No weekly head was found in any of these sources. Stricter than
// API_ERROR_LINE_RE, because these words are ordinary prose an agent writes and quotes:
// claude's ● / ⏺ bullet at column 0 (never the 2-space indent), AND the message is the
// last thing drawn above the composer — after its own wrapped lines only blank rows,
// claude's "✻ <Verb> for 1m 3s" turn-duration line (any letters: "✻ Sautéed for 2s"),
// a finished background agent ("⏺ Agent "…" finished · 3m 10s") and its "⎿  1
// background shell" row, until the box's upper ──── border with the ❯ row under it
// (lastAboveComposer). The "✻ Worked for 4s · done 6:01 PM" form is NOT skipped: current
// claude ends a model reply with it, so a reply consisting of the limit sentence would
// read blocked (fixture idle-session-limit-turn-done; pinned until a real limit screen
// is captured — every usage-limit fixture is synthetic). A
// reply's continuation line quoting the words, a lone reply line, and a draft typed
// into the box (rows below that border) never match.
const SUB_LIMIT_RE = /^[●⏺]\uFE0F? ?You've hit your (?:(?:session|5-hour|Fable|Opus|Sonnet|usage) )?limit(?: ·|$)/;
const TURN_TIME_RE = /^[✻✶✢✳✽] \p{Lu}\p{Ll}+ for \d+(?:\.\d+)?[smh](?: \d+[sm])*\s*$/u;
const AGENT_DONE_ROW_RE = /^[⏺●]\uFE0F?\s+Agent ".+" finished · /;
const SHELLS_ROW_RE = /^\s+⎿\s+\d+ background shells?(?:\s+\(.*\))?\s*$/;
const BETWEEN_LIMIT_AND_BOX = (l) => !l.trim() || TURN_TIME_RE.test(l) || AGENT_DONE_ROW_RE.test(l) || SHELLS_ROW_RE.test(l);
function lastAboveComposer(lines, j) {
  while (j < lines.length && BETWEEN_LIMIT_AND_BOX(lines[j])) j++;
  if (j >= lines.length) return false;
  if (/^❯/.test(lines[j])) return true;
  if (!isRuleRow(lines[j].trim())) return false; // the box's top border, a label on it too ("──── name ────")
  while (j < lines.length && isRuleRow(lines[j].trim())) j++; // a border wider than the pane wraps onto a second row
  return j < lines.length && /^❯/.test(lines[j]);
}
function findApiError(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^ {0,2}⎿/.test(lines[i]) && underToolCall(lines, i)) continue;
    if (isApiErrorLine(lines[i])) return lines[i];
    if (!/^[●⏺⚠∴∷∵]/.test(lines[i])) continue;
    let block = lines[i];
    let j = i + 1;
    for (; j < lines.length && /^ {2}[^\s⎿]/.test(lines[j]); j++) block += " " + lines[j].slice(2);
    if (block !== lines[i] && API_ERROR_LINE_RE.test(block)) return block;
    if (SUB_LIMIT_RE.test(block) && lastAboveComposer(lines, j)) return block;
  }
  return null;
}
const hasApiError = (lines) => findApiError(lines) !== null;

// What the operator has to DO about the error decides the reason shown on the
// card (Mac fleet suggestion, 2026-09-29: a bare "API error" made a login
// prompt, a spent budget and a 529 look alike in triage):
//   "Login needed"      — credentials: /login, expired or revoked token, bad
//                         API key, gateway/cloud auth, HTTP 401/403
//   "Usage limit"       — money or quota: credits, spend caps, shared budget,
//                         rate limit (429, "<Type> limit reached" retry heads,
//                         /goal paused for a limit)
//   "Model unavailable" — the configured model: issue with the selected
//                         model, not on this deployment, no healthy deployments
//   "Context full"      — the window is full: claude refused the turn locally,
//                         /compact or /clear (nothing retries this)
//   "API error"         — transient: overloaded, high demand, 5xx, timeouts,
//                         and anything not recognised above (claude retries)
// Classification runs only on a line detection already accepted, so these
// patterns need no anchors of their own — they never decide `blocked`. Order:
// auth, model, then quota — the quota bucket's last alternative spans the
// whole message ("rate limit" anywhere before a "·"), so it goes last.
const API_HEAD = "^(?:[●⏺⚠∴∷∵]\uFE0F? ?| {0,2}|✻\\s+(?=\\S))(?:Error: )?";
const API_ERROR_KIND_RES = [
  ["Login needed", new RegExp(API_HEAD + "(?:Please run /login|Not logged in|OAuth token revoked|Login expired|Invalid API key|Authentication error|AWS (?:credentials|authentication)|Google Cloud (?:credentials|authentication)|Microsoft Foundry authentication|Gateway refused the request|API Error: 40[13]\\b|40[13]\\b)")],
  ["Model unavailable", new RegExp(API_HEAD + "(?:There's an issue with the selected model|The model \\S+ is not available|no healthy deployments)")],
  ["Usage limit", new RegExp(API_HEAD + "(?:Credit balance too low|You've hit your|You're out of usage credits|Your organization(?:'s usage credit cap| is out of usage credits)|Goal paused · (?:usage limit reached|the request was rate limited)|API Error: 429\\b|429\\b|[^·]*\\b(?:limit reached|rate.?limit))")],
];
// The retry banner's rate-limit head is "<Type> reached" for the types claude
// 2.1.284 maps (bundle: session/weekly/Opus/Sonnet/Fable/usage credit/usage
// limit), TRUNCATED to the pane's width (≥10 chars) with a trailing "…" — at 50
// columns "Session limit reached" is "Session li…", so the head is matched as a
// PREFIX of a known type string, not by a literal (the regex floor of 4 chars sits
// below claude's, so no width is missed; the 4-8-char prefixes of these heads are
// stems claude cannot emit at that width).
// An unmapped type renders the raw header value + " reached" as the banner head
// (only there — "<word> reached" elsewhere in a message is not a quota signal).
// `✻ <head of 1-40 chars without "·"> reached · Retrying in`, scanned: as one
// regex the blanks after ✻ and the head's 40 lengths backtrack against each other.
function rawLimitHead(line) {
  if (!line.startsWith("✻")) return false;
  let s = 1;
  s = skipBlanks(line, s);
  if (s === 1) return false;
  for (let r = line.indexOf(" reached", 2); r !== -1 && r <= s + 40; r = line.indexOf(" reached", r + 1)) {
    if (Math.max(2, r - 40) > Math.min(s, r - 1) || line.slice(s, r).includes("·")) continue;
    RETRY_AFTER_HEAD_RE.lastIndex = r + 8;
    if (RETRY_AFTER_HEAD_RE.test(line)) return true;
  }
  return false;
}
const LIMIT_HEADS = ["session limit reached", "weekly limit reached", "opus limit reached", "sonnet limit reached", "fable limit reached", "usage credit limit reached", "usage limit reached"];
// Scanned, not one regex: `✻\s+(.{4,}?)…` backtracked quadratically on a long
// row. A head is a prefix of a LIMIT_HEADS string, so only the "…" within the
// first 27 characters after the glyph's blanks can end one.
const RETRY_AFTER_HEAD_RE = /\s*·\s*Retrying in /y;
function truncatedLimitHead(line) {
  if (!line.startsWith("✻")) return false;
  let s = 1;
  s = skipBlanks(line, s);
  if (s === 1) return false;
  for (let j = s + 4; j < Math.min(line.length, s + 28); j++) {
    if (line[j] !== "…") continue;
    RETRY_AFTER_HEAD_RE.lastIndex = j + 1;
    if (!RETRY_AFTER_HEAD_RE.test(line)) continue;
    const head = line.slice(s, j).toLowerCase();
    if (LIMIT_HEADS.some((h) => h.startsWith(head))) return true;
  }
  return false;
}
// The usage-limit heads that describe the SUBSCRIPTION window (the one claude's
// statusline receipt reports, server/quota.js) on a message claude does not get
// past by itself, and which of the receipt's windows each names: "● You've hit
// your session limit · resets …" and "● You've hit your 5-hour limit · …" →
// five_hour; "∴ Goal paused · usage limit reached · send a message after it
// resets to continue automatic retries" names none → "any" (the latest reset of a
// full window). Heads that say claude continues by itself — "Goal paused · usage
// limit reached · continues automatically when it resets", "Usage limit reached ·
// set to continue automatically …" — never arm: claude resumes the turn at the
// reset and the ordinary dispatcher then pastes queued messages mid-turn; a send
// of Hadron's own would race claude's. A goal notice whose tail is cut off or
// missing does not arm either. A model's own limit (Fable / Opus / Sonnet),
// "usage limit", credits, spend caps, organisation / team budgets, a 429 / rate
// limit and every ✻ retry banner are "Usage limit" too but not this: the receipt
// says nothing about them. Only the outbox's timed send reads it (usageWindow on
// the 5d verdict).
const USAGE_WINDOW_RE = /^(?:[●⏺]\uFE0F? ?You've hit your (session|5-hour) limit(?: ·|$)|[●⏺⚠∴∷∵]\uFE0F? ?Goal paused · usage limit reached · send a message after it resets\b)/;
export function usageWindowHead(line) {
  if (typeof line !== "string" || apiErrorReason(line) !== "Usage limit") return null;
  const m = USAGE_WINDOW_RE.exec(line);
  return m ? (m[1] ? "five_hour" : "any") : null;
}
// claude's own retry banner on a line (the anchored forms of 3b'), for callers
// that must tell "claude is retrying" from a line that merely says so.
export const retryBannerLine = (line) => RETRYING_RE.test(String(line ?? ""));
export function apiErrorReason(line) {
  if (typeof line !== "string") return "API error";
  line = clipRow(line);
  // before the quota bucket on purpose: "Context limit reached" carries "limit
  // reached" and would read "Usage limit"; a context-full head is never a quota
  if (CONTEXT_FULL_RE.test(line)) return "Context full";
  for (const [reason, re] of API_ERROR_KIND_RES) if (re.test(line)) return reason;
  return rawLimitHead(line) || truncatedLimitHead(line) ? "Usage limit" : "API error";
}

const WAITING_INPUT_RE = /Allow once|Allow always|Allow\s+Deny|Do you want to proceed|manually approve this|❯ Enter to select|Esc to cancel|Would you like to proceed\?|written up a plan|Yes, and bypass permissions|Yes, manually approve edits/;

// Claude Code numbered selection prompt: ❯ 1. Option text
const SELECTION_PROMPT_RE = /^❯\s+\d+\.\s/;

// Claude Code opens vim/vi to edit a temp file for user prompt input
const PROMPT_EDITOR_RE = /claude-prompt-[a-f0-9-]+\.md/;

/**
 * Scan the last few lines of pane content and return what the agent is doing.
 *
 * Claude Code layout (bottom to top):
 *   [status bar / chrome]
 *   ────────── separator
 *   ❯ prompt
 *   ────────── separator
 *   · Thinking… (5s)     ← working indicator
 *   [content output]
 *
 * So we need: the prompt line + a few lines ABOVE it.
 */
// Claude's own context meter, when the pane shows it. The footer prints one of
// "N% context used" / "N% until auto-compact" / "Context low (N% remaining)"
// only once the level is past "ok" (2.1.284) — so a match is authoritative and
// no match means nothing (the transcript's usage is the badge's fallback, see
// server/transcript.js). The footer is the last thing on screen and sits BELOW
// the input box, so only the bottom CONTEXT_TAIL_LINES rows are read and only
// those under the last `❯` prompt line among them: a reply that quotes the
// phrase (a cat of this file, "you are at 72% context used") sits above the
// box and is never the meter. No prompt line in the tail (a permission dialog,
// a scrolled pane) → null, and the transcript's number stands. Pure; returns
// { pct } (0–100, used) or null.
const CONTEXT_USED_RE = /(\d{1,3})% context used\b/;
const CONTEXT_LEFT_RE = /(\d{1,3})% until auto-compact\b|Context low \((\d{1,3})% remaining\)/;
const CONTEXT_TAIL_LINES = 16;   // chrome under the box (statusline, hints) — the prompt-line rule keeps replies out
export function contextFromPane(rawLines) {
  rawLines = clipRows(rawLines);
  let end = rawLines.length;
  while (end > 0 && !(rawLines[end - 1] || "").trim()) end--;   // trailing blank rows
  const start = Math.max(0, end - CONTEXT_TAIL_LINES);
  let prompt = -1;
  for (let i = end - 1; i >= start; i--) {
    const t = (rawLines[i] || "").trim();
    if (/^❯/.test(t) && !/^❯\s+\d+\./.test(t)) { prompt = i; break; }
  }
  if (prompt < 0) return null;
  for (let i = end - 1; i > prompt; i--) {
    const line = rawLines[i] || "";
    let m = line.match(CONTEXT_USED_RE);
    if (m) return { pct: clampPct(Number(m[1])) };
    m = line.match(CONTEXT_LEFT_RE);
    if (m) return { pct: clampPct(100 - Number(m[1] ?? m[2])) };
  }
  return null;
}
const clampPct = (n) => Math.max(0, Math.min(100, n));

// The rows claude may draw under a live dialog: its statusline, the mode line
// ("⏵⏵ bypass permissions on (shift+tab to cycle)"), the task HUD's hint row.
const DIALOG_CHROME_RE = /\(shift\+tab to cycle\)|^\s*(?:⏵⏵|⏸)\s|\bctx \[|\s\|\s|^\s*↑\/↓ to select · Enter to view/;
// Is the parsed dialog the last thing on the pane? Its hint row or an option is
// the bottom row, or the bottom rows are claude's chrome under it: up to 4 rows
// under a solid rule (the statusline is the operator's own text, but a tool
// call "● Bash(…)" or its "⎿" result row is transcript), or
// chrome-shaped rows with no rule. A ❯ or "!" row in that chrome is a composer
// (a draft the input box encloses never reaches here: parseDialog drops it).
// Rows are judged by position:
//   - an option row: "N. …" (❯ allowed) naming one of the dialog's options;
//   - an option's continuation row: indented text in an unbroken run of such
//     rows right under that option's row, deeper than its number, its words in
//     the option's detail — never a rule, never a ❯ or "!" row;
//   - a hint row: one the parser read, or a hint row wrapped at a narrow pane —
//     2 to 4 adjacent rows of plain text whose joined text is a hint row (every
//     " · " part "<key> to <words>" or a path, claude's hint words among them)
//     right under the options (blank rows between skipped).
const HINT_WORD = "[\\w+/↑↓-]+";
const HINT_SEG_RE = new RegExp(`^(?:(?:${HINT_WORD} ){0,3}to [\\w-]+(?: [\\w-]+){0,4}|[~/.][^\\s·]*)$`);
const DIALOG_HINT_WORDS_RE = new RegExp(DIALOG_HINT_SRC);
function dialogAtBottom(rawLines, dialog) {
  const trimmed = (i) => (rawLines[i] ?? "").trim();
  const optionAt = (i) => {
    const t = trimmed(i).replace(/^❯\s*/, "");
    if (!dialog.numbered) return dialog.options.find((o) => o.label === t) || null;
    const m = t.match(/^(\d+)\.\s+/);
    return m ? dialog.options.find((o) => o.n === Number(m[1])) || null : null;
  };
  const contAt = (i) => {
    const t = trimmed(i);
    if (!t || isRuleRow(t) || /^[❯!]/.test(t) || !/^\s/.test(rawLines[i])) return false;
    const indent = rawLines[i].search(/\S/);
    for (let j = i - 1; j >= Math.max(0, i - 8); j--) {
      const o = optionAt(j);
      if (o) return !!o.detail && indent > rawLines[j].search(/\d/) && (" " + o.detail + " ").includes(" " + t + " ");
      const u = trimmed(j);
      if (!u || isRuleRow(u) || /^[❯!]/.test(u) || !/^\s/.test(rawLines[j])) return false;
    }
    return false;
  };
  const isOptionRow = (i) => !!optionAt(i) || contAt(i);
  const plain = (t) => !!t && !isRuleRow(t) && !/^[❯!●⏺⎿✻]/.test(t) && !/^\d+\.\s/.test(t);
  const wrappedHintAt = (i) => {
    const run = [];
    for (let j = i; j >= 0 && run.length < 4 && plain(trimmed(j)); j--) {
      run.unshift(trimmed(j));
      if (run.length < 2) continue;
      const joined = run.join(" ");
      if (!DIALOG_HINT_WORDS_RE.test(joined) || !joined.split("·").every((seg) => HINT_SEG_RE.test(seg.trim()))) continue;
      let k = j - 1;
      while (k >= 0 && !trimmed(k)) k--;
      if (k >= 0 && isOptionRow(k)) return true;
    }
    return false;
  };
  const isDialogRow = (i) => dialog.hints.some((h) => h.trim() === trimmed(i)) || isOptionRow(i) || wrappedHintAt(i);
  let i = rawLines.length - 1;
  const up = () => { while (i >= 0 && !trimmed(i)) i--; return i >= 0; };
  if (!up()) return false;
  if (isDialogRow(i)) return true;
  let rows = 0, rule = false;
  const chrome = [];
  while (i >= 0 && !rule && !isDialogRow(i)) {
    const t = trimmed(i);
    if (isRuleRow(t)) rule = true;
    else if (/^[❯!]/.test(t) || ++rows > 4) return false; // a composer (❯, or bash mode's "!")
    else if (TOOL_CALL_RE.test(t) || /^⎿\s/.test(t)) return false; // a tool call and its result: transcript
    else chrome.push(t);
    i--;
    if (!up()) break;
  }
  if (!rule && !chrome.every((c) => DIALOG_CHROME_RE.test(c))) return false;
  return i >= 0 && isDialogRow(i);
}

// claude: is a dialog up — one Enter (or a digit) would answer it? Shared by
// every path that types into a claude pane: the outbox, legacy /message, the
// review trigger, autostart, the usage-reset paste, the interrupt — before the
// paste and again before the Enter. The gate holds on either of two readings:
//   - detectState's verdict "Needs input" (a parsed dialog at the bottom of the
//     pane outside the composer, a selection prompt, a question, the prompt
//     editor);
//   - the parse guard: parseDialog reads an option block anywhere on the
//     screen, a list the input box encloses included — the check the outbox,
//     the interrupt and the answer route made before the verdict existed.
//     It stands down only on positive evidence: claude's composer
//     (server/composer.js) is drawn BELOW the whole option block (a menu
//     quoted in the transcript over an empty box), or, before the Enter of a
//     paste (opts.pasted), the block lies inside the composer and the box
//     shows exactly the text just pasted, every row of it.
// The card follows the verdict alone (liveDialog). An API-error block (Usage
// limit, Model unavailable, …) is no dialog: typing at claude's prompt is how
// it is left.
export function claudeDialogHold(lines, opts = {}) {
  return claudeDialogHoldRule(lines, opts) ? "Needs input" : null;
}
// The reads between a paste and its Enter. `read()` answers the rule holding
// the keystroke on a fresh capture (null = clear). A clear first read sends at
// once. After a held read, Enter goes only after two clear reads in a row —
// one clear frame between two frames of a dialog never lets it in — within
// `reads` reads, `gapMs` apart. → { hold, first, last, n }.
export async function enterHoldReads(read, { reads = 5, gapMs = 600, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let first = null, last = null, clear = 0;
  for (let n = 1; ; n++) {
    const rule = await read();
    if (!rule) {
      if (!first) return { hold: false, first, last, n };
      if (++clear >= 2) return { hold: false, first, last, n };
    } else {
      clear = 0;
      first ||= rule;
      last = rule;
    }
    if (n >= reads) return { hold: true, first, last, n };
    await sleep(gapMs);
  }
}
// Which reader holds the keystroke: "verdict" (detectState reads Needs input),
// "parse" (the parse guard) or "hint" (a hint row) — for the log line of a
// held Enter, which names the rule and never the screen.
export function claudeDialogHoldRule(lines, opts = {}) {
  const snap = detectState(lines);
  if (snap.state === "blocked" && snap.blockReason === "Needs input") return "verdict";
  if (parseGuard(lines, opts.pasted)) return "parse";
  return hintGuard(lines, opts.pasted) ? "hint" : null;
}
// The box exactly as the paste wrote it (spacing aside — claude wraps it and
// indents its continuation rows): every row from the ❯ row to the closing rule.
const boxIsPaste = (rows, c, pasted) => {
  if (typeof pasted !== "string") return false;
  const squash = (t) => t.replace(/\s+/g, "");
  const shown = squash(rows.slice(c.prompt, c.bottom).map((l, k) => (k ? l : l.replace(/^❯/, ""))).join(""));
  return !!shown && shown === squash(pasted);
};
// A dialog's hint row ("Esc to cancel", "Enter to select · ↑/↓ to navigate")
// inside the box or among the last drawn rows with no box: a dialog whose
// options the parser cannot read (a blank row between framed options) still
// holds the keystrokes — unless the box holds exactly the paste.
function hintGuard(lines, pasted) {
  const rows = clipRows(lines);
  let end = rows.length;
  while (end > 0 && !rows[end - 1].trim()) end--;
  const c = findComposer(rows);
  if (c) return dialogHintRows(rows.slice(c.prompt + 1, c.bottom)) && !boxIsPaste(rows, c, pasted);
  // the footer under a rule pair is the operator's statusline: never read
  if (hasRulePair(rows.slice(0, end))) return false;
  return dialogHintRows(rows.slice(Math.max(0, end - 5), end));
}
function parseGuard(lines, pasted) {
  const rows = clipRows(lines);
  const c = findComposer(rows);
  // with the box drawn, the footer under it (the operator's statusline) is
  // never parsed: only the rows down to the box's closing rule
  if (c) lines = lines.slice(0, c.bottom);
  if (!parseDialog(lines, { draft: true })) return false;
  const blk = optionBlock(lines, { draft: true });
  if (!c || !blk) return true;
  if (blk.end < c.top) return false;
  // the box holds exactly the paste: a row the paste did not write (a
  // selection's other options, its hint row) keeps the hold.
  if (blk.start >= c.prompt && blk.end < c.bottom && boxIsPaste(rows, c, pasted)) return false;
  return true;
}

// The dialog on screen, as the card shows it: detectState's `dialog` when it
// reads the pane as blocked on input, else null. The answer route compares the
// card's key with this one (re-exported by server/composer.js).
export function liveDialog(lines) {
  const snap = detectState(lines);
  return snap.state === "blocked" && snap.blockReason === "Needs input" && snap.dialog ? snap.dialog : null;
}

export function detectState(rawLines, opts = {}) {
  // parseDialog clips rows itself and hashes the dialog's key over the rows as
  // captured: it gets them unclipped, so two options that differ only past the
  // clip are two keys (the same key liveDialog / the answer route computes).
  const captured = rawLines;
  const dialogOf = () => parseDialog(captured);
  rawLines = clipRows(rawLines); // see server/pane-rows.js
  // ── Step 0: Alt-screen (full-screen TUI) short-circuit ──
  // When the pane is in the alternate screen buffer, it's a full-screen TUI
  // (vim, less, htop) — the captured content is a file/buffer, NOT Claude's
  // prompt+indicator layout. Running the normal scan here causes false
  // "blocked"/"done" hits when the buffer happens to contain matching text.
  // The one TUI we DO care about is Claude's own prompt editor (vi on a
  // claude-prompt-*.md temp file), which means it's waiting for the user.
  if (opts.altScreen) {
    if (PROMPT_EDITOR_RE.test(rawLines.join("\n"))) {
      return { state: "blocked", blockReason: "Needs input", substatus: null, altScreen: true };
    }
    // Some other editor/pager is open (e.g. Claude's Edit spawned vim). Treat as
    // busy rather than guessing — never blocked/done from arbitrary buffer text.
    return { state: "working", substatus: { type: "editor" }, stale: false, altScreen: true };
  }

  // Counted from the last drawn row: a pane not yet full has blank rows under
  // the content, and those must not push the content out of any window.
  let end = rawLines.length;
  while (end > 0 && !rawLines[end - 1].trim()) end--;

  // ── Step 1: A dialog claude is showing ──
  // The dialog replaces the composer and is the LAST thing on the pane — its
  // hint row (or an option) the bottom line; a dialog quoted in claude's output
  // with anything under it is transcript. A verified one wins over everything
  // else on screen: the tool line above it reads "⎿ Waiting…" (waiting for THIS
  // answer — prod 2026-11-13: once the user's own ❯ line had scrolled off,
  // "Waiting…" read as working and the chat showed no card), a historical ❯
  // row above it is an old prompt, and the command it asks about may contain
  // words like "· 2 local agents".
  // claude's composer found by its whole structure (server/composer.js: rule,
  // ❯ row, continuation rows, closing rule, a footer with no dialog hint row):
  // nothing INSIDE the box is read as a dialog, whatever the draft says
  // ("❯ 1. fix the flaky test", a quoted dialog) — the rule the card follows
  // (liveDialog). The keystroke gate (claudeDialogHold) holds on this verdict
  // or on its parse guard, which reads the box's draft too, so it is never
  // weaker than the verdict. A real dialog has its hint row as the last rows
  // and findComposer is null there. Under the box only a numbered option
  // block is read (a picker claude draws under "❯ /x" is a question); its
  // other rows are the operator's statusline, never matched for a phrase.
  const composer = findComposer(rawLines);
  // Claude's prompt editor (vi / nano on /tmp/claude-prompt-*.md) off the
  // alternate screen: the file named on a row and the editor's chrome among the
  // last drawn rows (nano's key rows, vi's "~" filler / mode / file message),
  // no composer drawn. Read before anything else: the buffer being edited may
  // hold a ❯ prompt, a "⎿ Waiting…" tool row or a quoted dialog, none of them live.
  if (!composer && rawLines.slice(0, end).some((l) => PROMPT_EDITOR_RE.test(l)) && editorChromeRows(rawLines.slice(Math.max(0, end - 4), end))) {
    return { state: "blocked", blockReason: "Needs input", substatus: null };
  }
  const blk = optionBlock(rawLines);
  const listInComposer = !!composer && !!blk && blk.start > composer.top && blk.start < composer.bottom;
  const bottomDialog = listInComposer ? null : dialogOf();
  if (bottomDialog && dialogAtBottom(rawLines, bottomDialog)) return { state: "blocked", blockReason: "Needs input", substatus: null, dialog: bottomDialog };

  // ── Step 2: The input box ──
  // The composer is found by its structure (findComposer): the lowest ❯ row
  // with a rule within 2 rows above it and a rule below it. Without one (a
  // narrow or partial capture), the lowest ❯ row that is not a numbered
  // selection is the prompt, and the box is bounded by the rules around it.
  // The composer's box is the box when the list is in it, and when its ❯ row
  // is itself a numbered draft ("❯ 1. fix …"), which findBox never takes.
  const boxFromComposer = !!composer && (listInComposer || SELECTION_PROMPT_RE.test(rawLines[composer.prompt].trim()));
  const box = boxFromComposer ? { promptIdx: composer.prompt, top: composer.top, chromeFrom: composer.bottom + 1 } : findBox(rawLines, end);
  const promptIdx = box.promptIdx;
  const hasPrompt = promptIdx >= 0;
  // "tail": the last 15 drawn rows, used for the retry / blocked checks.
  const tail = rawLines.slice(Math.max(0, end - 15), end);
  const tailBase = end - tail.length;

  // "above": content rows above the prompt (or the bottom of the pane without
  // one), up to 20, where the turn's own indicators appear.
  // 20, not 8: newer Claude Code inserts content between the live spinner and
  // the composer — session survey, queued-message notices, todo-HUD lines — and
  // at 8 those pushed the spinner out of the window entirely, so a hard-working
  // agent read as at-prompt → done → idle (Yuda's OPTIMIZER screenshot,
  // 2026-07-23; fixture working-thinking-pushed-out). Stale-spinner false
  // positives stay guarded by the snap.stale + content-change gate in nextState.
  const above = [];
  const scanStart = hasPrompt ? promptIdx - 1 : rawLines.length - 1;
  for (let i = scanStart; i >= 0 && above.length < 20; i--) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (CHROME_RE.test(line) || isRuleRow(trimmed)) continue;
    if (AUTOCOMPLETE_RE.test(line)) continue;
    const isSelLine = /^❯\s+\d+\./.test(trimmed) || /^\d+\.\s/.test(trimmed);
    if (!isSelLine && CHROME_SOFT_RE.test(line)) continue;
    above.unshift(line);
  }

  // ── Step 3: The turn's indicators, strongest first ──
  // Strong indicators (an executing tool, an API retry) are real-time and
  // decide at once. Stale ones (a spinner row, which stays in the scrollback
  // when a turn is interrupted) are only remembered here and decide after every
  // live signal below — a live wait, a live banner or footer, a question —
  // has had its say (review 2026-12-24: an old "✻ Thinking… (9s)" above a live
  // wait read as the thinking row, and the stale settle turned it into done).
  // Every stale verdict carries `evidence`, the row it was read from: nextState
  // settles a working agent whose evidence and pane content stop moving at the
  // prompt (a spinner's timer and frame move every poll while the turn runs).

  // 3a. Tool executing: ⎿  Waiting… or ⎿  Running… (most specific).
  for (let i = above.length - 1; i >= 0; i--) {
    if (TOOL_WAITING_RE.test(above[i]) || TOOL_RUNNING_RE.test(above[i])) {
      return { state: "working", promptVisible: hasPrompt, stale: false, substatus: { type: "tool", tool: _findToolName(above, i) } };
    }
  }

  // 3b. API retry in progress ("Retrying in 3s · attempt 2/10"): the thinking
  // timer above it frequently freezes while the failing call blocks. Scanned in
  // the tail (the "⎿ Retrying…" line sits below the spinner, not in `above`).
  // A retry that accompanies a hard API error code (429/5xx/auth) is a real
  // block the user should see — step 6d claims it instead.
  if (tail.some((l) => RETRYING_RE.test(l)) && !hasApiError(tail)) {
    return { state: "working", promptVisible: hasPrompt, stale: false, substatus: { type: "retrying" } };
  }

  // 3c. The stale candidate (decided in step 5).
  let staleWorking = staleIndicator(above, hasPrompt);

  // 3d. No composer, and the ❯ row findBox settled on is not one closed by
  // rules on both sides (`loose`: an old prompt of the transcript): the turn's
  // own rows under it are the live turn — a tool executing decides at once, a
  // spinner row is the stale candidate, and a list above either is a reply
  // quoting one. A tool row with a parsed option block or a permission
  // phrase under it is waiting for that approval: the question decides (step 4).
  if (!composer && box.loose) {
    const below = [], at = [];
    for (let i = promptIdx + 1; i < end; i++) if (rawLines[i].trim()) { below.push(rawLines[i]); at.push(i); }
    for (let i = below.length - 1; i >= 0; i--) {
      if (TOOL_WAITING_RE.test(below[i]) || TOOL_RUNNING_RE.test(below[i])) {
        if ((blk && blk.start > at[i] && dialogOf()) || WAITING_INPUT_RE.test(below.slice(i + 1).join("\n"))) break;
        return { state: "working", promptVisible: hasPrompt, stale: false, substatus: { type: "tool", tool: _findToolName(below, i) } };
      }
    }
    if (!staleWorking) staleWorking = staleIndicator(below, hasPrompt);
  }

  // ── Step 4: A question claude is asking ──
  // 4a. Selection prompt (❯ 1. Option text) in the last 5 drawn rows.
  // A selection row in a list the input box encloses is a draft quoting a menu
  // — dialog.js listInInputBox, the verdict parseDialog drops it by, so the
  // card and the state agree. One above the prompt row is transcript (the
  // composer is gone while claude asks).
  const inDraft = (i) => !!blk && blk.inBox && i >= blk.start && i <= blk.end;
  const inComposer = (i) => !!composer && i > composer.top && i < composer.bottom;
  // A question sits under the turn's spinner row, never above it: a list or
  // a dialog phrase above the stale candidate's row is the reply quoting one.
  const spinnerAt = staleWorking ? rawLines.lastIndexOf(staleWorking.evidence) : -1;
  for (let i = Math.max(0, end - 5, spinnerAt + 1); i < end; i++) {
    const line = rawLines[i];
    if (SELECTION_PROMPT_RE.test(line.trim()) && !inDraft(i) && !inComposer(i) && !(hasPrompt && i < promptIdx)) {
      return { state: "blocked", blockReason: "Needs input", substatus: null, dialog: dialogOf() };
    }
  }
  // 4b. Permission / input dialogs — `dialog` is the parsed card (server/dialog.js),
  // null when the pane shows a shape the parser does not read (the card hands over).
  // Only what is still live: with a prompt line on screen, a dialog sits BELOW
  // it (the composer is gone while claude asks) — the same words above it are a
  // reply quoting them. Checked before the footer: a permission question over
  // claude's status footer ("· 2 shells · 1 local agent") is the question.
  // A draft the input box encloses (a menu quoted under the composer's row, the
  // hint row with it) is the box's text: only the rows under the box are read.
  const liveFrom = (i) => tail.slice(Math.max(0, Math.max(i, spinnerAt) + 1 - tailBase));
  const draftBox = hasPrompt && !!blk && blk.inBox && blk.start >= promptIdx && blk.end < box.chromeFrom;
  // The rows are read joined as one text too: a phrase wrapped at a narrow
  // pane ("Esc to" / "cancel") is still the phrase. With claude's composer
  // drawn, the rows under its closing rule are the operator's statusline —
  // arbitrary text, never read for a phrase — unless claude drew a picker
  // there (footerPicker: consecutively numbered rows, one marked ❯ — its
  // effort row and "Esc to cancel" hint then belong to the picker).
  const liveRows = composer ? (footerPicker(rawLines.slice(composer.bottom + 1, end)) ? rawLines.slice(composer.bottom + 1, end) : []) : hasPrompt ? liveFrom(draftBox ? box.chromeFrom - 1 : promptIdx) : liveFrom(tailBase - 1);
  if (WAITING_INPUT_RE.test(liveRows.join("\n")) || WAITING_INPUT_RE.test(liveRows.map((l) => l.trim()).join(" "))) {
    return { state: "blocked", blockReason: "Needs input", substatus: null, dialog: dialogOf() };
  }

  // ── Step 5: Background work, then the stale candidate ──
  // Each form is read only where claude draws it, as the complete row claude
  // draws (the same words in a reply are transcript):
  //   - the "Waiting for N background agents / dynamic workflows to finish"
  //     row and the "N shells / local agents still running" banner: the run of
  //     rows right above the box's top (liveRowsAboveBox — blanks, the session
  //     survey and Tip rows may sit between); a report printed under a wait row
  //     ends the run, so a finished wait left in the scrollback reads as over
  //     (prod 2026-10-28: a session read "working · agents" for 20 h);
  //   - the footer forms ("· 1 shell", "· 3 local agents", the "◯ task … N/M
  //     agents done" row) below the box's lower rule.
  // A background shell is NOT by itself "working": Claude Code shows the
  // "· N shells" chrome for as long as the shell lives, and a dev server left
  // in one keeps it there for days (a Mac agent read "working · 1 shell" at an
  // empty prompt for ten days). The count rides along: prompt visible and
  // nothing else going on → idle with the count as substatus; no prompt →
  // working.
  const live = liveRowsAboveBox(rawLines, box.top);
  let lastAsked = -1; // the operator's last prompt above the composer
  for (let i = promptIdx - 1; i >= 0 && hasPrompt; i--) if (/^❯/.test(rawLines[i].trim()) && !/^❯\s+\d+\./.test(rawLines[i].trim())) { lastAsked = i; break; }
  // a stale verdict carries that prompt row (`asked`, runtime-only): a
  // different one under a stale-settled done is a new turn (StateDetector)
  const asked = lastAsked >= 0 ? rawLines[lastAsked].trim() : null;
  if (live.wait >= 0) {
    // With the prompt visible the wait is stale like a thinking spinner:
    // nextState's content-change gate decides, so a static leftover never
    // flips idle→working (and the stale settle leaves `agents` alone).
    return { state: "working", promptVisible: hasPrompt, stale: hasPrompt, evidence: rawLines[live.wait], asked, substatus: { type: "agents" } };
  }
  let shellSub = null;
  const chromeFrom = Math.max(box.chromeFrom, end - 15);
  const footer = [];
  for (let i = chromeFrom; i < end; i++) footer.push(rawLines[i]);
  for (const i of live.banners) {
    const row = rawLines[i].trimEnd(); // the row as liveRowsAboveBox read it (a CR, trailing blanks)
    const sm = row.match(SHELL_RUNNING_RE);
    if (sm) shellSub = { type: "shell", count: parseInt(sm[1]) };
    const am = row.match(LOCAL_AGENT_RE);
    if (am) return { state: "working", substatus: { type: "agents", count: parseInt(am[1]) } };
  }
  for (let k = 0; k < footer.length; k++) {
    const line = footer[k];
    const sm = line.match(SHELL_CHROME_RE);
    // no `continue`: the chrome puts "· 1 shell  · 3 local agents" on ONE line
    if (sm) shellSub = { type: "shell", count: parseInt(sm[1]) };
    const am = line.match(LOCAL_AGENT_CHROME_RE);
    if (am) return { state: "working", substatus: { type: "agents", count: parseInt(am[1]) } };
    if (TASK_ROW_RE.test(line)) {
      // a narrow pane wraps the count onto an indented continuation row
      const next = footer[k + 1];
      const joined = next && /^\s+\S/.test(next) && !TASK_ROW_RE.test(next) ? line + " " + next.trim() : line;
      if (TASK_DONE_RE.test(joined)) return { state: "working", substatus: { type: "agents" } };
    }
  }

  if (staleWorking) return { ...staleWorking, asked };

  // ── Step 6: Other blocks ──
  // 6c. Prompt editor (vi / nano editing /tmp/claude-prompt-*.md) off the
  // alternate screen: the file name anywhere on a screen with no composer
  // drawn (nano names it on its top row, vi on its bottom rows; the prompt
  // being edited may hold a "❯" line). With claude's composer on screen the
  // name in a reply or in the box's draft is text.
  if (!composer && rawLines.slice(0, end).some((l) => PROMPT_EDITOR_RE.test(l))) {
    return { state: "blocked", blockReason: "Needs input", substatus: null };
  }

  // 6d. API error — a line that BEGINS with one of Claude Code's error messages,
  // or a retry banner whose head is a real error rather than the generic "API
  // error". Only below the operator's last prompt: one above a later "❯ try
  // again" was answered already.
  const apiErr = findApiError(lastAsked >= 0 ? liveFrom(lastAsked) : tail);
  if (apiErr !== null) {
    const blockReason = apiErrorReason(apiErr);
    return { state: "blocked", blockReason, substatus: null, ...(blockReason === "Usage limit" && usageWindowHead(apiErr) ? { usageWindow: usageWindowHead(apiErr) } : {}) };
  }

  // ── Step 7: Final state ──
  if (hasPrompt) {
    // Idle; a lingering background shell rides along as substatus.
    return { state: null, promptVisible: true, substatus: shellSub };
  }
  if (shellSub) {
    // A shell still running under claude is a turn in progress: this verdict
    // acks the outstanding raise in _setState like any other `working`.
    return { state: "working", substatus: shellSub };
  }
  return { state: "inconclusive", substatus: null };
}

// The stale working verdict read from `above`, or null: the LOWEST row that is
// a Propagating… / Compacting… row, a thinking row with a duration, a bare one,
// or any "<spinner> <description>… (" row — an older spinner left above a live
// one is transcript, and the live one is the evidence whose movement nextState
// watches.
// A stale verdict's spinner label: its evidence row without the spinner glyph
// and the "(…)" timer ("✢ Spelunking… (32s · …)" → "Spelunking…"); null for a
// wait row (the agents verdict's row names a count, not a turn).
// Two reads of one row across a resize (`now` this read's, `then` the
// settle's): the same text with every blank and a trailing ellipsis removed,
// or one a prefix of the other — a narrower pane wraps the prompt row (its
// first line is the start of the wide one) and cuts the spinner label short.
// A row gone from this read (null — scrolled off) is no evidence: it counts as
// the same row, so the rule holds while the row is off screen; a row the
// settle did not see (then null, now drawn) is another one.
function sameRowText(now, then) {
  if (now == null) return true;
  if (then == null) return false;
  const norm = (t) => String(t).replace(/\s+/g, "").replace(/(?:…|\.{3})+$/, "");
  const x = norm(now), y = norm(then);
  return x.startsWith(y) || y.startsWith(x);
}

// The spinner row's parenthesised timer, blanks removed ("(32s·1.8ktokens)"),
// or null: two settles on the same timer saw a screen that never ticked.
function staleTimer(evidence) {
  const m = typeof evidence === "string" && evidence.match(/\([^()]*\)/);
  return m ? m[0].replace(/\s+/g, "") : null;
}

export function staleLabel(snap) {
  if (!snap?.evidence || snap.substatus?.type === "agents") return null;
  return snap.evidence.trim().replace(/^\S+\s+/, "").replace(/\s*\(.*$/, "").trim() || null;
}

// A finished turn's row ("✻ Worked for 4s", "· done 6:01 PM" after it): a
// spinner-shaped row above it is history, or a reply's "* item…" bullet.
const TURN_DONE_ROW_RE = /^[✻✶✢✳✽] \p{Lu}\p{Ll}+ for \d+(?:\.\d+)?[smh](?: \d+[sm])*(?: · done \d{1,2}:\d{2}(?: [AP]M)?)?\s*$/u;
function staleIndicator(above, hasPrompt) {
  for (let i = above.length - 1; i >= 0; i--) {
    const line = above[i];
    if (TURN_DONE_ROW_RE.test(line.trim())) return null;
    const pm = line.match(PROPAGATING_RE);
    if (pm) {
      const info = pm[1];
      const durMatch = info.match(/^([\d]+[smh][\d\s·smh]*?)(?:\s*·|$)/);
      const tokMatch = info.match(/(?<![\d.])([\d.]{1,12}k?)\s{0,3}tokens?/);
      return {
        state: "working", promptVisible: hasPrompt, stale: true, evidence: line,
        substatus: { type: "streaming", duration: durationShape(durMatch?.[1]), tokens: tokMatch?.[1] || null },
      };
    }
    if (COMPACTING_RE.test(line)) {
      const durM = line.match(/\(([^()]+)\)/);
      return {
        state: "working", promptVisible: hasPrompt, stale: true, evidence: line,
        substatus: { type: "compacting", duration: durationShape(durM?.[1]?.split("·")[0]) },
      };
    }
    const m = thinkingRow(line);
    if (m) return { state: "working", promptVisible: hasPrompt, stale: true, evidence: line, substatus: { type: "thinking", duration: m.duration, tokens: m.tokens } };
    if (thinkingBare(line) || thinkingAny(line)) return { state: "working", promptVisible: hasPrompt, stale: true, evidence: line, substatus: { type: "thinking" } };
  }
  return null;
}

// The input box's rules: a row of ─ / ━ only, or one carrying a label
// ("──── refactor-auth ────…", the session's name on the top border).
const RULE_ROW_RE = /^[─━]+$/;
// "──── name ─": a run of dashes, the label between single spaces, one dash.
const NAMED_RULE_RE = /^[─━]{2,} \S(?:.*\S)? [─━]$/;
const RULE_CH = (c) => c === "─" || c === "━";
function isRuleRow(trimmed) {
  if (RULE_ROW_RE.test(trimmed)) return true;
  const n = trimmed.length;
  // A named session's border ends " <name> ─": one dash after the label.
  if (n >= 6 && RULE_CH(trimmed[0]) && RULE_CH(trimmed[1]) && RULE_CH(trimmed[n - 1]) && RULE_CH(trimmed[n - 2])) return true;
  return NAMED_RULE_RE.test(trimmed);
}
const PROMPT_ROW = (t) => t.startsWith("❯") && !/^❯\s+\d+\./.test(t);
// The composer row inside the box: claude's ❯, or "!" in its bash mode.
const COMPOSER_ROW = (t) => PROMPT_ROW(t) || t === "!" || /^!\s/.test(t);

// The input box: { promptIdx, top, chromeFrom }.
//   promptIdx  — the composer's ❯ row: the LOWEST ❯ row (not a numbered
//                selection), or "!" row at column 0 (bash mode; never above
//                a ❯ row under a rule whose lower rule is not drawn), within the last 60 drawn
//                rows with a rule row within
//                2 rows above it and a rule row below it (within 30 rows — a
//                multi-line draft); a ❯ row under the box (the footer's task
//                list takes the mark) or above it (an old prompt in the
//                transcript) is not the composer. A ❯ row under a rule with
//                no rule below it (the live box, its lower rule not drawn; not
//                a footer task row) ends the search. No such row: the lowest ❯
//                row anywhere, else -1.
//   top        — the box's top: the upper rule; without a composer, the
//                bottom-most rule below the prompt, else the prompt (or a rule
//                within 2 rows above it); with no prompt, the bottom-most rule
//                in the last 15 drawn rows, else `end`.
//   chromeFrom — the first footer row: the one under the lower rule; with a
//                prompt, an upper rule and no rule under it, the first
//                footer-shaped row under the prompt (statusline / mode line /
//                task row — a draft's continuation rows are not footer), else
//                `end`; with a prompt and
//                no rule at all, `end` (a draft's continuation rows are not
//                footer); with no prompt, the row under the bottom-most rule,
//                else the start of the 15-row tail.
// A row of claude's footer (statusline, mode line): what a box with no lower
// rule reads as chrome — a draft's continuation row is not one.
const FOOTER_ROW_RE = /\bctx \[|\s\|\s|⏵⏵|⏸|shift\+tab|bypass permissions|(?:auto|plan) mode on|accept edits on/;
function findBox(rawLines, end) {
  let openBox = false; // a ❯ row under a rule with no rule below it: the live box, lower rule not drawn
  for (let i = end - 1; i >= Math.max(0, end - 60); i--) {
    const t = rawLines[i].trim();
    if (!COMPOSER_ROW(t)) continue;
    const bang = !PROMPT_ROW(t);
    // a "!" row is the composer only at column 0 and only below any open box
    if (bang && (openBox || !rawLines[i].startsWith("!"))) continue;
    let top = -1;
    for (let j = i - 1; j >= Math.max(0, i - 2); j--) if (isRuleRow(rawLines[j].trim())) { top = j; break; }
    if (top < 0) continue;
    for (let j = i + 1; j < Math.min(end, i + 31); j++) {
      if (isRuleRow(rawLines[j].trim())) return { promptIdx: i, top, chromeFrom: j + 1 };
    }
    if (!bang) {
      // the live box with its lower rule not drawn: a ❯ row higher up is an
      // old prompt in the transcript. The footer's task row ("❯ ◯ review …")
      // under a closed box takes the mark too; that one is no box.
      if (!TASK_ROW_RE.test(rawLines[i])) break;
      openBox = true;
    }
  }
  let promptIdx = -1;
  for (let i = end - 1; i >= 0; i--) {
    const t = rawLines[i].trim();
    if (PROMPT_ROW(t)) { promptIdx = i; break; }
    // bash mode's "!" row at column 0 right under a rule, its lower rule not drawn
    if (COMPOSER_ROW(t) && rawLines[i].startsWith("!") && i > 0 && isRuleRow(rawLines[i - 1].trim())) { promptIdx = i; break; }
  }
  let lastRule = -1;
  for (let i = end - 1; i >= Math.max(0, end - 15); i--) if (isRuleRow(rawLines[i].trim())) { lastRule = i; break; }
  if (promptIdx >= 0) {
    if (lastRule > promptIdx) return { promptIdx, top: lastRule, chromeFrom: lastRule + 1, loose: true };
    let top = promptIdx;
    for (let j = promptIdx - 1; j >= Math.max(0, promptIdx - 2); j--) if (isRuleRow(rawLines[j].trim())) { top = j; break; }
    let chromeFrom = end;
    if (top < promptIdx) for (let j = promptIdx + 1; j < end; j++) if (FOOTER_ROW_RE.test(rawLines[j]) || TASK_ROW_RE.test(rawLines[j])) { chromeFrom = j; break; }
    return { promptIdx, top, chromeFrom, loose: true };
  }
  if (lastRule >= 0) return { promptIdx, top: lastRule, chromeFrom: lastRule + 1 };
  return { promptIdx, top: end, chromeFrom: Math.max(0, end - 15) };
}

// The rows claude draws right above its input box while background work runs:
// { wait, banners } — the index of the lowest "Waiting for N … to finish" row
// (-1 = none) and the indices of the "N shells / local agents still running"
// rows. Read upwards from the box's top (above the rest of a wrapped top
// border) over at most 24 rows; blank rows, the
// session survey pair, Tip rows, an "[Image #N]" attachment row directly above
// the box, the todo list (shapes below) and the queued-message notice pair
// ("● Next task queued: …" / "⎿ waiting for the current turn to finish") are
// skipped, the first other row ends the run.
const SURVEY_Q_RE = /^[●⏺]\s+How is Claude doing this session\?(?: \(optional\))?$/;
const SURVEY_A_RE = /^\s{0,4}1: Bad\s+2: Fine\s+3: Good\s+0: Dismiss$/;
const TIP_ROW_RE = /^\s{0,4}(?:⎿\s+)?Tip: /;
const IMAGE_ROW_RE = /^\s{0,4}(?:\[Image #\d{1,3}\]\s*){1,9}(?:\([^()]*\))?$/; // pasted images over the box
// claude's todo list, in the two shapes it draws: rows at column 0
// ("☐ task", text at column 2), or a block led by "  ⎿  ◼ task" whose
// following rows sit at indent 5 ("     ◻ task", text at column 7, or the
// "     … +4 pending, 2 completed" tail) with at most one blank row among them.
// A long task wraps onto rows indented to its text column (7 or 8 in the block).
const TODO_GLYPH = "[☐☒◻◼✔✓□■]";
const TODO_COL0_RE = new RegExp(`^${TODO_GLYPH}\\s`);
const TODO_LEAD_RE = new RegExp(`^ {2}⎿ {2}${TODO_GLYPH}\\s`);
const TODO_SUB_RE = new RegExp(`^ {5}(?:${TODO_GLYPH}\\s|… \\+\\d+ )`); // a task, or "… +4 pending, 2 completed"
const QUEUED_Q_RE = /^[●⏺]\s+Next task queued: /;
const QUEUED_A_RE = /^\s{0,4}⎿\s+waiting for the current turn to finish$/;
const indentOf = (l) => l.length - l.trimStart().length;
function liveRowsAboveBox(rawLines, top) {
  const out = { wait: -1, banners: [] };
  // read bottom-up, so a row that only claude's todo list explains waits for
  // the row above to confirm it: `wrap` = continuation rows at that indent,
  // confirmed only by the todo row directly above them; `lead` = indent-5 todo
  // rows, confirmed only by the "⎿" row that opens their block
  let need = null;
  let seen = false; // any row read yet: an [Image #N] row counts only directly above the box
  // a top border wider than the pane wraps: its other segment is the row above
  // (the first segment may carry the session's label)
  while (top > 0 && isRuleRow(rawLines[top - 1].trim())) top--;
  for (let i = top - 1; i >= Math.max(0, top - 24); i--) {
    const line = rawLines[i].trimEnd();
    if (TODO_COL0_RE.test(line)) { if (need && !(need.wrap === 2)) break; need = null; seen = true; continue; }
    if (TODO_LEAD_RE.test(line)) { if (need && need.wrap === 2) break; need = null; seen = true; continue; }
    if (TODO_SUB_RE.test(line)) { if (need && need.wrap === 2) break; need = { lead: true }; seen = true; continue; }
    if (need) {
      const ind = line.trim() ? indentOf(line) : -1;
      if (need.lead ? ind === 7 || ind === 8 : ind === need.wrap) continue;
      if (need.lead && ind < 0 && !need.blank) { need.blank = true; continue; } // one blank row inside the block
      break;
    }
    if (!line.trim()) continue;
    if (!seen && IMAGE_ROW_RE.test(line)) continue;
    seen = true;
    if (SURVEY_Q_RE.test(line) || SURVEY_A_RE.test(line) || TIP_ROW_RE.test(line)) continue;
    if (QUEUED_A_RE.test(line) && i > 0 && QUEUED_Q_RE.test(rawLines[i - 1].trim() ? rawLines[i - 1].trimEnd() : "")) { i--; continue; }
    if (BACKGROUND_AGENTS_RE.test(line)) { if (out.wait < 0) out.wait = i; continue; }
    if (SHELL_RUNNING_RE.test(line) || LOCAL_AGENT_RE.test(line)) { out.banners.push(i); continue; }
    if ([2, 7, 8].includes(indentOf(line))) { need = { wrap: indentOf(line) }; continue; }
    break;
  }
  return out;
}

function _findToolName(lines, fromIdx) {
  for (let j = fromIdx - 1; j >= 0; j--) {
    const m = lines[j].match(TOOL_CALL_RE) || lines[j].match(TOOL_CALL_INDENT_RE);
    if (m) return m[1];
  }
  return null;
}


/**
 * Pure transition reducer. Given the current machine state + counters (`m`) and
 * one poll's inputs, mutate the counters and return a decision:
 *   - { state, blockReason?, substatus?, settledFromStale? } → change to `state`
 *   - { substatus }                       → keep state, refresh substatus only
 *   - { blockReason }                     → stay blocked, the reason changed
 *   - null                                → no change
 *
 * Kept side-effect-free (only mutates the passed-in `m`) so it can be unit-tested
 * without tmux. The class wrapper applies decisions via _setState.
 *
 * `m` fields: current, blockReason, substatus, notWorking, inconclusive, blockedHits,
 *             shellHits, reasonHits + pendingReason (a new block reason seen in a row),
 *             staleEvidence (the last stale indicator's row seen at the prompt),
 *             staleStreak (polls in a row it has not moved while working),
 *             settleThreshold (default 8), staleSettleThreshold (STALE_SETTLE_POLLS),
 *             inconclusiveThreshold (2).
 * inputs: cmd, snap (from detectState), contentChanged, canTransition.
 */
// Polls (one a second) an unmoving stale indicator holds `working` at the prompt.
export const STALE_SETTLE_POLLS = 120;
export function nextState(m, { cmd, snap, contentChanged, canTransition, agent }) {
  const settleThreshold = m.settleThreshold ?? 8;
  const inconclusiveThreshold = m.inconclusiveThreshold ?? 2;
  const staleSettleThreshold = m.staleSettleThreshold ?? STALE_SETTLE_POLLS;
  // `agent` (cursor backend): the caller has already decided whether the agent
  // process holds the pane — its pane command (`node` on macOS) proves nothing.
  const isAgent = typeof agent === "boolean" ? agent : AGENT_PROCESS_RE.test(cmd);
  const isShell = SHELL_RE.test(cmd);
  const current = m.current;
  // A reason refresh counts only consecutive agent, main-screen blocked reads —
  // a shell / non-agent / alt-screen tick in between starts it over.
  if (!(isAgent && !snap?.altScreen && snap?.state === "blocked")) { m.reasonHits = 0; m.pendingReason = null; }
  // The stale streak (an unmoving stale indicator at the prompt, below) and the
  // prompt debounce (notWorking) are separate counters. The streak survives
  // only consecutive agent, main-screen, stale-at-prompt working reads; every
  // other read starts it over.
  if (!(isAgent && !isShell && !snap?.altScreen && snap?.state === "working" && snap.stale && snap.promptVisible)) m.staleStreak = 0;

  // ── Shell foreground ──
  if (isShell) {
    m.notWorking = 0;
    // A shell in the alternate screen means the user opened a TUI (less, vim,
    // htop) from the shell — that's not "Claude exited", so don't mark done.
    if (snap.altScreen) { m.shellHits = 0; return null; }
    // Claude exited back to the shell. Require TWO consecutive shell reads before
    // declaring done: mid-run, a tool spawn can momentarily surface a shell as
    // pane_current_command, which previously caused a transient working→done→idle
    // flip before the agent bounced back to working.
    if (current === "working" || current === "blocked") {
      m.shellHits++;
      if (m.shellHits >= 2 && canTransition) { m.shellHits = 0; return { state: "done" }; }
      return null;
    }
    m.shellHits = 0;
    return null;
  }
  m.shellHits = 0;

  // ── Non-agent foreground (vim/python/less as a tool, or user-opened) ──
  if (!isAgent) {
    m.notWorking = 0;
    // If we were blocked, the block is stale now that a different process holds
    // the pane (user acted) — resolve it instead of freezing in "blocked".
    if (current === "blocked" && canTransition) {
      m.blockedHits = 0;
      return { state: m.blockReason === "Needs input" ? "idle" : "done" };
    }
    return null;
  }

  // ── Agent foreground ──
  // Agent pane in a full-screen editor (Claude's integrated prompt editor, or an
  // Edit-spawned vim): pane_current_command is still the agent but the pane is in
  // the alternate screen. detectState can only return working/blocked from the
  // buffer here, but the agent isn't producing output and isn't awaiting a
  // Claude-level decision — the human is editing. Settle to idle rather than
  // showing a misleading working/blocked. (Guarded by test-state-machine's
  // "agent pane in editor alt-screen" cases.)
  if (snap.altScreen) {
    m.notWorking = 0; m.inconclusive = 0; m.blockedHits = 0;
    if (current !== "idle" && canTransition) return { state: "idle" };
    return null;
  }
  // A screen the backend's reader does not know (cursor): hold whatever we
  // had — never guess working from it the way an inconclusive claude pane does.
  if (snap.state === "unknown") { m.notWorking = 0; m.inconclusive = 0; m.blockedHits = 0; return null; }
  if (snap.state === "working") {
    // Stale-indicator guard: a thinking/streaming/compacting spinner can linger
    // above the prompt after a turn ends. Only those (snap.stale) need movement
    // before idle→working: the pane content changed, or the stale row itself
    // (`evidence` — a spinner's timer and frame) differs from the one seen on
    // the previous poll (the first sighting is only remembered). Strong
    // indicators (executing tool, background agents/shells) are real-time —
    // trusted immediately.
    if (snap.stale && snap.promptVisible && current !== "working") {
      const moved = contentChanged || (m.staleEvidence != null && snap.evidence != null && snap.evidence !== m.staleEvidence);
      m.staleEvidence = snap.evidence ?? null;
      if (!moved) return null;
    }
    m.inconclusive = 0; m.blockedHits = 0;
    // A stale indicator at the prompt holds `working` only while it moves.
    // staleSettleThreshold polls in a row with neither the row nor the content
    // moving is a leftover — settle to done, marked settledFromStale (the
    // detector's one-raise rule, StateDetector._setState). The first such snap
    // counts as moving. A "Waiting for N background agents" line (substatus
    // agents) never animates and holds while the agents run; detectState ends
    // it once the row is no longer right above the box.
    if (snap.stale && snap.promptVisible && current === "working" && snap.substatus?.type !== "agents") {
      const moved = contentChanged || m.staleEvidence == null || snap.evidence == null || snap.evidence !== m.staleEvidence;
      m.staleEvidence = snap.evidence ?? null;
      m.notWorking = 0;
      if (moved) { m.staleStreak = 0; return { substatus: snap.substatus }; }
      m.staleStreak = (m.staleStreak || 0) + 1;
      if (m.staleStreak >= staleSettleThreshold && canTransition) { m.staleStreak = 0; return { state: "done", substatus: null, settledFromStale: true }; }
      return { substatus: snap.substatus };
    }
    m.notWorking = 0;
    m.staleEvidence = snap.stale && snap.promptVisible ? snap.evidence ?? null : null;
    if (current !== "working") {
      return canTransition ? { state: "working", substatus: snap.substatus } : null;
    }
    return { substatus: snap.substatus };
  }
  m.staleEvidence = null;

  if (snap.state === "blocked") {
    m.notWorking = 0; m.inconclusive = 0;
    // Hysteresis: require 2 consecutive blocked snaps before latching, so a single
    // transient frame (e.g. a momentarily selection-looking line) can't flip us.
    m.blockedHits++;
    if (current !== "blocked" && m.blockedHits >= 2 && canTransition) {
      return { state: "blocked", blockReason: snap.blockReason };
    }
    // Still blocked, for another reason now (a usage limit, then the model
    // went away): the card says what to do NOW. Same 2-snap hysteresis.
    if (current === "blocked" && snap.blockReason && snap.blockReason !== m.blockReason) {
      m.reasonHits = m.pendingReason === snap.blockReason ? (m.reasonHits || 0) + 1 : 1;
      m.pendingReason = snap.blockReason;
      if (m.reasonHits >= 2) { m.reasonHits = 0; m.pendingReason = null; return { blockReason: snap.blockReason }; }
    } else { m.reasonHits = 0; m.pendingReason = null; }
    return null;
  }
  m.blockedHits = 0;

  if (snap.state === "inconclusive") {
    m.notWorking = 0;
    m.inconclusive++;
    if (current === "idle" && m.inconclusive >= inconclusiveThreshold && canTransition) {
      return { state: "working" };
    }
    return null;
  }

  // At prompt (snap.state === null)
  m.inconclusive = 0;
  if (current === "working") {
    if (contentChanged) { m.notWorking = 0; return null; }
    m.notWorking++;
    if (m.notWorking >= settleThreshold && canTransition) { return { state: "done", substatus: snap.substatus }; }
    return null;
  }
  if (current === "blocked" && canTransition) {
    return { state: m.blockReason === "Needs input" ? "idle" : "done", substatus: snap.substatus };
  }
  // Idle/done at the prompt: an at-prompt snap can still carry a background
  // substatus (a shell left running — detectState step 4b/6). Keep the state
  // and refresh only the substatus, and only when it actually changed, so a
  // quiet pane produces no decision at all.
  if (current === "idle" || current === "done") {
    const want = snap.substatus || null;
    const have = m.substatus || null;
    if ((want?.type ?? null) !== (have?.type ?? null) || (want?.count ?? null) !== (have?.count ?? null)) {
      return { substatus: want };
    }
  }
  return null;
}

// One more "needs me" event for `session`: attentionRev++ (ackRev untouched),
// attentionAt = now. `persist` (optional) is the caller's save hook — the
// detector never touches the store itself. Shared by the detector and the
// manual state PATCH so both paths count the same way.
export function raiseAttention(session, persist, state) {
  session.attentionRev = (Number.isInteger(session.attentionRev) ? session.attentionRev : 0) + 1;
  session.attentionAt = new Date().toISOString();
  if (state) session.attentionState = state; // the state that raised — see _setState's first-verdict rule
  if (typeof persist === "function") persist(session);
}
export const needsAttention = (s) => (s.attentionRev || 0) > (s.ackRev || 0);

// A new turn is an answer. Entering `working` while attention is outstanding
// acks it (ackRev = attentionRev, ackAt = now): the operator replied from
// somewhere — the dashboard, the pane, or a channel Hadron cannot see (claude's
// remote / phone app: prod 2026-10-08, agents driven from the phone stayed
// "needs me" for days). The next done/blocked raises again. Shared by the
// detector and the manual state PATCH, like raiseAttention.
export function ackByTurn(session, persist) {
  if (!needsAttention(session)) return false;
  session.ackRev = session.attentionRev;
  session.ackAt = new Date().toISOString();
  if (typeof persist === "function") persist(session);
  return true;
}

// Which agent program the pane itself runs: the pane's process or one of its
// direct children (what the operator typed at the pane's shell) — "claude",
// "cursor" (cursor-agent, Grok Build), "pi", "codex", or null (none of them, or two
// different ones). Never deeper: a cursor-agent that claude's Bash tool runs
// is claude's grandchild and says nothing about the pane. Pure (unit-tested).
export const CLAUDE_ARGS_RE = /^(?:\S*\/)?claude(?:\.exe)?(?:\s|$)|^(?:\S*\/)?(?:node|bun)(?:\s+-\S+)*\s+\S*@anthropic-ai\/claude-code\/cli\.js(?:\s|$)/;
export function paneProgram(psOut, panePid) {
  const rows = [];
  for (const line of String(psOut || "").split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (m && (m[1] === String(panePid) || m[2] === String(panePid))) rows.push(m[3]);
  }
  const found = new Set();
  for (const a of rows) {
    if (CURSOR_ARGS_RE.test(a)) found.add("cursor");
    else if (PI_ARGS_RE.test(a)) found.add("pi");
    else if (CODEX_ARGS_RE.test(a)) found.add("codex");
    else if (CLAUDE_ARGS_RE.test(a)) found.add("claude");
  }
  return found.size === 1 ? [...found][0] : null;
}
// A session with a split or a second window is never followed: the active pane
// may be a side pane (cursor-agent tried next to the claude conversation). That
// answer is not cached (undefined: asked again next poll — one display-message,
// no ps): the split may close with the same command name in the agent's pane.
async function paneProgramLookup(paneTarget) {
  const [pid, panes, windows] = (await tmuxAsync(["display-message", "-p", "-t", paneTarget, "#{pane_pid} #{window_panes} #{session_windows}"], { timeout: 2000 })).trim().split(" ");
  if (!/^\d+$/.test(pid || "")) return undefined;
  if (panes !== "1" || windows !== "1") return undefined;
  const table = await psTable();
  return table === null ? undefined : paneProgram(table, pid);
}
// The same answer for a caller outside the detector (autostart of a kind-less launcher).
export const paneProgramOf = (paneTarget) => paneProgramLookup(paneTarget);
// Polls in a row the pane must show another backend's program before the
// agent follows it (one odd tick of the pane command is not a switch).
export const BACKEND_FOLLOW_POLLS = 3;

// Is a cursor-agent process under the pane? true / false, or null when it
// could not be asked (tmux or ps failed) — the caller keeps its last answer.
async function cursorLookup(paneTarget, argsRe = CURSOR_ARGS_RE) {
  const pid = (await tmuxAsync(["display-message", "-p", "-t", paneTarget, "#{pane_pid}"], { timeout: 2000 })).trim();
  if (!/^\d+$/.test(pid)) return null;
  const table = await psTable();
  return table === null ? null : cursorUnderPid(table, pid, 3, argsRe);
}

// The hash _pollOnce compares between polls: the last 20 DRAWN rows (blank
// rows under the content dropped — a pane not yet full would otherwise hash
// only its empty bottom and never move).
export function contentHashOf(rawLines) {
  let end = rawLines.length;
  while (end > 0 && !String(rawLines[end - 1] ?? "").trim()) end--;
  const sample = rawLines.slice(Math.max(0, end - 20), end).join("\n");
  let h = 0;
  for (let i = 0; i < sample.length; i++) h = ((h << 5) - h + sample.charCodeAt(i)) | 0;
  return h;
}

// Agents whose detector has decided a state since this server booted (the boot
// rule in _setState applies to the first one only).
const bootVerdicts = new Set();

export class StateDetector {
  constructor(tmuxSessionName, session, { poll = true, staleSettleThreshold } = {}) {
    this.tmuxName = tmuxSessionName;
    this.session = session;
    this.disposed = false;

    this.stateEnteredAt = Date.now();
    this.minStateDuration = 1000;

    // Debounce: require N consecutive polls with prompt visible + no content change to leave "working"
    this.notWorkingCount = 0;
    this.settleThreshold = 8;

    // Debounce: require N consecutive inconclusive polls before idle → working
    this.inconclusiveCount = 0;
    this.inconclusiveThreshold = 2;

    // Polls an unmoving stale indicator holds `working` at the prompt (see
    // nextState); HADRON_STALE_SETTLE_POLLS shortens it in tests.
    this.staleSettleThreshold = staleSettleThreshold ?? (Number(process.env.HADRON_STALE_SETTLE_POLLS) || STALE_SETTLE_POLLS);
    this.staleStreak = 0;
    // The current done was settled from a stale indicator (see _setState's
    // one-raise rule) and the row it was settled on; the last snap's stale row.
    this.settledFromStale = false;
    this.settledEvidence = null;
    this.lastStaleEvidence = null;
    // what the settle saw: the operator's last prompt row and the spinner's
    // label ("Spelunking…") — another one later is a new turn — and the
    // clean prompt reads in a row since (two end the rule)
    this.settledAsked = null;
    this.settledLabel = null;
    this.cleanReads = 0;

    // Hysteresis counters (see nextState): consecutive blocked snaps before
    // latching "blocked", and consecutive shell-foreground reads before "done".
    this.blockedCount = 0;
    this.shellDoneCount = 0;

    // Content change detection: hash of last pane content
    this.lastContentHash = null;

    // Pane target is the stable *session name*. Every per-pane tmux call in
    // _poll targets it directly (and the batched list is keyed by it) and lets
    // tmux resolve the session's current pane itself, inside that one call. We deliberately do NOT cache a %N pane id (nor resolve one
    // and thread it across calls): tmux recycles %N ids after a pane dies, so a
    // stale id can silently start pointing at a *different* agent's pane after a
    // tmux-server restart / session recreation — scrambling state across boxes (a
    // monitor built at boot polling a pane recreated hours later). Never handing a
    // %N id from one tmux invocation to the next is what makes foreign-pane
    // aliasing impossible; a bare `-t <session>` is also base-index-immune (no
    // window.pane numeric index involved). Hadron agent sessions are single-pane,
    // so "the session's active pane" is unambiguously the agent's pane.
    this.paneTarget = this.tmuxName;

    // Polls are async (tmuxAsync) so a slow or wedged tmux never stalls the
    // event loop; at most one poll per detector is in flight — a tick that
    // arrives while the previous poll is still waiting on tmux is skipped, so a
    // stuck pane costs itself, not a growing pile of spawns.
    this.polling = false;

    // capture-pane backoff state (see QUIET_AFTER_POLLS): consecutive captures
    // with unchanged content, ticks since the last capture, last seen command.
    this.quietPolls = 0;
    this.sinceCapture = 0;
    this.lastCmd = undefined;
    this.lastTitle = undefined;

    // Skip first 3 polls (3s — let Claude start up)
    this.skipCount = 3;

    // Ticks come from the module-wide interval (one for all detectors, so the
    // pane probe is batched). Tests pass { poll: false } and drive _poll().
    this.polls = poll;
    if (poll) registerDetector(this);
  }

  // Back to full-rate capture on the next tick. Called on input to the pane
  // (message delivery, terminal keystrokes) and manual state changes — the
  // moments a quiet pane is most likely to stop being quiet. `input` (the
  // default — every caller in index.js delivers input to the agent) also ends
  // the stale-settle one-raise rule: what follows is the operator's new turn.
  // The detector's own wakes (foreground / title change) and the routes where
  // nothing reached the pane (a refused dialog answer, a handoff that only
  // queued) pass input: false. Any keystroke counts as input — an arrow key in
  // the terminal ends the rule too, which is acceptable: the operator was there.
  wake({ input = true } = {}) {
    this.quietPolls = 0;
    this.sinceCapture = CAPTURE_BACKOFF_POLLS;
    if (input) this.settledFromStale = false;
  }

  // A done the detector settled from a stale indicator whose row is still the
  // one on screen: the turn may be running under a frozen spinner, so
  // index.js's handoff and idle-only outbox entries treat it as not settled.
  // Runtime-only, never on the wire.
  get staleSettledOnScreen() {
    return this.session.state === "done" && this.settledFromStale && this.settledEvidence != null && this.lastStaleEvidence === this.settledEvidence;
  }

  // Returns a promise (tests drive it directly with `await det._poll()`); the
  // timer ignores the result. Every await is followed by a disposed check so a
  // detector disposed mid-poll never touches its session again.
  async _poll() {
    if (this.disposed || this.polling) return;
    this.polling = true;
    try {
      if (this.session._manualOverrideUntil && Date.now() < this.session._manualOverrideUntil) return;
      await this._pollOnce();
    } catch (e) {
      // Every tmux failure is handled inside _pollOnce; anything reaching here
      // is a programming error that would otherwise silently retire detection
      // for this agent (silent-failure rule: warn once per agent, keep polling).
      warnOnce(`poll-error:${this.session.id}`, `[state] poll failed for agent ${this.session.id}: ${e && e.message}`);
    } finally {
      this.polling = false;
    }
  }

  async _pollOnce() {
    // ONE batched read for every agent (probePanes): tmux resolves each
    // session's active pane inside that one call. No pane id is read back or
    // reused, so nothing can alias a foreign pane (see the paneTarget note in
    // the constructor). altScreen + cmd come from one line, so they always
    // describe the same instant; the path comes from its own line.
    let panes;
    try {
      panes = await probePanes();
    } catch {
      return;
    }
    if (this.disposed) return;
    const pane = panes.get(this.paneTarget);
    if (!pane || pane.ambiguous) {
      this.session.contextPct = null;   // no pane, no meter (the transcript's number stands)
      // No detection and no resume checkpoint for this agent until it comes
      // back: silent-failure rule — say so once per agent. (A session that is
      // simply gone used to be a silently failed display-message.)
      warnOnce(`pane-missing:${this.session.id}`, pane
        ? `[state] agent ${this.session.id}: more than one tmux session parses as ${this.paneTarget} — state detection suspended for it (a foreign session name containing "|"?)`
        : `[state] agent ${this.session.id}: tmux session ${this.paneTarget} is not on the server — state detection and resume tracking are idle until it exists`);
      return;
    }
    const { altScreen, cmd, path: panePath, title } = pane;

    // Runtime-checkpoint piggyback (resume.js): the tracker just needs the
    // pane's foreground command each poll (every tick, backoff or not). Never
    // let it break detection.
    if (this.onCmd) try { this.onCmd(cmd); } catch {}
    await this._followBackend(cmd);
    if (this.disposed) return;

    // No await between the disposed check above and this write.
    if (panePath && panePath !== this.session.cwd) {
      this.session.cwd = panePath;
    }

    // A foreground change (claude launched / exited, an editor opened) is the
    // cheapest "something happened" signal there is — it costs nothing extra
    // and ends any backoff at once.
    if (cmd !== this.lastCmd) {
      this.lastCmd = cmd;
      this.wake({ input: false });
    }
    // So is a title change (read for cursor and codex agents only): Grok's
    // "Action required" / codex's "[ ! ] Action Required" can come up over a
    // screen the quiet backoff is not capturing. The spinner frame and codex's
    // blink ("[ ! ]" ↔ "[ . ]") are left out: they turn every tick while a dialog waits.
    const titleKey = title === undefined || (this.session.backend !== "cursor" && this.session.backend !== "codex") ? undefined : title.replace(/[\u2801-\u28ff]/g, "").replace(/^\[\s*\.\s*\]/, "[ ! ]");
    if (titleKey !== undefined && titleKey !== this.lastTitle) {
      if (this.lastTitle !== undefined) this.wake({ input: false });
      this.lastTitle = titleKey;
    }
    if (this.skipCount === 0 && this.session.state !== "working" && this.quietPolls >= QUIET_AFTER_POLLS) {
      if (++this.sinceCapture < CAPTURE_BACKOFF_POLLS) return;   // quiet pane: skip this capture
    }
    this.sinceCapture = 0;

    let rawLines;
    try {
      const raw = await tmuxAsync(["capture-pane", "-t", this.paneTarget, "-p"], { timeout: 2000 });
      rawLines = raw.split("\n");
    } catch {
      return;
    }
    if (this.disposed) return;
    // After the cursor process check (its own disposed check follows it) the
    // rest of the poll is synchronous, so a detector disposed mid-poll never
    // writes to its session.

    // Context meter (runtime-only, never persisted — saveAgent allowlists what
    // goes to disk): claude's own percentage while the pane shows it, else null
    // and the session list falls back to the transcript's usage. A pane that is
    // not running an agent has no meter, whatever its text says.
    // While a tool child (bash, python3) is the foreground command of a working
    // agent the last reading stands — the meter is still on screen behind it
    // and the badge must not flip between sources every capture.
    const isPi = this.session.backend === "pi";
    const isCodex = this.session.backend === "codex";
    const isCursor = isPi || isCodex || this.session.backend === "cursor";   // a screen-read backend
    const agentUp = isCursor ? await this._cursorProcess(cmd) : AGENT_PROCESS_RE.test(cmd);
    if (this.disposed) return;
    let snapNow = isPi ? detectPiState(rawLines, { altScreen }) : isCodex ? detectCodexState(rawLines, { title: agentUp ? title : undefined }) : isCursor ? detectCursorState(rawLines, { altScreen, title: agentUp ? title : undefined }) : detectState(rawLines, { altScreen });
    if (isCursor && !isPi && !isCodex && agentUp && title !== undefined) {
      // A blinking "Action required" over a dialog the screen reader cannot
      // parse: the off frame is still that approval (cursor-state.js grokTitleHold).
      const h = grokTitleHold(this.grokTitleMemo, title, Date.now());
      this.grokTitleMemo = h.memo;
      if (h.held && grokHoldApplies(snapNow)) snapNow = detectCursorState(rawLines, { altScreen, title: h.held });
      // The screen reads the turn or the prompt by itself: the approval was
      // answered — the tool now running carries the very title the memory holds.
      else if (!snapNow.signal && (snapNow.state === null || snapNow.state === "working") && !snapNow.altScreen) this.grokTitleMemo = null;
    }
    if (agentUp) this.session.contextPct = isCursor ? snapNow.footer?.contextPct ?? null : contextFromPane(rawLines)?.pct ?? null;
    else if (this.session.state !== "working") this.session.contextPct = null;
    if (isCursor) this._cursorScreen(agentUp, snapNow);
    if (isPi) snapNow = this._piEvents(agentUp, snapNow);

    if (this.skipCount > 0) {
      this.skipCount--;
      if (this.skipCount === 0) {
        this._applySnap(cmd, snapNow, false, isCursor ? agentUp : undefined);
      }
      return;
    }

    // Content change detection: if pane content changed, agent is likely active
    const contentHash = contentHashOf(rawLines);
    const contentChanged = this.lastContentHash !== null && this.lastContentHash !== contentHash;
    this.lastContentHash = contentHash;
    this.quietPolls = contentChanged ? 0 : this.quietPolls + 1;

    this._applySnap(cmd, snapNow, contentChanged, isCursor ? agentUp : undefined);
  }

  // The operator quit the agent's program and started another backend's in
  // the pane (claude → cursor-agent, Pi → claude…): after BACKEND_FOLLOW_POLLS
  // polls showing it, onBackendSeen(program) — index.js moves the record to
  // that backend and restarts this monitor. The process table is read once per
  // pane-command change, and only when the command is not the expected one.
  async _followBackend(cmd) {
    const c = String(cmd || "").trim();
    const cur = this.session.backend || "claude";
    const expected = isScreenBackend(cur) ? SCREEN_BACKENDS[cur].cmdRe.test(c) : /^(claude(\.exe)?|\d+\.\d+\.\d+)$/i.test(c);
    if (!c || isShellCmd(c) || expected || !this.onBackendSeen) { this._follow = null; return; }
    if (!this._follow || this._follow.cmd !== c) {
      let prog;
      try { prog = await (this.programLookup || paneProgramLookup)(this.paneTarget); } catch { prog = undefined; }
      if (prog === undefined) return;   // could not ask — next tick asks again
      this._follow = { cmd: c, prog, polls: 0 };
    }
    const f = this._follow;
    if (!f.prog || f.prog === cur) return;
    // Every poll from the third on: index.js declines during a handoff or a
    // launch, and the next poll asks again; a follow replaces this detector.
    if (++f.polls >= BACKEND_FOLLOW_POLLS) {
      try { this.onBackendSeen(f.prog); }
      catch (e) { warnOnce(`backend-follow-throw:${this.session.id}`, `[backend] ${this.session.id}: following the pane to ${f.prog} failed: ${e.message}`); }
    }
  }

  // Is cursor-agent the pane's process? Linux names it in the pane command;
  // macOS shows `node` (and a tool cursor-agent runs may hold the foreground),
  // so for any non-shell command the pane's process tree is read — once per
  // command change (the answer is cached until the pane command moves).
  async _cursorProcess(cmd) {
    const be = SCREEN_BACKENDS[this.session.backend] || SCREEN_BACKENDS.cursor;
    const c = String(cmd || "").trim();
    if (be.cmdRe.test(c)) { this.session.cursorProc = true; return true; }
    // Not a candidate (a shell, after cursor-agent exited): forget the cached
    // answer, so a later unrelated `node` in this pane is asked about afresh.
    if (!c || isShellCmd(c)) { this._cursorProc = null; this.session.cursorProc = null; return false; }
    if (this._cursorProc && this._cursorProc.cmd === c) { this.session.cursorProc = this._cursorProc.shown; return this._cursorProc.up; }
    let up;
    try { up = await (this.cursorLookup || cursorLookup)(this.paneTarget, be.argsRe); } catch { up = null; }
    // A failed lookup (null) keeps the last answer and asks again next tick:
    // one slow ps must not read as "cursor-agent exited" and resolve a block.
    if (up === null) return this._cursorProc?.up ?? false;
    // runtime-only: doctor's row. false only where cursor-agent was expected
    // (its process names); any other program without it under it is just not it.
    const shown = up || be.candidate(c) ? up : null;
    this._cursorProc = { cmd: c, up, shown };
    this.session.cursorProc = shown;
    if (!up && be.candidate(c)) warnOnce(`cursor-proc:${this.session.id}`, `[state] ${be.label} ${this.session.id}: the pane runs \`${c}\` but no ${be.program} process is under it — its state is not tracked (\`hadron doctor\` has the row)`);
    return up;
  }

  // A cursor screen the reader does not know while cursor-agent runs: the
  // state is held (nextState returns null for "unknown") — say so once per
  // agent after it lasts, and give doctor the row (silent-failure rule).
  _cursorScreen(agentUp, snap) {
    if (!agentUp || (snap.state !== "unknown" && !snap.screenUnknown)) { this.session.cursorUnknownSince = null; this._cursorUnknownPolls = 0; return; }
    this._cursorUnknownPolls = (this._cursorUnknownPolls || 0) + 1;
    if (this._cursorUnknownPolls === 1) this.session.cursorUnknownSince = new Date().toISOString();
    if (this._cursorUnknownPolls >= CURSOR_UNKNOWN_POLLS) {
      const be = SCREEN_BACKENDS[this.session.backend] || SCREEN_BACKENDS.cursor;
      warnOnce(`cursor-screen:${this.session.id}`, `[state] ${be.label} ${this.session.id}: ${be.program} shows a screen Hadron cannot read — its state is held as it was (\`hadron doctor\` has the row; a newer ${be.program}?)`);
    }
  }

  // Pi: the Hadron extension's last event (session.piEvent, set by
  // /api/hook/pi-event) against the screen. The event fills in a screen the
  // reader cannot parse; a disagreement that lasts PI_MISMATCH_POLLS is said
  // once and shown by doctor; a turn the screen saw start with no event at all
  // means the extension is not loaded or cannot reach the server (silent-
  // failure rule). Runtime-only fields: piEventMismatch, piEventsMissing.
  _piEvents(agentUp, snap) {
    const s = this.session;
    // Pi gone: forgotten only after 3 down polls in a row (one odd tick of the
    // pane command must not wipe a running turn's event).
    if (!agentUp) {
      this._piDown = (this._piDown || 0) + 1;
      if (this._piDown >= 3) { this._piMismatch = 0; this._piWorkStart = null; this._piSawRest = false; this._piUp = false; s.piEventMismatch = null; s.piEvent = null; }
      return snap;
    }
    this._piDown = 0;
    // A turn counts as "should have sent events" only when this detector saw
    // it begin: Pi at rest first, or Pi starting in this pane (from a shell). A
    // turn already running when the server booted had its agent_start before.
    if (this._piUp === false) this._piSawRest = true;
    this._piUp = true;
    const now = Date.now();
    const ev = s.piEvent || null;
    if (snap.state === "working") {
      if (this._piWorkStart == null && this._piSawRest) this._piWorkStart = now;
    } else if (snap.state === null) { this._piWorkStart = null; this._piSawRest = true; }
    if (this._piWorkStart != null && now - this._piWorkStart >= PI_MISMATCH_POLLS * POLL_INTERVAL_MS && (!ev || ev.at < this._piWorkStart - 5000)) {
      if (!s.piEventsMissing) {
        s.piEventsMissing = true;
        warnOnce(`pi-events:${s.id}`, `[state] Pi agent ${s.id}: a turn ran with no event from Hadron's Pi extension — it is not loaded (Pi started by hand, or a launcher without -e) or cannot reach the server; state comes from the screen alone (\`hadron doctor\` has the row)`);
      }
    } else if (ev && this._piWorkStart != null && ev.at >= this._piWorkStart - 5000) s.piEventsMissing = false;
    const r = reconcilePiEvent(snap, ev, now);
    if (r.agree === false) {
      this._piMismatch = (this._piMismatch || 0) + 1;
      if (this._piMismatch === PI_MISMATCH_POLLS) {
        const screen = snap.state === null ? "prompt" : snap.state;
        s.piEventMismatch = { since: new Date(now).toISOString(), screen, events: ev.state };
        warnOnce(`pi-mismatch:${s.id}:${screen}:${ev.state}`, `[state] Pi agent ${s.id}: the screen reads ${screen} but Pi's last event says ${ev.state} — the screen wins; a newer Pi may draw differently (\`hadron doctor\` has the row)`);
      }
    } else {
      // Consecutive polls only: nothing to compare (fresh event, unreadable
      // screen) breaks the run as well.
      this._piMismatch = 0;
      if (r.agree === true) s.piEventMismatch = null;
    }
    return r.snap;
  }

  _applySnap(cmd, snap, contentChanged, agent) {
    this.verdictSeen = true; // the detector has looked at this pane since boot (the outbox dispatcher waits for it)
    // Build a machine view over this detector's counters, run the pure reducer,
    // then write counters back and apply the decision through _setState (the
    // single mutation point, which keeps its own min-duration / override guards).
    const m = {
      current: this.session.state || "idle",
      blockReason: this.session.blockReason,
      substatus: this.session.substatus || null,
      notWorking: this.notWorkingCount,
      inconclusive: this.inconclusiveCount,
      blockedHits: this.blockedCount,
      shellHits: this.shellDoneCount,
      reasonHits: this.reasonHits || 0,
      pendingReason: this.pendingReason || null,
      staleEvidence: this.staleEvidence ?? null,
      staleStreak: this.staleStreak,
      settleThreshold: this.settleThreshold,
      staleSettleThreshold: this.staleSettleThreshold,
      inconclusiveThreshold: this.inconclusiveThreshold,
    };
    const decision = nextState(m, { cmd, snap, contentChanged, canTransition: this._canTransition(), agent });

    this.notWorkingCount = m.notWorking;
    this.inconclusiveCount = m.inconclusive;
    this.blockedCount = m.blockedHits;
    this.shellDoneCount = m.shellHits;
    this.reasonHits = m.reasonHits;
    this.pendingReason = m.pendingReason;
    this.staleEvidence = m.staleEvidence ?? null;
    this.staleStreak = m.staleStreak || 0;
    this.lastStaleEvidence = snap?.state === "working" && snap.stale ? snap.evidence ?? null : null;
    // The one-raise rule ends on evidence of a new turn, after which the turn
    // is an ordinary one — it acks and raises — even when it starts with no
    // input through Hadron: two clean prompt reads in a row of the agent under
    // the stale-settled done (the row gone, nothing working — one frame drawn
    // mid-redraw is no end), or a stale read naming another prompt row or
    // another spinner label than the settle saw (compared as sameRowText: a
    // resize re-wraps both and is no new turn).
    const isAgentFg = typeof agent === "boolean" ? agent : AGENT_PROCESS_RE.test(cmd);
    const clean = isAgentFg && snap && !snap.altScreen && snap.state === null && snap.promptVisible;
    this.cleanReads = clean ? this.cleanReads + 1 : 0;
    if (this.settledFromStale) {
      if (this.session.state === "done" && this.cleanReads >= 2) this.settledFromStale = false;
      else if (snap?.state === "working" && snap.stale && (!sameRowText(snap.asked ?? null, this.settledAsked) || (this.settledLabel != null && !sameRowText(staleLabel(snap), this.settledLabel)))) this.settledFromStale = false;
    }

    // The boot rule in _setState is used up by the first CONCLUSIVE read of
    // the agent, an unchanged idle prompt included: a pane read at its prompt
    // (or in the state it already has) since boot has been recognised, and a
    // monitor rebuilt later must raise its first done / blocked as an entry.
    // An inconclusive, unknown, alternate-screen or stale read is no recognition.
    if (isAgentFg && snap && !snap.altScreen && !snap.stale) {
      const cur = this.session.state || "idle";
      if ((snap.state === null && (cur === "idle" || cur === "done")) || ((snap.state === "working" || snap.state === "blocked") && snap.state === cur)) bootVerdicts.add(this.session.id);
    }

    if (decision) {
      if (decision.state) {
        // a second settle under the rule on the timer the first one froze on:
        // nothing ticked, the frozen screen was only redrawn (a resize)
        let redrawn = false;
        if (decision.settledFromStale) {
          const t = staleTimer(snap.evidence);
          redrawn = this.settledFromStale && t != null && t === staleTimer(this.settledEvidence);
          this.settledEvidence = snap.evidence ?? null;
          this.settledAsked = snap.asked ?? null;
          this.settledLabel = staleLabel(snap);
        }
        this._setState(decision.state, decision.blockReason, decision.substatus, { settledFromStale: !!decision.settledFromStale, redrawn });
      } else if (decision.blockReason && this.session.state === "blocked"
        && !(this.session._manualOverrideUntil && Date.now() < this.session._manualOverrideUntil)) {
        this.session.blockReason = decision.blockReason;
        console.log(`[state-detector] Session "${this.session.id}" blocked: ${decision.blockReason}`);
      } else if (decision.substatus !== undefined) {
        this.session.substatus = decision.substatus;
      }
    }
    this._applyDialog(snap);
    // Runtime-only: the error on screen is a subscription-window head (the
    // outbox's timed send arms only for that — server/outbox.js usageArmed).
    if (this.session.state === "blocked" && snap.state === "blocked" && snap.usageWindow) this.session.usageWindow = snap.usageWindow;
    else if (this.session.usageWindow) delete this.session.usageWindow;
  }

  // The dialog card (chat view, G4) follows every CAPTURE, not just state
  // entries: an amend changes option 1's text, one dialog can replace another
  // while the state stays blocked, and an answered dialog must go away before
  // the reducer settles out of blocked. Runtime-only (saveAgent allowlists what
  // goes to disk), token-bearing readers only (resolvedSession).
  _applyDialog(snap) {
    const d = this.session.state === "blocked" && snap.state === "blocked" ? snap.dialog || null : null;
    const prev = this.session.dialog || null;
    if (!d) {
      if (prev) this.session.dialog = null;
      // A "Needs input" pane the parser cannot read: the card hands over to
      // the terminal — silently unless said here (silent-failure rule; counted
      // once per unreadable screen, `hadron doctor` has the row). The answer
      // route's re-read (fromRoute) never counts: a dialog that went away between
      // the card's read and the click is not a parser miss.
      const miss = "dialog" in snap && snap.dialog === null && snap.state === "blocked" && !snap.fromRoute;
      if (miss && !this._dialogMiss) {
        this.session.dialogMisses = (this.session.dialogMisses || 0) + 1;
        warnOnce(`dialog-parse:${this.session.id}`, `[state] agent ${this.session.id}: the pane needs input but its dialog could not be parsed — the chat view says "answer it in the terminal" (\`hadron doctor\` has the row)`);
      }
      this._dialogMiss = miss;
      return;
    }
    this._dialogMiss = false;
    const now = new Date().toISOString();
    if (prev && prev.key === d.key) {
      d.at = prev.at;
      const sameScreen = prev.render === d.render;
      // The answered showing is still up only while the screen has not been
      // redrawn and the keystroke is recent: the same dialog drawn again (a
      // retried tool, no idle capture in between) and an answer claude never
      // took (same screen past the grace) are both a NEW showing, answerable.
      if (prev.answeredAt && sameScreen && Date.now() - Date.parse(prev.answeredAt) < DIALOG_ANSWER_GRACE_MS) d.answeredAt = prev.answeredAt;
      else if (prev.answeredAt) d.at = now;
      if (prev.answerError && !prev.answeredAt && sameScreen) d.answerError = prev.answerError;
    } else d.at = now;
    this.session.dialog = d;
  }

  _canTransition() {
    return Date.now() - this.stateEnteredAt >= this.minStateDuration;
  }

  _setState(state, blockReason, substatus, { settledFromStale = false, redrawn = false } = {}) {
    if (this.session.state === state) return;

    if (this.session._manualOverrideUntil && Date.now() < this.session._manualOverrideUntil) {
      return;
    }

    this.session.state = state;
    this.stateEnteredAt = Date.now();
    this.session.substatus = substatus || null;
    // Attention is a separate bit from state (mail model: state = what the pane
    // is doing, attention = whether the operator has seen it). Every ENTRY into
    // done/blocked raises it; nothing here ever lowers it — only an ack does
    // (PATCH ackRev, or input typed into the pane), so a card stays lit until
    // the operator has actually looked, and lights again if the agent finishes
    // another round while they are looking (the rev moved on).
    //
    // State is not persisted (the loader resets it to idle), attention is. So
    // the detector's FIRST verdict after a boot is usually a re-recognition of
    // the turn that already raised — re-raising it would re-light a fleet the
    // operator had triaged to zero before a service restart. A first verdict
    // equal to the persisted attentionState is therefore not an entry; any
    // later transition, or a first verdict of a different kind, is.
    // Once per server boot per agent: a monitor rebuilt mid-run (backend follow,
    // restore) is no boot, its first verdict is an entry like any other.
    //
    // One raise per stale-settled turn: a done settled from an unmoving stale
    // indicator (settledFromStale) raises like any done, but claude may only
    // have been slow to draw — if the pane goes back to working and ends with
    // no input from the operator in between (wake({input}) ends the rule), that
    // is the same turn: the return to working acks nothing (the raise is still
    // the operator's to read) and its done raises nothing — a second stale
    // settle included — while that raise is unread. A block raises as usual and
    // ends the rule, and so does evidence of a new turn (_applySnap).
    const firstVerdict = !bootVerdicts.has(this.session.id);
    bootVerdicts.add(this.session.id);
    // the rule holds only while the settle's raise is unread: once the
    // operator has read it, another done is news again — except a settle on
    // the very timer the last one froze on (`redrawn`: nothing ticked)
    const sameTurn = this.settledFromStale && (needsAttention(this.session) || (state === "done" && redrawn));
    if (state === "working" && sameTurn) {
      // the frozen turn drew again: keep the rule for its done
    } else if (state === "done" && sameTurn) {
      // its end, or its spinner frozen again (the rule holds for that settle)
      if (!settledFromStale) this.settledFromStale = false;
    } else if ((state === "done" || state === "blocked") && !(firstVerdict && state === this.session.attentionState)) {
      raiseAttention(this.session, this.onAttention, state);
    } else if (state === "working") {
      ackByTurn(this.session, this.onAttention); // a new turn = the operator answered (from any channel)
    }
    if (state === "done" && settledFromStale) this.settledFromStale = true;
    else if (state === "blocked") this.settledFromStale = false;

    if (state === "blocked" && blockReason) {
      this.session.blockReason = blockReason;
    } else if (state !== "blocked") {
      this.session.blockReason = undefined;
    }

    console.log(
      `[state-detector] Session "${this.session.id}" → ${state}${blockReason ? ` (${blockReason})` : ""}${substatus ? ` [${substatus.type}${substatus.tool ? `: ${substatus.tool}` : ""}]` : ""}`
    );
  }

  resetCooldown() {
    // Reset transition timer so next poll can transition immediately — and
    // make sure that next poll actually captures (a manual state change is
    // input to the pane in every sense that matters here).
    this.stateEnteredAt = 0;
    this.wake();
  }

  dispose() {
    this.disposed = true;
    if (this.polls) unregisterDetector(this);
  }
}
