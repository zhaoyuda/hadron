// Cursor backend (cursor-agent CLI) — screen reading for state detection.
//
// The record's `backend: "cursor"` picks this reader (state-detector.js); the
// pane command never does: on macOS cursor-agent's pane command is `node`,
// which is also a claude name. Everything here is anchored on the BOTTOM of
// the pane — cursor-agent redraws in place and leaves ghosts above (an earlier
// trust box, stale "→" composer rows scrolled up), so only what sits at the
// last drawn rows is the screen now.
//
// Screens (cursor-agent 2026.11.x, fixtures test/unit/fixtures/cursor/):
//   composer   "→ Add a follow-up" / "→ Plan, search, build anything" (or the
//              operator's draft) near the bottom, footer "Auto · 5.1% · …" then
//              "~/cwd · branch"; WORKING when "ctrl+c to stop" sits at the right
//              of the composer row (a spinner line "⠘⠤ Working  53 tokens" above)
//   approval   a ──── rule, "$ cmd in .", "Run this command?", option rows
//              ending in their key "(y)" / "(tab)" / "(esc or n)", one marked "→"
//   trust      a ╭─╮ box "Do you trust the contents of this directory?" with
//              "[a] Trust this workspace" / "[q] Quit"
// Anything else while cursor-agent runs is "unknown": the reducer holds its
// state and the detector says so (warnOnce + `hadron doctor`).
//
// Grok Build (cursor-agent became a symlink to ~/.grok/bin/agent-host, a native
// binary — "grok 2.0.x [unified]", 2026-12) draws another screen, read by
// readGrok below (fixtures grok-*.txt, captured 2026-12-05 on 2.0.13):
//   composer   a ╭─╮ box whose first row is "│ ❯ <draft> │", the model on its
//              bottom border "╰──── Grok 4.7 ─╯"; under it one hint row —
//              "Ctrl+c:cancel" in it while a turn runs, with a "⠹ Thinking… 0.1s
//              … [stop]" line above the box
//   dialog     rows behind a "┃" gutter ending in a hint row: options
//              "3 (●) Yes, proceed" (approval: "1/5:select │ Tab:next option")
//              or "1 (○) Red" (ask_user_question: "Enter:submit")
//   sign-in    "Choose a sign-in method" / "Sign in with your Cursor account …
//              Waiting for approval…" — blocked "Login needed"
//   context    "16k / 256k │ [Dashboard]" on the top row
import { execFile } from "child_process";
import { accessSync, statSync, realpathSync, constants as fsc } from "fs";
import { join, delimiter, isAbsolute, basename } from "path";
import { homedir } from "os";
import { clipRow, clipRows } from "./pane-rows.js";

export const CURSOR_PLACEHOLDERS = ["Add a follow-up", "Plan, search, build anything"];
const SPINNER_RE = /^\s*[⠀-⣿]{1,3}\s+[A-Z][a-z]+(?:…|\.\.\.)?\s+[\d.]+k?\s+tokens?\b/;
const STOP_HINT_RE = /\bctrl\+c to stop\s*$/i;
// The composer text without a trailing "  ctrl+c to stop" hint (2+ blanks
// before it); by hand — the regex form backtracks over long blank runs.
function stripStopHint(s) {
  const t = s.trimEnd(), hint = "ctrl+c to stop";
  if (t.length < hint.length + 2 || t.slice(-hint.length).toLowerCase() !== hint) return s;
  const head = t.slice(0, -hint.length);
  return /\s\s$/.test(head) ? head.trimEnd() : s;
}
const RULE_RE = /^[─━]{20,}\s*$/;
const KEY_HINT_RE = /\(([a-z+]+(?: or [a-z+]+)?)\)\s*$/i;
const FOOTER_STATS_RE = /^\s{0,3}(\S[^·]{0,60}?)\s+·\s+(\d{1,3}(?:\.\d+)?)%(?:\s+·|\s*$)/;
const TRUST_RE = /Do you trust the contents of this directory\?/;
const BOX_BOTTOM_RE = /^\s*╰─+╯\s*$/;
const COMPOSER_RE = /^\s{0,3}→\s?(.*)$/;
const RIGHT_HINT_RE = /^\s{20,}\S/;
const BOTTOM_WINDOW = 14;   // drawn rows the composer / footer must sit in

