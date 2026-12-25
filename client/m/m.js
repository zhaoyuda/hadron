// ═══ HADRON ON A PHONE ═══ (/m — client/m/index.html)
// Two screens: the agent list and one agent's conversation. The conversation is
// the dashboard's own chat engine (chat.js: transcript reader, outbox composer,
// permission cards), restyled in m.css. This file is the thin shell around it:
// it supplies the globals chat.js reads at call time (sessions, esc, timeAgo,
// contextLine, switchTab, handOff, saveUIState, copyTextToClipboard), polls
// /api/sessions, routes with the History API (/m#<agentId>, Android back goes
// conversation → list) and acks attention after a dwell on the conversation.
// Classic script, loaded after chat.js: its top-level `let`s are the globals
// chat.js and perf.js look up (activeSessionId, activeTab, sessions).

// ── auth: same as app.js — the server injected the token into this page ──
const HADRON_TOKEN = window.HADRON_TOKEN || "";
(function patchFetch() {
  const origFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    try {
      const url = typeof input === "string" ? input : input.url;
      const isApi = url && (url.startsWith("/api/") || url.startsWith(`${location.origin}/api/`));
      if (isApi && HADRON_TOKEN) {
        const headers = new Headers(init.headers || (typeof input !== "string" ? input.headers : undefined) || {});
        headers.set("x-hadron-token", HADRON_TOKEN);
        init = { ...init, headers };
      }
    } catch {}
    return origFetch(input, init);
  };
})();
function wsTokenParam() { return HADRON_TOKEN ? `&token=${encodeURIComponent(HADRON_TOKEN)}` : ""; }

// ── globals chat.js / perf.js / markdown.js read ──
let sessions = [];
let activeSessionId = null;
let activeTab = null;       // perf.js view(): "chat" while a conversation is open, else "other"
const layoutMode = "tabs";
let wsRoot = null;
chatEnterNewline = true;    // chat.js: Enter is a newline on the phone, the send button sends

