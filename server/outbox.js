import { CODEX_MODEL_ID_RE, CODEX_EFFORT_RE } from "./codex-models.js";
// The composer's outbox (chat view, block G3): what the operator asked Hadron to
// deliver to an agent's pane and how far it got. One list per agent on the
// record (`outbox`, absent when empty), so a phone and a laptop see the same
// picture and a server restart loses nothing.
//
//   { id, text, at, state, deviceId?, handedAt?, error? }
//   state: queued     waiting for the agent's dialog to go away (it was blocked
//                     when the message arrived — a paste then would land in the
//                     permission dialog). A WORKING pane is pasted at once:
//                     claude queues input typed during a turn and reads it with
//                     its next step (prod 2026-11-08: a turn of continuous tool
//                     calls never showed the prompt, two messages waited an hour)
//          sending    the paste is in flight right now
//          handed     pasted + Enter pressed; the conversation will show it as
//                     a user turn once claude records it (the client matches the
//                     text and removes the entry — or the HANDED_TTL prunes it)
//          failed     refused: the pane was a shell, tmux did not answer — the
//                     entry stays with its reason until dismissed
//          uncertain  the server went down while it was `sending`: the paste
//                     may or may not have landed. Never resent on its own.
//
// `id` is the client's request id — a retried POST with the same id is answered
// with the entry it already made, never a second paste.

export const OUTBOX_MAX = 20;
export const OUTBOX_TEXT_MAX = 256 * 1024;
export const HANDED_TTL_MS = Math.max(1000, parseInt(process.env.HADRON_OUTBOX_HANDED_TTL_MS || "", 10) || 15 * 60 * 1000);
export const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const STATES = new Set(["queued", "sending", "handed", "failed", "uncertain"]);
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
export const WIRE_TEXT = 500; // the list form clips the text; GET /outbox carries it whole

export function validateEntry({ text, requestId, deviceId, idleOnly = false }) {
  if (typeof text !== "string" || text.length === 0) return { error: "text (non-empty string) required" };
  if (text.length > OUTBOX_TEXT_MAX) return { error: `text over ${OUTBOX_TEXT_MAX} chars` };
  if (CONTROL_RE.test(text)) return { error: "text has control characters" };
  if (typeof requestId !== "string" || !ID_RE.test(requestId)) return { error: "requestId (1-128 chars of letters, digits, . _ : -) required" };
  if (deviceId !== undefined && (typeof deviceId !== "string" || !ID_RE.test(deviceId))) return { error: "deviceId must be 1-128 chars of letters, digits, . _ : -" };
  if (typeof idleOnly !== "boolean") return { error: "idleOnly must be a boolean" };
  return { entry: { id: requestId, text, at: new Date().toISOString(), state: "queued", ...(deviceId ? { deviceId } : {}), ...(idleOnly ? { idleOnly: true } : {}) } };
}

// Dispatch holds a queued entry that was written for another conversation
// (/clear, a resume of another session since): it is served `stale` and the
// composer offers it back instead of pasting it into the new conversation.
export function entryStale(e, currentConversationId) {
  return Boolean(e.conversationId && currentConversationId && e.conversationId !== currentConversationId);
}

// The stored list, re-validated on the way in from disk: a hand-edited record
// never puts garbage on the wire, and a `sending` entry found at boot is the
// restart case — the paste may have landed, so it becomes `uncertain`.
export function safeOutbox(list, { boot = false } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object" || typeof e.id !== "string" || !ID_RE.test(e.id) || typeof e.text !== "string" || !e.text.length || e.text.length > OUTBOX_TEXT_MAX || CONTROL_RE.test(e.text)) continue;
    if (!STATES.has(e.state)) continue;
    if (out.some((x) => x.id === e.id)) continue;
    const clean = { id: e.id, text: e.text, at: safeAt(e.at) || new Date().toISOString(), state: e.state };
    if (typeof e.deviceId === "string" && ID_RE.test(e.deviceId)) clean.deviceId = e.deviceId;
    if (typeof e.conversationId === "string" && /^[a-f0-9]{8,64}$/.test(e.conversationId)) clean.conversationId = e.conversationId;
    if (e.idleOnly === true) clean.idleOnly = true;
    if (e.state === "handed") {
      clean.handedAt = safeAt(e.handedAt) || clean.at; // never a handed entry that cannot age out
      if (e.handedWhile === "working" || e.handedWhile === "prompt") clean.handedWhile = e.handedWhile;
    }
    if ((e.state === "failed" || e.state === "uncertain") && typeof e.error === "string") clean.error = e.error.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
    if (boot && clean.state === "sending") { clean.state = "uncertain"; clean.error = "the server restarted while this was being delivered — it may or may not have reached claude"; }
    out.push(clean);
    if (out.length >= OUTBOX_MAX) break;
  }
  return out;
}