function lastDrawn(lines) {
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end--;
  return end;
}

// The approval box, read bottom-up from the last drawn row (a right-aligned
// hint under the box such as "ctrl+r to review changed files" aside), which must
// be an option ending in its key hint. Each key-hinted row starts an option;
// up to 2 plain rows directly above it are its wrapped first part (a narrow
// pane: "Skip & tell the agent what to do" / "instead (esc or n)"), and a "→"
// row is an option's first row. The block ends at the question ("…?"), "Not in
// allowlist: …", the "$ command" row or the ──── rule — so a command line that
// happens to end in "(pwd)" is never an option. The rule is searched over the
// whole capture: a long command wraps between it and "Run this command?", 30+
// rows on a narrow pane. Blank rows between options are skipped.
function readApproval(lines, end) {
  let last = end;
  while (last >= 0 && (RIGHT_HINT_RE.test(lines[last]) || !lines[last].trim())) last--;
  const isKeyRow = (t) => KEY_HINT_RE.test(t) && !t.startsWith("$");
  if (last < 0 || !isKeyRow(lines[last].trim())) return null;
  let rule = -1;
  for (let i = last - 1; i >= 0; i--) if (RULE_RE.test(lines[i])) { rule = i; break; }
  if (rule < 0) return null;
  const options = [];
  let cur = null, i = last;
  const close = () => { if (cur) options.unshift(cur); cur = null; };
  for (; i > rule; i--) {
    const t = lines[i].trim();
    if (!t) continue;
    if (isKeyRow(t)) {
      close();
      cur = { rows: [t], frags: 0 };
      if (/^→\s/.test(t)) close();
      continue;
    }
    // A key alone on its row ("(tab)") is the tail of the option above, even
    // when that part ends in "?" ("Add Shell(rm) to allowlist?").
    const bareKey = cur && cur.frags === 0 && /^\([^)]*\)$/.test(cur.rows[0]);
    if ((/\?\s*$/.test(t) && !bareKey) || /^Not in allowlist\b/i.test(t) || t.startsWith("$")) break;
    if (!cur || cur.frags >= 2) break;
    cur.rows.unshift(t); cur.frags++;
    if (/^→\s/.test(t)) close();
  }
  close();
  const opts = options.map(({ rows }) => ({
    label: rows.map((r) => r.replace(/^→\s*/, "")).join(" "),
    key: rows[rows.length - 1].match(KEY_HINT_RE)[1],
    selected: /^→\s/.test(rows[0]),
  }));
  if (opts.length < 2 || !opts.some((o) => o.selected)) return null;
  // The question: where the block ended, or just above ("Run this command?"
  // over "Not in allowlist: rm").
  let question = null;
  for (let j = i; j > Math.max(rule, i - 4); j--) {
    const t = lines[j].trim();
    if (/\?\s*$/.test(t) && !t.startsWith("$")) { question = t; break; }
  }
  return { kind: "approval", question, options: opts };
}

function readTrust(lines, end) {
  if (!BOX_BOTTOM_RE.test(lines[end])) return null;
  for (let i = end; i >= Math.max(0, end - 25); i--) {
    if (/^\s*╭─+╮\s*$/.test(lines[i])) return null;   // reached the box top without the question
    if (TRUST_RE.test(lines[i])) return { kind: "trust" };
  }
  return null;
}

