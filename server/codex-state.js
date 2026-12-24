// Codex (OpenAI's codex CLI, TUI 0.17x) as a screen-read backend: its state is
// read from its own screen and terminal title (like cursor-agent and Pi —
// state-detector.js SCREEN_BACKENDS), its identity from the rollout files it
// writes (CODEX_HOME/sessions/YYYY/MM/DD/rollout-<start>-<id>.jsonl), and it
// is resumed with `codex resume <id>`.
//
// The screen (codex draws on the alternate screen, so that is no signal):
//   at rest   ──── rule / "› <draft or placeholder>" / ──── rule / footer
//             "  <model> <effort> · <cwd> · <thread>" / a hint row
//   working   "• Working (4s • esc to interrupt)" (or a reasoning header in
//             its place) a few rows above the upper rule — the box stays
//   approval  "Would you like to run the following command?" … numbered
//             options "› 1. Yes, proceed (y)", the last row "Press enter to
//             confirm or esc to cancel" — no composer
//   trust     "Trust this folder? …" options, "enter continue · esc back"
// The title: "⠸ <thread> | <project>" while working (a braille spinner first),
// "[ ! ] Action Required | …" (blinking to "[ . ]") while an approval waits.
import { readdirSync, statSync, openSync, readSync, closeSync, realpathSync, accessSync, constants } from "fs";
import { join, isAbsolute, delimiter } from "path";
import { homedir } from "os";
import { clipRow, clipRows } from "./pane-rows.js";

const RULE_RE = /^─{8,}$/;
const PROMPT_RE = /^›(?:\s(.*))?$/;
const WORKING_RE = /^[•◦·]\s.*\(\d+[smh][^)]*esc to interrupt\)/;
const CONFIRM_RE = /^\s*Press enter to confirm or esc to cancel\b/;
const TRUST_HINT_RE = /^\s*enter continue\s+·\s+esc back\b/;
const OPTION_RE = /^\s*(›\s*)?(\d{1,2})\.\s+(.*)$/;
const CONTEXT_RE = /(\d{1,3})% context left/;
const SPINNER_RE = /^[⠁-⣿]/;
// The only two placeholders in codex 0.174 (checked in the binary's strings).
export const CODEX_PLACEHOLDERS = ["Ask Codex to do anything", "Ask a follow-up question"];
// Rows the composer box may sit above the last drawn row (footer + hint rows),
// rows the status line may sit above the box (queued-message previews "↳ …"
// sit between them). A draft may take the whole screen.
const BOX_BOTTOM_WINDOW = 6, STATUS_WINDOW = 24;

const lastDrawn = (lines) => { for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return i; return -1; };

// "[ ! ] Action Required | thread | project" (either blink frame) → approval;
// a braille spinner first → working; any other title → no signal.
export function codexTitle(title) {
  const t = clipRow(title).trim();
  if (!t) return null;
  if (/^\[\s*[!.]\s*\]\s*Action Required\b/.test(t)) return "approval";
  if (SPINNER_RE.test(t)) return "working";
  return null;
}

// Numbered option rows read upward from `end` (inclusive); wrapped rows of a
// long option belong to the option above them.
function readOptions(lines, end, floor) {
  const options = [];
  let i = end, extra = [];
  for (; i >= floor; i--) {
    const l = lines[i];
    if (!l.trim()) { if (options.length) break; continue; }
    const m = l.match(OPTION_RE);
    if (m) {
      options.unshift({ n: Number(m[2]), label: [m[3].trim(), ...extra].join(" ").replace(/\s+/g, " "), selected: !!m[1] });
      extra = [];
      continue;
    }
    if (!options.length && !/^\s{2,}\S/.test(l)) break;
    if (/^\s{4,}\S/.test(l)) { extra.unshift(l.trim()); continue; }
    break;
  }
  if (!options.length) return null;
  // The key codex names after a label ("Yes, proceed (y)") is its shortcut.
  for (const o of options) {
    const k = o.label.match(/\s\((y|p|a|n|esc)\)$/);
    if (k) { o.key = k[1]; o.label = o.label.slice(0, k.index); } else o.key = null;
  }
  return { options, top: i + 1 };
}

function readDialog(lines, end, kind) {
  // Hint row last; options right above it (blank rows between skipped).
  let j = end - 1;
  while (j >= 0 && !lines[j].trim()) j--;
  const r = readOptions(lines, j, Math.max(0, j - 20));
  if (!r || !r.options.some((o) => o.selected)) return null;
  // The question: "Would you like to …" / "Trust this folder? …" — the nearest
  // such row above the options, else the first text row of the dialog.
  let question = null;
  for (let i = r.top - 1; i >= Math.max(0, r.top - 40); i--) {
    const t = lines[i].trim();
    if (/^(Would you like to|Trust this folder\?|Do you want to|Allow )/.test(t)) { question = t.slice(0, 300); break; }
  }
  return { kind, question, options: r.options };
}