function esc(str) {
  if (!str) return "";
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function timeAgo(iso) {
  if (!iso) return "";
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return "";
  const m = Math.floor(ms / 60000);
  if (m < 1) return "now";
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  if (h < 48) return h + "h";
  return Math.floor(h / 24) + "d";
}
function contextLine(s) {
  const c = s.context;
  if (!c || !Number.isFinite(c.pct)) return "";
  const k = (n) => `${Math.round(n / 1000)}k`;
  const detail = c.source === "pane" ? "claude's own meter" : Number.isFinite(c.tokens) && c.window ? `${k(c.tokens)} of ${k(c.window)}, from the transcript` : "from the transcript";
  return `context ${Math.round(c.pct)}% used (${detail})`;
}
// Copy buttons are hidden on the phone (m.css); kept for the engine's contract.
function copyTextToClipboard(text) { return navigator.clipboard.writeText(text); }
// The engine's "Open Primary" (a dialog it cannot read, a block with no card)
// is the terminal — on the phone that is the desktop view of this agent.
// Files and the Changes view are not part of the phone page.
function switchTab(tab) { if (tab === "terminal") openDesktop(); }
function showCenterMessage(msg) { toast(msg); }
const M_STATE_KEY = "hadron-m-state";
function saveUIState() {
  try { localStorage.setItem(M_STATE_KEY, JSON.stringify({ chatDensity })); } catch {}
}
try { const st = JSON.parse(localStorage.getItem(M_STATE_KEY) || "{}"); if (CHAT_DENSITIES.includes(st.chatDensity)) chatDensity = st.chatDensity; } catch {}

const HANDOFF_LABEL = { claude: "Claude", cursor: "Cursor", codex: "Codex" };
const HANDOFF_PROGRAM = { claude: "claude", cursor: "cursor-agent", codex: "codex" };
async function handOff(sessionId, to) {
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/handoff`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) { toast(`Handoff not done — ${out.error || `HTTP ${res.status}`}`); return; }
    toast(`Handed to ${out.peer.name} — it goes in once ${HANDOFF_PROGRAM[to] || to} is at its prompt`);
    await fetchSessions();
    openAgent(out.peer.id, { replace: true });
  } catch (e) { toast(`Handoff not done — ${e.message}`); }
}

// ── small helpers ──
const $ = (id) => document.getElementById(id);
const STALE_MS = 3 * 86400e3;   // the dashboard's default fold (View → Fold Stale After 3 days)
const ACK_DWELL_MS = 1000;
const unacked = (s) => (s.attentionRev || 0) > (s.ackRev || 0);
function needsMe(s) {
  if (!unacked(s)) return false;
  const t = s.attentionAt ? Date.parse(s.attentionAt) : NaN;
  return !Number.isFinite(t) || Date.now() - t <= STALE_MS;
}
function lastTouchedAt(s) {
  const ts = [s.transcript?.lastActivityAt, s.attentionAt, s.ackAt].map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
  return ts.length ? Math.max(...ts) : NaN;
}
function folded(s) {
  if (s.pinned || needsMe(s)) return false;
  if (s.parked) return true;
  if (s.state === "working") return false;
  const t = lastTouchedAt(s);
  return Number.isFinite(t) && Date.now() - t > STALE_MS;
}
function firstLine(text, max = 140) {
  const line = String(text || "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
// Which program the agent runs, for its mark: the wire's backend (cursor / codex /
// pi), claude for a claude-kind launcher (handoffFrom), else a plain shell.
function backendOf(s) {
  if (s.backend === "cursor" || s.backend === "codex" || s.backend === "pi") return s.backend;
  return s.handoffFrom === "claude" ? "claude" : "shell";
}
const BACKEND_MARK = { claude: "C", codex: "X", cursor: "R", pi: "π", shell: "$" };
const BACKEND_NAME = { claude: "Claude", codex: "Codex", cursor: "Cursor", pi: "Pi", shell: "Shell" };
function stateWord(s) {
  if (s.state === "blocked") return s.blockReason || "Needs input";
  if (s.state === "working") return "Working";
  if (s.state === "done") return "Done";
  return s.state === "idle" ? "Idle" : s.state || "";
}
function rowLine(s) {
  if (s.state === "blocked") return s.blockReason || "Needs input";
  const c = s.checkpoint;
  if (c && c.blocked) return `⚠ ${c.blocked}`;
  const reply = s.transcript?.lastReply?.text;
  if (reply) return firstLine(reply);
  if (c && c.next) return `→ ${c.next}`;
  if (c && c.goal) return c.goal;
  return "";
}
function activityLine(s) {
  const sub = s.substatus;
  if (!sub) return "";
  const n = Number(sub.count) || 1;
  if (sub.type === "shell") return n > 1 ? `${n} background shells` : "1 background shell";
  if (sub.type === "agents") return n > 1 ? `${n} running tasks` : "1 running task";
  return "";
}
let toastTimer = null;
function toast(msg) {
  const t = $("m-toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4000);
}
function ringSvg(pct, size, stroke) {
  const r = (size - stroke) / 2, len = 2 * Math.PI * r, c = size / 2;
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle cx="${c}" cy="${c}" r="${r}" class="m-ring-bg" stroke-width="${stroke}"/><circle cx="${c}" cy="${c}" r="${r}" class="m-ring-fg" stroke-width="${stroke}" stroke-dasharray="${(len * pct / 100).toFixed(2)} ${len.toFixed(2)}" transform="rotate(-90 ${c} ${c})"/></svg>`;
}
function openDesktop() {
  // The dashboard restores the agent it last showed (ui-sync.js restoreUIState):
  // name this one, then leave for it in the same tab.
  if (activeSessionId) {
    try {
      const st = JSON.parse(localStorage.getItem("hadron-ui-state") || "{}");
      st.activeSessionId = activeSessionId;
      localStorage.setItem("hadron-ui-state", JSON.stringify(st));
      sessionStorage.setItem("hadron-active-session", activeSessionId);
    } catch {}
  }
  location.href = "/";
}

// ── sessions poll ──
const LIST_CACHE_KEY = "hadron-m-list";
let sessionsOk = false, sessionsFail = 0, pollTimer = null;
const pendingAcks = new Map();
async function fetchSessions() {
  if (typeof perfMark === "function") perfMark("sessions poll");
  try {
    const res = await fetch("/api/sessions");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    for (const s of list) { const rev = pendingAcks.get(s.id); if (rev && (s.ackRev || 0) < rev) s.ackRev = rev; else if (rev) pendingAcks.delete(s.id); }
    sessions = list;
    sessionsOk = true; sessionsFail = 0;
    saveListCache();
  } catch {
    sessionsFail++;
  }
  render();
}
function schedulePoll() {
  clearTimeout(pollTimer);
  // The conversation reads the pane's state off this list every second (chat.js
  // live line, stop button, permission card); the list itself needs less.
  const ms = document.hidden ? 15000 : activeSessionId ? 1500 : 3000;
  pollTimer = setTimeout(async () => { await fetchSessions(); schedulePoll(); }, ms);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { fetchSessions(); schedulePoll(); } });