// ── Grok Build ──────────────────────────────────────────────────────────────
const G_BOX_BOTTOM_RE = /^\s*╰─(.*)─╯\s*$/;
const G_BOX_TOP_RE = /^\s*╭─+╮\s*$/;
const G_BOX_ROW_RE = /^\s*│(.*)│\s*$/;
const G_GUTTER_RE = /^\s*┃(.*)$/;
// An option row: "3 (●) Yes, proceed", a keyless "(○) …", or a multi-select "[x] …".
const G_OPTION_RE = /^\s*([0-9a-z])?\s*(?:\(([○●])\)|\[([ xX✓✔])\])\s+(.*)$/;
const G_DIALOG_HINT_RE = /\b\d+\/\d+:select\b|\bEnter:submit\b|\bTab:next (?:option|answer)\b/;
const G_CANCEL_HINT_RE = /\bCtrl\+c:cancel\b/;
const G_STOP_RE = /\[stop\]\s*$/;
const G_SIGNIN_RE = /Choose a sign-in method|Sign in with your Cursor account|Sign in to Grok|Use a Cursor or xAI API key/;
const G_TRUST_RE = /Do you trust the contents of this directory\?/;
// The key sits after the label in 2.0.13 ("Yes, proceed      y"), before it in
// the strings of other builds ("y Yes, proceed").
const G_TRUST_YES_RE = /\by\s+Yes, proceed\b|Yes, proceed\s+y\s*$|Enter or y to trust/;
// What may sit under the trust options: the no-row, the key hint, the version footer.
const G_TRUST_TAIL_RE = /^(?:n\s+No, quit|No, quit\s+n|.*\bn or Esc to quit.*|Grok Build\s+\S+(?:\s+\[[^\]]*\])?)$/;
const G_CONTEXT_RE = /(\d+(?:\.\d+)?)([kM]?) \/ (\d+(?:\.\d+)?)([kM]?)\s+│/;
const G_WINDOW = 40;
// Sign-in screens pin their text to the top and the "… | Quit Ctrl+q" footer to
// the bottom, so the gap grows with the pane: with that footer in the bottom
// rows the whole capture is searched, without it only the bottom rows.
const G_SIGNIN_ROWS = 24;
const G_SIGNIN_FOOTER_RE = /\|\s*Quit Ctrl\+q\s*$/;

const tokens = (n, unit) => Number(n) * (unit === "M" ? 1e6 : unit === "k" ? 1e3 : 1);

// The dialog behind the "┃" gutter, drawn where the composer was: the gutter
// block ends within the bottom rows (only hint / blank rows under it) and holds
// at least two option rows. The hint row is not required — its wording varies
// between dialogs and versions, and a dialog missed here is the worst miss
// (the agent would read "working" while Grok waits for an answer); it only
// decides approval vs question.
function readGrokDialog(lines, end) {
  let last = end;
  while (last >= 0 && end - last < 5 && !G_GUTTER_RE.test(lines[last])) last--;
  if (last < 0 || !G_GUTTER_RE.test(lines[last])) return null;
  let top = last;
  while (top > 0 && G_GUTTER_RE.test(lines[top - 1])) top--;
  const rows = [];
  for (let i = top; i <= last; i++) rows.push(lines[i].match(G_GUTTER_RE)[1].trim());
  const options = [];
  let question = null;
  for (const t of rows) {
    if (!t) continue;
    const o = t.match(G_OPTION_RE);
    if (o) { options.push({ label: o[4].trim(), key: o[1] || null, selected: o[2] ? o[2] === "●" : /[xX✓✔]/.test(o[3]) }); continue; }
    if (!options.length && /^›\s/.test(t)) question = t.replace(/^›\s+/, "");
    else if (!options.length && !question && !/^[│›]/.test(t) && !/^e edit pattern$/.test(t)) question = t;
  }
  if (options.length < 2) return null;
  const hints = lines.slice(last + 1, end + 1).join(" ");
  const approval = /\d+\/\d+:select|Tab:next option/.test(hints) || options.some((o) => /^Yes, proceed\b|^(?:Always )?allow\b|^(?:No, )?reject\b/i.test(o.label));
  return { kind: approval ? "approval" : "question", question, options };
}

