/**
 * State Detector — polls tmux pane to detect agent state.
 *
 * Simple approach: grab the last few non-chrome lines from the pane
 * and pattern-match to determine what the agent is doing right now.
 *
 * States: idle, working, done, blocked
 */

import { parseDialog } from "./dialog.js";
import { findComposer } from "./composer.js";
import { tmuxAsync, isTmuxTimeout } from "./tmux.js";
import { warnOnce } from "./log.js";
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

// Thinking/streaming indicator — spinner animates through ✢✽✶·+※ etc.
// Match: <any-char> <description>… (<duration> · <tokens> tokens [· extra info])
// Description can be multi-word (e.g. "Landing ds 2026-05-26 scoring…")
const THINKING_RE = /^.\s+\S.*…\s*\((\d+[smh][\dsmh ]*)\s*(?:·\s*[↓↑]?\s*([\d.]+k?)\s*tokens?)?[^)]*\)/;

// Same spinner but without duration yet (just started): <any-char> <description>…
const THINKING_BARE_RE = /^.\s+\S.*…\s*$/;

// ⎿  Waiting… = tool currently executing
const TOOL_WAITING_RE = /⎿\s+Waiting…/;

// ⎿  Running… (42s · timeout 2m) = long-running tool (Bash) still executing
const TOOL_RUNNING_RE = /⎿\s+Running…\s*\(/;

// Tool call header: ● Tool( or indented known-tool-name(
const TOOL_CALL_RE = /^●\s+(\w+)\(/;
const TOOL_CALL_INDENT_RE = /^\s+(Read|Edit|Write|Bash|Agent|Skill|NotebookEdit|WebFetch|WebSearch|Update|LSP)\s*\(/;

// Waiting for background agents or dynamic workflows
const BACKGROUND_AGENTS_RE = /Waiting for \d+ (?:background agents?|dynamic workflows?) to finish/;
// The report that ends such a wait: claude prints it BELOW the waiting line and
// redraws the waiting line under it while agents are still out — so a report
// under the LAST waiting line means the wait is over (the line itself stays in
// the scrollback; prod 2026-10-28: a session read "working · agents" for 20 h)
// Pinned to the rendered shape (quoted name, " · " duration; "(ctrl+o to
// expand)" on the inbox line): claude's own prose about its agents ("● Agent 1
// finished; agent 2 is still scanning") must not end a live wait. Both shapes
// are claude 2.1.3xx strings — if a release rewords them the 20-hour false
// wait comes back silently; fixture idle-waiting-line-agent-finished is the
// canary to recapture at the next claude bump.
const AGENT_FINISHED_RE = /^[⏺●]\s+(?:Agent|Workflow) ".+" finished ·|^›\s+Message from @\S+ \(ctrl\+o to expand\)/;

// Background shell(s) still running
const SHELL_RUNNING_RE = /(\d+) shells? still running/;

// Chrome status bar: "· 2 shells" (persistent indicator after message scrolls away)
const SHELL_CHROME_RE = /·\s*(\d+)\s+shells?\b/;

// Local agent(s) still running
const LOCAL_AGENT_RE = /(\d+) local agents? still running/;

// Chrome status bar: "· 1 local agent"
const LOCAL_AGENT_CHROME_RE = /·\s*(\d+)\s+local agents?\b/;

// Task progress line: ◯ task-name ... N/M agents done · time · ↓ tokens
const TASK_PROGRESS_RE = /◯\s+\S+.*\d+\/\d+\s+agents?\s+done\b/;

// Propagating… (streaming response to screen)
const PROPAGATING_RE = /Propagating…\s*\(([^)]+)\)/;

// Compacting conversation… (with or without duration — /compact shows progress bar, no parens)
const COMPACTING_RE = /Compacting\s+\w+…/;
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
  "^(?:✻\\s+(?:.*?·\\s*)?(?:(?:Retrying in|will retry in|next try in) " + RETRY_DELAY + "\\b" +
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
const RULE_RE = /^\s*─{8,}\s*$/;
const TURN_TIME_RE = /^[✻✶✢✳✽] \p{Lu}\p{Ll}+ for \d+(?:\.\d+)?[smh](?: \d+[sm])*\s*$/u;
const AGENT_DONE_ROW_RE = /^[⏺●]\uFE0F?\s+Agent ".+" finished · /;
const SHELLS_ROW_RE = /^\s+⎿\s+\d+ background shells?(?:\s+\(.*\))?\s*$/;
const BETWEEN_LIMIT_AND_BOX = (l) => !l.trim() || TURN_TIME_RE.test(l) || AGENT_DONE_ROW_RE.test(l) || SHELLS_ROW_RE.test(l);
function lastAboveComposer(lines, j) {
  while (j < lines.length && BETWEEN_LIMIT_AND_BOX(lines[j])) j++;
  if (j >= lines.length) return false;
  if (/^❯/.test(lines[j])) return true;
  if (!RULE_RE.test(lines[j])) return false;
  while (j < lines.length && RULE_RE.test(lines[j])) j++; // a border wider than the pane wraps onto a second row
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
const API_HEAD = "^(?:[●⏺⚠∴∷∵]\uFE0F? ?| {0,2}|✻\\s+)(?:Error: )?";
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
const RAW_LIMIT_HEAD_RE = /^✻\s+[^·]{1,40} reached\s*·\s*Retrying in /;
const LIMIT_HEADS = ["session limit reached", "weekly limit reached", "opus limit reached", "sonnet limit reached", "fable limit reached", "usage credit limit reached", "usage limit reached"];
function truncatedLimitHead(line) {
  const m = /^✻\s+(.{4,}?)…\s*·\s*Retrying in /.exec(line);
  if (!m) return false;
  const head = m[1].toLowerCase();
  return LIMIT_HEADS.some((h) => h.startsWith(head));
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
  // before the quota bucket on purpose: "Context limit reached" carries "limit
  // reached" and would read "Usage limit"; a context-full head is never a quota
  if (CONTEXT_FULL_RE.test(line)) return "Context full";
  for (const [reason, re] of API_ERROR_KIND_RES) if (re.test(line)) return reason;
  return RAW_LIMIT_HEAD_RE.test(line) || truncatedLimitHead(line) ? "Usage limit" : "API error";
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

function dialogAtBottom(rawLines, dialog) {
  let last = "";
  for (let i = rawLines.length - 1; i >= 0; i--) if (rawLines[i].trim()) { last = rawLines[i].trim(); break; }
  if (dialog.hints.some((h) => h.trim() === last)) return true;
  const opt = last.replace(/^❯\s*/, "").match(/^(\d+)\.\s+(.*)$/);
  return !!opt && dialog.options.some((o) => o.n === Number(opt[1]));
}

// claude: is a dialog up — one Enter (or a digit) would answer it? Either the
// dialog parser reads one, or the detector reads the screen as blocked on
// input ("Needs input": a permission / selection prompt, a question, the
// prompt editor). An API-error block (Usage limit, Model unavailable, …) is
// no dialog: typing at claude's prompt is how it is left. Shared by every
// path that types into a claude pane: the outbox, legacy /message, the review
// trigger, autostart — before the paste and again before the Enter.
// With claude's composer on screen no dialog is up (server/composer.js): the
// text in the box and its footer are never read as one.
export function claudeDialogHold(lines) {
  if (findComposer(lines)) return null;
  if (parseDialog(lines)) return "Needs input";
  const snap = detectState(lines);
  return snap.state === "blocked" && snap.blockReason === "Needs input" ? "Needs input" : null;
}

export function detectState(rawLines, opts = {}) {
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

  // ── Step 1: Find prompt position ──
  // Scan bottom-up for the `❯` prompt line (not a selection prompt like `❯ 1.`)
  // claude's composer found by structure (server/composer.js) is the prompt:
  // its ❯ row may read "❯ 1. …" (a draft), and no dialog check reads the rows
  // inside it or its footer — claude draws the box only while no dialog is up.
  const composer = findComposer(rawLines);
  let promptIdx = composer ? composer.prompt : -1;
  for (let i = rawLines.length - 1; i >= 0 && !composer; i--) {
    const trimmed = rawLines[i].trim();
    if (/^❯/.test(trimmed) && !/^❯\s+\d+\./.test(trimmed)) {
      promptIdx = i;
      break;
    }
  }
  const hasPrompt = promptIdx >= 0;

  // A dialog claude is showing replaces the composer: no prompt line, the
  // dialog at the bottom. The tool line above it reads "⎿ Waiting…" — waiting
  // for THIS answer — so the dialog wins before any working indicator (prod
  // 2026-11-13: once the user's own ❯ line had scrolled off, "Waiting…" fell
  // into the scan window and a pane at an "Ask rule … overrides auto mode"
  // permission read as working; the chat showed no card).
  // The dialog must be the LAST thing on the pane — its hint row (or an option)
  // the bottom line: a dialog quoted in claude's output with a tool block under
  // it is transcript, not a question.
  if (!hasPrompt) {
    const dialog = parseDialog(rawLines);
    if (dialog && dialogAtBottom(rawLines, dialog)) return { state: "blocked", blockReason: "Needs input", substatus: null, dialog };
  }

  // ── Step 2: Build scan window ──
  // "above": content lines above the prompt (or bottom of pane if no prompt).
  // These are the lines where active working indicators would appear.
  // "tail": last 15 drawn lines, used for background/blocked checks.
  // Counted from the last drawn row: a pane not yet full has blank rows under
  // the content, and those must not push the content out of the window.
  let end = rawLines.length;
  while (end > 0 && !rawLines[end - 1].trim()) end--;
  const tail = rawLines.slice(Math.max(0, end - 15), end);

  // Collect non-chrome content lines above the prompt (up to 20 lines).
  // If no prompt, collect from the bottom of the pane.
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
    if (CHROME_RE.test(line) || /^[─━]+$/.test(trimmed)) continue;
    if (AUTOCOMPLETE_RE.test(line)) continue;
    const isSelLine = /^❯\s+\d+\./.test(trimmed) || /^\d+\.\s/.test(trimmed);
    if (!isSelLine && CHROME_SOFT_RE.test(line)) continue;
    above.unshift(line);
  }

  // ── Step 3: Working indicators in "above" window ──
  // Always check — the ❯ prompt is visible in Claude Code even during active thinking.
  // When prompt IS visible, flag `promptVisible` so the caller (StateDetector) can
  // use content-change detection to distinguish stale indicators from active work.

  // 3a. Propagating… / Compacting…
  for (const line of above) {
    const pm = line.match(PROPAGATING_RE);
    if (pm) {
      const info = pm[1];
      const durMatch = info.match(/^([\d]+[smh][\d\s·smh]*?)(?:\s*·|$)/);
      const tokMatch = info.match(/↓?\s*([\d.]+k?)\s*tokens?/);
      return {
        state: "working", promptVisible: hasPrompt, stale: true,
        substatus: { type: "streaming", duration: durationShape(durMatch?.[1]), tokens: tokMatch?.[1] || null },
      };
    }
    if (COMPACTING_RE.test(line)) {
      const durM = line.match(/\(([^)]+)\)/);
      // "(42s)" or "(42s · ↓ 1.2k tokens)": the leading time only.
      return {
        state: "working", promptVisible: hasPrompt, stale: true,
        substatus: { type: "compacting", duration: durationShape(durM?.[1]?.split("·")[0]) },
      };
    }
  }

  // 3b. Tool executing: ⎿  Waiting… or ⎿  Running… (most specific — check before thinking)
  // Strong (not stale): an executing tool is a real-time signal, never a leftover.
  for (let i = above.length - 1; i >= 0; i--) {
    if (TOOL_WAITING_RE.test(above[i]) || TOOL_RUNNING_RE.test(above[i])) {
      return { state: "working", promptVisible: hasPrompt, stale: false, substatus: { type: "tool", tool: _findToolName(above, i) } };
    }
  }

  // 3b'. API retry in progress ("Retrying in 3s · attempt 2/10"). Strong, not
  // stale: an active retry is real-time work, and the thinking timer above it
  // frequently freezes while the failing call blocks — so check it before the
  // (stale) thinking indicators, which would otherwise need a content change
  // that never comes and leave a retrying agent stuck on idle. Scan the tail
  // (the "⎿ Retrying…" line sits below the spinner, not in the `above` window).
  // Exception: a retry that accompanies a hard API error code (429/5xx/auth) is
  // a real block the user should see — let step 5d claim it instead.
  if (tail.some((l) => RETRYING_RE.test(l)) && !hasApiError(tail)) {
    return { state: "working", promptVisible: hasPrompt, stale: false, substatus: { type: "retrying" } };
  }

  // 3c. Thinking with duration: <spinner> <description>… (duration · tokens)
  for (const line of above) {
    const m = line.match(THINKING_RE);
    if (m) {
      return {
        state: "working", promptVisible: hasPrompt, stale: true,
        substatus: { type: "thinking", duration: durationShape(m[1]), tokens: m[2] || null },
      };
    }
  }

  // 3d. Bare thinking: <spinner> <description>… (no duration yet)
  for (const line of above) {
    if (THINKING_BARE_RE.test(line.trim())) {
      return { state: "working", promptVisible: hasPrompt, stale: true, substatus: { type: "thinking" } };
    }
  }

  // 3e. Broad fallback: any "<spinner> <description>… (...)" pattern
  for (const line of above) {
    if (/^.\s+\S.*…\s*\(/.test(line)) {
      return { state: "working", promptVisible: hasPrompt, stale: true, substatus: { type: "thinking" } };
    }
  }

  // ── Step 4: Background/concurrent work (always checked in tail) ──

  // 4a. Background agents. The waiting line is a spinner that stays in the
  // scrollback after the agents end: a report (AGENT_FINISHED_RE) under the
  // LAST waiting line means the wait is over — fall through, so the prompt
  // reads idle and an error under it (5d) reads blocked. With the prompt
  // visible the verdict is stale like a thinking spinner: nextState's
  // content-change gate decides, so a static leftover never flips idle→working.
  // Both scans are confined to the 15-line tail on purpose — widen one and the
  // rule flips (a report inside the tail under a waiting line above it).
  const tailText = tail.join("\n");
  let waitIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) if (BACKGROUND_AGENTS_RE.test(tail[i])) { waitIdx = i; break; }
  if (waitIdx >= 0 && !tail.slice(waitIdx + 1).some((l) => AGENT_FINISHED_RE.test(l))) {
    return { state: "working", promptVisible: hasPrompt, stale: hasPrompt, substatus: { type: "agents" } };
  }

  // 4b. Background shells or local agents (check content + chrome status bar).
  // A background shell is NOT by itself "working": Claude Code shows the
  // "· N shells" chrome for as long as the shell lives, and a dev server left
  // in one keeps it there for days (a Mac agent read "working · 1 shell" at an
  // empty prompt for ten days, and blocked every "no agent working" check).
  // The count is remembered and decided in step 6: prompt visible and nothing
  // else going on → idle, with the count as substatus so the deck still shows
  // "· 1 shell"; no prompt → working; a blocked dialog (step 5) wins over both.
  let shellSub = null;
  for (const line of tail) {
    const sm = line.match(SHELL_RUNNING_RE) || line.match(SHELL_CHROME_RE);
    if (sm) {
      shellSub = { type: "shell", count: parseInt(sm[1]) };
      // no `continue`: the chrome puts "· 1 shell  · 3 local agents" on ONE
      // line, and running local agents must still read as working below.
    }
    const am = line.match(LOCAL_AGENT_RE) || line.match(LOCAL_AGENT_CHROME_RE);
    if (am) {
      return { state: "working", substatus: { type: "agents", count: parseInt(am[1]) } };
    }
    if (TASK_PROGRESS_RE.test(line)) {
      return { state: "working", substatus: { type: "agents" } };
    }
  }

  // ── Step 5: Blocked checks ──

  // 5a. Selection prompt (❯ 1. Option text) — check bottom of pane
  const bottom5 = rawLines.slice(Math.max(0, end - 5), end); // the last 5 DRAWN rows (see `tail`)
  for (const line of composer ? [] : bottom5) {
    if (SELECTION_PROMPT_RE.test(line.trim())) {
      return { state: "blocked", blockReason: "Needs input", substatus: null, dialog: parseDialog(rawLines) };
    }
  }

  // 5b. Permission / input dialogs — `dialog` is the parsed card (server/dialog.js),
  // null when the pane shows a shape the parser does not read (the card hands over).
  // Only what is still live: with a prompt line on screen, a dialog sits BELOW
  // it (the composer is gone while claude asks) — the same words above it are a
  // reply quoting them. An API error counts only below the operator's last
  // prompt: one above a later "❯ try again" was answered already.
  const liveFrom = (i) => tail.slice(Math.max(0, i + 1 - (end - tail.length)));
  if (!composer && WAITING_INPUT_RE.test(hasPrompt ? liveFrom(promptIdx).join("\n") : tailText)) {
    return { state: "blocked", blockReason: "Needs input", substatus: null, dialog: parseDialog(rawLines) };
  }

  // 5c. Prompt editor (vi editing /tmp/claude-prompt-*.md)
  const allText = rawLines.join("\n");
  if (PROMPT_EDITOR_RE.test(allText)) {
    return { state: "blocked", blockReason: "Needs input", substatus: null };
  }

  // 5d. API error — a line that BEGINS with one of Claude Code's error messages,
  // or a retry banner whose head is a real error rather than the generic "API error"
  let lastAsked = -1; // the operator's last prompt above the composer
  for (let i = promptIdx - 1; i >= 0 && hasPrompt; i--) if (/^❯/.test(rawLines[i].trim()) && !/^❯\s+\d+\./.test(rawLines[i].trim())) { lastAsked = i; break; }
  const apiErr = findApiError(lastAsked >= 0 ? liveFrom(lastAsked) : tail);
  if (apiErr !== null) {
    const blockReason = apiErrorReason(apiErr);
    return { state: "blocked", blockReason, substatus: null, ...(blockReason === "Usage limit" && usageWindowHead(apiErr) ? { usageWindow: usageWindowHead(apiErr) } : {}) };
  }

  // ── Step 6: Final state ──
  if (hasPrompt) {
    // Idle; a lingering background shell rides along as substatus (see 4b).
    return { state: null, promptVisible: true, substatus: shellSub };
  }
  if (shellSub) {
    // A shell still running under claude is a turn in progress: this verdict
    // acks the outstanding raise in _setState like any other `working`.
    return { state: "working", substatus: shellSub };
  }
  return { state: "inconclusive", substatus: null };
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
 *   - { state, blockReason?, substatus? } → change to `state`
 *   - { substatus }                       → keep state, refresh substatus only
 *   - { blockReason }                     → stay blocked, the reason changed
 *   - null                                → no change
 *
 * Kept side-effect-free (only mutates the passed-in `m`) so it can be unit-tested
 * without tmux. The class wrapper applies decisions via _setState.
 *
 * `m` fields: current, blockReason, substatus, notWorking, inconclusive, blockedHits,
 *             shellHits, reasonHits + pendingReason (a new block reason seen in a row),
 *             settleThreshold (default 8), inconclusiveThreshold (2).
 * inputs: cmd, snap (from detectState), contentChanged, canTransition.
 */
export function nextState(m, { cmd, snap, contentChanged, canTransition, agent }) {
  const settleThreshold = m.settleThreshold ?? 8;
  const inconclusiveThreshold = m.inconclusiveThreshold ?? 2;
  // `agent` (cursor backend): the caller has already decided whether the agent
  // process holds the pane — its pane command (`node` on macOS) proves nothing.
  const isAgent = typeof agent === "boolean" ? agent : AGENT_PROCESS_RE.test(cmd);
  const isShell = SHELL_RE.test(cmd);
  const current = m.current;
  // A reason refresh counts only consecutive agent, main-screen blocked reads —
  // a shell / non-agent / alt-screen tick in between starts it over.
  if (!(isAgent && !snap?.altScreen && snap?.state === "blocked")) { m.reasonHits = 0; m.pendingReason = null; }

  // ── Shell foreground ──
  if (isShell) {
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
    // above the prompt after a turn ends. Only those (snap.stale) need content-
    // change confirmation before idle→working. Strong indicators (executing tool,
    // background agents/shells) are real-time — trust them immediately, which also
    // fixes the sluggish idle→working detection for tool/streaming work.
    if (snap.stale && snap.promptVisible && !contentChanged && current !== "working") {
      return null;
    }
    m.notWorking = 0; m.inconclusive = 0; m.blockedHits = 0;
    if (current !== "working") {
      return canTransition ? { state: "working", substatus: snap.substatus } : null;
    }
    return { substatus: snap.substatus };
  }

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

export class StateDetector {
  constructor(tmuxSessionName, session, { poll = true } = {}) {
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
  // moments a quiet pane is most likely to stop being quiet.
  wake() {
    this.quietPolls = 0;
    this.sinceCapture = CAPTURE_BACKOFF_POLLS;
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
      this.wake();
    }
    // So is a title change (read for cursor and codex agents only): Grok's
    // "Action required" / codex's "[ ! ] Action Required" can come up over a
    // screen the quiet backoff is not capturing. The spinner frame and codex's
    // blink ("[ ! ]" ↔ "[ . ]") are left out: they turn every tick while a dialog waits.
    const titleKey = title === undefined || (this.session.backend !== "cursor" && this.session.backend !== "codex") ? undefined : title.replace(/[\u2801-\u28ff]/g, "").replace(/^\[\s*\.\s*\]/, "[ ! ]");
    if (titleKey !== undefined && titleKey !== this.lastTitle) {
      if (this.lastTitle !== undefined) this.wake();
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
    const contentSample = rawLines.slice(-20).join("\n");
    let contentHash = 0;
    for (let i = 0; i < contentSample.length; i++) contentHash = ((contentHash << 5) - contentHash + contentSample.charCodeAt(i)) | 0;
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
      settleThreshold: this.settleThreshold,
      inconclusiveThreshold: this.inconclusiveThreshold,
    };
    const decision = nextState(m, { cmd, snap, contentChanged, canTransition: this._canTransition(), agent });

    this.notWorkingCount = m.notWorking;
    this.inconclusiveCount = m.inconclusive;
    this.blockedCount = m.blockedHits;
    this.shellDoneCount = m.shellHits;
    this.reasonHits = m.reasonHits;
    this.pendingReason = m.pendingReason;

    if (decision) {
      if (decision.state) {
        this._setState(decision.state, decision.blockReason, decision.substatus);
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

  _setState(state, blockReason, substatus) {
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
    const firstVerdict = !this._verdictSeen;
    this._verdictSeen = true;
    if ((state === "done" || state === "blocked") && !(firstVerdict && state === this.session.attentionState)) {
      raiseAttention(this.session, this.onAttention, state);
    } else if (state === "working") {
      ackByTurn(this.session, this.onAttention); // a new turn = the operator answered (from any channel)
    }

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