function safeAt(v) {
  if (typeof v !== "string" || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Handed entries older than the TTL are forgotten: the conversation shows the
// turn by then, or claude never recorded it and the operator has long looked.
// Failed/uncertain ones wait for the operator (Retry / Discard) for a day.
export const SETTLED_TTL_MS = 24 * 3600 * 1000;
export function pruneOutbox(list, now = Date.now()) {
  return list.filter((e) => {
    if (e.state === "handed") return !(e.handedAt && now - Date.parse(e.handedAt) > HANDED_TTL_MS);
    if (e.state === "failed" || e.state === "uncertain") return !(e.at && now - Date.parse(e.at) > SETTLED_TTL_MS);
    return true;
  });
}
// Room for one more: when the list is at the cap, the oldest failed/uncertain
// entry gives way (it only waited for a dismissal); nothing live is evicted.
export function makeRoom(list) {
  if (list.length < OUTBOX_MAX) return true;
  const i = list.findIndex((e) => e.state === "failed" || e.state === "uncertain");
  if (i === -1) return false;
  list.splice(i, 1);
  return true;
}

// Per-agent serialisation: every paste into a pane (immediate, queued, legacy
// `hadron message`) runs after the one before it — two deliveries can no longer
// interleave their paste and Enter.
const chains = new Map();
export function withPaneLock(agentId, fn) {
  const prev = chains.get(agentId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chains.set(agentId, next);
  next.finally(() => { if (chains.get(agentId) === next) chains.delete(agentId); }).catch(() => {});
  return next;
}

// What goes on the token-bearing sessions list: every entry, text clipped.
export function outboxWire(list) {
  return list.map((e) => ({ ...e, text: e.text.length > WIRE_TEXT ? e.text.slice(0, WIRE_TEXT) : e.text, chars: e.text.length, ...(e.text.length > WIRE_TEXT ? { truncated: true } : {}) }));
}

// Can a paste reach claude's input line? At the prompt it becomes the next
// turn; while working claude queues it for its next step; only a dialog
// (blocked) would swallow it. Unknown/unset states count as the prompt: only a
// pane KNOWN to show a dialog waits.
export const atPrompt = (state) => state !== "blocked";
// …but only once the detector has looked at the pane since boot: `state` is
// not persisted (every agent loads as idle), so for the first seconds after a
// restart "idle" means nothing. A 5-s manual PATCH of the state (the override
// window) is the operator's word over the detector's, deliberately.
export const dispatchable = (s, verdictSeen) => Boolean(verdictSeen) && atPrompt(s.state);

// An `idleOnly` entry (the composer bar's `/model` / `/effort` — when:"idle")
// is a slash command: pasted mid-turn claude would queue it as the next PROMPT
// text, so it waits for the prompt proper — idle or done, never working.
// Ordinary entries keep the mid-turn paste. The head of the list waits with it
// (order is kept: a message typed after a model pick goes after the switch).
export const IDLE_STATES = new Set(["idle", "done"]);
// A block that is claude refusing a turn at its own empty prompt — no dialog,
// nothing retrying — takes a switch too: "Model unavailable" is exactly when
// the operator picks another model, and a different model can be under its
// own usage limit. (The pane is still read under the lock: an empty ❯ box and
// no retry banner, deliverOutboxEntry.)
export const SWITCH_BLOCKS = new Set(["Model unavailable", "Usage limit", "Context full", "Login needed"]);
export const switchable = (s) => IDLE_STATES.has(s.state) || (s.state === "blocked" && SWITCH_BLOCKS.has(s.blockReason) && !s.dialog);
// Order: an entry waits for every queued entry ahead of it — except a switch
// during one of those blocks: the ordinary messages ahead of it are waiting
// on the block itself, which the switch is the way out of (and a message
// typed before the switch is best read by the new model). Switches keep their
// order among themselves.
export const switchBlock = (s) => s.state === "blocked" && switchable(s);
export const heldBehind = (s, entry, earlier, isStale) => earlier.some((o) => o.state === "queued" && !isStale(o) && !(entry?.idleOnly && !o.idleOnly && switchBlock(s)));
export const entryReady = (s, verdictSeen, e) => (e?.idleOnly ? Boolean(verdictSeen) && switchable(s) : dispatchable(s, verdictSeen));
// A claude agent blocked on its subscription's usage window (state-detector.js
// usageWindow: "You've hit your session limit · …", "You've hit your 5-hour
// limit · …", "Goal paused · usage limit reached · send a message after it
// resets …") at its empty prompt waits for the window to reset. Hadron learns
// the reset time from claude's statusline receipt (server/quota.js): the window
// the head names (session / 5-hour → five_hour), or for a head that names none
// the latest reset of the windows used up — `atLimit`, claude's own percentage
// ≥ 100 (a rounded 100 is not). A used-up window whose reset is still to come
// and falls after the block began describes this block whenever the receipt
// was written (the sink rewrites an unchanged picture only every 5 min, and
// usageSince is the restart time after a Hadron restart during the block); no
// such window = reset time unknown: the queue stays as it is. Credits, spend caps, shared budgets, a model's own limit, a 429 / rate
// limit and the retry banners claude retries itself are "Usage limit" too, but
// the receipt does not describe them: never armed (usageArmed below, decided by
// the caller).
export const usageLimitBlock = (s) => !s.backend && s.state === "blocked" && s.blockReason === "Usage limit" && !s.dialog;
export function quotaResetAt(quota, now = Date.now(), { window = "any", since = null } = {}) {
  let best = null;
  for (const w of quota?.windows || []) {
    if (window !== "any" && w?.key !== window) continue;
    if (w?.atLimit !== true || typeof w.resetsAt !== "number") continue;
    const ms = w.resetsAt * 1000;
    if (ms > now && (since === null || ms > since) && (best === null || ms > best)) best = ms;
  }
  // Another window of the receipt used up too and resetting later (the weekly one
  // under a session head): a paste at the named window's reset would meet that
  // limit and the message would be used up — wait for the later reset.
  if (window !== "any" && best !== null) {
    const later = quotaResetAt(quota, now, { since });
    if (later > best) best = later;
  }
  return best;
}
// The first attempt goes USAGE_GRACE_MS after the reset (a server-side reset
// that lags, a fast local clock). An attempt whose paste landed is the last for
// that reset: claude back on the limit after it means the message met the limit
// again, and the next queued message is NOT sent (gaveUp). An attempt that
// failed before anything was pasted counts too (the budget is per reset, not per
// paste) and leaves the entry queued: the SAME entry is tried once more
// USAGE_RETRY_MS later, and only while it is still first in the queue.
const envMs = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : dflt; };
export const USAGE_GRACE_MS = envMs("HADRON_USAGE_GRACE_MS", 90 * 1000);
export const USAGE_RETRY_MS = envMs("HADRON_USAGE_RETRY_MS", 15 * 60 * 1000);
export const USAGE_ATTEMPTS = 2;
// A delivery held this long past its due time is said: wire holdReason, a
// warnOnce and a `hadron doctor` note.
export const USAGE_HOLD_WARN_MS = envMs("HADRON_USAGE_HOLD_WARN_MS", 5 * 60 * 1000);
// Runtime-only, on the session:
//   usageSince    when Hadron first read this usage-limit block (ms)
//   usageArmed    this block is one the receipt describes (window head on screen,
//                 the builtin claude launcher) — set by the dispatcher each tick
//   usageResetAt  the reset Hadron waits for (ms)
//   usageTry      { for: reset, n: attempts made, at: ms of the last, entry: its
//                 entry id, landed: its paste landed } — a LATER reset starts again
//   usageHold     { reason, since } — the last attempt the screen held
// A turn that ends normally (idle/done) forgets all of it: the limit is behind it.
export function trackUsageLimit(s, quota, now = Date.now(), { armed = false } = {}) {
  if (IDLE_STATES.has(s.state)) { clearUsage(s); return; }
  if (!usageLimitBlock(s)) return; // a turn in flight (the attempt's own) keeps what is known
  if (!s.usageSince) s.usageSince = now;
  // Not armed (another head on screen, a wrapper launcher): nothing is sent and
  // the wire says the reset is unknown. A reset already learned is kept for the
  // rest of this block — the receipt drops a window once its reset has passed,
  // so a passing reading (a screen redrawn, a login prompt) must not forget it.
  s.usageArmed = Boolean(armed);
  if (!armed) { delete s.usageHold; return; }
  const r = quotaResetAt(quota, now, { window: s.usageWindow === "five_hour" ? "five_hour" : "any", since: s.usageSince });
  if (r && r > (s.usageResetAt || 0)) {
    s.usageResetAt = r;
    if (s.usageTry && s.usageTry.for < r) delete s.usageTry;
  }
}
export function clearUsage(s) {
  for (const k of ["usageSince", "usageArmed", "usageResetAt", "usageTry", "usageHold"]) delete s[k];
}
// The first ordinary queued entry the dispatcher would send — the one a timed
// send would carry. `conv` = the pane's current conversation id: an entry
// written for another conversation is `stale`, skipped like the dispatcher does.
const usageHead = (s, conv = null) => (Array.isArray(s.outbox) ? s.outbox : []).find((e) => e.state === "queued" && !e.idleOnly && !entryStale(e, conv));
const tryFor = (s) => (s.usageTry && s.usageTry.for === s.usageResetAt ? s.usageTry : null);
// Why no further attempt is made for this reset, or null.
export function usageStopReason(s, headId, conv = null) {
  if (headId === undefined) headId = usageHead(s, conv)?.id;
  const t = tryFor(s);
  if (!t) return null;
  if (t.landed) return "the message sent after the reset met the limit again — nothing more is sent for this reset";
  if (t.n >= USAGE_ATTEMPTS) return "both attempts failed before anything was pasted";
  if (headId !== t.entry) return "the message the first attempt was for is no longer first in the queue";
  return null;
}
// When the next attempt is due (ms), or null: nothing known, or no attempt left.
export function usageDueAt(s, headId, conv = null) {
  if (!s.usageArmed || !s.usageResetAt) return null;
  const t = tryFor(s);
  if (!t) return s.usageResetAt + USAGE_GRACE_MS;
  return usageStopReason(s, headId, conv) ? null : t.at + USAGE_RETRY_MS;
}
// Ready for `entryId` (the entry the dispatcher would send) now.
export const usageReady = (s, now = Date.now(), entryId) => {
  if (!usageLimitBlock(s)) return false;
  const due = usageDueAt(s, entryId);
  return due !== null && now >= due;
};
// An attempt made: `landed` = the paste went in (handed, or pasted with Enter
// unconfirmed); false = it failed before anything was pasted.
export function markUsageTry(s, entryId, landed, now = Date.now()) {
  const n = tryFor(s)?.n || 0;
  s.usageTry = { for: s.usageResetAt, n: n + 1, at: now, entry: entryId, landed: Boolean(landed) };
  delete s.usageHold;
}
// The wire's picture (token-bearing list only): the reset waited for (null =
// not known) and when the attempt goes, `retry` for the second attempt,
// `gaveUp` + `stopReason` once no attempt is left, and why a due attempt is
// still held once that has lasted.
export function usageWire(s, now = Date.now(), conv = null) {
  if (!usageLimitBlock(s)) return undefined;
  if (!s.usageArmed || !s.usageResetAt) return { resetsAt: null };
  const due = usageDueAt(s, undefined, conv);
  if (due === null) return { resetsAt: new Date(s.usageResetAt).toISOString(), sendAt: null, gaveUp: true, stopReason: usageStopReason(s, undefined, conv) };
  const w = { resetsAt: new Date(s.usageResetAt).toISOString(), sendAt: new Date(due).toISOString() };
  if (tryFor(s)) w.retry = true;
  if (s.usageHold && now - due > USAGE_HOLD_WARN_MS) w.holdReason = s.usageHold.reason;
  return w;
}

// The head ordinary entry (`headId`) is due at the reset, but the dispatcher's
// next is a queued switch (/model, /effort — idle-only, judged first during the
// block): nothing is sent while it waits for claude's empty prompt. Said like a
// held paste — usageHold (`switch` marks it as this rule's) → wire holdReason
// once it lasts, and the doctor note. Returns the due time while held, else null
// (a hold this rule set is cleared; one the paste itself set is left alone).
export function usageSwitchHold(s, next, headId, now = Date.now()) {
  const due = next?.idleOnly && headId && usageLimitBlock(s) ? usageDueAt(s, headId) : null;
  if (due !== null && now >= due) {
    const label = String(next.text || "").split("\n")[0].trim().slice(0, 40);
    const reason = `the queued switch "${label}" goes first and waits for claude's empty prompt — remove it (×) to let the message go`;
    if (s.usageHold?.reason !== reason) s.usageHold = { reason, since: now, switch: next.id };
    return due;
  }
  if (s.usageHold?.switch) delete s.usageHold;
  return null;
}

// A paste handed this recently may have started a turn the detector has not
// read yet: an idleOnly entry waits it out.
export const IDLE_SETTLE_MS = 3000;
export const recentlyHanded = (list, now = Date.now()) => (Array.isArray(list) ? list : []).some((e) => e.state === "handed" && e.handedAt && now - Date.parse(e.handedAt) < IDLE_SETTLE_MS);

// A handoff waiting for the turn to end (POST /handoff {when: "idle"}): the
// target and the messages typed for it, in order. Re-validated on the way in
// from disk like the outbox; anything malformed is dropped whole or per message.
export const HANDOFF_TARGETS = ["claude", "cursor", "codex"];
export function safeHandoffQueued(q) {
  if (!q || typeof q !== "object" || !HANDOFF_TARGETS.includes(q.to)) return null;
  const out = { to: q.to };
  if (typeof q.model === "string" && CODEX_MODEL_ID_RE.test(q.model)) out.model = q.model;
  if (out.model && typeof q.effort === "string" && CODEX_EFFORT_RE.test(q.effort)) out.effort = q.effort;
  if (typeof q.launchCommand === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(q.launchCommand)) out.launchCommand = q.launchCommand;
  const msgs = [];
  for (const m of Array.isArray(q.messages) ? q.messages : []) {
    if (!m || typeof m.text !== "string" || !m.text.length || m.text.length > OUTBOX_TEXT_MAX || CONTROL_RE.test(m.text)) continue;
    if (typeof m.requestId !== "string" || !ID_RE.test(m.requestId) || msgs.some((x) => x.requestId === m.requestId)) continue;
    msgs.push({ text: m.text, requestId: m.requestId, at: safeAt(m.at) || new Date().toISOString() });
    if (msgs.length >= OUTBOX_MAX) break;
  }
  if (!msgs.length) return null;
  out.messages = msgs;
  out.at = safeAt(q.at) || msgs[0].at;
  if (typeof q.error === "string" && q.error) out.error = q.error.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 300);
  return out;
}
// The list form: texts clipped like outbox rows; `started` (runtime only) while it fires.
export function handoffQueuedWire(q) {
  return { ...q, messages: q.messages.map((m) => ({ ...m, text: m.text.length > WIRE_TEXT ? m.text.slice(0, WIRE_TEXT) : m.text, chars: m.text.length, ...(m.text.length > WIRE_TEXT ? { truncated: true } : {}) })) };
}
