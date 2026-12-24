// ═══ UI STATE PERSISTENCE ═══
// Cross-tab model: each browser tab picks its OWN active agent (dual-monitor:
// a different agent per screen — no forced follow). We still sync *per-agent*
// view state (tab + layout) keyed by session id, so the same agent looks
// identical wherever it's shown — which also keeps its one shared tmux pane from
// being rendered at two different sizes. Tabs showing different agents are
// independent (separate tmux sessions, no interference).
//
// This is a classic <script> loaded BEFORE app.js; top-level globals it reads
// (activeSessionId, activeTab, layoutMode, perSessionTab, perSessionLayout,
// deckSortMode, deckGroupBy, currentTheme, notifyLevel, sysNotify, openTabsPerSession) and
// render fns (renderWorkHeader/renderWorkContent in app.js, deferredFit in
// terminal.js) are only dereferenced at call time, so there's no load-order TDZ.
const uiSync = (() => {
  try { return new BroadcastChannel("hadron-ui-sync"); } catch { return null; }
})();
let suppressBroadcast = false;

function broadcastUIState() {
  if (!uiSync || suppressBroadcast) return;
  try {
    // Describe the active agent's view (not a "switch to me" command). Include
    // the open-tab set so another tab on the same agent can render a tab this
    // one just opened — broadcasting activeTab alone left the receiver unable to
    // show a tab missing from its own openTabsPerSession.
    const openSet = openTabsPerSession[activeSessionId];
    uiSync.postMessage({
      sessionId: activeSessionId,
      activeTab,
      layoutMode,
      openTabs: openSet ? [...openSet] : [],
      // The value behind each artifact:<i> named above: the receiver's array
      // may not have caught up with this tab's (or be ahead of it), so it
      // translates by value instead of trusting the index.
      artValues: savedArtValues()[activeSessionId] || {},
    });
  } catch {}
}

let sysNotifyOff = false; // set by the toggle when the user turns it off
function readPersistedSysNotify() {
  try { const st = JSON.parse(localStorage.getItem("hadron-ui-state") || "{}"); return st.sysNotify === true; } catch { return false; }
}
const ART_FOLDERS_MAX = 200;   // toggles kept per agent
// Keys toggled in THIS browser tab. Every dashboard tab writes the one shared
// ui state: the stored toggles are the base and only the keys this tab
// toggled are written over them, so a tab never undoes another tab's choice.
const artFoldersTouched = {};
function noteArtFolderTouched(sid, key) {
  (artFoldersTouched[sid] ||= new Set()).add(key);
}
function noteArtFolderToggle(sid, key) {
  noteArtFolderTouched(sid, key);
  saveUIState();
}
function savedArtFolders() {
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem("hadron-ui-state") || "{}").artFolders || {}; } catch {}
  for (const [sid, keys] of Object.entries(artFoldersTouched)) {
    const set = new Set(Array.isArray(stored[sid]) ? stored[sid] : []);
    const mine = collapsedArtFolders[sid];
    for (const k of keys) { if (mine instanceof Set && mine.has(k)) set.add(k); else set.delete(k); }
    stored[sid] = [...set];
  }
  const merged = {};
  for (const [sid, keys] of Object.entries(stored)) if (Array.isArray(keys)) merged[sid] = new Set(keys);
  const out = {};
  const live = Array.isArray(sessions) && sessions.length ? new Set(sessions.map((x) => x.id)) : null;
  for (const [sid, set] of Object.entries(merged)) {
    if (live && !live.has(sid)) continue;
    const keys = [...(set instanceof Set ? set : [])].filter((k) => typeof k === "string" && k.length <= 4096).slice(-ART_FOLDERS_MAX);
    if (keys.length) out[sid] = keys;
  }
  return out;
}

