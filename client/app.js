// ═══ AUTH ═══
// The server injects window.HADRON_TOKEN into index.html. Attach it to every
// same-origin /api/ request and WebSocket so the browser can talk to the guarded API
// without the user pasting a token.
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
function wsTokenParam() {
  return HADRON_TOKEN ? `&token=${encodeURIComponent(HADRON_TOKEN)}` : "";
}

// ═══ STATE ═══
let sessions = [];
let activeSessionId = null;
let notesSaveTimer = null;
let prevSessionStates = {};
let activeTab = "terminal"; // "terminal", "notes", or "artifact:<index>"
let openTabsPerSession = {}; // { sessionId: Set of tab ids }
let layoutMode = "tabs"; // "tabs", "vsplit", "hsplit"
let perSessionTab = {}; // { sessionId: activeTab }
let perSessionLayout = {}; // { sessionId: layoutMode }
let collapsedArtFolders = {}; // { sessionId: Set of artifact-folder dirs toggled AWAY from their default } — folder groups default open (member = collapsed), Changed/Core default closed (member = opened); survives the 3s re-render
let workspaceGroups = null; // persisted group order from config, or null if not loaded
let groupConfig = {}; // per-group attributes like { expandable: false }
let deckSortMode = "state"; // "state", "manual", "name"
let deckGroupBy = "group"; // "group" (semantic groups) or "status" (bucket by agent state)
let deckFilter = "all"; // "all" | "needs" (only agents that need me, plus the active one)
let deckStaleAfter = "3d"; // "1d" | "3d" | "7d" | "never" — fold quiet agents after this long
const QUOTA_SHOW_FROM = [0, 30, 50]; // View → Quota: a window shows once this much of it is used
let quotaShowFrom = 30;
let deckShowStale = false; // View → Show Stale Agents: every group's stale row stays open
let chatFirst = true;
let landingKnown = false; // GET /api/workspace answered this load (else the cached landing in the ui state stands) // workspace `landing` (GET /api/workspace): "chat" → an agent opens on its conversation and the terminal is a tab opened on demand; "terminal" → the old Primary-first layout
let deckStaleOpen = new Set(); // group keys whose stale row the operator opened (persisted)
let currentTheme = "default"; // "default", "exploration"
let notifyLevel = "all"; // "all" (sound+banner+flash), "banner" (banner+flash), "off"
// System (OS-level) notifications on top of the level above: fire only while
// this tab is hidden or the window unfocused — the in-page banner covers the
// rest. Needs a secure context (HTTPS or localhost) and a granted permission;
// the toggle asks and explains, never silently drops.
let sysNotify = false;
let titleFlashInterval = null;
let pendingAlerts = new Set();
let wsName = "Hadron";
let wsRoot = ""; // workspace root dir (absolute) — canonical base for artifact path identity

// ═══ UI STATE PERSISTENCE ═══ — extracted to ui-sync.js (loaded before this file).
// broadcastUIState/saveUIState/restoreUIState + the BroadcastChannel live there;
// they read the globals declared above at call time.

// ═══ THEME SYSTEM ═══ — extracted to theme.js (loaded before this file).
// CLASSIC_CREW/PNG_SPRITES sprite data + renderThemeAvatar/applyTheme/animateSprites
// live there; they read currentTheme / saveUIState / render from this file at call time.

// ═══ INIT ═══
async function init() {
  initTerminal();
  await fetchWorkspace();
  await fetchSessions();
  const firstPollSeq = sessionsPollSeq; // the picture below is this poll's: a tab named after it started waits for the next one
  restoreUIState();
  followArtifactChanges([], sessions, { quiet: true, pollSeq: firstPollSeq }); // tabs saved by index → the indexes the server has now (init renders below)
  // The agent actually shown first (a fresh browser has none saved, a saved one
  // may be archived since), THEN its tab and landing — before, a fresh browser
  // opened the landing for agent null and its first split lost the chat.
  if (!sessions.find((s) => s.id === activeSessionId) && sessions.length > 0) activeSessionId = sessions[0].id;
  activeTab = perSessionTab[activeSessionId] || defaultTab(); // no saved choice for this agent → the workspace landing
  openLanding();
  renderQuota(); // the first /api/quota reply can land before the restored threshold
  applyTheme(currentTheme);
  restoreShellTabs();
  syncGroupList();
  renderConfigProblem();
  prevSessionStates = snapshotSessionStates();
  initMenuBar();
  render();
  connectWs(activeSessionId);
  initResize();
  initKeyboard();
  renderShortcutBar();
}

async function fetchWorkspace() {
  try {
    const res = await fetch("/api/workspace");
    const config = await res.json();
    const el = document.querySelector(".proj-name");
    const displayName = config.cwd ? config.cwd.replace(/^\/home\/[^/]+/, "~") : (config.name || "workspace");
    if (el) el.textContent = displayName;
    wsRoot = config.cwd || "";
    wsName = config.name || "Hadron";
    document.title = `${wsName} — Hadron`;
    workspaceConfigBroken = config.configProblem === true;
    if (config.groups) workspaceGroups = config.groups;
    if (config.groupConfig) groupConfig = config.groupConfig;
    tmuxAlertsNtfy = !!(config.tmuxAlerts && config.tmuxAlerts.ntfy);
    chatFirst = config.landing !== "terminal";
    landingKnown = true;
  } catch {}
}

// Landing tab — a workspace setting (View → Chat View First), stored by the
// server in .hadron/config.json as `landing`, default "chat": every browser
// and the Mac shell open an agent the same way. The per-agent choice
// (perSessionTab) still wins over it.
function landingTab() { return chatFirst ? "chat" : "terminal"; }
async function setLanding(tab) {
  try {
    const res = await fetch("/api/workspace", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ landing: tab }),
    });
    if (!res.ok) throw new Error(`PATCH /api/workspace ${res.status}`);
    const config = await res.json();
    chatFirst = config.landing !== "terminal";
  } catch (e) { console.error("Failed to save landing tab setting:", e); }
}
// Whether the Primary (terminal) tab is on the tab bar: always when the
// terminal is the landing, otherwise only once opened (switchTab adds it to
// the open set) or while it is the active tab.
function primaryShown() {
  if (!chatFirst) return true;
  const open = openTabsPerSession[activeSessionId];
  return activeTab === "terminal" || !!(open && open.has("terminal"));
}

// tmux Alerts via ntfy — a workspace setting (every browser sees the same
// checkbox), stored by the server in .hadron/config.json, default off.
let tmuxAlertsNtfy = false;
async function setTmuxAlertsNtfy(on) {
  try {
    const res = await fetch("/api/workspace", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tmuxAlerts: { ntfy: !!on } }),
    });
    if (!res.ok) throw new Error(`PATCH /api/workspace ${res.status}`);
    const config = await res.json();
    tmuxAlertsNtfy = !!(config.tmuxAlerts && config.tmuxAlerts.ntfy);
  } catch (e) { console.error("Failed to save tmux alert setting:", e); }
}

// `user`: a save the operator started (create / rename / delete a group) —
// a refusal is said out loud. The automatic sync (syncGroupList after a
// reorder or an agent creation, and on load) stays silent.
async function saveWorkspaceGroups(groups, { user = false } = {}) {
  const before = workspaceGroups;
  workspaceGroups = groups;
  try {
    const res = await fetch("/api/workspace", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groups, groupConfig }),
    });
    if (!res.ok) {
      // Refused (409: .hadron/config.json does not parse): say so, and put the
      // groups back to what the server has so the change does not look saved.
      const err = await res.json().catch(() => ({}));
      if (user) alert(`Groups not saved: ${err.error || `HTTP ${res.status}`}`);
      else console.error("Groups not saved:", err.error || `HTTP ${res.status}`);
      workspaceGroups = before;
      await fetchWorkspace();
      renderConfigProblem();
      render();
    }
  } catch (e) {
    console.error("Failed to save workspace groups:", e);
  }
}

// ═══ WEBSOCKET + TERMINAL ═══ — extracted to terminal.js (loaded before this file).
// Terminal/WS state (ws/term/fitAddon/reconnectTimer/shellInstances) + the lifecycle fns
// (initTerminal/safeFit/deferredFit/sendResize/connectWs/scheduleReconnect) and shell tabs
// (createShellTab/closeShellTab/restoreShellTabs) live there; they read activeSessionId,
// openTabsPerSession, wsTokenParam and the render/switch helpers from this file at call time.

// ═══ SESSIONS API ═══
let sessionsStale = true; // no successful poll yet (or the last one failed) — the badge must not claim "0"
async function fetchSessions() {
  typeof perfMark === "function" && perfMark("sessions poll");
  const pollSeq = ++sessionsPollSeq;
  try {
    const res = await fetch("/api/sessions");
    if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.httpStatus = res.status; throw e; }
    const prev = sessions;
    sessions = await res.json();
    followArtifactChanges(prev, sessions, { pollSeq });
    releaseOrphanPanes(new Set(sessions.map((s) => s.id))); // an archived/deleted agent's orphaned panes
    sessionsStale = false;
    sessionsOkAt = Date.now();
    sessionsFailures = 0;
    sessionsFailStatus = null;
    applyPendingAcks(sessions);
    recheckOrphansIfShown();
    // While the workspace config is broken, look again every 3rd poll so the
    // banner goes (and group saves resume) once the file is fixed by hand.
    if (workspaceConfigBroken && ++configRecheck % 3 === 0) fetchWorkspace().then(renderConfigProblem);
  } catch (e) {
    sessionsStale = true;   // the badge stops at once (M30); the pill waits for a second failure
    sessionsFailures++;
    sessionsFailStatus = e.httpStatus || null;
    console.error("Failed to fetch sessions:", e);
  }
  renderServerOffline();
}

// An agent's artifact array changed under this page (another tab, the CLI, the
// agent itself): tabs named by index follow their artifact (remapArtifactTabs).
function followArtifactChanges(prev, next, { quiet = false, pollSeq = Infinity } = {}) {
  const before = new Map((prev || []).map((s) => [s.id, s.artifacts || []]));
  let moved = false, activeMoved = false, activeGone = false;
  for (const s of next) {
    const arts = s.artifacts || [];
    let valueAt;
    const old = before.get(s.id);
    if (old) {
      if (old.length === arts.length && old.every((a, i) => a && arts[i] && a.value === arts[i].value)) continue;
      if (forgetRemovedDirArts(s.id, old, arts)) moved = true;   // a folder unpinned elsewhere drops its toggle
      valueAt = (i) => old[i]?.value;
    } else if (restoredArtValues[s.id]) {
      // First sight of this agent on this page: the indexes come from the saved ui state.
      const saved = restoredArtValues[s.id];
      delete restoredArtValues[s.id];
      valueAt = (i) => saved[i];
    } else continue;
    const r = remapArtifactTabs(s.id, valueAt, arts);
    if (r) {
      moved = true;
      if (s.id === activeSessionId) { activeMoved = true; if (r === "active-gone") activeGone = true; }
    }
  }
  // Tabs another dashboard tab named before this page held their artifact
  // (ui-sync.js): a re-render only when one actually opened for the agent shown.
  const opened = resolvePendingArtTabs(pollSeq);
  if (opened.size) {
    moved = true;
    if (opened.has(activeSessionId)) activeGone = true;
  }
  if (quiet) return;
  // The shown artifact is gone → the work area moves to another tab. Otherwise
  // the content on screen is the same file (an open editor, split panes with
  // unsaved edits stay as they are): only the tab labels and the mtime watch
  // follow the new index.
  if (activeGone) render();
  else if (activeMoved) { renderWorkHeader(); startArtifactMtimePolling(); }
  if (moved) saveUIState();
}

// Topbar pill while the sessions poll fails (server restarting, network
// gone): the deck, counter and quota keep their last picture, so they must
// not read as live. Gone on the first poll that answers.
// One failed poll is a blip, not an outage: the pill needs 2 in a row. A poll
// the server answered with an HTTP error is named as such — the server is up.
let sessionsOkAt = 0, sessionsFailures = 0, sessionsFailStatus = null;
function renderServerOffline() {
  const el = document.getElementById("server-offline");
  if (!el) return;
  const down = sessionsStale && sessionsFailures >= 2;
  el.hidden = !down;
  document.body.classList.toggle("server-offline", down);
  if (!down) { el.textContent = ""; el.title = ""; return; }
  const last = sessionsOkAt ? new Date(sessionsOkAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : null;
  const st = sessionsFailStatus;
  el.textContent = !st ? "Server unreachable"
    : st >= 500 ? `Server error (HTTP ${st})`
    : `Server refused the dashboard (HTTP ${st})`;
  const picture = last ? `The dashboard shows the picture from ${last}` : "No answer from the server yet";
  el.title = !st ? `${picture}; it reconnects by itself`
    : st === 401 || st === 403 ? `${picture}; the server does not accept this page's token — reload the page`
    : `${picture}; the server answers with an error — see .hadron/server.log or \`hadron doctor\``;
}

// .hadron/config.json does not parse (GET /api/workspace configProblem): one
// quiet banner instead of an alert per automatic save. The details are on
// `hadron doctor`.
let workspaceConfigBroken = false, configRecheck = 0;
function renderConfigProblem() {
  const el = document.getElementById("config-problem");
  if (!el) return;
  el.hidden = !workspaceConfigBroken;
  el.textContent = workspaceConfigBroken ? "config.json does not parse" : "";
  el.title = workspaceConfigBroken ? ".hadron/config.json does not parse — groups and settings are not saved until it is fixed; `hadron doctor` says why" : "";
}

// ═══ DISPLAY ORDER ═══
function getSessionGroups() {
  // Group case-insensitively: "Workers" and "workers" are the same group
  // (they'd otherwise render identically once CSS uppercases the label).
  // Keyed by lowercase; the display label is the persisted casing when the
  // group exists in workspaceGroups, else the first casing we encounter.
  const labelFor = (raw) => {
    if (workspaceGroups) {
      const hit = workspaceGroups.find((g) => g.toLowerCase() === raw.toLowerCase());
      if (hit) return hit;
    }
    return raw;
  };
  const groupMap = {}; // lcKey -> { label, items }
  sessions.forEach((s) => {
    const raw = s.group || "Workers";
    const key = raw.toLowerCase();
    if (!groupMap[key]) groupMap[key] = { label: labelFor(raw), items: [] };
    groupMap[key].items.push(s);
  });

  const STATE_PRIORITY = { blocked: 0, done: 1, working: 2, idle: 3 };
  for (const key of Object.keys(groupMap)) {
    groupMap[key].items.sort((a, b) => {
      if (deckSortMode === "state") {
        const ap = STATE_PRIORITY[a.state || "idle"] ?? 3;
        const bp = STATE_PRIORITY[b.state || "idle"] ?? 3;
        if (ap !== bp) return ap - bp;
      }
      if (deckSortMode === "name") {
        return (a.name || a.id).localeCompare(b.name || b.id);
      }
      // manual or tiebreak: use sortOrder
      const aSort = a.sortOrder ?? Infinity;
      const bSort = b.sortOrder ?? Infinity;
      if (aSort !== bSort) return aSort - bSort;
      return a.id.localeCompare(b.id);
    });
  }

  // Use persisted group order if available
  if (workspaceGroups) {
    const result = [];
    const seen = new Set();
    for (const gName of workspaceGroups) {
      const key = gName.toLowerCase();
      if (seen.has(key)) continue; // dedupe persisted entries differing only by case
      seen.add(key);
      result.push({ label: gName, items: (groupMap[key] && groupMap[key].items) || [] });
    }
    // Append any groups not in the persisted list (shouldn't happen normally)
    for (const key of Object.keys(groupMap)) {
      if (!seen.has(key)) result.push({ label: groupMap[key].label, items: groupMap[key].items });
    }
    return result;
  }

  // Fallback: alphabetical
  const result = [];
  Object.keys(groupMap)
    .sort()
    .forEach((key) => {
      result.push({ label: groupMap[key].label, items: groupMap[key].items });
    });
  return result;
}

// Bucket every agent by its state, ignoring semantic groups. Order surfaces the
// agents that need a human first: blocked → needs-review (done) → working → idle.
function getStatusBuckets() {
  const BUCKETS = [
    { key: "blocked", label: "Blocked" },
    { key: "done", label: "Needs Review" },
    { key: "working", label: "Working" },
    { key: "idle", label: "Idle" },
  ];
  const map = { blocked: [], done: [], working: [], idle: [] };
  sessions.forEach((s) => {
    const st = s.state || "idle";
    (map[st] || map.idle).push(s);
  });
  for (const k of Object.keys(map)) {
    map[k].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
  }
  return BUCKETS.filter((b) => map[b.key].length > 0)
    .map((b) => ({ label: b.label, items: map[b.key], status: b.key }));
}

// Pinned agents surface FIRST in both deck modes, moved out of their normal
// section (not duplicated). Fixed order: state urgency → sortOrder → id.
function getPinnedSection() {
  const STATE_PRIORITY = { blocked: 0, done: 1, working: 2, idle: 3 };
  const items = sessions.filter((s) => s.pinned);
  if (!items.length) return null;
  items.sort((a, b) => {
    const ap = STATE_PRIORITY[a.state || "idle"] ?? 3;
    const bp = STATE_PRIORITY[b.state || "idle"] ?? 3;
    if (ap !== bp) return ap - bp;
    const aSort = a.sortOrder ?? Infinity;
    const bSort = b.sortOrder ?? Infinity;
    if (aSort !== bSort) return aSort - bSort;
    return a.id.localeCompare(b.id);
  });
  return { label: "📌 Pinned", pinnedSection: true, items };
}

// ═══ STALE FOLD ═══
// Three timestamps describe an agent's recent past: the last transcript
// activity (claude's own record), when it last raised "needs me" (attentionAt)
// and when the operator last looked (ackAt). The newest of them is "last
// touched"; an agent untouched for deckStaleAfter that is not working, not
// pinned, not needing me and not on screen folds into its own group's stale
// row — a "▸ N stale" line at the bottom of the group that opens in place
// (dimmed cards under the live ones); never archived, never killed, never
// moved out of its group. `parked` is the manual version of the same fold
// (context menu / `hadron park`). Either way, needing me pulls the card back
// out: attention wins over quiet. Unknown timestamps fail toward visible.
// View → Show Stale Agents (deckShowStale) opens every row; a click on one
// row opens that group (deckStaleOpen, remembered per group).
const STALE_AFTER_MS = { "1d": 86400e3, "3d": 3 * 86400e3, "7d": 7 * 86400e3, never: Infinity };
function lastTouchedAt(s) {
  const ts = [s.transcript?.lastActivityAt, s.attentionAt, s.ackAt]
    .map((t) => (t ? Date.parse(t) : NaN)).filter(Number.isFinite);
  return ts.length ? Math.max(...ts) : NaN;
}
const staleAfterMs = () => (Object.hasOwn(STALE_AFTER_MS, deckStaleAfter) ? STALE_AFTER_MS[deckStaleAfter] : STALE_AFTER_MS["3d"]);
function staleByAge(s) {
  const after = staleAfterMs();
  if (after === Infinity || s.state === "working") return false;
  const t = lastTouchedAt(s);
  return Number.isFinite(t) && Date.now() - t > after;
}
function isFolded(s) {
  if (s.pinned || needsMe(s) || s.id === activeSessionId) return false;
  return !!s.parked || staleByAge(s);
}
// Most recently touched first; agents with no timestamp at all sink.
function sortStale(items) {
  return items.sort((a, b) => {
    const ta = lastTouchedAt(a), tb = lastTouchedAt(b);
    if (Number.isFinite(ta) !== Number.isFinite(tb)) return Number.isFinite(ta) ? -1 : 1;
    if (ta !== tb) return tb - ta;
    return a.id.localeCompare(b.id);
  });
}
// Keyed by layout so a group literally named `status:idle` and the Idle bucket never share a memory.
const staleKey = (g) => (g.status ? `status:${g.status}` : `group:${g.label.toLowerCase()}`);
const staleOpen = (g) => deckShowStale || deckStaleOpen.has(staleKey(g));
// Every key either layout can produce right now (saveUIState prunes to these).
const liveStaleKeys = () => {
  try { return new Set([...getSessionGroups(), ...getStatusBuckets()].map(staleKey)); } catch { return deckStaleOpen; }
};
const staleLabel = (g) => { const parked = g.stale.filter((s) => s.parked).length; return `${g.stale.length} stale${parked ? ` (${parked} parked)` : ""}`; };

// Rendering/nav layer: either semantic groups or status buckets. Persistence and
// group-list bookkeeping keep using getSessionGroups() (always the group axis).
// ═══ TRIAGE (attention / ack) ═══
// Mail model: `state` is what the pane is doing (detector-owned, never edited
// from here); attentionRev/ackRev say whether the operator has seen the last
// time it needed them. A card "needs me" while attentionRev > ackRev — and
// the raise is younger than the stale window (View → Fold Stale After; Never =
// forever). An agent answered from a channel Hadron cannot see (the phone app)
// is never acked here, so an old raise stops shouting the way an untouched
// card stops showing: it counts for nothing, folds like any quiet card, and
// the tooltip reads "last needed you Nd". The server still carries the unread
// rev, so looking at it (ackTick) acks it like any other. A raise with no
// timestamp fails toward lit.
const unacked = (s) => (s.attentionRev || 0) > (s.ackRev || 0);
function needsMe(s) {
  if (!unacked(s)) return false;
  const after = staleAfterMs();
  if (after === Infinity) return true;
  const t = s.attentionAt ? Date.parse(s.attentionAt) : NaN;
  return !Number.isFinite(t) || Date.now() - t <= after;
}
const needsMeList = () => sessions.filter(needsMe);

function getDeckSections({ filtered = true } = {}) {
  const statusMode = deckGroupBy === "status";
  let base = statusMode ? getStatusBuckets() : getSessionGroups();
  let pinnedSection = getPinnedSection();
  const filtering = filtered && deckFilter === "needs";
  if (filtering) {
    // The active agent stays visible even once acked (acking it must not make
    // it vanish from under the cursor); everything else needs me or is hidden.
    const keep = (s) => needsMe(s) || s.id === activeSessionId;
    base = base.map((g) => ({ ...g, items: g.items.filter(keep) })).filter((g) => g.items.length > 0);
    if (pinnedSection) { pinnedSection = { ...pinnedSection, items: pinnedSection.items.filter(keep) }; if (!pinnedSection.items.length) pinnedSection = null; }
  }
  // The "needs me" filter already hides every quiet agent, so the fold has
  // nothing to add there; otherwise each group's stale/parked cards move
  // (not copy) under its own "N stale" row.
  base = base.map((g) => ({
    ...g,
    items: g.items.filter((s) => !s.pinned && (filtering || !isFolded(s))),
    stale: filtering ? [] : sortStale(g.items.filter((s) => !s.pinned && isFolded(s))),
  }));
  // Status buckets never render empty; group sections keep rendering empty
  // (they own the add/delete affordances) — unless the deck is filtered.
  if (statusMode || filtering) base = base.filter((g) => g.items.length > 0 || g.stale.length > 0);
  return [...(pinnedSection ? [pinnedSection] : []), ...base];
}

// Deck order. Filtered by default so Alt+1..9 / Alt+H/L index what is on
// screen (a closed stale row's cards are not); `{ filtered: false }` is the
// full fleet (the palette must reach a quiet agent while the "needs me"
// filter or the fold hides it from the deck).
function getDisplayOrder({ filtered = true } = {}) {
  return getDeckSections({ filtered }).flatMap((g) => [...g.items, ...((g.stale && (!filtered || staleOpen(g))) ? g.stale : [])]);
}

function syncGroupList() {
  if (workspaceConfigBroken) return;   // nothing can be saved; the banner says so
  const groups = getSessionGroups();
  const list = groups.map((g) => g.label);
  if (!workspaceGroups || JSON.stringify(workspaceGroups) !== JSON.stringify(list)) {
    saveWorkspaceGroups(list);
  }
}

// ═══ RENDER ═══
function render() {
  typeof perfMark === "function" && perfMark("render");
  renderDeck();
  renderWorkHeader();
  renderLastReply();
  renderWorkContent();
  renderRightPanel();
  renderShortcutBar();
  deferredFit();
}

function renderWorkHeader() {
  const el = document.getElementById("work-header");
  const s = sessions.find((s) => s.id === activeSessionId);
  if (!s) { el.innerHTML = ""; return; }

  const state = s.state || "idle";
  const code = getAgentIcon(s);
  const name = (s.name || s.id).toUpperCase();
  const avBg = state === "working" ? "#1a2332" : state === "done" ? "#1a2e1a" : state === "blocked" ? "#2a1318" : "#363c46";

  let stateLabel, stateClass;
  if (state === "done") { stateLabel = (needsMe(s) ? "needs review" : "done") + formatBackgroundSuffix(s); stateClass = "wh-state-done"; }
  else if (state === "blocked") { stateLabel = isExplorationTheme() ? rpgBlockedLine(s) : (s.blockReason || "blocked"); stateClass = "wh-state-blocked"; }
  else if (state === "working") { stateLabel = formatWorkingSubstatus(s); stateClass = "wh-state-working"; }
  else { stateLabel = "idle" + formatBackgroundSuffix(s); stateClass = "wh-state-idle"; }

  const canClose = s.deletable !== false;

  const closeBtn = canClose ? `<div class="wh-close" title="Close agent">×</div>` : "";

  const openTabs = getOpenTabs(s);
  const showTabs = openTabs.length > 0;

  let tabsHtml = "";
  if (showTabs) {
    const noHighlight = layoutMode !== "tabs";
    if (primaryShown()) {
      const termActive = !noHighlight && activeTab === "terminal" ? " active" : "";
      // With chat as the landing the terminal is a tab like any other: it closes.
      // In a split layout the terminal is always one of the panes, so it does not close.
      const termX = chatFirst && layoutMode === "tabs" ? `<span class="wh-tab-x" data-close-tab="terminal">×</span>` : "";
      tabsHtml += `<div class="wh-tab${termActive}" data-tab="terminal" title="The agent's terminal — claude's own screen"><span class="wh-tab-label">Primary</span>${termX}</div>`;
    }
    openTabs.forEach((tab) => {
      const isActive = !noHighlight && activeTab === tab.id ? " active" : "";
      let iconHtml = "";
      if (tab.type === "url") {
        iconHtml = `<span class="wh-tab-i">${URL_TAB_ICON}</span>`;
      } else if (tab.value) {
        const fname = tab.value.split("/").pop();
        if (fname) iconHtml = `<span class="wh-tab-i">${fileIcon(fname, 14)}</span>`;
      }
      const hasDraft = tab.type !== "url" && tab.value && typeof hasDirtyDraft === "function" && hasDirtyDraft(tab.value) ? " wh-tab-hasdraft" : "";
      // wh-tab-art (and the artifact context menu / data-art-* attrs it keys) is
      // for `artifact:` tabs ONLY — shell/notes/file: tabs are not artifacts and
      // must not expose artifact actions for values outside the artifacts array.
      const isArtifact = tab.id.startsWith("artifact:");
      const artCls = isArtifact ? " wh-tab-art" : "";
      const artData = isArtifact ? ` data-art-type="${esc(tab.type || 'file')}" data-art-value="${esc(tab.value || '')}"` : "";
      // The landing tab has no ×: closing it would only land on itself.
      const xHtml = tab.id === landingTab() && layoutMode === "tabs" ? "" : `<span class="wh-tab-x" data-close-tab="${esc(tab.id)}">×</span>`;
      tabsHtml += `<div class="wh-tab${artCls}${isActive}${hasDraft}" data-tab="${esc(tab.id)}"${artData} title="${esc(tab.label)}">${iconHtml}<span class="wh-tab-label">${esc(tab.label)}</span>${xHtml}</div>`;
    });
  }

  const layoutIcon = layoutMode === "tabs" ? mkLayoutIcon("tabs") : layoutMode === "vsplit" ? mkLayoutIcon("vsplit") : mkLayoutIcon("hsplit");

  const cwdDisplay = s.cwd ? shortenPath(s.cwd) : "";
  const cwdHtml = cwdDisplay ? `<div class="wh-cwd" title="${esc(s.cwd)}">${esc(cwdDisplay)}</div>` : "";

  el.innerHTML = `
    <div class="wh-left">
      ${closeBtn}
      <div class="wh-av" style="background:${avBg}">${isExplorationTheme() ? renderThemeAvatar(s, "wh") : `<span>${esc(code)}</span>`}</div>
      <div class="wh-label"><span class="wh-name">${esc(name)}</span></div>
    </div>
    <div class="wh-mid">${cwdHtml}</div>
    <div class="wh-right">
      ${tabsHtml}
      <div class="wh-tab-add" title="New shell (Alt+T)">❯</div>
      <div class="wh-layout-btn" title="Toggle layout: tabs / vertical / horizontal">${layoutIcon}</div>
    </div>
  `;

  el.querySelectorAll(".wh-tab").forEach((tab) => {
    tab.addEventListener("click", (e) => {
      if (e.target.classList.contains("wh-tab-x")) return;
      switchTab(tab.dataset.tab);
    });
  });

  el.querySelectorAll(".wh-tab-x").forEach((x) => {
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      closeTab(x.dataset.closeTab);
    });
  });

  // Artifact tab right-click context menu
  el.querySelectorAll(".wh-tab-art").forEach((tab) => {
    tab.addEventListener("contextmenu", (e) => {
      showArtifactTabContextMenu(e, {
        type: tab.dataset.artType || "file",
        value: tab.dataset.artValue || "",
        label: tab.title || "",
      });
    });
  });

  const closeEl = el.querySelector(".wh-close");
  if (closeEl) {
    closeEl.addEventListener("click", () => closeSession(activeSessionId));
  }

  const addShellBtn = el.querySelector(".wh-tab-add");
  if (addShellBtn) {
    addShellBtn.addEventListener("click", () => createShellTab());
  }

  const layoutBtn = el.querySelector(".wh-layout-btn");
  if (layoutBtn) {
    layoutBtn.addEventListener("click", () => cycleLayout());
  }

  const nameEl = el.querySelector(".wh-name");
  if (nameEl) {
    nameEl.style.cursor = "pointer";
    nameEl.title = "Click to rename";
    nameEl.addEventListener("click", () => {
      const input = document.createElement("input");
      input.className = "wh-name-edit";
      input.value = s.name;
      input.spellcheck = false;
      nameEl.replaceWith(input);
      input.focus();
      input.select();
      const save = async () => {
        const val = input.value.trim();
        if (val && val !== s.name) {
          s.name = val;
          await fetch(`/api/sessions/${s.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: val }),
          });
          await fetchSessions();
        }
        render();
      };
      input.addEventListener("blur", save);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); input.blur(); }
        if (e.key === "Escape") { render(); }
      });
    });
  }

  const avEl = el.querySelector(".wh-av");
  if (avEl) {
    avEl.style.cursor = "pointer";
    avEl.title = "Click to change icon";
    avEl.addEventListener("click", () => {
      const input = document.createElement("input");
      input.className = "wh-icon-edit";
      input.value = s.icon || "";
      input.placeholder = getAgentIcon(s);
      input.maxLength = 3;
      input.spellcheck = false;
      avEl.innerHTML = "";
      avEl.appendChild(input);
      input.focus();
      input.select();
      const save = async () => {
        const val = input.value.trim();
        s.icon = val || null;
        await fetch(`/api/sessions/${s.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ icon: val || null }),
        });
        await fetchSessions();
        render();
      };
      input.addEventListener("blur", save);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); input.blur(); }
        if (e.key === "Escape") { render(); }
      });
    });
  }

}

