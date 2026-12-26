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
// ── vendor marks: the paths of the desktop quota widget's logos (client/app.js
// QUOTA_LOGO, Simple Icons — the marks belong to their owners and name the
// vendor nominatively), the Claude sparkle in clay, the OpenAI knot in the text
// colour; Cursor gets a plain cube outline. Pi and shell agents have none.
const LOGO_D = {
  claude: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
  codex: "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z",
};
const PROG = { claude: "Claude", codex: "Codex", cursor: "Cursor" };
function logo(be) {
  if (!PROG[be]) return null;
  const NS = "http://www.w3.org/2000/svg", svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", `logo lg-${be}`);
  const p = document.createElementNS(NS, "path");
  if (LOGO_D[be]) { p.setAttribute("fill", "currentColor"); p.setAttribute("d", LOGO_D[be]); }
  else { p.setAttribute("fill", "none"); p.setAttribute("stroke", "currentColor"); p.setAttribute("stroke-width", "2"); p.setAttribute("stroke-linejoin", "round"); p.setAttribute("d", "M12 2.5 20.5 7.25v9.5L12 21.5 3.5 16.75v-9.5zM3.5 7.25 12 12l8.5-4.75M12 12v9.5"); }
  svg.appendChild(p); return svg;
}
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
  followHandoffs();
  if (openId) { renderHandChip(); renderChrome(); syncPending(); renderCard(); maybeAck(); }
  modelSheetTick();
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
// Agents linked by handoff (alpha ↔ alpha-cursor ↔ alpha-codex) are one row:
// the unparked member — of several unparked, the one handed to last
// (handoff.dir "in", latest handoff.at); none or a tie shows them all. A member
// that needs attention (blocked or unread) always keeps its own row.
function familyHidden(list) {
  const byId = new Map(list.map((s) => [s.id, s])), up = new Map();
  const root = (id) => { while (up.has(id)) id = up.get(id); return id; };
  for (const s of list) {
    const p = s.handoff?.peer;
    if (typeof p === "string" && byId.has(p) && root(p) !== root(s.id)) up.set(root(s.id), root(p));
  }
  const fam = new Map();
  for (const s of list) { const r = root(s.id); if (!fam.has(r)) fam.set(r, []); fam.get(r).push(s); }
  const hidden = new Set();
  for (const ms of fam.values()) {
    if (ms.length < 2) continue;
    let pool = ms.filter((m) => !m.parked);
    if (!pool.length) pool = ms;
    let shown = pool.length === 1 ? pool[0] : null;
    if (!shown) {
      const at = (m) => (m.handoff?.dir === "in" ? Date.parse(m.handoff.at || "") || 0 : 0);
      const best = Math.max(...pool.map(at));
      const top = pool.filter((m) => at(m) === best);
      if (best > 0 && top.length === 1) shown = top[0];
    }
    if (!shown) continue;
    for (const m of ms) if (m !== shown && m.state !== "blocked" && !needsMe(m)) hidden.add(m.id);
  }
  return hidden;
}
function renderList() {
  const hidden = familyHidden(sessions);
  const list = sessions.filter((s) => !hidden.has(s.id)).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || rank(a) - rank(b) || lastAt(b) - lastAt(a));
  const units = list.map((s) => {
    const st = stateOf(s), be = backendOf(s);
    const d = { name: s.name || s.id, be, st, snip: snippet(s), when: ago(s.transcript?.lastActivityAt), parked: !!s.parked, pinned: !!s.pinned };
    return { key: s.id, d, sig: JSON.stringify(d) };
  });
  reconcile($("rows"), units, rowNodes, (u) => {
    const d = u.d, row = el("button", `row st-${d.st.cls}${d.parked ? " parked" : ""}`);
    row.type = "button"; row.dataset.id = u.key;
    const body = el("span", "row-body");
    const l1 = el("span", "row-l1"); const nm = el("span", "row-name", d.name); if (d.pinned) nm.prepend(el("span", "pin-mark", "📌"));
    l1.append(nm, el("span", "row-when", d.when));
    const l2 = el("span", "row-l2");
    if (d.st.label) l2.appendChild(el("span", "row-state", d.st.label));
    l2.appendChild(el("span", "row-snip", d.snip));
    body.append(l1, l2);
    const av = el("span", `av av-${d.be}`), lg = logo(d.be);
    if (lg) av.appendChild(lg); else av.textContent = MARK[d.be];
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
  c.model = data.model || null; c.effort = data.effort || null;
  c.rev = data.more ? data.nextAfter : data.rev;
  setField(c, "readable", data.readable !== false); setField(c, "reason", null);
  if (!fromCursor) setField(c, "earlier", data.earlier === true || data.more === true);
  const f = fromCursor ? firstOrd(c) : null, l = c.tailCut ? lastOrd(c) : null;
  putItems(c, (data.items || []).filter((it) => c.items.has(it.id) || ((f === null || it.ord >= f) && (l === null || it.ord <= l))));
  return true;
}
// Following the tail, only the newest LIVE_MAX items are held. Scrolled up,
// items more than 50 above the reader go first; past HELD_MAX the newest are
// cut too (tailCut: no newer items are taken in; the list ends in "Newer
// messages not loaded · Jump to latest"). The sig and expansion caches are
// pruned with them.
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
  if (conv === c) { renderItems(); syncPending(); maybeAck(); renderPill(); modelSheetTick(); }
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
scroller.addEventListener("scroll", () => { atBottom = nearBottom(); if (atBottom && unseen && !conv?.tailCut) { unseen = false; $("pill").hidden = true; } if (!atBottom && conv) conv.tailSince = 0; maybeAck(); }, { passive: true });
function toBottom() { scroller.scrollTop = scroller.scrollHeight; atBottom = true; unseen = false; $("pill").hidden = true; }
// A cut window is left only by a tap (the pill or the row at its end): the
// tail is loaded and replaces the picture; a failed load leaves it as it was.
async function jumpToLatest() {
  const c = conv, b = $("newer");
  if (!c?.tailCut) { toBottom(); return; }
  if (b.dataset.busy) return;
  b.dataset.busy = "1"; b.textContent = "Loading…";
  try {
    const data = await getJson(`/api/sessions/${enc(c.id)}/conversation?limit=${PAGE}`);
    if (conv === c) ok("c");
    if (conv === c && data.conversationId && !data.reason) {
      resetConv(c, data.conversationId); applyPage(c, data, false);
      c.complete = data.complete !== false; c.okAt = Date.now();
      renderItems(); toBottom();
    }
  } catch { toast("Could not load the latest messages"); }
  delete b.dataset.busy; b.textContent = "Newer messages not loaded · Jump to latest";
}
$("pill").addEventListener("click", jumpToLatest);
$("newer").addEventListener("click", jumpToLatest);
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
    $("newer").hidden = !c.tailCut;
    const empty = $("empty");
    c.unitCount = units.length; // meta / turn items draw nothing: a page of only those is empty
    empty.hidden = units.length > 0;
    if (!units.length) empty.textContent = backendOf(s || {}) === "cursor" ? "Cursor's conversation can't be shown here yet — use the terminal" : c.reason === "no transcript yet" ? `Waiting for ${NAME[backendOf(s || {})] || "the agent"}'s first turn` : c.reason ? "No conversation to show" : c.okAt || c.loaded ? "No messages yet" : "Loading…";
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
  const t = $("title"), name = s ? s.name || s.id : openId, be = s ? backendOf(s) : "", tsig = `${be}\n${name}`;
  if (t._sig !== tsig) {
    t._sig = tsig; t.className = be ? `be-${be}` : "";
    const lg = logo(be); t.replaceChildren(...(lg ? [lg] : []), el("span", "title-text", name));
  }
  renderFrom(s);
  const st = s ? stateOf(s) : { label: "", cls: "idle" }, sub = $("sub");
  sub.hidden = !st.label;
  sub.textContent = st.label; sub.className = `st-${st.cls}`;
  renderRing(s); renderPill();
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
// With the box empty while a turn runs, Send is ■ Stop; a refusal is one line under the composer.
let stopping = false;
const whyNot = (r) => r?.data?.error || (r && !r.lost && r.status ? `HTTP ${r.status}` : "no answer from the server");
function renderSendStop() {
  const atts = attsOf(openId), ready = atts.some((a) => a.state === "done"), empty = !input.value.trim() && !ready;
  const stop = empty && canStop(sess(openId)), b = $("send");
  b.classList.toggle("stop", stop); b.setAttribute("aria-label", stop ? "Stop" : "Send");
  b.disabled = stop ? stopping : empty || atts.some((a) => a.state === "up" || a.state === "failed"); // an upload in flight, or a failed one not yet removed, holds Send
  renderSendErr();
}
$("send").addEventListener("pointerdown", (e) => e.preventDefault()); // keep the keyboard up
$("send").addEventListener("click", () => { if ($("send").classList.contains("stop")) stopTurn(); else if (!composing) send(); }); // mid-composition the text is not committed: the tap is ignored
async function stopTurn() {
  if (stopping || !openId) return;
  const agent = openId;
  stopping = true; sendErr = null; renderSendStop();
  let r = null;
  try { r = await api(`/api/sessions/${enc(agent)}/interrupt`, { method: "POST", body: {}, timeout: 15000 }); } catch {}
  stopping = false;
  if (!r?.ok) sendErr = { agent, text: `Not stopped — ${whyNot(r)}` };
  renderSendStop(); refreshNow();
}

// Pending messages (this device). A message is POSTed once, from the composer;
// nothing is ever sent again from a row. A row whose outcome is unclear is
// "Not sure this was sent" and stays so (only the conversation or the server's
// outbox showing it delivered removes it); one the server refused in full is
// "Not delivered". Both offer Edit (the text back into the composer) and
// Discard; either drops the row here and asks the server, once and without
// waiting, to drop its outbox entry. Rows are kept in localStorage (merged by
// id with what other tabs stored) so a reload shows them again.
//   row: {id, text, at, srvAt, state, unsure, error, handedAt, ord0, stale, t}
//   state  = what the server said (sending|queued|handed|failed|uncertain);
//   unsure = the row was "not sure" once: a later failure reads "not sure" too;
//   busy   = the POST is in flight (separate: a row never sticks on Sending)
const pending = new Map(); // agentId → rows
const pendNodes = new Map();
const busy = new Set(); // row ids with a POST in flight
const dropped = new Set(); // row ids this tab removed (never merged back)
const written = new Map(); // agentId → what was last stored
const newId = () => `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const deviceId = (() => { try { let d = localStorage.getItem("hadron-m-device"); if (!d) { d = `m-${Math.random().toString(36).slice(2, 10)}`; localStorage.setItem("hadron-m-device", d); } return d; } catch { return "m-phone"; } })();
const pendKey = (id) => `hadron-m-pending-${id}`;
const ROW_KEYS = ["id", "text", "at", "srvAt", "state", "unsure", "error", "handedAt", "ord0", "stale"];
const seen = new Map(); // agentId → row ids last found in storage
const storedIds = (id) => { const v = store.get(pendKey(id)); return new Set(Array.isArray(v) ? v.map((r) => r?.id) : []); };
function rowsOf(id) {
  if (!pending.has(id)) {
    const saved = store.get(pendKey(id));
    seen.set(id, storedIds(id));
    pending.set(id, (Array.isArray(saved) ? saved : []).filter((r) => r && r.id).map((r) => (r.state === "sending" ? { ...r, state: "uncertain", unsure: true, t: 0 } : { ...r, t: 0 })));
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
function setState(row, state, error) {
  if (state === "uncertain") row.unsure = true;
  row.state = state === "failed" && row.unsure ? "uncertain" : state;
  row.error = error || null;
}
function applyEntry(row, e) {
  setState(row, e.state, e.error);
  Object.assign(row, { handedAt: e.handedAt || row.handedAt || null, stale: !!e.stale });
  if (e.at) { row.at = e.at; row.srvAt = true; }
}
// On open, re-read the server's outbox: rows of ours take its state; entries
// this device made that are not held here (another tab, a cleared store) are adopted.
async function refreshOutbox(agent) {
  let list;
  try { const o = await getJson(`/api/sessions/${enc(agent)}/outbox`); list = Array.isArray(o.outbox) ? o.outbox : []; } catch { return; }
  const rows = rowsOf(agent);
  for (const row of rows) { const e = list.find((x) => x.id === row.id); if (e && !busy.has(row.id)) applyEntry(row, e); }
  for (const e of list) if (e.deviceId === deviceId && !dropped.has(e.id) && !rows.some((r) => r.id === e.id)) { const r = { id: e.id, text: e.text, t: 0 }; applyEntry(r, e); rows.push(r); }
  savePending(agent);
  if (openId === agent) renderPending();
}
function send() {
  if (!openId || $("send").disabled) return;
  const agent = openId, paths = attsOf(agent).filter((a) => a.state === "done").map((a) => a.path);
  const text = [input.value.replace(/\s+$/, ""), ...paths].filter((x) => x.trim()).join("\n"); // attached files as bare paths, one per line
  if (!text) return;
  sendErr = null;
  const s = sess(agent), q = s?.handoffQueued;
  // a handoff already waiting takes the next messages too
  const t = handTarget(s) || (q && !q.error ? { to: q.to, ...(q.model ? { model: q.model } : {}), ...(q.effort ? { effort: q.effort } : {}) } : null);
  if (t) { handSend(agent, t, text); return; }
  clearAtts(agent);
  const row = { id: newId(), text, at: new Date().toISOString(), state: "sending", ord0: conv?.id === agent && conv.okAt ? lastOrd(conv) : null, t: Date.now() };
  rowsOf(agent).push(row); savePending(agent); // kept before the composer is cleared
  input.value = ""; autosize();
  try { localStorage.removeItem(draftKey(agent)); } catch {}
  renderSendStop();
  post(agent, row);
}
// ── the pending handoff target (this device, per agent) ──
// A model of another vendor picked in the sheet sends nothing: it becomes the
// target of the agent's next message, {to, model?, effort?, label?}, kept in
// localStorage. Send is ONE POST /handoff {…target, when: "idle", message}: the
// server makes the handoff once the source's turn has ended (at once when it is
// at rest) and queues the message on the peer; the view then moves to the peer.
// A target is dropped once the agent runs its backend already, or the target
// is no longer offered (handoffTo, codex's model list).
const handKey = (id) => `hadron-m-handoff-${id}`;
let sendErr = null; // { agent, text } — what the last send or stop could not do
// Handoffs this device queued, by source agent: { t, since, stopErr, msgs }
const handQ = new Map();
const stopPromptMs = () => { try { const v = Number(localStorage.getItem("hadron-m-test-stop-prompt-ms")); return v > 0 ? v : 300000; } catch { return 300000; } };
function handTarget(s) {
  if (!s) return null;
  const t = store.get(handKey(s.id));
  if (!t || typeof t !== "object" || typeof t.to !== "string") return null;
  const ms = codexModels;
  const gone = backendOf(s) === t.to || (Array.isArray(s.handoffTo) && !s.handoffTo.includes(t.to))
    || (t.model && Array.isArray(ms) && ms.length && !ms.some((m) => m.id === t.model));
  if (gone) { store.set(handKey(s.id), null); return null; }
  return t;
}
// "Codex · Astra · High" (the chip), "Astra · High" (the pill)
const handParts = (t) => [t.label, t.effort && (EFF[t.effort] || cap(t.effort))].filter(Boolean);
const handName = (t) => [PROG[t.to] || t.to, ...handParts(t)].join(" · ");
const handReq = (t) => ({ to: t.to, ...(t.model ? { model: t.model } : {}), ...(t.model && t.effort ? { effort: t.effort } : {}) });
function setHand(id, t) {
  store.set(handKey(id), t || null);
  if (id === openId) { sendErr = null; renderHandChip(); renderPill(); renderSendStop(); }
}
function renderHandChip() {
  const c = $("hand-chip"), t = handTarget(sess(openId)), sig = t ? JSON.stringify(t) : "";
  c.hidden = !t;
  if (c._sig === sig) return;
  c._sig = sig; c.replaceChildren();
  if (!t) return;
  const x = el("button", "hand-x", "✕"); x.type = "button"; x.setAttribute("aria-label", "Keep this agent");
  x.addEventListener("click", () => setHand(openId, null));
  const lg = logo(t.to);
  c.append(...(lg ? [lg] : []), el("span", "hand-text", `Next message → ${handName(t)}`), x);
}
// The one status line over the composer: what a send or stop could not do, or a handoff's progress.
function handLine() {
  const s = sess(openId);
  if (!s) return null;
  if (sendErr?.agent === openId) return { err: true, text: sendErr.text, acts: sendErr.acts };
  const h = s.handoff;
  if (h?.dir === "in" && h.pending && !h.error) return { text: `Starting ${PROG[backendOf(s)] || "the agent"}…` };
  const q = s.handoffQueued;
  if (!q || q.error) return null;
  const to = PROG[q.to] || q.to, src = PROG[backendOf(s)] || "The agent";
  if (q.started) return { text: `Handing off to ${to}…` };
  const l = handQ.get(openId) || {}, since = l.since || Date.parse(q.at) || Date.now();
  if (Date.now() - since < stopPromptMs()) return l.stopErr ? { err: true, text: l.stopErr } : { text: `Waiting for ${src} to finish…` };
  const wait = () => { handQ.set(openId, { ...(handQ.get(openId) || {}), since: Date.now(), stopErr: null }); renderSendErr(); };
  return { text: `${src} is still working. Stop it and switch now?`, acts: [["Stop and switch", () => stopForSwitch(openId)], ["Keep waiting", wait]] };
}
async function stopForSwitch(agent) {
  let r = null;
  try { r = await api(`/api/sessions/${enc(agent)}/interrupt`, { method: "POST", body: {}, timeout: 15000 }); } catch {}
  handQ.set(agent, { ...(handQ.get(agent) || {}), since: Date.now(), stopErr: r?.ok ? null : `Not stopped — ${whyNot(r)}` });
  renderSendErr(); refreshNow();
}
function renderSendErr() {
  const e = $("send-err"), l = handLine(), sig = l ? `${l.err}|${l.text}|${(l.acts || []).map((a) => a[0])}` : "";
  e.hidden = !l;
  if (e._sig === sig) return;
  e._sig = sig; e.replaceChildren(); e.className = l?.err ? "note err" : "note";
  if (!l) return;
  e.appendChild(el("span", "se-text", l.text));
  for (const [name, go] of l.acts || []) { const b = el("button", "link", name); b.type = "button"; b.addEventListener("click", go); e.appendChild(b); }
}
setInterval(() => { if (openId) renderSendErr(); }, 500); // the stop prompt comes up on its own
function putDraft(id, text) {
  let cur = ""; try { cur = (localStorage.getItem(draftKey(id)) || "").replace(/\s+$/, ""); } catch {}
  if (!text || cur.includes(text)) return;
  const v = cur ? `${cur}\n\n${text}` : text;
  try { localStorage.setItem(draftKey(id), v); } catch {}
  if (openId === id) { input.value = v; autosize(); renderSendStop(); }
}
// Only a 4xx the server answered in full is a refusal (as post() reads it).
// Anything else — no answer, a body that broke off, a 5xx — may have been
// taken: asked again with the SAME requestId (the server dedupes by it), and
// still nothing → "Not sure this was sent", retried on a tap, never a new id.
const HAND_TRIES = 3;
const handRefused = (r) => !!(r && !r.lost && r.data && r.status >= 400 && r.status < 500);
async function handSend(agent, t, text, again) {
  const typed = again ? again.typed : input.value.replace(/\s+$/, ""), requestId = again ? again.requestId : newId();
  if (!again) {
    clearAtts(agent);
    if (openId === agent) { input.value = ""; autosize(); renderSendStop(); }
    try { localStorage.removeItem(draftKey(agent)); } catch {}
  } else if (sendErr?.agent === agent) { sendErr = null; if (openId === agent) renderSendErr(); }
  let r = null;
  for (let i = 0; i < HAND_TRIES; i++) {
    if (i) await new Promise((ok) => setTimeout(ok, 1000 * i));
    r = null;
    try { r = await api(`/api/sessions/${enc(agent)}/handoff`, { method: "POST", body: { ...handReq(t), when: "idle", message: { text, requestId } }, timeout: 60000 }); } catch {}
    if (r?.ok || r?.status === 202 || handRefused(r)) break;
  }
  const s = sess(agent), peer = r?.ok ? r.data?.peer : null;
  if (r?.ok && peer && typeof peer.id === "string") {
    store.set(handKey(agent), null);
    const i = sessions.findIndex((x) => x.id === peer.id); if (i >= 0) sessions[i] = peer; else sessions.push(peer);
    toPeer(agent, peer.id, [{ requestId, text }]);
    return;
  }
  if (r?.status === 202 && r.data?.handoffQueued) {
    store.set(handKey(agent), null);
    if (s) s.handoffQueued = r.data.handoffQueued;
    const l = handQ.get(agent);
    handQ.set(agent, { t, since: l?.since || Date.now(), stopErr: null });
  } else if (handRefused(r)) {
    // refused: nothing was queued — the text (attached paths included) and the target stay
    putDraft(agent, typed || text);
    sendErr = { agent, text: `Handoff not done — ${whyNot(r)}` };
  } else {
    // no answer we can read: it may be queued — the text waits here for the same request again
    sendErr = { agent, uncertain: requestId, text: `Not sure this was sent — ${whyNot(r)}`, acts: [["Try again", () => handSend(agent, t, text, { requestId, typed })]] };
  }
  if (openId === agent) { renderHandChip(); renderPill(); renderPending(); renderSendStop(); }
}
// The handoff is made: our messages are the peer's queued rows (its outbox holds them), and the view moves there.
function toPeer(src, peerId, msgs) {
  handQ.delete(src);
  for (const m of msgs) if (!rowsOf(peerId).some((r) => r.id === m.requestId)) rowsOf(peerId).push({ id: m.requestId, text: m.text, at: new Date().toISOString(), state: "queued", ord0: null, t: Date.now() });
  savePending(peerId);
  if (openId === src) { history.pushState({ id: peerId, handFrom: src }, "", `#${enc(peerId)}`); openConv(peerId, false); }
}
// Taken back (✕, or a handoff that failed on the server): the texts go to the composer, the target to the chip.
async function takeBackHandoff(agent, err) {
  const s = sess(agent), q = s?.handoffQueued; if (!q) return;
  const l = handQ.get(agent);
  handQ.delete(agent);
  let r = null;
  try { r = await api(`/api/sessions/${enc(agent)}/handoff/queued`, { method: "DELETE", timeout: 15000 }); } catch {}
  if (!r?.ok) { if (l) handQ.set(agent, l); toast(`Not taken back — ${whyNot(r)}`); return; }
  if (s.handoffQueued === q) s.handoffQueued = null;
  const texts = Array.isArray(r.data?.texts) ? r.data.texts : q.messages.map((m) => m.text);
  putDraft(agent, texts.join("\n\n"));
  const label = l?.t?.label || (q.model && codexModels?.find((m) => m.id === q.model)?.label) || q.model;
  store.set(handKey(agent), l?.t || { to: q.to, ...(q.model ? { model: q.model, label } : {}), ...(q.effort ? { effort: q.effort } : {}) });
  sendErr = err ? { agent, text: `Handoff not done — ${err}` } : null;
  if (openId === agent) { renderHandChip(); renderPill(); renderPending(); renderSendStop(); }
}
// Each poll: a handoff this device queued that the server made opens the peer;
// one that failed there is taken back.
function followHandoffs() {
  // "Not sure this was sent", and the poll shows it was: queued after all
  const u = sendErr?.uncertain && sess(sendErr.agent);
  if (u?.handoffQueued?.messages?.some((m) => m.requestId === sendErr.uncertain)) {
    const t = store.get(handKey(sendErr.agent));
    store.set(handKey(sendErr.agent), null);
    handQ.set(sendErr.agent, { t, since: Date.now(), stopErr: null });
    if (openId === sendErr.agent) { sendErr = null; renderHandChip(); renderPill(); renderPending(); renderSendStop(); } else sendErr = null;
  }
  for (const [src, l] of handQ) {
    const s = sess(src); if (!s) continue;
    const q = s.handoffQueued, h = s.handoff;
    if (q?.messages) l.msgs = q.messages;
    if (q?.error && !l.taking) { l.taking = true; takeBackHandoff(src, q.error); continue; }
    if (!q && l.msgs && h?.dir === "out" && typeof h.peer === "string" && sess(h.peer) && (Date.parse(h.at) || 0) >= l.since - 5000) toPeer(src, h.peer, l.msgs);
  }
}
// Only a refusal the server answered in full (a 4xx with its body) proves the
// message was not taken; anything else — no answer, a body that broke off, a
// 5xx from a proxy — is "not sure".
async function post(agent, row) {
  busy.add(row.id); renderPending(true);
  let r = null;
  try {
    try { r = await api(`/api/sessions/${enc(agent)}/message`, { method: "POST", body: { text: row.text, requestId: row.id, when: "auto", deviceId }, timeout: 20000 }); } catch {}
    const entry = r?.data?.entry;
    if (entry) applyEntry(row, entry);
    else if (r && !r.lost && r.data && r.status >= 400 && r.status < 500) setState(row, "failed", r.data.error || `HTTP ${r.status}`);
    else setState(row, "uncertain", r && !r.ok ? `HTTP ${r.status}` : null);
  } finally {
    busy.delete(row.id); row.t = Date.now(); savePending(agent);
    if (openId === agent) renderPending();
    refreshNow();
  }
}
// Edit and Discard: the row goes here at once; the server is asked to drop its
// entry, and whatever it answers changes nothing for the user.
function removeRow(agent, row, edit) {
  if (edit) {
    const cur = input.value.replace(/\s+$/, "");
    input.value = cur ? `${cur}\n\n${row.text}` : row.text;
    try { localStorage.setItem(draftKey(agent), input.value); } catch {}
    autosize(); renderSendStop();
  }
  dropRow(agent, row);
  api(`/api/sessions/${enc(agent)}/outbox/${enc(row.id)}`, { method: "DELETE", timeout: 15000 }).catch(() => {});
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
// long ago; a sending one it does not hold is "not sure"; the conversation
// recording a handed row removes it.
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
    } else if (!w && fresh && row.state === "sending") setState(row, "uncertain", row.error);
  }
  savePending(agent);
  renderPending();
}
const LABEL = { sending: "Sending…", queued: "Will send after this turn", handed: "Sent", failed: "Not delivered", uncertain: "Not sure this was sent" };
function renderPending(follow) {
  const rows = openId ? rowsOf(openId) : [];
  const units = rows.map((r) => {
    const b = busy.has(r.id), slow = r.state === "handed" && r.t && Date.now() - r.t > 20000;
    return { key: r.id, row: r, b, slow, sig: `${r.id}|${r.state}|${r.error}|${slow}|${b}|${r.stale}` };
  });
  // the message waiting on a handoff in flight (in memory: on a refusal it goes back to the composer)
  // messages waiting on a queued handoff (the server holds them until the switch)
  const s = sess(openId), q = s?.handoffQueued;
  if (q && !q.error && Array.isArray(q.messages)) {
    const meta = `Switches to ${PROG[q.to] || q.to} when ${PROG[backendOf(s)] || "the agent"} finishes this turn`;
    for (const m of q.messages) units.push({ key: `hq-${m.requestId}`, row: { id: m.requestId, text: m.text, state: "queued" }, hq: meta, b: false, slow: false, sig: `hq|${m.requestId}|${m.text}|${meta}` });
  }
  const was = atBottom;
  const fr = reconcile($("pending"), units, pendNodes, (u) => {
    const r = u.row, w = el("div", `msg user pend st-${u.b ? "sending" : r.state}`);
    w.appendChild(el("div", "bubble", r.text));
    const meta = el("div", "pend-meta");
    if (u.hq) {
      const x = el("button", "hand-x", "✕"); x.type = "button"; x.setAttribute("aria-label", "Cancel the switch");
      x.addEventListener("click", () => takeBackHandoff(openId, null));
      meta.append(el("span", "", u.hq), x); w.appendChild(meta);
      return w;
    }
    let label = u.b ? "Sending…" : r.stale ? "Written for an earlier conversation" : u.slow ? "Sent · not in the conversation yet" : (LABEL[r.state] || r.state) + (r.error ? ` — ${r.error}` : "");
    if (!u.b && !r.stale && r.state === "uncertain") label += ". Check the conversation before sending it again";
    meta.appendChild(el("span", "", label));
    if (!u.b && (r.state === "failed" || r.state === "uncertain" || r.stale)) {
      for (const [name, edit] of [["Edit", true], ["Discard", false]]) {
        const a = el("button", "link", name); a.type = "button"; a.addEventListener("click", () => removeRow(openId, r, edit)); meta.appendChild(a);
      }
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

// ── attachments: each file uploads as soon as it is picked; Send waits for them ──
// In memory only, per agent (a file picked for one agent never goes to another).
const atts = new Map(); // agentId → [{ id, name, ext, img, url, state: up|done|failed, path, error }]
const attsOf = (id) => atts.get(id) || [];
const IMG_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const UPLOAD_MAX = 12 * 1024 * 1024;
const UPLOAD_WAIT_MS = 60000;
function clearAtts(agent) { for (const a of attsOf(agent)) if (a.url) URL.revokeObjectURL(a.url); atts.delete(agent); if (openId === agent) renderChips(); }
$("attach").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", () => {
  const agent = openId, files = [...$("file").files]; $("file").value = "";
  if (!agent || !files.length) return;
  const list = attsOf(agent); atts.set(agent, list);
  for (const f of files) {
    const img = IMG_TYPES.has(f.type), ext = (/\.([A-Za-z0-9]{1,8})$/.exec(f.name)?.[1] || "bin").toLowerCase();
    const a = { id: newId(), name: f.name || "file", ext, img, url: img ? URL.createObjectURL(f) : null, state: "up" };
    list.push(a);
    if (f.size > UPLOAD_MAX) { a.state = "failed"; a.error = `Too large (${(f.size / 1048576).toFixed(1)} MB, limit 12 MB)`; } else upload(agent, a, f);
  }
  renderChips(); renderSendStop();
});
async function upload(agent, a, f) {
  const headers = { "content-type": a.img ? f.type : "application/octet-stream" };
  if (!a.img) headers["x-upload-ext"] = a.ext;
  if (TOKEN) headers["x-hadron-token"] = TOKEN;
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), UPLOAD_WAIT_MS); // no answer in 60 s → failed, request aborted
  try {
    const res = await fetch(`/api/sessions/${enc(agent)}/upload`, { method: "POST", headers, body: f, signal: ac.signal });
    let j = null; try { j = await res.json(); } catch {}
    if (res.ok && j?.path) { a.state = "done"; a.path = j.path; } else { a.state = "failed"; a.error = ac.signal.aborted ? "No answer from the server" : j?.error || `HTTP ${res.status}`; }
  } catch { a.state = "failed"; a.error = "No answer from the server"; }
  clearTimeout(timer);
  if (openId === agent) { renderChips(); renderSendStop(); }
}
function renderChips() {
  const box = $("chips"), list = attsOf(openId);
  box.hidden = !list.length;
  box.replaceChildren(...list.map((a) => {
    const c = el("div", `chip ${a.state}`); c.dataset.id = a.id;
    if (a.url) { const im = el("img"); im.src = a.url; im.alt = ""; c.appendChild(im); } else c.appendChild(el("span", "ext", a.ext));
    const t = el("span", "chip-text"); t.appendChild(el("span", "chip-name", a.name));
    if (a.error) t.appendChild(el("span", "chip-err", a.error));
    const x = el("button", "chip-x", "×"); x.type = "button"; x.setAttribute("aria-label", `Remove ${a.name}`);
    x.addEventListener("click", () => { const l = attsOf(openId), i = l.indexOf(a); if (i >= 0) l.splice(i, 1); if (a.url) URL.revokeObjectURL(a.url); renderChips(); renderSendStop(); });
    c.append(t, x); return c;
  }));
}

