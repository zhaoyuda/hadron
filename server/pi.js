// Pi backend (Pi coding agent, `pi`, @earendil-works/pi-coding-agent) — screen
// reading, process identity, the session store and the launch flags.
//
// The record's `backend: "pi"` picks this reader (state-detector.js). Hadron
// launches Pi as `pi --tui-mode regular --session-id <uuid>`: regular mode
// draws inline (the transcript stays in the pane's scrollback, no alternate
// screen) and --session-id opens the cwd's session with that id, creating it
// when there is none — so the same line resumes it (Pi's own --resume opens a
// picker). Hadron picks the id at launch: identity "authoritative".
//
// Screens (Pi 1.8, regular mode, fixtures test/unit/fixtures/pi/):
//   composer   the editor between two full-width ──── rules, the cwd line and a
//              stats footer under them ("↑1.2k ↓27 … 0.9%/128k (auto)   <model>");
//              empty = blank rows (no placeholder)
//   working    the top rule carries the status: "── ⠹ Working ────…" (also
//              "Retrying (1/3) in 5s…", "Auto-compacting…", "Summarizing branch…")
//   dialog     an extension's ctx.ui.confirm / select / input replaces the editor
//              between the rules: a title, an optional description, options
//              ("→ Yes" marked, "  No"), and a hint row ending "… escape/ctrl+c
//              cancel" — blocked "Needs input". Pi asks nothing on its own (no
//              tool approvals); only extensions do.
// Everything is anchored on the BOTTOM of the pane: the last ──── rule within
// the last drawn rows is the editor's lower edge. Anything else while Pi runs is
// "unknown": the reducer holds its state and the detector says so (warnOnce +
// `hadron doctor`).
import { accessSync, statSync, readdirSync, readFileSync, openSync, readSync, closeSync, realpathSync, constants as fsc } from "fs";
import { join, delimiter, isAbsolute, dirname, basename } from "path";
import { homedir } from "os";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";
import { verifyHookClaim } from "./checkpoint.js";
import { clipRows } from "./pane-rows.js";

const RULE_RE = /^─{20,}$/;
const STATUS_BORDER_RE = /^─{1,4} (\S) (\S.*)$/;
// The status text of a STATUS_BORDER_RE match without the rule drawn after it
// (by hand: a lazy body before `\s*─*$` backtracks over long blank runs).
function borderStatus(body) {
  let e = body.length;
  while (e > 1 && body[e - 1] === "─") e--;
  return body.slice(0, e).trimEnd() || body[0];
}
const HINT_CANCEL_RE = /(?:^|\s)\S*\besc(?:ape)?\b\S*\s+cancel\b/i;
const OPTION_MARK_RE = /^\s{0,3}→ (.*)$/;
const CONTEXT_RE = /(\d{1,3}(?:\.\d+)?)%\/(\d+(?:\.\d+)?[kM]?)\b/;
const MODEL_RE = /\s{2,}(\S+)\s*$/;
const BOTTOM_WINDOW = 8;    // drawn rows the editor's lower rule must sit in
const BOX_WINDOW = 60;      // rows a dialog may span above it

function lastDrawn(lines) {
  let end = lines.length - 1;
  while (end >= 0 && !lines[end].trim()) end--;
  return end;
}

// An extension dialog's rows (between the rules, blank rows kept) → {kind,
// title, question, options[{label, selected}]} or null.
function readDialog(rows) {
  const drawn = rows.map((r, i) => [r, i]).filter(([r]) => r.trim());
  if (!drawn.length) return null;
  const [hint, hi] = drawn[drawn.length - 1];
  if (!HINT_CANCEL_RE.test(hint)) return null;
  const body = drawn.filter(([, i]) => i < hi);
  if (!body.length) return null;
  const title = body[0][0].trim();
  const sel = body.findIndex(([r]) => OPTION_MARK_RE.test(r));
  if (sel < 0) {
    // ctx.ui.input / editor: a text field, no options.
    return { kind: "input", title, question: body.slice(1).map(([r]) => r.trim()).join("\n"), options: [] };
  }
  // The option block: the contiguous drawn rows around the marked one.
  let a = sel, b = sel;
  while (a - 1 > 0 && body[a - 1][1] === body[a][1] - 1) a--;
  while (b + 1 < body.length && body[b + 1][1] === body[b][1] + 1) b++;
  const options = body.slice(a, b + 1).map(([r]) => {
    const m = r.match(OPTION_MARK_RE);
    return { label: (m ? m[1] : r).trim(), selected: !!m };
  });
  const question = body.slice(1, a).map(([r]) => r.trim()).join("\n");
  const labels = options.map((o) => o.label).join("|");
  return { kind: labels === "Yes|No" ? "confirm" : "select", title, question, options };
}