// Grok's trust screen is centred in the pane with the version footer pinned to
// the bottom row, so the distance between them grows with the pane (27 rows in
// a 46-row pane). Anchored on the question instead: the last one on screen, a
// yes-option within 10 rows under it, and nothing under the options but the
// no-option, the key hint and the footer.
function readGrokTrust(lines, end) {
  let q = -1;
  for (let i = end; i >= 0; i--) if (G_TRUST_RE.test(lines[i])) { q = i; break; }
  if (q < 0) return false;
  let yes = -1;
  for (let j = q + 1; j <= Math.min(end, q + 10); j++) if (G_TRUST_YES_RE.test(lines[j].trim())) { yes = j; break; }
  if (yes < 0) return false;
  for (let j = yes + 1; j <= end; j++) {
    const t = lines[j].trim();
    // A selection glyph on the no-row ("❯ No, quit  n") is not ruled out.
    if (t && !G_TRUST_YES_RE.test(t) && !G_TRUST_TAIL_RE.test(t.replace(/^[❯>›●→]\s*/, ""))) return false;
  }
  return true;
}

function readGrok(lines, end, opts) {
  const from = Math.max(0, end - G_WINDOW);
  // The composer box: its bottom border within the last 4 drawn rows.
  let bottom = -1;
  for (let i = end; i >= Math.max(0, end - 4); i--) if (G_BOX_BOTTOM_RE.test(lines[i])) { bottom = i; break; }
  // A dialog is drawn in the composer's place: with the box up, gutter rows are transcript.
  const dialog = bottom < 0 ? readGrokDialog(lines, end) : null;
  if (dialog) return { state: "blocked", blockReason: "Needs input", substatus: null, cursorDialog: dialog, dialect: "grok" };
  // No composer: a full-screen sign-in or trust question (never read while the
  // composer is up — a reply quoting "Sign in with …" is transcript), in the
  // bottom rows only.
  if (bottom < 0) {
    let footerAt = false;
    for (let i = end; i >= Math.max(0, end - 3); i--) if (G_SIGNIN_FOOTER_RE.test(lines[i])) footerAt = true;
    for (let i = end; i >= (footerAt ? 0 : Math.max(0, end - G_SIGNIN_ROWS)); i--) {
      if (G_SIGNIN_RE.test(lines[i])) return { state: "blocked", blockReason: "Login needed", substatus: null, cursorDialog: { kind: "login" }, dialect: "grok" };
    }
    // Grok's own trust screen; cursor-agent's box ("[a] Trust this workspace") is read below.
    if (readGrokTrust(lines, end)) return { state: "blocked", blockReason: "Needs input", substatus: null, cursorDialog: { kind: "trust" }, dialect: "grok" };
    return null;
  }
  let top = bottom - 1;
  while (top >= 0 && G_BOX_ROW_RE.test(lines[top])) top--;
  if (top < 0 || !G_BOX_TOP_RE.test(lines[top]) || top === bottom - 1) return null;
  const rows = lines.slice(top + 1, bottom).map((l) => l.match(G_BOX_ROW_RE)[1].trim());
  if (!/^❯(\s|$)/.test(rows[0])) return null;
  const text = [rows[0].replace(/^❯\s?/, ""), ...rows.slice(1)].map((r) => r.trim()).filter(Boolean).join(" ");
  const label = lines[bottom].match(G_BOX_BOTTOM_RE)[1].replace(/─/g, " ").trim();
  let contextPct = null;
  // The stats row is the pane's first: read from the top of what was captured.
  for (let i = 0; i <= top; i++) {
    const m = lines[i].match(G_CONTEXT_RE);
    if (m && tokens(m[3], m[4]) > 0) { contextPct = Math.min(100, Math.round((100 * tokens(m[1], m[2])) / tokens(m[3], m[4]))); break; }
  }
  const footer = { model: label.split(" · ")[0] || null, contextPct };
  // No altScreen flag: Grok's own screen on the alternate screen (started without
  // --no-alt-screen) is Grok, not a full-screen program — nextState would read
  // an altScreen snap as idle, mid-turn too.
  const base = { composer: { text, empty: text === "" }, footer, dialect: "grok" };
  const hints = lines.slice(bottom + 1, end + 1).join(" ");
  if (G_CANCEL_HINT_RE.test(hints)) return { ...base, state: "working", substatus: null, promptVisible: true };
  // The "[stop]" line right above the box without the hint (a narrow pane):
  // working, on fresh content only.
  for (let i = top - 1; i >= Math.max(0, top - 2); i--) {
    if (G_STOP_RE.test(lines[i])) return { ...base, state: "working", substatus: null, stale: true, promptVisible: true };
  }
  return { ...base, state: null, promptVisible: true, substatus: null };
}