function mkLayoutIcon(mode) {
  if (mode === "tabs") {
    return `<svg width="14" height="14" viewBox="0 0 14 14"><rect x="1" y="1" width="12" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>`;
  }
  if (mode === "vsplit") {
    return `<svg width="14" height="14" viewBox="0 0 14 14"><rect x="1" y="1" width="12" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><line x1="7" y1="1" x2="7" y2="13" stroke="currentColor" stroke-width="1.2"/></svg>`;
  }
  return `<svg width="14" height="14" viewBox="0 0 14 14"><rect x="1" y="1" width="12" height="12" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.2"/><line x1="1" y1="7" x2="13" y2="7" stroke="currentColor" stroke-width="1.2"/></svg>`;
}

const preSplitTab = {}; // per agent: the active tab when a split was entered (this page only)
function cycleLayout() {
  if (activeTab === "notes") saveNotes();
  if (layoutMode === "tabs") { preSplitTab[activeSessionId] = activeTab; layoutMode = "vsplit"; }
  else if (layoutMode === "vsplit") layoutMode = "hsplit";
  else layoutMode = "tabs";

  // A split puts the terminal first; back in tabs, the tab that was active
  // before the split comes back (else the landing) — never the forced terminal.
  if (layoutMode !== "tabs") activeTab = "terminal";
  else { activeTab = preSplitTab[activeSessionId] || defaultTab(); delete preSplitTab[activeSessionId]; }

  renderWorkHeader();
  renderWorkContent();
  deferredFit();
  saveUIState();
}

function renderWorkContent() {
  const wsContent = document.getElementById("ws-content");
  const termContainer = document.getElementById("terminal-container");
  const notesContainer = document.getElementById("notes-container");
  const changesContainer = document.getElementById("changes-container");
  changesContainer.classList.remove("active");
  if (activeTab !== "changes" || layoutMode !== "tabs") stopChangesPoll(changesContainer);
  const chatContainer = document.getElementById("chat-container");
  chatContainer.classList.remove("active");
  if (activeTab !== "chat" || layoutMode !== "tabs") stopChatPoll(chatContainer);

  // Stash cached artifacts to pool before cleaning up
  stashArtifacts();

  // Clean up dynamic split panes. An orphaned pane (unsaved edits on an
  // artifact unpinned elsewhere — remapSplitPanes) is detached, not rebuilt:
  // the same node, edits included, goes back below. Direct children only: the
  // .split-pane inside a wrap stays in its wrap.
  wsContent.querySelectorAll(":scope > .split-pane-wrap, :scope > .split-pane, :scope > .split-handle").forEach((el) => el.remove());
  // A stranded pane (its agent gone, unsaved text kept — releaseOrphanPanes)
  // goes beside whichever agent is open.
  const orphansHere = [...orphanSplitPanes].filter((w) => w.dataset.sid === activeSessionId || w.dataset.stranded === "1");
  let artContainer = document.getElementById("artifact-container");
  if (!artContainer) {
    artContainer = document.createElement("div");
    artContainer.id = "artifact-container";
    wsContent.appendChild(artContainer);
  }

  termContainer.classList.remove("active");
  notesContainer.classList.remove("active");
  artContainer.classList.remove("active");
  artContainer.style.display = "none";
  termContainer.style.width = "";
  termContainer.style.height = "";
  termContainer.style.flex = "";
  wsContent.classList.remove("ws-vsplit", "ws-hsplit");

  // Hide all shell containers
  wsContent.querySelectorAll(".shell-container").forEach((el) => {
    el.classList.remove("active");
    el.style.display = "none";
  });

  const s = sessions.find((s) => s.id === activeSessionId);
  const openTabs = s ? getOpenTabs(s) : [];

  if (layoutMode === "tabs" || (openTabs.length === 0 && orphansHere.length === 0)) {
    // Tab mode or nothing extra open — single pane
    if (activeTab === "terminal") {
      termContainer.classList.add("active");
    } else if (activeTab === "notes") {
      notesContainer.classList.add("active");
      loadNotes();
    } else if (activeTab === "changes") {
      changesContainer.classList.add("active");
      renderChangesView(changesContainer, s);
    } else if (activeTab === "chat") {
      chatContainer.classList.add("active");
      renderChatView(chatContainer, s);
    } else if (activeTab.startsWith("artifact:") || activeTab.startsWith("file:")) {
      showArtifactInContainer(artContainer, s, activeTab);
    } else if (activeTab.startsWith("shell:")) {
      const key = `${activeSessionId}:${activeTab}`;
      const shell = shellInstances.get(key);
      if (shell) {
        shell.container.classList.add("active");
        shell.container.style.display = "block";
        requestAnimationFrame(() => {
          shell.fitAddon.fit();
          if (shell.ws && shell.ws.readyState === WebSocket.OPEN) {
            shell.ws.send(JSON.stringify({ type: "resize", cols: shell.term.cols, rows: shell.term.rows }));
          }
        });
      }
    }
  } else {
    // Split mode — terminal + all open tabs side by side
    wsContent.classList.add(layoutMode === "vsplit" ? "ws-vsplit" : "ws-hsplit");
    termContainer.classList.add("active");
    termContainer.style.flex = "1";

    openTabs.forEach((tab) => {
      const handle = document.createElement("div");
      handle.className = "split-handle " + (layoutMode === "vsplit" ? "split-handle-v" : "split-handle-h");
      wsContent.appendChild(handle);

      if (tab.id.startsWith("shell:")) {
        // Shell tab in split mode — show its container as a pane
        const key = `${activeSessionId}:${tab.id}`;
        const shell = shellInstances.get(key);
        if (shell) {
          shell.container.classList.add("active");
          shell.container.style.display = "block";
          shell.container.style.flex = "1";
          shell.container.style.minWidth = "80px";
          shell.container.style.minHeight = "80px";
          // Move container to correct position in wsContent
          wsContent.appendChild(shell.container);
          requestAnimationFrame(() => {
            shell.fitAddon.fit();
            if (shell.ws && shell.ws.readyState === WebSocket.OPEN) {
              shell.ws.send(JSON.stringify({ type: "resize", cols: shell.term.cols, rows: shell.term.rows }));
            }
          });
        }
        initSplitResize(handle, layoutMode);
      } else {
        // Wrapper carries the flex sizing and hosts the corner close button —
        // the pane's own innerHTML is rebuilt constantly (edit toggles,
        // reloads), so the button must live OUTSIDE it.
        const wrap = document.createElement("div");
        wrap.className = "split-pane-wrap";
        wrap.dataset.tabId = tab.id;   // read at click time: a remap renames it in place (remapSplitPanes)
        wrap.dataset.sid = activeSessionId;
        const pane = document.createElement("div");
        pane.className = "split-pane";
        if (tab.id === "changes") renderChangesView(pane, s);
        else if (tab.id === "chat") renderChatView(pane, s);
        else renderPaneContent(pane, tab.id, s);
        wrap.appendChild(pane);
        const x = document.createElement("div");
        x.className = "split-pane-close";
        x.title = "Close pane";
        x.textContent = "×";
        x.addEventListener("click", () => {
          if (wrap.dataset.tabId) closeTab(wrap.dataset.tabId);
          else { wrap.previousElementSibling?.classList.contains("split-handle") && wrap.previousElementSibling.remove(); wrap.remove(); orphanSplitPanes.delete(wrap); }
        });
        wrap.appendChild(x);
        wsContent.appendChild(wrap);
        initSplitResize(handle, layoutMode);
      }
    });
    for (const wrap of orphansHere) {
      const handle = document.createElement("div");
      handle.className = "split-handle " + (layoutMode === "vsplit" ? "split-handle-v" : "split-handle-h");
      wsContent.appendChild(handle);
      wsContent.appendChild(wrap);
      initSplitResize(handle, layoutMode);
    }
  }

  // Start/stop mtime polling for file-based artifacts
  startArtifactMtimePolling();
}

// ═══ ARTIFACT PANE ═══ — artifact cache/show/stop/stash/reload, mtime polling and
// split-pane content rendering (renderPaneContent) moved to artifacts.js.

function saveSplitNotes() {
  const textarea = document.querySelector(".split-pane-notes");
  if (!textarea) return;
  const val = textarea.value;
  const s = sessions.find((s) => s.id === activeSessionId);
  if (s) s.notes = val;
  const rp = document.getElementById("rp-notes-textarea");
  if (rp && rp !== document.activeElement) rp.value = val;
  debounceSaveNotes(val);
}