// ── bottom sheet: one at a time; it pushes a history entry so Back closes it ──
let sheetOpen = false, sheetGen = 0;
function openSheet(title, render) {
  if (!sheetOpen) { history.pushState({ id: openId, sheet: true }, "", location.href); sheetOpen = true; }
  sheetGen++;
  $("sheet-title").textContent = title;
  const body = $("sheet-body"); body.replaceChildren(); body._owner = null; render(body);
  $("sheet").hidden = false; $("sheet-back").hidden = false;
}
function closeSheet(quiet) {
  if (!sheetOpen) return;
  sheetOpen = false; sheetGen++;
  $("sheet").hidden = true; $("sheet-back").hidden = true; $("sheet-body").replaceChildren();
  if (!quiet && history.state?.sheet) history.back();
}
$("sheet-back").addEventListener("click", () => closeSheet());
function shRow(tag, name, dim) {
  const r = el(tag, "sh-row"); if (tag === "button") r.type = "button";
  const m = el("span", "sh-main"); m.appendChild(el("span", "sh-name", name));
  if (dim) m.appendChild(el("span", "sh-dim", dim));
  r.appendChild(m); return r;
}
function kv(body, k, v) { if (v == null || v === "") return; const r = el("div", "sh-kv"); r.append(el("span", null, k), el("span", null, String(v))); body.appendChild(r); }

