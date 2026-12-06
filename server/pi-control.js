// Pi's control channel — what Hadron asks the Pi in an agent's pane to DO,
// through Hadron's own Pi extension (extensions/pi/hadron.ts) instead of
// keystrokes: send a message (pi.sendUserMessage, steered into a running
// turn), stop the turn (ctx.abort), switch model (pi.setModel) or thinking
// level (pi.setThinkingLevel).
//
// Transport: a long poll. The extension POSTs /api/hook/pi-control with its
// pane + pid (verified like every Pi event) and the results of the commands it
// ran since; the server answers at once when commands are waiting, else holds
// the request up to HOLD_MS and answers with whatever arrived meanwhile (or
// nothing). The extension polls again right away, so a command waits at most
// one round trip. No socket file, no port of its own: Pi reaches the server
// the way its events already do.
//
// Everything here is runtime-only. A command that gets no result within its
// timeout is "no answer" — the caller decides what that means (an outbox
// entry becomes `uncertain`: the text may or may not have reached Pi).

export const PI_CONTROL_HOLD_MS = Math.max(200, parseInt(process.env.HADRON_PI_CONTROL_HOLD_MS || "", 10) || 25000);
// Between two polls the extension is still there: answered requests are
// followed by the next one within milliseconds.
export const PI_CONTROL_GAP_MS = 5000;
export const PI_COMMAND_TIMEOUT_MS = Math.max(200, parseInt(process.env.HADRON_PI_COMMAND_TIMEOUT_MS || "", 10) || 8000);
export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODELS_MAX = 200;
const RESULTS_MAX = 20;
const NAME_RE = /^[A-Za-z0-9._:\/@+-]{1,128}$/;
const CTRL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const clean = (v, max) => (typeof v === "string" ? v.replace(CTRL_RE, " ").trim().slice(0, max) : "");

// The extension's view of what it can switch to: { models: [{provider, id,
// name, reasoning}], model: {provider, id} | null, thinking }. Anything out of
// shape is dropped per field; never echoed.
export function validatePiInfo(info) {
  if (!info || typeof info !== "object") return null;
  const out = { models: [], model: null, thinking: null };
  if (Array.isArray(info.models)) {
    for (const m of info.models.slice(0, MODELS_MAX)) {
      if (!m || typeof m !== "object" || !NAME_RE.test(m.provider || "") || !NAME_RE.test(m.id || "")) continue;
      out.models.push({ provider: m.provider, id: m.id, name: clean(m.name, 80) || m.id, reasoning: m.reasoning === true });
    }
  }
  if (info.model && NAME_RE.test(info.model.provider || "") && NAME_RE.test(info.model.id || "")) out.model = { provider: info.model.provider, id: info.model.id };
  if (PI_THINKING_LEVELS.includes(info.thinking)) out.thinking = info.thinking;
  return out;
}

// One poll body → { pane, pid, results, info } or { error }.
export function validatePiPoll(b) {
  if (!b || typeof b !== "object") return { error: "body must be an object" };
  if (typeof b.pane !== "string" || !/^%\d+$/.test(b.pane)) return { error: "pane must be a tmux pane id (%N)" };
  const pid = Number(b.pid);
  if (!Number.isInteger(pid) || pid <= 0) return { error: "pid must be a positive integer" };
  if (b.results !== undefined && !Array.isArray(b.results)) return { error: "results must be an array" };
  const results = [];
  for (const r of (b.results || []).slice(0, RESULTS_MAX)) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(r.id)) continue;
    const res = { id: r.id, ok: r.ok === true };
    if (!res.ok) res.error = clean(r.error, 300) || "Pi refused it";
    // Pi could not take it at all (compacting, no model, no credentials): it
    // was not delivered, the caller may type it into Pi's editor instead.
    if (!res.ok && r.notTaken === true) res.notTaken = true;
    if (r.value && typeof r.value === "object") {
      const v = {};
      if (r.value.as === "prompt" || r.value.as === "steer") v.as = r.value.as;
      if (PI_THINKING_LEVELS.includes(r.value.level)) v.level = r.value.level;
      if (Object.keys(v).length) res.value = v;
    }
    results.push(res);
  }
  return { pane: b.pane, pid, results, info: b.info === undefined ? undefined : validatePiInfo(b.info), final: b.final === true };
}

// A command as Hadron sends it → the wire form the extension runs, or { error }.
export function validatePiCommand(op, args = {}) {
  if (op === "send") {
    if (typeof args.text !== "string" || !args.text.length) return { error: "text (non-empty string) required" };
    return { op, text: args.text };
  }
  if (op === "abort") return { op };
  if (op === "model") {
    if (!NAME_RE.test(args.provider || "") || !NAME_RE.test(args.model || "")) return { error: "model needs provider and model ids" };
    return { op, provider: args.provider, model: args.model };
  }
  if (op === "thinking") {
    if (!PI_THINKING_LEVELS.includes(args.level)) return { error: `level must be one of ${PI_THINKING_LEVELS.join(", ")}` };
    return { op, level: args.level };
  }
  return { error: "unknown command" };
}

let seq = 0;
const nextId = () => `c${Date.now().toString(36)}-${(++seq).toString(36)}`;