// The value each saved `artifact:<i>` tab named, so a reload whose artifact
// array changed meanwhile (unpinned from the CLI, the agent's own PATCH, a
// restart in between) reopens the tabs on the same files (remapArtifactTabs).
let restoredArtValues = {};
function savedArtValues() {
  const out = {};
  for (const s of Array.isArray(sessions) ? sessions : []) {
    const refs = new Set([...(openTabsPerSession[s.id] || []), perSessionTab[s.id], s.id === activeSessionId ? activeTab : null]);
    const m = {};
    for (const t of refs) {
      if (typeof t !== "string" || !t.startsWith("artifact:")) continue;
      const i = parseInt(t.slice(9));
      const v = s.artifacts?.[i]?.value;
      if (typeof v === "string" && v.length <= 4096) m[i] = v;
    }
    if (Object.keys(m).length) out[s.id] = m;
  }
  // Before the first poll has answered (no agent listed) what was restored is
  // kept as it was; after it, only agents the dashboard lists are written, so
  // an archived or deleted agent's entry ages out (like artFolders).
  if (!Array.isArray(sessions) || sessions.length === 0) {
    for (const [sid, m] of Object.entries(restoredArtValues)) if (!out[sid]) out[sid] = m;
  }
  return out;
}

function saveUIState() {
  const openTabs = {};
  for (const [k, v] of Object.entries(openTabsPerSession)) {
    openTabs[k] = [...(v instanceof Set ? v : [])];
  }
  // Save current session's state before persisting
  rememberTab();
  perSessionLayout[activeSessionId] = layoutMode;
  const state = {
    activeSessionId,
    perSessionTab,
    perSessionLayout,
    openTabs,
    deckSortMode,
    deckGroupBy,
    deckFilter,
    deckStaleAfter,
    // Only keys a current group produces: a renamed or deleted group's key
    // would otherwise live in localStorage forever and pre-open a later namesake.
    deckStaleOpen: [...deckStaleOpen].filter((k) => liveStaleKeys().has(k)),
    deckShowStale,
    // Folder / Changed / Core toggles per agent (deviations from each group's
    // default) — a reload or a server restart keeps the panel as it was left.
    // Only agents the dashboard still lists, so an archived agent's set ages out.
    artFolders: savedArtFolders(),
    artValues: savedArtValues(),
    landingMigrated: true,
    landing: chatFirst ? "chat" : "terminal",
    chatDensity,
    quotaShowFrom,
    currentTheme,
    notifyLevel,
    // sysNotify: a tab that never enabled it (false in memory) must not write
    // false over the tab that went through the OS permission prompt — only an
    // explicit off (sysNotifyOff, set by the toggle) clears the persisted true.
    sysNotify: sysNotify || (!sysNotifyOff && readPersistedSysNotify()),
  };
  sysNotifyOff = false;
  localStorage.setItem("hadron-ui-state", JSON.stringify(state));
  // Per-tab: each browser tab restores the agent IT was showing after a reload,
  // rather than snapping to whichever tab wrote localStorage last.
  try { if (activeSessionId) sessionStorage.setItem("hadron-active-session", activeSessionId); } catch {}
  broadcastUIState();
}

if (uiSync) {
  uiSync.onmessage = (e) => {
    const msg = e.data;
    if (!msg) return;
    suppressBroadcast = true;
    try {
      const sid = msg.sessionId;
      if (!sid) return;
      const local = artTabTranslator(sid, msg.artValues);
      delete pendingArtTabs[sid];   // this message is the sender's whole picture: an older pending one is void
      if (Array.isArray(msg.openTabs)) msg.openTabs = msg.openTabs.map((t) => local(t)).filter(Boolean);
      if (msg.activeTab) {
        const a = local(msg.activeTab, true);
        msg.activeTab = a || defaultTab();
        if (!a && pendingArtTabs[sid]) pendingArtTabs[sid].fallback = msg.activeTab;
      }
      // Update the shared per-agent view model regardless of what this tab shows.
      if (msg.activeTab) perSessionTab[sid] = msg.activeTab;
      if (msg.layoutMode) perSessionLayout[sid] = msg.layoutMode;
      let openTabsChanged = false;
      if (Array.isArray(msg.openTabs)) {
        const cur = openTabsPerSession[sid];
        openTabsChanged = !cur || cur.size !== msg.openTabs.length
          || !msg.openTabs.every((t) => cur.has(t));
        openTabsPerSession[sid] = new Set(msg.openTabs);
      }
      // Re-render only if this tab is currently viewing that same agent — no
      // forced session switch (the whole point of the decouple).
      if (sid === activeSessionId) {
        if (openTabsChanged && typeof orphanDirtyPanesNotIn === "function") orphanDirtyPanesNotIn(sid, openTabsPerSession[sid]);
        let changed = openTabsChanged;
        if (msg.activeTab && msg.activeTab !== activeTab) { activeTab = msg.activeTab; changed = true; }
        if (msg.layoutMode && msg.layoutMode !== layoutMode) { layoutMode = msg.layoutMode; changed = true; }
        if (changed) {
          renderWorkHeader();
          renderWorkContent();
          deferredFit();
        }
      }
    } catch {}
    suppressBroadcast = false;
  };
}