function initSplitResize(handle, mode) {
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const isV = mode === "vsplit";
    const prev = handle.previousElementSibling;
    const next = handle.nextElementSibling;
    if (!prev || !next) return;

    const startPos = isV ? e.clientX : e.clientY;
    const prevSize = isV ? prev.offsetWidth : prev.offsetHeight;
    const nextSize = isV ? next.offsetWidth : next.offsetHeight;
    const total = prevSize + nextSize;

    document.body.style.cursor = isV ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";

    const onMove = (e) => {
      const pos = isV ? e.clientX : e.clientY;
      const delta = pos - startPos;
      const newPrev = Math.max(80, Math.min(total - 80, prevSize + delta));
      const newNext = total - newPrev;
      prev.style.flex = `${newPrev} 0 0px`;
      next.style.flex = `${newNext} 0 0px`;
      safeFit();
    };

    const onUp = () => {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      safeFit();
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ═══ MARKDOWN RENDERING ═══ — extracted to markdown.js (loaded before this file).
// markdown/HTML artifact preview + vim editor lifecycle (toggleEditMode/openVimEditor/etc) live there.

// ═══ CSV / CODE / ARTIFACT VIEW ═══ — CSV table, code/SQL renderers, copy/download
// actions, artifact tab context menu and renderArtifactView moved to artifacts.js.

function loadNotes() {
  const textarea = document.getElementById("notes-textarea");
  const s = sessions.find((s) => s.id === activeSessionId);
  textarea.value = s?.notes || "";
  textarea.focus();
}

function saveNotes() {
  const textarea = document.getElementById("notes-textarea");
  const val = textarea.value;
  const s = sessions.find((s) => s.id === activeSessionId);
  if (s) s.notes = val;
  const rp = document.getElementById("rp-notes-textarea");
  if (rp && rp !== document.activeElement) rp.value = val;
  debounceSaveNotes(val);
}

function getOpenTabs(session) {
  const tabs = [];
  const open = openTabsPerSession[session.id] || new Set();
  const artifacts = session.artifacts || [];

  // Shell tabs
  const shellTabs = [];
  for (const tabId of open) {
    if (tabId.startsWith("shell:")) {
      const n = parseInt(tabId.split(":")[1]);
      shellTabs.push({ id: tabId, label: `Shell ${n}`, n });
    }
  }
  // Also include if activeTab is a shell tab not yet in set
  if (activeTab && activeTab.startsWith("shell:") && !open.has(activeTab)) {
    const n = parseInt(activeTab.split(":")[1]);
    shellTabs.push({ id: activeTab, label: `Shell ${n}`, n });
  }
  shellTabs.sort((a, b) => a.n - b.n);
  shellTabs.forEach((t) => tabs.push({ id: t.id, label: t.label }));

  if (open.has("notes") || activeTab === "notes") {
    tabs.push({ id: "notes", label: "Notes" });
  }
  // The landing tab is always on the bar in the tabs layout; in a split the
  // terminal is one pane already, so the chat is a tab like any other (closable).
  if (open.has("chat") || activeTab === "chat" || (chatFirst && layoutMode === "tabs")) {
    tabs.push({ id: "chat", label: "Chat" });
  }
  if (open.has("changes") || activeTab === "changes") {
    tabs.push({ id: "changes", label: "Changes" });
  }

  artifacts.forEach((a, i) => {
    const tabId = `artifact:${i}`;
    if (open.has(tabId) || activeTab === tabId) {
      let label = a.label;
      if (!label) {
        if (a.type === "url") {
          // Guard new URL(): one legacy bad value must not break every render.
          try { label = new URL(a.value).hostname; } catch { label = a.value; }
        } else {
          label = (a.value || "").split("/").pop();
        }
      }
      tabs.push({ id: tabId, label, type: a.type, value: a.value });
    }
  });

  // Ephemeral file tabs (`file:<abs path>`): viewing a dir-artifact child without
  // creating an artifact. Label = basename; renders via the same file pipeline.
  const fileTab = (tabId) => {
    const p = tabId.slice(5);
    return { id: tabId, label: p.split("/").pop() || p, type: "file", value: p };
  };
  for (const tabId of open) {
    if (tabId.startsWith("file:")) tabs.push(fileTab(tabId));
  }
  if (activeTab && activeTab.startsWith("file:") && !open.has(activeTab)) {
    tabs.push(fileTab(activeTab));
  }

  return tabs;
}

// The tab an agent opens on when nothing was chosen for it: the workspace landing
// in the tabs layout; a split always has the terminal as its first pane.
// The chat landing is an open tab, so a split shows it as a pane and not only as
// the ×-less tab. The terminal needs no entry: it is always on screen when it is
// the landing, and one in the open set would linger as a closable Primary chip
// after a switch to chat-first.
function openLanding() { if (landingTab() !== "terminal") openTab(landingTab()); }

function defaultTab() { return layoutMode === "tabs" ? landingTab() : "terminal"; }

// Remember the active tab for this agent — except the terminal a split forces
// (cycleLayout): persisting it would turn the agent terminal-landing for good.
function rememberTab() {
  if (layoutMode !== "tabs" && activeTab === "terminal") delete perSessionTab[activeSessionId];
  else perSessionTab[activeSessionId] = activeTab;
}

function openTab(tabId) {
  if (!openTabsPerSession[activeSessionId]) openTabsPerSession[activeSessionId] = new Set();
  openTabsPerSession[activeSessionId].add(tabId);
}

function closeTab(tabId) {
  if (tabId.startsWith("shell:")) {
    closeShellTab(tabId);
    return;
  }
  if (tabId.startsWith("artifact:") || tabId.startsWith("file:")) {
    const session = sessions.find(s => s.id === activeSessionId);
    if (session) stopArtifactServer(session, tabId);
  }
  if (activeTab === "notes" || tabId === "notes") saveNotes();
  const open = openTabsPerSession[activeSessionId];
  if (open) open.delete(tabId);
  if (activeTab === tabId) activeTab = layoutMode === "tabs" ? landingTab() : "terminal";
  renderWorkHeader();
  renderWorkContent();
  deferredFit();
  saveUIState();
}

function switchTab(tabId) {
  if (activeTab === "notes") saveNotes();
  openTab(tabId);

  if (layoutMode !== "tabs") {
    activeTab = "terminal";
    renderWorkHeader();
    renderWorkContent();
    deferredFit();
    saveUIState();
    return;
  }

  if (tabId === activeTab) return;
  activeTab = tabId;
  renderWorkHeader();
  if (renderLastReply()) deferredFit(); // the strip is hidden over the chat view
  renderWorkContent();
  if (tabId === "terminal") {
    deferredFit();
    term.focus();
  } else if (tabId.startsWith("shell:")) {
    const key = `${activeSessionId}:${tabId}`;
    const shell = shellInstances.get(key);
    if (shell) {
      requestAnimationFrame(() => {
        shell.fitAddon.fit();
        shell.term.focus();
      });
    }
  }
  saveUIState();
}

// removeArtifact moved to artifacts.js.

// ═══ SVG ICONS ═══
function mkIcon(state, size) {
  const s = size || 14;
  const r = s * 0.38;
  const cx = s / 2;
  if (state === "working") {
    return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}"><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="#21262d" stroke-width="1.5"/><path d="M${cx} ${cx - r}a${r} ${r} 0 0 1 ${r} ${r}" fill="none" stroke="#58a6ff" stroke-width="1.5" stroke-linecap="round"/></svg>`;
  }
  if (state === "blocked") {
    return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}"><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="#f85149" stroke-width="1.5" stroke-dasharray="2.5 2.5"/></svg>`;
  }
  if (state === "done") {
    const cr = r * 0.45;
    return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}"><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="#3fb950" stroke-width="1.5"/><path d="M${cx - cr} ${cx}l${cr * 0.7} ${cr * 0.7} ${cr * 1.4} -${cr * 1.4}" fill="none" stroke="#3fb950" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }
  return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}"><circle cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke="#484f58" stroke-width="1.5" stroke-dasharray="2.5 2.5"/></svg>`;
}

// ═══ AGENT DECK (Zone A) ═══
// The four states the detector produces. A PATCH can store any string in
// `state`; markup (class names, sprites) is built from this name only.
const AGENT_STATES = new Set(["idle", "working", "blocked", "done"]);
function knownState(v) { return AGENT_STATES.has(v) ? v : "idle"; }
function getAgentIcon(s) {
  if (s.icon) return s.icon;
  const name = s.name || s.id;
  return name.slice(0, 2).toUpperCase();
}

function renderDeck() {
  typeof perfMark === "function" && perfMark("deck render");
  const el = document.getElementById("deck-groups");
  const statusMode = deckGroupBy === "status";
  const groups = getDeckSections();
  let html = "";
  let idx = 0;

  groups.forEach((g, gi) => {
    if (gi > 0 && html) html += '<div class="deck-sep"></div>';

    const groupKey = g.label.toLowerCase();
    // The pinned section is display-only: not editable, not a drop target, no
    // add/delete affordances — omit data-group-name AND data-group so neither
    // the rename handlers nor handleDrop can treat "📌 Pinned" as a real group.
    if (g.pinnedSection) {
      html += `<div class="deck-group deck-group-pinned">`;
      html += `<div class="deck-group-label">${esc(g.label)}</div>`;
      html += `<div class="deck-cards">`;
      g.items.forEach((s) => {
        idx++;
        html += mkDeckCard(s, idx, false);
      });
      html += `</div></div>`;
      return;
    }
    // In status mode the header is a state label (not editable / not a drop target);
    // omit data-group-name so the rename/contextmenu handlers don't bind to it.
    const labelAttrs = statusMode
      ? ` data-status="${esc(g.status)}"`
      : ` data-group-name="${esc(g.label)}"`;
    html += `<div class="deck-group${statusMode ? " deck-group-status" : ""}" data-group="${esc(groupKey)}">`;
    html += `<div class="deck-group-label"${labelAttrs}>${esc(g.label)}</div>`;
    html += `<div class="deck-cards">`;

    g.items.forEach((s) => {
      idx++;
      html += mkDeckCard(s, idx, !statusMode);
    });

    if (!statusMode) {
      const gc = groupConfig[g.label] || {};
      if (gc.expandable !== false) {
        html += `<div class="dk-add dk-add-sm" title="Add agent to ${esc(g.label)}" data-add-group="${esc(g.label)}">+</div>`;
      }
      // Empty, non-protected group → offer a visible delete button (no right-click
      // needed). A group whose only members are pinned (moved to the pinned
      // section) is NOT empty — deleteGroup would no-op on it anyway.
      const hasPinnedMember = sessions.some((s) => s.pinned && (s.group || "Workers").toLowerCase() === groupKey);
      if (g.items.length === 0 && g.stale.length === 0 && !hasPinnedMember && gc.expandable !== false) {
        html += `<div class="dk-del dk-add-sm" title="Delete empty group &quot;${esc(g.label)}&quot;" data-del-group="${esc(g.label)}">×</div>`;
      }
    }
    html += `</div>`;
    // The group's stale row: a click opens/closes it in place; the folded cards
    // render dimmed under the live ones only while open (a closed row takes no
    // Alt+N slots — see getDisplayOrder). View → Show Stale Agents opens all.
    if (g.stale.length) {
      const open = staleOpen(g);
      const key = staleKey(g);
      html += `<div class="deck-stale-row" data-stale-group="${esc(key)}" title="${open ? "Hide" : "Show"} ${deckStaleAfter === "never" ? "parked agents" : `agents untouched for ${esc(deckStaleAfter)} or parked`} (still running, nothing archived)${deckShowStale ? " — View → Show Stale Agents keeps them open" : ""}">${open ? "▾" : "▸"} ${esc(staleLabel(g))}</div>`;
      if (open) {
        html += `<div class="deck-cards deck-stale-cards">`;
        g.stale.forEach((s) => {
          idx++;
          html += mkDeckCard(s, idx, false);
        });
        html += `</div>`;
      }
    }
    html += `</div>`;
  });

  if (!statusMode) {
    // Global "+" button to create new group
    if (html) html += '<div class="deck-sep"></div>';
    html += `<div class="dk-add dk-add-sm dk-add-global" title="New group">+</div>`;
  }
  if (deckFilter === "needs" && !needsMeList().length) {
    html = `<div class="deck-empty">Nobody needs you right now</div>` + html;
  }

  el.innerHTML = html;
  renderNeedsMe();

  el.querySelectorAll(".dk[data-sid]").forEach((card) => {
    card.addEventListener("click", () => switchSession(card.dataset.sid));
  });
  el.querySelectorAll(".deck-stale-row[data-stale-group]").forEach((row) => row.addEventListener("click", () => {
    const key = row.dataset.staleGroup;
    // With Show Stale Agents on, a row click closes just this group by turning
    // the global off and remembering every OTHER open row — one click, one row.
    if (deckShowStale) {
      deckShowStale = false;
      for (const g of getDeckSections()) if (g.stale && g.stale.length && staleKey(g) !== key) deckStaleOpen.add(staleKey(g));
      deckStaleOpen.delete(key);
    } else if (deckStaleOpen.has(key)) deckStaleOpen.delete(key);
    else deckStaleOpen.add(key);
    renderDeck(); saveUIState();
  }));

  // ── Drag and drop (group axis only; status buckets aren't reorderable) ──
  if (!statusMode) initDeckDragAndDrop(el);

  el.querySelectorAll(".dk-add[data-add-group]").forEach((btn) => {
    btn.addEventListener("click", (e) => showAddPopover(e, btn.dataset.addGroup));
  });

  el.querySelectorAll(".dk-del[data-del-group]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteGroup(btn.dataset.delGroup);
    });
  });

  const globalAdd = el.querySelector(".dk-add-global");
  if (globalAdd) {
    globalAdd.addEventListener("click", (e) => showAddPopover(e, null));
  }

  el.querySelectorAll(".deck-group-label[data-group-name]").forEach((label) => {
    label.addEventListener("dblclick", () => {
      const oldName = label.dataset.groupName;
      const input = document.createElement("input");
      input.className = "deck-group-edit";
      input.value = oldName;
      input.spellcheck = false;
      label.textContent = "";
      label.appendChild(input);
      input.focus();
      input.select();
      const save = async () => {
        const newName = input.value.trim();
        if (newName && newName !== oldName) {
          // Match case-insensitively — the label may merge several casings.
          const toUpdate = sessions.filter((s) => (s.group || "Workers").toLowerCase() === oldName.toLowerCase());
          await Promise.all(toUpdate.map((s) => {
            s.group = newName;
            return fetch(`/api/sessions/${s.id}`, {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ group: newName }),
            });
          }));
          // Update persisted group list
          if (workspaceGroups) {
            const seen = new Set();
            const list = workspaceGroups
              .map((g) => g.toLowerCase() === oldName.toLowerCase() ? newName : g)
              .filter((g) => { const k = g.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
            await saveWorkspaceGroups(list, { user: true });
          }
        }
        await fetchSessions();
        render();
      };
      input.addEventListener("blur", save);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); input.blur(); }
        if (e.key === "Escape") { render(); }
      });
    });

    // Right-click to delete empty groups
    label.addEventListener("contextmenu", (e) => {
      const groupName = label.dataset.groupName;
      const groupItems = sessions.filter((s) => (s.group || "Workers").toLowerCase() === groupName.toLowerCase());
      if (groupItems.length > 0) return;
      e.preventDefault();
      const menu = document.getElementById("ctx-menu");
      menu.innerHTML = `<div class="cm-item danger" data-action="delete-group" data-group="${esc(groupName)}">Delete "${esc(groupName)}"</div>`;
      menu.style.display = "block";
      menu.style.left = e.clientX + "px";
      menu.style.top = e.clientY + "px";
      menu.querySelector(".cm-item").addEventListener("click", () => {
        hideCtxMenu();
        deleteGroup(groupName);
      });
    });
  });
}

function mkDeckCard(s, idx, allowDrag = true) {
  const state = knownState(s.state);
  const isActive = s.id === activeSessionId;
  const name = (s.name || s.id).toUpperCase();
  const code = getAgentIcon(s);
  const needs = needsMe(s);
  // Unseen done/blocked keep their loud tint + dot; once acked the card falls
  // back to a quiet outline (dk-acked) but the state label stays truthful —
  // "done" is still done until the pane actually does something new.
  const ackedClass = !needs && (state === "done" || state === "blocked") ? " dk-acked" : "";
  const stateClass = (state !== "idle" ? ` dk-${state}` : "") + ackedClass + (needs ? " dk-needs" : "");
  const activeClass = isActive ? " active" : "";

  const avBg = state === "working" ? "#1a2332" : state === "done" ? "#1a2e1a" : state === "blocked" ? "#2a1318" : "#363c46";
  const ring = state === "working" ? `<div class="dk-ring"></div>` : "";
  const dotColor = state === "done" ? "#3fb950" : state === "blocked" ? "#f85149" : "#8b949e";
  const dot = needs ? `<div class="dk-dot" style="background:${dotColor}"></div>` : "";

  let avatarInner;
  if (isExplorationTheme()) {
    avatarInner = renderThemeAvatar(s, "dk");
  } else {
    avatarInner = `${ring}<span class="dk-code">${esc(code)}</span>${dot}`;
  }
  const avatar = `<div class="dk-av" style="background:${avBg}">${avatarInner}</div>`;

  let sub, subClass;
  // `sub` is HTML: every piece of it is plain text escaped here (the substatus
  // carries words read off the pane).
  if (state === "done") { sub = esc((needs ? "needs review" : "done") + formatBackgroundSuffix(s)); subClass = "dk-sub-done"; }
  else if (state === "blocked") {
    sub = esc(isExplorationTheme() ? rpgBlockedLine(s) : (s.blockReason || "blocked"));
    subClass = "dk-sub-blocked";
  }
  else if (state === "working") { sub = esc(formatWorkingSubstatus(s)); subClass = "dk-sub-working"; }
  else { sub = esc("idle" + formatBackgroundSuffix(s)); subClass = "dk-sub-idle"; }

  // One age on the line: how long it has been waiting for me (attentionAt)
  // while it needs me, else the last transcript activity (claude's own record,
  // see server/transcript.js) — only when the agent isn't mid-turn; a working
  // agent's substatus already says what it is doing right now. All three
  // timestamps are spelled out in the tooltip.
  const age = state === "working" ? "" : needs ? (timeAgo(s.attentionAt) || timeAgo(s.transcript?.lastActivityAt)) : timeAgo(s.transcript?.lastActivityAt);
  if (age) sub += ` · ${esc(age)}`;
  // The agent's own handoff (`hadron checkpoint`): while it is idle or done,
  // "→ next" (or "⚠ blocked") is more useful than the bare state word.
  const cpLine = checkpointLine(s);
  if (cpLine && (state === "idle" || state === "done")) sub = `<span class="dk-cp">${esc(cpLine)}</span>${age ? ` · ${esc(age)}` : ""}`;

  const draggable = allowDrag ? ` draggable="true"` : "";
  const pin = (s.pinned ? `<span class="dk-pin" title="Pinned">📌</span>` : "") + (s.parked ? `<span class="dk-pin dk-parked" title="${s.pinned ? "Parked — folds into the stale row once unpinned (still running)" : "Parked — folded into the stale row until you unpark it (still running)"}">⏸</span>` : "")
    // The record file was unreadable at boot and this is the placeholder the
    // server wrote in its place — the agent is back (tmux kept), its
    // name/task/artifacts/notes are not. Shown until the agent is closed.
    + (s.recoveredFrom ? `<span class="dk-pin dk-recovered" title="${esc(`Record was unreadable at boot — placeholder written, name/task/artifacts/notes lost. Original kept as .hadron/agents/${s.recoveredFrom.file || "?"}`)}">⚠</span>` : "");
  const tip = cardTooltip(s);
  const titleAttr = tip ? ` title="${esc(tip)}"` : "";
  return `<div class="dk${stateClass}${activeClass}" data-sid="${s.id}"${draggable}${titleAttr} oncontextmenu="showCtxMenu(event,'${s.id}')">${avatar}<div class="dk-info"><div class="dk-name">${esc(name)}${pin}${contextBadge(s)}</div><div class="dk-sub ${subClass}">${sub}</div></div></div>`;
}

// ═══ DRAG AND DROP ═══
let draggedSessionId = null;

function initDeckDragAndDrop(el) {
  el.querySelectorAll(".dk[data-sid][draggable]").forEach((card) => {
    card.addEventListener("dragstart", (e) => {
      draggedSessionId = card.dataset.sid;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", card.dataset.sid);
      requestAnimationFrame(() => card.classList.add("dragging"));
    });

    card.addEventListener("dragend", () => {
      card.classList.remove("dragging");
      draggedSessionId = null;
      clearAllDragIndicators(el);
    });
  });

  // Dragover and drop on deck cards. The Pinned section and the stale rows
  // are display-only — skip them so they never paint a drop indicator they
  // cannot honour.
  const dndCards = [...el.querySelectorAll(".dk[data-sid]")].filter((c) => !c.closest(".deck-group-pinned, .deck-stale-cards"));
  dndCards.forEach((card) => {
    card.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      if (card.dataset.sid === draggedSessionId) return;
      clearAllDragIndicators(el);
      const rect = card.getBoundingClientRect();
      const midX = rect.left + rect.width / 2;
      if (e.clientX < midX) {
        card.classList.add("drag-over-left");
      } else {
        card.classList.add("drag-over-right");
      }
    });

    card.addEventListener("dragleave", () => {
      card.classList.remove("drag-over-left", "drag-over-right");
    });

    card.addEventListener("drop", (e) => {
      e.preventDefault();
      const sid = e.dataTransfer.getData("text/plain");
      if (!sid || sid === card.dataset.sid) { clearAllDragIndicators(el); return; }
      const rect = card.getBoundingClientRect();
      const midX = rect.left + rect.width / 2;
      const insertBefore = e.clientX < midX;
      const targetGroup = card.closest(".deck-group")?.dataset.group;
      handleDrop(sid, card.dataset.sid, insertBefore, targetGroup);
      clearAllDragIndicators(el);
    });
  });

  // Dragover and drop on deck-cards containers (for dropping at end of group)
  const dndContainers = [...el.querySelectorAll(".deck-cards")].filter((c) => !c.closest(".deck-group-pinned") && !c.classList.contains("deck-stale-cards"));
  dndContainers.forEach((container) => {
    container.addEventListener("dragover", (e) => {
      // Only handle if dragging over the container itself or the add button, not over a card
      if (e.target.closest(".dk[data-sid]")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      clearAllDragIndicators(el);
      container.classList.add("drag-over");
    });

    container.addEventListener("dragleave", (e) => {
      if (!container.contains(e.relatedTarget)) {
        container.classList.remove("drag-over");
      }
    });

    container.addEventListener("drop", (e) => {
      if (e.target.closest(".dk[data-sid]")) return;
      e.preventDefault();
      const sid = e.dataTransfer.getData("text/plain");
      if (!sid) { clearAllDragIndicators(el); return; }
      const groupEl = container.closest(".deck-group");
      const targetGroup = groupEl?.dataset.group;
      // Drop at end of group
      handleDrop(sid, null, false, targetGroup);
      clearAllDragIndicators(el);
    });
  });
}

function clearAllDragIndicators(el) {
  el.querySelectorAll(".drag-over-left, .drag-over-right").forEach((c) => {
    c.classList.remove("drag-over-left", "drag-over-right");
  });
  el.querySelectorAll(".drag-over").forEach((c) => c.classList.remove("drag-over"));
}

function handleDrop(draggedId, targetId, insertBefore, targetGroupKey) {
  const groups = getSessionGroups();
  // Find the target group by the lowercase key
  let targetGroup = null;
  for (const g of groups) {
    if (g.label.toLowerCase() === targetGroupKey) { targetGroup = g; break; }
  }
  if (!targetGroup) return;

  // Remove dragged session from its current group
  const draggedSession = sessions.find((s) => s.id === draggedId);
  if (!draggedSession) return;

  // Build new items list for target group
  let items = targetGroup.items.filter((s) => s.id !== draggedId);
  // Also remove from source group if different
  const sourceGroup = groups.find((g) => g.items.some((s) => s.id === draggedId));

  if (targetId) {
    const targetIdx = items.findIndex((s) => s.id === targetId);
    if (targetIdx === -1) {
      items.push(draggedSession);
    } else {
      items.splice(insertBefore ? targetIdx : targetIdx + 1, 0, draggedSession);
    }
  } else {
    // Drop at end
    items.push(draggedSession);
  }

  // Build the reorder payload: update sortOrder for all items in target group
  const order = items.map((s, i) => ({
    id: s.id,
    sortOrder: i,
    group: targetGroup.label,
  }));

  // If source group is different, also re-index the source group
  if (sourceGroup && sourceGroup.label !== targetGroup.label) {
    const sourceItems = sourceGroup.items.filter((s) => s.id !== draggedId);
    sourceItems.forEach((s, i) => {
      order.push({ id: s.id, sortOrder: i });
    });
  }

  // Optimistic update: apply locally
  for (const item of order) {
    const s = sessions.find((x) => x.id === item.id);
    if (s) {
      s.sortOrder = item.sortOrder;
      if (item.group !== undefined) s.group = item.group;
    }
  }
  syncGroupList();
  renderDeck();

  // Persist to server
  fetch("/api/sessions/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ order }),
  }).catch((err) => console.error("Failed to persist reorder:", err));
}

