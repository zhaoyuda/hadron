/**
 * Conversation model over claude's own transcript jsonl — the chat view's
 * source of truth (design-notes/chat-view-design.md, block G1).
 *
 * Unlike transcript.js (a bounded tail reader for the card's "last reply"),
 * this rebuilds the WHOLE conversation incrementally: a per-agent cache holds
 * an ordered list of items, a byte cursor into the file, and the maps that
 * glue records together. Each poll reads only what claude appended since.
 *
 * Items (one per conversation event, in file order; `ord` is the position,
 * `rev` the change counter — a tool result landing on an earlier assistant
 * message bumps that item's rev, so a client that remembers the highest rev it
 * saw gets every item that changed since, not only the new ones):
 *   user       a prompt the person typed (or `hadron message` delivered)
 *   command    a slash-command envelope (<command-name>…), `name`/`args`;
 *              a `! command` (<bash-input>) is name "!" with the command as args
 *   output     <local-command-stdout> / <bash-stdout>+<bash-stderr> — what it printed
 *   meta       isMeta records (hooks, injected context) — hidden by default
 *   assistant  one API message: blocks [thinking | text | tool_use(+result)]
 *              grouped by message.id across records; stopReason/model/usage
 *   summary    the compaction summary claude writes as a user record
 *   compact    system/compact_boundary (trigger, preTokens)
 *   turn       system/turn_duration (durationMs) — "Working · Ns" ends here;
 *              `files` = what the turn changed (turnFiles below), absent when nothing
 *   system     other system records (away_summary, informational): text, level
 *   queue      queue-operation records (claude's own queue: op + text)
 *   notice     a <task-notification> claude fed itself (a background command or
 *              agent finished / stopped): status, summary, durationMs, toolUses,
 *              text = the whole envelope. Comes from the user record claude
 *              writes for it, or from the queue-operation that enqueued it (a
 *              notice removed from the queue mid-turn never gets a user record).
 *              Once its user record lands, the queue line is `dup` (the record is shown).
 * Sidechain (subagent) records are ignored throughout. Records are deduped by
 * uuid. Nothing in an item is a session id; the conversation's identity on the
 * wire is a hash of it (conversationId), so /clear or a resume reads as a new
 * conversation without the id itself leaving the server.
 *
 * Text is clipped per block (TEXT_MAX), tool inputs per string field
 * (INPUT_TEXT_MAX), tool results (RESULT_TEXT_MAX) — `truncated` on the piece.
 * The item list is capped at MAX_ITEMS (oldest evicted, `truncated` on the
 * conversation). A record longer than MAX_LINE is skipped and counted.
 */
import { openSync, readSync, closeSync, statSync } from "fs";
import { createHash } from "crypto";
import { posix } from "path";
import { CODEX_EFFORT_RE } from "./codex-models.js";
import "../client/tool-lines.js"; // one line counter for the chat and the per-turn file list
const toolLines = globalThis.hadronToolLines;

export const CHUNK_BYTES = 4 * 1024 * 1024;   // bytes ingested per read call
export const MAX_LINE = 32 * 1024 * 1024;     // a record longer than this is skipped
export const MAX_ITEMS = 4000;
export const TEXT_MAX = 100_000;
export const BLOCKS_MAX = 500; // blocks one assistant message may hold (a count cap: items are bounded, blocks were not)              // chars per text/thinking block
export const INPUT_TEXT_MAX = 20_000;         // chars per string in a tool input
export const RESULT_TEXT_MAX = 20_000;        // chars per tool result
export const SEEN_MAX = 5000;                 // record uuids remembered for dedupe
export const PAGE_DEFAULT = 200, PAGE_MAX = 1000;
export const TURN_FILES_MAX = 50;             // files listed per turn (`truncated` past it)
// A cold read of a file longer than TAIL_BYTES starts TAIL_BYTES from its end
// (the first whole record there): the chat opens on the latest exchange at
// once instead of parsing hundreds of MB first (prod 2026-11-15: a 243 MB
// transcript took ~5 s of 250-ms requests before anything showed). What lies
// before is read backwards on demand — "Load earlier" (backfillConversation).
// Tail items count up from TAIL_ORD_BASE so backfilled ones get the ords below.
export const TAIL_BYTES = 4 * 1024 * 1024;
export const TAIL_ORD_BASE = 1_000_000_000;
export const ORPHAN_STASH_MAX = 2000;         // results held for a tool_use that may lie in the unread head

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const safeAt = (t) => (typeof t === "string" && ISO_RE.test(t) ? t : null);
const str = (v) => (typeof v === "string" ? v : "");

// Terminal escapes in command output and tool results (colours, cursor moves,
// OSC titles and links) are drawn as text by the chat: they are removed before
// the item is built. An OSC body is one line of at most 4096 chars up to BEL or
// ESC \ — an opener without that terminator loses only its ESC ] (the 2-byte
// branch below), so the scan stays linear and never swallows lines up to a far BEL.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\][^\u0007\u001b\n]{0,4096}(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -\/]*[@-~]|\u001b[@-Z\\-_]|\u009b[0-?]*[ -\/]*[@-~]/g;
export const stripAnsi = (s) => (s.includes("\u001b") || s.includes("\u009b") ? s.replace(ANSI_RE, "") : s);

function clipText(s, max) {
  if (s.length <= max) return { text: s };
  return { text: s.slice(0, max), truncated: true };
}

// Clipped to the cap first, then stripped: a huge escape-laden text costs what
// the cap costs.
function clipStrip(s, max) {
  const c = clipText(s, max);
  c.text = stripAnsi(c.text);
  return c;
}

// Deep copy of a tool input with every long string clipped; `truncated` set on
// the returned wrapper when anything was.
export function clipInput(input, max = INPUT_TEXT_MAX) {
  let truncated = false;
  const walk = (v, depth) => {
    if (typeof v === "string") { if (v.length > max) { truncated = true; return v.slice(0, max); } return v; }
    if (Array.isArray(v)) return depth > 8 ? [] : v.map((x) => walk(x, depth + 1));
    if (v && typeof v === "object") {
      if (depth > 8) return {};
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x, depth + 1);
      return o;
    }
    return v === undefined ? null : v;
  };
  const out = walk(input && typeof input === "object" ? input : {}, 0);
  return truncated ? { input: out, truncated: true } : { input: out };
}

// Text of a user/tool_result content (string or block list); images counted.
function contentText(c) {
  if (typeof c === "string") return { text: c, images: 0 };
  if (!Array.isArray(c)) return { text: "", images: 0 };
  let images = 0;
  const parts = [];
  for (const b of c) {
    if (!b || typeof b !== "object") continue;
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b.type === "image") images++;
  }
  return { text: parts.join("\n"), images };
}

