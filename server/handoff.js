// Handoff between backends (C3): "Continue in Cursor" when claude is out of
// budget, "Continue in Claude" on the way back. Everything in the handoff is
// assembled mechanically from what Hadron already holds — the agent's task and
// checkpoint, the last exchanges of its conversation, git's picture of its cwd
// and any messages still queued for it — so a claude at its usage limit spends
// nothing on it. Pure functions here; the route lives in index.js.
import { readdirSync, statSync, openSync, readSync, closeSync } from "fs";
import { execFile } from "child_process";
import { realpathSync } from "fs";
import { join } from "path";
import { homedir } from "os";

export const EXCHANGES = 6;            // last user→assistant exchanges carried over
export const EXCHANGE_TEXT_MAX = 1500; // chars per prompt / reply
export const HANDOFF_TEXT_MAX = 24000; // the whole prompt pasted into the new agent
const CURSOR_TAIL_BYTES = 2 * 1024 * 1024;

const clip = (s, max) => {
  const t = String(s ?? "").replace(/\r/g, "").trim();
  return t.length > max ? `${t.slice(0, max)}\n[… ${t.length - max} more chars]` : t;
};
// The outbox refuses control characters; a transcript may carry any.
export const stripControl = (s) => String(s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");

// Hadron's conversation model (server/conversation.js items) → the last
// exchanges: a user prompt and the assistant text after it. Tool traffic and
// thinking are left out — the files on disk carry the work itself.
export function exchangesFromItems(items, n = EXCHANGES) {
  const out = [];
  let cur = null;
  for (const it of items || []) {
    if (it.kind === "user" && typeof it.text === "string" && it.text.trim()) {
      cur = { user: it.text, reply: [] };
      out.push(cur);
    } else if (it.kind === "assistant" && cur) {
      for (const b of it.blocks || []) if (b.type === "text" && b.text?.trim()) cur.reply.push(b.text);
    }
  }
  return out.slice(-n).map((x) => ({ user: x.user, reply: x.reply.join("\n\n") }));
}

// cursor-agent's transcripts for a cwd: ~/.cursor/projects/<slug>/agent-transcripts/<chat>/<chat>.jsonl,
// slug = the absolute path with every / . _ turned into - and the leading one dropped.
export const cursorProjectSlug = (cwd) => String(cwd).replace(/[/._]/g, "-").replace(/^-+/, "");

// The newest cursor chat in this cwd written at or after `sinceMs` (the cursor
// agent's own lifetime — an older chat in the same folder is someone else's).
export function newestCursorTranscript(cwd, sinceMs, home = homedir()) {
  const dir = join(home, ".cursor", "projects", cursorProjectSlug(cwd), "agent-transcripts");
  let best = null;
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!/^[0-9a-zA-Z-]{1,80}$/.test(name)) continue;
    const file = join(dir, name, `${name}.jsonl`);
    let st;
    try { st = statSync(file); } catch { continue; }
    if (!st.isFile() || st.mtimeMs < sinceMs) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs };
  }
  return best && best.file;
}

// A cursor transcript's tail → exchanges ({role:user|assistant, message.content[text…]}).
// The user text is "<timestamp>…</timestamp>\n<user_query>…</user_query>".
export function exchangesFromCursorTranscript(file, n = EXCHANGES) {
  let text;
  try {
    const fd = openSync(file, "r");
    try {
      const size = statSync(file).size;
      const len = Math.min(size, CURSOR_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf-8");
      if (len < size) text = text.slice(text.indexOf("\n") + 1); // first line is torn
    } finally { closeSync(fd); }
  } catch { return []; }
  const out = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const parts = Array.isArray(rec?.message?.content) ? rec.message.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text) : [];
    if (rec.role === "user" && parts.length) {
      const raw = parts.join("\n");
      const q = raw.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/);
      cur = { user: q ? q[1] : raw.replace(/<timestamp>[\s\S]*?<\/timestamp>\s*/, ""), reply: [] };
      out.push(cur);
    } else if (rec.role === "assistant" && cur && parts.length) cur.reply.push(parts.join("\n"));
  }
  return out.slice(-n).map((x) => ({ user: x.user, reply: x.reply.join("\n\n") }));
}