// ═══ CONTEXT PANEL (Zone C) ═══
// Titles for the file panel's folder groups. Each entry { key, path, label }
// starts as its label or last path segment; entries that share a title get
// parent segments appended from the end — one more each round — until they
// differ or run out: `retro — A`, `retro — B`, `retro — x/A`; a user label that
// collides keeps its basename (`retro — alpha`). Returns key → title.
function groupTitles(entries) {
  const segsOf = (p) => String(p || "").split("/").filter(Boolean);
  const byTitle = new Map();
  entries.forEach((e) => {
    const base = e.label || segsOf(e.path).pop() || e.path || "";
    if (!byTitle.has(base)) byTitle.set(base, []);
    byTitle.get(base).push(e);
  });
  const out = new Map();
  byTitle.forEach((list, base) => {
    if (list.length === 1) { out.set(list[0].key, base); return; }
    // The tail is the path minus the segment already shown as the title; a user
    // label that differs from the basename keeps the basename (that is what
    // separates `alpha` labelled "retro" from `retro` itself).
    const tails = list.map((e) => { const s = segsOf(e.path); return s[s.length - 1] === base ? s.slice(0, -1) : s; });
    const depth = list.map(() => 1);
    const sfx = (i) => tails[i].slice(Math.max(0, tails[i].length - depth[i])).join("/");
    // Grow only the entries that still collide, each by one segment, until every
    // suffix is distinct or the colliding ones have no more path to show.
    for (;;) {
      const counts = new Map();
      list.forEach((_, i) => counts.set(sfx(i), (counts.get(sfx(i)) || 0) + 1));
      let grew = false;
      list.forEach((_, i) => { if (counts.get(sfx(i)) > 1 && depth[i] < tails[i].length) { depth[i]++; grew = true; } });
      if (!grew) break;
    }
    list.forEach((e, i) => { const s = sfx(i); out.set(e.key, s ? `${base} — ${s}` : base); });
  });
  return out;
}

function renderRightPanel() {
  const el = document.getElementById("right");
  const activeSession = sessions.find((s) => s.id === activeSessionId);
  if (!activeSession) { el.innerHTML = ""; return; }

  const artHtml = buildArtifactsSection(activeSession);
  const noteVal = activeSession.notes || "";
  const notesHtml = `<div class="rp-hdr rp-hdr-notes" title="Double-click to expand">Notes</div><div style="flex:1;display:flex;min-height:80px"><textarea class="rp-notes-area" id="rp-notes-textarea" placeholder="Write notes here..." oninput="saveRpNotes()">${esc(noteVal)}</textarea></div>`;

  el.innerHTML = `
    <div class="rp-section" style="flex:2;min-height:40px"><div class="rp-body">${artHtml}</div></div>
    <div class="rp-section" style="flex:1;min-height:60px;display:flex;flex-direction:column">${notesHtml}</div>
  `;

  el.querySelectorAll(".af[data-art-idx]").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.classList.contains("af-rm")) return;
      switchTab(`artifact:${row.dataset.artIdx}`);
    });
  });

  // Scoped to the artifact rows: the Core row's × is an `.af-rm` too (same
  // look) but a hide, not a delete — it must never reach removeArtifact.
  el.querySelectorAll(".af-rm[data-art-rm]").forEach((x) => {
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      removeArtifact(parseInt(x.dataset.artRm));
    });
  });

  el.querySelectorAll(".af-group-hdr").forEach((hdr) => {
    hdr.addEventListener("click", () => {
      const group = hdr.parentElement;
      // Dir artifact group: toggle goes through the dir-artifact state (default
      // from the artifact's `open` flag) and re-renders — expanding is what starts
      // the child fetch. The × inside the header stops propagation before this.
      const dirArt = group.dataset.afDirart;
      if (dirArt !== undefined) {
        toggleDirArtifact(activeSession.id, dirArt);
        return;
      }
      const isOpen = group.classList.toggle("open");
      const dirIcon = hdr.querySelector(".af-dir-icon");
      if (dirIcon) dirIcon.innerHTML = folderIcon(isOpen, 15);
      // Remember the toggle so the 3s deck refresh doesn't undo it: the set
      // holds the deviation from the group's default (open for folders,
      // closed for Changed / Core).
      const dir = group.dataset.afDir;
      if (dir) {
        const set = (collapsedArtFolders[activeSession.id] ||= new Set());
        const closedByDefault = group.dataset.afDefault === "closed";
        if (isOpen === closedByDefault) set.add(dir); else set.delete(dir);
        noteArtFolderToggle(activeSession.id, dir);
      }
    });
  });

  // Ephemeral children of a dir artifact: open as a `file:` tab, never an artifact.
  el.querySelectorAll(".af[data-file-path]").forEach((row) => {
    row.addEventListener("click", () => switchTab(`file:${row.dataset.filePath}`));
  });
  // Core rows: pin (becomes a file artifact — the row moves to Pinned) or hide.
  el.querySelectorAll("[data-core-pin]").forEach((x) => {
    x.addEventListener("click", (e) => { e.stopPropagation(); addArtifact("file", x.dataset.corePin, undefined, x.dataset.corePin); });
  });
  el.querySelectorAll("[data-core-dismiss]").forEach((x) => {
    x.addEventListener("click", (e) => { e.stopPropagation(); dismissCoreFile(x.dataset.coreDismiss); });
  });

  const chgBtn = document.getElementById("af-changes-btn");
  if (chgBtn) chgBtn.addEventListener("click", () => switchTab("changes"));
  const chatBtn = document.getElementById("af-chat-btn");
  if (chatBtn) chatBtn.addEventListener("click", () => switchTab("chat"));
  const termBtn = document.getElementById("af-term-btn");
  if (termBtn) termBtn.addEventListener("click", () => switchTab("terminal"));
  const addBtn = document.getElementById("af-add-btn");
  if (addBtn) {
    addBtn.addEventListener("click", (e) => showArtifactPopover(e));
  }

  // Related agent expand/collapse
  el.querySelectorAll(".ra-expandable").forEach((row) => {
    row.addEventListener("click", (e) => {
      if (e.target.classList.contains("ra-rm") || e.target.classList.contains("ra-name")) return;
      const rid = row.dataset.raId;
      const artsDiv = el.querySelector(`.ra-arts[data-ra-arts="${rid}"]`);
      if (artsDiv) {
        const isOpen = artsDiv.classList.toggle("open");
        row.querySelector(".ra-arrow").innerHTML = isOpen ? "&#9660;" : "&#9654;";
      }
    });
  });

  // Related agent name click → switch; Shift+click → side-by-side
  el.querySelectorAll(".ra-name[data-ra-switch]").forEach((name) => {
    name.addEventListener("click", (e) => {
      e.stopPropagation();
      const rid = name.dataset.raSwitch;
      if (e.shiftKey) {
        layoutMode = "vsplit";
        perSessionLayout[activeSessionId] = "vsplit";
        const shellId = `ra-${rid}`;
        if (!openTabsPerSession[activeSessionId]) openTabsPerSession[activeSessionId] = new Set();
        openTabsPerSession[activeSessionId].add(`shell:${shellId}`);
        activeTab = "terminal";
        saveUIState();
        render();
      } else {
        switchSession(rid);
      }
    });
    name.title = "Click to switch · Shift+click for side-by-side";
  });

  // Related agent remove
  el.querySelectorAll(".ra-rm[data-ra-rm]").forEach((x) => {
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      removeRelatedAgent(x.dataset.raRm);
    });
  });

  // Related agent artifact click → open in current agent's work area
  el.querySelectorAll(".ra-art-item").forEach((item) => {
    item.addEventListener("click", async () => {
      const agentId = item.dataset.raArtAgent;
      const artIdx = parseInt(item.dataset.raArtIdx);
      const relAgent = sessions.find(s => s.id === agentId);
      if (!relAgent) return;
      const art = (relAgent.artifacts || [])[artIdx];
      if (!art) return;
      const curSession = sessions.find(s => s.id === activeSessionId);
      if (!curSession) return;
      const existingIdx = (curSession.artifacts || []).findIndex(a => a.value === art.value);
      if (existingIdx >= 0) {
        switchTab(`artifact:${existingIdx}`);
      } else {
        await addArtifact(art.type || "file", art.value, art.label || art.value.split("/").pop());
      }
    });
  });

  // Add related agent button
  const raAddBtn = document.getElementById("ra-add-btn");
  if (raAddBtn) {
    raAddBtn.addEventListener("click", (e) => showRelatedAgentPopover(e));
  }

  const notesHdr = el.querySelector(".rp-hdr-notes");
  if (notesHdr) {
    notesHdr.addEventListener("dblclick", () => switchTab("notes"));
    notesHdr.style.cursor = "pointer";
  }
}

// Sentinel key in collapsedArtFolders for the Changed section (never a real dir).
// Changed and Core are collapsed by DEFAULT, so for these two keys membership
// means "the user opened it" (the toggle handler inverts on data-af-default).
const CHANGED_GROUP = "//changed";

// "Changed · N": files this agent's claude session wrote (server `files`,
// from the transcript's Edit/Write tool calls — attributed per session, so
// two agents in one cwd are told apart). Newest write first, path relative to
// the agent's cwd, writes count + age on the right; a click opens the file as
// an ephemeral tab, nothing is pinned. Absent until the session has written
// something; "…" on the header while a long transcript is still being read.
const CORE_GROUP = "//core";
// Other live agents that wrote the same file this session: Map path → [names].
// Every session's `changed` list rides the token-bearing session list, so the
// overlap is computed here — no extra request, no server-side join.
function otherWriters(activeSession) {
  const out = new Map();
  for (const s of sessions) {
    if (s.id === activeSession.id || s.archived || !s.files || !Array.isArray(s.files.changed)) continue;
    for (const e of s.files.changed) {
      if (!out.has(e.path)) out.set(e.path, []);
      out.get(e.path).push(s.name || s.id);
    }
  }
  return out;
}
function buildCoreSection(activeSession) {
  const f = activeSession.files;
  if (!f || !Array.isArray(f.core) || !f.core.length) return "";
  const cwd = activeSession.cwd ? activeSession.cwd.replace(/\/+$/, "") + "/" : null;
  const opened = (collapsedArtFolders[activeSession.id] || new Set()).has(CORE_GROUP);
  let html = `<div class="af-group af-core${opened ? " open" : ""}" data-af-dir="${CORE_GROUP}" data-af-default="closed">`;
  html += `<div class="af-group-hdr" title="The files this session keeps coming back to, ranked by reads and writes in its transcript. Hover a row to pin it (moves to Pinned) or hide it."><span class="af-arrow">&#9654;</span> <span class="af-label">Core</span><span class="af-count">${f.core.length}${f.truncated || f.partial ? "+" : ""}</span>${coreDismissErr[activeSession.id] ? `<span class="af-core-err" title="${esc(coreDismissErr[activeSession.id])}">!</span>` : ""}</div>`;
  html += `<div class="af-group-body">`;
  f.core.forEach((e) => {
    const rel = cwd && e.path.startsWith(cwd) ? e.path.slice(cwd.length) : e.path;
    const name = e.path.split("/").pop();
    const heat = `${e.writes ? `${e.writes} write${e.writes === 1 ? "" : "s"}` : ""}${e.writes && e.reads ? ", " : ""}${e.reads ? `${e.reads} read${e.reads === 1 ? "" : "s"}` : ""}`;
    html += `<div class="af af-file-eph af-core-row" data-file-path="${esc(e.path)}" title="${esc(e.path)}\n${heat}"><span class="af-i">${fileIcon(name, 15)}</span><span class="af-label">${esc(rel)}</span><span class="af-sub">${e.writes + e.reads}× ${esc(timeAgo(e.lastAt))}</span><span class="af-core-pin" data-core-pin="${esc(e.path)}" title="Pin — keep this file in the panel">📌</span><span class="af-rm" data-core-dismiss="${esc(e.path)}" title="Hide from Core">×</span></div>`;
  });
  html += `</div></div>`;
  return html;
}
// The server's cap on coreDismissed (server/index.js CORE_DISMISSED_MAX); the
// list never expires on its own, so past the cap the oldest hides are let go.
const CORE_DISMISSED_MAX = 200;
const coreDismissErr = {}; // sessionId → last rejected hide's message (shown in the Core header)
async function dismissCoreFile(path) {
  const sessionId = activeSessionId;
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return;
  // The PATCH replaces the list whole, so build it from the local state and
  // update that state BEFORE the round trip: two quick hides must not each
  // start from the same old list and drop one another. Rolled back on failure.
  const before = s.coreDismissed || [];
  const list = [...new Set([...before, path])].slice(-CORE_DISMISSED_MAX);
  s.coreDismissed = list;
  if (s.files && Array.isArray(s.files.core)) s.files.core = s.files.core.filter((e) => e.path !== path);
  delete coreDismissErr[sessionId];
  render();
  let res, msg = "";
  try {
    res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ coreDismissed: list }) });
    if (!res.ok) msg = (await res.json().catch(() => ({}))).error || `HTTP ${res.status}`;
  } catch (e) { msg = e.message || "network error"; }
  if (!msg) return;
  // Rejected: put the row back and say why in the Core header.
  s.coreDismissed = before;
  coreDismissErr[sessionId] = `could not hide ${path.split("/").pop()}: ${msg}`;
  await fetchSessions();
  render();
}
// ── Changes view (tab "changes") ─────────────────────────────────────────
// Git's picture of the agent's cwd, from /api/sessions/:id/changes: rows with
// status, +/−, a dot for files this session's transcript wrote; a row opens
// its unified diff under the list. Polled every few seconds while shown; the
// selected file and scroll survive the refresh (the list is re-rendered only
// when its content changed).
const CHANGES_POLL_MS = 4000;
const changesSel = {};   // sessionId → selected repo-relative path
const changesPolls = new WeakMap(); // container → interval id
function stopChangesPoll(el) { const t = changesPolls.get(el); if (t) { clearInterval(t); changesPolls.delete(el); } }
function renderChangesView(el, s) {
  stopChangesPoll(el);
  if (!s) return;
  const sessionId = s.id;
  el.innerHTML = `<div class="chg"><div class="chg-hdr"><span class="chg-title">Changes</span><span class="chg-branch"></span><span class="chg-note"></span></div><div class="chg-list"><div class="chg-empty">Reading git status…</div></div><div class="chg-diff-wrap" hidden><div class="chg-diff-hdr"><span class="chg-diff-path"></span><span class="chg-diff-close" title="Close diff">×</span></div><pre class="chg-diff"></pre></div></div>`;
  let lastKey = null;
  const refresh = async () => {
    if (!el.isConnected) { stopChangesPoll(el); return; }
    let data;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/changes`);
      if (!r.ok) { el.querySelector(".chg-list").innerHTML = `<div class="chg-empty">${esc(r.status === 401 ? "Sign in with the token to see changes" : `could not read changes (HTTP ${r.status})`)}</div>`; return; }
      data = await r.json();
    } catch { return; }
    if (!el.isConnected) return;
    const key = JSON.stringify(data);
    if (key === lastKey) return;
    lastKey = key;
    const branchEl = el.querySelector(".chg-branch"), noteEl = el.querySelector(".chg-note"), list = el.querySelector(".chg-list");
    if (!data.root) {
      branchEl.textContent = "";
      noteEl.textContent = "";
      list.innerHTML = `<div class="chg-empty">${esc(data.cwd || "this agent's directory")} is not inside a git repository</div>`;
      return;
    }
    branchEl.textContent = data.branch ? `⎇ ${data.branch}` : "";
    branchEl.title = data.root;
    noteEl.textContent = data.error ? data.error : data.truncated ? `${data.total} files (showing ${data.files.length})` : `${data.total} file${data.total === 1 ? "" : "s"}`;
    if (data.error) { list.innerHTML = `<div class="chg-empty chg-error">${esc(data.error)} — the change set is unknown, not empty</div>`; el.querySelector(".chg-diff-wrap").hidden = true; return; }
    if (!data.files.length) { list.innerHTML = `<div class="chg-empty">Working tree clean — nothing differs from HEAD</div>`; el.querySelector(".chg-diff-wrap").hidden = true; return; }
    const sel = changesSel[sessionId];
    let html = "";
    for (const f of data.files) {
      const nums = f.add === null && f.del === null ? `<span class="chg-bin">binary</span>` : `${f.add ? `<span class="chg-add">+${f.add}</span>` : ""}${f.del ? `<span class="chg-del">−${f.del}</span>` : ""}`;
      const name = f.path.split("/").pop(), dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/") + 1) : "";
      html += `<div class="chg-row${sel === f.path ? " sel" : ""}" data-chg-path="${esc(f.path)}" title="${esc(f.path)}${f.from ? ` (was ${esc(f.from)})` : ""} — ${esc(f.status)}${f.touched ? ", written by this session" : ""}"><span class="chg-st chg-st-${esc(f.status)}">${esc(f.status[0].toUpperCase())}</span><span class="chg-path"><span class="chg-dir">${esc(dir)}</span>${esc(name)}</span>${f.touched ? `<span class="chg-touched" title="This session wrote it">●</span>` : ""}<span class="chg-nums">${nums}</span></div>`;
    }
    list.innerHTML = html;
    list.querySelectorAll(".chg-row").forEach((row) => row.addEventListener("click", () => { changesSel[sessionId] = row.dataset.chgPath; list.querySelectorAll(".chg-row").forEach((r) => r.classList.toggle("sel", r === row)); showDiff(row.dataset.chgPath); }));
    if (sel && data.files.some((f) => f.path === sel)) showDiff(sel);
    else if (sel) { delete changesSel[sessionId]; el.querySelector(".chg-diff-wrap").hidden = true; }
  };
  const showDiff = async (path) => {
    const wrap = el.querySelector(".chg-diff-wrap"), pre = el.querySelector(".chg-diff");
    wrap.hidden = false;
    el.querySelector(".chg-diff-path").textContent = path;
    let d;
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/changes/diff?path=${encodeURIComponent(path)}`);
      d = r.ok ? await r.json() : { error: (await r.json().catch(() => ({}))).error || `HTTP ${r.status}` };
    } catch (e) { d = { error: e.message }; }
    if (changesSel[sessionId] !== path || !el.isConnected) return;
    if (d.error) { pre.innerHTML = `<span class="chg-empty">${esc(d.error)}</span>`; return; }
    const lines = (d.diff || "").split("\n");
    pre.innerHTML = lines.map((l) => {
      const cls = l.startsWith("+++") || l.startsWith("---") ? "chg-l-hdr" : l.startsWith("@@") ? "chg-l-hunk" : l.startsWith("+") ? "chg-l-add" : l.startsWith("-") ? "chg-l-del" : l.startsWith("diff ") || l.startsWith("index ") || l.startsWith("new file") || l.startsWith("deleted file") ? "chg-l-meta" : "";
      return `<span class="${cls}">${esc(l)}</span>`;
    }).join("\n") + (d.truncated ? `\n<span class="chg-l-meta">… diff truncated (over 512 KB)</span>` : "") + (!d.diff ? `<span class="chg-empty">no textual diff (binary, or identical to HEAD)</span>` : "");
  };
  el.querySelector(".chg-diff-close").addEventListener("click", () => { delete changesSel[sessionId]; el.querySelector(".chg-diff-wrap").hidden = true; el.querySelectorAll(".chg-row.sel").forEach((r) => r.classList.remove("sel")); });
  refresh();
  changesPolls.set(el, setInterval(refresh, CHANGES_POLL_MS));
}

function buildChangedSection(activeSession) {
  const f = activeSession.files;
  if (!f || !Array.isArray(f.changed) || !f.changed.length) return "";
  const cwd = activeSession.cwd ? activeSession.cwd.replace(/\/+$/, "") + "/" : null;
  const others = otherWriters(activeSession);
  const opened = (collapsedArtFolders[activeSession.id] || new Set()).has(CHANGED_GROUP);
  let html = `<div class="af-group af-changed${opened ? " open" : ""}" data-af-dir="${CHANGED_GROUP}" data-af-default="closed">`;
  html += `<div class="af-group-hdr"><span class="af-arrow">&#9654;</span> <span class="af-label">Changed</span><span class="af-count" title="${f.total} file${f.total === 1 ? "" : "s"} written this session${f.truncated ? " (at least — the list was capped)" : ""}${f.partial ? " (a record was too large to read — some writes may be missing)" : ""}${f.complete ? "" : " (still reading the transcript)"}">${f.total}${f.truncated || f.partial ? "+" : ""}${f.complete ? "" : "…"}</span></div>`;
  html += `<div class="af-group-body">`;
  f.changed.forEach((e) => {
    const rel = cwd && e.path.startsWith(cwd) ? e.path.slice(cwd.length) : e.path;
    const name = e.path.split("/").pop();
    const age = timeAgo(e.lastWriteAt);
    const also = others.get(e.path);
    const alsoShort = also && also.length > 2 ? `${also.slice(0, 2).join(", ")} +${also.length - 2}` : also ? also.join(", ") : "";
    const alsoHtml = also ? `<span class="af-also" title="Also written by ${esc(also.join(", "))} this session — two agents on one file">also ${esc(alsoShort)}</span>` : "";
    html += `<div class="af af-file-eph af-changed-row" data-file-path="${esc(e.path)}" title="${esc(e.path)}\n${e.writes} write${e.writes === 1 ? "" : "s"}${e.reads ? `, ${e.reads} read${e.reads === 1 ? "" : "s"}` : ""}${also ? `\nalso written by ${esc(also.join(", "))}` : ""}"><span class="af-i">${fileIcon(name, 15)}</span><span class="af-label">${esc(rel)}</span>${alsoHtml}<span class="af-sub">${e.writes > 1 ? `${e.writes}× ` : ""}${esc(age)}</span></div>`;
  });
  html += `</div></div>`;
  return html;
}