// The last list, for a first paint before the network answers: only what the
// list shows (the first line of the last reply, never the transcript).
function saveListCache() {
  try {
    const slim = sessions.map((s) => ({
      id: s.id, name: s.name, group: s.group, state: s.state, blockReason: s.blockReason,
      attentionRev: s.attentionRev, ackRev: s.ackRev, attentionAt: s.attentionAt, ackAt: s.ackAt,
      parked: s.parked, pinned: s.pinned, backend: s.backend, handoffFrom: s.handoffFrom,
      context: s.context && Number.isFinite(s.context.pct) ? { pct: s.context.pct, level: s.context.level } : undefined,
      transcript: s.transcript ? { lastActivityAt: s.transcript.lastActivityAt, title: s.transcript.title, lastReply: s.transcript.lastReply ? { text: firstLine(s.transcript.lastReply.text) } : undefined } : undefined,
      checkpoint: s.checkpoint ? { next: s.checkpoint.next, blocked: s.checkpoint.blocked, goal: s.checkpoint.goal } : undefined,
    }));
    localStorage.setItem(LIST_CACHE_KEY, JSON.stringify({ at: Date.now(), sessions: slim }));
  } catch {}
}
function loadListCache() {
  try { const c = JSON.parse(localStorage.getItem(LIST_CACHE_KEY) || "null"); if (c && Array.isArray(c.sessions)) return c.sessions; } catch {}
  return null;
}

// ── quota ──
let quota = null;
async function pollQuota() {
  try { const r = await fetch("/api/quota"); quota = r.ok ? await r.json() : quota; } catch {}
  renderQuota();
}
function quotaCls(w) {
  if (w.level === "bad") return "q-hot";
  if (w.level === "warn") return "q-warn";
  return w.usedPct >= 80 ? "q-hot" : w.usedPct >= 50 ? "q-warn" : "";
}
function renderQuota() {
  const el = $("m-quota");
  const extra = quota && Array.isArray(quota.sources) ? quota.sources.filter((v) => v && typeof v.label === "string") : [];
  const known = [["Claude", quota && quota.claude], ["Codex", quota && quota.codex], ...extra.map((v) => [v.label, v])]
    .filter(([, v]) => v && Array.isArray(v.windows) && v.windows.length);
  el.hidden = !known.length;
  el.innerHTML = known.map(([name, v]) => `<span class="m-q"><span class="m-q-name">${esc(name)}</span>${v.windows.map((w) => `<span class="m-q-win ${quotaCls(w)}">${esc(w.label)} ${esc(String(w.usedPct))}%</span>`).join("")}</span>`).join("");
}