export function detectPiState(rawLines, opts = {}) {
  const lines = clipRows(rawLines).map((l) => l.trimEnd());
  if (opts.altScreen) return { state: "working", substatus: { type: "editor" }, stale: false, altScreen: true };
  const end = lastDrawn(lines);
  if (end < 0) return { state: "unknown" };
  let lo = -1;
  for (let i = end; i >= Math.max(0, end - BOTTOM_WINDOW); i--) if (RULE_RE.test(lines[i])) { lo = i; break; }
  if (lo < 0) return { state: "unknown" };
  let hi = -1;
  for (let i = lo - 1; i >= Math.max(0, lo - BOX_WINDOW); i--) if (RULE_RE.test(lines[i]) || STATUS_BORDER_RE.test(lines[i])) { hi = i; break; }
  if (hi < 0) return { state: "unknown" };

  let footer = null;
  for (let i = lo + 1; i <= end; i++) {
    const m = lines[i].match(CONTEXT_RE);
    if (m) { footer = { contextPct: Math.round(Number(m[1])), model: lines[i].match(MODEL_RE)?.[1] ?? null }; break; }
  }
  const rows = lines.slice(hi + 1, lo);
  const dialog = readDialog(rows);
  if (dialog) return { state: "blocked", blockReason: "Needs input", substatus: null, piDialog: dialog, footer };

  const text = rows.map((r) => r.trim()).filter(Boolean).join("\n");
  const base = { composer: { text, empty: !text }, footer, promptVisible: true };
  const status = lines[hi].match(STATUS_BORDER_RE);
  if (status) return { ...base, state: "working", substatus: null, stale: false, status: borderStatus(status[2]) };
  return { ...base, state: null, substatus: null };
}

// Why a paste into this Pi screen must wait (null = safe). Enter on an
// extension dialog answers it; an unknown screen is never typed into; text in
// the editor would join the paste. Mid-turn with an empty editor is fine: Pi
// queues it as a steering message for after the current tool calls.
export function piPasteHold(snap) {
  if (!snap || snap.state === "unknown") return "Pi shows a screen Hadron cannot read";
  if (snap.state === "blocked") return snap.piDialog?.kind === "input" ? "Pi is asking for input" : "Pi is waiting for an answer to a dialog";
  if (snap.altScreen) return "Pi's pane is in a full-screen program";
  if (!snap.composer || !snap.composer.empty) return "Pi's input box holds text — a paste would join it";
  return null;
}

// ── Process identity ────────────────────────────────────────────────────────
// Pi sets process.title = "pi": Linux shows `pi` as the pane command. macOS
// shows `node` (or `bun` for the standalone build), so there the pane's process
// tree is asked for a process whose args are `pi …` or node running Pi's cli.js.
export const PI_CMD_RE = /^pi$/;
export const PI_ARGS_RE = /^(?:\S*\/)?pi(?:\s|$)|^(?:\S*\/)?(?:node|bun)(?:\s+-\S+)*\s+\S*(?:pi-coding-agent\/dist\/(?:bundle\/)?cli\.js|\/pi)(?:\s|$)/;
const TREE_CMD_RE = /^(node|bun|pi)$/;
export const piCmdCandidate = (cmd) => TREE_CMD_RE.test(String(cmd || "").trim());