function buildArtifactsSection(activeSession) {
  // Pinned (what the operator or the agent pinned: the artifacts) on top —
  // it is the curated list; Changed (what the session wrote) and Core (what
  // it keeps returning to) follow, collapsed until opened, so a busy session's
  // transcript never pushes the pins out of view.
  let html = `<div class="rp-hdr" title="Files, folders and URLs pinned to this agent — by you here, or by the agent with \`hadron artifacts pin\`">Pinned</div>`;
  const artifacts = activeSession.artifacts || [];

  // ── Dir artifacts (type "dir"): live folder groups ──
  // Collapsed by default (artifact `open: true` flips the default; the user's toggle
  // persists in collapsedArtFolders). When EXPANDED, children come from the browse
  // API on the deck cadence (dirArtChildren in artifacts.js caches + refreshes);
  // collapsed groups cost zero fetches. A file artifact directly under a dir
  // artifact belongs to that group whether it is open or collapsed — claimed away
  // from the classic display-grouping below, so the folder is never drawn twice
  // (prod 2026-10-09: `retros` collapsed + a second `retros` holding the pinned
  // files). Collapsed, the header counts them (`retros · 2📌`).
  const claimed = new Set(); // artifact indexes that render inside a dir group
  const dirArts = []; // { idx, art, dirPath, inside: [{ art, idx, filename }] }
  artifacts.forEach((a, idx) => {
    if (a.type !== "dir") return;
    const dirPath = a.value || "";
    // File artifacts living directly under this dir (non-recursive), matched on
    // the full parent path — both sides are the resolved absolute form.
    const inside = [];
    artifacts.forEach((fa, fi) => {
      if ((fa.type ?? "file") !== "file" || !fa.value) return;
      const li = fa.value.lastIndexOf("/");
      if (li > 0 && fa.value.slice(0, li) === dirPath) inside.push({ art: fa, idx: fi, filename: fa.value.slice(li + 1) });
    });
    inside.forEach(({ idx: fi }) => claimed.add(fi));
    dirArts.push({ idx, art: a, dirPath, inside });
  });

  // ── Classic display-grouping of individually added files ──
  const groups = new Map(); // dir -> [{art, idx}]
  const topLevel = []; // artifacts with no dir or single segment
  artifacts.forEach((a, i) => {
    if (a.type === "dir" || claimed.has(i)) return;
    if (a.type === "url") { topLevel.push({ art: a, idx: i }); return; }
    const parts = (a.value || "").split("/");
    if (parts.length <= 1) { topLevel.push({ art: a, idx: i }); return; }
    const filename = parts.pop();
    const dir = parts.join("/");
    if (!groups.has(dir)) groups.set(dir, []);
    groups.get(dir).push({ art: a, idx: i, filename });
  });
  groups.forEach((items, dir) => {
    // Single file in dir — show flat, not grouped
    if (items.length === 1) { topLevel.push(items[0]); groups.delete(dir); }
  });

  // Group titles — dir artifacts and display groups titled together: a folder's
  // name (a user label wins), and when two collide, path segments are added
  // from the end until they differ: `retro — A`, `retro — B`, `retro — x/A`.
  // The full path is always the header's tooltip.
  const titles = groupTitles([
    ...dirArts.map((d) => ({ key: `dirart:${d.idx}`, path: d.dirPath, label: d.art.label })),
    ...[...groups.keys()].map((dir) => ({ key: `dir:${dir}`, path: dir })),
  ]);

  dirArts.forEach(({ idx, art: a, dirPath, inside }) => {
    const open = dirArtIsOpen(activeSession.id, a);
    const dirName = titles.get(`dirart:${idx}`);
    const pinRow = ({ art: fa, idx: fi, filename }) =>
      `<div class="af af-pinned-in-dir" data-art-idx="${fi}"><span class="af-i">${fileIcon(filename, 15)}</span><span class="af-label">${esc(fa.label || filename)}</span><span class="af-pin-mark" title="Pinned on its own">📌</span><span class="af-rm" data-art-rm="${fi}" title="Remove">×</span></div>`;

    let bodyHtml = "";
    let badge = "";
    if (open) {
      const entry = dirArtChildren(activeSession.id, dirPath);
      if (entry.entries) {
        const fileCount = entry.entries.filter((c) => c.type === "file").length;
        badge = `<span class="af-count">${fileCount}</span>`;
        const artByPath = new Map(inside.map((x) => [x.filename, x]));
        entry.entries.forEach((child) => {
          if (child.type === "dir") {
            // v1: subdirs are inert rows with a count — no recursion.
            bodyHtml += `<div class="af af-dir-sub"><span class="af-i">${folderIcon(false, 15)}</span><span class="af-label">${esc(child.name)}</span><span class="af-count">${child.count ?? ""}</span></div>`;
            return;
          }
          const hit = artByPath.get(child.name);
          if (hit) {
            // Also an individual artifact → render as the artifact row (once).
            artByPath.delete(child.name);
            bodyHtml += pinRow(hit);
          } else {
            // Plain child file → ephemeral `file:` tab on click, no artifact created.
            bodyHtml += `<div class="af af-file-eph" data-file-path="${esc(dirPath + "/" + child.name)}"><span class="af-i">${fileIcon(child.name, 15)}</span><span class="af-label">${esc(child.name)}</span></div>`;
          }
        });
        // A pin whose file is gone from the listing (deleted, renamed) is still a
        // pin — shown here, never hidden, so it can be opened (missing) or removed.
        artByPath.forEach((x) => { bodyHtml += pinRow(x); });
        if (!entry.entries.length && !artByPath.size) bodyHtml += `<div class="af-dir-empty">empty</div>`;
      } else {
        // Listing not here yet (first fetch in flight, or failed) — still show the
        // file artifacts we already know live in this dir, plus a status line.
        inside.forEach((x) => { bodyHtml += pinRow(x); });
        bodyHtml += `<div class="af-dir-empty">${entry.error ? "could not list folder" : "loading…"}</div>`;
      }
    } else if (inside.length) {
      badge = `<span class="af-count af-pin-count" title="${inside.length} pinned file${inside.length === 1 ? "" : "s"} inside — expand to see them">${inside.length}📌</span>`;
    }

    html += `<div class="af-group af-dirart${open ? " open" : ""}" data-af-dirart="${esc(dirPath)}">`;
    html += `<div class="af-group-hdr" title="${esc(dirPath)}"><span class="af-arrow">&#9654;</span><span class="af-dir-icon">${folderIcon(open, 15)}</span> <span class="af-label">${esc(dirName)}</span>${badge}<span class="af-rm" data-art-rm="${idx}" title="Remove folder (files untouched)">×</span></div>`;
    html += `<div class="af-group-body">${bodyHtml}</div></div>`;
  });

  // Render directory groups
  groups.forEach((items, dir) => {
    const dirName = titles.get(`dir:${dir}`);
    const collapsed = (collapsedArtFolders[activeSession.id] || new Set()).has(dir);
    html += `<div class="af-group${collapsed ? "" : " open"}" data-af-dir="${esc(dir)}">`;
    html += `<div class="af-group-hdr" title="${esc(dir)}"><span class="af-arrow">&#9654;</span><span class="af-dir-icon">${folderIcon(!collapsed, 15)}</span> ${esc(dirName)}</div>`;
    html += `<div class="af-group-body">`;
    items.forEach(({ art, idx, filename }) => {
      const icon = fileIcon(filename, 15);
      html += `<div class="af" data-art-idx="${idx}"><span class="af-i">${icon}</span><span class="af-label">${esc(art.label || filename)}</span><span class="af-rm" data-art-rm="${idx}" title="Remove">×</span></div>`;
    });
    html += `</div></div>`;
  });

  // Render top-level artifacts
  topLevel.forEach(({ art, idx, filename: fn }) => {
    const name = fn || (art.value ? art.value.split("/").pop() : "");
    const icon = art.type === "url"
      ? `<svg width="15" height="15" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" stroke="#58a6ff" stroke-width="1"/><ellipse cx="8" cy="8" rx="3" ry="6.5" stroke="#58a6ff" stroke-width="0.8"/><line x1="1.5" y1="8" x2="14.5" y2="8" stroke="#58a6ff" stroke-width="0.8"/></svg>`
      : fileIcon(name, 15);
    // esc() BOTH branches — url labels/values are user/agent input like any other.
    const label = art.type === "url" ? esc(art.label || art.value) : esc(art.label || name);
    html += `<div class="af" data-art-idx="${idx}"><span class="af-i">${icon}</span><span class="af-label">${label}</span><span class="af-rm" data-art-rm="${idx}" title="Remove">×</span></div>`;
  });

  html += `<div class="af-add" id="af-add-btn" tabindex="0">+ pin a file</div>`;
  // The landing tab is already open, so the button offers the OTHER view:
  // chat-first shows "⌨ Primary" (the terminal, opened on demand), the
  // terminal-first layout shows "💬 Chat" as before.
  if (chatFirst) html += `<div class="af-add af-term-btn" id="af-term-btn" tabindex="0" title="The agent's terminal — claude's own screen: permission dialogs, raw output, typing straight into the pane (opens as the Primary tab)">⌨ Primary</div>`;
  else html += `<div class="af-add af-chat-btn" id="af-chat-btn" tabindex="0" title="The conversation as claude recorded it: prompts, replies, tool calls with their results, with a composer to reply (the terminal stays the Primary tab)">💬 Chat</div>`;
  html += `<div class="af-add af-changes-btn" id="af-changes-btn" tabindex="0" title="What git sees in this agent's directory: changed files with +/− and a diff per file (read-only)">⎇ Changes</div>`;


  // Changed and Core (what the transcript says), collapsed by default, then Related
  html += buildChangedSection(activeSession);
  html += buildCoreSection(activeSession);
  html += `<div class="rp-hdr rp-hdr-related" style="margin-top:12px">Related</div>`;
  const related = activeSession.relatedAgents || [];
  related.forEach((rid) => {
    const rel = sessions.find((s) => s.id === rid);
    if (!rel) return;
    const relArts = rel.artifacts || [];
    const stateIcon = mkIcon(rel.state, 12);
    const hasArts = relArts.length > 0;
    html += `<div class="ra-agent${hasArts ? " ra-expandable" : ""}" data-ra-id="${esc(rid)}">`;
    html += `<span class="ra-arrow">${hasArts ? "&#9654;" : ""}</span>`;
    html += `<span class="ra-icon">${stateIcon}</span>`;
    html += `<span class="ra-name" data-ra-switch="${esc(rid)}" title="Click to switch">${esc(rel.name.toUpperCase())}</span>`;
    html += `<span class="ra-rm" data-ra-rm="${esc(rid)}" title="Remove">×</span>`;
    html += `</div>`;
    if (hasArts) {
      html += `<div class="ra-arts" data-ra-arts="${esc(rid)}">`;
      relArts.forEach((art, ai) => {
        const artIcon = art.type === "url" ? `<span class="ext-badge" style="background:#58a6ff">URL</span>` : fileExtIcon(art.value);
        const artLabel = art.label || (art.type === "url" ? art.value : art.value.split("/").pop());
        html += `<div class="af ra-art-item" data-ra-art-agent="${esc(rid)}" data-ra-art-idx="${ai}"><span class="af-i">${artIcon}</span><span class="af-label">${esc(artLabel)}</span></div>`;
      });
      html += `</div>`;
    }
  });
  html += `<div class="af-add" id="ra-add-btn" tabindex="0">+ add related agent</div>`;

  return html;
}

// ═══ NOTES ═══
function saveRpNotes() {
  const textarea = document.getElementById("rp-notes-textarea");
  if (!textarea) return;
  const val = textarea.value;
  const s = sessions.find((s) => s.id === activeSessionId);
  if (s) s.notes = val;
  const main = document.getElementById("notes-textarea");
  if (main && main !== document.activeElement) main.value = val;
  debounceSaveNotes(val);
}

function debounceSaveNotes(val) {
  clearTimeout(notesSaveTimer);
  notesSaveTimer = setTimeout(() => {
    fetch(`/api/sessions/${encodeURIComponent(activeSessionId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notes: val }),
    });
  }, 500);
}

// ═══ UTILITIES ═══
function shortenPath(p) {
  if (!p) return "";
  return p.replace(/^\/home\/[^/]+\//, "~/");
}

function formatDuration(ms) {
  const m = Math.floor(ms / 60000);
  return m < 60 ? m + "m" : Math.floor(m / 60) + "h" + (m % 60) + "m";
}

// "3m" / "2h" / "5d" since an ISO timestamp; "" when unknown or in the future.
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

function firstLine(text, max = 160) {
  const line = String(text || "").split("\n").map((l) => l.trim()).find((l) => l) || "";
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

// Card tooltip: what the agent was asked and what it last said (transcript
// summary from the server; absent for shell agents and unknown sessions),
// then the three timestamps — last activity, waiting since, last looked at.
function transcriptTooltip(s) {
  const t = s.transcript;
  if (!t) return "";
  const parts = [];
  if (t.title) parts.push(t.title);
  if (t.lastPrompt) parts.push(`› ${firstLine(t.lastPrompt.text, 200)}`);
  if (t.lastReply) parts.push(firstLine(t.lastReply.text, 300) + (t.lastReply.truncated && !firstLine(t.lastReply.text, 300).endsWith("…") ? "…" : ""));
  return parts.join("\n");
}
function timestampsLine(s) {
  const parts = [];
  const act = timeAgo(s.transcript?.lastActivityAt);
  if (act) parts.push(`last activity ${act}`);
  const wait = timeAgo(s.attentionAt);
  if (wait) parts.push(needsMe(s) ? `waiting for you ${wait}` : `last needed you ${wait}`);
  const seen = timeAgo(s.ackAt);
  if (seen) parts.push(`you last looked or answered ${seen}`);
  if (s.parked) parts.push("parked");
  return parts.join(" · ");
}
// Context badge: "N%" next to the name — how full the agent's context window
// is (server/index.js contextWire: claude's own footer percentage while the
// pane shows one, else the transcript's last usage against the model's
// window). The colour comes from the server too (`level`): amber / red by
// tokens of headroom before auto-compact, so a 1M window is not misread.
function contextBadge(s) {
  const c = s.context;
  if (!c || !Number.isFinite(c.pct)) return "";
  const cls = c.level === "hot" ? " dk-ctx-hot" : c.level === "warn" ? " dk-ctx-warn" : "";
  return `<span class="dk-ctx${cls}">${Math.round(c.pct)}%</span>`;
}
function contextLine(s) {
  const c = s.context;
  if (!c || !Number.isFinite(c.pct)) return "";
  const k = (n) => `${Math.round(n / 1000)}k`;
  const detail = c.source === "pane" ? "claude's own meter" : Number.isFinite(c.tokens) && c.window ? `${k(c.tokens)} of ${k(c.window)}, from the transcript` : "from the transcript";
  return `context ${Math.round(c.pct)}% used (${detail})`;
}
function cardTooltip(s) {
  return [checkpointTooltip(s), transcriptTooltip(s), timestampsLine(s), contextLine(s)].filter(Boolean).join("\n");
}
// ═══ CHECKPOINT (the agent's own handoff, server/checkpoint.js) ═══
function checkpointLine(s) {
  const c = s.checkpoint;
  if (!c) return "";
  if (c.blocked) return `⚠ ${c.blocked}`;
  if (c.next) return `→ ${c.next}`;
  return c.goal ? `◇ ${c.goal}` : "";
}
function checkpointTooltip(s) {
  const c = s.checkpoint;
  if (!c) return "";
  const lines = [];
  if (c.goal) lines.push(`goal: ${c.goal}`);
  if (c.next) lines.push(`next: ${c.next}`);
  if (c.blocked) lines.push(`blocked: ${c.blocked}`);
  if (c.outputs && c.outputs.length) lines.push(`outputs: ${c.outputs.join(", ")}`);
  const age = timeAgo(c.at);
  return `checkpoint${age ? ` (${age})` : ""}\n  ${lines.join("\n  ")}`;
}

// ═══ LAST REPLY STRIP ═══
// One line under the work header: age + the first line of the agent's last
// reply (from claude's transcript). Click to expand the full text — the
// "where was I" view for an agent you come back to after a while.
// The session list carries the first 300 chars of the reply (`truncated` when
// clipped); the expanded strip fetches the full text once per reply and keeps
// it in lastReplyFull. Re-rendering is keyed on content so the 3-s poll never
// wipes a selection or the scroll position of an open strip. Returns true when
// the strip's height may have changed (appeared, vanished, toggled) — the
// caller refits the terminal then, and only then.
let lastReplyOpen = false;
let lastReplyKey = "";
let lastReplyHeight = 0;
let lastReplyFull = null; // { id, at, text }
// The strip's height is what the terminal cares about (an open strip grows
// with its content, up to 40vh), so "changed" is measured, not inferred.
function heightChanged(el) {
  const h = el.hidden ? 0 : el.offsetHeight;
  const changed = h !== lastReplyHeight;
  lastReplyHeight = h;
  return changed;
}
function renderLastReply() {
  const el = document.getElementById("last-reply");
  if (!el) return false;
  const s = sessions.find((x) => x.id === activeSessionId);
  const t = s && s.transcript;
  const reply = t && t.lastReply;
  // The strip is the terminal's summary of the last reply; the chat view draws
  // that reply itself (rendered), so over the chat it is the same text twice.
  const chatShown = layoutMode === "tabs" && activeTab === "chat";
  if (!reply || !reply.text || chatShown) {
    el.hidden = true; el.innerHTML = ""; lastReplyKey = "";
    return heightChanged(el);
  }
  const full = lastReplyFull && lastReplyFull.id === s.id && lastReplyFull.at === reply.at ? lastReplyFull.text : null;
  const age = timeAgo(reply.at || t.lastActivityAt);
  const who = t.lastPrompt && t.lastPrompt.at && reply.at && t.lastPrompt.at > reply.at
    ? "you" : "agent"; // a prompt newer than the reply: the agent hasn't answered it yet
  const metaText = `${who === "you" ? "waiting on reply" : "last reply"}${age ? ` · ${age}` : ""}`;
  const key = [s.id, reply.at, reply.text.length, full ? full.length : 0, who, lastReplyOpen].join("|");
  if (key === lastReplyKey && !el.hidden) {
    const m = el.querySelector(".lr-meta"); // only the age ticked: touch that span, keep the DOM
    if (m && m.textContent !== metaText) m.textContent = metaText;
    return false;
  }
  lastReplyKey = key;
  const meta = `<span class="lr-meta">${esc(metaText)}</span>`;
  const text = full || reply.text;
  const body = lastReplyOpen
    ? `<div class="lr-full">${esc(text)}${!full && reply.truncated ? "…" : ""}</div>`
    : `<span class="lr-line">${esc(firstLine(text))}</span>`;
  el.hidden = false;
  el.classList.toggle("open", lastReplyOpen);
  el.innerHTML = `<div class="lr-head">${meta}${lastReplyOpen ? "" : body}<span class="lr-toggle">${lastReplyOpen ? "▴" : "▾"}</span></div>${lastReplyOpen ? body : ""}`;
  el.querySelector(".lr-head").onclick = () => { lastReplyOpen = !lastReplyOpen; renderLastReply(); deferredFit(); };
  if (lastReplyOpen && reply.truncated && !full) fetchLastReplyFull(s.id, reply.at);
  return heightChanged(el);
}

async function fetchLastReplyFull(id, at) {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(id)}/transcript`);
    if (!r.ok) return;
    const t = await r.json();
    if (!t || !t.lastReply || t.lastReply.at !== at) return; // a newer reply landed; the poll re-fetches
    lastReplyFull = { id, at, text: t.lastReply.text };
    if (renderLastReply()) deferredFit(); // the full body is taller than the clipped one
  } catch {}
}

// Idle/done agents can still carry a background shell (a dev server left in a
// Claude Code shell tab); the detector reports it as substatus without calling
// the agent "working". Shown as a suffix so the count stays visible on the deck.
function formatBackgroundSuffix(s) {
  const sub = s.substatus;
  if (!sub || sub.type !== "shell") return "";
  const n = Number(sub.count) || 1;
  return n > 1 ? ` · ${n} shells` : " · 1 shell";
}

function formatWorkingSubstatus(s) {
  const sub = s.substatus;
  if (!sub) return "working...";
  if (sub.type === "thinking") {
    let text = "thinking";
    if (sub.duration) text += ` · ${sub.duration}`;
    if (sub.tokens) text += ` · ${sub.tokens} tok`;
    return text;
  }
  if (sub.type === "tool") {
    return sub.tool ? `running ${sub.tool}` : "running tool...";
  }
  if (sub.type === "streaming") {
    let text = "responding";
    if (sub.duration) text += ` · ${sub.duration}`;
    if (sub.tokens) text += ` · ${sub.tokens} tok`;
    return text;
  }
  if (sub.type === "compacting") {
    let text = "compacting";
    if (sub.duration) text += ` · ${sub.duration}`;
    return text;
  }
  if (sub.type === "agents") {
    return sub.count > 1 ? `${sub.count} agents running` : "agent running";
  }
  if (sub.type === "shell") {
    return sub.count > 1 ? `${sub.count} shells running` : "shell running";
  }
  if (sub.type === "responding") {
    return "responding...";
  }
  if (sub.type === "retrying") {
    return "retrying API...";
  }
  return "working...";
}

// ═══ MARIMO NOTEBOOK ═══ — moved to artifacts.js.

function esc(str) {
  if (!str) return "";
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// ═══ JUPYTER NOTEBOOK ═══ — moved to artifacts.js.

// ═══ ADD AGENT POPOVER ═══
function getNextName(group) {
  if (group === "Command") return "Planner";
  const existing = sessions.filter((s) => s.group === group);
  for (let i = 1; i <= 99; i++) {
    const name = group + "-" + i;
    if (!existing.some((s) => s.name.toUpperCase() === name.toUpperCase())) return name;
  }
  return group + "-99";
}

function showAddPopover(e, group) {
  hideAddPopover();
  const btn = e.currentTarget;
  const rect = btn.getBoundingClientRect();
  const pop = document.createElement("div");
  pop.id = "add-popover";
  pop.className = "add-popover";

  if (group) {
    // In-group "+": only agent name needed
    const defaultName = getNextName(group);
    pop.innerHTML = `
      <div class="add-pop-label">Add to ${esc(group)}</div>
      <input class="add-pop-input" id="add-agent-name" type="text" value="${esc(defaultName)}" spellcheck="false" />
      <div class="add-pop-backend" role="radiogroup" aria-label="Agent CLI">
        <button type="button" data-backend="claude" role="radio">Claude</button>
        <button type="button" data-backend="cursor" role="radio">Cursor</button>
        <button type="button" data-backend="pi" role="radio">Pi</button>
        <button type="button" data-backend="codex" role="radio">Codex</button>
      </div>
      <div class="add-pop-hint">Enter to create · Esc to cancel</div>
    `;

    document.body.appendChild(pop);
    pop.style.left = (rect.left + rect.width / 2 - 100) + "px";
    pop.style.top = (rect.bottom + 8) + "px";

    const input = pop.querySelector("#add-agent-name");
    input.focus();
    input.select();
    // Claude (a shell the operator launches claude in, as before), Cursor or Pi
    // (the CLI launched for them; the record carries the backend — its own
    // screen reader). The choice is remembered per browser.
    let backend = "claude";
    try { const b = localStorage.getItem("hadron-new-agent-backend"); if (b === "cursor" || b === "pi" || b === "codex") backend = b; } catch {}
    const paintBackend = () => pop.querySelectorAll("[data-backend]").forEach((b) => {
      b.classList.toggle("on", b.dataset.backend === backend);
      b.setAttribute("aria-checked", String(b.dataset.backend === backend));
    });
    paintBackend();
    pop.querySelectorAll("[data-backend]").forEach((b) => b.addEventListener("click", () => {
      backend = b.dataset.backend;
      try { localStorage.setItem("hadron-new-agent-backend", backend); } catch {}
      paintBackend();
      input.focus();
    }));

    const handleKey = async (ev) => {
      if (ev.key === "Escape") { hideAddPopover(); return; }
      if (ev.key === "Enter") {
        const agentName = input.value.trim();
        if (!agentName) return;
        hideAddPopover();
        await createAgent(agentName, group, backend);
      }
    };
    input.addEventListener("keydown", handleKey);
  } else {
    // Global "+": create empty group only
    pop.innerHTML = `
      <div class="add-pop-label">New group</div>
      <input class="add-pop-input" id="add-group-name" type="text" placeholder="Group name" spellcheck="false" />
      <div class="add-pop-hint">Enter to create · Esc to cancel</div>
    `;

    document.body.appendChild(pop);
    pop.style.left = (rect.left + rect.width / 2 - 100) + "px";
    pop.style.top = (rect.bottom + 8) + "px";

    const input = pop.querySelector("#add-group-name");
    input.focus();

    const handleKey = async (ev) => {
      if (ev.key === "Escape") { hideAddPopover(); return; }
      if (ev.key === "Enter") {
        const groupName = input.value.trim();
        if (!groupName) return;
        hideAddPopover();
        await createEmptyGroup(groupName);
      }
    };
    input.addEventListener("keydown", handleKey);
  }

  clampPopover(pop, rect);
  armPopoverDismiss(btn);
}

async function createEmptyGroup(groupName) {
  const groups = getSessionGroups();
  if (groups.some((g) => g.label === groupName)) return;
  const list = groups.map((g) => g.label);
  list.push(groupName);
  await saveWorkspaceGroups(list, { user: true });
  render();
}

async function deleteGroup(groupName) {
  const groups = getSessionGroups();
  const g = groups.find((g) => g.label === groupName);
  if (!g || g.items.length > 0) return;
  const list = groups.map((g) => g.label).filter((n) => n !== groupName);
  await saveWorkspaceGroups(list, { user: true });
  render();
}

// ═══ POPOVER DISMISS MODEL ═══
// One capture-phase pointerdown listener decides "outside". At pointerdown time the
// pressed node is still attached to the DOM, so a row handler that rebuilds the list
// via innerHTML (Browse dir descend) can no longer detach the target before the
// outside check runs — the old bubble-phase "click" listener saw a detached node,
// pop.contains() said false, and the popover closed on every folder click. The close
// decision is made from where the gesture STARTED. Escape closes from any focused
// child; dismissal restores focus to the trigger that opened the popover.
let popoverTrigger = null; // element that opened the current popover (focus restore + reclamp anchor)

function onPopoverPointerDown(e) {
  const pop = document.getElementById("add-popover");
  if (pop && !pop.contains(e.target)) hideAddPopover();
}

function onPopoverKeydown(e) {
  if (e.key === "Escape" && document.getElementById("add-popover")) {
    e.stopPropagation();
    hideAddPopover();
  }
}

function onPopoverResize() {
  const pop = document.getElementById("add-popover");
  if (pop && popoverTrigger?.isConnected) clampPopover(pop, popoverTrigger.getBoundingClientRect());
}

// Every popover that used the old onClickOutsidePopover wiring arms this instead.
let popoverResizeObserver = null;
function armPopoverDismiss(trigger) {
  popoverTrigger = trigger && trigger.getBoundingClientRect ? trigger : null;
  document.addEventListener("pointerdown", onPopoverPointerDown, true);
  document.addEventListener("keydown", onPopoverKeydown, true);
  window.addEventListener("resize", onPopoverResize);
  // The popover grows when async content lands (Suggested scan, Browse listing) —
  // re-clamp on its own size changes, not just window resizes.
  const pop = document.getElementById("add-popover");
  if (pop && typeof ResizeObserver !== "undefined") {
    popoverResizeObserver = new ResizeObserver(() => onPopoverResize());
    popoverResizeObserver.observe(pop);
  }
}

// Keep the popover fully on-screen: clamp to the viewport with an 8px margin, flip
// above the trigger when there's no room below. Re-run on window resize.
function clampPopover(pop, rect) {
  const margin = 8;
  const pw = pop.offsetWidth, ph = pop.offsetHeight;
  let left = parseFloat(pop.style.left);
  if (isNaN(left)) left = rect.left;
  left = Math.max(margin, Math.min(left, window.innerWidth - pw - margin));
  let top = rect.bottom + 4;
  if (top + ph + margin > window.innerHeight && rect.top - ph - 4 >= margin) {
    top = rect.top - ph - 4; // flip above the trigger
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - ph - margin));
  pop.style.left = left + "px";
  pop.style.top = top + "px";
}

function hideAddPopover() {
  const pop = document.getElementById("add-popover");
  if (pop) pop.remove();
  document.removeEventListener("pointerdown", onPopoverPointerDown, true);
  document.removeEventListener("keydown", onPopoverKeydown, true);
  window.removeEventListener("resize", onPopoverResize);
  if (popoverResizeObserver) { popoverResizeObserver.disconnect(); popoverResizeObserver = null; }
  if (pop) {
    // Restore focus to the trigger; the 3s panel refresh may have replaced the
    // node, so fall back to its id (e.g. #af-add-btn is re-created each render).
    let t = popoverTrigger;
    if (t && !t.isConnected && t.id) t = document.getElementById(t.id);
    if (t && t.isConnected) { try { t.focus(); } catch {} }
  }
  popoverTrigger = null;
}

async function createAgent(name, group, backend = "claude") {
  try {
    const res = await fetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(["cursor", "pi", "codex"].includes(backend) ? { name, group, launchCommand: backend, autostart: true } : { name, group }),
    });
    if (!res.ok) {
      const err = await res.json();
      console.error("Failed to create agent:", err.error);
      return;
    }
    const created = await res.json();
    await fetchSessions();
    syncGroupList();
    render();
    switchSession(created.id);
  } catch (e) {
    console.error("Failed to create agent:", e);
  }
}