// Grok Build keeps its conversation in sqlite; `grok export <id>` prints it as
// Markdown — "## User" / "## Assistant" / "## Tools" sections (2.0.13). Tools
// sections are left out like claude's tool calls; a "## …" inside a fenced
// code block is text.
export function exchangesFromGrokExport(md, n = EXCHANGES) {
  const out = [];
  let cur = null, sect = null, buf = [], fence = null; // fence = the opening run ("```", "~~~~")
  const flush = () => {
    const t = buf.join("\n").trim();
    buf = [];
    if (!t) return;
    if (sect === "User") { cur = { user: t, reply: [] }; out.push(cur); }
    else if (sect === "Assistant" && cur) cur.reply.push(t);
  };
  for (const line of String(md || "").split("\n")) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    // A fence closes only on the same character, at least as long (CommonMark).
    if (f && !fence) fence = f[1];
    else if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length).trim()) fence = null;
    const h = !fence && line.match(/^## (User|Assistant|Tools)\s*$/);
    if (h) { flush(); sect = h[1]; continue; }
    buf.push(line);
  }
  flush();
  return out.slice(-n).map((x) => ({ user: x.user, reply: x.reply.join("\n\n") }));
}

// Run `<bin> export <id>` (async, bounded) → Markdown | null. The id is a uuid
// Hadron checked; the binary is the cursor launcher's own.
export function grokExport(bin, id, cwd, exec = execFile) {
  return new Promise((resolve) => {
    if (!bin || !/^[0-9a-fA-F-]{8,64}$/.test(String(id))) return resolve(null);
    // The real binary, not the cursor-agent symlink (a multi-call binary may read argv[0]).
    let real = bin;
    try { real = realpathSync(bin); } catch {}
    exec(real, ["export", String(id)], { cwd, timeout: 20_000, maxBuffer: 16 << 20 }, (err, out) => resolve(err ? null : String(out)));
  });
}

const BACKEND_NAME = { claude: "Claude Code", cursor: "Cursor (cursor-agent)", codex: "Codex (codex CLI)" };
const SPEAKER = { claude: "Claude", cursor: "Cursor", codex: "Codex" };

/**
 * The handoff prompt. `from`/`to` are "claude" | "cursor" | "codex"; `source` is the
 * agent record handing off; `changes` is gitChanges()'s result (or null);
 * `queued` the texts of messages that were waiting in its outbox. The queued
 * messages go in whole while the text fits HANDOFF_TEXT_MAX; past it each is
 * clipped, the text says so and names `file`. `whole: true` = the text for the
 * saved file: nothing clipped, no cap.
 */