// One registry per server: agentId → channel { pid, pane, waiting, lastPollAt,
// queue, pending, info }.
export function createPiControl({ now = () => Date.now(), holdMs = PI_CONTROL_HOLD_MS } = {}) {
  const channels = new Map();
  const answer = (ch, extra = {}) => {
    const w = ch.waiting;
    if (!w) return;
    ch.waiting = null;
    clearTimeout(w.timer);
    // At most as many as one poll can report back (RESULTS_MAX).
    const commands = extra.replaced ? [] : ch.queue.splice(0, RESULTS_MAX);
    ch.lastPollAt = now();
    try { w.send({ commands, ...(ch.info ? {} : { needInfo: true }), ...extra }); } catch {}
  };
  // Commands handed out and never answered: Pi may or may not have taken them.
  const failHanded = (ch, error) => {
    const queued = new Set(ch.queue.map((q) => q.id));
    for (const [id, p] of ch.pending) {
      if (queued.has(id)) continue;
      clearTimeout(p.timer); ch.pending.delete(id);
      p.resolve({ ok: false, error, noAnswer: true });
    }
  };
  return {
    // A verified poll. `send(body)` answers it; `onClose(fn)` reports a client
    // that went away before the answer. Returns nothing; the answer comes later.
    poll(agentId, { pid, pane, results = [], info, final = false }, send, onClose) {
      let ch = channels.get(agentId);
      // A last word from a Pi that is no longer the pane's: nothing to report to.
      if (final && (!ch || ch.pid !== pid)) { try { send({ commands: [] }); } catch {} return; }
      if (ch && ch.pid !== pid) {
        // Another Pi in the pane (restarted): what the old one was handed is
        // lost; what it was never handed is meant for "the Pi in this pane" and
        // goes to the new one (same channel object — the command timers hold it).
        failHanded(ch, "Pi restarted before it answered");
        if (ch.waiting) answer(ch, { replaced: true });
        ch.pid = pid; ch.info = null;
      }
      if (!ch) { ch = { pid, pane, waiting: null, lastPollAt: 0, queue: [], pending: new Map(), info: null }; channels.set(agentId, ch); }
      ch.pane = pane;
      ch.lastPollAt = now();
      if (info) ch.info = info;
      for (const r of results) {
        const p = ch.pending.get(r.id);
        if (!p) continue;
        ch.pending.delete(r.id);
        clearTimeout(p.timer);
        p.resolve(r.notTaken ? { ...r, notDelivered: true } : r);
      }
      // The extension's last word before Pi tears it down (/new, /resume,
      // reload, quit): results only, answered at once, nothing handed out.
      // This Pi polls no more: not connected from now on (a command falls back at once).
      if (final) { if (ch.waiting) answer(ch, { replaced: true }); ch.lastPollAt = 0; try { send({ commands: [] }); } catch {} return; }
      // A second poll from the same pi replaces the first; the replaced one is
      // told so and backs off (two loops in one Pi must not ping-pong).
      if (ch.waiting) answer(ch, { replaced: true });
      const w = { send, timer: null };
      ch.waiting = w;
      if (ch.queue.length || !ch.info) { answer(ch); return; }
      w.timer = setTimeout(() => { if (ch.waiting === w) answer(ch); }, holdMs);
      w.timer.unref?.();
      onClose?.(() => { if (ch.waiting === w) { ch.waiting = null; clearTimeout(w.timer); ch.lastPollAt = now(); } });
    },
    connected(agentId) {
      const ch = channels.get(agentId);
      return Boolean(ch && (ch.waiting || now() - ch.lastPollAt < PI_CONTROL_GAP_MS));
    },
    info(agentId) { return this.connected(agentId) ? channels.get(agentId).info : null; },
    lastPollAt(agentId) { return channels.get(agentId)?.lastPollAt || 0; },
    // → Promise<{ ok, error?, value?, noAnswer? }>. Never rejects.
    command(agentId, op, args = {}, { timeoutMs = PI_COMMAND_TIMEOUT_MS } = {}) {
      const c = validatePiCommand(op, args);
      if (c.error) return Promise.resolve({ ok: false, error: c.error });
      if (!this.connected(agentId)) return Promise.resolve({ ok: false, error: "Hadron's Pi extension is not connected", notConnected: true });
      const ch = channels.get(agentId);
      const id = nextId();
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          ch.pending.delete(id);
          const qi = ch.queue.findIndex((q) => q.id === id);
          // Never handed out: it was not delivered, and now it never will be.
          if (qi >= 0) { ch.queue.splice(qi, 1); resolve({ ok: false, error: "Hadron's Pi extension did not pick it up", notDelivered: true }); }
          else resolve({ ok: false, error: "no answer from Hadron's Pi extension — Pi may or may not have taken it", noAnswer: true });
        }, timeoutMs);
        timer.unref?.();
        ch.pending.set(id, { resolve, timer });
        ch.queue.push({ id, ...c });
        answer(ch);
      });
    },
    drop(agentId) {
      const ch = channels.get(agentId);
      if (!ch) return;
      failHanded(ch, "the agent went away");
      for (const p of ch.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: "the agent went away", notDelivered: true }); }
      ch.pending.clear(); ch.queue.length = 0;
      if (ch.waiting) answer(ch, { replaced: true });
      channels.delete(agentId);
    },
  };
}

// The text a control-channel send must NOT carry: Pi's own commands ("/tree",
// "/compact") and a bash line ("!ls") are typed at its prompt — sent through
// sendUserMessage they would reach the model as prose. Those go by paste.
export const piTypedOnly = (text) => /^\s*[\/!]/.test(text);