// Grok's terminal title (OSC 0/2, read as tmux #{pane_title}) — Grok's own
// statement of its state, items joined by " - " and ending in "grok" (config
// [ui.notifications.title] items, default action-required, spinner, activity,
// session-name, grok). Captured on 2.0.13 in tmux:
//   "grok" / "<session name> - grok"                     at the prompt
//   "⠹ - Thinking - <session name> - grok"               a turn running (braille spinner)
//   "⚠ Action required - ⠦ - Remove d.txt… - … - grok"  an approval waiting
//   "⠧ - Waiting for answers: Which color…? - … - grok"  a question waiting
// With the terminal unfocused (tmux focus-events on) the "Action required"
// item blinks — off, the title reads like a tool running; with focus-events off
// (tmux's default) it stays. A title not ending in "grok" (a custom items list,
// or not Grok's) is no signal: null. The session name is free text (Grok names
// it from the conversation, the user can rename it), so "Action required"
// counts only with its ⚠ or followed by the spinner, and "Waiting for …" only
// right after the spinner.
const T_SPINNER_RE = /^[\u2801-\u28ff]$/;
const T_ACTION_RE = /^(?:(⚠)\s*)?Action required$/;
const T_WAITING_RE = /^Waiting for (answers|plan approval)\b/;
export function grokTitle(title) {
  const items = clipRow(title).trim().split(" - ").map((t) => t.trim());
  if (items[items.length - 1] !== "grok") return null;
  const last = items.length - 1;
  let i = 0;
  const am = items.length > 1 ? items[0].match(T_ACTION_RE) : null;
  if (am) i++;
  const spinner = i < last && T_SPINNER_RE.test(items[i]);
  if (spinner) i++;
  if (am && (am[1] || spinner)) return { state: "blocked", kind: "approval" };
  if (am) i = 0;  // a session named "Action required" — just a name
  const wait = spinner && i < last ? items[i].match(T_WAITING_RE) : null;
  if (wait) return { state: "blocked", kind: wait[1] === "answers" ? "question" : "plan" };
  return { state: spinner ? "working" : null };
}

// The blink: with focus-events on and the terminal unfocused, Grok's
// "⚠ Action required" item comes and goes, and the frame without it reads like
// a tool running. The detector remembers the last approval title (spinner
// frame aside); the same title without the action item within
// GROK_BLINK_HOLD_MS is that approval still waiting. `held` is the title to
// read in its place (undefined: read the title as it is). The detector uses it
// only over a screen it cannot read — a readable screen decides by itself.
export const GROK_BLINK_HOLD_MS = 5000;
const T_ACTION_PREFIX_RE = /^(?:⚠\s*)?Action required - /;
export function grokTitleHold(memo, title, now) {
  if (title == null) return { memo, held: undefined };
  const key = String(title).replace(/[\u2801-\u28ff]/g, "");
  const t = grokTitle(title);
  if (t?.state === "blocked" && t.kind === "approval") return { memo: { key: key.replace(T_ACTION_PREFIX_RE, ""), at: now }, held: undefined };
  if (memo && key === memo.key && now - memo.at < GROK_BLINK_HOLD_MS) return { memo, held: "⚠ Action required - " + title };
  return { memo: memo && now - memo.at < GROK_BLINK_HOLD_MS ? memo : null, held: undefined };
}