// ── list screen ──
let staleOpen = false, listFilter = "";
function listSections(all) {
  const q = listFilter.trim().toLowerCase();
  const list = q ? all.filter((s) => `${s.name || ""} ${s.id}`.toLowerCase().includes(q)) : all;
  const byRecent = (a, b) => {
    const ta = lastTouchedAt(a), tb = lastTouchedAt(b);
    if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : 1;
    return (tb || 0) - (ta || 0) || String(a.name).localeCompare(String(b.name));
  };
  const needs = [], working = [], rest = [], stale = [];
  for (const s of list) {
    if (needsMe(s)) needs.push(s);
    else if (!q && folded(s)) stale.push(s);
    else if (s.state === "working") working.push(s);
    else rest.push(s);
  }
  // Needs you: blocked before done, then the newest raise first.
  needs.sort((a, b) => (a.state === "blocked") !== (b.state === "blocked") ? (a.state === "blocked" ? -1 : 1) : byRecent(a, b));
  working.sort(byRecent); rest.sort(byRecent); stale.sort(byRecent);
  return { needs, working, rest, stale };
}
function rowHtml(s) {
  const be = backendOf(s);
  const need = needsMe(s);
  const ctx = s.context && Number.isFinite(s.context.pct) ? `<span class="m-row-ctx${s.context.level === "hot" ? " hot" : s.context.level === "warn" ? " warn" : ""}">${Math.round(s.context.pct)}%</span>` : "";
  const age = timeAgo(Number.isFinite(lastTouchedAt(s)) ? new Date(lastTouchedAt(s)).toISOString() : null);
  const line = rowLine(s);
  return `<button class="m-row st-${esc(s.state || "idle")}${need ? " need" : ""}${s.parked ? " parked" : ""}" data-sid="${esc(s.id)}" type="button">
    <span class="m-mark m-mark-${be}" title="${esc(BACKEND_NAME[be])}">${BACKEND_MARK[be]}</span>
    <span class="m-row-main">
      <span class="m-row-top"><span class="m-name">${esc(s.name || s.id)}</span>${s.group ? `<span class="m-group">${esc(s.group)}</span>` : ""}<span class="m-row-gap"></span>${ctx}<span class="m-age">${esc(age)}</span></span>
      <span class="m-row-line"><span class="m-dot"></span><span class="m-state">${esc(stateWord(s))}</span>${line && s.state !== "blocked" ? `<span class="m-sep">·</span><span class="m-text">${esc(line)}</span>` : ""}</span>
    </span>
  </button>`;
}
let listSig = "";
function renderList() {
  if (typeof perfMark === "function") perfMark("deck render");
  const { needs, working, rest, stale } = listSections(sessions);
  const sec = (label, items) => (items.length ? `<div class="m-sec">${label}</div>${items.map(rowHtml).join("")}` : "");
  let html = sec("Needs you", needs) + sec("Working", working) + sec(needs.length || working.length ? "Recent" : "", rest);
  if (stale.length) {
    const parked = stale.filter((s) => s.parked).length;
    html += `<button class="m-fold" type="button" aria-expanded="${staleOpen}">${stale.length} quiet${parked ? ` · ${parked} parked` : ""}<span class="m-fold-car">${staleOpen ? "▾" : "›"}</span></button>`;
    if (staleOpen) html += `<div class="m-stale">${stale.map(rowHtml).join("")}</div>`;
  }
  if (!html) html = `<div class="m-empty">${listFilter ? "No agent matches." : sessionsOk ? "No agents yet." : "Loading…"}</div>`;
  // Unchanged picture: leave the DOM alone (a press in progress keeps its :active).
  const ages = Math.floor(Date.now() / 30000);
  const sig = html.length + ":" + html.slice(0, 64) + ":" + ages;
  if (sig === listSig && $("m-rows").innerHTML.length) { if ($("m-rows").innerHTML === html) return; }
  listSig = sig;
  $("m-rows").innerHTML = html;
  const off = $("m-offline");
  off.hidden = sessionsFail < 2;
  off.textContent = "Server not answering — showing the last picture.";
}
$("m-rows").addEventListener("click", (e) => {
  const fold = e.target.closest(".m-fold");
  if (fold) { staleOpen = !staleOpen; listSig = ""; renderList(); return; }
  const row = e.target.closest(".m-row");
  if (row) openAgent(row.dataset.sid);
});
$("m-search").addEventListener("input", (e) => { listFilter = e.target.value; listSig = ""; renderList(); });

