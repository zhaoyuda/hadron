// Hadron on a phone (/m). A small standalone client: the agent list, one
// conversation, a composer, the permission card and ■ stop. Nothing from the
// desktop client is loaded. One data flow: poll → model → patch the DOM.
//   list screen:          GET /api/sessions every 3 s
//   conversation screen:  GET …/conversation every 1 s (+ the sessions list every 3 s)
// Paused while the page is hidden; a tick never overlaps the previous one.
"use strict";

const TOKEN = window.HADRON_TOKEN || "";
const $ = (id) => document.getElementById(id);
const STALE_MS = 3 * 864e5;
const PAGE = 200;
const SAFE_URL = /^(https?:|mailto:|#)/i;

function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (TOKEN) headers["x-hadron-token"] = TOKEN;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  return fetch(path, { ...opts, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
}
const enc = encodeURIComponent;
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function ago(iso) {
  const t = Date.parse(iso || ""); if (!Number.isFinite(t)) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
function hash(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return `${s.length}:${(h >>> 0).toString(36)}`; }
let toastT = 0;
function toast(msg) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2500); }

// ── markdown: marked + our own allowlist sanitizer ──
// Only the tags below survive; script/style/iframe/form/svg… are dropped with
// their content; every attribute is dropped except a safe href, align, start
// and a code block's language class. Images become their alt text.
const KEEP = new Set("p br hr h1 h2 h3 h4 h5 h6 strong b em i del s code pre blockquote ul ol li a table thead tbody tr th td sup sub kbd span div".split(" "));
const DROP = new Set("script style iframe frame frameset object embed form input button select textarea template noscript svg math link meta base title audio video source canvas dialog".split(" "));
function cleanInto(src, dst) {
  for (const n of src.childNodes) {
    if (n.nodeType === 3) { dst.appendChild(document.createTextNode(n.nodeValue)); continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.tagName.toLowerCase();
    if (DROP.has(tag)) continue;
    if (tag === "img") { const alt = n.getAttribute("alt"); if (alt) dst.appendChild(document.createTextNode(`[${alt}]`)); continue; }
    if (!KEEP.has(tag)) { cleanInto(n, dst); continue; }
    const out = document.createElement(tag);
    if (tag === "a") {
      const href = (n.getAttribute("href") || "").trim();
      if (SAFE_URL.test(href)) { out.setAttribute("href", href); out.setAttribute("target", "_blank"); out.setAttribute("rel", "noopener noreferrer"); }
    } else if ((tag === "td" || tag === "th") && /^(left|right|center)$/.test(n.getAttribute("align") || "")) out.setAttribute("align", n.getAttribute("align"));
    else if (tag === "ol" && /^\d{1,6}$/.test(n.getAttribute("start") || "")) out.setAttribute("start", n.getAttribute("start"));
    else if (tag === "code" && /^language-[\w+#.-]{1,30}$/.test(n.getAttribute("class") || "")) out.className = n.getAttribute("class");
    cleanInto(n, out);
    dst.appendChild(out);
  }
}
function renderMarkdown(text, into) {
  if (typeof marked === "undefined" || text.length > 200000) { into.appendChild(el("p", "plain", text)); return; }
  try {
    const doc = new DOMParser().parseFromString(marked.parse(text, { gfm: true, breaks: false }), "text/html");
    cleanInto(doc.body, into);
  } catch { into.replaceChildren(el("p", "plain", text)); }
}

// ── reconcile a container's children with a list of keyed units ──
// A node is re-rendered only when its unit's sig changed; returns the keys new
// to the container.
function reconcile(box, units, nodes, render) {
  const seen = new Set(), fresh = [];
  fresh.changed = 0;
  let prev = null;
  for (const u of units) {
    let n = nodes.get(u.key);
    if (!n || n._sig !== u.sig) {
      const m = render(u); m._sig = u.sig; m.dataset.key = u.key;
      if (n) n.replaceWith(m); else fresh.push(u.key);
      fresh.changed++;
      n = m; nodes.set(u.key, n);
    }
    seen.add(u.key);
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== n) box.insertBefore(n, want);
    prev = n;
  }
  for (const [k, n] of nodes) if (!seen.has(k)) { n.remove(); nodes.delete(k); }
  return fresh;
}

// ── sessions ──
let sessions = [], sessionsAt = 0, failures = 0, lastOk = 0, authLost = false;
const sess = (id) => sessions.find((s) => s.id === id) || null;
function backendOf(s) {
  if (s.backend === "cursor" || s.backend === "codex" || s.backend === "pi") return s.backend;
  return s.handoffFrom === "claude" ? "claude" : "shell";
}
const MARK = { claude: "C", codex: "X", cursor: "R", pi: "π", shell: "$" };
const NAME = { claude: "claude", codex: "codex", cursor: "cursor", pi: "pi", shell: "shell" };
function needsMe(s) {
  if (!((s.attentionRev || 0) > (s.ackRev || 0))) return false;
  const t = Date.parse(s.attentionAt || "");
  return !Number.isFinite(t) || Date.now() - t < STALE_MS;
}
function stateOf(s) {
  if (s.state === "blocked") return { cls: "need", label: s.blockReason || "Needs input" };
  if (s.state === "working") return { cls: "work", label: "Working" };
  if (needsMe(s)) return { cls: "done", label: "Done" };
  return { cls: "idle", label: "" };
}
function rank(s) { return s.state === "blocked" ? 0 : needsMe(s) ? 1 : s.state === "working" ? 2 : s.parked ? 4 : 3; }
const lastAt = (s) => Date.parse(s.transcript?.lastActivityAt || s.attentionAt || s.ackAt || "") || 0;

async function pollSessions() {
  try {
    const r = await api("/api/sessions");
    if (r.status === 401) { authLost = true; throw new Error("401"); }
    if (!r.ok) throw new Error(String(r.status));
    const data = await r.json();
    sessions = Array.isArray(data) ? data : (data.sessions || []);
    sessionsAt = Date.now(); ok();
  } catch { fail(); }
  renderList();
  if (openId) { renderChrome(); syncPending(); renderCard(); maybeAck(); }
}
function ok() { failures = 0; lastOk = Date.now(); authLost = false; renderOffline(); }
function fail() { failures++; renderOffline(); }
function renderOffline() {
  const b = $("offline");
  b.hidden = failures === 0;
  if (failures) b.textContent = authLost ? "Not signed in — reload the page" : `Offline — reconnecting…${lastOk ? ` · updated ${ago(new Date(lastOk).toISOString())} ago` : ""}`;
}

const rowNodes = new Map();
function snippet(s) {
  if (backendOf(s) === "shell") return "shell";
  const t = s.transcript?.lastReply?.text || "";
  return t.replace(/```[\s\S]*?```/g, " ").replace(/[#*_`>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
}
function renderList() {
  const list = [...sessions].sort((a, b) => rank(a) - rank(b) || lastAt(b) - lastAt(a));
  const units = list.map((s) => {
    const st = stateOf(s), be = backendOf(s);
    const d = { name: s.name || s.id, be, st, snip: snippet(s), when: ago(s.transcript?.lastActivityAt), parked: !!s.parked };
    return { key: s.id, d, sig: JSON.stringify(d) };
  });
  reconcile($("rows"), units, rowNodes, (u) => {
    const d = u.d, row = el("button", `row st-${d.st.cls}${d.parked ? " parked" : ""}`);
    row.type = "button"; row.dataset.id = u.key;
    const av = el("span", `av be-${d.be}`, MARK[d.be]);
    const body = el("span", "row-body");
    const l1 = el("span", "row-l1"); l1.append(el("span", "row-name", d.name), el("span", "row-when", d.when));
    const l2 = el("span", "row-l2");
    if (d.st.label) l2.appendChild(el("span", "row-state", d.st.label));
    l2.appendChild(el("span", "row-snip", d.snip));
    body.append(l1, l2);
    row.append(av, body);
    if (d.st.cls !== "idle") row.appendChild(el("span", "dot"));
    return row;
  });
  const e = $("rows").querySelector(":scope > .empty");
  if (units.length && e) e.remove();
  else if (!units.length && !e && lastOk) $("rows").appendChild(el("div", "empty", "No agents"));
}
$("rows").addEventListener("click", (e) => { const r = e.target.closest(".row"); if (r) openConv(r.dataset.id, true); });

// ── the conversation model ──
let openId = null, conv = null, openedAt = 0;
function freshConv(id) { return { id, items: new Map(), rev: null, generation: null, conversationId: null, earlier: false, reason: null, readable: true, dirty: true, nodes: new Map(), open: new Set(), toolOpen: new Set(), sigs: new Map() }; }
function firstOrd(c) { let f = null; for (const it of c.items.values()) if (f === null || it.ord < f) f = it.ord; return f; }
function putItems(c, items) {
  for (const it of items) {
    const prev = c.items.get(it.id);
    if (prev && it.rev < prev.rev) continue;
    if (prev && prev.rev === it.rev) continue;
    c.items.set(it.id, it); c.dirty = true;
  }
}
// chat.js's cursor rules: a different conversation / generation, or a rev
// going backwards, drops the picture (a cursor page then refetches the tail);
// the cursor advances only as far as the pages applied; a cursor page takes
// only items inside the held window.
function applyPage(c, data, fromCursor) {
  if (data.conversationId !== c.conversationId || (c.generation !== null && data.generation !== c.generation) || (c.rev !== null && data.rev < c.rev)) {
    const keep = { nodes: c.nodes, open: c.open, toolOpen: c.toolOpen, sigs: c.sigs };
    Object.assign(c, freshConv(c.id), keep);
    if (fromCursor) return false;
  }
  c.conversationId = data.conversationId; c.generation = data.generation;
  c.rev = data.more ? data.nextAfter : data.rev;
  c.readable = data.readable !== false; c.reason = null;
  if (!fromCursor) c.earlier = data.earlier === true || data.more === true;
  const f = fromCursor ? firstOrd(c) : null;
  putItems(c, (data.items || []).filter((it) => f === null || it.ord >= f || c.items.has(it.id)));
  return true;
}
async function pollConv() {
  const c = conv; if (!c) return;
  let after = c.rev, pages = 0;
  try {
    while (pages < 5) {
      const q = after === null ? `limit=${PAGE}` : `after=${after}&limit=${PAGE}`;
      const r = await api(`/api/sessions/${enc(c.id)}/conversation?${q}`);
      if (r.status === 401) { authLost = true; throw new Error("401"); }
      if (!r.ok) throw new Error(String(r.status));
      const data = await r.json();
      if (conv !== c) return;
      ok(); pages++;
      if (!data.conversationId || data.reason) {
        if (data.conversationId !== c.conversationId && c.items.size) { Object.assign(c, freshConv(c.id), { nodes: c.nodes, open: c.open, toolOpen: c.toolOpen, sigs: c.sigs }); c.dirty = true; }
        c.conversationId = data.conversationId || null; c.reason = data.reason || "no conversation"; if (c.items.size) c.readable = false;
        break;
      }
      if (!applyPage(c, data, after !== null)) { after = null; continue; }
      after = data.more && data.nextAfter !== data.rev ? data.nextAfter : null;
      if (after === null) break;
    }
  } catch { if (conv === c) fail(); }
  if (conv === c) { renderItems(); syncPending(); }
}

// ── items → units → DOM ──
const CAT = [
  [/^(Bash|BashOutput|KillShell|KillBash|exec_command|shell)$/, "cmd"],
  [/^(Read|NotebookRead|ImageView|LS)$/, "read"],
  [/^(Edit|MultiEdit|Write|NotebookEdit|Delete|apply_patch)$/, "edit"],
  [/^(Grep|Glob|WebSearch|WebFetch)$/, "search"],
  [/^(Task|Agent)$/, "agent"],
];
const catOf = (name) => (CAT.find(([re]) => re.test(name)) || [null, "other"])[1];
const PHRASE = { cmd: ["ran", "command"], read: ["read", "file"], edit: ["edited", "file"], search: ["ran", "search"], agent: ["ran", "agent"], other: ["used", "tool"] };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : w.endsWith("h") ? "es" : "s"}`;
function toolArg(t) {
  const i = t.input || {};
  let a = i.command ?? i.file_path ?? i.notebook_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? "";
  if (Array.isArray(a)) a = a.join(" ");
  if (typeof a !== "string") a = JSON.stringify(a);
  const cwd = sess(openId)?.cwd;
  if (cwd && a.startsWith(cwd + "/")) a = a.slice(cwd.length + 1);
  return a.replace(/\s+/g, " ").trim().slice(0, 200);
}
function groupSummary(tools, working) {
  const n = {}, order = [];
  for (const t of tools) { const k = catOf(t.name); if (!n[k]) { n[k] = 0; order.push(k); } n[k]++; }
  let s = order.map((k) => `${PHRASE[k][0]} ${plural(n[k], PHRASE[k][1])}`).join(", ");
  s = s.charAt(0).toUpperCase() + s.slice(1);
  const failed = tools.filter((t) => t.result?.isError).length;
  return { text: s, failed, running: working && !tools[tools.length - 1].result };
}
const INTERRUPTED = /^\[Request interrupted by user/;
function itemSig(c, key, rev, text) {
  const s = c.sigs.get(key);
  if (s && s.rev === rev) return s.sig;
  const sig = hash(text); c.sigs.set(key, { rev, sig }); return sig;
}
function buildUnits(c, working) {
  const units = [], its = [...c.items.values()].sort((a, b) => a.ord - b.ord);
  let group = null;
  for (const it of its) {
    if (it.kind === "assistant") {
      (it.blocks || []).forEach((b, i) => {
        if (b.type === "tool_use") {
          if (!group) { group = { key: `g:${b.id}`, kind: "tools", tools: [] }; units.push(group); }
          group.tools.push(b);
        } else if (b.type === "text" && b.text && b.text.trim()) {
          group = null;
          const key = `t:${it.id}:${i}`;
          units.push({ key, kind: "md", text: b.text, err: !!it.error, sig: itemSig(c, key, it.rev, b.text) + (it.error ? "e" : "") });
        }
      });
      if (it.stopReason === "aborted") { group = null; units.push({ key: `x:${it.id}`, kind: "note", text: "Aborted", sig: "x" }); }
      continue;
    }
    const u = itemUnit(it);
    if (!u) continue;
    group = null; units.push(u);
  }
  for (const u of units) if (u.kind === "tools") {
    const open = c.open.has(u.key);
    u.sum = groupSummary(u.tools, working && u === units[units.length - 1]);
    u.sig = `${open}|${u.sum.running}|` + u.tools.map((t) => t.id + (t.result ? (t.result.isError ? "x" : "o") : "-") + (c.toolOpen.has(t.id) ? "+" : "")).join(",");
  }
  return units;
}
function itemUnit(it) {
  const k = `i:${it.id}`, r = String(it.rev);
  switch (it.kind) {
    case "user": {
      let t = String(it.text || "");
      if (INTERRUPTED.test(t)) return { key: k, kind: "note", text: "Interrupted", sig: "int" };
      t = t.replace(/^\[hadron message from (.+?) \([^)]*\)\]\s*/, "✉ from $1\n");
      if (it.images?.length) t += (t ? "\n" : "") + it.images.map(() => "[image]").join(" ");
      return { key: k, kind: "user", text: t, sig: r };
    }
    case "command": return { key: k, kind: "cmd", text: it.name === "!" ? `! ${it.args || ""}` : `${it.name.startsWith("/") ? "" : "/"}${it.name}${it.args ? " " + it.args : ""}`, sig: r };
    case "output": return it.text && it.text.trim() ? { key: k, kind: "out", text: it.text, sig: r } : null;
    case "summary": return { key: k, kind: "note", text: "Earlier conversation summarized", sig: "s" };
    case "compact": return { key: k, kind: "note", text: "Conversation compacted", sig: "c" };
    case "notice": return it.dup ? null : { key: k, kind: "note", text: it.summary || "Background task update", sig: r };
    case "system": return it.text && it.level === "error" ? { key: k, kind: "note", text: it.text.slice(0, 300), sig: r, err: true } : null;
    default: return null; // meta, turn, queue: hidden
  }
}
function renderUnit(u) {
  switch (u.kind) {
    case "user": { const w = el("div", "msg user"); w.appendChild(el("div", "bubble", u.text)); return w; }
    case "md": { const w = el("div", `msg md${u.err ? " err" : ""}`); renderMarkdown(u.text, w); return w; }
    case "cmd": { const w = el("div", "msg user"); w.appendChild(el("div", "bubble mono", u.text)); return w; }
    case "out": { const w = el("div", "msg out"); w.appendChild(el("pre", "", u.text.length > 2000 ? u.text.slice(0, 2000) + "\n…" : u.text)); return w; }
    case "note": return el("div", `msg note${u.err ? " err" : ""}`, u.text);
    case "tools": return renderTools(u);
  }
  return el("div");
}
function renderTools(u) {
  const w = el("div", "msg tools"), open = conv.open.has(u.key);
  const head = el("button", "tools-head"); head.type = "button"; head.dataset.group = u.key;
  head.appendChild(el("span", "tools-text", u.sum.text));
  if (u.sum.failed) head.appendChild(el("span", "tools-fail", `· ${u.sum.failed} failed`));
  if (u.sum.running) head.appendChild(el("span", "tools-run", "· running"));
  head.appendChild(el("span", `chev${open ? " open" : ""}`, "›"));
  w.appendChild(head);
  if (open) for (const t of u.tools) {
    const row = el("button", "tool"); row.type = "button"; row.dataset.tool = t.id;
    row.append(el("span", "tool-name", t.name), el("span", "tool-arg", toolArg(t)), el("span", `tool-mark${t.result?.isError ? " bad" : ""}`, t.result ? (t.result.isError ? "✗" : "✓") : "…"));
    w.appendChild(row);
    if (conv.toolOpen.has(t.id)) {
      const txt = t.result ? String(t.result.text || "(no output)") : "(no result yet)";
      const lines = txt.split("\n");
      w.appendChild(el("pre", "tool-out", (lines.length > 12 ? lines.slice(0, 12).join("\n") + "\n…" : txt).slice(0, 800)));
    }
  }
  return w;
}
$("items").addEventListener("click", (e) => {
  const h = e.target.closest(".tools-head"), t = e.target.closest(".tool");
  if (h) { conv.open.has(h.dataset.group) ? conv.open.delete(h.dataset.group) : conv.open.add(h.dataset.group); }
  else if (t) { conv.toolOpen.has(t.dataset.tool) ? conv.toolOpen.delete(t.dataset.tool) : conv.toolOpen.add(t.dataset.tool); }
  else return;
  conv.dirty = true; renderItems(true);
});

// ── scrolling: follow the tail at the bottom, a pill when scrolled up ──
const scroller = $("scroll");
let atBottom = true, unseen = 0;
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
scroller.addEventListener("scroll", () => { atBottom = nearBottom(); if (atBottom && unseen) { unseen = 0; $("pill").hidden = true; } }, { passive: true });
function toBottom() { scroller.scrollTop = scroller.scrollHeight; atBottom = true; unseen = 0; $("pill").hidden = true; }
$("pill").addEventListener("click", toBottom);

function renderItems(keepPlace) {
  const c = conv; if (!c) return;
  const s = sess(c.id), working = s?.state === "working";
  if (c.lastWorking !== working) { c.lastWorking = working; c.dirty = true; }
  if (!c.dirty) return;
  c.dirty = false;
  const follow = atBottom && !keepPlace;
  const fresh = reconcile($("items"), buildUnits(c, working), c.nodes, renderUnit);
  $("earlier").hidden = !c.earlier;
  const empty = $("empty");
  empty.hidden = c.items.size > 0;
  if (!c.items.size) empty.textContent = c.reason === "no transcript yet" ? `Waiting for ${NAME[backendOf(s || {})] || "the agent"}'s first turn` : c.reason ? "No conversation to show" : "Loading…";
  if (follow) toBottom();
  else if (fresh.length && !keepPlace && c.loaded) { unseen += fresh.length; $("pill").hidden = false; $("pill").textContent = `↓ ${unseen} new`; }
  c.loaded = true;
}
$("earlier").addEventListener("click", async () => {
  const c = conv, b = $("earlier"), f = firstOrd(c);
  if (f === null || b.dataset.busy) return;
  b.dataset.busy = "1"; b.textContent = "Loading…";
  try {
    const r = await api(`/api/sessions/${enc(c.id)}/conversation?before=${f}&limit=${PAGE}`);
    if (r.ok) {
      const data = await r.json();
      if (conv === c && data.generation === c.generation && data.conversationId === c.conversationId) {
        const h0 = scroller.scrollHeight, t0 = scroller.scrollTop;
        c.earlier = data.earlier === true || data.more === true;
        putItems(c, data.items || []);
        renderItems(true);
        scroller.scrollTop = t0 + (scroller.scrollHeight - h0);
      }
    }
  } catch {}
  delete b.dataset.busy; b.textContent = "Load earlier";
});

// ── header ──
function renderChrome() {
  const s = sess(openId);
  $("title").textContent = s ? s.name || s.id : openId;
  const st = s ? stateOf(s) : { label: "", cls: "idle" };
  const sub = $("sub");
  sub.textContent = [s ? NAME[backendOf(s)] : "", st.label || (s ? "Idle" : "")].filter(Boolean).join(" · ");
  sub.className = `st-${st.cls}`;
  const pct = s?.context?.pct, ring = $("ring");
  ring.hidden = !Number.isFinite(pct);
  if (Number.isFinite(pct)) { ring.querySelector(".ring-fg").style.strokeDasharray = `${Math.min(100, pct)} 100`; $("ring-n").textContent = String(Math.round(pct)); ring.setAttribute("aria-label", `context ${pct}% used`); ring.classList.toggle("hot", pct >= 80); }
  renderSendStop();
}

// ── composer ──
const input = $("input");
let composing = false;
const draftKey = (id) => `hadron-m-draft-${id}`;
input.addEventListener("compositionstart", () => { composing = true; });
input.addEventListener("compositionend", () => { composing = false; });
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 168)}px`;
  try { if (input.value) localStorage.setItem(draftKey(openId), input.value); else localStorage.removeItem(draftKey(openId)); } catch {}
  renderSendStop();
});
function canStop(s) {
  if (!s || s.state !== "working") return false;
  const be = backendOf(s);
  return be === "pi" ? !!s.piControl?.connected : be === "claude" || be === "codex";
}
function renderSendStop() {
  const stop = canStop(sess(openId)) && !input.value.trim();
  $("stop").hidden = !stop; $("send").hidden = stop;
  $("send").disabled = !input.value.trim();
}
for (const id of ["send", "stop"]) $(id).addEventListener("pointerdown", (e) => e.preventDefault()); // keep the keyboard up
$("send").addEventListener("click", () => {
  if (!composing) { send(); return; }
  // An IME still composing: blur commits it, then send what was committed.
  input.blur();
  setTimeout(() => { send(); input.focus(); }, 60);
});
$("stop").addEventListener("click", async () => {
  try {
    const r = await api(`/api/sessions/${enc(openId)}/interrupt`, { method: "POST", body: {} });
    toast(r.ok ? "Stopping…" : "Nothing to stop");
  } catch { toast("Could not reach the server"); }
});

// Pending messages (this device only). Same requestId semantics as chat.js:
// a replay of an id is never pasted twice; nothing is resent on its own.
const pending = new Map(); // agentId → rows {id, text, at, state, error, handedAt, t}
const pendNodes = new Map();
const newId = () => `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const deviceId = (() => { try { let d = localStorage.getItem("hadron-m-device"); if (!d) { d = `m-${Math.random().toString(36).slice(2, 10)}`; localStorage.setItem("hadron-m-device", d); } return d; } catch { return "m-phone"; } })();
function rowsOf(id) { if (!pending.has(id)) pending.set(id, []); return pending.get(id); }
function send() {
  const text = input.value.replace(/\s+$/, "");
  if (!text.trim() || !openId) return;
  input.value = ""; input.style.height = "auto";
  try { localStorage.removeItem(draftKey(openId)); } catch {}
  renderSendStop();
  const row = { id: newId(), text, at: new Date().toISOString(), state: "sending", t: Date.now() };
  rowsOf(openId).push(row);
  post(openId, row);
}
async function post(agent, row) {
  row.state = "sending"; row.error = null; renderPending(true);
  let res = null, j = null;
  try { res = await api(`/api/sessions/${enc(agent)}/message`, { method: "POST", body: { text: row.text, requestId: row.id, when: "auto", deviceId } }); j = await res.json().catch(() => null); } catch {}
  let entry = j?.entry || null;
  if (!entry) { try { const r = await api(`/api/sessions/${enc(agent)}/outbox`); if (r.ok) { const o = await r.json(); entry = (o.outbox || []).find((e) => e.id === row.id) || null; } } catch {} }
  if (entry) Object.assign(row, { state: entry.state, error: entry.error || null, handedAt: entry.handedAt || null });
  else if (res) Object.assign(row, { state: "failed", error: j?.error || `HTTP ${res.status}` });
  else row.state = "uncertain";
  row.t = Date.now();
  renderPending();
}
async function retry(agent, row) {
  try {
    const r = await api(`/api/sessions/${enc(agent)}/outbox/${enc(row.id)}`, { method: "DELETE" });
    if (r.status === 409) { row.state = "sending"; renderPending(); return; }
  } catch { toast("Could not reach the server"); return; }
  row.id = newId(); row.at = new Date().toISOString();
  post(agent, row);
}
function discard(agent, row) {
  api(`/api/sessions/${enc(agent)}/outbox/${enc(row.id)}`, { method: "DELETE" }).catch(() => {});
  pending.set(agent, rowsOf(agent).filter((x) => x !== row));
  renderPending();
}
function observed(c, row) {
  const t0 = Date.parse(row.at) - 5000;
  for (const it of c.items.values()) {
    if (it.at && Date.parse(it.at) < t0) continue;
    if (it.kind === "command" && /^[/!]/.test(row.text)) { const a = row.text.trim().replace(/^\S+\s*/, ""); if ((it.args || "") === a) return true; continue; }
    if (it.kind !== "user" || typeof it.text !== "string") continue;
    if (it.text === row.text || (it.truncated && row.text.startsWith(it.text))) return true;
  }
  return false;
}
// Follow this device's rows: the sessions list's outbox moves queued → handed,
// the conversation recording the text removes the row.
function syncPending() {
  if (!openId) return;
  const s = sess(openId), rows = rowsOf(openId), wire = s?.outbox || [];
  for (const row of [...rows]) {
    const w = wire.find((e) => e.id === row.id);
    if (w && row.state !== "sending" && Date.now() - row.t > 1500) { row.state = w.state; row.error = w.error || null; row.handedAt = w.handedAt || row.handedAt; }
    if (row.state === "handed" || row.state === "queued") {
      const noConv = !conv || conv.id !== openId || !conv.conversationId || conv.readable === false;
      if ((conv && conv.id === openId && observed(conv, row)) || (row.state === "handed" && noConv && Date.now() - row.t > 4000)) {
        if (wire.some((e) => e.id === row.id)) api(`/api/sessions/${enc(openId)}/outbox/${enc(row.id)}`, { method: "DELETE" }).catch(() => {});
        pending.set(openId, rowsOf(openId).filter((x) => x !== row));
      }
    }
  }
  renderPending();
}
const LABEL = { sending: "Sending…", queued: "Will send after this turn", handed: "Sent", failed: "Not delivered", uncertain: "Not sure this was sent" };
function renderPending(follow) {
  const rows = openId ? rowsOf(openId) : [];
  const units = rows.map((r) => {
    const slow = r.state === "handed" && Date.now() - r.t > 20000;
    return { key: r.id, row: r, slow, sig: `${r.id}|${r.state}|${r.error}|${slow}` };
  });
  const was = atBottom;
  const fr = reconcile($("pending"), units, pendNodes, (u) => {
    const r = u.row, w = el("div", `msg user pend st-${r.state}`);
    w.appendChild(el("div", "bubble", r.text));
    const meta = el("div", "pend-meta");
    meta.appendChild(el("span", "", u.slow ? "Sent · not in the conversation yet" : LABEL[r.state] + (r.error ? ` — ${r.error}` : "")));
    if (r.state === "failed" || r.state === "uncertain") {
      const a = el("button", "link", "Retry"); a.type = "button"; a.addEventListener("click", () => retry(openId, r));
      const d = el("button", "link", "Discard"); d.type = "button"; d.addEventListener("click", () => discard(openId, r));
      meta.append(a, d);
    }
    w.appendChild(meta);
    return w;
  });
  if (follow || (was && fr.changed)) toBottom();
}

// ── permission card ──
let answered = null; // { key, at }
let cardField = null; // { mode: "option"|"amend", n }
function renderCard() {
  const card = $("card"), s = sess(openId), d = s && s.state === "blocked" ? s.dialog : null;
  if (!d || !d.key) { card.hidden = true; card._sig = ""; cardField = null; return; }
  const busy = !!(answered && answered.key === d.key && Date.now() - answered.at < 10000);
  const sig = `${d.key}|${busy}|${cardField ? cardField.mode + cardField.n : ""}|${(d.options || []).map((o) => o.selected ? 1 : 0).join("")}`;
  card.hidden = false;
  if (card._sig === sig) return;
  card._sig = sig;
  card.replaceChildren();
  const head = el("div", "card-head");
  head.append(el("span", "badge", { permission: "Permission", plan: "Plan", question: "Question", select: "Choose" }[d.kind] || "Needs input"), el("span", "card-title", d.title || ""));
  card.appendChild(head);
  const code = (d.sections || []).filter((x) => x.code === true && x.text).map((x) => x.text).join("\n");
  if (code) { const ls = code.split("\n"); card.appendChild(el("pre", "card-code", (ls.length > 8 ? ls.slice(0, 8).join("\n") + "\n…" : code).slice(0, 700))); }
  if (d.question) card.appendChild(el("div", "card-q", d.question));
  const opts = el("div", "card-opts");
  for (const o of d.options || []) {
    const b = el("button", `opt${o.selected ? " sel" : ""}`); b.type = "button";
    b.appendChild(el("span", "opt-label", o.label));
    if (o.detail) b.appendChild(el("span", "opt-detail", o.detail));
    b.disabled = busy || !!o.disabled || (d.numbered && o.n > 9);
    b.addEventListener("click", () => { if (o.text) { cardField = { mode: "option", n: o.n }; renderCard(); } else answer(d, { action: "option", n: o.n }); });
    opts.appendChild(b);
  }
  card.appendChild(opts);
  if (cardField) {
    const f = el("div", "card-field"), inp = el("input"), go = el("button", "go", "Send");
    inp.placeholder = cardField.mode === "amend" ? "Tell it what to do instead" : "Optional note"; go.type = "button";
    go.addEventListener("click", () => {
      const t = inp.value.trim().slice(0, 500);
      if (cardField.mode === "amend") { if (t) answer(d, { action: "amend", text: t }); }
      else answer(d, { action: "option", n: cardField.n, ...(t ? { text: t } : {}) });
    });
    f.append(inp, go); card.appendChild(f);
    setTimeout(() => inp.focus(), 0);
  }
  const foot = el("div", "card-foot");
  if (d.amend) { const a = el("button", "link", "Amend…"); a.type = "button"; a.disabled = busy; a.addEventListener("click", () => { cardField = { mode: "amend" }; renderCard(); }); foot.appendChild(a); }
  if (d.cancel) { const c = el("button", "link", "Cancel"); c.type = "button"; c.disabled = busy; c.addEventListener("click", () => answer(d, { action: "cancel" })); foot.appendChild(c); }
  if (busy) foot.appendChild(el("span", "card-note", "Answered · waiting…"));
  if (foot.childNodes.length) card.appendChild(foot);
}
async function answer(d, body) {
  const id = openId;
  answered = { key: d.key, at: Date.now() }; cardField = null; renderCard();
  try {
    const r = await api(`/api/sessions/${enc(id)}/dialog/answer`, { method: "POST", body: { ...body, key: d.key } });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return;
    answered = null;
    const s = sess(id);
    if (r.status === 409 && s) {
      if (j.state) s.state = j.state;
      s.dialog = j.dialog || null;
      toast(s.state === "blocked" && s.dialog ? "The dialog changed — showing the current one" : "Already answered");
    } else toast(j.error || `Not answered (HTTP ${r.status})`);
  } catch { answered = null; toast("Could not reach the server"); }
  if (openId === id) { renderCard(); renderChrome(); }
}

// ── attention: an agent read on this screen for a second is acked ──
const acked = new Map();
function maybeAck() {
  const s = sess(openId);
  if (!s || document.hidden || !needsMe(s) || s.state === "blocked" || Date.now() - openedAt < 1000 || !atBottom) return;
  if (acked.get(s.id) === s.attentionRev) return;
  acked.set(s.id, s.attentionRev);
  api(`/api/sessions/${enc(s.id)}`, { method: "PATCH", body: { ackRev: s.attentionRev } }).then((r) => { if (r.ok) { s.ackRev = s.attentionRev; renderList(); } }).catch(() => acked.delete(s.id));
}

// ── screens + routing (/m#<agent>; Android back returns to the list) ──
function openConv(id, push) {
  if (push) history.pushState({ id }, "", `#${enc(id)}`);
  if (openId !== id || !conv) {
    openId = id; conv = freshConv(id); openedAt = Date.now();
    $("items").replaceChildren(); $("pending").replaceChildren(); pendNodes.clear();
    atBottom = true; unseen = 0; $("pill").hidden = true; answered = null; cardField = null; $("card")._sig = "";
    let draft = ""; try { draft = localStorage.getItem(draftKey(id)) || ""; } catch {}
    input.value = draft; input.dispatchEvent(new Event("input"));
  }
  $("list-screen").hidden = true; $("conv-screen").hidden = false;
  renderChrome(); renderItems(); renderPending(); renderCard();
  schedule(0);
}
function showList() {
  openId = null; conv = null;
  $("conv-screen").hidden = true; $("list-screen").hidden = false;
  renderList(); schedule(0);
}
function route() { const id = decodeURIComponent(location.hash.slice(1)); if (id) openConv(id, false); else showList(); }
window.addEventListener("popstate", route);
$("back").addEventListener("click", () => { if (history.state && history.state.id) history.back(); else { history.replaceState(null, "", location.pathname); showList(); } });

// ── the one poll loop ──
let timer = 0, running = false;
function schedule(ms) { clearTimeout(timer); timer = setTimeout(loop, ms); }
async function loop() {
  if (document.hidden || running) return;
  running = true;
  try {
    if (!openId || Date.now() - sessionsAt >= 3000) await pollSessions();
    if (openId) await pollConv();
  } finally { running = false; }
  if (!document.hidden) schedule(openId ? 1000 : 3000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { sessionsAt = 0; schedule(0); } });

// The composer stays above the keyboard: the app is as tall as the visual viewport.
if (window.visualViewport) {
  const vv = window.visualViewport;
  const fit = () => { const follow = atBottom; document.documentElement.style.setProperty("--app-h", `${vv.height}px`); if (follow && openId) requestAnimationFrame(toBottom); };
  vv.addEventListener("resize", fit); fit();
}

route();