// Where the held title replaces the one on screen: wherever the screen did not
// decide by itself — unreadable, the alternate screen, or a verdict the title made.
export const grokHoldApplies = (snap) => snap.state === "unknown" || !!snap.altScreen || snap.signal === "title";

// The title beside the screen. It only ever adds what the screen cannot see:
//   - blocked (Grok says it waits on an answer) over a screen the reader
//     cannot read (a dialog it cannot parse — on the alternate screen too,
//     where that reads like an editor) or the box composer at rest (a dialog
//     not drawn yet). Never over a screen that reads working: the item is a
//     notification, and one left up after an answer typed with no focus-in must
//     not hold the agent blocked through its turn;
//   - working (spinner) over the box composer at rest — a turn whose screen
//     shows no "Ctrl+c:cancel" yet / any more.
// A blocked screen stands (it carries what the card and the hold need; the
// title says only "grok" over a trust or sign-in screen). No spinner is no
// evidence (a custom items list may drop it): the screen keeps its verdict,
// an unreadable one stays "unknown" (the reducer holds the state and the
// silent-failure warning fires). A blocked verdict the title made over an
// unreadable screen says so (`screenUnknown`) — the detector still counts it
// for that warning: the dialog itself is not being read. A title ending in
// anything but "grok" (classic cursor-agent sets none) is no signal.
function withTitle(snap, opts) {
  if (opts.title == null || snap.state === "blocked") return snap;
  const t = grokTitle(opts.title);
  if (!t || t.state === null) return snap;
  const unread = snap.state === "unknown" || !!snap.altScreen;
  if (t.state === "blocked" && !(unread || (snap.composer && snap.state === null))) return snap;
  if (t.state === "working" && (snap.altScreen || !(snap.composer && (snap.state === null || snap.state === "working")))) return snap;
  const { stale, altScreen, ...rest } = snap;
  const base = { ...rest, dialect: "grok", signal: "title", substatus: null };
  if (t.state === "blocked") return { ...base, state: "blocked", blockReason: "Needs input", cursorDialog: { kind: t.kind }, ...(unread ? { screenUnknown: true } : {}) };
  return { ...base, state: "working", promptVisible: true };
}

/**
 * Cursor's screen → a snap the shared reducer (nextState) understands:
 *   { state: "working", substatus, stale?, promptVisible? }
 *   { state: "blocked", blockReason: "Needs input", cursorDialog }
 *   { state: null, promptVisible: true, substatus: null }     (at the composer)
 *   { state: "unknown" }                                       (nothing recognised)
 * plus `composer` {text, empty} when the composer is the screen, and `footer`
 * {model, contextPct} when the stats row is drawn. opts.title (the pane's
 * title, Grok only) refines it — see withTitle; `signal: "title"` marks a snap
 * the title decided.
 */
export function detectCursorState(rawLines, opts = {}) {
  return withTitle(detectCursorScreen(rawLines, opts), opts);
}