// artifact:<i> as another dashboard tab named it → the index of the same
// value in THIS tab's array. A value this tab does not hold yet is PENDING:
// the sender may be ahead of this tab's last poll (a pin, or an unpin that
// moved it), so the tab is left out now and opened by value when the next
// poll that STARTED after the message arrived answers (resolvePendingArtTabs)
// — a poll already in flight may carry the server's picture from before the
// sender's write; still absent then, it is dropped. Its index is never
// trusted: inside the array it names another artifact. A tab sent without a
// value keeps its index.
let pendingArtTabs = {};   // { sid: { values: Set, active: value|null, fallback, seq } }
let sessionsPollSeq = 0;   // sessions polls started (fetchSessions)
function artTabTranslator(sid, values) {
  const arts = (Array.isArray(sessions) ? sessions : []).find((s) => s.id === sid)?.artifacts || [];
  const v = values && typeof values === "object" ? values : {};
  return (t, isActive = false) => {
    if (typeof t !== "string" || !t.startsWith("artifact:")) return t;
    const val = v[t.slice(9)];
    if (typeof val !== "string") return t;
    const j = arts.findIndex((a) => a && a.value === val);
    if (j >= 0) return `artifact:${j}`;
    const p = (pendingArtTabs[sid] ||= { values: new Set(), active: null, fallback: null, seq: sessionsPollSeq });
    p.seq = sessionsPollSeq; // every value added waits for a poll that started after it arrived
    p.values.add(val);
    if (isActive) p.active = val;
    return null;
  };
}

// A poll answered (pollSeq = its start number; Infinity = the boot read): a
// pending tab whose value this agent now holds opens on it; the shown tab
// moves to it only if nothing moved it off the fallback meanwhile. An entry
// recorded while this poll was in flight waits for the next one; any other
// lives for this one poll. Returns the agent ids where a tab opened or the
// shown tab moved.
function resolvePendingArtTabs(pollSeq = Infinity) {
  const changed = new Set();
  for (const [sid, p] of Object.entries(pendingArtTabs)) {
    if (!(p.seq < pollSeq)) continue;
    delete pendingArtTabs[sid];
    const arts = (sessions || []).find((s) => s.id === sid)?.artifacts || [];
    const at = (val) => arts.findIndex((a) => a && a.value === val);
    for (const val of p.values) {
      const j = at(val);
      if (j < 0) continue;
      (openTabsPerSession[sid] ||= new Set()).add(`artifact:${j}`);
      changed.add(sid);
    }
    if (p.active != null && at(p.active) >= 0 && perSessionTab[sid] === p.fallback) {
      const tab = `artifact:${at(p.active)}`;
      perSessionTab[sid] = tab;
      changed.add(sid);
      if (sid === activeSessionId && activeTab === p.fallback) activeTab = tab;
    }
  }
  return changed;
}