// Where pi lives, decided once at boot: $HADRON_PI (tests), then PATH, then
// ~/.local/bin and npm's usual global bins (a launchd-started server's PATH is
// short). null = not installed (doctor row).
export function resolvePi(env = process.env) {
  const exe = (p) => { try { if (!statSync(p).isFile()) return false; accessSync(p, fsc.X_OK); return true; } catch { return false; } };
  if (env.HADRON_PI) return isAbsolute(env.HADRON_PI) && exe(env.HADRON_PI) ? env.HADRON_PI : null;
  const home = env.HOME || homedir();
  const dirs = [...String(env.PATH || "").split(delimiter), join(home, ".local", "bin"), join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) if (isAbsolute(dir) && exe(join(dir, "pi"))) return join(dir, "pi");
  return null;
}

// ── Session store ───────────────────────────────────────────────────────────
// <PI_CODING_AGENT_SESSION_DIR | settings sessionDir | <agentDir>/sessions>/
//   --<cwd, leading separator dropped, / \ : → ->--/<ISO stamp>_<id>.jsonl
// The first line is the header {type:"session", id, cwd}. Read with the
// server's environment: a pane whose shell sets PI_CODING_AGENT_DIR differently
// is not followed (doctor's red "session missing" row says where it looked).
const SESSION_ID_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$/;
const HEAD_BYTES = 2 << 20;