// ── model / effort ──
// Claude aliases → the label each row shows: the version the alias names today. This table must
// follow claude's own aliases (`/model <alias>`). The first three are the Anthropic group's rows,
// Haiku sits behind its "More models"; no [1m] variants are offered. Every claude model takes the
// same effort levels.
const MODELS = [
  { alias: "fable", label: "Fable 5.2", family: "fable" }, { alias: "opus", label: "Opus 5.6", family: "opus" },
  { alias: "sonnet", label: "Sonnet 5.6", family: "sonnet" }, { alias: "haiku", label: "Haiku 5.5", family: "haiku" },
];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const EFF = { low: "Low", medium: "Med", high: "High", xhigh: "XHigh", max: "Max", ultra: "Ultra", persist: "Persist" };
const SWITCH_BLOCKS = new Set(["Model unavailable", "Usage limit", "Context full", "Login needed"]);
const cap = (e) => (e === "xhigh" ? "XHigh" : e ? e[0].toUpperCase() + e.slice(1) : "");
// A recorded model id (claude-opus-5-5, with a date or [1m] suffix or not) → "Opus 5.5"; family null when it is no such id.
function idLabel(m) {
  const x = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[1m\])?$/i.exec(m || "");
  return x ? { family: x[1].toLowerCase(), label: `${cap(x[1].toLowerCase())} ${x[2]}${x[3] ? `.${x[3]}` : ""}` } : { family: null, label: m || "" };
}
const modelLabel = (m) => idLabel(m).label;
const isModel = (cur, m) => !!cur && cur.toLowerCase().includes(m.family);
// A row's label: the current row is named from the recorded id when that id names a version of its family.
const rowLabel = (cur, m) => { const x = idLabel(cur); return isModel(cur, m) && x.family === m.family ? x.label : m.label; };
function claudeBlock(s) {
  if (!conv?.conversationId) return "No claude conversation in this agent";
  if (s.state === "working") return "Claude is working — switch once the turn is over";
  if (s.state === "blocked") return !s.dialog && SWITCH_BLOCKS.has(s.blockReason) ? "" : "Claude is waiting on a dialog — answer it first";
  return s.state === "idle" || s.state === "done" ? "" : "Claude is not at its prompt";
}
function pillText(s) {
  const be = backendOf(s), p = s.piControl;
  if (be === "shell") return "";
  if (be === "pi" && p?.connected) {
    const m = (p.models || []).find((x) => x.provider === p.model?.provider && x.id === p.model?.id);
    return [m?.name || p.model?.id, p.thinking].filter(Boolean).join(" · ");
  }
  return [modelLabel(conv?.model), cap(conv?.effort)].filter(Boolean).join(" · ");
}
let switching = null; // { agent, kind, want, at } — "Switching…" until the conversation shows it, at most 20 s
function renderPill() {
  const s = sess(openId), b = $("model"), w = switching;
  if (w && w.agent === openId && conv?.id === openId && (Date.now() - w.at > 20000 || (w.kind === "model" ? isModel(conv.model, w.want) : conv.effort === w.want))) switching = null;
  const ht = handTarget(s);
  const t = !s ? "" : ht ? handParts(ht).join(" · ") || PROG[ht.to] || ht.to : switching?.agent === openId ? "Switching…" : pillText(s);
  const be = !s ? "" : ht ? ht.to : backendOf(s), sig = `${be}\n${t}`;
  b.hidden = !t;
  if (b._sig !== sig) { b._sig = sig; b.className = `mpill be-${be}`; const lg = logo(be); b.replaceChildren(...(lg ? [lg] : []), el("span", "mpill-text", t)); }
}
// codex's own model list and config.toml's defaults (GET /api/workspace codexModels / codexDefaults),
// fetched each time the sheet opens; an answer to an older request never replaces a newer one.
let codexModels = null, codexDefaults = null, codexGen = 0, wsSeq = 0;
async function loadCodexModels() {
  const my = ++wsSeq; let d = null;
  try { d = await getJson("/api/workspace"); } catch {}
  if (my !== wsSeq) return codexModels;
  if (d) {
    codexModels = (Array.isArray(d.codexModels) ? d.codexModels : []).filter((m) => m && typeof m.id === "string" && Array.isArray(m.efforts));
    const cd = d.codexDefaults, str = (v) => (typeof v === "string" ? v : null);
    codexDefaults = cd && typeof cd === "object" ? { model: str(cd.model), effort: str(cd.effort) } : null;
  } else codexModels = codexModels || [];
  codexGen++;
  return codexModels;
}
// The sheet: four groups (Anthropic, OpenAI, Google, Pi), one open at a time —
// the agent's own vendor first. A group shows two models and "More models" (plus
// the current one when it sits behind it); its effort row follows the model
// selected (or highlighted, for a handoff). The sheet is drawn from the session
// as the polls see it: modelSheetTick redraws it when what it shows changed.
const GROUPS = [["anthropic", "Anthropic", "claude"], ["openai", "OpenAI", "codex"], ["google", "Google", ""], ["pi", "Pi", ""]];
let modelSheet = null; // { agent, open, more, hi, eff, touched }
const codexPeers = (s) => (s.handoffPeers || []).filter((p) => p && p.backend === "codex");
// codex's effort for a model: the peer's stored one for it, else config.toml's, else the model's default
function codexEffort(m, s) {
  const ok = (e) => typeof e === "string" && m.efforts.includes(e);
  const peer = codexPeers(s).find((p) => p.model === m.id && ok(p.effort));
  if (peer) return peer.effort;
  if (ok(codexDefaults?.effort)) return codexDefaults.effort;
  return ok(m.defaultEffort) ? m.defaultEffort : m.efforts[0] || null;
}
// the codex model highlighted before a tap: a stopped peer's, else config.toml's (when listed)
function codexInitial(s, ms) {
  const listed = (id) => typeof id === "string" && ms.some((m) => m.id === id);
  const peer = codexPeers(s).find((p) => !p.running && listed(p.model));
  return peer ? peer.model : listed(codexDefaults?.model) ? codexDefaults.model : null;
}
function modelSheetSig() {
  const st = modelSheet, s = st && sess(st.agent);
  if (!s) return "";
  const c = conv?.id === st.agent ? conv : null;
  return JSON.stringify([backendOf(s), s.state, s.blockReason, !!s.dialog, s.handoffTo, codexPeers(s).map((p) => [p.id, !!p.running, p.model, p.effort]),
    s.piControl, c && [c.conversationId, c.model, c.effort], codexGen, codexDefaults, store.get(handKey(s.id))]);
}
function modelSheetTick() {
  const st = modelSheet;
  if (!st || !sheetOpen || $("sheet-body")._owner !== st) return;
  if (!sess(st.agent)) { closeSheet(); return; }
  const sig = modelSheetSig();
  if (sig === st.sig) return;
  const sh = $("sheet"), top = sh.scrollTop, seg = sh.querySelector(".sh-effort"), left = seg ? seg.scrollLeft : 0;
  drawModelSheet();
  sh.scrollTop = top; const seg2 = sh.querySelector(".sh-effort"); if (seg2) seg2.scrollLeft = left;
}
function drawModelSheet() {
  const st = modelSheet, s = sess(st.agent); if (!s) return;
  const be = backendOf(s), to = Array.isArray(s.handoffTo) ? s.handoffTo : [], cv = conv?.id === st.agent ? conv : null;
  st.sig = modelSheetSig();
  const draw = () => drawModelSheet();
  const dimLine = (box, t) => box.appendChild(el("p", "sh-note", t));
  const row = (box, name, on, go, disabled, dim) => {
    const r = shRow("button", name, dim); if (on) r.appendChild(el("span", "sh-check", "✓"));
    r.disabled = !!disabled; r.addEventListener("click", go); box.appendChild(r); return r;
  };
  const list = (box, items, render, isCur, n = 2) => {
    const shown = st.more ? items : items.slice(0, n), ci = items.findIndex(isCur);
    if (!st.more && ci >= n) shown.push(items[ci]);
    shown.forEach(render);
    if (items.length > n && !st.more) { const m = row(box, "More models", false, () => { st.more = true; draw(); }); m.classList.add("sh-more"); m.appendChild(el("span", "sh-chev", "›")); }
  };
  const effRow = (box, levels, cur, go, disabled) => {
    if (!levels.length) return;
    const seg = el("div", "seg sh-effort");
    for (const e of levels) {
      const bt = el("button", e === cur ? "on" : "", EFF[e] || cap(e)); bt.type = "button"; bt.disabled = !!disabled; bt.dataset.e = e;
      bt.addEventListener("click", () => go(e)); seg.appendChild(bt);
    }
    box.append(el("div", "sh-label", "Effort"), seg);
  };
  // across vendors a pick sends nothing: it is the target of the next message
  const ht = handTarget(s);
  const pick = (t) => { setHand(s.id, t); closeSheet(); };
  const notice = (box, prog) => dimLine(box, `Switches this agent to ${prog} with your next message. A handoff carries the context over and takes a while.`);
  const hand = (box, t, name) => row(box, name, !!ht && ht.to === t.to && !ht.model && ht.label === t.label, () => pick(t));
  // the agent's own vendor while a target is set: a pick only drops the target
  const own = (go) => (ht ? () => { setHand(s.id, null); closeSheet(); } : go);
  function anthropic(box) {
    if (be !== "claude") {
      if (to.includes("claude")) { notice(box, "Claude"); hand(box, { to: "claude" }, "Claude"); } else dimLine(box, "Not offered for this agent");
      return;
    }
    const why = ht ? "" : claudeBlock(s); if (why) dimLine(box, why);
    const on = (m) => !ht && isModel(cv?.model, m);
    list(box, MODELS, (m) => row(box, rowLabel(cv?.model, m), on(m), own(() => { closeSheet(); claudeSwitch(s.id, "model", m); }), why), (m) => isModel(cv?.model, m), 3);
    effRow(box, EFFORTS, ht ? null : cv?.effort, (e) => own(() => { closeSheet(); claudeSwitch(s.id, "effort", e); })(), why);
  }
  function openai(box) {
    if (be === "codex") {
      const cur = el("div", "sh-row sh-cur"); cur.appendChild(el("span", "sh-name", pillText(s) || "Model not known yet")); box.appendChild(cur);
      dimLine(box, "Switch in its terminal"); return;
    }
    if (!to.includes("codex")) { dimLine(box, "Not offered for this agent"); return; }
    notice(box, "Codex");
    // codex takes its model at launch: a running codex peer is handed to as it is.
    const live = codexPeers(s).find((p) => p.running);
    const ms = codexModels;
    if (!ms) { dimLine(box, "Loading…"); return; }
    if (live) {
      const m = ms.find((x) => x.id === live.model), label = [m?.label || live.model || "current", live.effort && (EFF[live.effort] || cap(live.effort))].filter(Boolean).join(" · ");
      hand(box, { to: "codex", label }, `Codex · ${label}`); return;
    }
    if (!ms.length) { dimLine(box, "Codex model list unavailable"); hand(box, { to: "codex" }, "Codex"); return; }
    if (!st.touched) { st.hi = codexInitial(s, ms); st.eff = null; }
    list(box, ms, (m) => row(box, m.label || m.id, st.hi === m.id, () => { st.touched = true; if (st.hi !== m.id) { st.hi = m.id; st.eff = null; } draw(); }), (m) => m.id === st.hi);
    const m = ms.find((x) => x.id === st.hi); if (!m) return;
    if (!m.efforts.includes(st.eff)) st.eff = codexEffort(m, s);
    effRow(box, m.efforts, st.eff, (e) => { st.touched = true; st.eff = e; draw(); });
    const go = el("button", "sh-btn primary sh-go", ["Use " + (m.label || m.id), st.eff && (EFF[st.eff] || cap(st.eff))].filter(Boolean).join(" · ")); go.type = "button";
    go.addEventListener("click", () => {
      // checked again against the list as it is now
      const mm = (codexModels || []).find((x) => x.id === m.id) || m;
      const eff = mm.efforts.includes(st.eff) ? st.eff : codexEffort(mm, s);
      pick({ to: "codex", model: mm.id, label: mm.label || mm.id, ...(eff ? { effort: eff } : {}) });
    });
    box.appendChild(go);
  }
  function pi(box) {
    const p = s.piControl;
    if (!p?.connected) { dimLine(box, "Hadron's Pi extension is not connected — switch in Pi's terminal"); return; }
    const models = p.models || [], label = (m) => m.name || m.id;
    const n = new Map(); for (const m of models) n.set(label(m), (n.get(label(m)) || 0) + 1);
    const isCur = (m) => m.provider === p.model?.provider && m.id === p.model?.id;
    list(box, models, (m) => row(box, label(m), isCur(m), () => { closeSheet(); piSwitch(s.id, { model: { provider: m.provider, id: m.id } }); }, false, n.get(label(m)) > 1 ? m.provider : ""), isCur);
    effRow(box, p.levels || [], p.thinking, (l) => { closeSheet(); piSwitch(s.id, { thinking: l }); });
  }
  openSheet("Model", (body) => {
    body._owner = st;
    for (const [g, name, lg] of GROUPS) {
      const open = st.open === g, h = el("button", "sh-ghead"), mark = lg && logo(lg);
      h.type = "button"; h.dataset.g = g;
      // Google, and Pi unless this agent runs Pi: a dimmed placeholder header that does nothing
      if (g === "google" || (g === "pi" && be !== "pi")) {
        h.classList.add("sh-off"); h.setAttribute("aria-disabled", "true");
        h.append(...(mark ? [mark] : []), el("span", "sh-gname", name)); body.appendChild(h); continue;
      }
      h.setAttribute("aria-expanded", String(open));
      h.append(...(mark ? [mark] : []), el("span", "sh-gname", name), el("span", "sh-chev", "›"));
      h.addEventListener("click", () => { st.open = open ? null : g; st.more = false; st.hi = st.eff = null; st.touched = false; draw(); });
      body.appendChild(h);
      if (!open) continue;
      const box = el("div", "sh-gbody"); box.dataset.g = g; body.appendChild(box);
      ({ anthropic, openai, pi })[g](box);
    }
  });
}
$("model").addEventListener("click", () => {
  const s = sess(openId); if (!s) return;
  const be = backendOf(s), to = Array.isArray(s.handoffTo) ? s.handoffTo : [];
  const ht = handTarget(s), open = ht ? (ht.to === "codex" ? "openai" : "anthropic") : be === "codex" ? "openai" : be === "pi" ? "pi" : "anthropic";
  modelSheet = { agent: s.id, open, more: false, hi: ht?.model || null, eff: ht?.model ? ht.effort || null : null, touched: !!ht?.model };
  drawModelSheet();
  if (be !== "codex" && to.includes("codex")) loadCodexModels().then(modelSheetTick);
});
// "Continued from <vendor>" above the conversation of an agent handed to:
// a tap opens the agent it came from (Back returns).
function renderFrom(s) {
  const b = $("from"), h = s?.handoff, src = h?.dir === "in" && typeof h.peer === "string" ? sess(h.peer) : null;
  const err = $("hand-err"), msg = h?.dir === "in" && typeof h.error === "string" && h.error ? `Handoff not delivered — ${h.error}` : "";
  err.hidden = !msg; if (err.textContent !== msg) err.textContent = msg;
  b.hidden = !src;
  if (!src) return;
  const be = backendOf(src), sig = `${src.id}\n${be}`;
  if (b._sig === sig) return;
  b._sig = sig; b.dataset.id = src.id;
  const lg = logo(be);
  b.replaceChildren(el("span", "from-rule"), ...(lg ? [lg] : []), el("span", "from-text", `Continued from ${PROG[be] || src.name || src.id}`), el("span", "from-rule"));
}
$("from").addEventListener("click", () => { const id = $("from").dataset.id; if (id) openConv(id, true); });
async function claudeSwitch(agent, kind, v) {
  switching = { agent, kind, want: v, at: Date.now() }; renderPill();
  let r = null;
  try { r = await api(`/api/sessions/${enc(agent)}/message`, { method: "POST", body: { text: kind === "model" ? `/model ${v.alias}` : `/effort ${v}`, requestId: newId(), when: "idle", deviceId }, timeout: 20000 }); } catch {}
  if (!r?.ok) { if (switching?.agent === agent) switching = null; toast(r?.data?.error || (r ? `Not sent (HTTP ${r.status})` : "No answer from the server")); }
  renderPill(); refreshNow();
}
async function piSwitch(agent, body) {
  let r = null;
  try { r = await api(`/api/sessions/${enc(agent)}/pi/setting`, { method: "POST", body }); } catch {}
  if (!r?.ok) toast(r?.data?.error || (r ? `Not switched (HTTP ${r.status})` : "No answer from the server"));
  refreshNow();
}