const ENVELOPE_RE = /^<command-name>([\s\S]*?)<\/command-name>/;
const ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/;
const NOTICE_SEEN_MAX = 200;
const unxml = (t) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
const tag = (text, name) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text); return m ? m[1].trim() : null; };
const num = (v) => (v !== null && /^\d{1,12}$/.test(v) ? Number(v) : null);
// One notice item from a <task-notification> envelope. Only `text` carries the
// whole envelope; the rest are what the one-line card shows.
function noticeItem(id, at, text, via) {
  const head = text.slice(0, 64 * 1024);
  const summary = tag(head, "summary");
  return {
    id, kind: "notice", at, via,
    status: (tag(head, "status") || "").slice(0, 40) || null,
    summary: summary === null ? null : unxml(summary).slice(0, 300),
    durationMs: num(tag(head, "duration_ms")), toolUses: num(tag(head, "tool_uses")),
    ...clipText(text, TEXT_MAX),
  };
}
// The shape claude writes (tag, task-id first, closing tag). The queue record
// carries no origin, so a person's queued prompt that merely starts with the
// tag must not pass for one.
const NOTICE_SHAPE_RE = /^\s*<task-notification>\s*<task-id>[\s\S]*<\/task-notification>\s*$/;
// The envelope a notice record carries, past any banner claude put in front of it.
const noticeKey = (text) => { const i = text.indexOf("<task-notification>"); return i < 0 ? null : text.slice(i).trim(); };
// Queue lines waiting for their record, oldest first, at most NOTICE_SEEN_MAX
// entries: the oldest goes first (a list, so the order is by entry, not by text).
// An entry outlives its line's eviction from the picture (item → null, id kept):
// the record still names the line in `hides` for a client that holds it.
// An entry shifted out by the cap is forgotten: its record names nothing, and a
// client still holding that line shows both (past 200 waiting lines; accepted).
function waitAdd(list, key, item) {
  list.push({ key, id: item.id, item });
  if (list.length > NOTICE_SEEN_MAX) list.shift();
}
function waitTake(list, key) {
  if (key == null) return null;
  const i = list.findIndex((e) => e.key === key);
  return i < 0 ? null : list.splice(i, 1)[0];
}
// Tail-first: lines still waiting at the end of an earlier chunk come before
// every line the tail added, so the tail's pairings are replayed when a chunk
// is put in front (replayWaits). The log is every waitAdd / waitTake made
// while unread head remains, in order; `taker` is the item that names the line
// it took in `hides`. Past WAIT_LOG_MAX the log is dropped and lines across
// the cut no longer pair (a duplicate line shown; accepted).
const WAIT_LOG_MAX = 10_000;
function logWait(conv, ev) {
  if (!(conv.headEnd > 0) || !conv.waitLog) return null;
  if (conv.waitLog.length >= WAIT_LOG_MAX) { conv.waitLog = null; return null; }
  conv.waitLog.push(ev);
  return ev;
}
function wAdd(conv, L, key, item) {
  waitAdd(conv[L], key, item);
  logWait(conv, { L, add: conv[L][conv[L].length - 1] });
}
// A remove takes a line without making it a duplicate (`quiet`).
function wTake(conv, L, key, quiet = false) {
  const got = waitTake(conv[L], key);
  const ev = key == null ? null : logWait(conv, { L, key, got, taker: null, quiet });
  return [got, ev];
}
// A `! command` run at claude's prompt (bash mode): the command, then what it printed.
// Parsed by hand (indexOf / trimEnd): a regex with a lazy body and a `\s*$`
// tail backtracks quadratically over a long run of blanks.
// The text of one <tag>…</tag> envelope that is the whole text (blanks after it
// allowed), or null.
function wholeEnvelope(text, tag) {
  const t = text.trimEnd(), open = `<${tag}>`, close = `</${tag}>`;
  if (!t.startsWith(open) || !t.endsWith(close) || t.length < open.length + close.length) return null;
  return t.slice(open.length, t.length - close.length);
}
function bashInput(text) { const v = wholeEnvelope(text, "bash-input"); return v === null ? null : [text, v]; }
// <bash-stdout>…</bash-stdout>, blanks, <bash-stderr>…</bash-stderr> — either
// part optional, nothing else: [whole, stdout | undefined, stderr | undefined] or null.
function bashOutput(text) {
  const t = text.trimEnd(), o = "<bash-stdout>", c = "</bash-stdout>";
  if (t.startsWith(o)) {
    for (let at = t.indexOf(c, o.length); at !== -1; at = t.indexOf(c, at + 1)) {
      const rest = t.slice(at + c.length).trimStart();
      const err = rest ? wholeEnvelope(rest, "bash-stderr") : undefined;
      if (err !== null) return [text, t.slice(o.length, at), err];
    }
    return null;
  }
  const err = wholeEnvelope(t, "bash-stderr");
  return err === null ? null : [text, undefined, err];
}
function localStdout(text) { const v = wholeEnvelope(text, "local-command-stdout"); return v === null ? null : [text, v]; }