export function piAgentDir(env = process.env, home = homedir()) {
  return env.PI_CODING_AGENT_DIR && isAbsolute(env.PI_CODING_AGENT_DIR) ? env.PI_CODING_AGENT_DIR : join(home, ".pi", "agent");
}
export function piSessionRoot(env = process.env, home = homedir()) {
  if (env.PI_CODING_AGENT_SESSION_DIR && isAbsolute(env.PI_CODING_AGENT_SESSION_DIR)) return env.PI_CODING_AGENT_SESSION_DIR;
  const agentDir = piAgentDir(env, home);
  try {
    const s = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
    if (typeof s?.sessionDir === "string" && isAbsolute(s.sessionDir)) return s.sessionDir;
  } catch {}
  return join(agentDir, "sessions");
}
export const piCwdSlug = (cwd) => `--${String(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
export const piSessionsDir = (cwd, root = piSessionRoot()) => join(root, piCwdSlug(cwd));

const samePath = (a, b) => {
  if (a === b) return true;
  try { return realpathSync(a) === realpathSync(b); } catch { return false; }
};

function readHead(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf-8");
  } catch { return null; } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

// One session file → {file, hasConversation, updatedAtMs} | null (missing,
// unreadable, a header for another id or cwd).
function fileMeta(file, cwd, id) {
  let st;
  try { st = statSync(file); if (!st.isFile()) return null; } catch { return null; }
  const head = readHead(file);
  if (head === null) return null;
  let header;
  try { header = JSON.parse(head.slice(0, head.indexOf("\n") >= 0 ? head.indexOf("\n") : head.length)); } catch { return null; }
  if (!header || header.type !== "session" || header.id !== id) return null;
  if (typeof header.cwd === "string" && !samePath(header.cwd, cwd)) return null;
  // A turn: a user message entry (the system message comes first and can be long).
  const hasConversation = /"type":"message"[^\n]*"role":"user"/.test(head);
  return { file, hasConversation, updatedAtMs: st.mtimeMs };
}

function sessionFiles(cwd, root) {
  try { return readdirSync(piSessionsDir(cwd, root)).filter((n) => n.endsWith(".jsonl")); } catch { return []; }
}
const idOf = (name) => { const m = name.match(/_([^_/]+)\.jsonl$/); return m && SESSION_ID_RE.test(m[1]) ? m[1] : null; };

export function piSessionMeta(cwd, id, root = piSessionRoot()) {
  if (!cwd || !SESSION_ID_RE.test(String(id))) return null;
  for (const name of sessionFiles(cwd, root)) {
    if (idOf(name) !== id) continue;
    const m = fileMeta(join(piSessionsDir(cwd, root), name), cwd, id);
    if (m) return m;
  }
  return null;
}

// The session in this cwd with the latest write at or after sinceMs that has a turn.
export function newestPiSession(cwd, sinceMs = 0, root = piSessionRoot()) {
  if (!cwd) return null;
  const dir = piSessionsDir(cwd, root);
  const cands = [];
  for (const name of sessionFiles(cwd, root)) {
    const id = idOf(name);
    if (!id) continue;
    try { const t = statSync(join(dir, name)).mtimeMs; if (t >= sinceMs) cands.push({ name, id, t }); } catch {}
  }
  cands.sort((a, b) => b.t - a.t);
  for (const c of cands) {
    const m = fileMeta(join(dir, c.name), cwd, c.id);
    if (m && m.hasConversation) return { chatId: c.id, updatedAtMs: m.updatedAtMs };
  }
  return null;
}

// The store the cursor tracker / resume / doctor read (cursor-resume.js cursorStore shape).
export function piStore() {
  return {
    dialect: "pi",
    meta: (cwd, id) => piSessionMeta(cwd, id),
    newest: (cwd, since) => newestPiSession(cwd, since),
    exists: (cwd, id) => piSessionMeta(cwd, id) !== null,
    where: (cwd) => piSessionsDir(cwd),
    file: (cwd, id) => piSessionMeta(cwd, id)?.file ?? null,
  };
}

// The flags Hadron launches (and resumes) Pi with; the id goes after them.
export const PI_LAUNCH_FLAGS = ["--tui-mode", "regular"];

// Is Pi the pane's process? The pane command on Linux; elsewhere the detector's
// process-tree answer from the previous tick (session.cursorProc — the field
// serves every screen-read backend).
export function piIsUp(cmd, session) {
  const c = String(cmd || "").trim();
  if (PI_CMD_RE.test(c)) return true;
  return !!c && session.cursorProc === true;
}

// ── Hadron's Pi extension (extensions/pi/hadron.ts) ──────────────────────
// Loaded with `-e` on every launch and resume; it POSTs Pi's own lifecycle
// events to /api/hook/pi-event. The file ships with Hadron, so its path is
// this checkout's.
export const PI_EXTENSION = join(dirname(dirname(fileURLToPath(import.meta.url))), "extensions", "pi", "hadron.ts");

// Is <pid> a live Pi process? For verifyHookClaim's ancestry walk (its
// `claude` field means "the program the claim is about"): Linux reads
// /proc/<pid>/comm (process.title "pi") and cmdline, elsewhere `ps -o args=`.
export function piIdentity(pid, platform = process.platform) {
  if (platform === "linux") {
    let comm;
    try { comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim(); } catch { return { alive: false, claude: false, start: null }; }
    let args = "";
    try { args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" "); } catch {}
    return { alive: true, claude: PI_CMD_RE.test(comm) || PI_ARGS_RE.test(args), start: null };
  }
  try {
    const args = execFileSync("ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!args) return { alive: false, claude: false, start: null };
    return { alive: true, claude: PI_ARGS_RE.test(args) || PI_CMD_RE.test(basename(args.split(" ")[0])), start: null };
  } catch { return { alive: false, claude: false, start: null }; }
}

// An event claim: the extension runs INSIDE pi, so the claimant pid must be a
// live pi itself, and the only pi between it and the pane's process.
export function verifyPiClaim({ panes, pane, pid, identity = piIdentity, parent }) {
  const me = identity(pid);
  if (!me.alive || !me.claude) return { ok: false, reason: "the claimant pid is not a live pi process" };
  const v = verifyHookClaim({ panes, pane, hookPid: pid, identity, parent, includeSelf: true });
  return v.ok ? v : { ok: false, reason: v.reason.replace(/claude/g, "pi") };
}

// One event from the extension → what it says about the agent, or { error }.
// `at` is the extension's clock (ms); a claim from the future is refused, and
// an accepted one is clamped to the server's clock (a skewed claim cannot make
// the next real event look older than it). session_shutdown means "exited"
// only when Pi quits — reload / new / resume / fork are followed by a
// session_start in the same process. ui_prompt_end has no state of its own:
// nextPiEvent puts back the run's (a dialog outside a run returns to the prompt).
export const PI_EVENTS = {
  session_start: "prompt", agent_start: "working", ui_prompt_start: "blocked",
  ui_prompt_end: null, agent_settled: "prompt", session_shutdown: "exited",
};
const PI_DIALOG_KINDS = new Set(["confirm", "select", "input", "editor"]);
const PI_START_REASONS = new Set(["startup", "reload", "new", "resume", "fork"]);
const PI_SHUTDOWN_REASONS = new Set(["quit", "reload", "new", "resume", "fork"]);
export function validatePiEvent(b, now = Date.now(), skewMs = 5000) {
  if (!b || typeof b !== "object") return { error: "body must be an object" };
  if (!Object.hasOwn(PI_EVENTS, b.event)) return { error: `event must be one of ${Object.keys(PI_EVENTS).join(", ")}` };
  if (typeof b.pane !== "string" || !/^%\d+$/.test(b.pane)) return { error: "pane must be a tmux pane id (%N)" };
  const pid = Number(b.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { error: "pid must be a positive integer" };
  const at = Number(b.at);
  if (!Number.isFinite(at) || at <= 0) return { error: "at must be a timestamp (ms)" };
  if (at > now + skewMs) return { error: "at is in the future" };
  const ev = { event: b.event, state: PI_EVENTS[b.event], at: Math.min(at, now) };
  if (b.event === "agent_settled" && b.aborted === true) ev.aborted = true;
  if (b.event === "session_start" && PI_START_REASONS.has(b.reason)) ev.reason = b.reason;
  if (b.event === "session_shutdown") {
    ev.reason = PI_SHUTDOWN_REASONS.has(b.reason) ? b.reason : "quit";
    if (ev.reason !== "quit") ev.state = "prompt";
  }
  if (b.event === "ui_prompt_start") {
    if (PI_DIALOG_KINDS.has(b.kind)) ev.kind = b.kind;
    const title = typeof b.title === "string" ? b.title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").trim().slice(0, 200) : "";
    if (title) ev.title = title;
  }
  return { ev, pane: b.pane, pid };
}

// The agent's event record after one more event: `run` = inside an agent run
// (agent_start … agent_settled), so the end of a dialog puts back working
// inside a run and the prompt outside one.
export function nextPiEvent(prev, ev) {
  const run = ev.event === "agent_start" ? true
    : ev.event === "agent_settled" || ev.event === "session_start" || ev.event === "session_shutdown" ? false
    : prev?.run === true;
  const state = ev.event === "ui_prompt_end" ? (run ? "working" : "prompt") : ev.state;
  return { ...ev, state, run };
}

// A session switch inside Pi (/new, /resume, /fork): session_start with that
// reason names the session the pane now works in.
export const piSessionSwitch = (ev) => ev.event === "session_start" && (ev.reason === "new" || ev.reason === "resume" || ev.reason === "fork");

// The screen's verdict against the extension's last event. The screen stays
// the authority wherever it reads something; the event fills in where it
// cannot ("unknown": a screen the reader does not know). Returns
// { snap, agree } — agree null when there is nothing to compare (no event,
// an unreadable screen, the alternate screen, an event too fresh for the
// screen to have caught up, or Pi gone).
// An event older than PI_EVENT_FILL_MS fills nothing: a lost agent_settled
// (fire-and-forget POSTs) must not read an unknown screen as working forever.
export const PI_EVENT_SETTLE_MS = 3000;
export const PI_EVENT_FILL_MS = 10 * 60 * 1000;
export function reconcilePiEvent(snap, ev, now = Date.now()) {
  if (!ev || ev.state === "exited") return { snap, agree: null };
  const screen = snap.state === "working" ? "working" : snap.state === "blocked" ? "blocked" : snap.state === null ? "prompt" : null;
  if (screen === null) {
    if (snap.altScreen || snap.state !== "unknown" || now - ev.at > PI_EVENT_FILL_MS) return { snap, agree: null };
    const filled = ev.state === "working" ? { state: "working", stale: false, source: "events" }
      : ev.state === "blocked" ? { state: "blocked", blockReason: "Needs input", source: "events", piDialog: { kind: ev.kind || "confirm", title: ev.title || "", question: "", options: [] } }
      : { state: null, promptVisible: false, source: "events" };
    return { snap: filled, agree: null };
  }
  if (now - ev.at < PI_EVENT_SETTLE_MS) return { snap, agree: null };
  return { snap, agree: screen === ev.state };
}