function restoreUIState() {
  try {
    const raw = localStorage.getItem("hadron-ui-state");
    if (!raw) return;
    const state = JSON.parse(raw);
    if (state.activeSessionId) activeSessionId = state.activeSessionId;
    // A per-tab override wins if this tab had previously chosen an agent.
    try {
      const perTab = sessionStorage.getItem("hadron-active-session");
      if (perTab) activeSessionId = perTab;
    } catch {}
    if (state.perSessionTab) perSessionTab = state.perSessionTab;
    if (state.perSessionLayout) perSessionLayout = state.perSessionLayout;
    if (state.openTabs) {
      for (const [k, v] of Object.entries(state.openTabs)) {
        openTabsPerSession[k] = new Set(v);
      }
    }
    // The landing moved from the browser (chatFirst) to the workspace
    // (`landing`, default chat). A state written before that has every agent
    // on "terminal" — the old only landing, not a choice — which would hide
    // the new default behind every card: forgotten once, then per-agent
    // choices stand.
    if (!state.landingMigrated) {
      for (const [k, v] of Object.entries(perSessionTab)) if (v === "terminal") delete perSessionTab[k];
      for (const set of Object.values(openTabsPerSession)) set.delete("terminal");
    }
    // GET /api/workspace failed this load: the landing seen last time stands
    // instead of a silent default.
    if (!landingKnown && (state.landing === "chat" || state.landing === "terminal")) chatFirst = state.landing === "chat";
    if (state.deckSortMode) deckSortMode = state.deckSortMode;
    if (state.deckGroupBy) deckGroupBy = state.deckGroupBy;
    if (state.deckFilter === "needs" || state.deckFilter === "all") deckFilter = state.deckFilter;
    if (typeof STALE_AFTER_MS === "object" && typeof state.deckStaleAfter === "string" && Object.hasOwn(STALE_AFTER_MS, state.deckStaleAfter)) deckStaleAfter = state.deckStaleAfter;
    // deckStaleOpen was a boolean before the per-group rows (one Stale section);
    // an old value is dropped, not read as a group key.
    if (Array.isArray(state.deckStaleOpen)) deckStaleOpen = new Set(state.deckStaleOpen.filter((k) => typeof k === "string" && k.length <= 200));
    if (typeof state.deckShowStale === "boolean") deckShowStale = state.deckShowStale;
    if (state.artFolders && typeof state.artFolders === "object" && !Array.isArray(state.artFolders)) {
      for (const [sid, keys] of Object.entries(state.artFolders)) {
        if (!Array.isArray(keys)) continue;
        const ok = keys.filter((k) => typeof k === "string" && k.length <= 4096).slice(-ART_FOLDERS_MAX);
        if (ok.length) collapsedArtFolders[sid] = new Set(ok);
      }
    }
    if (state.artValues && typeof state.artValues === "object" && !Array.isArray(state.artValues)) {
      for (const [sid, m] of Object.entries(state.artValues)) {
        if (!m || typeof m !== "object" || Array.isArray(m)) continue;
        const ok = {};
        for (const [i, v] of Object.entries(m)) if (/^\d{1,4}$/.test(i) && typeof v === "string" && v.length <= 4096) ok[i] = v;
        if (Object.keys(ok).length) restoredArtValues[sid] = ok;
      }
    }
    // chatFirst is the workspace's `landing` (fetched before restore), not browser state.
    // chatExpandAll (every tool card open) was the one toggle before the density levels.
    if (CHAT_DENSITIES.includes(state.chatDensity)) chatDensity = state.chatDensity;
    else if (state.chatExpandAll === true) chatDensity = "verbose";
    if (Array.isArray(QUOTA_SHOW_FROM) && QUOTA_SHOW_FROM.includes(state.quotaShowFrom)) quotaShowFrom = state.quotaShowFrom;
    if (state.currentTheme) currentTheme = state.currentTheme;
    if (state.notifyLevel) notifyLevel = state.notifyLevel;
    if (typeof state.sysNotify === "boolean") sysNotify = state.sysNotify;
    layoutMode = perSessionLayout[activeSessionId] || "tabs";
    activeTab = perSessionTab[activeSessionId] || defaultTab();
  } catch {}
}