// ═══ FILE ICONS (VS Code Seti-style) ═══ — extracted to file-icons.js (loaded before this file).
// fileIcon/folderIcon/fileExtIcon + icon data + marimoNameCache/noteMarimoNotebook live there.

// showArtifactPopover/addArtifact moved to artifacts.js.

// ═══ RELATED AGENTS ═══
function showRelatedAgentPopover(e) {
  hideAddPopover();
  const btn = e.currentTarget;
  const rect = btn.getBoundingClientRect();
  const pop = document.createElement("div");
  pop.id = "add-popover";
  pop.className = "add-popover";

  const s = sessions.find((s) => s.id === activeSessionId);
  const existing = new Set(s?.relatedAgents || []);
  const candidates = sessions.filter((c) => c.id !== activeSessionId && !existing.has(c.id));

  if (candidates.length === 0) {
    pop.innerHTML = `<div class="add-pop-label">No other agents to add</div>`;
    document.body.appendChild(pop);
    pop.style.left = Math.max(8, rect.left - 80) + "px";
    pop.style.top = (rect.bottom + 4) + "px";
    clampPopover(pop, rect);
    armPopoverDismiss(btn);
    return;
  }

  let html = `<div class="add-pop-label">Add related agent</div>`;
  candidates.forEach((c) => {
    const icon = mkIcon(c.state, 12);
    html += `<div class="ra-pick" data-ra-pick="${esc(c.id)}">${icon} <span>${esc(c.name.toUpperCase())}</span></div>`;
  });
  pop.innerHTML = html;

  document.body.appendChild(pop);
  pop.style.left = Math.max(8, rect.left - 80) + "px";
  pop.style.top = (rect.bottom + 4) + "px";

  pop.querySelectorAll(".ra-pick").forEach((item) => {
    item.addEventListener("click", () => {
      hideAddPopover();
      addRelatedAgent(item.dataset.raPick);
    });
  });

  clampPopover(pop, rect);
  armPopoverDismiss(btn);
}

async function addRelatedAgent(agentId) {
  const s = sessions.find((s) => s.id === activeSessionId);
  if (!s) return;
  if (!s.relatedAgents) s.relatedAgents = [];
  if (s.relatedAgents.includes(agentId)) return;
  // Use the /related endpoint (mutual link) so the other agent shows this one too.
  await fetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/related`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ related: agentId }),
  });
  await fetchSessions();
  render();
}

async function removeRelatedAgent(agentId) {
  const s = sessions.find((s) => s.id === activeSessionId);
  if (!s || !s.relatedAgents) return;
  s.relatedAgents = s.relatedAgents.filter((id) => id !== agentId);
  const patch = (id, related) => fetch(`/api/sessions/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ relatedAgents: related }),
  });
  await patch(activeSessionId, s.relatedAgents);
  // Symmetric unlink: drop this agent from the other side too.
  const other = sessions.find((x) => x.id === agentId);
  if (other && Array.isArray(other.relatedAgents) && other.relatedAgents.includes(activeSessionId)) {
    other.relatedAgents = other.relatedAgents.filter((id) => id !== activeSessionId);
    await patch(agentId, other.relatedAgents);
  }
  render();
}

// ═══ CONTEXT MENU ═══
function showCtxMenu(e, sessionId) {
  e.preventDefault();
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return;

  const canClose = s.deletable !== false;
  const menu = document.getElementById("ctx-menu");
  menu.innerHTML = `
    <div class="cm-item" data-action="focus" data-sid="${sessionId}">Focus ${esc(s.name.toUpperCase())}</div>
    <div class="cm-item" data-action="pin" data-sid="${sessionId}">${s.pinned ? "Unpin" : "Pin"} ${esc(s.name.toUpperCase())}</div>
    <div class="cm-item" data-action="park" data-sid="${sessionId}" title="${s.parked ? "Bring it back out of the stale row" : "Fold it into its group's stale row — keeps running, never archived"}">${s.parked ? "Unpark" : "Park"} ${esc(s.name.toUpperCase())}</div>
    ${handoffMenuItem(s)}
    ${canClose ? `<div class="cm-sep"></div><div class="cm-item danger" data-action="close" data-sid="${sessionId}">Close ${esc(s.name.toUpperCase())}</div>` : ""}
  `;
  menu.style.display = "block";
  menu.style.left = e.clientX + "px";
  menu.style.top = e.clientY + "px";

  menu.querySelectorAll(".cm-item").forEach((item) => {
    item.addEventListener("click", () => {
      const action = item.dataset.action;
      const sid = item.dataset.sid;
      hideCtxMenu();
      if (action === "focus") switchSession(sid);
      else if (action === "pin") togglePin(sid);
      else if (action === "park") togglePark(sid);
      else if (action === "handoff") handOff(sid, item.dataset.to);
      else if (action === "close") closeSession(sid);
    });
  });
}

// Flip one of the deck-only boolean flags (pinned / parked): PATCH, mirror
// the server's absent-unless-true shape locally, re-render.
async function toggleFlag(sessionId, key) {
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return;
  const value = !s[key];
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [key]: value }),
    });
    if (!res.ok) { console.warn(`Failed to set ${key}=${value} on ${sessionId}: HTTP ${res.status}`); return; }
    if (value) s[key] = true;
    else delete s[key];
    renderDeck();
  } catch (e) {
    console.error(`Failed to toggle ${key}:`, e);
  }
}
const togglePark = (sessionId) => toggleFlag(sessionId, "parked");

