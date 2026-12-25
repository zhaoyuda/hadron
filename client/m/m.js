// Hadron on a phone (/m). A small standalone client: the agent list, one
// conversation, a composer, the permission card and ■ stop. Nothing from the
// desktop client is loaded. One data flow: poll → model → patch the DOM.
//   list screen:          GET /api/sessions every 3 s
//   conversation screen:  GET …/conversation every 1 s (+ the sessions list every 3 s, fetched together)
// Paused while the page is hidden; a tick never overlaps the previous one, and
// every read gives up after 8 s so one hung request cannot stop the loop.
"use strict";

const TOKEN = window.HADRON_TOKEN || "";
const $ = (id) => document.getElementById(id);
const STALE_MS = 3 * 864e5;
const PAGE = 200;
const LIVE_MAX = 400; // items held while following the tail; older ones come back via Load earlier
const HELD_MAX = 2 * LIVE_MAX; // the most held while scrolled up
const SAFE_URL = /^(https?:|mailto:|#)/i;

// One timer covers the headers AND the body. Resolves { status, ok, data,
// lost }: lost = the response came but its body could not be read (so a
// POST may well have been taken). Rejects only when no response came.
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (TOKEN) headers["x-hadron-token"] = TOKEN;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), opts.timeout || 8000);
  try {
    const res = await fetch(path, { ...opts, headers, signal: ac.signal, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
    let text = null;
    try { text = await res.text(); } catch { return { status: res.status, ok: res.ok, data: null, lost: true }; }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, ok: res.ok, data, lost: false };
  } finally { clearTimeout(t); }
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
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch { return null; } },
  set(k, v) { try { if (v == null || (Array.isArray(v) && !v.length)) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

// ── markdown: marked (served from /m) + our own allowlist sanitizer ──
// marked's HTML is parsed into an inert <template> (nothing loads or runs),
// then rebuilt node by node: only the tags below survive; script/style/iframe/
// form/svg… are dropped with their content; every attribute is dropped except
// a safe href, align, start and a code block's language class. Images become
// their alt text. Past a node or depth budget the reply is shown as plain text.
const KEEP = new Set("p br hr h1 h2 h3 h4 h5 h6 strong b em i del s code pre blockquote ul ol li a table thead tbody tr th td sup sub kbd span div".split(" "));
const DROP = new Set("script style iframe frame frameset object embed form input button select textarea template noscript svg math link meta base title audio video source canvas dialog".split(" "));
const MAX_NODES = 8000, MAX_DEPTH = 32;
function cleanInto(src, dst, budget, depth) {
  if (depth > MAX_DEPTH) throw new Error("too deep");
  for (const n of src.childNodes) {
    if (--budget.n < 0) throw new Error("too many nodes");
    if (n.nodeType === 3) { dst.appendChild(document.createTextNode(n.nodeValue)); continue; }
    if (n.nodeType !== 1) continue;
    const tag = n.tagName.toLowerCase();
    if (DROP.has(tag)) continue;
    if (tag === "img") { const alt = n.getAttribute("alt"); if (alt) dst.appendChild(document.createTextNode(`[${alt}]`)); continue; }
    if (!KEEP.has(tag)) { cleanInto(n, dst, budget, depth + 1); continue; }
    const out = document.createElement(tag);
    if (tag === "a") {
      const href = (n.getAttribute("href") || "").trim();
      if (SAFE_URL.test(href)) { out.setAttribute("href", href); out.setAttribute("target", "_blank"); out.setAttribute("rel", "noopener noreferrer"); }
    } else if ((tag === "td" || tag === "th") && /^(left|right|center)$/.test(n.getAttribute("align") || "")) out.setAttribute("align", n.getAttribute("align"));
    else if (tag === "ol" && /^\d{1,6}$/.test(n.getAttribute("start") || "")) out.setAttribute("start", n.getAttribute("start"));
    else if (tag === "code" && /^language-[\w+#.-]{1,30}$/.test(n.getAttribute("class") || "")) out.className = n.getAttribute("class");
    cleanInto(n, out, budget, depth + 1);
    dst.appendChild(out);
  }
}
function renderMarkdown(text, into) {
  if (typeof marked === "undefined" || text.length > 200000) { into.appendChild(el("p", "plain", text)); return; }
  try {
    const tpl = document.createElement("template");
    tpl.innerHTML = marked.parse(text, { gfm: true, breaks: false });
    const frag = document.createDocumentFragment();
    cleanInto(tpl.content, frag, { n: MAX_NODES }, 0);
    into.appendChild(frag);
  } catch { into.replaceChildren(el("p", "plain", text)); }
}

// ── reconcile a container's children with a list of keyed units ──
// A node is re-rendered only when its unit's sig changed. Returns the keys new
// to the container (`fresh`) and the keys re-rendered (`changed`).
function reconcile(box, units, nodes, render) {
  const seen = new Set(), fresh = [], changed = [];
  let prev = null;
  for (const u of units) {
    let n = nodes.get(u.key);
    if (!n || n._sig !== u.sig) {
      const m = render(u); m._sig = u.sig; m.dataset.key = u.key;
      if (n) { n.replaceWith(m); changed.push(u.key); } else fresh.push(u.key);
      n = m; nodes.set(u.key, n);
    }
    seen.add(u.key);
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== n) box.insertBefore(n, want);
    prev = n;
  }
  for (const [k, n] of nodes) if (!seen.has(k)) { n.remove(); nodes.delete(k); }
  return { fresh, changed };
}

// ── sessions ──
// The sessions list and the conversation keep their own health: one failing
// does not hide the other's failure behind a success.
let sessions = [], sessionsAt = 0, sessionsFrom = 0, lastOk = 0, authLost = false;
const health = { s: 0, c: 0 };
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

async function getJson(path) {
  const r = await api(path);
  if (r.status === 401) { authLost = true; throw new Error("401"); }
  if (!r.ok || r.lost || !r.data) throw new Error(String(r.status));
  return r.data;
}
async function pollSessions() {
  const from = Date.now();
  sessionsAt = from;
  try {
    const data = await getJson("/api/sessions");
    sessions = Array.isArray(data) ? data : (data.sessions || []);
    sessionsFrom = from; ok("s");
  } catch { fail("s"); }
  renderList();
  if (openId) { renderChrome(); syncPending(); renderCard(); maybeAck(); }
}
function ok(k) { health[k] = 0; lastOk = Date.now(); if (!health.s && !health.c) authLost = false; renderOffline(); }
function fail(k) { health[k]++; renderOffline(); }
function renderOffline() {
  const b = $("offline"), down = health.s || health.c;
  b.hidden = !down;
  if (down) b.textContent = authLost ? "Not signed in — reload the page" : `Offline — reconnecting…${lastOk ? ` · updated ${ago(new Date(lastOk).toISOString())} ago` : ""}`;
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
    const body = el("span", "row-body");
    const l1 = el("span", "row-l1"); l1.append(el("span", "row-name", d.name), el("span", "row-when", d.when));
    const l2 = el("span", "row-l2");
    if (d.st.label) l2.appendChild(el("span", "row-state", d.st.label));
    l2.appendChild(el("span", "row-snip", d.snip));
    body.append(l1, l2);
    row.append(el("span", "av", MARK[d.be]), body);
    if (d.st.cls !== "idle") row.appendChild(el("span", "dot"));
    return row;
  });
  const e = $("rows").querySelector(":scope > .empty");
  if (units.length && e) e.remove();
  else if (!units.length && !e && lastOk) $("rows").appendChild(el("div", "empty", "No agents"));
}
$("rows").addEventListener("click", (e) => { const r = e.target.closest(".row"); if (r) openConv(r.dataset.id, true); });

// ── the conversation model ──
let openId = null, conv = null;
function freshConv(id) { return { id, items: new Map(), rev: null, generation: null, conversationId: null, earlier: false, reason: null, readable: true, dirty: true, nodes: new Map(), open: new Set(), toolOpen: new Set(), sigs: new Map(), claimed: new Set(), loaded: false, lastWorking: undefined, tailSince: 0, tailRev: null, complete: true, tailCut: false, unitOrd: new Map(), unitCount: 0 }; }
// A different conversation or generation, or a rev going backwards: drop the
// whole picture — items, rendered nodes, sigs, the DOM, follow state. Which
// tool runs are open is kept only within the same conversation.
function resetConv(c, conversationId) {
  const keep = conversationId && conversationId === c.conversationId ? { open: c.open, toolOpen: c.toolOpen } : {};
  Object.assign(c, freshConv(c.id), keep);
  $("items").replaceChildren();
  unseen = false; atBottom = true; $("pill").hidden = true;
}
function firstOrd(c) { let f = null; for (const it of c.items.values()) if (f === null || it.ord < f) f = it.ord; return f; }
function lastOrd(c) { let l = null; for (const it of c.items.values()) if (l === null || it.ord > l) l = it.ord; return l; }
function putItems(c, items) {
  for (const it of items) {
    const prev = c.items.get(it.id);
    if (prev && it.rev <= prev.rev) continue;
    c.items.set(it.id, it); c.dirty = true;
  }
}
function setField(c, k, v) { if (c[k] !== v) { c[k] = v; c.dirty = true; } }
// chat.js's cursor rules: a different conversation / generation, or a rev
// going backwards, drops the picture (a cursor page then refetches the tail);
// the cursor advances only as far as the pages applied; a cursor page takes
// only items inside the held window.
function applyPage(c, data, fromCursor) {
  if (data.conversationId !== c.conversationId || (c.generation !== null && data.generation !== c.generation) || (c.rev !== null && data.rev < c.rev)) {
    resetConv(c, data.conversationId);
    if (fromCursor) return false;
  }
  c.conversationId = data.conversationId; c.generation = data.generation;
  c.rev = data.more ? data.nextAfter : data.rev;
  setField(c, "readable", data.readable !== false); setField(c, "reason", null);
  if (!fromCursor) setField(c, "earlier", data.earlier === true || data.more === true);
  const f = fromCursor ? firstOrd(c) : null, l = c.tailCut ? lastOrd(c) : null;
  putItems(c, (data.items || []).filter((it) => c.items.has(it.id) || ((f === null || it.ord >= f) && (l === null || it.ord <= l))));
  return true;
}
// Following the tail, only the newest LIVE_MAX items are held. Scrolled up,
// items more than 50 above the reader go first; past HELD_MAX the newest are
// cut too (tailCut: no more are taken in, and reaching the bottom refetches
// the tail). The sig and expansion caches are pruned with them.
function readerOrd(c) {
  const top = scroller.getBoundingClientRect().top;
  const n = [...$("items").children].find((x) => x.getBoundingClientRect().bottom > top);
  return n ? c.unitOrd.get(n.dataset.key) : undefined;
}
function trimWindow(c) {
  if (c.items.size <= LIVE_MAX + 50) return;
  const all = [...c.items.values()].sort((a, b) => a.ord - b.ord);
  let start = all.length - LIVE_MAX, end = all.length;
  if (!atBottom) {
    const o = readerOrd(c); if (o === undefined) return;
    const i = all.findIndex((it) => it.ord >= o);
    start = Math.max(0, Math.min(i - 50, start));
    if (end - start > HELD_MAX) { end = start + LIVE_MAX; c.tailCut = true; }
  }
  if (start === 0 && end === all.length) return;
  for (const it of [...all.slice(0, start), ...all.slice(end)]) { c.items.delete(it.id); c.claimed.delete(it.id); }
  for (const [k, v] of c.sigs) if (!c.items.has(v.id)) c.sigs.delete(k);
  const tools = new Set();
  for (const it of c.items.values()) for (const b of it.blocks || []) if (b.type === "tool_use") tools.add(b.id);
  for (const k of c.open) if (!tools.has(k.slice(2))) c.open.delete(k);
  for (const k of c.toolOpen) if (!tools.has(k)) c.toolOpen.delete(k);
  if (start) c.earlier = true;
  c.dirty = true;
}
// The reader reached the bottom of a cut window: the next PAGE items after it
// are loaded (by ord, so none is skipped); only when nothing follows does the
// picture start again from the tail.
async function atTail() {
  const c = conv, l = c?.tailCut && !c.fwd ? lastOrd(c) : null;
  if (l === null) return;
  c.fwd = true;
  try {
    const data = await getJson(`/api/sessions/${enc(c.id)}/conversation?before=${l + PAGE + 1}&limit=${PAGE}`);
    if (conv !== c || data.generation !== c.generation || data.conversationId !== c.conversationId) return;
    const next = (data.items || []).filter((it) => it.ord > l);
    if (!next.length) { resetConv(c, c.conversationId); refreshNow(); return; }
    putItems(c, next); trimWindow(c); renderItems();
  } catch {} finally { c.fwd = false; }
}
async function pollConv() {
  const c = conv; if (!c) return;
  let after = c.rev, pages = 0;
  try {
    while (pages < 5) {
      const data = await getJson(`/api/sessions/${enc(c.id)}/conversation?${after === null ? "" : `after=${after}&`}limit=${PAGE}`);
      if (conv !== c) return;
      ok("c"); pages++;
      if (!data.conversationId || data.reason) {
        if ((data.conversationId || null) !== c.conversationId) resetConv(c, null);
        c.conversationId = data.conversationId || null;
        setField(c, "reason", data.reason || "no conversation");
        if (c.items.size) setField(c, "readable", false);
        c.complete = false;
        break;
      }
      if (!applyPage(c, data, after !== null)) { after = null; continue; }
      c.complete = data.complete !== false && !(after !== null && data.more);   // on a tail page `more` = earlier items
      after = data.more && data.nextAfter !== data.rev ? data.nextAfter : null;
      if (after === null) break;
    }
    trimWindow(c);
    if (!c.okAt) c.dirty = true; // the first answer turns "Loading…" into what it says
    c.okAt = Date.now();
  } catch { if (conv === c) { fail("c"); c.okAt = 0; c.tailSince = 0; } }
  if (conv === c) { renderItems(); syncPending(); maybeAck(); }
}

// ── items → units → DOM ──
function toolArg(t) {
  const i = t.input || {};
  let a = i.command ?? i.file_path ?? i.notebook_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? "";
  if (Array.isArray(a)) a = a.join(" ");
  if (typeof a !== "string") a = JSON.stringify(a);
  const cwd = sess(openId)?.cwd;
  if (cwd && a.startsWith(cwd + "/")) a = a.slice(cwd.length + 1);
  return a.trim().slice(0, 4000);
}
function groupSummary(tools, working) {
  const n = tools.length;
  return { text: `${n} tool call${n === 1 ? "" : "s"}`, failed: tools.filter((t) => t.result?.isError).length, running: working && !tools[n - 1].result };
}
const INTERRUPTED = /^\[Request interrupted by user/;
function itemSig(c, key, it, text) {
  const s = c.sigs.get(key);
  if (s && s.rev === it.rev) return s.sig;
  const sig = hash(text); c.sigs.set(key, { id: it.id, rev: it.rev, sig }); return sig;
}
function buildUnits(c, working) {
  const units = [], its = [...c.items.values()].sort((a, b) => a.ord - b.ord);
  let group = null;
  for (const it of its) {
    if (it.kind === "assistant") {
      (it.blocks || []).forEach((b, i) => {
        if (b.type === "tool_use") {
          if (!group) { group = { key: `g:${b.id}`, kind: "tools", tools: [], ord: it.ord }; units.push(group); }
          group.tools.push(b);
        } else if (b.type === "text" && b.text && b.text.trim()) {
          group = null;
          const key = `t:${it.id}:${i}`;
          units.push({ key, kind: "md", ord: it.ord, text: b.text, err: !!it.error, sig: itemSig(c, key, it, b.text) + (it.error ? "e" : "") });
        }
      });
      if (it.stopReason === "aborted") { group = null; units.push({ key: `x:${it.id}`, kind: "note", ord: it.ord, text: "Aborted", sig: "x" }); }
      continue;
    }
    const u = itemUnit(it);
    if (!u) continue;
    group = null; u.ord = it.ord; units.push(u);
  }
  c.unitOrd = new Map(units.map((u) => [u.key, u.ord]));
  for (const u of units) if (u.kind === "tools") {
    const open = c.open.has(u.key);
    u.sum = groupSummary(u.tools, working && u === units[units.length - 1]);
    u.sig = `${open}|${u.sum.running}|` + u.tools.map((t) => t.id + (t.result ? (t.result.isError ? "x" : "o") + (t.result.text || "").length : "-") + (c.toolOpen.has(t.id) ? "+" : "")).join(",");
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
      w.appendChild(el("pre", "tool-out", t.result ? String(t.result.text || "(no output)") : "(no result yet)"));
      if (t.result?.truncated) w.appendChild(el("div", "tool-cut", "Output shortened by Hadron — the full text is in the terminal"));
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
let atBottom = true, unseen = false;
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 48;
scroller.addEventListener("scroll", () => { atBottom = nearBottom(); if (atBottom && unseen) { unseen = false; $("pill").hidden = true; } if (atBottom) atTail(); else if (conv) conv.tailSince = 0; maybeAck(); }, { passive: true });
function toBottom() { scroller.scrollTop = scroller.scrollHeight; atBottom = true; unseen = false; $("pill").hidden = true; atTail(); }
$("pill").addEventListener("click", toBottom);
// The composer growing, the permission card appearing, a reply's layout
// settling (content-visibility) — none of them scrolls; follow them here.
new ResizeObserver(() => { if (openId && atBottom) toBottom(); }).observe($("items"));
new ResizeObserver(() => { if (openId && atBottom) requestAnimationFrame(() => { if (atBottom) toBottom(); }); }).observe(document.querySelector(".dock"));

// Not following, the reader's place is kept by the first message on screen
// (not by scrollHeight): items trimmed or loaded above it do not move it.
function renderItems(quiet) {
  const c = conv; if (!c) return;
  const s = sess(c.id), working = s?.state === "working";
  if (c.lastWorking !== working) { c.lastWorking = working; c.dirty = true; }
  if (c.dirty) {
    c.dirty = false;
    const follow = atBottom && !quiet && !c.tailCut; // a cut window grows below the reader, never followed
    let anchor = null, y0 = 0;
    if (!follow) {
      const top = scroller.getBoundingClientRect().top;
      anchor = [...$("items").children].find((n) => n.getBoundingClientRect().bottom > top) || null;
      if (anchor) y0 = anchor.getBoundingClientRect().top;
    }
    const units = buildUnits(c, working);
    const { fresh, changed } = reconcile($("items"), units, c.nodes, renderUnit);
    $("earlier").hidden = !c.earlier;
    const empty = $("empty");
    c.unitCount = units.length; // meta / turn items draw nothing: a page of only those is empty
    empty.hidden = units.length > 0;
    if (!units.length) empty.textContent = c.reason === "no transcript yet" ? `Waiting for ${NAME[backendOf(s || {})] || "the agent"}'s first turn` : c.reason ? "No conversation to show" : c.okAt || c.loaded ? "No messages yet" : "Loading…";
    const last = units.length ? units[units.length - 1].key : null;
    if (follow) toBottom();
    else {
      const a = anchor && c.nodes.get(anchor.dataset.key);
      if (a && a.isConnected) scroller.scrollTop += a.getBoundingClientRect().top - y0;
      if (c.tailCut) atBottom = nearBottom();
      if (!quiet && c.loaded && (fresh.length || changed.includes(last))) { unseen = true; $("pill").hidden = false; }
    }
    if (c.okAt) c.loaded = true;
  }
  const note = $("note"), old = c.items.size > 0 && !c.readable;
  note.hidden = !old; if (old) note.textContent = "Showing an older copy — transcript unreadable";
  // The dwell before an ack starts once a successful, complete, readable
  // picture of a real conversation shows its tail, for this attentionRev.
  const rev = s?.attentionRev ?? null;
  if (c.tailRev !== rev || !readPicture(c)) { c.tailRev = rev; c.tailSince = 0; }
  if (readPicture(c) && atBottom && !c.tailSince) c.tailSince = Date.now();
}
// a picture worth acking: answered, readable, complete, with something in it
// and its latest item held (not trimmed off)
function readPicture(c) { return !!(c.okAt && c.readable && c.complete && !c.reason && c.unitCount && !c.tailCut); }
$("earlier").addEventListener("click", async () => {
  const c = conv, b = $("earlier"), f = firstOrd(c);
  if (f === null || b.dataset.busy) return;
  b.dataset.busy = "1"; b.textContent = "Loading…";
  try {
    const data = await getJson(`/api/sessions/${enc(c.id)}/conversation?before=${f}&limit=${PAGE}`);
    if (conv === c && data.generation === c.generation && data.conversationId === c.conversationId) {
      atBottom = false;
      setField(c, "earlier", data.earlier === true || data.more === true);
      putItems(c, data.items || []);
      renderItems(true);
    }
  } catch {}
  delete b.dataset.busy; b.textContent = "Load earlier";
});

// ── header ──
function renderChrome() {
  const s = sess(openId);
  $("title").textContent = s ? s.name || s.id : openId;
  const st = s ? stateOf(s) : { label: "", cls: "idle" }, sub = $("sub");
  sub.hidden = !st.label;
  sub.textContent = st.label; sub.className = `st-${st.cls}`;
  const pct = s?.context?.pct, ring = $("ring");
  ring.hidden = !Number.isFinite(pct);
  if (Number.isFinite(pct)) { ring.querySelector(".ring-fg").style.strokeDasharray = `${Math.min(100, pct)} 100`; $("ring-n").textContent = String(Math.round(pct)); ring.setAttribute("aria-label", `context ${pct}% used`); ring.classList.toggle("hot", pct >= 80); }
  renderSendStop();
}

// ── composer ──
const input = $("input");
let composing = false;
const draftKey = (id) => `hadron-m-draft-${id}`;
function autosize() { input.style.height = "auto"; input.style.height = `${input.scrollHeight}px`; } // CSS caps it
input.addEventListener("compositionstart", () => { composing = true; });
input.addEventListener("compositionend", () => { composing = false; });
input.addEventListener("input", () => {
  autosize();
  try { if (input.value) localStorage.setItem(draftKey(openId), input.value); else localStorage.removeItem(draftKey(openId)); } catch {}
  renderSendStop();
});
function canStop(s) {
  if (!s || s.state !== "working") return false;
  const be = backendOf(s);
  return be === "pi" ? !!s.piControl?.connected : be === "claude" || be === "codex";
}
// Stop sits beside Send while a turn runs, text in the box or not.
let stopping = false;
function renderSendStop() {
  $("stop").hidden = !canStop(sess(openId)); $("stop").disabled = stopping;
  $("send").hidden = !$("stop").hidden && !input.value.trim();
  $("send").disabled = !input.value.trim();
}
for (const id of ["send", "stop"]) $(id).addEventListener("pointerdown", (e) => e.preventDefault()); // keep the keyboard up
$("send").addEventListener("click", () => { if (!composing) send(); }); // mid-composition the text is not committed: the tap is ignored
$("stop").addEventListener("click", async () => {
  if (stopping) return;
  stopping = true; renderSendStop();
  try {
    const r = await api(`/api/sessions/${enc(openId)}/interrupt`, { method: "POST", body: {}, timeout: 15000 });
    toast(r.ok ? "Stopping…" : r.data?.error || `Not stopped (HTTP ${r.status})`);
  } catch { toast("Could not reach the server"); }
  stopping = false; renderSendStop();
  refreshNow();
});

// Pending messages (this device). A requestId is replayed only while the
// server still holds the entry in its outbox (handed entries are forgotten
// after 15 min), so a send whose outcome is unknown keeps its id and asks
// before it goes again: nothing is resent on its own. A fresh id is used only
// after a confirmed failure. Rows are kept in localStorage (merged by id with
// what other tabs stored) so a reload shows them again, never resent.
//   row: {id, text, at, srvAt, state, error, handedAt, ord0, server, stale, gone, t}
//   state = what the server said (sending|queued|handed|failed|uncertain);
//   gone  = an uncertain row the server's outbox no longer holds;
//   busy  = a request of ours is in flight (separate: a row never sticks on Sending)
const pending = new Map(); // agentId → rows
const pendNodes = new Map();
const busy = new Set(); // row ids with a request in flight
const dropped = new Set(); // row ids this tab removed (never merged back)
const written = new Map(); // agentId → what was last stored
const newId = () => `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const deviceId = (() => { try { let d = localStorage.getItem("hadron-m-device"); if (!d) { d = `m-${Math.random().toString(36).slice(2, 10)}`; localStorage.setItem("hadron-m-device", d); } return d; } catch { return "m-phone"; } })();
const pendKey = (id) => `hadron-m-pending-${id}`;
const ROW_KEYS = ["id", "text", "at", "srvAt", "state", "error", "handedAt", "ord0", "server", "stale", "gone"];
const seen = new Map(); // agentId → row ids last found in storage
const storedIds = (id) => { const v = store.get(pendKey(id)); return new Set(Array.isArray(v) ? v.map((r) => r?.id) : []); };
function rowsOf(id) {
  if (!pending.has(id)) {
    const saved = store.get(pendKey(id));
    seen.set(id, storedIds(id));
    pending.set(id, (Array.isArray(saved) ? saved : []).filter((r) => r && r.id).map((r) => ({ ...r, state: r.state === "sending" ? "uncertain" : r.state, server: r.state === "sending" ? false : r.server, t: 0 })));
  }
  return pending.get(id);
}
function savePending(id) {
  // a row this tab found stored that is gone from storage now was removed by another tab
  const now = storedIds(id), away = [...(seen.get(id) || [])].filter((x) => !now.has(x) && !busy.has(x));
  if (away.length) { away.forEach((x) => dropped.add(x)); pending.set(id, rowsOf(id).filter((r) => !away.includes(r.id))); }
  const mine = rowsOf(id).map((r) => Object.fromEntries(ROW_KEYS.map((k) => [k, r[k] ?? null])));
  const ids = new Set(mine.map((r) => r.id)), stored = store.get(pendKey(id));
  const rows = [...(Array.isArray(stored) ? stored : []).filter((r) => r && r.id && !ids.has(r.id) && !dropped.has(r.id)), ...mine];
  const json = JSON.stringify(rows);
  if (written.get(id) !== json) { written.set(id, json); store.set(pendKey(id), rows); }
  seen.set(id, storedIds(id));
}
function dropRow(agent, row) { dropped.add(row.id); pending.set(agent, rowsOf(agent).filter((x) => x !== row)); savePending(agent); }
function applyEntry(row, e) {
  Object.assign(row, { state: e.state, error: e.error || null, handedAt: e.handedAt || row.handedAt || null, server: e.state === "uncertain", stale: !!e.stale, gone: false });
  if (e.at) { row.at = e.at; row.srvAt = true; }
}
async function outboxOf(agent) {
  const o = await getJson(`/api/sessions/${enc(agent)}/outbox`);
  return Array.isArray(o.outbox) ? o.outbox : [];
}
// Re-read the server's outbox: rows of ours take its state; on open, entries
// this device made that are not held here (another tab, a cleared store) are adopted.
async function refreshOutbox(agent, adopt) {
  let list;
  try { list = await outboxOf(agent); } catch { return; }
  const rows = rowsOf(agent);
  for (const row of rows) { const e = list.find((x) => x.id === row.id); if (e && !busy.has(row.id)) applyEntry(row, e); }
  if (adopt) for (const e of list) if (e.deviceId === deviceId && !dropped.has(e.id) && !rows.some((r) => r.id === e.id)) { const r = { id: e.id, text: e.text, t: 0 }; applyEntry(r, e); rows.push(r); }
  savePending(agent);
  if (openId === agent) renderPending();
}
function send() {
  const text = input.value.replace(/\s+$/, "");
  if (!text.trim() || !openId) return;
  const agent = openId;
  const row = { id: newId(), text, at: new Date().toISOString(), state: "sending", ord0: conv?.id === agent && conv.okAt ? lastOrd(conv) : null, t: Date.now() };
  rowsOf(agent).push(row); savePending(agent); // kept before the composer is cleared
  input.value = ""; autosize();
  try { localStorage.removeItem(draftKey(agent)); } catch {}
  renderSendStop();
  post(agent, row);
}
// Only a refusal the server answered in full (a 4xx with its body) proves the
// message was not taken; anything else — no answer, a body that broke off, a
// 5xx from a proxy — is "not sure".
async function post(agent, row) {
  if (busy.has(row.id)) return;
  const unsure = row.state === "uncertain";
  busy.add(row.id); row.state = "sending"; row.error = null; row.gone = false; renderPending(true);
  let r = null, entry = null;
  try {
    try { r = await api(`/api/sessions/${enc(agent)}/message`, { method: "POST", body: { text: row.text, requestId: row.id, when: "auto", deviceId }, timeout: 20000 }); } catch {}
    entry = r?.data?.entry || null;
    if (!entry) { try { entry = (await outboxOf(agent)).find((e) => e.id === row.id) || null; } catch {} }
    if (entry) applyEntry(row, entry);
    else if (r && !r.lost && r.data && r.status >= 400 && r.status < 500) Object.assign(row, { state: unsure ? "uncertain" : "failed", gone: unsure, error: r.data?.error || `HTTP ${r.status}`, server: false }); // an earlier copy may still have landed
    else Object.assign(row, { state: "uncertain", server: false, error: r && !r.ok ? `HTTP ${r.status}` : null });
  } finally {
    busy.delete(row.id); row.t = Date.now(); savePending(agent);
    if (openId === agent) renderPending();
    refreshNow();
  }
}
const TWICE = "Hadron cannot tell whether the agent got this — it may arrive twice. Send it again?";
async function retry(agent, row) {
  if (busy.has(row.id)) return;
  if (row.state === "uncertain" && !row.server) {
    // the outcome is unknown: the server's outbox still holding the id settles
    // it; gone, only the user can say whether to send it again
    busy.add(row.id); renderPending();
    let list = null;
    try { list = await outboxOf(agent); } catch { toast("Could not reach the server"); }
    busy.delete(row.id);
    const e = list?.find((x) => x.id === row.id);
    if (e) { applyEntry(row, e); savePending(agent); renderPending(); return; }
    if (!list) { renderPending(); return; }
    row.gone = true; savePending(agent); renderPending();
    if (confirm(TWICE)) post(agent, row);
    return;
  }
  // the server holds a failed entry, or one it recorded as uncertain (the
  // paste may have landed): remove it, then send under a fresh id. A 404 means
  // it was removed elsewhere (another tab retried or discarded it): nothing is
  // sent, the row goes and the outbox is read again.
  if (row.server && !confirm(TWICE)) return;
  if (row.srvAt) {
    busy.add(row.id); renderPending();
    let st = 0;
    try { st = (await api(`/api/sessions/${enc(agent)}/outbox/${enc(row.id)}`, { method: "DELETE", timeout: 15000 })).status; } catch {}
    busy.delete(row.id);
    if (st === 404) { toast("Already retried or removed elsewhere"); dropRow(agent, row); }
    else if (st === 409) toast("This message is being delivered right now");
    else if (st < 200 || st > 299) toast(st ? `Could not retry (HTTP ${st})` : "Could not reach the server");
    if (st < 200 || st > 299) { await refreshOutbox(agent, st === 404); renderPending(); return; }
  }
  dropped.add(row.id);
  Object.assign(row, { id: newId(), at: new Date().toISOString(), srvAt: false, server: false, state: "sending", error: null, gone: false, ord0: conv?.id === agent && conv.okAt ? lastOrd(conv) : row.ord0 });
  savePending(agent); // stored as sending before it is sent: a reload makes it "not sure"
  post(agent, row);
}
// The row goes only once the server confirms the entry is cancelled or was
// never there; otherwise it stays with the reason.
async function discard(agent, row) {
  if (busy.has(row.id)) return;
  busy.add(row.id); renderPending();
  let ok = false;
  try {
    const r = await api(`/api/sessions/${enc(agent)}/outbox/${enc(row.id)}`, { method: "DELETE", timeout: 15000 });
    ok = r.ok || r.status === 404;
    if (r.status === 409) toast("This message is being delivered right now");
    else if (!ok) toast(`Not discarded (HTTP ${r.status})`);
  } catch { toast("Could not reach the server — not discarded"); }
  busy.delete(row.id);
  if (ok) dropRow(agent, row);
  renderPending();
}
// A handed row is seen once the conversation records it: a user item with the
// same text (or a command with the same name and args) written after the send
// — after the last item held when it was sent, and not before the server's own
// time for the entry — each recorded item claimed by one row at most.
function observed(c, row) {
  const t0 = Date.parse(row.at || ""), cmd = /^[/!]/.test(row.text) ? row.text.trim().match(/^(!|\/?[^\s]+)\s*([\s\S]*)$/) : null;
  if (!row.srvAt || Number.isNaN(t0)) return false; // only an entry the server timed
  for (const it of [...c.items.values()].sort((a, b) => a.ord - b.ord)) {
    if (c.claimed.has(it.id) || (row.ord0 != null && it.ord <= row.ord0)) continue;
    if (!it.at || Date.parse(it.at) < t0) continue;
    let hit = false;
    if (cmd && it.kind === "command") hit = (it.name || "").replace(/^\//, "") === cmd[1].replace(/^[/]/, "") && (it.args || "") === cmd[2].trim();
    else if (it.kind === "user" && typeof it.text === "string") hit = it.text === row.text || (it.truncated && row.text.startsWith(it.text));
    if (hit) { c.claimed.add(it.id); return true; }
  }
  return false;
}
// Follow this device's rows: the sessions list's outbox moves queued → handed;
// a queued or handed row the outbox no longer holds was cancelled or delivered
// long ago; a sending or uncertain one is "not sure" with Send again; the
// conversation recording a handed row removes it.
function syncPending() {
  if (!openId) return;
  const agent = openId, s = sess(agent), rows = rowsOf(agent), wire = s?.outbox || [];
  for (const row of [...rows]) {
    if (busy.has(row.id)) continue;
    const w = wire.find((e) => e.id === row.id), fresh = s && sessionsFrom > row.t;
    if (w && fresh) applyEntry(row, w);
    const seen = row.state === "handed" && conv && conv.id === agent && observed(conv, row);
    if (seen || (!w && fresh && (row.state === "queued" || row.state === "handed"))) {
      if (w) api(`/api/sessions/${enc(agent)}/outbox/${enc(row.id)}`, { method: "DELETE" }).catch(() => {});
      dropRow(agent, row);
    } else if (!w && fresh && (row.state === "sending" || row.state === "uncertain")) Object.assign(row, { state: "uncertain", server: false, gone: true });
  }
  savePending(agent);
  renderPending();
}
const LABEL = { sending: "Sending…", queued: "Will send after this turn", handed: "Sent", failed: "Not delivered", uncertain: "Not sure this was sent" };
function renderPending(follow) {
  const rows = openId ? rowsOf(openId) : [];
  const units = rows.map((r) => {
    const b = busy.has(r.id), slow = r.state === "handed" && r.t && Date.now() - r.t > 20000;
    return { key: r.id, row: r, b, slow, sig: `${r.id}|${r.state}|${r.error}|${slow}|${b}|${r.stale}|${r.gone}` };
  });
  const was = atBottom;
  const fr = reconcile($("pending"), units, pendNodes, (u) => {
    const r = u.row, w = el("div", `msg user pend st-${u.b ? "sending" : r.state}`);
    w.appendChild(el("div", "bubble", r.text));
    const meta = el("div", "pend-meta");
    const label = u.b ? "Sending…" : r.stale ? "Written for an earlier conversation" : u.slow ? "Sent · not in the conversation yet" : (r.server ? "Not sure the agent got this" : LABEL[r.state] || r.state) + (r.error ? ` — ${r.error}` : "");
    meta.appendChild(el("span", "", label));
    if (!u.b && (r.state === "failed" || r.state === "uncertain" || r.stale)) {
      if (!r.stale) { const a = el("button", "link", r.gone ? "Send again" : "Retry"); a.type = "button"; a.addEventListener("click", () => retry(openId, r)); meta.appendChild(a); }
      const d = el("button", "link", "Discard"); d.type = "button"; d.addEventListener("click", () => discard(openId, r));
      meta.appendChild(d);
    }
    w.appendChild(meta);
    return w;
  });
  if (follow || (was && (fr.fresh.length || fr.changed.length))) toBottom();
}

// ── permission card ──
// Every section of the dialog is shown, in order, as text: what is being
// authorised is never clipped (the card scrolls). Everything the card holds
// (an open note field and its text, a request in flight, "answered") belongs
// to one showing of one dialog — agent + key@at — and is dropped when that
// changes; a note is sent only if the current dialog still opens a field there.
const showing = (d) => `${d.key}@${d.at || ""}`;
let cardSt = null; // { id, field: {mode, n, label}|null, note, focus, inflight, answered }
function cardState(d) {
  const id = `${openId}|${showing(d)}`;
  if (!cardSt || cardSt.id !== id) cardSt = { id, field: null, note: "", focus: false, inflight: false, answered: false };
  return cardSt;
}
function renderCard() {
  const card = $("card"), s = sess(openId), d = s && s.state === "blocked" ? s.dialog : null;
  if (!d || !d.key) {
    cardSt = null; card.parentElement.classList.remove("noting");
    const plain = s?.state === "blocked" && (!s.blockReason || s.blockReason === "Needs input");
    const sig = plain ? "plain" : "";
    card.hidden = !plain;
    if (card._sig !== sig) { card._sig = sig; card.replaceChildren(); if (plain) card.appendChild(el("div", "card-note", "Answer this in the terminal")); }
    return;
  }
  const cs = cardState(d), done = !!d.answeredAt || cs.answered, lock = done || cs.inflight;
  card.parentElement.classList.toggle("noting", !!cs.field && !lock);
  const sig = `${cs.id}|${done}|${cs.inflight}|${cs.field ? cs.field.mode + cs.field.n : ""}|${(d.options || []).map((o) => o.selected ? 1 : 0).join("")}`;
  card.hidden = false;
  if (card._sig === sig) return;
  card._sig = sig;
  card.replaceChildren();
  const head = el("div", "card-head");
  head.append(el("span", "badge", { permission: "Permission", plan: "Plan", question: "Question", select: "Choose" }[d.kind] || "Needs input"), el("span", "card-title", d.title || ""));
  card.appendChild(head);
  if (d.truncated) card.appendChild(el("div", "card-warn", "Shown incomplete — answer in the terminal"));
  for (const x of d.sections || []) {
    // a text line that IS the title or the question (drawn above / below) is left out
    const dup = new Set([d.title, d.question].filter(Boolean).map((v) => v.trim()));
    const t = x.code ? String(x.text || "") : String(x.text || "").split("\n").filter((l) => !dup.has(l.trim())).join("\n").trim();
    if (t.trim()) card.appendChild(el(x.code ? "pre" : "div", x.code ? "card-code" : "card-text", t));
  }
  if (d.question) card.appendChild(el("div", "card-q", d.question));
  // a note belongs to the field it was typed in: another option or Amend starts empty
  const openField = (f) => { if (cs.field?.mode !== f.mode || cs.field?.n !== f.n) cs.note = ""; cs.field = f; cs.focus = true; renderCard(); };
  const opts = el("div", "card-opts");
  for (const o of d.options || []) {
    const b = el("button", `opt${o.selected ? " sel" : ""}`); b.type = "button";
    b.appendChild(el("span", "opt-label", o.label));
    if (o.detail) b.appendChild(el("span", "opt-detail", o.detail));
    b.disabled = lock || !!o.disabled || (d.numbered && o.n > 9) || !!d.truncated;
    b.addEventListener("click", () => { if (o.text) openField({ mode: "option", n: o.n, label: o.label }); else answer(d, { action: "option", n: o.n }); });
    opts.appendChild(b);
  }
  card.appendChild(opts);
  if (cs.field && !lock) {
    const f = el("div", "card-field"), inp = el("input"), go = el("button", "go", "Send");
    inp.placeholder = cs.field.mode === "amend" ? "Tell it what to do instead" : "Optional note"; go.type = "button";
    inp.maxLength = 500; inp.value = cs.note;
    inp.addEventListener("input", () => { cs.note = inp.value; });
    go.addEventListener("click", () => {
      const t = cs.note.trim(), cur = sess(openId)?.dialog, field = cs.field;
      const o = cur && showing(cur) === showing(d) ? (cur.options || []).find((x) => x.n === field.n) : null;
      const still = cur && showing(cur) === showing(d) && (field.mode === "amend" ? cur.amend : o && o.label === field.label && (!t || o.text));
      if (!still) { cs.field = null; renderCard(); toast("The dialog changed — the note was not sent"); return; }
      if (field.mode === "amend") { if (t) answer(d, { action: "amend", text: t }); }
      else answer(d, { action: "option", n: field.n, ...(t ? { text: t } : {}) });
    });
    f.append(inp, go); card.appendChild(f);
    if (cs.focus) { cs.focus = false; setTimeout(() => inp.focus(), 0); }
  }
  const foot = el("div", "card-foot");
  if (d.amend && !d.truncated) { const a = el("button", "link", "Amend…"); a.type = "button"; a.disabled = lock; a.addEventListener("click", () => openField({ mode: "amend" })); foot.appendChild(a); }
  if (d.cancel) { const c = el("button", "link", "Cancel"); c.type = "button"; c.disabled = lock; c.addEventListener("click", () => answer(d, { action: "cancel" })); foot.appendChild(c); }
  if (done) foot.appendChild(el("span", "card-note", "Answered · waiting…"));
  if (foot.childNodes.length) card.appendChild(foot);
}
async function answer(d, body) {
  const id = openId, cs = cardState(d);
  if (cs.inflight) return;
  cs.inflight = true; renderCard();
  let r = null;
  try { r = await api(`/api/sessions/${enc(id)}/dialog/answer`, { method: "POST", body: { ...body, key: d.key, ...(d.at ? { at: d.at } : {}) }, timeout: 15000 }); } catch {}
  cs.inflight = false;
  if (r?.ok) { cs.answered = true; cs.field = null; }
  else if (!r) toast("Could not reach the server — check the terminal before answering again");
  else {
    const s = sess(id), j = r.data || {};
    if (r.status === 409 && s) {
      if (j.state) s.state = j.state;
      s.dialog = j.dialog || null;
      toast(s.state === "blocked" && s.dialog ? "The dialog changed — showing the current one" : "Already answered");
    } else toast(j.error || `Not answered (HTTP ${r.status})`);
  }
  if (openId === id) { renderCard(); renderChrome(); }
  refreshNow();
}

// ── attention: an agent whose conversation was read for a second is acked ──
const acked = new Map();
function maybeAck() {
  const s = sess(openId), c = conv;
  if (!s || !c || c.id !== s.id || document.hidden || !needsMe(s) || s.state === "blocked" || !atBottom) return;
  if (!c.tailSince || !readPicture(c) || c.tailRev !== s.attentionRev || Date.now() - c.tailSince < 1000 || acked.get(s.id) === s.attentionRev) return;
  acked.set(s.id, s.attentionRev);
  const rev = s.attentionRev;
  api(`/api/sessions/${enc(s.id)}`, { method: "PATCH", body: { ackRev: rev } })
    .then((r) => { if (r.ok) { s.ackRev = rev; renderList(); } else acked.delete(s.id); })
    .catch(() => acked.delete(s.id));
}

// ── screens + routing (/m#<agent>; Android back returns to the list) ──
function openConv(id, push) {
  if (push) history.pushState({ id }, "", `#${enc(id)}`);
  const fresh = openId !== id || !conv;
  if (fresh) {
    openId = id; conv = freshConv(id); health.c = 0; renderOffline();
    $("items").replaceChildren(); $("pending").replaceChildren(); pendNodes.clear();
    atBottom = true; unseen = false; $("pill").hidden = true; cardSt = null; $("card")._sig = "";
    let draft = ""; try { draft = localStorage.getItem(draftKey(id)) || ""; } catch {}
    input.value = draft;
  }
  $("list-screen").hidden = true; $("conv-screen").hidden = false;
  if (fresh) { autosize(); refreshOutbox(id, true); } // measured once the screen is shown
  renderChrome(); renderItems(); renderPending(); renderCard();
  refreshNow();
}
function showList() {
  openId = null; conv = null; health.c = 0; renderOffline();
  $("items").replaceChildren(); $("pending").replaceChildren(); pendNodes.clear();
  const card = $("card"); card.replaceChildren(); card.hidden = true; card._sig = ""; cardSt = null; card.parentElement.classList.remove("noting");
  $("conv-screen").hidden = true; $("list-screen").hidden = false;
  renderList(); refreshNow();
}
function route() { const id = decodeURIComponent(location.hash.slice(1)); if (id) openConv(id, false); else showList(); }
window.addEventListener("popstate", route);
$("back").addEventListener("click", () => { if (history.state && history.state.id) history.back(); else { history.replaceState(null, "", location.pathname); showList(); } });

// ── the one poll loop ──
// A refresh asked for while a tick runs is remembered and runs right after it.
let timer = 0, running = false, again = false;
function schedule(ms) { clearTimeout(timer); timer = setTimeout(loop, ms); }
function refreshNow() { sessionsAt = 0; if (running) again = true; else schedule(0); }
async function loop() {
  if (document.hidden) return;
  if (running) { again = true; return; }
  running = true;
  try {
    const jobs = [];
    if (!openId || Date.now() - sessionsAt >= 3000) jobs.push(pollSessions());
    if (openId) jobs.push(pollConv());
    await Promise.allSettled(jobs);
  } finally {
    running = false;
    if (!document.hidden) { const now = again; again = false; schedule(now ? 0 : openId ? 1000 : 3000); }
  }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshNow(); });

// The composer stays above the keyboard: the app is as tall as the visual
// viewport and sits at its offset (body is the screens' containing block).
// A pinch zoom changes neither.
if (window.visualViewport) {
  const vv = window.visualViewport, root = document.documentElement.style;
  const fit = () => {
    if (vv.scale > 1.01) return;
    root.setProperty("--app-h", `${vv.height}px`); root.setProperty("--app-top", `${vv.offsetTop}px`);
    if (atBottom && openId) requestAnimationFrame(toBottom);
  };
  vv.addEventListener("resize", fit); vv.addEventListener("scroll", fit); fit();
}

route();