export function detectCodexState(rawLines, opts = {}) {
  const lines = clipRows(rawLines).map((l) => l.replace(/\s+$/, ""));
  const title = codexTitle(opts.title);
  const end = lastDrawn(lines);
  if (end < 0) return { state: "unknown" };

  if (CONFIRM_RE.test(lines[end])) {
    const d = readDialog(lines, end, "approval");
    if (d) return { state: "blocked", blockReason: "Needs input", substatus: null, codexDialog: d };
  }
  if (TRUST_HINT_RE.test(lines[end])) {
    const d = readDialog(lines, end, "trust");
    if (d) return { state: "blocked", blockReason: "Needs input", substatus: null, codexDialog: d };
  }

  // The composer: the lowest ──── rule near the bottom with a "›" row above it
  // under another rule.
  let lo = -1, hi = -1;
  for (let i = end; i >= Math.max(0, end - BOX_BOTTOM_WINDOW); i--) {
    if (!RULE_RE.test(lines[i])) continue;
    for (let k = i - 1; k >= 0; k--) if (RULE_RE.test(lines[k])) { hi = k; break; }
    if (hi >= 0 && PROMPT_RE.test(lines[hi + 1] || "")) { lo = i; break; }
    hi = -1;
  }
  if (lo < 0) {
    // A screen the reader does not know: the title can still say "needs you".
    if (title === "approval") return { state: "blocked", blockReason: "Needs input", substatus: null, codexDialog: { kind: "approval", question: null, options: [] }, signal: "title", screenUnknown: true };
    return { state: "unknown" };
  }

  const first = lines[hi + 1].match(PROMPT_RE)[1] ?? "";
  const rest = lines.slice(hi + 2, lo).map((r) => r.replace(/^ {2}/, ""));
  let text = [first, ...rest].join("\n").replace(/\s+$/, "");
  if (CODEX_PLACEHOLDERS.includes(text.trim())) text = "";
  let footer = null;
  if (lines[lo + 1] && /\S/.test(lines[lo + 1])) {
    const f = lines[lo + 1].trim();
    const cm = lines.slice(lo + 1, end + 1).join("\n").match(CONTEXT_RE);
    footer = { model: f.split(" · ")[0] || null, contextPct: cm ? 100 - Math.min(100, Number(cm[1])) : null };
  }
  const base = { composer: { text, empty: !text }, footer, promptVisible: true };
  for (let i = hi - 1; i >= Math.max(0, hi - STATUS_WINDOW); i--) {
    if (WORKING_RE.test(lines[i])) return { ...base, state: "working", substatus: null, stale: false, status: lines[i].replace(/^[•◦·]\s+/, "").slice(0, 200) };
  }
  if (title === "approval") return { ...base, state: "blocked", blockReason: "Needs input", substatus: null, codexDialog: { kind: "approval", question: null, options: [] }, signal: "title" };
  if (title === "working") return { ...base, state: "working", substatus: null, stale: false, signal: "title" };
  return { ...base, state: null, substatus: null };
}

// null = safe to paste. Only into an empty composer — mid-turn included (codex
// takes the text into the running turn).
export function codexPasteHold(snap) {
  if (!snap || snap.state === "unknown") return "codex shows a screen Hadron cannot read";
  if (snap.state === "blocked") return snap.codexDialog?.kind === "trust" ? "codex is asking whether to trust this folder" : "codex is waiting for an approval";
  if (!snap.composer || !snap.composer.empty) return "codex's input box holds text — a paste would join it";
  return null;
}

// ── Process identity ────────────────────────────────────────────────────────
// The npm wrapper (node …/@openai/codex/bin/codex.js) spawns the native binary
// …/vendor/<triple>/bin/codex as its child: the pane command is node, the
// process-tree lookup (cursorProc) finds either.
export const CODEX_CMD_RE = /^codex$/;
export const CODEX_ARGS_RE = /^(?:\S*\/)?codex(?:\s|$)|^(?:\S*\/)?(?:node|bun)(?:\s+-\S+)*\s+\S*@openai\/codex\/bin\/codex\.js(?:\s|$)/;
const TREE_CMD_RE = /^(node|bun|codex)$/;
export const codexCmdCandidate = (cmd) => TREE_CMD_RE.test(String(cmd || "").trim());

export function codexIsUp(cmd, session) {
  const c = String(cmd || "").trim();
  if (CODEX_CMD_RE.test(c)) return true;
  return !!c && session.cursorProc === true;
}