function detectCursorScreen(rawLines, opts) {
  const lines = clipRows(rawLines).map((l) => l.trimEnd());
  const end = lastDrawn(lines);
  // Grok Build draws in the alternate screen unless launched --no-alt-screen
  // (Hadron launches it so; a hand-started one is read there too). Anything
  // else on the alternate screen is a full-screen program (an editor).
  const grok = end >= 0 ? readGrok(lines, end, opts) : null;
  if (grok) return grok;
  if (opts.altScreen) return { state: "working", substatus: { type: "editor" }, stale: false, altScreen: true };
  if (end < 0) return { state: "unknown" };

  const trust = readTrust(lines, end);
  if (trust) return { state: "blocked", blockReason: "Needs input", substatus: null, cursorDialog: trust };
  const approval = readApproval(lines, end);
  if (approval) return { state: "blocked", blockReason: "Needs input", substatus: null, cursorDialog: approval };

  // The composer: the bottom-most "→" row inside the bottom window.
  let ci = -1;
  for (let i = end; i >= Math.max(0, end - BOTTOM_WINDOW); i--) if (COMPOSER_RE.test(lines[i])) { ci = i; break; }
  if (ci < 0) return { state: "unknown" };

  let footer = null;
  for (let i = ci + 1; i <= end; i++) {
    const m = lines[i].match(FOOTER_STATS_RE);
    if (m) { footer = { model: m[1].trim(), contextPct: Math.round(Number(m[2])) }; break; }
  }
  // The composer's own text: its row minus the stop hint, plus wrapped rows
  // (indented, before the first blank row).
  let text = stripStopHint(lines[ci].match(COMPOSER_RE)[1]).trim();
  for (let i = ci + 1; i <= end && lines[i].trim() && /^\s{3,}\S/.test(lines[i]) && !FOOTER_STATS_RE.test(lines[i]); i++) text += " " + lines[i].trim();
  const composer = { text, empty: CURSOR_PLACEHOLDERS.includes(text) };
  const base = { composer, footer };

  if (STOP_HINT_RE.test(lines[ci])) return { ...base, state: "working", substatus: null, promptVisible: true };
  // A spinner line right above the composer without the stop hint (a narrow
  // pane can push the hint off the row): working, but only on fresh content —
  // a spinner frozen above an idle composer is a ghost.
  for (let i = ci - 1; i >= Math.max(0, ci - 6); i--) {
    if (SPINNER_RE.test(lines[i])) return { ...base, state: "working", substatus: null, stale: true, promptVisible: true };
    if (lines[i].trim() && !/^[│┌└┐┘─\s]/.test(lines[i])) break;
  }
  return { ...base, state: null, promptVisible: true, substatus: null };
}

// ── Process identity ────────────────────────────────────────────────────────
// Linux shows `cursor-agent` as the pane command; macOS shows `node` (the
// launcher execs bundled node), so there the pane's process tree is asked: a
// process whose args name cursor-agent's versioned index.js under the pane's
// shell (depth ≤ 3) IS cursor-agent.
// Grok Build is a native binary installed as ~/.grok/bin/agent-host with
// cursor-agent / agent / grok symlinks to it: the pane command is whichever name
// launched it.
export const CURSOR_CMD_RE = /^(cursor-agent|agent|agent-host|grok)$/;
// argv[0] is cursor-agent (by path or name), or an argument is its versioned
// index.js run by node (flags allowed between) — never a tool whose arguments
// merely name cursor-agent or its install dir (grep, cat, ls under the pane).
export const CURSOR_ARGS_RE = /^(?:\S*\/)?node(?:\s+-\S+)*\s+\S*cursor-agent\/versions\/[^/\s]+\/index\.js(?:\s|$)|^(?:\S*\/)?(?:cursor-agent|agent-host|grok)(?:\s|$)/;
const TREE_CMD_RE = /^(node|cursor-agent|agent|agent-host|grok)$/;

export const cursorCmdCandidate = (cmd) => TREE_CMD_RE.test(String(cmd || "").trim());

// Pure: `ps -A -o pid=,ppid=,args=` output + the pane's pid → true when a
// cursor-agent process lives under it (the pane pid itself included).
export function cursorUnderPid(psOut, panePid, depth = 3, argsRe = CURSOR_ARGS_RE) {
  const kids = new Map();
  const args = new Map();
  for (const line of String(psOut || "").split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]), ppid = Number(m[2]);
    args.set(pid, m[3]);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  let level = [Number(panePid)];
  for (let d = 0; d <= depth && level.length; d++) {
    for (const pid of level) if (argsRe.test(args.get(pid) || "")) return true;
    level = level.flatMap((p) => kids.get(p) || []);
  }
  return false;
}