// ── conversation screen ──
let convSid = null, convSig = "";
const panel = $("m-panel");
function renderConvHeader() {
  const s = sessions.find((x) => x.id === convSid);
  if (!s) return;
  $("m-title").textContent = s.name || s.id;
  const be = backendOf(s);
  const sub = [BACKEND_NAME[be], s.state === "blocked" ? s.blockReason || "Needs input" : s.state === "working" ? "working" : ""].filter(Boolean).join(" · ");
  $("m-sub").textContent = sub;
  const ring = $("m-ring"), c = s.context;
  if (c && Number.isFinite(c.pct)) {
    const pct = Math.max(0, Math.min(100, c.pct));
    ring.hidden = false;
    ring.className = `m-ring${c.level === "hot" ? " hot" : c.level === "warn" ? " warn" : ""}`;
    const key = `${Math.round(pct)}|${ring.className}`;
    if (ring.dataset.k !== key) { ring.dataset.k = key; ring.innerHTML = `${ringSvg(pct, 40, 3)}<span class="m-ring-n">${Math.round(pct)}</span>`; }
    ring.title = contextLine(s);
    ring.setAttribute("aria-label", contextLine(s));
  } else { ring.hidden = true; ring.dataset.k = ""; }
  // The quiet activity row: background shells / sub-agents the pane runs.
  const chat = panel.querySelector(".chat");
  if (chat) {
    let act = chat.querySelector(".m-activity");
    const text = activityLine(s);
    if (text && !act) { act = document.createElement("div"); act.className = "m-activity"; chat.insertBefore(act, chat.querySelector(".chat-outbox")); }
    if (act) { act.hidden = !text; if (act.textContent !== text) act.textContent = text; }
  }
}
function render() {
  if (convSid) {
    const s = sessions.find((x) => x.id === convSid);
    if (s && !panel.querySelector(".chat") && !panel.querySelector(".m-noconv")) mountConversation(s);
    renderConvHeader();
  }
  renderList();
}
function mountConversation(s) {
  stopChatPoll(panel);
  convSig = "";
  if (backendOf(s) === "shell") {
    panel.innerHTML = `<div class="m-noconv"><div class="m-noconv-t">No conversation</div><div class="m-noconv-s">${esc(s.name || s.id)} runs a plain shell. Its terminal is in the desktop view.</div><button class="m-btn" type="button" data-act="desktop">Open desktop view</button></div>`;
    panel.querySelector("[data-act=desktop]").addEventListener("click", openDesktop);
    return;
  }
  renderChatView(panel, s);
  decorateComposer();
}