// ── context ring + Usage sheet (quota fetched when the sheet opens; nothing periodic) ──
function renderRing(s) {
  const c = s?.context, b = $("ctx");
  b.hidden = typeof c?.pct !== "number"; if (b.hidden) return;
  b.style.setProperty("--p", Math.max(0, Math.min(100, c.pct)));
  b.className = `ring ${c.level === "hot" || c.level === "warn" ? c.level : ""}`;
  b.firstElementChild.textContent = Math.round(c.pct);
}
const kfmt = (n) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
function resetText(v) {
  const ms = typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : Date.parse(v || "");
  if (!ms) return "";
  const d = new Date(ms), hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  return `resets ${d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { weekday: "short" })} ${hm}`}`;
}
function quotaRow(box, w) {
  const r = el("div", "qrow"), line = el("div", "qline");
  line.append(el("span", null, w.label || w.key || ""), el("span", "sh-dim", [`${Math.round(w.usedPct)}%`, resetText(w.resetsAt)].filter(Boolean).join(" · ")));
  const lvl = w.level ? (w.level === "ok" ? "" : w.level) : w.usedPct >= 80 ? "bad" : w.usedPct >= 50 ? "warn" : "";
  const bar = el("div", `qbar ${lvl}`), fill = el("span"); fill.style.width = `${Math.max(0, Math.min(100, w.usedPct))}%`; bar.appendChild(fill);
  r.append(line, bar); if (w.detail) r.appendChild(el("div", "sh-dim", w.detail));
  box.appendChild(r);
}
$("ctx").addEventListener("click", () => openSheet("Usage", (body) => {
  const c = sess(openId)?.context;
  body.appendChild(el("div", "sh-label", "Context"));
  body.appendChild(el("div", "qrow", c ? `${Math.round(c.pct)}% used${c.tokens && c.window ? ` · ${kfmt(c.tokens)} of ${kfmt(c.window)} tokens` : ""}` : "Not known"));
  const q = el("div"); q.appendChild(el("p", "sh-note", "Loading…")); body.appendChild(q);
  const gen = sheetGen, show = (d) => {
    if (gen !== sheetGen) return;
    q.replaceChildren();
    if (!d.ok || !d.data) { q.appendChild(el("p", "sh-err", `Couldn't load usage — ${d.data?.error || (d.status && !d.lost ? `HTTP ${d.status}` : "no answer from the server")}`)); return; }
    d = d.data;
    for (const [label, ws] of [["Claude", d.claude?.windows], ["Codex", d.codex?.windows], ...(d.sources || []).map((x) => [x.label || x.name, x.windows])]) {
      const shown = (ws || []).filter((w) => typeof w.usedPct === "number");
      if (!shown.length) continue;
      q.appendChild(el("div", "sh-label", label)); for (const w of shown) quotaRow(q, w);
    }
    for (const p of d.sourceProblems || []) q.appendChild(el("p", "sh-note", `${p.label || p.name}: ${p.stale ? "stale" : p.error || "unreadable"}`));
    if (!q.childNodes.length) q.appendChild(el("p", "sh-note", "No quota sources"));
  };
  api("/api/quota").then(show, () => show({}));
}));