export function handoffText(opts) {
  const all = buildHandoff(opts, false);
  if (opts.whole || all.length <= HANDOFF_TEXT_MAX) return all;
  return capHandoff(buildHandoff(opts, true), opts.file);
}
// A text over HANDOFF_TEXT_MAX cut there, with a pointer to the saved file.
export function capHandoff(text, file) {
  return text.length > HANDOFF_TEXT_MAX ? `${text.slice(0, HANDOFF_TEXT_MAX)}\n[… handoff clipped${file ? ` — the whole text is in ${file}` : ""}]` : text;
}
function buildHandoff({ source, from, to, reason, exchanges = [], changes = null, queued = [], file = null, at = new Date().toISOString() }, clipQueued) {
  const L = [];
  L.push(`# Handoff from ${BACKEND_NAME[from] || from} — agent "${source.name}"`);
  L.push("");
  L.push(`You are continuing work another coding agent (${BACKEND_NAME[from] || from}) was doing in this same folder${reason ? ` — it stopped: ${reason}` : ""}. Hadron wrote this handoff mechanically at ${at}; nothing below was summarised by the previous agent.`);
  if (file) L.push(`A copy of this handoff is saved at ${file}.`);
  L.push("");
  L.push(`- Working folder: ${source.cwd || "(workspace root)"}`);
  if (source.task) L.push(`- Task: ${clip(source.task, 2000)}`);
  const cp = source.checkpoint;
  if (cp && (cp.goal || cp.next || cp.blocked || cp.outputs?.length)) {
    L.push("");
    L.push("## Checkpoint (written by the previous agent)");
    if (cp.goal) L.push(`- Goal: ${cp.goal}`);
    if (cp.next) L.push(`- Next: ${cp.next}`);
    if (cp.blocked) L.push(`- Blocked: ${cp.blocked}`);
    if (cp.outputs?.length) L.push(`- Outputs: ${cp.outputs.join(", ")}`);
  }
  if (changes?.root) {
    L.push("");
    L.push(`## Uncommitted changes (git, branch ${changes.branch || "?"})`);
    if (!changes.files?.length) L.push("- none — the working tree is clean");
    for (const f of (changes.files || []).slice(0, 60)) {
      const n = f.add != null ? ` +${f.add} −${f.del ?? 0}` : "";
      L.push(`- ${f.status} ${f.path}${f.from ? ` (from ${f.from})` : ""}${n}`);
    }
    if (changes.total > 60) L.push(`- … and ${changes.total - 60} more (git status shows them all)`);
  }
  if (exchanges.length) {
    L.push("");
    L.push(`## The last ${exchanges.length} exchange${exchanges.length > 1 ? "s" : ""} of the previous conversation`);
    for (const x of exchanges) {
      L.push("");
      L.push("**User:**");
      L.push(clip(x.user, EXCHANGE_TEXT_MAX));
      L.push("");
      L.push(`**${SPEAKER[from] || from}:**`);
      L.push(x.reply ? clip(x.reply, EXCHANGE_TEXT_MAX) : "(no text reply — it was working with tools)");
    }
  }
  if (queued.length) {
    L.push("");
    L.push("## Messages the user had queued for the previous agent (not yet delivered)");
    for (const q of queued) { L.push(""); L.push(clipQueued ? clip(q, EXCHANGE_TEXT_MAX) : String(q ?? "").replace(/\r/g, "").trim()); }
    if (clipQueued && queued.some((q) => String(q ?? "").replace(/\r/g, "").trim().length > EXCHANGE_TEXT_MAX)) {
      L.push("");
      L.push(`(Queued messages over ${EXCHANGE_TEXT_MAX} chars are clipped here${file ? ` — they are whole in ${file}` : ""}.)`);
    }
  }
  L.push("");
  L.push("## What to do");
  L.push(`Look at the files and the changes above to see where the work stands, tell the user in a few lines what you found and what you will do next, then continue${queued.length ? " — starting with the queued messages" : ""}.`);
  return stripControl(L.join("\n"));
}

// The peer's id: <base>-cursor / <base>-codex for a handoff to those, the base
// id for a handoff to claude (or <id>-claude when the agent has no suffix). The
// way back normally goes to the agent recorded on the handoff link instead.
// The family of linked agents a handoff moves between: alpha, alpha-cursor,
// alpha-codex (and beta-claude for a cursor agent named beta) share "alpha".
export const handoffFamily = (id) => String(id).replace(/-(?:cursor|codex|claude)$/, "");
export function peerIdFor(id, to) {
  // -claude is stripped too on the way to cursor/codex: beta-claude (the claude
  // peer of cursor agent beta) hands to beta-codex, the family's one codex peer.
  const base = id.replace(to === "claude" ? /-(?:cursor|codex)$/ : /-(?:cursor|codex|claude)$/, "");
  return to === "claude" ? (base === id ? `${id}-claude` : base) : `${base}-${to}`;
}