export function resolveCodex(env = process.env) {
  const exe = (p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
  if (env.HADRON_CODEX) return isAbsolute(env.HADRON_CODEX) && exe(env.HADRON_CODEX) ? env.HADRON_CODEX : null;
  const home = env.HOME || homedir();
  const dirs = [...String(env.PATH || "").split(delimiter), join(home, ".local", "bin"), join(home, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const dir of dirs) if (isAbsolute(dir) && exe(join(dir, "codex"))) return join(dir, "codex");
  return null;
}

// ── Rollout store ───────────────────────────────────────────────────────────
// A rollout is written from the first turn on; its first line is session_meta
// {id, cwd, originator, source, …}. Only an interactive session counts: the
// TUI's (originator "codex-tui", source a string — "cli" when started from the
// command line, "vscode" when opened from 0.174's Agent Command Center home
// screen), or source "cli" from a writer without an originator. `codex exec`
// runs (source "exec", originator "codex_exec" — reviews another agent starts
// in the same folder) and sub-agent threads (source {subagent: …}) are never
// this agent's, nor is any other source (allowlisted, not open-ended).
export function interactiveRollout(p) {
  if (!p || typeof p.source !== "string") return false;
  if (p.source === "cli") return true;
  return p.originator === "codex-tui" && p.source === "vscode";
}
const ROLLOUT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLLOUT_NAME_RE = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const HEAD_BYTES = 256 << 10;
export const codexHome = (env = process.env, home = homedir()) => (env.CODEX_HOME && isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : join(home, ".codex"));
export const codexSessionsDir = (ch = codexHome()) => join(ch, "sessions");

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

// Every rollout file, newest day directory first: [{file, id}]. Every day is
// walked: a directory is named by the session's START date and `codex resume`
// keeps appending to that file, so last week's session can be today's newest.
function rolloutFiles(root) {
  const out = [];
  const sub = (d) => { try { return readdirSync(d).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return []; } };
  for (const y of sub(root)) for (const m of sub(join(root, y))) for (const d of sub(join(root, y, m))) {
    let names;
    try { names = readdirSync(join(root, y, m, d)); } catch { continue; }
    for (const n of names) { const r = n.match(ROLLOUT_NAME_RE); if (r) out.push({ file: join(root, y, m, d, n), id: r[1] }); }
  }
  return out;
}

// One rollout → {file, hasConversation, updatedAtMs} | null (missing, another
// id or cwd, not an interactive session).
// session_meta never changes once written, so what it says is cached per file
// (a torn first line is not cached — asked again next time).
const headCache = new Map();   // file → {id, cwd, source, originator} | false
const HEAD_CACHE_MAX = 4096;
function sessionMeta(file) {
  if (headCache.has(file)) return headCache.get(file);
  const head = readHead(file);
  if (head === null) return null;
  const nl = head.indexOf("\n");
  if (nl < 0 && head.length < HEAD_BYTES) return null; // first line not written whole yet
  let rec = null;
  try { rec = JSON.parse(nl >= 0 ? head.slice(0, nl) : head); } catch {}
  const p = rec?.type === "session_meta" ? rec.payload : null;
  const v = p && typeof p.id === "string" ? { id: p.id, cwd: typeof p.cwd === "string" ? p.cwd : null, source: p.source, originator: p.originator } : false;
  if (headCache.size >= HEAD_CACHE_MAX) headCache.delete(headCache.keys().next().value);
  headCache.set(file, v);
  return v;
}

function rolloutMeta(file, cwd, id) {
  let st;
  try { st = statSync(file); if (!st.isFile()) return null; } catch { return null; }
  const p = sessionMeta(file);
  if (!p || p.id !== id || !interactiveRollout(p)) return null;
  if (!p.cwd || !samePath(p.cwd, cwd)) return null;
  return { file, hasConversation: true, updatedAtMs: st.mtimeMs };
}

const pathCache = new Map();   // id → file (a rollout never moves)
export function codexRolloutMeta(cwd, id, root = codexSessionsDir()) {
  if (!cwd || !ROLLOUT_ID_RE.test(String(id))) return null;
  const cached = pathCache.get(`${root}\0${id}`);
  if (cached) { const m = rolloutMeta(cached, cwd, id); if (m) return m; }
  for (const r of rolloutFiles(root)) {
    if (r.id !== id) continue;
    pathCache.set(`${root}\0${id}`, r.file);
    return rolloutMeta(r.file, cwd, id);
  }
  return null;
}

// The interactive session in this cwd with the latest write at or after sinceMs.
export function newestCodexRollout(cwd, sinceMs = 0, root = codexSessionsDir()) {
  if (!cwd) return null;
  const cands = [];
  for (const r of rolloutFiles(root)) {
    try { const t = statSync(r.file).mtimeMs; if (t >= sinceMs) cands.push({ ...r, t }); } catch {}
  }
  cands.sort((a, b) => b.t - a.t);
  for (const c of cands) {
    const m = rolloutMeta(c.file, cwd, c.id);
    if (m) { pathCache.set(`${root}\0${c.id}`, c.file); return { chatId: c.id, updatedAtMs: m.updatedAtMs }; }
  }
  return null;
}

// The store the tracker / resume / doctor read (cursor-resume.js cursorStore shape).
export function codexStore(root) {
  const r = () => root || codexSessionsDir();
  return {
    dialect: "codex",
    meta: (cwd, id) => codexRolloutMeta(cwd, id, r()),
    newest: (cwd, since) => newestCodexRollout(cwd, since, r()),
    exists: (cwd, id) => codexRolloutMeta(cwd, id, r()) !== null,
    where: () => r(),
    file: (cwd, id) => codexRolloutMeta(cwd, id, r())?.file ?? null,
  };
}