export function psTable(exec = execFile) {
  return new Promise((resolve) => {
    exec("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { timeout: 3000, maxBuffer: 8 << 20 }, (err, out) => resolve(err ? null : String(out)));
  });
}

// Where cursor-agent lives, decided once at boot: $HADRON_CURSOR_AGENT (tests),
// then PATH, then ~/.local/bin (its installer's home — a launchd-started server
// on macOS has no ~/.local/bin on PATH). The launcher types this absolute path,
// so the pane's shell PATH never matters. null = not installed (doctor row).
export function resolveCursorAgent(env = process.env) {
  const exe = (p) => { try { if (!statSync(p).isFile()) return false; accessSync(p, fsc.X_OK); return true; } catch { return false; } };
  if (env.HADRON_CURSOR_AGENT) return isAbsolute(env.HADRON_CURSOR_AGENT) && exe(env.HADRON_CURSOR_AGENT) ? env.HADRON_CURSOR_AGENT : null;
  // Absolute PATH entries only: the result is typed into a pane with its own cwd.
  for (const dir of String(env.PATH || "").split(delimiter)) if (isAbsolute(dir) && exe(join(dir, "cursor-agent"))) return join(dir, "cursor-agent");
  const local = join(env.HOME || homedir(), ".local", "bin", "cursor-agent");
  return exe(local) ? local : null;
}

// Which CLI a cursor launcher runs: "grok" when the binary (symlinks resolved)
// is Grok Build's agent-host, else "classic" (the node cursor-agent). Decides
// the launch flags: Grok's --resume refuses an id it has never seen, a new
// conversation takes --session-id; classic --resume creates it.
export function cursorDialect(bin) {
  if (!bin) return "classic";
  let real = bin;
  try { real = realpathSync(bin); } catch {}
  return /^(agent-host|grok)(?:-[\w.-]+)?$/.test(basename(real)) ? "grok" : "classic";
}

// A launcher's argv → its dialect: argv[0] as given when absolute, else the
// first absolute PATH entry holding it (a wrapper script reads "classic").
export function launcherDialect(argv, env = process.env) {
  const bin = Array.isArray(argv) ? argv[0] : null;
  if (!bin) return "classic";
  if (isAbsolute(bin)) return cursorDialect(bin);
  if (bin.includes("/")) return "classic";
  // Resolved like resolveCursorAgent: absolute PATH entries, then ~/.local/bin
  // (a launchd / systemd server's PATH often lacks it).
  const dirs = [...String(env.PATH || "").split(delimiter), join(env.HOME || homedir(), ".local", "bin")];
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue;
    try { if (statSync(join(dir, bin)).isFile()) return cursorDialect(join(dir, bin)); } catch {}
  }
  return "classic";
}

// Why a paste into this cursor screen must wait (null = safe): Enter on the
// approval box ANSWERS it ("Run (once)" — V0, the text is lost), an unknown
// screen is never typed into, and text already in the box would join the
// paste into one message. Mid-turn with an empty box is fine: cursor-agent
// queues it as a follow-up and sends it after the turn.
export function cursorPasteHold(snap) {
  if (!snap || snap.state === "unknown") return "cursor-agent shows a screen Hadron cannot read";
  if (snap.state === "blocked") {
    const k = snap.cursorDialog?.kind;
    return k === "trust" ? "cursor-agent is asking whether to trust this folder"
      : k === "login" ? "cursor-agent is waiting for a sign-in"
      : k === "question" ? "cursor-agent is asking a question"
      : k === "plan" ? "cursor-agent is waiting for a plan approval"
      : "cursor-agent is waiting for an approval";
  }
  if (snap.altScreen && snap.dialect !== "grok") return "cursor-agent's pane is in a full-screen program";
  if (!snap.composer || !snap.composer.empty) return "cursor-agent's input box holds text — a paste would join it";
  return null;
}