// The composer bar: ONE chip for model + effort that opens the engine's own
// pickers as a bottom sheet (m.css turns .chat-menu into the sheet; a tab row
// at its top switches between model and effort; permission mode is a line in it).
function decorateComposer() {
  const bar = panel.querySelector(".chat-bar");
  if (!bar || bar.querySelector(".m-chip")) return;
  const pickModel = bar.querySelector(".chat-pick-model"), pickEffort = bar.querySelector(".chat-pick-effort");
  const perm = bar.querySelector(".chat-perm"), menu = bar.querySelector(".chat-menu");
  const chip = document.createElement("button");
  chip.type = "button"; chip.className = "m-chip";
  bar.insertBefore(chip, bar.firstChild);
  const strip = (b) => b.textContent.replace(/\s*▾\s*$/, "");
  const drawChip = () => {
    const t = `${strip(pickModel)} · ${strip(pickEffort)}`;
    if (chip.textContent !== t) chip.textContent = t;
    chip.classList.toggle("off", pickModel.classList.contains("chat-pick-off"));
  };
  drawChip();
  new MutationObserver(drawChip).observe(pickModel, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  new MutationObserver(drawChip).observe(pickEffort, { childList: true, characterData: true, subtree: true });
  let kind = "model";
  chip.addEventListener("click", () => { kind = "model"; pickModel.click(); });
  const decorate = () => {
    if (menu.hidden || menu.querySelector(".m-sheet-hd")) return;
    const hd = document.createElement("div");
    hd.className = "m-sheet-hd";
    const pi = sessions.find((x) => x.id === convSid)?.backend === "pi";
    hd.innerHTML = `<div class="m-grab"></div><div class="m-tabs"><button type="button" class="m-tab${kind === "model" ? " on" : ""}" data-k="model">Model</button><button type="button" class="m-tab${kind === "effort" ? " on" : ""}" data-k="effort">${pi ? "Thinking" : "Effort"}</button></div>`;
    for (const b of hd.querySelectorAll(".m-tab")) b.addEventListener("click", () => { if (b.dataset.k !== kind) { kind = b.dataset.k; (kind === "model" ? pickModel : pickEffort).click(); } });
    menu.prepend(hd);
    if (perm.textContent) { const p = document.createElement("div"); p.className = "m-sheet-perm"; p.textContent = `Permission mode: ${perm.textContent}`; menu.append(p); }
  };
  new MutationObserver(() => { decorate(); document.body.classList.toggle("m-sheet-open", !menu.hidden); }).observe(menu, { childList: true, attributes: true, attributeFilter: ["hidden"] });
  // The sheet's backdrop is its own ::before (the sheet lives inside the conversation
  // screen, under the page-level scrim): a tap above the sheet closes it through the
  // picker that opened it — chat.js's openMenu toggles on the same kind.
  menu.addEventListener("click", (e) => {
    if (e.target !== menu || e.clientY >= menu.getBoundingClientRect().top) return;
    (kind === "model" ? pickModel : pickEffort).click();
  });
}

// ── ⋮ menu ──
function openMore() {
  const s = sessions.find((x) => x.id === convSid);
  if (!s) return;
  const pop = $("m-pop");
  const from = s.handoffFrom;
  const tos = from && Array.isArray(s.handoffTo) ? s.handoffTo.filter((t) => t !== from && HANDOFF_LABEL[t]) : [];
  const busy = s.state === "working";
  let html = tos.map((to) => `<button class="m-pop-row" type="button" data-act="handoff" data-to="${esc(to)}"${busy ? " disabled" : ""}>Continue in ${HANDOFF_LABEL[to]}${busy ? `<span class="m-pop-dim">after this turn</span>` : ""}</button>`).join("");
  if (backendOf(s) !== "shell") html += `<div class="m-pop-row m-pop-dens"><span>Detail</span><span class="m-seg">${CHAT_DENSITIES.map((d) => `<button type="button" class="m-seg-b${d === chatDensity ? " on" : ""}" data-d="${d}">${CHAT_DENSITY_LABEL[d]}</button>`).join("")}</span></div>`;
  html += `<button class="m-pop-row" type="button" data-act="desktop">Open desktop view</button>`;
  pop.innerHTML = html;
  pop.hidden = false; $("m-scrim").hidden = false;
  document.body.classList.add("m-pop-open");
}
function closeMore() {
  const pop = $("m-pop");
  if (pop.hidden) return;
  pop.hidden = true; pop.innerHTML = "";
  document.body.classList.remove("m-pop-open");
  $("m-scrim").hidden = true;
}
$("m-more").addEventListener("click", () => ($("m-pop").hidden ? openMore() : closeMore()));
$("m-pop").addEventListener("click", async (e) => {
  const seg = e.target.closest(".m-seg-b");
  if (seg) {
    const d = panel.querySelector(`.chat-dens[data-d="${seg.dataset.d}"]`);
    if (d) d.click();
    for (const b of $("m-pop").querySelectorAll(".m-seg-b")) b.classList.toggle("on", b.dataset.d === chatDensity);
    return;
  }
  const row = e.target.closest(".m-pop-row[data-act]");
  if (!row || row.disabled) return;
  if (row.dataset.act === "desktop") { closeMore(); openDesktop(); return; }
  if (row.dataset.act === "handoff") { const sid = convSid; closeMore(); await handOff(sid, row.dataset.to); }
});
$("m-scrim").addEventListener("click", () => closeMore());

// ── navigation (History API): /m is the list, /m#<id> one agent ──
function showScreen(conv) {
  $("m-list").hidden = conv;
  $("m-conv").hidden = !conv;
}
function openAgent(id, { replace = false, fromPop = false } = {}) {
  if (!id) return;
  if (typeof perfMark === "function") perfMark("switch");
  const t0 = performance.now();
  if (!fromPop) {
    const url = `/m#${encodeURIComponent(id)}`;
    if (replace) history.replaceState({ a: id }, "", url); else history.pushState({ a: id }, "", url);
  }
  if (convSid !== id) {
    stopChatPoll(panel);
    panel.innerHTML = "";
    convSid = id; activeSessionId = id; activeTab = "chat";
    viewing = null;
  }
  closeMore();
  showScreen(true);
  render();
  schedulePoll();
  requestAnimationFrame(() => { if (typeof perfRecord === "function") perfRecord("switch", performance.now() - t0); });
}
function showList() {
  stopChatPoll(panel);
  panel.innerHTML = "";
  convSid = null; activeSessionId = null; activeTab = null; viewing = null;
  closeMore();
  $("m-scrim").hidden = true;
  showScreen(false);
  listSig = "";
  renderList();
  schedulePoll();
}
$("m-back").addEventListener("click", () => {
  if (history.state && history.state.a && history.state.fromList) history.back();
  else { history.replaceState(null, "", "/m"); showList(); }
});
window.addEventListener("popstate", () => {
  const id = decodeURIComponent(location.hash.slice(1));
  if (id) openAgent(id, { fromPop: true }); else showList();
});
// Every agent opened from the list sits one entry above it, so Android back
// (and ←) lands on the list; a reload or a shared link to /m#<id> is given
// the list underneath it the same way.
const _push = history.pushState.bind(history);
history.pushState = (st, t, url) => _push({ ...(st || {}), fromList: true }, t, url);

// ── ack on dwell: the conversation's latest on screen for a second, page visible ──
let viewing = null;
function ackTick() {
  const s = convSid && sessions.find((x) => x.id === convSid);
  const looking = !!s && !document.hidden && typeof chatAttentionVisible === "function" && chatAttentionVisible(s.id);
  if (!looking) { viewing = null; return; }
  if (!viewing || viewing.id !== s.id) { viewing = { id: s.id, since: Date.now() }; return; }
  if (Date.now() - viewing.since < ACK_DWELL_MS) return;
  if (unacked(s)) ack(s, s.attentionRev);
}
async function ack(s, rev) {
  if ((pendingAcks.get(s.id) || 0) >= rev) return;
  pendingAcks.set(s.id, rev);
  s.ackRev = Math.max(s.ackRev || 0, rev);
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(s.id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ackRev: rev }) });
    if (!r.ok) pendingAcks.delete(s.id);
  } catch { pendingAcks.delete(s.id); }
}
setInterval(ackTick, 250);