export function conversationIdFor(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  return "c-" + createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

// What /model and /effort print: the new setting shows before the next reply.
const EFFORT_RE = /^(low|medium|high|xhigh|max|auto)$/;
const SET_MODEL_HEADS = ["Set model to", "Kept model as"];
const SAVED_TAIL = "and saved as your default for new sessions";
// "Set model to X[ and saved as your default …]" on trimmed text → [text, X] or null
// (X on one line).
function setModel(text) {
  const head = SET_MODEL_HEADS.find((h) => text.startsWith(h));
  if (!head || !/^\s/.test(text.slice(head.length))) return null;
  let label = text.slice(head.length).trim();
  if (label.endsWith(SAVED_TAIL) && /\s$/.test(label.slice(0, -SAVED_TAIL.length))) label = label.slice(0, -SAVED_TAIL.length).trimEnd();
  // claude prints the label on one line: a line break in it is other output.
  return label && !/[\r\n\u2028\u2029]/.test(label) ? [text, label] : null;
}
const SET_EFFORT_RE = /^(?:Set effort level to|Kept effort level as)\s+([A-Za-z]+)/;
function noteSetting(conv, raw) {
  const text = String(raw).replace(/\u001b\[[0-9;]*m/g, "").replace(/`/g, "").trim();
  const mm = setModel(text);
  if (mm) { const label = (mm[1].endsWith("(default)") ? mm[1].slice(0, -9) : mm[1]).trim(); if (label && label.length <= 60) conv.model = label; return; }
  const em = SET_EFFORT_RE.exec(text);
  if (em && EFFORT_RE.test(em[1].toLowerCase())) conv.effort = em[1].toLowerCase();
}

export function createConversation({ maxItems = MAX_ITEMS, dialect = "claude", cwd = null } = {}) {
  return {
    // cwd: the agent's folder, the base a relative path in a turn's file list is resolved against.
    items: [], ord: 0, rev: 0, maxItems, dialect, cwd: typeof cwd === "string" && cwd.startsWith("/") ? cwd : null,
    byMsgId: new Map(), toolUse: new Map(), seen: new Map(), noticeSeen: [], queuedPrompt: [],
    title: null, mode: null, permissionMode: null, model: null, effort: null, lastAt: null,
    // Pi: the settings this read has seen a record for ("off" / an empty name set them to null).
    piSet: new Set(),
    evicted: 0, skipped: 0, orphanResults: 0, truncated: false,
    offset: 0, ino: undefined, wideAt: undefined, complete: false,
    generation: 0,
    started: false, headEnd: 0, headCut: false, orphanStash: new Map(), headSeen: null, idSeq: TAIL_ORD_BASE / 2,
    waitLog: [],
  };
}

function push(conv, item) {
  item.ord = ++conv.ord;
  item.rev = ++conv.rev;
  conv.items.push(item);
  while (conv.items.length > conv.maxItems) {
    const gone = conv.items.shift();
    conv.evicted++;
    conv.truncated = true;
    // A waiting line evicted from the picture: drop the reference, keep the id.
    for (const l of [conv.noticeSeen, conv.queuedPrompt]) for (const e of l) if (e.item === gone) e.item = null;
    if (gone.kind === "assistant") {
      conv.byMsgId.delete(gone.msgId);
      for (const b of gone.blocks) if (b.type === "tool_use") conv.toolUse.delete(b.id);
    }
  }
  return item;
}
function touch(conv, item) { item.rev = ++conv.rev; }

function seenBefore(conv, uuid) {
  if (typeof uuid !== "string" || !uuid) return false;
  if (conv.seen.has(uuid)) return true;
  conv.seen.set(uuid, true);
  if (conv.seen.size > SEEN_MAX) conv.seen.delete(conv.seen.keys().next().value);
  return false;
}

function resultOf(b, at) {
  const { text, images } = contentText(b.content);
  const clipped = clipStrip(text, RESULT_TEXT_MAX);
  return { text: clipped.text, isError: b.is_error === true, at, ...(images ? { images } : {}), ...(clipped.truncated ? { truncated: true } : {}) };
}

function ingestUser(conv, rec) {
  if (seenBefore(conv, rec.uuid)) return;
  const at = safeAt(rec.timestamp);
  const c = rec.message?.content;
  if (at) conv.lastAt = at;
  if (Array.isArray(c) && c.some((b) => b && b.type === "tool_result")) {
    for (const b of c) {
      if (!b || b.type !== "tool_result") continue;
      const owner = conv.toolUse.get(b.tool_use_id);
      const block = owner && owner.blocks.find((x) => x.type === "tool_use" && x.id === b.tool_use_id);
      if (!block) {
        // Its tool_use may be in the head not read yet (tail-first): held for
        // the backfill, counted as an orphan only once the head is read.
        if (!owner && (conv.headEnd > 0 || conv.stashAll) && typeof b.tool_use_id === "string" && conv.orphanStash.size < ORPHAN_STASH_MAX) conv.orphanStash.set(b.tool_use_id, resultOf(b, at));
        else conv.orphanResults++;
        continue;
      }
      block.result = resultOf(b, at);
      touch(conv, owner);
    }
    const rest = c.filter((b) => b && b.type !== "tool_result");
    if (!rest.length) return;
    const { text: t2, images: i2 } = contentText(rest);
    if (!t2.trim() && !i2) return;
    push(conv, { id: str(rec.uuid) || `u${conv.ord + 1}`, kind: "user", at, ...clipText(t2, TEXT_MAX), ...(i2 ? { images: i2 } : {}) });
    return;
  }
  const { text, images } = contentText(c);
  const id = str(rec.uuid) || `u${conv.ord + 1}`;
  if (rec.isCompactSummary) { push(conv, { id, kind: "summary", at, ...clipText(text, TEXT_MAX) }); return; }
  if (rec.isMeta) { push(conv, { id, kind: "meta", at, ...clipText(text, TEXT_MAX) }); return; }
  // A Pi prompt is the person's text: claude's envelopes mean nothing in it.
  const env = !rec.plain && ENVELOPE_RE.exec(text);
  if (env) {
    const args = ARGS_RE.exec(text);
    push(conv, { id, kind: "command", at, name: env[1].trim().slice(0, 200), args: args ? args[1].trim().slice(0, 2000) : "" });
    return;
  }
  // A notice is claude's own, and claude marks every one by its origin. A person's
  // prompt that looks like one (origin absent / human) stays a prompt.
  const origin = rec.origin?.kind;
  const key = noticeKey(text);
  if (origin === "task-notification" && key !== null) {
    // Like a typed prompt: the queue line drawn mid-turn was the placeholder, the
    // record (where claude took it in) is the copy shown.
    const [q, qev] = wTake(conv, "noticeSeen", key);
    if (q?.item) { q.item.dup = true; touch(conv, q.item); }
    // `hides` names the queue line this record replaces, so a client still holding
    // a line the server has since evicted (no dup update will come) can hide it.
    const it = push(conv, { ...noticeItem(id, at, key, "record"), ...(q ? { hides: [q.id] } : {}) });
    if (qev) qev.taker = it;
    return;
  }
  // The queue line drawn as a notice was this person's prompt: the bubble is the copy shown.
  const [misread, mev] = wTake(conv, "noticeSeen", text.trim());
  if (misread?.item) { misread.item.dup = true; touch(conv, misread.item); }
  const bin = !rec.plain && bashInput(text);
  if (bin) { push(conv, { id, kind: "command", at, name: "!", args: bin[1].trim().slice(0, 2000) }); return; }
  const bout = !rec.plain && bashOutput(text);
  if (bout && (bout[1] !== undefined || bout[2] !== undefined)) {
    // A command that printed nothing (`!cd x`) draws no empty output line.
    const parts = [bout[1], bout[2]].map((x) => x && clipStrip(x, TEXT_MAX)).filter((x) => x && x.text.trim());
    const c = clipText(parts.map((x) => x.text).join("\n"), TEXT_MAX);
    if (parts.some((x) => x.truncated)) c.truncated = true;
    if (c.text) push(conv, { id, kind: "output", at, ...c });
    return;
  }
  const out = !rec.plain && localStdout(text);
  if (out) { const c = clipStrip(out[1], TEXT_MAX); noteSetting(conv, c.text); push(conv, { id, kind: "output", at, ...c }); return; }
  if (!text.trim() && !images) return;
  // A prompt typed mid-turn was drawn as claude's queue line first; once it is a
  // bubble, the queue line is its second copy.
  // The same text queued twice pairs in order: the oldest line goes first.
  const [q, qev] = wTake(conv, "queuedPrompt", text);
  if (q?.item) { q.item.dup = true; touch(conv, q.item); }
  const hides = [misread, q].filter(Boolean).map((h) => h.id);
  const it = push(conv, { id, kind: "user", at, ...clipText(text, TEXT_MAX), ...(images ? { images } : {}), ...(hides.length ? { hides } : {}) });
  if (mev) mev.taker = it;
  if (qev) qev.taker = it;
}

// A local_command system record → a command or output item (true), else false.
function localCommand(conv, id, at, text) {
  const env = ENVELOPE_RE.exec(text);
  if (env) {
    const args = ARGS_RE.exec(text);
    push(conv, { id, kind: "command", at, name: env[1].trim().slice(0, 200), args: args ? args[1].trim().slice(0, 2000) : "" });
    return true;
  }
  const out = localStdout(text);
  if (out) {
    const c = clipStrip(out[1], TEXT_MAX);
    noteSetting(conv, c.text);
    if (c.text.trim()) push(conv, { id, kind: "output", at, ...c });
    return true;
  }
  return false;
}

function ingestAssistant(conv, rec) {
  if (seenBefore(conv, rec.uuid)) return;
  const m = rec.message;
  if (!m || typeof m !== "object") return;
  const at = safeAt(rec.timestamp);
  if (at) conv.lastAt = at;
  // The model and effort the session runs at: what the last real reply was made
  // with (claude's local refusals carry "<synthetic>" and say nothing about it).
  if (typeof m.model === "string" && m.model !== "<synthetic>" && !rec.isApiErrorMessage) conv.model = m.model.slice(0, 100);
  if (typeof rec.effort === "string" && EFFORT_RE.test(rec.effort)) conv.effort = rec.effort;
  const msgId = str(m.id) || str(rec.uuid) || `a${conv.ord + 1}`;
  let item = conv.byMsgId.get(msgId);
  const fresh = !item;
  if (!item) {
    item = { id: `a:${msgId}`, kind: "assistant", at, msgId, blocks: [] };
    if (typeof m.model === "string") item.model = m.model.slice(0, 100);
  }
  const content = Array.isArray(m.content) ? m.content : typeof m.content === "string" ? [{ type: "text", text: m.content }] : [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (item.blocks.length >= BLOCKS_MAX) { item.blocksTruncated = true; break; }
    if (b.type === "thinking") item.blocks.push({ type: "thinking", ...clipText(str(b.thinking), TEXT_MAX) });
    else if (b.type === "text") item.blocks.push({ type: "text", ...clipText(str(b.text), TEXT_MAX) });
    else if (b.type === "tool_use" && typeof b.id === "string") {
      const ci = clipInput(b.input);
      const block = { type: "tool_use", id: b.id, name: str(b.name).slice(0, 100), input: ci.input, ...(ci.truncated ? { inputTruncated: true } : {}) };
      item.blocks.push(block);
      conv.toolUse.set(b.id, item);
    }
  }
  if (at) item.at = at; // the latest record's time: the message is still being written
  if (typeof m.stop_reason === "string") item.stopReason = m.stop_reason.slice(0, 40);
  if (rec.isApiErrorMessage === true) item.error = true;
  const u = m.usage;
  if (u && typeof u === "object") {
    const n = (v) => (Number.isFinite(v) ? v : 0);
    item.usage = { input: n(u.input_tokens), cacheCreate: n(u.cache_creation_input_tokens), cacheRead: n(u.cache_read_input_tokens), output: n(u.output_tokens) };
  }
  if (fresh) { conv.byMsgId.set(msgId, item); push(conv, item); } else touch(conv, item);
}

// ── Files a turn changed ───────────────────────────────────────────────────
// A turn runs from the previous turn end to its own `turn` item. A turn that
// was cut short (claude's "[Request interrupted by user…" line, an assistant
// message stopped "aborted" — Pi, codex) writes no turn item and ends there
// too, so its writes never land on the next turn's card. An error reply
// (stopReason "error" — Pi —, an API error record — claude, Pi) ends the turn
// only when the next prompt comes before any further reply: Pi continues the
// same run after a retryable error, claude retries inside a turn, and codex
// records a failed turn's error before its turn item — all inside the turn.
// A queued prompt mid-turn does not cut it.
// Counted: file-writing tool calls with a result that is not an error —
// Edit / MultiEdit / NotebookEdit / Write (claude), Edit / Write / Delete
// (codex's FileChange), edit / write (Pi). Paths are resolved against the
// agent's folder (conv.cwd) before they are merged, so "src/a.ts", "./src/a.ts"
// and the absolute form are one row. Subagent (sidechain) writes are not in the
// conversation, so not listed; `subagents` counts the subagent calls of the turn
// that have a result (claude's Agent / Task; codex: distinct sub-agent threads)
// so the card can say so. When the walk reaches the first item held and history
// before it is unread (tail-first), cut (headCut) or evicted, the list is
// `partial`; backfillConversation recomputes the first held turn.
const FILE_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit", "Write", "Delete"]);
const PI_FILE_TOOLS = new Set(["edit", "write"]);
const isPrompt = (it) => it.kind === "user" && !(typeof it.text === "string" && it.text.startsWith("[Request interrupted by user"));
// Whether items[k] ends a turn; an error reply looks ahead (up to `limit`).
function turnBoundary(conv, k, limit = conv.items.length) {
  const it = conv.items[k];
  if (it.kind === "turn") return true;
  if (it.kind === "user") return !isPrompt(it);
  if (it.kind !== "assistant") return false;
  if (it.stopReason === "aborted") return true;
  if (it.stopReason !== "error" && it.error !== true) return false;
  for (let j = k + 1; j < limit; j++) {
    const n = conv.items[j];
    if (n.kind === "assistant" || n.kind === "turn") return false;
    if (n.kind === "user") return true;
  }
  return false;
}
function normPath(conv, raw) {
  let p = raw.slice(0, 4096);
  if (conv.cwd) p = posix.resolve(conv.cwd, p);
  else { p = posix.normalize(p); if (p.startsWith("./")) p = p.slice(2); }
  return p;
}
function fileOp(conv, b) {
  const dialect = conv.dialect;
  if (!b.result || b.result.isError) return null;
  const pi = dialect === "pi" && PI_FILE_TOOLS.has(b.name);
  if (!pi && !FILE_TOOLS.has(b.name)) return null;
  const i = b.input || {};
  const raw = pi ? i.path : typeof i.file_path === "string" ? i.file_path : i.notebook_path;
  if (typeof raw !== "string" || !raw.trim()) return null;
  let path = normPath(conv, raw), status = null, from = null;
  if (b.name === "Delete") status = "deleted";
  else if (b.name === "Write" && dialect === "codex") status = "created";
  else if (b.name === "Write" && dialect !== "pi") {
    // claude's Write creates or overwrites: only its result says which. A
    // wording not recognised stays without a status (the row says nothing
    // rather than guess).
    const t = b.result.text || "";
    status = /^File created successfully/.test(t) ? "created" : /has been updated|updated successfully|overwritten/i.test(t) ? "edited" : null;
  } else if (b.name === "Edit" && typeof i.move_path === "string" && i.move_path) { status = "moved"; from = path; path = normPath(conv, i.move_path); }
  else if (b.name !== "write") status = "edited";
  const d = toolLines.toolLineDelta(b.name, i) || { add: 0, del: 0 };
  // A Write over a file that may have existed counts its whole content as
  // added — not the change: approximate.
  const whole = (b.name === "Write" || b.name === "write") && status !== "created";
  return { path, status, from, add: d.add, del: d.del, approx: b.inputTruncated === true || whole };
}
// The turn ending at items[idx]: { files } or null.
export function turnFiles(conv, idx) {
  let i = idx - 1;
  while (i >= 0 && !turnBoundary(conv, i, idx)) i--;
  const partial = i < 0 && (conv.headEnd > 0 || conv.headCut || conv.evicted > 0);
  const byPath = new Map(), order = [];
  let subagents = 0;
  const threads = new Set();
  for (let k = i + 1; k < idx; k++) {
    const it = conv.items[k];
    if (it.kind !== "assistant") continue;
    for (const b of it.blocks) {
      if (b.type !== "tool_use") continue;
      if (b.name === "Agent" || b.name === "Task") {
        if (!b.result) continue;
        // codex writes one SubAgentActivity per step of a sub-agent; the hash of its thread id names the sub-agent.
        const th = conv.dialect === "codex" && b.input && typeof b.input.agent_thread === "string" ? b.input.agent_thread : null;
        if (th) threads.add(th); else subagents++;
        continue;
      }
      const op = fileOp(conv, b);
      if (!op) continue;
      let e = byPath.get(op.path);
      const src = op.from && op.from !== op.path ? byPath.get(op.from) : undefined;
      if (e && op.from && op.from !== op.path) {
        // A move onto a path that already has a row: one row, the target's,
        // with the source row's counts added. The target's status stands,
        // except when the target was deleted earlier in this turn (nothing at
        // the path when the move landed): then the row tells the source's
        // story — created if the source was created this turn, else moved.
        if (src) { byPath.delete(op.from); e.add += src.add; e.del += src.del; e.approx ||= src.approx; }
        if (e.ops[e.ops.length - 1] === "deleted") { e.ops = [...(src ? src.ops : []), "moved"]; e.from = (src && src.from) || op.from; }
        e.add += op.add; e.del += op.del; e.approx ||= op.approx;
        continue;
      }
      // A move carries the row it moved: one row, at the new path.
      if (!e && src) {
        e = src; byPath.delete(op.from);
        e.path = op.path; if (!e.from) e.from = op.from; byPath.set(op.path, e);
      }
      if (!e) { e = { path: op.path, ops: [], add: 0, del: 0, approx: false, from: op.from }; byPath.set(op.path, e); order.push(e); }
      e.ops.push(op.status); e.add += op.add; e.del += op.del; e.approx ||= op.approx;
    }
  }
  subagents += threads.size;
  if (!byPath.size && !subagents) return null;
  const all = order.filter((e) => byPath.get(e.path) === e).map((e) => {
    const last = e.ops[e.ops.length - 1];
    const status = last === "deleted" ? "deleted" : e.ops.includes("created") ? "created" : e.ops.includes("moved") ? "moved" : e.ops.includes("edited") ? "edited" : null;
    return { path: e.path, status, add: e.add, del: e.del, ...(status === "moved" && e.from ? { from: e.from } : {}), ...(e.approx ? { approx: true } : {}) };
  });
  const files = { list: all.slice(0, TURN_FILES_MAX), total: all.length };
  if (all.length > TURN_FILES_MAX) files.truncated = true;
  if (partial) files.partial = true;
  if (subagents) files.subagents = subagents;
  return files;
}
// Set (or drop) a turn item's `files`; true when it changed.
function setTurnFiles(conv, turn, idx) {
  const files = turnFiles(conv, idx);
  const before = JSON.stringify(turn.files || null);
  if (files) turn.files = files; else delete turn.files;
  return JSON.stringify(files) !== before;
}

// Pure: one parsed record into the conversation.
export function ingestRecord(conv, rec) {
  if (!rec || typeof rec !== "object" || rec.isSidechain) return;
  const at = safeAt(rec.timestamp);
  if (at) conv.lastAt = at;
  switch (rec.type) {
    case "user": return ingestUser(conv, rec);
    case "assistant": return ingestAssistant(conv, rec);
    case "ai-title": if (typeof rec.aiTitle === "string") conv.title = rec.aiTitle.slice(0, 200); return;
    case "mode": if (typeof rec.mode === "string") conv.mode = rec.mode.slice(0, 40); return;
    case "permission-mode": if (typeof rec.permissionMode === "string") conv.permissionMode = rec.permissionMode.slice(0, 40); return;
    case "queue-operation": {
      if (seenBefore(conv, rec.uuid)) return;
      const op = str(rec.operation).slice(0, 40) || "unknown";
      const content = str(rec.content);
      if (NOTICE_SHAPE_RE.test(content)) {
        // Only the enqueue draws the notice; its dequeue adds nothing. A remove
        // took it mid-turn: no record follows, so it waits for nothing.
        if (op === "remove") wTake(conv, "noticeSeen", content.trim(), true);
        if (op !== "enqueue") return;
        const it = noticeItem(str(rec.uuid) || `q${conv.ord + 1}`, at, content, "queue");
        push(conv, it);
        wAdd(conv, "noticeSeen", content.trim(), it);
        return;
      }
      // A prompt taken mid-turn (remove) never becomes a bubble: forget it, so a
      // later identical prompt does not hide this old line.
      if (op === "remove") wTake(conv, "queuedPrompt", content, true);
      const qi = { id: str(rec.uuid) || `q${conv.ord + 1}`, kind: "queue", at, op, ...clipText(str(rec.content), TEXT_MAX) };
      push(conv, qi);
      if (op === "enqueue" && content.trim()) {
        wAdd(conv, "queuedPrompt", content, qi);
      }
      return;
    }
    case "system": {
      if (seenBefore(conv, rec.uuid)) return;
      const id = str(rec.uuid) || `s${conv.ord + 1}`;
      const sub = str(rec.subtype);
      if (sub === "compact_boundary") {
        const md = rec.compactMetadata && typeof rec.compactMetadata === "object" ? rec.compactMetadata : {};
        push(conv, { id, kind: "compact", at, trigger: str(md.trigger).slice(0, 40) || null, preTokens: Number.isFinite(md.preTokens) ? md.preTokens : null, ...clipText(str(rec.content), TEXT_MAX) });
      } else if (sub === "local_command" && localCommand(conv, id, at, str(rec.content))) {
        // claude 2.1.3xx writes a local slash command (/rc, /model …) and what it
        // printed as system records — the same envelopes a user record carried.
      } else if (sub === "turn_duration") {
        const turn = push(conv, { id, kind: "turn", at, durationMs: Number.isFinite(rec.durationMs) ? rec.durationMs : null });
        setTurnFiles(conv, turn, conv.items.length - 1);
      } else {
        push(conv, { id, kind: "system", at, subtype: sub.slice(0, 40) || null, level: str(rec.level).slice(0, 20) || null, ...clipText(str(rec.content), TEXT_MAX) });
      }
      return;
    }
    default: return; // last-prompt, attachment, file-history-snapshot, unknown
  }
}

// Pi's session file (pi-coding-agent, session format v3: docs/session-format.md)
// as the claude-shaped records the engine reads: a toolCall block is a tool_use,
// a toolResult message a user record carrying a tool_result, a bash run at Pi's
// prompt (`!cmd`) the <bash-input>/<bash-stdout> pair, a compaction the boundary
// + its summary. Settings records (model, thinking level, name) set the
// conversation's fields directly and draw nothing. Records are taken in file
// order: a branch made with /tree shows both paths, one after the other.
// System messages (the prompt and tool loadout) and extension state draw nothing.
const PI_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const piLevel = (conv, v) => { if (typeof v === "string" && PI_LEVELS.has(v)) { conv.effort = v === "off" ? null : v; conv.piSet.add("effort"); } };
export function piRecords(conv, rec) {
  if (!rec || typeof rec !== "object") return [];
  const id = str(rec.id);
  const base = { uuid: id || undefined, timestamp: rec.timestamp };
  switch (rec.type) {
    case "model_change":
      // The model the person picked (it may be a virtual one); the replies name
      // whichever model answered and never move it once a pick is recorded.
      if (typeof rec.modelId === "string" && rec.modelId) { conv.model = rec.modelId.slice(0, 100); conv.piSet.add("model"); }
      return [];
    case "thinking_level_change":
      piLevel(conv, rec.thinkingLevel);
      return [];
    case "session_info":
      if (typeof rec.name === "string") { conv.title = rec.name.slice(0, 200) || null; conv.piSet.add("title"); }
      return [];
    case "compaction":
      return [
        { ...base, type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: rec.tokensBefore } },
        { uuid: id ? `${id}:summary` : undefined, timestamp: rec.timestamp, type: "user", isCompactSummary: true, message: { content: str(rec.summary) } },
      ];
    case "branch_summary":
      return [{ ...base, type: "user", isCompactSummary: true, message: { content: str(rec.summary) } }];
    case "custom_message":
      return rec.display === true ? [{ ...base, type: "user", isMeta: true, message: { content: rec.content } }] : [];
    case "message": break;
    default: return []; // session header, usage, custom, label, context_edit, unknown
  }
  const m = rec.message;
  if (!m || typeof m !== "object") return [];
  switch (m.role) {
    case "user": return [{ ...base, type: "user", plain: true, message: { content: m.content } }];
    case "assistant": {
      const content = [];
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b && b.type === "toolCall") content.push({ type: "tool_use", id: b.id, name: b.name, input: b.arguments });
        else content.push(b);
      }
      const failed = m.stopReason === "error";
      const em = typeof m.errorMessage === "string" ? m.errorMessage : "";
      if (failed && em) content.push({ type: "text", text: em });
      else if (m.stopReason === "aborted") content.push({ type: "text", text: em || "Aborted" });
      const u = m.usage && typeof m.usage === "object" ? m.usage : {};
      // Pi's own thinking level is the effort shown ("off" = none); a reply
      // that recorded none leaves the last one standing.
      piLevel(conv, m.thinkingLevel);
      const out = [{
        ...base, type: "assistant", ...(failed ? { isApiErrorMessage: true } : {}),
        message: { id: id || undefined, model: conv.piSet.has("model") ? undefined : m.model, content, stop_reason: m.stopReason,
          usage: { input_tokens: u.input, cache_creation_input_tokens: u.cacheWrite, cache_read_input_tokens: u.cacheRead, output_tokens: u.output } },
      }];
      // Pi records no turn end: a reply that stopped on its own ("stop", "length")
      // ends the run — a turn item (no duration) carries the turn's file list.
      if (m.stopReason === "stop" || m.stopReason === "length") out.push({ uuid: id ? `${id}:turn` : undefined, timestamp: rec.timestamp, type: "system", subtype: "turn_duration", durationMs: null });
      return out;
    }
    case "toolResult":
      return [{ ...base, type: "user", message: { content: [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.content, is_error: m.isError === true }] } }];
    case "bashExecution": {
      const out = str(m.output);
      const notes = [m.cancelled === true ? "(cancelled)" : "", Number.isInteger(m.exitCode) && m.exitCode !== 0 ? `exit ${m.exitCode}` : "", m.truncated === true ? "(output truncated)" : ""].filter(Boolean).join(" · ");
      return [
        { ...base, type: "user", message: { content: `<bash-input>${str(m.command)}</bash-input>` } },
        { uuid: id ? `${id}:out` : undefined, timestamp: rec.timestamp, type: "user", message: { content: `<bash-stdout>${out}</bash-stdout><bash-stderr>${notes}</bash-stderr>` } },
      ];
    }
    case "custom":
      return m.display === true ? [{ ...base, type: "user", isMeta: true, message: { content: m.content } }] : [];
    default: return []; // system (prompt + tools), branchSummary/compactionSummary (built from entries), unknown
  }
}

// codex's rollout (<CODEX_HOME>/sessions/…/rollout-*.jsonl, codex CLI 0.153+)
// as the claude-shaped records the engine reads. The conversation is the
// stream of event_msg `item_completed` items — what codex's own TUI draws —
// not the response_item history (that one also carries the injected
// instructions, environment and plugin context as user/developer messages):
// UserMessage → a prompt (text blocks, a local image as its path), AgentMessage
// → reply text (commentary and final answer alike), Reasoning → thinking (the
// summary codex recorded; usually none), CommandExecution → Bash + its output
// (exit code ≠ 0 or status failed → ✗), FileChange → Write / Edit (with the
// unified diff) / Delete per file, Extension web.search → WebSearch, ImageView
// → Read of the image, SubAgentActivity → Agent. task_complete is the turn's
// duration (its error a red line), turn_context the model + effort, a
// `compacted` record the boundary + its summary. 0.137-0.144 wrote no
// item_completed: their user_message / agent_message events are read as
// prompt / reply, their tool calls are not drawn.
// Any level of codex's shape (CODEX_EFFORT_RE, server/codex-models.js —
// minimal … xhigh, max, ultra, persistent, what a model lists next); "none" = no effort.
// A key for records codex gives no id (legacy prompts/replies, compactions):
// the timestamp plus a short hash of the text — two in one millisecond differ.
const cxKey = (kind, ts, text) => `cx:${kind}:${str(ts)}:${createHash("sha1").update(String(text)).digest("hex").slice(0, 10)}`;
const fileUrlPath = (p) => (typeof p === "string" ? p.replace(/^file:\/\//, "") : "");
function codexCommand(cmd) {
  if (typeof cmd === "string") return cmd;
  if (!Array.isArray(cmd)) return "";
  const a = cmd.map(String);
  // ["/bin/bash", "-lc", "ls -a"] → "ls -a"
  if (a.length === 3 && /(^|\/)(ba|z|da)?sh$/.test(a[0]) && /^-l?c$/.test(a[1])) return a[2];
  return a.join(" ");
}
export function codexRecords(conv, rec) {
  if (!rec || typeof rec !== "object") return [];
  const p = rec.payload;
  if (!p || typeof p !== "object") return [];
  const ts = rec.timestamp;
  if (rec.type === "turn_context") {
    if (typeof p.model === "string" && p.model) { conv.model = p.model.slice(0, 100); conv.piSet.add("model"); }
    if (typeof p.effort === "string" && CODEX_EFFORT_RE.test(p.effort)) { conv.effort = p.effort === "none" ? null : p.effort; conv.piSet.add("effort"); }
    return [];
  }
  if (rec.type === "compacted") {
    const key = cxKey("compact", ts, str(p.message));
    return [
      { uuid: key, timestamp: ts, type: "system", subtype: "compact_boundary", compactMetadata: {} },
      ...(str(p.message) ? [{ uuid: `${key}:summary`, timestamp: ts, type: "user", isCompactSummary: true, message: { content: str(p.message) } }] : []),
    ];
  }
  if (rec.type !== "event_msg") return [];
  switch (p.type) {
    case "task_complete": {
      const turn = str(p.turn_id);
      const out = [{ uuid: turn ? `cx:turn:${turn}` : undefined, timestamp: ts, type: "system", subtype: "turn_duration", durationMs: Number.isFinite(p.duration_ms) ? p.duration_ms : null }];
      const em = p.error && typeof p.error === "object" ? str(p.error.message) : typeof p.error === "string" ? p.error : "";
      if (em) out.unshift({ uuid: turn ? `cx:err:${turn}` : undefined, timestamp: ts, type: "assistant", isApiErrorMessage: true, message: { id: turn ? `cx:err:${turn}` : undefined, content: [{ type: "text", text: em }] } });
      return out;
    }
    case "turn_aborted": { // Esc mid-turn: the turn ends without a task_complete
      const turn = str(p.turn_id), key = turn ? `cx:abort:${turn}` : cxKey("abort", ts, str(p.reason));
      return [{ uuid: key, timestamp: ts, type: "assistant", message: { id: key, content: [{ type: "text", text: "Aborted" }], stop_reason: "aborted" } }];
    }
    case "user_message": // 0.137-0.144 (they wrote no item_completed — the two never meet in one rollout)
      return typeof p.message === "string" && p.message ? [{ uuid: cxKey("u", ts, p.message), timestamp: ts, type: "user", plain: true, message: { content: p.message } }] : [];
    case "agent_message": {
      const key = typeof p.message === "string" && p.message ? cxKey("a", ts, p.message) : "";
      return key ? [{ uuid: key, timestamp: ts, type: "assistant", message: { id: key, content: [{ type: "text", text: p.message }] } }] : [];
    }
    case "item_completed": break;
    default: return [];
  }
  const it = p.item;
  if (!it || typeof it !== "object") return [];
  const id = str(it.id);
  if (!id) return [];
  const base = { uuid: id, timestamp: ts };
  const tool = (name, input) => ({ ...base, type: "assistant", message: { id, content: [{ type: "tool_use", id, name, input }] } });
  const result = (text, isError) => ({ uuid: `${id}:out`, timestamp: ts, type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: isError }] } });
  switch (it.type) {
    case "UserMessage": {
      const parts = [];
      for (const b of Array.isArray(it.content) ? it.content : []) {
        if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
        else if (b && b.type === "local_image") parts.push(`[image: ${str(b.path)}]`);
      }
      return parts.length ? [{ ...base, type: "user", plain: true, message: { content: parts.join("\n") } }] : [];
    }
    case "AgentMessage": {
      const text = (Array.isArray(it.content) ? it.content : []).filter((b) => b && typeof b.text === "string").map((b) => b.text).join("\n");
      return text ? [{ ...base, type: "assistant", message: { id, content: [{ type: "text", text }] } }] : [];
    }
    case "Reasoning": {
      const text = (Array.isArray(it.summary_text) ? it.summary_text : []).map((t) => (typeof t === "string" ? t : str(t && t.text))).filter(Boolean).join("\n\n");
      return text ? [{ ...base, type: "assistant", message: { id, content: [{ type: "thinking", thinking: text }] } }] : [];
    }
    case "CommandExecution": {
      const code = Number.isInteger(it.exit_code) ? it.exit_code : null;
      // Anything but "completed" (failed, declined at the approval, interrupted) is ✗.
      const failed = (typeof it.status === "string" && it.status !== "completed") || (code !== null && code !== 0);
      const out = str(it.aggregated_output) || [str(it.stdout), str(it.stderr)].filter(Boolean).join("\n");
      return [tool("Bash", { command: codexCommand(it.command) }), result(code !== null && code !== 0 ? `${out}${out && !out.endsWith("\n") ? "\n" : ""}exit ${code}` : out, failed)];
    }
    case "FileChange": {
      const ch = it.changes && typeof it.changes === "object" ? Object.entries(it.changes) : [];
      const failed = it.status !== "completed";
      const outText = [str(it.stdout), str(it.stderr)].filter(Boolean).join("\n");
      const recs = [];
      ch.forEach(([path, c], i) => {
        if (!c || typeof c !== "object") return;
        const cid = i ? `${id}:${i}` : id;
        const input = c.type === "add" ? { file_path: path, content: str(c.content) }
          : c.type === "delete" ? { file_path: path }
          : { file_path: path, unified_diff: str(c.unified_diff), ...(typeof c.move_path === "string" && c.move_path ? { move_path: c.move_path } : {}) };
        const name = c.type === "add" ? "Write" : c.type === "delete" ? "Delete" : "Edit";
        recs.push({ uuid: cid, timestamp: ts, type: "assistant", message: { id: cid, content: [{ type: "tool_use", id: cid, name, input }] } });
        recs.push({ uuid: `${cid}:out`, timestamp: ts, type: "user", message: { content: [{ type: "tool_result", tool_use_id: cid, content: outText, is_error: failed }] } });
      });
      return recs;
    }
    case "Extension": {
      if (it.kind === "web.search") {
        const titles = (Array.isArray(it.results) ? it.results : []).map((r) => str(r && r.title)).filter(Boolean);
        const q = str(it.query) || str(it.action && (it.action.url || it.action.query));
        return [tool("WebSearch", { query: q }), result(titles.join("\n"), false)];
      }
      return [tool(str(it.kind).slice(0, 60) || "extension", {}), result("", false)];
    }
    case "ImageView": return [tool("Read", { file_path: fileUrlPath(it.path) }), result("(image)", false)];
    // agent_thread_id is the sub-agent's own session id: only a short hash of it
    // goes on the item (turnFiles tells threads apart by it).
    case "SubAgentActivity": return [tool("Agent", { description: `${str(it.kind)} ${str(it.agent_path)}`.trim(), ...(str(it.agent_thread_id) ? { agent_thread: createHash("sha256").update(str(it.agent_thread_id)).digest("hex").slice(0, 12) } : {}) }), result("", false)];
    // An item type not mapped yet is a card named by its type — never nothing.
    default: return [tool(str(it.type).slice(0, 60) || "item", {}), result("", false)];
  }
}

export function ingestText(conv, text) {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (conv.dialect === "pi") { for (const r of piRecords(conv, rec)) ingestRecord(conv, r); }
    else if (conv.dialect === "codex") { for (const r of codexRecords(conv, rec)) ingestRecord(conv, r); }
    else ingestRecord(conv, rec);
  }
}

function readRange(file, start, end) {
  const len = end - start;
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  try {
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally { closeSync(fd); }
}

// A replaced or shrunken file starts the picture over, but the counters keep
// counting: a client holding `after=<old rev>` still gets every new item, and
// `generation` on the wire tells it the old items are gone (drop and re-page).
function reset(conv) {
  const fresh = createConversation({ maxItems: conv.maxItems, dialect: conv.dialect, cwd: conv.cwd });
  const { rev, ord, generation } = conv;
  for (const k of Object.keys(fresh)) conv[k] = fresh[k];
  conv.rev = rev; conv.ord = ord; conv.generation = generation + 1;
}

// Incremental read: ingest what the file holds past the cursor, up to
// chunkBytes, stopping at the last newline (a torn tail is claude mid-write).
// Returns true when the file could be read (ingested or nothing new), false
// when it is unreadable (conv.complete is false then). A shrunken or
// replaced file (inode) restarts the conversation from zero. A record longer
// than a chunk is read whole up to MAX_LINE, past that skipped and counted.
export function readConversation(file, conv, { chunkBytes = CHUNK_BYTES, maxLine = MAX_LINE, tailBytes = TAIL_BYTES } = {}) {
  let st;
  try { st = statSync(file); } catch { conv.complete = false; return false; }
  if (st.size < conv.offset || (conv.ino !== undefined && conv.ino !== st.ino)) reset(conv);
  conv.ino = st.ino;
  if (!conv.started) {
    conv.started = true;
    if (st.size > tailBytes) {
      try {
        const nl = newlineAfter(file, st.size - tailBytes, st.size);
        if (nl >= 0) { conv.offset = nl + 1; conv.headEnd = conv.offset; conv.ord = Math.max(conv.ord, TAIL_ORD_BASE); }
      } catch { conv.started = false; conv.complete = false; return false; }
    }
  }
  if (st.size === conv.offset) { conv.complete = true; return true; }
  const start = conv.offset;
  let end = Math.min(st.size, start + chunkBytes);
  let buf;
  try { buf = readRange(file, start, end); } catch { conv.complete = false; return false; }
  let cut = buf.lastIndexOf(10);
  if (cut >= 0) cut += 1;
  else if (end >= st.size) cut = 0; // torn tail: wait
  else if (conv.wideAt !== undefined && st.size <= conv.wideAt) cut = 0; // torn over-long tail seen at this size: wait for growth
  else {
    try {
      const wide = readRange(file, start, Math.min(st.size, start + maxLine));
      const nl = wide.indexOf(10, buf.length);
      if (nl >= 0) { buf = wide; cut = nl + 1; conv.wideAt = undefined; }
      else if (start + wide.length >= st.size) { cut = 0; conv.wideAt = st.size; }
      else {
        // Over maxLine: skip the WHOLE record — scan on to its newline so the
        // cursor never lands mid-record (the remainder would be dropped as a
        // malformed line and counted a second time).
        let pos = start + wide.length, nl = -1;
        while (nl < 0 && pos < st.size) {
          const part = readRange(file, pos, Math.min(st.size, pos + chunkBytes));
          if (!part.length) break;
          const i = part.indexOf(10);
          if (i >= 0) nl = pos + i; else pos += part.length;
        }
        if (nl < 0) { cut = 0; conv.wideAt = st.size; } // the over-long record is itself torn: wait for growth
        else { cut = nl + 1 - start; conv.skipped++; conv.wideAt = undefined; }
        buf = Buffer.alloc(0);
      }
    } catch { conv.complete = false; return false; }
  }
  if (cut > 0 && buf.length) ingestText(conv, buf.toString("utf-8", 0, cut));
  conv.offset = start + cut;
  conv.complete = conv.offset >= st.size;
  return true;
}

const SCAN_BYTES = 64 * 1024;
// Absolute position of the first newline at or after `pos` (below `end`), -1 if none.
function newlineAfter(file, pos, end) {
  while (pos < end) {
    const part = readRange(file, pos, Math.min(end, pos + SCAN_BYTES));
    if (!part.length) return -1;
    const i = part.indexOf(10);
    if (i >= 0) return pos + i;
    pos += part.length;
  }
  return -1;
}
// Absolute position of the last newline before `pos`, -1 when none down to the
// start of the file.
function newlineBefore(file, pos) {
  while (pos > 0) {
    const from = Math.max(0, pos - SCAN_BYTES);
    const part = readRange(file, from, pos);
    const i = part.lastIndexOf(10);
    if (i >= 0) return from + i;
    pos = from;
  }
  return -1;
}

// Read the unread head backwards: one chunk before conv.headEnd (whole records
// only) is parsed on its own and put in front of the picture — ords below the
// first held item, rev 0 (an after= poll never re-sends history; a before=
// page carries it). Results the tail held for a tool_use in this chunk are
// attached (the owner's rev moves only if it is a tail item); an assistant
// message split across the cut joins the tail's item. Stops with headCut when
// the picture is full (maxItems). Returns the number of items added, or -1
// when the file could not be read / was replaced (the forward read resets).
export function backfillConversation(file, conv, { chunkBytes = CHUNK_BYTES, maxLine = MAX_LINE } = {}) {
  if (!(conv.headEnd > 0)) return 0;
  if (conv.items.length >= conv.maxItems) { cutHead(conv); return 0; }
  try {
    const st = statSync(file);
    if (st.ino !== conv.ino || st.size < conv.offset) return -1;
    const end = conv.headEnd;
    let start = Math.max(0, end - chunkBytes), headEnd = start;
    if (start > 0) {
      // The record holding byte `start` (end-1 is a newline: headEnd is a record start).
      const recStart = newlineBefore(file, start) + 1;
      let recEnd = newlineAfter(file, start, end);
      if (recEnd < 0) recEnd = end - 1;
      if (recEnd - recStart + 1 > maxLine) { conv.skipped++; start = recEnd + 1; } // over-long: skipped whole, as the forward read does
      else start = recStart;
      headEnd = recStart;
    }
    if (start >= end) { conv.headEnd = headEnd; if (!headEnd) finishHead(conv); return 0; }
    const tmp = createConversation({ maxItems: Infinity, dialect: conv.dialect, cwd: conv.cwd });
    tmp.headEnd = headEnd; // its own boundary orphans are held too
    tmp.stashAll = true;   // …and in the last chunk: its call may be held in conv (read below)
    // Fallback ids (`q<ord>` for records without a uuid) must not repeat across
    // chunks: each chunk numbers on from the last (below the tail's base).
    tmp.ord = conv.idSeq;
    // A record repeated across the cut (same uuid) is drawn once: the chunk
    // skips what the tail or a later chunk already read. The copy kept is the
    // later one, so a whole message repeated over several read boundaries can
    // keep its blocks in the later copy's order (forward keeps the first).
    const known = new Map([...conv.seen, ...(conv.headSeen || [])]);
    tmp.seen = new Map(known);
    ingestText(tmp, readRange(file, start, end).toString("utf-8"));
    conv.idSeq = tmp.ord;
    // Every chunk's uuids, the most recent SEEN_MAX (a duplicate is near its original).
    if (!conv.headSeen) conv.headSeen = new Map();
    for (const u of tmp.seen.keys()) if (!known.has(u)) { conv.headSeen.set(u, true); if (conv.headSeen.size > SEEN_MAX) conv.headSeen.delete(conv.headSeen.keys().next().value); }
    let add = tmp.items;
    // A message split across the cut: its earlier blocks go in front of the
    // held item's (any fragment, not only the chunk's last item — a queue line
    // or a notice can sit between two records of one message). The held item
    // keeps its place: the client already draws it there, so a line that sat
    // between the fragments shows above the message, where a forward read
    // shows it below the first fragment (content whole, that order differs).
    const merged = new Set();
    for (const frag of add) {
      if (frag.kind !== "assistant") continue;
      const held = conv.byMsgId.get(frag.msgId);
      if (!held || held === frag) continue;
      held.blocks = frag.blocks.concat(held.blocks).slice(0, BLOCKS_MAX);
      for (const b of frag.blocks) if (b.type === "tool_use") conv.toolUse.set(b.id, held);
      if (!held.model && frag.model) held.model = frag.model;
      merged.add(frag);
      touch(conv, held);
      for (const b of held.blocks) if (b.type === "tool_use" && !b.result && conv.orphanStash.has(b.id)) { b.result = conv.orphanStash.get(b.id); conv.orphanStash.delete(b.id); }
    }
    if (merged.size) add = add.filter((it) => !merged.has(it));
    // Queue lines still waiting at the end of the chunk: the tail's pairings
    // are replayed with them in front, as the forward read would have made them.
    replayWaits(conv, tmp);
    for (const it of add) {
      if (it.kind !== "assistant") continue;
      for (const b of it.blocks) if (b.type === "tool_use" && !b.result && conv.orphanStash.has(b.id)) { b.result = conv.orphanStash.get(b.id); conv.orphanStash.delete(b.id); }
    }
    for (const [id, r] of tmp.orphanStash) {
      // The call is held already (its record repeated after the cut was read in
      // the tail, the chunk's copy skipped): the result goes on it.
      const held = conv.toolUse.get(id);
      const blk = held && held.blocks.find((b) => b.type === "tool_use" && b.id === id);
      if (blk) { if (!blk.result) { blk.result = r; touch(conv, held); } tmp.orphanStash.delete(id); }
    }
    for (const [id, r] of tmp.orphanStash) if (conv.orphanStash.size < ORPHAN_STASH_MAX) conv.orphanStash.set(id, r); else conv.orphanResults++;
    conv.orphanResults += tmp.orphanResults;
    conv.skipped += tmp.skipped;
    // The tail's settings are later and win; the head fills what it never set.
    // A Pi setting the tail recorded stands even when it is null ("off", a cleared
    // name); one only the head recorded is taken over a value the tail merely implied.
    for (const k of ["title", "mode", "permissionMode", "model", "effort"]) {
      if (conv.piSet.has(k)) continue;
      if (tmp.piSet.has(k)) { conv[k] = tmp[k]; conv.piSet.add(k); } else if (!conv[k] && tmp[k]) conv[k] = tmp[k];
    }
    const room = conv.maxItems - conv.items.length;
    let full = false;
    if (add.length > room) { add = add.slice(add.length - room); full = true; }
    const base = conv.items.length ? conv.items[0].ord : conv.ord + 1;
    // A picture that held nothing (the tail had no item: one record over the
    // window, or only records that draw nothing) has no "before" cursor on the
    // client: these items are new to it, so they carry revs an after= poll sees.
    const live = conv.items.length === 0;
    add.forEach((it, i) => { it.ord = base - add.length + i; it.rev = live ? ++conv.rev : 0; });
    // Later records (a result, a fragment) find these like any held item.
    for (const it of add) {
      if (it.kind !== "assistant") continue;
      if (!conv.byMsgId.has(it.msgId)) conv.byMsgId.set(it.msgId, it);
      for (const b of it.blocks) if (b.type === "tool_use") conv.toolUse.set(b.id, it);
    }
    conv.items = add.concat(conv.items);
    conv.headEnd = headEnd;
    if (full) cutHead(conv);
    else if (!headEnd) finishHead(conv);
    // Only the first turn of the picture can reach back past its first item.
    // The first turn held before this chunk is computed again now that its
    // start may be read (its rev moves when the list changed); the chunk's own
    // first turn is computed again by the next chunk.
    for (let k = add.length; k < conv.items.length; k++) {
      const it = conv.items[k];
      if (!turnBoundary(conv, k)) continue;
      if (it.kind === "turn" && setTurnFiles(conv, it, k)) touch(conv, it);
      break;
    }
    return add.length;
  } catch { return -1; }
}
// The picture is full: the rest of the head stays unread (like eviction).
function cutHead(conv) { conv.headSeen = null; conv.headEnd = 0; conv.headCut = true; conv.truncated = true; conv.orphanStash.clear(); conv.waitLog = null; }
// The whole file is read: results still waiting found no call.
function finishHead(conv) { conv.headSeen = null; conv.headEnd = 0; conv.orphanResults += conv.orphanStash.size; conv.orphanStash.clear(); conv.waitLog = null; }
// Replay the tail's waitAdd / waitTake log with the chunk's still-waiting lines
// in front (each list is FIFO per text; a remove takes too). A take whose line
// changed moves its effects: the old line is no longer a duplicate and leaves
// the taker's `hides`, the new one is and joins it. What still waits after the
// replay is the list (a bubble appended later pairs with it), and the chunk's
// own log goes in front of the tail's for the chunk before it.
function replayWaits(conv, tmp) {
  if (!conv.waitLog) return;
  for (const L of ["queuedPrompt", "noticeSeen"]) {
    const wait = tmp[L].slice();
    const changed = [];
    for (const ev of conv.waitLog) {
      if (ev.L !== L) continue;
      if (ev.add) { wait.push(ev.add); if (wait.length > NOTICE_SEEN_MAX) wait.shift(); continue; }
      const i = wait.findIndex((e) => e.key === ev.key);
      const got = i < 0 ? null : wait.splice(i, 1)[0];
      if (got !== ev.got) { changed.push({ ev, old: ev.got, now: got }); ev.got = got; }
    }
    for (const { ev, old } of changed) {
      if (!old) continue;
      if (old.item && !ev.quiet) { old.item.dup = false; touch(conv, old.item); }
      if (ev.taker?.hides) {
        ev.taker.hides = ev.taker.hides.filter((id) => id !== old.id);
        if (!ev.taker.hides.length) delete ev.taker.hides;
        touch(conv, ev.taker);
      }
    }
    for (const { ev, now } of changed) {
      if (!now) continue;
      if (now.item && !ev.quiet) { now.item.dup = true; touch(conv, now.item); }
      if (ev.taker) { ev.taker.hides = [...(ev.taker.hides || []), now.id]; touch(conv, ev.taker); }
    }
    conv[L] = wait;
  }
  conv.waitLog = tmp.waitLog && tmp.waitLog.length + conv.waitLog.length <= WAIT_LOG_MAX ? tmp.waitLog.concat(conv.waitLog) : null;
}

// Backfill until `n` items lie before ord `before` (or the head is read, or
// the deadline passes). Returns false when the file could not be read.
export function backfillBefore(file, conv, before, n, deadline, opts = {}) {
  const held = () => { let k = 0; for (const it of conv.items) { if (it.ord >= before) break; k++; } return k; };
  while (conv.headEnd > 0 && held() < n) {
    if (backfillConversation(file, conv, opts) < 0) return false;
    if (Date.now() >= deadline) break;
  }
  return true;
}

// Wire form. Three ways in:
//   (none)        the last `limit` items (the tail of the conversation)
//   before=<ord>  the `limit` items before that position (scrolling up)
//   after=<rev>   every item whose rev is above it, lowest rev first (reconnect /
//                 poll) — `more` when the page could not hold them all, and
//                 `nextAfter` is the cursor for the rest
export function conversationWire(conv, { conversationId = null, after, before, limit } = {}) {
  const n = Math.min(PAGE_MAX, Math.max(1, Number.isInteger(limit) && limit > 0 ? limit : PAGE_DEFAULT));
  let items, more = false;
  const all = conv.items;
  let nextAfter = conv.rev;
  if (Number.isInteger(after)) {
    // Revs are not monotonic in ord (a tool result bumps an old item), so the
    // page is the rev-ORDER prefix: `nextAfter` (the page's highest rev) is a
    // cursor that misses nothing when `more` is set. The client places items
    // by ord.
    items = [];
    for (const it of all) if (it.rev > after) items.push(it);
    items.sort((a, b) => a.rev - b.rev);
    if (items.length > n) { items = items.slice(0, n); more = true; nextAfter = items[items.length - 1].rev; }
  } else if (Number.isInteger(before)) {
    let end = all.length;
    while (end > 0 && all[end - 1].ord >= before) end--;
    items = all.slice(Math.max(0, end - n), end);
    more = end - n > 0 || conv.headEnd > 0;
  } else {
    items = all.slice(Math.max(0, all.length - n));
    more = all.length > n;
  }
  const first = all.length ? all[0].ord : null;
  return {
    conversationId, title: conv.title, mode: conv.mode, permissionMode: conv.permissionMode, model: conv.model, effort: conv.effort,
    rev: conv.rev, nextAfter, generation: conv.generation, count: all.length, firstOrd: first, lastAt: conv.lastAt,
    // History on disk before firstOrd that a before= page reads (tail-first),
    // and history that will not be held (the picture filled up first).
    earlier: conv.headEnd > 0, headCut: conv.headCut,
    complete: conv.complete, truncated: conv.truncated, evicted: conv.evicted,
    // A floor, not the whole truth, when these are non-zero: records over
    // MAX_LINE were skipped; tool results found no tool_use (evicted, or an
    // oversize record held it) — the client draws the block as "no result".
    skipped: conv.skipped, orphanResults: conv.orphanResults,
    items, more,
  };
}

// ── Drafts ─────────────────────────────────────────────────────────────────
// { conversationId, text, attachments: [{id, pos}], revision, deviceId, updatedAt }
// on the agent record; a PATCH names the revision it saw (0 for none) and is
// refused 409 with the stored draft when the server has moved on — two devices
// never silently overwrite each other (design: keep both, let the person pick).
export const DRAFT_TEXT_MAX = 256 * 1024;
export const DRAFT_ATTACHMENTS_MAX = 20;
const DRAFT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // newline, tab, CR allowed

export function validateDraftPatch(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "body must be an object" };
  const { text, attachments = [], deviceId, revision, conversationId = null } = body;
  if (typeof text !== "string") return { error: "text (string) required" };
  if (text.length > DRAFT_TEXT_MAX) return { error: `text over ${DRAFT_TEXT_MAX} chars` };
  if (CONTROL_RE.test(text)) return { error: "text has control characters" };
  if (typeof deviceId !== "string" || !DRAFT_ID_RE.test(deviceId)) return { error: "deviceId (1-128 chars of letters, digits, . _ : -) required" };
  if (!Number.isInteger(revision) || revision < 0) return { error: "revision (non-negative integer) required" };
  if (conversationId !== null && (typeof conversationId !== "string" || !DRAFT_ID_RE.test(conversationId))) return { error: "conversationId must be a string id or null" };
  if (!Array.isArray(attachments) || attachments.length > DRAFT_ATTACHMENTS_MAX) return { error: `attachments must be an array of at most ${DRAFT_ATTACHMENTS_MAX}` };
  const atts = [];
  for (const a of attachments) {
    if (!a || typeof a !== "object" || typeof a.id !== "string" || !DRAFT_ID_RE.test(a.id) || !Number.isInteger(a.pos) || a.pos < 0 || a.pos > text.length) return { error: "attachments[]: {id, pos} with pos inside the text" };
    atts.push({ id: a.id, pos: a.pos });
  }
  return { draft: { conversationId, text, attachments: atts, deviceId, revision } };
}

// The stored shape, re-validated on the way out so a hand-edited record never
// puts garbage on the wire. null when absent or unusable.
export function safeDraft(d) {
  if (!d || typeof d !== "object" || Array.isArray(d)) return null;
  const v = validateDraftPatch({ text: d.text, attachments: d.attachments, deviceId: d.deviceId, revision: d.revision, conversationId: d.conversationId ?? null });
  if (v.error || v.draft.revision < 1) return null;
  return { ...v.draft, updatedAt: safeAt(d.updatedAt) };
}

export const draftEmpty = (d) => !d.text.length && !d.attachments.length;