// "Continue in Cursor" / "Continue in Codex" / "Continue in Claude" (server:
// POST …/handoff): the server writes the handoff, starts (or revives) the
// linked agent on the other CLI and parks this one. Offered for claude, cursor
// and codex agents (not Pi yet); refused mid-turn (the reason is on the item).
const HANDOFF_LABEL = { claude: "Claude", cursor: "Cursor", codex: "Codex" };
const HANDOFF_PROGRAM = { claude: "claude", cursor: "cursor-agent", codex: "codex" };
function handoffMenuItem(s) {
  const from = s.handoffFrom; // the server's verdict: null for shell, Pi, other launcher kinds
  if (!from || !HANDOFF_LABEL[from]) return "";
  const busy = s.state === "working";
  // s.handoffTo: the backends the server would accept (a launcher found for each).
  const targets = Array.isArray(s.handoffTo) ? s.handoffTo : Object.keys(HANDOFF_LABEL);
  return targets.filter((to) => to !== from && HANDOFF_LABEL[to]).map((to) => {
    const title = busy ? "It is in the middle of a turn — let it finish or stop it first"
      : `Hand the work to ${HANDOFF_PROGRAM[to]} in the same folder: a handoff from the checkpoint, last exchanges and git changes goes in as the linked agent's first message, and this one is parked`;
    return `<div class="cm-item${busy ? " disabled" : ""}" data-action="${busy ? "" : "handoff"}" data-to="${to}" data-sid="${s.id}" title="${esc(title)}">Continue in ${HANDOFF_LABEL[to]}</div>`;
  }).join("");
}
async function handOff(sessionId, to) {
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return;
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/handoff`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) { showCenterMessage(`Handoff not done — ${out.error || `HTTP ${res.status}`}`, "error"); return; }
    showCenterMessage(`${s.name} handed off to ${out.peer.name} — the handoff goes in once ${HANDOFF_PROGRAM[to] || to} is at its prompt`, "info");
    await fetchSessions();
    switchSession(out.peer.id);
  } catch (e) {
    showCenterMessage(`Handoff not done — ${e.message}`, "error");
  }
}
const togglePin = (sessionId) => toggleFlag(sessionId, "pinned");

function hideCtxMenu() {
  document.getElementById("ctx-menu").style.display = "none";
}
document.addEventListener("click", hideCtxMenu);

async function closeSession(sessionId) {
  const s = sessions.find((x) => x.id === sessionId);
  if (s && s.deletable === false) return;
  stopAllArtifactServers(sessionId);
  for (const [key, shell] of shellInstances) {
    if (key.startsWith(sessionId + ":")) {
      shellInstances.delete(key);   // before closing: no reconnect for a tab that is going away
      if (shell.reconnectTimer) clearTimeout(shell.reconnectTimer);
      if (shell.ws) { shell.ws.onclose = null; shell.ws.close(); }
      shell.term.dispose();
      if (shell.resizeObserver) shell.resizeObserver.disconnect();
      if (shell.container && shell.container.parentNode) shell.container.remove();
    }
  }
  delete openTabsPerSession[sessionId];
  try {
    await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    if (activeSessionId === sessionId) {
      const remaining = sessions.filter((x) => x.id !== sessionId);
      switchSession(remaining.length > 0 ? remaining[0].id : null);
    }
    await fetchSessions();
    render();
  } catch (e) {
    console.error("Failed to close session:", e);
  }
}

// ═══ SWITCHING ═══
function switchSession(sessionId) {
  if (sessionId === activeSessionId) return;
  if (typeof perfMark === "function") { perfMark("switch"); perfSpan("switch"); }
  if (activeTab === "notes") saveNotes();

  // Save current session's tab/layout state
  rememberTab();
  perSessionLayout[activeSessionId] = layoutMode;

  viewing = null; // the ack dwell restarts on the new agent

  // Close vim editors from the previous session to avoid orphan tmux sessions
  for (const [container, editor] of activeEditors) {
    closeVimEditor(container);
  }

  activeSessionId = sessionId;

  // Restore target session's tab/layout state
  layoutMode = perSessionLayout[sessionId] || "tabs";
  activeTab = perSessionTab[sessionId] || defaultTab();
  openLanding();

  // Lay the TARGET agent out first and fit the terminal to it, so the size on
  // the new WS URL is the size this agent is actually shown at. Opening the WS
  // before render() carried the OUTGOING agent's size: between an agent viewed
  // full-width and one viewed in a split (prod 2026-09-29: 269 vs 134 cols) the
  // pty was spawned at the wrong width — tmux reflowed the whole scrollback and
  // claude re-rendered — then a resize corrected it, and both ran again. That
  // was the multi-second "blank then jumpy" switch. M25 pins it.
  // The attach is unconditional: a throw inside render() must not leave the
  // header naming the new agent while keystrokes still go to the old one.
  try { render(); fitQuiet(); } finally { connectWs(sessionId); }
  saveUIState();
}

// ── Ack by looking ──
// The operator has "seen" an agent when its terminal is on screen, the browser
// window is focused, and it has stayed that way for ACK_DWELL_MS. A background
// tab clears nothing; a glance that lasts under a second clears nothing. The
// ack names the revision that was on screen, so a round that finishes after the
// fetch stays lit (the server keeps ackRev ≤ attentionRev and monotonic).
// Typing into the pane is the other ack path — the server does that one.
const ACK_DWELL_MS = 1000;
let viewing = null; // { id, since } while the conditions hold
const pendingAcks = new Map(); // id → rev PATCHed, applied over polled data until the server agrees
const ackRetryAt = new Map(); // id → time before which a failed ack is not retried (warned once)

function terminalOnScreen() {
  if (layoutMode !== "tabs" || activeTab === "terminal") return true;
  // The chat tab counts as looking at the agent only while the latest of the
  // conversation is actually on screen (not scrolled up, not offline, not a
  // dialog that exists only in the terminal) — chat.js decides.
  return activeTab === "chat" && typeof chatAttentionVisible === "function" && chatAttentionVisible(activeSessionId);
}

function ackTick() {
  const s = sessions.find((x) => x.id === activeSessionId);
  const looking = !!s && terminalOnScreen() && !document.hidden && document.hasFocus();
  if (!looking) { viewing = null; return; }
  if (!viewing || viewing.id !== s.id) { viewing = { id: s.id, since: Date.now() }; return; }
  if (Date.now() - viewing.since < ACK_DWELL_MS) return;
  if (unacked(s)) ackAttention(s, s.attentionRev); // aged-out raises are acked too — looking is looking
}
setInterval(ackTick, 250);

async function ackAttention(s, rev) {
  if ((pendingAcks.get(s.id) || 0) >= rev) return;
  if ((ackRetryAt.get(s.id) || 0) > Date.now()) return;
  pendingAcks.set(s.id, rev);
  s.ackRev = Math.max(s.ackRev || 0, rev);
  renderDeck();
  renderWorkHeader();
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(s.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ackRev: rev }),
    });
    if (!r.ok) ackFailed(s, `HTTP ${r.status}`);
  } catch (e) { ackFailed(s, e && e.message ? e.message : "network"); }
}
// A failing ack must not be invisible: the card would re-light on every poll
// and the counter never drop while the PATCH is retried forever. Warn once
// per agent, then retry every 5 s instead of every tick.
function ackFailed(s, why) {
  pendingAcks.delete(s.id);
  const first = !ackRetryAt.has(s.id);
  ackRetryAt.set(s.id, Date.now() + 5000);
  if (first) console.warn(`[hadron] ack for ${s.id} failed (${why}); will keep retrying every 5 s`);
}

// Fold un-confirmed acks over a fresh /api/sessions list so a card does not
// flicker back to "needs me" between the PATCH and the poll that reflects it.
function applyPendingAcks(list) {
  for (const s of list) {
    const rev = pendingAcks.get(s.id);
    if (rev === undefined) continue;
    if ((s.ackRev || 0) >= rev) { pendingAcks.delete(s.id); continue; }
    s.ackRev = Math.max(s.ackRev || 0, Math.min(rev, s.attentionRev || 0));
  }
}

// Topbar count + one-click "take me to the next one" (also Alt+N).
function renderNeedsMe() {
  const el = document.getElementById("needs-me");
  if (!el) return;
  if (!el._bound) { el._bound = true; el.addEventListener("click", jumpToNeedsMe); }
  const n = needsMeList().length;
  el.hidden = n === 0 && deckFilter !== "needs";
  el.classList.toggle("nm-filtered", deckFilter === "needs");
  el.innerHTML = n
    ? `<span class="nm-dot"></span><span class="nm-count">${n}</span> need${n === 1 ? "s" : ""} me`
    : `<span class="nm-count">0</span> need me`;
  el.title = n ? "Jump to the next agent that needs you (Alt+N)" : "Nobody needs you right now";
  renderAppBadge(n);
}

// Dock badge (Badging API): the same "N need me" count on the installed app's
// icon — Safari web apps (Add to Dock, macOS Sonoma+; shown once notifications
// are allowed in the app) and Chrome PWAs. Called whenever available and the
// browser ties it to the installed app itself; a plain tab ignores it. Never
// clears on a failed poll: a frozen count beats a false zero. Rejections are
// swallowed (the API exists but the platform declines) — the topbar counter
// is the truth either way.
let appBadgeShown = null;
let appBadgeSeq = 0;
function renderAppBadge(n) {
  if (!navigator.setAppBadge || !navigator.clearAppBadge) return;
  if (sessionsStale || n === appBadgeShown) return;
  // Commit optimistically and roll back only if THIS call is the latest and it
  // failed: two in-flight calls settling out of order must not leave the dedupe
  // key on a value the Dock does not show. A platform that keeps declining
  // (Safari before notifications are allowed) is retried on every render.
  const seq = ++appBadgeSeq;
  appBadgeShown = n;
  try {
    (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).then(() => {}, () => { if (seq === appBadgeSeq) appBadgeShown = null; });
  } catch { appBadgeShown = null; }
}
// A suspended web app may have missed polls; on return the badge is re-derived from the next poll.
document.addEventListener("visibilitychange", () => { if (!document.hidden) appBadgeShown = null; });

function jumpToNeedsMe() {
  const ordered = getDisplayOrder();
  const n = ordered.length;
  if (!n) return;
  const cur = ordered.findIndex((s) => s.id === activeSessionId);
  for (let k = 1; k <= n; k++) {
    const s = ordered[(cur + k + n) % n];
    if (needsMe(s)) { switchSession(s.id); return; }
  }
}

function setDeckFilter(mode) {
  deckFilter = mode === "needs" ? "needs" : "all";
  renderDeck();
  saveUIState();
}

// ═══ RESIZE HANDLE ═══
function initResize() {
  const handle = document.getElementById("resize-handle");
  const right = document.getElementById("right");
  let resizing = false;
  let startX = 0;
  let startWidth = 0;

  const savedWidth = localStorage.getItem("hadron-right-width");
  if (savedWidth) right.style.width = savedWidth + "px";

  handle.addEventListener("mousedown", (e) => {
    resizing = true;
    startX = e.clientX;
    startWidth = right.offsetWidth;
    handle.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });

  document.addEventListener("mousemove", (e) => {
    if (!resizing) return;
    const newWidth = Math.max(200, Math.min(480, startWidth + (startX - e.clientX)));
    right.style.width = newWidth + "px";
    safeFit();
  });

  document.addEventListener("mouseup", () => {
    if (resizing) {
      resizing = false;
      handle.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      localStorage.setItem("hadron-right-width", right.offsetWidth);
      safeFit();
    }
  });
}

function renderShortcutBar() {
  const bar = document.getElementById("hints");
  if (!bar) return;
  const mac = navigator.platform.includes("Mac");
  const alt = mac ? "⌥" : "Alt";
  const mod = mac ? "⌘" : "Ctrl";
  const hints = [
    `<kbd>${mod}+K</kbd> command palette`,
    `<kbd>${alt}+1</kbd>–<kbd>${alt}+9</kbd> switch agent`,
    `<kbd>${alt}+H</kbd> / <kbd>${alt}+L</kbd> prev/next agent`,
    `<kbd>${alt}+N</kbd> next that needs me`,
    `<kbd>${alt}+T</kbd> new shell`,
    `<kbd>${alt}+J</kbd> / <kbd>${alt}+K</kbd> prev/next tab`,
  ];
  const s = sessions.find(x => x.id === activeSessionId);
  const art = s?.artifacts?.[0];
  if (art && isMarkdownFile(art.value)) {
    hints.push(`<kbd>${mod}+Shift+E</kbd> toggle preview`);
  }
  bar.innerHTML = hints.map(h => `<span>${h}</span>`).join("");
}

// ═══ KEYBOARD SHORTCUTS ═══
function initKeyboard() {
  function getAltDigit(e) {
    if (!e.altKey) return -1;
    const m = e.code && e.code.match(/^Digit(\d)$/);
    return m ? parseInt(m[1]) : -1;
  }

  function isAltKey(e, letter) {
    if (!e.altKey) return false;
    return e.code === "Key" + letter.toUpperCase();
  }

  function handleGlobalShortcut(e) {
    const digit = getAltDigit(e);
    if (digit >= 1 && digit <= 9) {
      e.preventDefault();
      const ordered = getDisplayOrder();
      const idx = digit - 1;
      if (idx < ordered.length) switchSession(ordered[idx].id);
      return true;
    }

    if (isAltKey(e, "h")) { e.preventDefault(); cycleAgent(-1); return true; }
    if (isAltKey(e, "l")) { e.preventDefault(); cycleAgent(1); return true; }
    if (isAltKey(e, "j")) { e.preventDefault(); cycleTab(-1); return true; }
    if (isAltKey(e, "k")) { e.preventDefault(); cycleTab(1); return true; }
    if (isAltKey(e, "t")) { e.preventDefault(); createShellTab(); return true; }
    if (isAltKey(e, "n")) { e.preventDefault(); jumpToNeedsMe(); return true; }

    // Cmd/Ctrl+K: command palette (preventDefault to override the browser's own).
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyK") {
      e.preventDefault();
      if (typeof openCommandPalette === "function") openCommandPalette();
      return true;
    }

    // Ctrl+Shift+R: reload current artifact
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === "KeyR") {
      e.preventDefault();
      reloadCurrentArtifact();
      return true;
    }

    // Ctrl/Cmd+Shift+E: toggle view/edit mode (VS Code-adjacent). Shift+V kept
    // as a silent legacy alias — but note ⌘⇧V means "paste as plain text" in
    // many apps, which is why E is now the documented binding.
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.code === "KeyE" || e.code === "KeyV")) {
      const editableContainer = document.querySelector('[data-md-raw]');
      if (editableContainer) {
        e.preventDefault();
        toggleEditMode(editableContainer);
        return true;
      }
    }

    return false;
  }

  document.addEventListener("keydown", (e) => {
    if (e._hadronHandled) return;
    handleGlobalShortcut(e);
  });

  term.attachCustomKeyEventHandler((e) => {
    const digit = getAltDigit(e);
    const isPaletteKey = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.code === "KeyK";
    if ((digit >= 1 && digit <= 9) || isAltKey(e, "h") || isAltKey(e, "l") || isAltKey(e, "j") || isAltKey(e, "k") || isAltKey(e, "t") || isAltKey(e, "n") || isPaletteKey) {
      if (e.type === "keydown") {
        e._hadronHandled = true;
        handleGlobalShortcut(e);
      }
      return false;
    }
    return true;
  });
}

function cycleAgent(direction) {
  const ordered = getDisplayOrder();
  if (!ordered.length) return;
  const curIdx = ordered.findIndex((s) => s.id === activeSessionId);
  const next = (curIdx + direction + ordered.length) % ordered.length;
  switchSession(ordered[next].id);
}

function cycleTab(direction) {
  const s = sessions.find((s) => s.id === activeSessionId);
  if (!s) return;
  const ids = getOpenTabs(s).map((t) => t.id);
  const allTabs = primaryShown() ? ["terminal", ...ids] : ids;
  if (allTabs.length <= 1) return;
  const curIdx = allTabs.indexOf(activeTab);
  const next = (curIdx + direction + allTabs.length) % allTabs.length;
  switchTab(allTabs[next]);
}

// ═══ SHELL TABS ═══ — extracted to terminal.js (see WEBSOCKET + TERMINAL note above).

// ═══ CENTER NOTIFICATIONS ═══
function showNotification(session, newState) {
  const container = document.getElementById("notifications");
  const el = document.createElement("div");

  const icon = mkIcon(newState, 28);
  const label = session.name.toUpperCase();
  const stateMsg = newState === "blocked" ? "is blocked" : "is done";
  const reason = newState === "blocked" ? (session.blockReason || "Needs attention") : "Task complete";

  el.className = `center-notif cn-${newState}`;
  el.innerHTML = `<div class="cn-icon">${icon}</div><div class="cn-name">${esc(label)} ${stateMsg}</div><div class="cn-sub">${esc(reason)}</div>`;
  el.dataset.sessionId = session.id;

  el.addEventListener("click", () => { dismissNotification(el); switchSession(session.id); });
  container.appendChild(el);

  requestAnimationFrame(() => { requestAnimationFrame(() => { el.classList.add("active"); }); });

  const timeout = newState === "blocked" ? 6000 : 4000;
  el._dismissTimer = setTimeout(() => dismissNotification(el), timeout);
}

// A plain in-page message in the same banner slot (no agent behind it).
function showCenterMessage(text, kind = "info") {
  const container = document.getElementById("notifications");
  const el = document.createElement("div");
  el.className = `center-notif cn-${kind}`;
  el.innerHTML = `<div class="cn-name">${esc(text)}</div>`;
  el.addEventListener("click", () => dismissNotification(el));
  container.appendChild(el);
  requestAnimationFrame(() => { requestAnimationFrame(() => { el.classList.add("active"); }); });
  el._dismissTimer = setTimeout(() => dismissNotification(el), 7000);
}

// A pane's OSC 52 copy that the browser refused: Safari (tab or installed web
// app) only writes the clipboard from a user gesture, so the write from
// terminal output rejects. Offer the same text behind one click — the click
// IS the gesture — instead of a silent "/copy did nothing".
let clipboardOffer = null;
function offerClipboardCopy(text) {
  if (clipboardOffer) dismissNotification(clipboardOffer);
  const container = document.getElementById("notifications");
  const el = document.createElement("div");
  el.className = "center-notif cn-info cn-clipboard";
  const n = text.length;
  el.innerHTML = `<div class="cn-name">The terminal copied ${n} character${n === 1 ? "" : "s"} — this browser needs a click to put it on the clipboard</div>`
    + `<div class="cn-actions"><button class="cn-btn" data-act="copy">Copy</button><button class="cn-btn" data-act="dismiss">Dismiss</button></div>`;
  const done = () => { dismissNotification(el); if (clipboardOffer === el) clipboardOffer = null; };
  el.querySelector('[data-act="copy"]').addEventListener("click", async (e) => {
    e.stopPropagation();
    try { await copyTextToClipboard(text); done(); }
    catch { showCenterMessage("Copy failed — select the text in the terminal instead", "blocked"); }
  });
  el.querySelector('[data-act="dismiss"]').addEventListener("click", (e) => { e.stopPropagation(); done(); });
  // It sits over the middle of the terminal: age it out rather than cover a pane nobody is looking at.
  el._dismissTimer = setTimeout(done, 60000);
  container.appendChild(el);
  clipboardOffer = el;
  requestAnimationFrame(() => { requestAnimationFrame(() => { el.classList.add("active"); }); });
}

// ═══ SYSTEM NOTIFICATIONS ═══
function systemNotifyBlocker() {
  if (!("Notification" in window)) return "This browser has no Notification API";
  if (!window.isSecureContext) return "System notifications need HTTPS or localhost — see README → HTTPS on a tailnet";
  return null;
}
async function toggleSystemNotifications() {
  if (sysNotify) { sysNotify = false; sysNotifyOff = true; saveUIState(); return; }
  const why = systemNotifyBlocker();
  if (why) { showCenterMessage(why, why.startsWith("This browser") ? "info" : "blocked"); return; }
  let perm = Notification.permission;
  if (perm === "default") {
    // Safari ≤15 / WKWebView implement only the callback form, which resolves
    // to undefined — re-read the property rather than trusting the return.
    try { const r = await Notification.requestPermission(); perm = typeof r === "string" ? r : Notification.permission; } catch { perm = Notification.permission; }
    if (perm === "default") perm = "denied";
  }
  if (perm !== "granted") { showCenterMessage(`Notification permission ${perm} — allow notifications for this site in the browser`, "blocked"); return; }
  sysNotify = true;
  saveUIState();
  try {
    const n = new Notification("Hadron", { body: "System notifications on — agents reach you while this tab is in the background", tag: "hadron-enabled", silent: true });
    setTimeout(() => { try { n.close(); } catch {} }, 4000);
  } catch {}
}
// The ✓ never outlives the grant: a permission revoked in site settings (or by
// Chrome's unused-permission cleanup) or a constructor that throws (iOS Safari
// wants ServiceWorker notifications) turns the toggle off and says so once —
// the client-side shape of the silent-failure rule.
function systemNotifyLost(why) {
  if (!sysNotify) return;
  sysNotify = false;
  sysNotifyOff = true;
  saveUIState();
  showCenterMessage(`System notifications were turned off — ${why}`, "blocked");
}
// One poll can flip many agents at once (a server restart settling, a shared
// rate limit blocking the fleet): within a SYS_NOTIFY_WINDOW_MS window the
// first SYS_NOTIFY_BURST are raised as themselves, the rest collapse into a
// single "N agents need you" (the window spans polls — a fleet event settles
// over a few of them).
const SYS_NOTIFY_BURST = 3;
const SYS_NOTIFY_WINDOW_MS = 5000;
let sysNotifyTick = { at: 0, count: 0, burst: null, extra: 0 };
function sendSystemNotification(s, newState) {
  if (!sysNotify || !("Notification" in window)) return;
  if (Notification.permission !== "granted") { systemNotifyLost("the browser no longer grants permission for this site"); return; }
  if (!document.hidden && document.hasFocus()) return; // you are looking — the banner + title flash cover it
  const now = Date.now();
  if (now - sysNotifyTick.at > SYS_NOTIFY_WINDOW_MS) sysNotifyTick = { at: now, count: 0, burst: null, extra: 0 };
  sysNotifyTick.count++;
  if (sysNotifyTick.count > SYS_NOTIFY_BURST) {
    sysNotifyTick.extra++;
    const n = sysNotifyTick.burst;
    if (n) { try { n.close(); } catch {} }
    try {
      const b = new Notification(`${SYS_NOTIFY_BURST + sysNotifyTick.extra} agents need you`, { body: `Open Hadron · ${wsName} to triage them`, tag: "hadron-burst", renotify: false, silent: true });
      b.onclick = () => { try { window.focus(); } catch {} try { b.close(); } catch {} };
      sysNotifyTick.burst = b;
      setTimeout(() => { try { b.close(); } catch {} }, 20000);
    } catch {}
    return;
  }
  // The workspace name is in the body: several Hadrons share one icon and agent names repeat across them.
  const title = `${s.name} ${newState === "blocked" ? "is blocked" : "is done"}`;
  const body = `${newState === "blocked" ? String(s.blockReason || "Needs attention").slice(0, 120) : "Task complete"} · ${wsName}`;
  let n;
  try { n = new Notification(title, { body, tag: `hadron-${s.id}`, renotify: true, silent: notifyLevel !== "all" }); } catch (e) { systemNotifyLost(`this browser cannot show them (${(e && e.name) || "error"})`); return; }
  // Focusing is the whole job for the active agent: switchSession is a no-op
  // on the active id, and an agent archived meanwhile is simply not switched to.
  n.onclick = () => { try { window.focus(); } catch {} if (sessions.some((x) => x.id === s.id)) switchSession(s.id); try { n.close(); } catch {} };
  setTimeout(() => { try { n.close(); } catch {} }, 20000);
}

function dismissNotification(el) {
  if (el._dismissed) return;
  el._dismissed = true;
  if (el._dismissTimer) clearTimeout(el._dismissTimer);
  el.classList.remove("active");
  el.classList.add("fade-out");
  setTimeout(() => el.remove(), 400);
}

// ═══ SOUND & TAB ALERTS ═══
function playAlertSound(type) {
  try {
    const ctx = new AudioContext();
    const g = ctx.createGain();
    g.connect(ctx.destination);
    g.gain.setValueAtTime(0.15, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
    const o = ctx.createOscillator();
    o.connect(g);
    if (type === "blocked") {
      o.type = "square";
      o.frequency.setValueAtTime(440, ctx.currentTime);
      o.frequency.setValueAtTime(330, ctx.currentTime + 0.15);
      o.frequency.setValueAtTime(260, ctx.currentTime + 0.3);
    } else {
      o.type = "sine";
      o.frequency.setValueAtTime(523, ctx.currentTime);
      o.frequency.setValueAtTime(659, ctx.currentTime + 0.12);
      o.frequency.setValueAtTime(784, ctx.currentTime + 0.24);
    }
    o.start();
    o.stop(ctx.currentTime + 0.5);
  } catch (_) {}
}

function startTitleFlash(agentName, state) {
  pendingAlerts.add(agentName);
  if (titleFlashInterval) return;
  const baseTitle = document.title;
  let on = true;
  titleFlashInterval = setInterval(() => {
    if (pendingAlerts.size === 0) { clearTitleFlash(baseTitle); return; }
    const names = [...pendingAlerts].join(", ");
    document.title = on ? `⚠ ${names} — Hadron` : baseTitle;
    on = !on;
  }, 1000);
}

function clearTitleFlash(baseTitle) {
  if (titleFlashInterval) { clearInterval(titleFlashInterval); titleFlashInterval = null; }
  pendingAlerts.clear();
  if (baseTitle) document.title = baseTitle;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && titleFlashInterval) {
    clearTitleFlash(`${wsName} — Hadron`);
  }
});

function snapshotSessionStates() {
  const snap = {};
  sessions.forEach((s) => { snap[s.id] = s.state || "idle"; });
  return snap;
}

function detectStateChanges(oldStates, newSessions) {
  newSessions.forEach((s) => {
    const newState = s.state || "idle";
    const oldState = oldStates[s.id];
    if (oldState !== undefined && oldState !== newState) {
      if ((newState === "blocked" || newState === "done") && notifyLevel !== "off") {
        if (s.id !== activeSessionId) showNotification(s, newState);
        sendSystemNotification(s, newState);
        if (notifyLevel === "all") playAlertSound(newState);
        if (document.hidden) startTitleFlash(s.name, newState);
      }
    }
  });
}

// ═══ SORT MENU ═══
const SORT_MODES = [
  { id: "state", label: "By status" },
  { id: "manual", label: "Manual" },
  { id: "name", label: "By name" },
];

// ═══ MENU BAR ═══
let activeMenu = null;

function menuItem(label, action, opts = {}) {
  const { shortcut, checked, disabled, submenu } = opts;
  const cls = ["menu-dropdown-item"];
  if (disabled) cls.push("disabled");
  if (submenu) cls.push("has-submenu");
  let inner = "";
  if (checked !== undefined) inner += `<span class="menu-check">${checked ? "✓" : ""}</span>`;
  inner += `<span class="menu-label">${esc(label)}</span>`;
  if (shortcut) inner += `<span class="menu-shortcut">${shortcut}</span>`;
  if (submenu) inner += `<span class="menu-arrow">▸</span><div class="menu-submenu">${submenu}</div>`;
  return `<div class="${cls.join(" ")}" data-action="${action || ""}"${opts.data ? ` ${opts.data}` : ""}>${inner}</div>`;
}

function bindMenuClicks(menu) {
  // Top-level items only: submenu items are bound below (binding them here too
  // fired every submenu action twice — harmless for set-x, fatal for a toggle).
  menu.querySelectorAll(".menu-dropdown-item:not(.has-submenu)").forEach(item => {
    if (item.closest(".menu-submenu")) return;
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      if (!action || item.classList.contains("disabled")) return;
      hideMenu();
      handleMenuAction(action, item);
    });
  });
  menu.querySelectorAll(".has-submenu .menu-submenu .menu-dropdown-item").forEach(item => {
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      const action = item.dataset.action;
      if (!action || item.classList.contains("disabled")) return;
      hideMenu();
      handleMenuAction(action, item);
    });
  });
}

async function showMenu(menuId, anchorEl) {
  hideMenu();
  const rect = anchorEl.getBoundingClientRect();
  const menu = document.createElement("div");
  menu.id = "active-menu";
  menu.className = "menu-dropdown";
  menu.style.top = (rect.bottom + 2) + "px";

  const mac = navigator.platform.includes("Mac");
  const mod = mac ? "⌘" : "Ctrl";

  if (menuId === "workspace") {
    menu.style.right = (window.innerWidth - rect.right) + "px";
    menu.innerHTML = [
      menuItem("Switch Project", "", { disabled: true }),
    ].join("");
  } else if (menuId === "view") {
    menu.style.left = rect.left + "px";
    const sortSub = SORT_MODES.map(m =>
      menuItem(m.label, "sort", { checked: m.id === deckSortMode, data: `data-sort="${m.id}"` })
    ).join("");
    const groupBySub = [
      menuItem("Group", "set-groupby", { checked: deckGroupBy === "group", data: 'data-groupby="group"' }),
      menuItem("Status", "set-groupby", { checked: deckGroupBy === "status", data: 'data-groupby="status"' }),
    ].join("");
    const themeSub = [
      menuItem("Default", "set-theme", { checked: currentTheme === "default", data: 'data-theme="default"' }),
      menuItem("大航海時代 Classic", "set-theme", { checked: currentTheme === "exploration", data: 'data-theme="exploration"' }),
      menuItem("大航海時代 v2", "set-theme", { checked: currentTheme === "exploration2", data: 'data-theme="exploration2"' }),
    ].join("");
    const notifySub = [
      menuItem("Sound + Banner", "set-notify", { checked: notifyLevel === "all", data: 'data-level="all"' }),
      menuItem("Banner Only", "set-notify", { checked: notifyLevel === "banner", data: 'data-level="banner"' }),
      menuItem("Off", "set-notify", { checked: notifyLevel === "off", data: 'data-level="off"' }),
      menuItem("System Notifications", "toggle-sysnotify", { checked: sysNotify }),
      menuItem("tmux Alerts via ntfy", "toggle-tmux-ntfy", { checked: tmuxAlertsNtfy }),
    ].join("");
    const editorSub = [
      menuItem("Text (built-in)", "set-editor", { checked: editorPref() === "text", data: 'data-editor="text"' }),
      menuItem("Vim (terminal)", "set-editor", { checked: editorPref() === "vim", data: 'data-editor="vim"' }),
    ].join("");
    const staleSub = [["1d", "1 day"], ["3d", "3 days"], ["7d", "7 days"], ["never", "Never"]].map(([id, label]) =>
      menuItem(label, "set-stale-after", { checked: deckStaleAfter === id, data: `data-stale-after="${id}"` })
    ).join("");
    const quotaSub = QUOTA_SHOW_FROM.map((pct) =>
      menuItem(pct === 0 ? "Always" : `From ${pct}% used`, "set-quota-from", { checked: quotaShowFrom === pct, data: `data-quota-from="${pct}"` })
    ).join("");
    menu.innerHTML = [
      menuItem("Deck Layout", "", { submenu: groupBySub }),
      menuItem("Agent Sorting", "", { submenu: sortSub }),
      menuItem("Only Agents That Need Me", "toggle-needs-filter", { checked: deckFilter === "needs" }),
      menuItem("Fold Stale After", "", { submenu: staleSub }),
      menuItem("Show Stale Agents", "toggle-show-stale", { checked: deckShowStale }),
      menuItem("Chat View First", "toggle-chat-first", { checked: chatFirst }),
      menuItem("Show Quota", "", { submenu: quotaSub }),
      menuItem("Theme", "", { submenu: themeSub }),
      menuItem("Editor", "", { submenu: editorSub }),
      menuItem("Notifications", "", { submenu: notifySub }),
      '<div class="menu-dropdown-sep"></div>',
      menuItem("Toggle Preview", "toggle-preview", { shortcut: `${mod}+Shift+E` }),
    ].join("");
  } else if (menuId === "kernel") {
    menu.style.left = rect.left + "px";
    let kernels = {};
    try { kernels = await (await fetch("/api/kernels")).json(); } catch {}
    const marimoEnv = kernels.marimo || "(default .venv)";
    const jupyterEnv = kernels.jupyter || "(default .venv)";
    const marimoSub = [
      menuItem(marimoEnv, "", { checked: true, disabled: true }),
    ].join("");
    const jupyterSub = [
      menuItem(jupyterEnv, "", { checked: true, disabled: true }),
    ].join("");
    menu.innerHTML = [
      menuItem("marimo", "", { submenu: marimoSub }),
      menuItem("jupyter", "", { submenu: jupyterSub }),
      '<div class="menu-dropdown-sep"></div>',
      menuItem("Run /change_kernel to configure", "", { disabled: true }),
    ].join("");
  } else if (menuId === "agents") {
    menu.style.left = rect.left + "px";
    const deletable = sessions.filter(s => s.deletable !== false);
    const archiveSub = deletable.length > 0
      ? deletable.map(s => menuItem(s.name || s.id, "archive-agent", { data: `data-id="${s.id}"` })).join("")
      : menuItem("No agents", "", { disabled: true });
    let archived = [];
    try { archived = await (await fetch("/api/sessions/archived")).json(); } catch {}
    const restoreSub = archived.length > 0
      ? archived.map(a => menuItem(a.name || a.id, "restore-agent", { data: `data-id="${a.id}"` })).join("")
      : menuItem("No archived agents", "", { disabled: true });
    const deleteSub = archived.length > 0
      ? archived.map(a => menuItem(a.name || a.id, "delete-agent", { data: `data-id="${a.id}"` })).join("")
      : menuItem("No archived agents", "", { disabled: true });
    menu.innerHTML = [
      menuItem("New Agent", "new-agent"),
      menuItem("New Group", "new-group"),
      '<div class="menu-dropdown-sep"></div>',
      menuItem("Archive Agent", "", { submenu: archiveSub }),
      menuItem("Archive All", "archive-all", { disabled: deletable.length === 0 }),
      '<div class="menu-dropdown-sep"></div>',
      menuItem("Restore Agent", "", { submenu: restoreSub }),
      menuItem("Delete Agent", "", { submenu: deleteSub }),
    ].join("");
  }

  document.body.appendChild(menu);
  activeMenu = menu;
  bindMenuClicks(menu);
  setTimeout(() => document.addEventListener("click", hideMenu), 0);
}

function hideMenu() {
  if (activeMenu) { activeMenu.remove(); activeMenu = null; }
  document.removeEventListener("click", hideMenu);
}

async function handleMenuAction(action, item) {
  if (action === "sort") {
    deckSortMode = item.dataset.sort;
    renderDeck();
    saveUIState();
  } else if (action === "set-groupby") {
    deckGroupBy = item.dataset.groupby || "group";
    renderDeck();
    saveUIState();
  } else if (action === "toggle-needs-filter") {
    setDeckFilter(deckFilter === "needs" ? "all" : "needs");
  } else if (action === "set-stale-after") {
    deckStaleAfter = Object.hasOwn(STALE_AFTER_MS, item.dataset.staleAfter) ? item.dataset.staleAfter : "3d";
    renderDeck();
    saveUIState();
  } else if (action === "toggle-show-stale") {
    deckShowStale = !deckShowStale;
    renderDeck();
    saveUIState();
  } else if (action === "toggle-chat-first") {
    chatFirst = !chatFirst;
    setLanding(landingTab()); // a workspace setting: every browser lands the same way after its next load
    // Agents remembered on the old default follow the new one; a tab chosen
    // on purpose (an artifact, a shell) is kept.
    const was = chatFirst ? "terminal" : "chat";
    for (const k of Object.keys(perSessionTab)) if (perSessionTab[k] === was) delete perSessionTab[k];
    openLanding(); // in a split or on an artifact tab too: the new landing is reachable at once
    if (layoutMode === "tabs" && activeTab === was) switchTab(landingTab());
    else { renderWorkHeader(); renderRightPanel(); saveUIState(); }
  } else if (action === "set-quota-from") {
    const pct = Number(item.dataset.quotaFrom);
    quotaShowFrom = QUOTA_SHOW_FROM.includes(pct) ? pct : 30;
    renderQuota();
    saveUIState();
  } else if (action === "set-theme") {
    applyTheme(item.dataset.theme || "default");
  } else if (action === "set-notify") {
    notifyLevel = item.dataset.level || "all";
    saveUIState();
  } else if (action === "toggle-sysnotify") {
    toggleSystemNotifications();
  } else if (action === "toggle-tmux-ntfy") {
    setTmuxAlertsNtfy(!tmuxAlertsNtfy);
  } else if (action === "set-editor") {
    setEditorPref(item.dataset.editor === "vim" ? "vim" : "text");
  } else if (action === "toggle-preview") {
    const mdContainer = document.querySelector("[data-md-raw]");
    if (mdContainer) toggleEditMode(mdContainer);
  } else if (action === "new-agent") {
    const groups = getSessionGroups().filter(g => (groupConfig[g.label] || {}).expandable !== false);
    if (groups.length > 0) showAddPopover({ clientX: 200, clientY: 60, preventDefault() {} }, groups[0].label);
  } else if (action === "new-group") {
    const name = prompt("Group name:");
    if (name && name.trim()) {
      const trimmed = name.trim();
      if (!workspaceGroups) workspaceGroups = [];
      // Don't create a case-duplicate of an existing group.
      if (!workspaceGroups.some((g) => g.toLowerCase() === trimmed.toLowerCase())) {
        saveWorkspaceGroups([...workspaceGroups, trimmed], { user: true });
      }
      renderDeck();
    }
  } else if (action === "archive-agent") {
    const id = item.dataset.id;
    if (id) { await closeSession(id); }
  } else if (action === "archive-all") {
    const deletable = sessions.filter(s => s.deletable !== false);
    if (deletable.length === 0) return;
    if (!confirm(`Archive ${deletable.length} agent(s)?`)) return;
    for (const s of deletable) await closeSession(s.id);
  } else if (action === "restore-agent") {
    const id = item.dataset.id;
    if (id) {
      await fetch(`/api/sessions/${encodeURIComponent(id)}/restore`, { method: "POST" });
      await fetchSessions();
      render();
    }
  } else if (action === "delete-agent") {
    const id = item.dataset.id;
    const name = item.querySelector(".menu-label")?.textContent || id;
    if (id && confirm(`Permanently delete "${name}"? This cannot be undone.`)) {
      await fetch(`/api/sessions/${encodeURIComponent(id)}/permanent`, { method: "DELETE" });
      await fetchSessions();
      render();
    }
  }
}

function initMenuBar() {
  document.getElementById("menu-workspace")?.addEventListener("click", function(e) { e.stopPropagation(); showMenu("workspace", this); });
  document.getElementById("menu-view")?.addEventListener("click", function(e) { e.stopPropagation(); showMenu("view", this); });
  document.getElementById("menu-agents")?.addEventListener("click", function(e) { e.stopPropagation(); showMenu("agents", this); });
  document.getElementById("menu-kernel")?.addEventListener("click", function(e) { e.stopPropagation(); showMenu("kernel", this); });
}

// ═══ ORPHAN BANNER ═══
async function checkOrphans() {
  try {
    const res = await fetch("/api/orphans");
    const orphans = await res.json();
    let banner = document.getElementById("orphan-banner");
    if (!orphans.length) {
      if (banner) banner.remove();
      return;
    }
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "orphan-banner";
      document.body.prepend(banner);
    }
    const items = orphans.map(o =>
      `<span class="orphan-item">${esc(o.agentId)}${o.hasRunningProcesses ? ' <span class="orphan-running">running</span>' : ""}</span>`
    ).join(" ");
    banner.innerHTML = `<div class="orphan-content"><span class="orphan-icon">?</span> Found ${orphans.length} orphaned tmux session${orphans.length > 1 ? "s" : ""}: ${items}<div class="orphan-actions"><button onclick="orphanAction('adopt-all')">Adopt All</button><button onclick="orphanAction('kill-all')" class="orphan-kill">Kill All</button><button onclick="dismissOrphans()">Dismiss</button></div></div>`;
  } catch {}
}

async function orphanAction(action) {
  await fetch(`/api/orphans/${action}`, { method: "POST" });
  document.getElementById("orphan-banner")?.remove();
  await fetchSessions();
  renderDeck();
}
// The banner is a boot-time snapshot the server now re-validates on every
// read; while it is showing, re-read it with the deck so a re-spawned agent
// drops off the list before anyone can click Kill All.
let orphanRecheckAt = 0;
function recheckOrphansIfShown() {
  if (!document.getElementById("orphan-banner")) return;
  const now = Date.now();
  if (now - orphanRecheckAt < 10000) return;
  orphanRecheckAt = now;
  checkOrphans();
}

function dismissOrphans() {
  document.getElementById("orphan-banner")?.remove();
}

// ═══ QUOTA WIDGET ═══
// Claude 5h/7d + Codex usage windows from GET /api/quota (token-gated; the
// server reads claude's statusline receipt and codex's newest rollout — see
// server/quota.js). Hidden when nothing is known. Polled every 30 s: the
// numbers move once per turn, not per second.
const QUOTA_POLL_MS = 30000;
let quota = null;
// A window's colour: the writer's own `level` when it sent one (generic sources
// know their thresholds — "bad" at 12% of a budget that is already gone), else
// amber from 50 / red from 80 of the percentage.
function quotaClass(w) { return w.level === "bad" ? "q-hot" : w.level === "warn" ? "q-warn" : w.level === "ok" ? "" : w.usedPct >= 80 ? "q-hot" : w.usedPct >= 50 ? "q-warn" : ""; }
// Drawn in the bar: over the Show Quota threshold, or flagged warn/bad by its writer.
function quotaShown(w) { return w.usedPct >= quotaShowFrom || w.level === "warn" || w.level === "bad"; }
function quotaResetsIn(epochS) {
  const ms = epochS * 1000 - Date.now();
  if (!(ms > 0)) return "now";
  const m = Math.ceil(ms / 60000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `in ${h}h ${m % 60}m` : `in ${Math.floor(h / 24)}d ${h % 24}h`;
}
function quotaAge(iso) {
  const ms = Date.now() - Date.parse(iso || "");
  if (!(ms >= 0)) return "unknown age";
  const m = Math.floor(ms / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 2880 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}
// Vendor marks (paths from Simple Icons; the marks belong to their owners and
// name the vendor nominatively): the Claude sparkle in Anthropic's clay, the
// OpenAI knot in the text colour — a logo reads faster than a word in a 11px bar.
const QUOTA_LOGO = {
  // A neutral gauge for generic sources (hadron-quota.d) — no vendor implied.
  source: '<svg class="q-logo q-logo-source" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" d="M4 16a8 8 0 1 1 16 0"/><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" d="M12 16l4-5"/></svg>',
  claude: '<svg class="q-logo q-logo-claude" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z"/></svg>',
  codex: '<svg class="q-logo q-logo-codex" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
};
function renderQuota() {
  const el = document.getElementById("quota");
  if (!el) return;
  // A window earns its place in the bar by being used (View → Show Quota,
  // default 30%) or by its writer flagging it warn/bad: a fresh week is not
  // information, an exhausted budget at 12% is. The tooltip and `hadron
  // quota` keep every window; only the numbers filter. When a vendor is known
  // but nothing clears the threshold its logo stays, dimmed, so "quiet" and
  // "not installed" never look the same and the numbers stay one hover away.
  // Generic sources (hadron-quota.d/<name>.json — README "Quota sources") come
  // after the two vendors, each under its own label behind a neutral gauge mark.
  const extra = quota && Array.isArray(quota.sources) ? quota.sources.filter((v) => v && typeof v.name === "string" && typeof v.label === "string") : [];
  const known = [["Claude", "claude", quota && quota.claude], ["Codex", "codex", quota && quota.codex], ...extra.map((v) => [v.label, `src:${v.name}`, v])]
    .filter(([, , v]) => v && Array.isArray(v.windows) && v.windows.length)
    .map(([name, key, v]) => [name, key, v, v.windows.filter(quotaShown)]);
  // A source that was skipped stays in the bar (Mac 2026-11-23: a LiteLLM writer
  // died at "bad", the gauge aged out after 24 h, the budget ran out three
  // weeks later with nothing on screen): a stale receipt under its label as
  // "⚠ stale 21d" in its last receipt's worst colour (amber when it had none),
  // any other skipped file as "<name> ⚠"; the reason is in the tooltip.
  const skipped = quota && Array.isArray(quota.sourceProblems) ? quota.sourceProblems.filter((p) => p && typeof p.name === "string" && typeof p.error === "string") : [];
  el.hidden = known.length === 0 && skipped.length === 0;
  if (el.hidden) { el.innerHTML = ""; el.title = ""; return; }
  const staleAge = (iso) => { const h = Math.floor((Date.now() - Date.parse(iso || "")) / 3600000); return !(h >= 0) ? "" : h < 48 ? ` ${h}h` : ` ${Math.floor(h / 24)}d`; };
  const worst = (ws) => { const c = (ws || []).map(quotaClass); return c.includes("q-hot") ? "q-hot" : "q-warn"; };
  const skippedHtml = skipped.map((p) => p.stale && typeof p.label === "string"
    ? `<span class="q-vendor q-skipped" data-vendor="src:${esc(p.name)}"><span class="q-name" role="img" aria-label="${esc(p.label)}">${QUOTA_LOGO.source}</span><span class="q-label">${esc(p.label)}</span><span class="q-win ${worst(p.windows)}" data-win="stale">⚠ stale${staleAge(p.at)}</span></span>`
    : p.file === p.name   // the directory itself (over the file cap), not one source
      ? `<span class="q-vendor q-skipped" data-vendor="dir"><span class="q-name" role="img" aria-label="quota sources">${QUOTA_LOGO.source}</span><span class="q-win q-warn" data-win="skipped">⚠ sources</span></span>`
      : `<span class="q-vendor q-skipped" data-vendor="bad:${esc(p.name)}"><span class="q-name" role="img" aria-label="${esc(p.name)}">${QUOTA_LOGO.source}</span><span class="q-label">${esc(p.name)}</span><span class="q-win q-warn" data-win="skipped">⚠</span></span>`).join("");
  const skippedTitle = skipped.map((p) => p.stale && typeof p.label === "string"
    ? `${p.label} (${p.file}) — ${p.error}; its last receipt, ${quotaAge(p.at)}:\n` + (Array.isArray(p.windows) ? p.windows : []).map((w) => `  ${w.label} window: ${w.usedPct}% used${w.level === "warn" || w.level === "bad" ? ` (${w.level})` : ""}${w.detail ? ` — ${w.detail}` : ""}`).join("\n")
    : p.file === p.name ? `${p.file}: ${p.error}` : `${p.file || p.name} skipped — ${p.error}`);
  el.innerHTML = known.map(([name, key, , shown]) =>
    `<span class="q-vendor${shown.length ? "" : " q-quiet"}" data-vendor="${esc(key)}"><span class="q-name" role="img" aria-label="${esc(name)}">${QUOTA_LOGO[key] || QUOTA_LOGO.source}</span>${key.startsWith("src:") ? `<span class="q-label">${esc(name)}</span>` : ""}${shown.map((w) =>
      `<span class="q-win ${quotaClass(w)}" data-win="${esc(w.label)}">${esc(w.label)} ${w.usedPct}%</span>`).join('<span class="q-sep">·</span>')}</span>`).join("") + skippedHtml;
  el.title = [...known.map(([name, , v]) =>
    `${name} (${v.source === "statusline" ? "claude's statusline" : v.source === "file" ? `hadron-quota.d/${v.name}.json` : "codex rollout"}, ${quotaAge(v.at)}${v.plan ? `, ${v.plan}` : ""}):\n` +
    v.windows.map((w) => `  ${w.label} window: ${w.usedPct}% used${w.level === "warn" || w.level === "bad" ? ` (${w.level})` : ""}${w.resetsAt ? `, resets ${quotaResetsIn(w.resetsAt)}` : ""}${w.detail ? ` — ${w.detail}` : ""}`).join("\n")), ...skippedTitle].join("\n");
}
async function pollQuota() {
  try {
    const res = await fetch("/api/quota");
    quota = res.ok ? await res.json() : null;
  } catch {}   // server unreachable: the last picture stays (the offline pill says it is old)
  renderQuota();
}
pollQuota();
setInterval(pollQuota, QUOTA_POLL_MS);