// ── Files sheet: pinned files + files this session changed; a tap downloads (the cookie covers the GET) ──
$("files").addEventListener("click", () => {
  const s = sess(openId);
  openSheet("Files", (body) => {
    const done = new Set();
    for (const [label, paths] of [["Pinned", (s?.artifacts || []).filter((a) => a.type === "file").map((a) => a.value)], ["Changed", (s?.files?.changed || []).map((f) => f.path)]]) {
      const list = paths.filter((p) => typeof p === "string" && p && !done.has(p) && done.add(p));
      if (!list.length) continue;
      body.appendChild(el("div", "sh-label", label));
      for (const p of list) {
        const name = p.split("/").pop() || p, a = shRow("a", name, p);
        a.href = `/api/file?path=${enc(p)}`; a.setAttribute("download", name);
        body.appendChild(a);
      }
    }
    if (!done.size) body.appendChild(el("p", "sh-note", "No files yet"));
  });
});

// ── ⋮ menu: Session details, Pin / Unpin ──
$("more").addEventListener("click", () => {
  const s = sess(openId); if (!s) return;
  openSheet(s.name || s.id, (body) => {
    const item = (name, go) => { const r = shRow("button", name); r.addEventListener("click", go); body.appendChild(r); };
    item("Session details", detailsSheet);
    item(s.pinned ? "Unpin" : "Pin", () => { closeSheet(); togglePin(s.id); });
  });
});
function detailsSheet() {
  const s = sess(openId); if (!s) return;
  openSheet("Session details", (b) => {
    kv(b, "State", stateOf(s).label || s.state); kv(b, "Folder", s.cwd);
    kv(b, "Goal", s.checkpoint?.goal); kv(b, "Next", s.checkpoint?.next); kv(b, "Group", s.group);
    const n = s.substatus?.count || 0, q = (s.outbox || []).filter((e) => e.state === "queued").length, plural = (k, w) => `${k} ${w}${k > 1 ? "s" : ""}`;
    if (n && s.substatus.type === "shell") b.appendChild(shRow("div", plural(n, "background shell")));
    if (n && s.substatus.type === "agents") b.appendChild(shRow("div", plural(n, "background agent")));
    if (q) b.appendChild(shRow("div", plural(q, "queued message")));
  });
}
async function togglePin(id) {
  const s = sess(id); if (!s) return;
  const want = !s.pinned;
  let r = null; try { r = await api(`/api/sessions/${enc(id)}`, { method: "PATCH", body: { pinned: want } }); } catch {}
  if (r?.ok) { s.pinned = want; renderList(); toast(want ? "Pinned" : "Unpinned"); } else toast(r?.data?.error || "Not changed");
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
    renderChips();
  }
  $("list-screen").hidden = true; $("conv-screen").hidden = false;
  if (fresh) { autosize(); refreshOutbox(id); } // measured once the screen is shown
  renderHandChip(); renderChrome(); renderItems(); renderPending(); renderCard();
  refreshNow();
}
function showList() {
  closeSheet(true);
  openId = null; conv = null; health.c = 0; renderOffline();
  $("items").replaceChildren(); $("pending").replaceChildren(); pendNodes.clear();
  const card = $("card"); card.replaceChildren(); card.hidden = true; card._sig = ""; cardSt = null; card.parentElement.classList.remove("noting");
  $("conv-screen").hidden = true; $("list-screen").hidden = false;
  renderList(); refreshNow();
}
function route() { if (sheetOpen && !history.state?.sheet) { closeSheet(true); return; } const id = decodeURIComponent(location.hash.slice(1)); if (id) openConv(id, false); else showList(); }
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