// ── the keyboard: the page is the visual viewport's height (interactive-widget
// already resizes the layout viewport on Chrome; this covers browsers that do not) ──
if (window.visualViewport) {
  const vv = window.visualViewport;
  const fit = () => document.documentElement.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
  vv.addEventListener("resize", fit, { passive: true });
  fit();
}

// ── highlight.js, after first paint (code blocks drawn before it are highlighted then) ──
function loadHighlighter() {
  if (typeof hljs !== "undefined") return;
  const css = document.createElement("link");
  css.rel = "stylesheet"; css.crossOrigin = "anonymous";
  css.href = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css";
  css.integrity = "sha384-wH75j6z1lH97ZOpMOInqhgKzFkAInZPPSPlZpYKYTOqsaizPvhQZmAtLcPKXpLyH";
  document.head.appendChild(css);
  const js = document.createElement("script");
  js.src = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js";
  js.integrity = "sha384-F/bZzf7p3Joyp5psL90p/p89AZJsndkSoGwRpXcZhleCWhd8SnRuoYo4d0yirjJp";
  js.crossOrigin = "anonymous";
  js.onload = () => { if (typeof mdHighlight === "function") document.querySelectorAll(".ci-md").forEach((el) => mdHighlight(el)); };
  document.head.appendChild(js);
}

// ── boot ──
(function boot() {
  const cached = loadListCache();
  if (cached) { sessions = cached; renderList(); }
  const id = decodeURIComponent(location.hash.slice(1));
  if (id) {
    history.replaceState(null, "", "/m");
    openAgent(id);
  } else showList();
  fetchSessions().then(schedulePoll);
  pollQuota();
  setInterval(pollQuota, 60000);
  fetch("/api/workspace").then((r) => (r.ok ? r.json() : null)).then((w) => { if (w && typeof w.root === "string") wsRoot = w.root; }).catch(() => {});
  const later = () => setTimeout(loadHighlighter, 300);
  if (document.readyState === "complete") later(); else window.addEventListener("load", later, { once: true });
})();