// ═══ TMUX HEALTH PILL ═══
// /api/health.tmux is the probe's verdict (server/tmux-health.js). The pill
// exists only while tmux is warn/down — a healthy tmux has no UI at all.
const TMUX_HEALTH_POLL_MS = 30000;
function renderTmuxHealth(t) {
  const el = document.getElementById("tmux-health");
  if (!el) return;
  const bad = t && (t.level === "warn" || t.level === "down");
  el.hidden = !bad;
  if (!bad) { el.textContent = ""; el.title = ""; el.classList.remove("th-down"); return; }
  el.classList.toggle("th-down", t.level === "down");
  const gb = typeof t.rssMb === "number" ? `${(t.rssMb / 1024).toFixed(1)} GB` : null;
  const swap = typeof t.swapMb === "number" && t.swapMb > 0 ? ` + ${(t.swapMb / 1024).toFixed(1)} GB swap` : "";
  // Swap is judged by growth (what tmux is pushing out NOW), not by the figure.
  const swapRising = typeof t.swapGrowthMb === "number" && t.warnSwapMb > 0 && t.swapGrowthMb >= t.warnSwapMb;
  const memBad = (t.reasons || []).some((r) => /RSS|swap/i.test(r));
  el.textContent = t.level === "down" ? "⚠ tmux not answering"
    : swapRising ? `⚠ tmux swapping +${(t.swapGrowthMb / 1024).toFixed(1)} GB`
    : memBad && gb ? `⚠ tmux ${gb}${swap}`
    : `⚠ tmux slow ${t.latencyP95Ms ?? t.latencyMs ?? "?"} ms`;
  el.title = `tmux server pid ${t.pid || "?"} ${t.level} since ${t.since || "?"}\n` +
    (t.reasons || []).map((r) => `  ${r}`).join("\n") +
    (gb ? `\nRSS ${gb}${swap}` : "") + (typeof t.latencyP95Ms === "number" ? `\nprobe p95 ${t.latencyP95Ms} ms` : "") +
    (t.history ? `\nscrollback ${t.history.lines} lines over ${t.history.panes} panes` : "") +
    "\nHadron never kills tmux — see hadron doctor";
}
async function pollTmuxHealth() {
  try {
    const res = await fetch("/api/health");
    const h = res.ok ? await res.json() : null;
    if (h) renderTmuxHealth(h.tmux);
  } catch {}
}
pollTmuxHealth();
setInterval(pollTmuxHealth, TMUX_HEALTH_POLL_MS);

// ═══ POLL FOR SESSION UPDATES ═══
setInterval(async () => {
  const oldStates = snapshotSessionStates();
  await fetchSessions();
  detectStateChanges(oldStates, sessions);
  renderDeck();
  if (renderLastReply()) deferredFit(); // strip appeared/vanished → terminal rows changed
  renderRightPanel();
}, 3000);

// ═══ BOOT ═══
checkOrphans();
init();
