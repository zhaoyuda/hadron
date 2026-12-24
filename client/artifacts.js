// ═══ ARTIFACT PANE ═══ — extracted from app.js (classic <script>, loaded before app.js).
// Owns the artifact-pane subsystem: the persistent artifact cache + offscreen pool,
// renderArtifactView and its renderers (CSV table, code/SQL syntax views, marimo and
// jupyter notebooks), split-pane artifact panes (renderPaneContent), mtime auto-reload
// polling, copy/download action buttons, the artifact tab context menu, the
// add-artifact popover, and artifact add/remove against the sessions API.
// Seam — reads app.js globals (sessions, activeSessionId, activeTab, openTabsPerSession)
// and helpers (esc, render, renderWorkHeader, switchTab, closeTab, saveSplitNotes,
// hideAddPopover, armPopoverDismiss, clampPopover) at call time only — no load-order TDZ.
// Seam — app.js calls in: stashArtifacts/showArtifactInContainer/renderPaneContent/
// startArtifactMtimePolling (renderWorkContent), stopArtifactServer (closeTab),
// stopAllArtifactServers (closeSession), reloadCurrentArtifact (Ctrl+Shift+R),
// showArtifactTabContextMenu (tab right-click), removeArtifact/showArtifactPopover/
// addArtifact (right panel). markdown.js reads/writes artifactCache (typeof-guarded);
// markdown.js/data-preview.js/file-icons.js helpers (isHTMLFile,
// renderHTMLArtifact, openVimEditor, csvStatsHTML, nbErrorBannerHTML, fileExtIcon,
// folderIcon, noteMarimoNotebook, ...) are called at runtime — those files load first.


// ═══ ARTIFACT CACHE + PANES ═══
// Scroll memory across a silent re-render (the mtime poller, or a tab switch
// that finds the file changed): the artifact element is thrown away and built
// again, which lands the reader back at the top of a file the agent is still
// writing (prod 2026-10-08: "it keeps yanking me back up"). Remember where the
// pane and any scrolled descendant (a CSV table) were, restore after the new
// content is in; a reader at the bottom stays at the bottom as the file grows.
const artifactScrollMemo = new Map(); // cache key -> { top, left, atBottom, inner: [{ path, top, left }] }
function rememberArtifactScroll(key, el) {
  if (!el || !el.isConnected) return;
  const inner = [];
  for (const d of el.querySelectorAll("*")) {
    if (!(d.scrollTop > 0 || d.scrollLeft > 0)) continue;
    // Identify the descendant by its class path so the rebuilt DOM can be matched.
    const path = [];
    for (let n = d; n && n !== el; n = n.parentElement) {
      const cls = (n.getAttribute("class") || "").trim();
      path.unshift(cls ? `.${cls.split(/\s+/).join(".")}` : n.tagName.toLowerCase());
    }
    const sel = path.join(" > ");
    // Several blocks can share one class path (two code fences): keep the index.
    let idx = 0;
    try { idx = Array.prototype.indexOf.call(el.querySelectorAll(sel), d); } catch {}
    inner.push({ path: sel, idx: Math.max(0, idx), top: d.scrollTop, left: d.scrollLeft });
  }
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  if (!(el.scrollTop > 0 || el.scrollLeft > 0 || inner.length)) { artifactScrollMemo.delete(key); return; }
  artifactScrollMemo.set(key, { top: el.scrollTop, left: el.scrollLeft, atBottom, inner });
}
function restoreArtifactScroll(key, el) {
  const m = artifactScrollMemo.get(key);
  if (!m) return;
  artifactScrollMemo.delete(key);
  if (!el || !el.isConnected) return;
  const apply = () => {
    if (!el.isConnected) return;
    el.scrollTop = m.atBottom ? el.scrollHeight : m.top;
    el.scrollLeft = m.left;
    for (const i of m.inner) {
      let d = null;
      try { d = el.querySelectorAll(i.path)[i.idx || 0] || null; } catch {}
      if (d) { d.scrollTop = i.top; d.scrollLeft = i.left; }
    }
  };
  apply();
  // Layout can still move after the first paint (images, late fonts): apply
  // once more on the next frame and after every image in the view loads.
  requestAnimationFrame(apply);
  for (const img of el.querySelectorAll("img")) {
    if (!img.complete) img.addEventListener("load", apply, { once: true });
  }
}

// Persistent artifact cache: "sessionId:tabId" -> { el, mtime, hasIframe }
// These elements live hidden in #artifact-pool and get moved into view when needed
const artifactCache = new Map();
const ARTIFACT_CACHE_MAX = 10;

function getArtifactPool() {
  let pool = document.getElementById("artifact-pool");
  if (!pool) {
    pool = document.createElement("div");
    pool.id = "artifact-pool";
    pool.style.position = "absolute";
    pool.style.left = "-9999px";
    pool.style.width = "1px";
    pool.style.height = "1px";
    pool.style.overflow = "hidden";
    document.body.appendChild(pool);
  }
  return pool;
}

// Tab id → artifact descriptor. `artifact:N` indexes the session's artifacts array;
// `file:<abs path>` is an ephemeral viewer tab (dir-artifact children) — same
// rendering pipeline, no artifacts-array entry.
function artFromTabId(session, tabId) {
  if (typeof tabId !== "string") return null;
  if (tabId.startsWith("artifact:")) {
    const idx = parseInt(tabId.split(":")[1]);
    return session?.artifacts?.[idx] || null;
  }
  if (tabId.startsWith("file:")) return { type: "file", value: tabId.slice(5) };
  return null;
}

function isViewerTab(tabId) {
  return typeof tabId === "string" && (tabId.startsWith("artifact:") || tabId.startsWith("file:"));
}

async function showArtifactInContainer(container, session, tabId) {
  const art = artFromTabId(session, tabId);
  if (!art) return;

  const key = `${session.id}:${tabId}`;
  container.style.display = "block";
  container.classList.add("active");
  ensureArtifactCloseButton(container);

  // Hide all children first, then show the right one (keep the corner close button)
  for (const child of container.children) {
    if (child.id === "artifact-close-btn") continue;
    child.style.display = "none";
  }

  const cached = artifactCache.get(key);
  if (cached) {
    if (cached.hasIframe) {
      // Iframe is already a child of container — just show it (no DOM move = no reload)
      if (cached.el.parentNode === container) {
        cached.el.style.display = "block";
        return;
      }
      // Fell out of container (e.g. session switch) — re-append from pool
      container.appendChild(cached.el);
      cached.el.style.display = "block";
      return;
    }
    // File-based artifact: check if file changed (or appeared — a pane rendered
    // while the file was still missing has mtime null and `missing` set).
    if (art.type === "file" && (cached.mtime || cached.missing)) {
      try {
        const resp = await fetch(`/api/file?path=${encodeURIComponent(art.value)}`, { method: "HEAD" });
        const mtime = resp.headers.get("X-File-Mtime");
        if (mtime === (cached.mtime || cached.missingMtime || null)) {
          if (cached.el.parentNode !== container) container.appendChild(cached.el);
          cached.el.style.display = "block";
          return;
        }
      } catch {}
    }
    // Stale — evict and re-render (where the reader was comes along)
    rememberArtifactScroll(key, cached.el);
    if (cached.el.parentNode) cached.el.parentNode.removeChild(cached.el);
    artifactCache.delete(key);
  }

  const artEl = document.createElement("div");
  artEl.className = "artifact-persistent";
  artEl.dataset.cacheKey = key;
  artEl.style.width = "100%";
  artEl.style.height = "100%";
  artEl.style.overflow = "auto";
  container.appendChild(artEl);

  // Evict oldest if over limit
  if (artifactCache.size >= ARTIFACT_CACHE_MAX) {
    const oldest = artifactCache.keys().next().value;
    const oldEntry = artifactCache.get(oldest);
    if (oldEntry?.el?.parentNode) oldEntry.el.parentNode.removeChild(oldEntry.el);
    artifactCache.delete(oldest);
  }
  artifactCache.set(key, { el: artEl, mtime: null, hasIframe: false, htmlFile: false, missing: false, missingMtime: null });

  renderArtifactView(artEl, art, (mtime, hasIframe, htmlFile = false, missingMtime = null) => {
    // The key as of now: a remap while the render was in flight renamed the
    // entry and the element's data-cache-key (remapArtifactTabs).
    const key = artEl.dataset.cacheKey;
    const entry = artifactCache.get(key);
    if (!entry || entry.el !== artEl) return;
    entry.mtime = mtime; entry.hasIframe = hasIframe; entry.htmlFile = htmlFile;
    // A file pane that rendered with no mtime rendered an error/404 — the file
    // was not there yet (an agent adds the artifact before writing it). The
    // poller and the tab-switch check treat "now it exists" as a change.
    // `missingMtime` is what HEAD reported at the failed render (a directory
    // or unreadable file HEADs fine but can't be read): only a DIFFERENT
    // mtime counts as "appeared" — never re-render into the same failure.
    entry.missing = !hasIframe && mtime == null;
    entry.missingMtime = missingMtime;
    if (mtime != null && !hasIframe) restoreArtifactScroll(key, artEl); // content is in: put the reader back
    else artifactScrollMemo.delete(key);
  });
}

// Corner close button — closing the current file from the pane itself is the
// natural gesture while reading/editing (the tab-bar × is far away). One
// persistent element per container; closes the ACTIVE artifact tab.
function ensureArtifactCloseButton(container) {
  let btn = container.querySelector("#artifact-close-btn");
  if (!btn) {
    btn = document.createElement("div");
    btn.id = "artifact-close-btn";
    btn.title = "Close file";
    btn.textContent = "×";
    btn.addEventListener("click", () => {
      if (isViewerTab(activeTab) && typeof closeTab === "function") {
        closeTab(activeTab);
      }
    });
    container.appendChild(btn);
  }
  btn.style.display = "flex";
}

function stopArtifactServer(session, tabId) {
  const art = artFromTabId(session, tabId);
  if (!art || art.type !== "file") return;
  const path = art.value;
  if (path.endsWith(".py")) {
    fetch("/api/marimo/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filePath: path }) });
  } else if (path.endsWith(".ipynb")) {
    fetch("/api/jupyter/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ filePath: path }) });
  }
  const key = `${session.id}:${tabId}`;
  const cached = artifactCache.get(key);
  if (cached?.el?._mtimePoller) clearInterval(cached.el._mtimePoller);
  if (cached?.el?.parentNode) cached.el.parentNode.removeChild(cached.el);
  artifactCache.delete(key);
}

function stopAllArtifactServers(sessionId) {
  const session = sessions.find(s => s.id === sessionId);
  if (!session?.artifacts) return;
  for (let i = 0; i < session.artifacts.length; i++) {
    stopArtifactServer(session, `artifact:${i}`);
  }
}

function stashArtifacts() {
  const pool = getArtifactPool();
  for (const [, entry] of artifactCache) {
    const el = entry.el;
    if (entry.hasIframe) {
      // Never move iframes between DOM parents — just hide in place
      el.style.display = "none";
    } else if (el.parentNode && el.parentNode.id !== "artifact-pool") {
      pool.appendChild(el);
    }
  }
}

function reloadCurrentArtifact() {
  if (!isViewerTab(activeTab)) return;
  // Don't yank the rug out from under someone mid-edit in the CSV textarea.
  const ae = document.activeElement;
  if (ae && ae.classList && ae.classList.contains("csv-edit-area")) return;
  // Same for the built-in text editor: focused, or open with unsaved changes.
  if (ae && ae.classList && ae.classList.contains("text-edit-area")) return;
  const session = sessions.find(s => s.id === activeSessionId);
  if (!session) return;
  const key = `${session.id}:${activeTab}`;
  const cached = artifactCache.get(key);
  if (cached?.el?.querySelector?.('.text-edit-area[data-dirty="1"]')) return;
  if (cached?.hasIframe) return;
  // Static HTML file: reload the iframe in-place with a fresh cache-buster
  // (keep the cache entry; just refetch the new mtime and re-point src).
  if (cached?.htmlFile) {
    const art = artFromTabId(session, activeTab);
    if (art && cached.el) {
      reloadHTMLPaneFromDisk(cached.el, art.value, (m) => { cached.mtime = m; cached.missing = m == null; });
      return;
    }
  }
  // Close vim if open on the cached element
  if (cached?.el) closeVimEditor(cached.el);
  if (cached?.el) rememberArtifactScroll(key, cached.el);
  if (cached?.el?.parentNode) cached.el.parentNode.removeChild(cached.el);
  artifactCache.delete(key);
  const container = document.getElementById("artifact-container");
  if (!container) return;
  showArtifactInContainer(container, session, activeTab);
}

// Auto-reload: poll mtime for the active artifact tab + any split-pane HTML panes.
// The change baseline is always the mtime of the content ON SCREEN (cache/watch
// entry, set by the render that fetched it) — never the poller's own first HEAD.
// A first-tick baseline arrives up to 3s after render and silently swallows any
// disk write inside that window (the "stale HTML iframe" bug).
let artifactMtimePoller = null;
let htmlPaneWatches = []; // split-mode HTML panes: { el, path, mtime }

function startArtifactMtimePolling() {
  stopArtifactMtimePolling();
  if (typeof annotationsSyncPolling === "function") annotationsSyncPolling(); // annotations.js mirrors this lifecycle
  const session = sessions.find(s => s.id === activeSessionId);
  if (!session) return;

  // Tab mode: the active file-based artifact (md/csv/static notebooks silently
  // auto-reload; HTML and live marimo/jupyter iframes get an update pill — see
  // the tick below). url artifacts have no file to watch.
  // Resolved again on every tick (tabNow): a remap renames the active tab and
  // its cache entry together, so a target captured here would go stale.
  const tabNow = () => {
    if (activeSessionId !== session.id || !isViewerTab(activeTab)) return null;
    const s = sessions.find((x) => x.id === session.id);
    const art = s && artFromTabId(s, activeTab);
    return art?.type === "file" ? { art, key: `${session.id}:${activeTab}` } : null;
  };
  const tabWatched = !!tabNow();

  // Split mode: HTML panes render outside the artifact cache, so watch them
  // directly. Their iframe was just created from the current file — HEAD now to
  // record what's on screen as the baseline (404 → `missing`: the pane shows an
  // error until the file appears, then reloads silently).
  htmlPaneWatches = [
    ...Array.from(document.querySelectorAll(".split-pane[data-html-path]")).map((el) => ({ el, path: el.dataset.htmlPath, mtime: null, missing: false })),
    // Image panes too: a picture has no state to lose, so a change repaints
    // it silently instead of raising the pill.
    ...Array.from(document.querySelectorAll(".split-pane[data-img-path]")).map((el) => ({ el, path: el.dataset.imgPath, mtime: null, missing: false, image: true })),
  ];
  for (const w of htmlPaneWatches) {
    fetch(`/api/file?path=${encodeURIComponent(w.path)}`, { method: "HEAD" })
      .then((r) => { if (w.mtime !== null) return; if (r.ok) w.mtime = r.headers.get("X-File-Mtime"); else w.missing = true; })
      .catch(() => {});
  }

  if (!tabWatched && htmlPaneWatches.length === 0) return;

  artifactMtimePoller = setInterval(async () => {
    const tabTarget = tabNow();
    if (tabTarget) {
      try {
        const r = await fetch(`/api/file?path=${encodeURIComponent(tabTarget.art.value)}`, { method: "HEAD" });
        const mtime = r.headers.get("X-File-Mtime");
        const cached = artifactCache.get(tabTarget.key);
        if (!cached) {
          // evicted — fall through to the split-pane watches below
        } else if (cached.hasIframe) {
          // Live jupyter editor (proxy URL): the server process holds the
          // notebook it loaded — an agent rewriting the file on disk is
          // invisible to it until the page reloads. Same pill as HTML; the
          // click re-points the iframe at the proxy with a cache-buster.
          // (marimo iframes are not selected: marimo --watch reloads itself.)
          const live = liveNotebookIframe(cached.el);
          if (live && live.dataset.mtime && mtime && mtime !== live.dataset.mtime) {
            showArtifactUpdatePill(cached.el, () => reloadLiveNotebook(live, tabTarget.art.value));
          }
        } else if (cached.missing) {
          // Rendered as "could not load" / 404: the file has now appeared —
          // nothing on screen to preserve, paint it. Same mtime as at the
          // failed render = same failure (e.g. a directory): leave it.
          if (mtime && mtime !== cached.missingMtime) reloadCurrentArtifact();
        } else if (cached.mtime && mtime && mtime !== cached.mtime) {
          // (cached.mtime null = initial render still in flight; it will paint
          // the latest content anyway — nothing to compare against yet.)
          if (cached.htmlFile) {
            // Live iframe: a silent reload destroys its state (scroll, form
            // input, JS app state) — offer a reload instead of forcing one.
            showArtifactUpdatePill(cached.el, () =>
              reloadHTMLPaneFromDisk(cached.el, tabTarget.art.value, (m) => { cached.mtime = m; cached.missing = m == null; }));
          } else {
            reloadCurrentArtifact();
          }
        }
      } catch {}
    }
    for (const w of htmlPaneWatches) {
      if (!w.el.isConnected || (w.mtime === null && !w.missing)) continue;
      try {
        const r = await fetch(`/api/file?path=${encodeURIComponent(w.path)}`, { method: "HEAD" });
        const mtime = r.headers.get("X-File-Mtime");
        if (!mtime) continue;
        if (w.image) {
          if (w.missing || mtime !== w.mtime) renderImageArtifact(w.el, w.path, (m) => { w.mtime = m; w.missing = m == null; });
        } else if (w.missing) {
          reloadHTMLPaneFromDisk(w.el, w.path, (m) => { w.mtime = m; w.missing = m == null; });
        } else if (mtime !== w.mtime) {
          showArtifactUpdatePill(w.el, () =>
            reloadHTMLPaneFromDisk(w.el, w.path, (m) => { w.mtime = m; }));
        }
      } catch {}
    }
  }, 3000);
}

function stopArtifactMtimePolling() {
  if (artifactMtimePoller) { clearInterval(artifactMtimePoller); artifactMtimePoller = null; }
  htmlPaneWatches = [];
}

// "File updated" pill on a live HTML iframe. Idempotent — one pill per pane;
// stays until clicked (the underlying file may keep changing; the click always
// loads whatever is newest).
function showArtifactUpdatePill(container, onReload) {
  if (!container || container.querySelector(".artifact-update-pill")) return;
  // The pill is absolutely positioned — anchor it to this pane, not to whatever
  // positioned ancestor happens to be above (notebook panes are plain divs).
  if (getComputedStyle(container).position === "static") container.style.position = "relative";
  const pill = document.createElement("button");
  pill.type = "button";
  pill.className = "artifact-update-pill";
  pill.innerHTML = `File updated <span class="aup-action">↻ Reload</span>`;
  pill.addEventListener("click", () => { pill.remove(); onReload(); });
  container.appendChild(pill);
}

// Live jupyter iframe inside a pane, if the editor has come up. (marimo is
// launched with --watch and picks up disk writes itself — verified against
// marimo 0.23: the cell code updates in place and is marked stale — so it
// gets no Hadron-side pill.)
function liveNotebookIframe(el) {
  return el ? el.querySelector("iframe.jupyter-live") : null;
}

// Stamp a live-notebook iframe with the file's mtime as of when the editor was
// launched — the poller's change baseline (see startArtifactMtimePolling).
function headMtime(filePath) {
  return fetch(`/api/file?path=${encodeURIComponent(filePath)}`, { method: "HEAD" })
    .then((r) => (r.ok ? r.headers.get("X-File-Mtime") : null))
    .catch(() => null);
}

// Re-point a live-notebook iframe at the proxy with a fresh cache-buster so the
// editor reloads the notebook from disk; the new mtime becomes the baseline.
function reloadLiveNotebook(iframe, filePath) {
  headMtime(filePath).then((mtime) => {
    const base = iframe.dataset.baseSrc || iframe.getAttribute("src");
    iframe.dataset.baseSrc = base;
    iframe.dataset.mtime = mtime || "";
    iframe.src = `${base}${base.includes("?") ? "&" : "?"}_=${encodeURIComponent(mtime || Date.now())}`;
  });
}

// HEAD for the current mtime, then re-point the pane's iframe at it.
function reloadHTMLPaneFromDisk(el, filePath, onMtime) {
  fetch(`/api/file?path=${encodeURIComponent(filePath)}`, { method: "HEAD" })
    .then((r) => (r.ok ? r.headers.get("X-File-Mtime") : null))
    .catch(() => null)
    .then((mtime) => {
      if (reloadHTMLIframe(el, filePath, mtime) && onMtime) onMtime(mtime);
    });
}

function renderPaneContent(pane, tabId, session) {
  if (tabId === "notes") {
    const noteVal = session?.notes || "";
    pane.innerHTML = `<textarea class="split-pane-notes" placeholder="Write notes here..." oninput="saveSplitNotes()">${esc(noteVal)}</textarea>`;
  } else if (isViewerTab(tabId)) {
    // Try cache first for split pane artifacts too (only iframe-based)
    const key = `${session.id}:${tabId}`;
    const cached = artifactCache.get(key);
    if (cached?.hasIframe) {
      pane.appendChild(cached.el);
      cached.el.style.display = "block";
      return;
    }
    const art = artFromTabId(session, tabId);
    if (!art) return;
    if (art.type === "url") {
      pane.innerHTML = `<iframe class="artifact-iframe" src="${esc(art.value)}" sandbox="${urlArtifactSandbox(art.value)}"></iframe>`;
    } else {
      if (isHTMLFile(art.value)) {
        renderHTMLArtifact(pane, art.value);
      } else if (isImageFile(art.value)) {
        pane.dataset.imgPath = art.value; // the mtime poller reloads it silently (startArtifactMtimePolling)
        renderImageArtifact(pane, art.value);
      } else {
        pane.innerHTML = `<div class="artifact-file-loading">Loading...</div>`;
        fetch(`/api/file?path=${encodeURIComponent(art.value)}`)
          .then((r) => r.ok ? r.text().then((text) => ({ text, rev: r.headers.get("X-File-Revision") })) : fileErrorText(r, art.value).then((msg) => Promise.reject({ msg })))
          .then(({ text, rev }) => {
            if (isMarimoNotebook(text, art.label || art.value)) {
              if (noteMarimoNotebook(art.value)) renderWorkHeader();
              renderMarimoNotebook(pane, text, art.value);
            } else if (isCSVFile(art.value)) {
              renderCSVTable(pane, text, art.value, rev); // conditional Save, like the tab's (a change on disk → the conflict dialog)
            } else if (isJupyterNotebook(art.value)) {
              renderJupyterNotebook(pane, text, art.value);
            } else if (isMarkdownFile(art.value)) {
              renderMarkdownArtifact(pane, text, art.value);
            } else {
              pane.style.position = "relative";
              if (editorPref() === "vim") openVimEditor(pane, art.value, false);
              else openTextEditor(pane, art.value, false);
            }
          })
          .catch((e) => showFileError(pane, (e && e.msg) || "Could not load file"));
      }
    }
  }
}

// ═══ CSV TABLE VIEWER ═══

// The extensions /api/file serves as bytes (server IMAGE_MIMES): shown as a
// picture, never fed to the text editor (which painted a png as garbage).
const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|ico|bmp|avif)$/i;
function isImageFile(filePath) { return IMAGE_EXTS.test(filePath || ""); }
// Fetches the picture's mtime first so the poller has its baseline and a
// disk change (the agent re-renders a chart) reloads it silently with a
// fresh URL; a missing file shows the usual error until it appears.
function renderImageArtifact(container, filePath, onMeta) {
  container.innerHTML = `<div class="artifact-file-loading">Loading...</div>`;
  headMtime(filePath).then((mtime) => {
    if (mtime == null) {
      showFileError(container, `Could not load file: ${filePath}`);
      if (onMeta) onMeta(null, false, false, null);
      fileErrorTextFor(filePath).then((msg) => { if (container.querySelector(".artifact-file-error")) showFileError(container, msg); });
      return;
    }
    const name = filePath.split("/").pop();
    container.innerHTML = `<div class="artifact-image-wrap"><img class="artifact-image" src="/api/file?path=${encodeURIComponent(filePath)}&v=${encodeURIComponent(mtime)}" alt="${esc(name)}" title="${esc(name)} — click to view at full size"></div>`;
    const img = container.querySelector(".artifact-image");
    img.addEventListener("click", () => img.classList.toggle("full"));
    // The cookie that authenticates an <img> is stale for a few seconds after a
    // server restart, until a token-bearing request hands out the new one: on
    // the first error, wait for one (the HEAD) and retry once with a fresh URL.
    let retried = false;
    img.addEventListener("error", () => {
      if (!retried) {
        retried = true;
        headMtime(filePath).then((m) => {
          if (m == null) return fileErrorTextFor(filePath).then((msg) => showFileError(container, msg));
          img.src = `/api/file?path=${encodeURIComponent(filePath)}&v=${encodeURIComponent(m)}&r=${Date.now()}`;
        });
        return;
      }
      container.innerHTML = `<div class="artifact-file-error">Could not load image: ${esc(filePath)}</div>`;
    });
    if (onMeta) onMeta(mtime, false);
  });
}

function isCSVFile(filePath) {
  if (!filePath) return false;
  return filePath.toLowerCase().endsWith('.csv');
}

function parseCSV(text) {
  const rows = [];
  let current = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        current.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && i + 1 < text.length && text[i + 1] === '\n') i++;
        current.push(field);
        field = '';
        if (current.length > 1 || current[0] !== '') rows.push(current);
        current = [];
      } else {
        field += ch;
      }
    }
  }
  // Last field/row
  current.push(field);
  if (current.length > 1 || current[0] !== '') rows.push(current);

  if (rows.length === 0) return { headers: [], rows: [] };
  return { headers: rows[0], rows: rows.slice(1) };
}

// Remember preview-vs-edit preference per file extension (e.g. CSV defaults to
// the table, but if a user flips to edit we restore that next time).
function artifactModePref(ext, fallback) {
  try { return localStorage.getItem(`hadron-artmode-${ext}`) || fallback; }
  catch { return fallback; }
}
function setArtifactModePref(ext, mode) {
  try { localStorage.setItem(`hadron-artmode-${ext}`, mode); } catch {}
}

function renderCSVTable(container, text, filePath, fileRev) {
  let raw = text;
  let saved = text;   // the content last loaded or saved: what "unsaved" is measured against
  // Unsaved text in this CSV pane, in edit mode (the textarea) or preview mode
  // (the working buffer an Edit → Preview carried over) — releaseOrphanPanes /
  // remapSplitPanes read it through paneHasUnsaved.
  container.dataset.csvHost = "1";
  container.__csvUnsaved = () => {
    const ta = container.querySelector('.csv-edit-area');
    return (ta ? ta.value : raw) !== saved;
  };
  let baseRev = fileRev; // revision the edit buffer is based on (conditional saves)
  let mode = artifactModePref("csv", "preview");
  const macKey = navigator.platform.includes('Mac') ? '⌘' : 'Ctrl';

  function toggleBar(active) {
    const previewSel = active === "preview" ? " active" : "";
    const editSel = active === "edit" ? " active" : "";
    return `<div class="csv-toggle">`
      + `<button class="csv-toggle-btn${previewSel}" data-mode="preview">Preview</button>`
      + `<button class="csv-toggle-btn${editSel}" data-mode="edit">Edit</button>`
      + `</div>`;
  }

  function wireToggle() {
    container.querySelectorAll('.csv-toggle-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.mode;
        if (next === mode) return;
        // Leaving edit mode: carry the textarea's current text into the working
        // buffer so Preview reflects in-progress edits (Save persists to disk).
        if (mode === "edit") {
          const ta = container.querySelector('.csv-edit-area');
          if (ta) raw = ta.value;
        }
        mode = next;
        setArtifactModePref("csv", mode);
        render();
      });
    });
  }

  function renderEdit() {
    container.innerHTML = `<div class="csv-root">`
      + toggleBar("edit")
      + `<div class="csv-edit-wrap">`
      + `<textarea class="csv-edit-area" spellcheck="false">${esc(raw)}</textarea>`
      + `<div class="csv-edit-bar">`
      + `<span class="csv-edit-status"></span>`
      + `<button class="csv-edit-save">Save <span class="md-toggle-key">${macKey}+S</span></button>`
      + `</div></div></div>`;
    wireToggle();
    const ta = container.querySelector('.csv-edit-area');
    const status = container.querySelector('.csv-edit-status');
    const saveBtn = container.querySelector('.csv-edit-save');

    // Conditional save — same contract as the text editor (codex QA P0-3: the
    // CSV path used to be an unconditional write that silently clobbered
    // agent edits). Draft persistence for CSV is still P1; this closes the
    // silent-overwrite half.
    function save(revOverride) {
      const content = ta.value;
      status.textContent = "Saving…";
      saveBtn.disabled = true;
      fetch(`/api/file`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: filePath, content, ...(revOverride || baseRev ? { baseRevision: revOverride || baseRev } : {}) }),
      })
        .then((r) => {
          if (r.ok) return r;
          if (r.status === 409) {
            return r.json().then((j) => {
              if (j.currentContent === content) return { idempotent: true, rev: j.currentRevision };
              status.textContent = "";
              if (typeof showSaveConflictDialog === "function") {
                showSaveConflictDialog({
                  filePath, container,
                  draftContent: content,
                  diskContent: j.currentContent,
                  onOverwrite: () => save(j.currentRevision),
                  onDismiss: () => { status.textContent = "Conflict — not saved"; },
                });
              } else {
                status.textContent = "File changed on disk — reopen to reload";
              }
              return Promise.reject({ handled: true });
            });
          }
          return r.json().catch(() => ({})).then((j) => Promise.reject({ msg: j.error }));
        })
        .then((r) => {
          raw = content;
          saved = content;
          status.textContent = "Saved";
          if (r.idempotent) { baseRev = r.rev; }
          else {
            baseRev = r.headers.get("X-File-Revision") || baseRev;
            // Pre-set the cache entry's mtime (the poller's baseline) to our own
            // write so it doesn't fire a reload that would rebuild the textarea
            // out from under the user.
            const newMtime = r.headers.get("X-File-Mtime");
            const cacheKey = ta.closest("[data-cache-key]")?.dataset.cacheKey;
            const entry = cacheKey ? artifactCache.get(cacheKey) : null;
            if (newMtime && entry) entry.mtime = newMtime;
          }
          setTimeout(() => { if (status.textContent === "Saved") status.textContent = ""; }, 1500);
        })
        .catch((e) => { if (!e || !e.handled) status.textContent = (e && e.msg) || "Save failed"; })
        .finally(() => { saveBtn.disabled = false; });
    }

    saveBtn.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus in the textarea
    saveBtn.addEventListener('click', () => save());
    ta.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
      }
    });
  }

  function renderPreview() {
    const { headers, rows } = parseCSV(raw);
    if (headers.length === 0) {
      container.innerHTML = `<div class="csv-root">` + toggleBar("preview") + `<pre class="artifact-code">${esc(raw)}</pre>` + `</div>`;
      wireToggle();
      return;
    }

    let sortCol = -1;
    let sortAsc = true;
    let sortedRows = rows.slice();

    // Data-aware strip (data-preview.js): computed once per parse, not per sort.
    const statsHtml = csvStatsHTML(computeCSVStats(headers, rows));

    function renderTable() {
      let thead = '<tr>';
      for (let i = 0; i < headers.length; i++) {
        let arrow = '';
        if (sortCol === i) arrow = sortAsc ? ' ▲' : ' ▼';
        thead += `<th data-col="${i}">${esc(headers[i])}${arrow}</th>`;
      }
      thead += '</tr>';

      let tbody = '';
      for (const row of sortedRows) {
        tbody += '<tr>';
        for (let i = 0; i < headers.length; i++) {
          tbody += `<td>${esc(row[i] || '')}</td>`;
        }
        tbody += '</tr>';
      }

      container.innerHTML = `<div class="csv-root">`
        + toggleBar("preview")
        + statsHtml
        + `<div class="csv-table-wrapper">`
        + `<table class="csv-table"><thead>${thead}</thead><tbody>${tbody}</tbody></table>`
        + `</div>`
        + `<div class="csv-footer">${sortedRows.length} row${sortedRows.length !== 1 ? 's' : ''}</div>`
        + `</div>`;
      wireToggle();

      container.querySelectorAll('.csv-table th').forEach(th => {
        th.addEventListener('click', () => {
          const col = parseInt(th.dataset.col);
          if (sortCol === col) {
            sortAsc = !sortAsc;
          } else {
            sortCol = col;
            sortAsc = true;
          }
          sortedRows.sort((a, b) => {
            const va = a[col] || '';
            const vb = b[col] || '';
            const na = Number(va), nb = Number(vb);
            if (!isNaN(na) && !isNaN(nb) && va !== '' && vb !== '') {
              return sortAsc ? na - nb : nb - na;
            }
            return sortAsc ? va.localeCompare(vb) : vb.localeCompare(va);
          });
          renderTable();
        });
      });
    }

    renderTable();
  }

  function render() {
    if (mode === "edit") renderEdit();
    else renderPreview();
  }

  render();
}

// ═══ CODE SYNTAX HIGHLIGHTING ═══
const CODE_EXTENSIONS = {
  '.py': 'python', '.js': 'javascript', '.ts': 'typescript', '.json': 'json',
  '.yaml': 'yaml', '.yml': 'yaml', '.sh': 'bash', '.bash': 'bash',
  '.css': 'css', '.html': 'xml', '.htm': 'xml', '.go': 'go', '.rs': 'rust',
  '.sql': 'sql', '.toml': 'ini', '.rb': 'ruby', '.java': 'java',
  '.c': 'c', '.cpp': 'cpp', '.h': 'c', '.hpp': 'cpp', '.xml': 'xml',
  '.dockerfile': 'dockerfile', '.tf': 'hcl', '.lua': 'lua',
};

function getLanguageFromPath(filePath) {
  if (!filePath) return null;
  const name = filePath.split('/').pop().toLowerCase();
  if (name === 'dockerfile') return 'dockerfile';
  const dotIdx = name.lastIndexOf('.');
  if (dotIdx === -1) return null;
  const ext = name.slice(dotIdx);
  return CODE_EXTENSIONS[ext] || null;
}

// ═══ ARTIFACT ACTIONS (Copy / Download) ═══

/**
 * Copy text to clipboard. Uses navigator.clipboard when available (secure
 * contexts: localhost, HTTPS). Falls back to the hidden-textarea +
 * execCommand("copy") trick for plain-http Tailscale access (no
 * navigator.clipboard at all) and when writeText is refused (a webview's
 * permission policy). Call it from the click itself: both need the gesture.
 */
// `{ retry: false }` skips the textarea after a REFUSED writeText: a write with
// no gesture behind it (a pane's OSC 52) would only steal the terminal's focus
// and hide the refusal the caller turns into a one-click offer.
function copyTextToClipboard(text, { retry = true } = {}) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    const w = navigator.clipboard.writeText(text);
    return retry ? w.catch(() => copyViaTextarea(text)) : w;
  }
  return copyViaTextarea(text);
}

function copyViaTextarea(text) {
  return new Promise((resolve, reject) => {
    const prev = document.activeElement; // the terminal's textarea, the composer…
    const restore = () => { try { if (prev && prev !== document.body && prev.isConnected) prev.focus({ preventScroll: true }); } catch {} };
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      const ok = document.execCommand("copy");
      document.body.removeChild(ta); restore();
      if (ok) resolve(); else reject(new Error("execCommand copy failed"));
    } catch (e) {
      document.body.removeChild(ta); restore();
      reject(e);
    }
  });
}

/**
 * Inject Copy + Download action buttons into an artifact container.
 * textFn: () => string  — returns the text to copy/download (called lazily).
 * filename: string      — suggested download filename.
 * Buttons live top-right, matching the .md-toggle chip style.
 */
function addArtifactActionButtons(container, textFn, filename) {
  // Remove any previously injected buttons
  const old = container.querySelector(".artifact-actions");
  if (old) old.remove();

  const actions = document.createElement("div");
  actions.className = "artifact-actions";

  const copyBtn = document.createElement("div");
  copyBtn.className = "artifact-action-btn";
  copyBtn.textContent = "Copy";
  copyBtn.title = "Copy file contents to clipboard";
  copyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const text = textFn();
    copyTextToClipboard(text).then(() => {
      copyBtn.textContent = "Copied ✓";
      copyBtn.classList.add("copied");
      setTimeout(() => {
        copyBtn.textContent = "Copy";
        copyBtn.classList.remove("copied");
      }, 1500);
    }).catch(() => {
      copyBtn.textContent = "Failed";
      setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500);
    });
  });

  const dlBtn = document.createElement("div");
  dlBtn.className = "artifact-action-btn";
  dlBtn.textContent = "Download";
  dlBtn.title = "Download file";
  dlBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const text = textFn();
    const blob = new Blob([text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  actions.appendChild(copyBtn);
  actions.appendChild(dlBtn);
  container.style.position = "relative";
  container.appendChild(actions);
}

// ═══ ARTIFACT TAB CONTEXT MENU ═══

let _artCtxDismiss = null;

function showArtifactTabContextMenu(e, tab) {
  e.preventDefault();
  e.stopPropagation();

  // Close any open context menu
  const menu = document.getElementById("artifact-tab-ctx-menu");
  if (_artCtxDismiss) { _artCtxDismiss(); _artCtxDismiss = null; }

  const isFile = tab.type !== "url";
  const filePath = tab.value;
  const filename = filePath ? filePath.split("/").pop() : "download";

  let items = [];
  if (isFile) {
    items = [
      { label: "Copy contents", action: "copy-contents" },
      { label: "Copy path",     action: "copy-path" },
      { label: "Download",      action: "download" },
    ];
  } else {
    items = [
      { label: "Copy URL", action: "copy-path" },
    ];
  }

  menu.innerHTML = items.map((it) =>
    `<div class="art-ctx-item" data-action="${it.action}">${it.label}</div>`
  ).join("");

  // Position near cursor
  const x = Math.min(e.clientX, window.innerWidth - 180);
  const y = Math.min(e.clientY, window.innerHeight - (items.length * 30 + 16));
  menu.style.left = x + "px";
  menu.style.top = y + "px";
  menu.style.display = "block";

  menu.querySelectorAll(".art-ctx-item").forEach((item) => {
    item.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const action = item.dataset.action;
      if (action === "copy-path") {
        copyTextToClipboard(filePath).catch(() => {});
      } else if (action === "copy-contents") {
        fetch(`/api/file?path=${encodeURIComponent(filePath)}`)
          .then((r) => r.ok ? r.text() : Promise.reject())
          .then((text) => copyTextToClipboard(text))
          .catch(() => {});
      } else if (action === "download") {
        fetch(`/api/file?path=${encodeURIComponent(filePath)}`)
          .then((r) => r.ok ? r.text() : Promise.reject())
          .then((text) => {
            const blob = new Blob([text], { type: "text/plain" });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
          })
          .catch(() => {});
      }
      dismiss();
    });
  });

  function dismiss() {
    menu.style.display = "none";
    document.removeEventListener("click", onOutside);
    document.removeEventListener("keydown", onKey);
    _artCtxDismiss = null;
  }

  function onOutside(ev) {
    if (!menu.contains(ev.target)) dismiss();
  }
  function onKey(ev) {
    if (ev.key === "Escape") dismiss();
  }

  _artCtxDismiss = dismiss;
  // Defer so the current click event doesn't immediately close
  setTimeout(() => {
    document.addEventListener("click", onOutside);
    document.addEventListener("keydown", onKey);
  }, 0);
}

// The sandbox a url artifact's iframe gets. A page on another origin keeps its
// own origin (allow-same-origin: logins, storage). A url on Hadron's own
// origin runs in an opaque origin — with allow-same-origin it would run as
// Hadron, token and all (the server refuses to pin one; an older record may
// still hold one).
function urlArtifactSandbox(value) {
  let same = true;
  try { same = new URL(value, location.href).origin === location.origin; } catch {}
  return same ? "allow-scripts allow-forms allow-popups" : "allow-scripts allow-same-origin allow-forms allow-popups";
}

function renderArtifactView(container, artifact, onMeta) {
  typeof perfMark === "function" && perfMark("artifact render");
  if (artifact.type === "url") {
    if (container.dataset.artValue !== artifact.value) {
      container.innerHTML = `<iframe class="artifact-iframe" src="${esc(artifact.value)}" sandbox="${urlArtifactSandbox(artifact.value)}"></iframe>`;
      container.dataset.artValue = artifact.value;
    }
    if (onMeta) onMeta(null, true);
  } else if (isHTMLFile(artifact.value)) {
    container.dataset.artValue = "";
    // Static HTML file: render as iframe but fetch mtime so the poller can
    // cache-bust-reload it on disk change (live marimo/jupyter iframes are
    // proxy URLs and handle their own refresh — not this path).
    fetch(`/api/file?path=${encodeURIComponent(artifact.value)}`, { method: "HEAD" })
      .then((r) => r.ok ? r.headers.get("X-File-Mtime") : null)
      .catch(() => null)
      .then((mtime) => {
        renderHTMLArtifact(container, artifact.value, mtime);
        // hasIframe=false so the poller tracks it; htmlFile=true so reload
        // re-sets the iframe src instead of destroying the cache entry.
        if (onMeta) onMeta(mtime, false, true);
      });
  } else if (isImageFile(artifact.value)) {
    container.dataset.artValue = "";
    renderImageArtifact(container, artifact.value, onMeta);
  } else {
    container.dataset.artValue = "";
    container.innerHTML = `<div class="artifact-file-loading">Loading...</div>`;
    fetch(`/api/file?path=${encodeURIComponent(artifact.value)}`)
      .then((r) => {
        if (!r.ok) return fileErrorText(r, artifact.value).then((msg) => Promise.reject({ msg }));
        const mtime = r.headers.get("X-File-Mtime");
        const rev = r.headers.get("X-File-Revision");
        return r.text().then(text => ({ text, mtime, rev }));
      })
      .then(({ text, mtime, rev }) => {
        const isIframe = isMarimoNotebook(text, artifact.label || artifact.value);
        if (isMarimoNotebook(text, artifact.label || artifact.value)) {
          if (noteMarimoNotebook(artifact.value)) renderWorkHeader();
          renderMarimoNotebook(container, text, artifact.value);
        } else if (isCSVFile(artifact.value)) {
          renderCSVTable(container, text, artifact.value, rev);
          // CSV: inject actions; text captured in closure
          const captured = text;
          addArtifactActionButtons(container, () => captured, artifact.value.split("/").pop());
        } else if (isJupyterNotebook(artifact.value)) {
          // Static renders now, so it joins mtime polling immediately (disk
          // writes auto-reload it — that reload surfaces the changed-cell
          // badges); if the live server comes up, the swap re-reports the pane
          // as iframe, and re-running the poller drops it from the watch list.
          renderJupyterNotebook(container, text, artifact.value, () => {
            if (onMeta) onMeta(mtime, false);
            startArtifactMtimePolling();
          }, () => {
            if (onMeta) onMeta(mtime, true);
            startArtifactMtimePolling();
          });
        } else if (isMarkdownFile(artifact.value)) {
          renderMarkdownArtifact(container, text, artifact.value);
          // Markdown: inject actions; text may update on toggle, so re-read from dataset
          addArtifactActionButtons(
            container,
            () => container.dataset.mdRaw !== undefined ? container.dataset.mdRaw : text,
            artifact.value.split("/").pop()
          );
        } else {
          container.style.position = "relative";
          if (editorPref() === "vim") openVimEditor(container, artifact.value, false);
          else openTextEditor(container, artifact.value, false);
        }
        if (onMeta) onMeta(mtime, isIframe);
      })
      .catch((e) => {
        showFileError(container, (e && e.msg) || `Could not load file: ${artifact.value}`);
        // `missing`: re-render when the file appears — i.e. when HEAD reports
        // a different mtime than it does right now (null for a true 404).
        if (onMeta) headMtime(artifact.value).then((m) => onMeta(null, false, false, m));
      });
  }
}

// ═══ REMOVE ARTIFACT ═══
// Artifact tabs are named by index (`artifact:<i>`). When the array changes
// under this page — `hadron artifacts unpin`, another browser tab, the agent's
// own PATCH, or between the ui state saved before a reload and the array the
// server has now — every index-named reference follows its artifact by value:
// open tabs, the active / remembered tab, the pre-split tab and the rendered
// cache. A tab whose artifact is gone is closed. `oldValueAt(i)` gives the
// value index i named; returns false when nothing moved, "active-gone" when
// the active agent's shown artifact went away, true otherwise.
function remapArtifactTabs(sid, oldValueAt, newArts) {
  const taken = new Set();
  const newIndexOf = (i) => {
    const v = oldValueAt(i);
    if (typeof v !== "string") { taken.add(i); return i; }   // nothing known about it: left as it is
    for (let j = 0; j < newArts.length; j++) {
      if (!taken.has(j) && newArts[j] && newArts[j].value === v) { taken.add(j); return j; }
    }
    return -1;
  };
  const memo = new Map();
  const mapTab = (t) => {
    if (typeof t !== "string" || !t.startsWith("artifact:")) return t;
    const i = parseInt(t.slice(9));
    if (!memo.has(i)) memo.set(i, newIndexOf(i));
    const j = memo.get(i);
    return j < 0 ? null : `artifact:${j}`;
  };
  // Resolve the indexes in order so two pins of one value keep their order.
  const known = new Set();
  for (const t of [...(openTabsPerSession[sid] || []), perSessionTab[sid], preSplitTab[sid], sid === activeSessionId ? activeTab : null]) {
    if (typeof t === "string" && t.startsWith("artifact:")) known.add(parseInt(t.slice(9)));
  }
  for (const [key] of artifactCache) {
    const m = key.match(/^(.+):artifact:(\d+)$/);
    if (m && m[1] === sid) known.add(parseInt(m[2]));
  }
  [...known].sort((a, b) => a - b).forEach((i) => mapTab(`artifact:${i}`));
  let moved = false;
  for (const [i, j] of memo) if (i !== j) moved = true;
  if (!moved) return false;

  if (openTabsPerSession[sid]) {
    const next = new Set();
    for (const t of openTabsPerSession[sid]) { const m = mapTab(t); if (m) next.add(m); }
    openTabsPerSession[sid] = next;
  }
  const fallback = () => (sid === activeSessionId ? defaultTab() : undefined);
  if (typeof perSessionTab[sid] === "string") {
    const m = mapTab(perSessionTab[sid]);
    if (m) perSessionTab[sid] = m; else delete perSessionTab[sid];
  }
  if (typeof preSplitTab[sid] === "string") {
    const m = mapTab(preSplitTab[sid]);
    if (m) preSplitTab[sid] = m; else delete preSplitTab[sid];
  }
  let activeGone = false;
  if (sid === activeSessionId && typeof activeTab === "string" && activeTab.startsWith("artifact:")) {
    const m = mapTab(activeTab);
    activeGone = !m;
    activeTab = m || fallback();
  }
  // Cache entries move with their artifact; a removed one is dropped.
  const moves = [];
  for (const [key, entry] of [...artifactCache]) {
    const m = key.match(/^(.+):artifact:(\d+)$/);
    if (!m || m[1] !== sid) continue;
    artifactCache.delete(key);
    const to = mapTab(`artifact:${m[2]}`);
    if (to) {
      moves.push([`${sid}:${to}`, entry]);
      // Save handlers (csv, markdown.js markSaved) find their entry through the element's key.
      if (entry.el?.dataset?.cacheKey) entry.el.dataset.cacheKey = `${sid}:${to}`;
    }
    else {
      if (entry.el?._mtimePoller) clearInterval(entry.el._mtimePoller);
      if (entry.el?.parentNode) entry.el.parentNode.removeChild(entry.el);
    }
  }
  for (const [k, e] of moves) artifactCache.set(k, e);
  if (sid === activeSessionId) remapSplitPanes(mapTab);
  return activeGone ? "active-gone" : true;
}

// A write route answered with the agent's new array: adopt it the way a poll
// does (followArtifactChanges) — every tab named by index follows its value.
function adoptArtifacts(s, arts) {
  const old = s.artifacts || [];
  s.artifacts = arts;
  const moved = remapArtifactTabs(s.id, (i) => old[i]?.value, arts);
  if (forgetRemovedDirArts(s.id, old, arts) || moved) saveUIState();
}

// A folder artifact that is gone takes its expand toggle (`dirart:<value>`)
// and listing cache with it: pinned again later, it starts from the default.
function forgetRemovedDirArts(sid, oldArts, newArts) {
  const still = new Set((newArts || []).filter((a) => a && a.type === "dir").map((a) => a.value));
  let forgot = false;
  for (const a of oldArts || []) {
    if (!a || a.type !== "dir" || still.has(a.value)) continue;
    dirArtCache.delete(`${sid}|${a.value}`);
    // Noted as touched even when this page held no override: the stored ui
    // state may hold one from another tab, and only touched keys are written over it.
    collapsedArtFolders[sid]?.delete(`dirart:${a.value}`);
    noteArtFolderTouched(sid, `dirart:${a.value}`);
    forgot = true;
  }
  return forgot;
}

// Split layout: the panes on screen follow the remap in place — nothing is
// rebuilt (a rebuilt pane refetches its file and would drop unsaved edits).
// A pane's tab id is renamed (its × reads it at click time); the pane of a
// removed artifact goes, unless it holds unsaved edits (a dirty text editor, a
// CSV in edit mode) — then it is ORPHANED: no tab behind it (data-tab-id=""),
// kept as the same DOM node in orphanSplitPanes, which renderWorkContent puts
// back after the agent's split panes on every render (hidden while another
// agent or the tab layout is shown) until its × removes it.
const orphanSplitPanes = new Set();
// A pane holding edits not on disk: a dirty text editor, a CSV in edit mode, or
// a CSV whose text differs from what was last loaded or saved (preview mode
// included — an Edit → Preview carries the unsaved text into its buffer).
function csvUnsaved(wrap) {
  return [...wrap.querySelectorAll("[data-csv-host]")].some((c) => typeof c.__csvUnsaved === "function" && c.__csvUnsaved());
}
function paneHasUnsaved(wrap) {
  return !!wrap.querySelector('.text-edit-area[data-dirty="1"], .csv-edit-area') || csvUnsaved(wrap);
}
function remapSplitPanes(mapTab) {
  for (const wrap of document.querySelectorAll(".split-pane-wrap[data-tab-id]")) {
    const t = wrap.dataset.tabId;
    if (!t.startsWith("artifact:")) continue;
    const to = mapTab(t);
    if (to) { wrap.dataset.tabId = to; continue; }
    if (paneHasUnsaved(wrap)) { wrap.dataset.tabId = ""; orphanSplitPanes.add(wrap); continue; }
    const handle = wrap.previousElementSibling;
    if (handle && handle.classList.contains("split-handle")) handle.remove();
    wrap.remove();
  }
}

// Another dashboard tab's picture (ui-sync.js) arrived before this page's poll
// and no longer lists a pane's artifact tab: a pane holding unsaved edits is
// orphaned the same way remapSplitPanes does it (the rebuild that follows would
// drop a CSV's edit-mode text); the rest are left to the rebuild.
function orphanDirtyPanesNotIn(sid, tabs) {
  for (const wrap of document.querySelectorAll(".split-pane-wrap[data-tab-id]")) {
    const t = wrap.dataset.tabId;
    if (wrap.dataset.sid !== sid || !t.startsWith("artifact:") || tabs.has(t)) continue;
    if (paneHasUnsaved(wrap)) { wrap.dataset.tabId = ""; orphanSplitPanes.add(wrap); }
  }
}

// An orphaned pane whose agent left the list (archived, deleted) can never be
// shown with that agent again. A text editor's unsaved text is in its draft
// (markdown.js editorDrafts → localStorage, flushed here first): opening the
// file again restores it (M16), and the pane is released. Text with nowhere
// else to go stays on screen instead: a CSV with unsaved text, in edit or
// preview mode (no CSV draft), or a text pane whose OWN draft (its textarea's
// data-draft-path) persistDraftNow could not store (over DRAFT_MAX_BYTES,
// storage full) — another file's draft failing releases this pane as usual. Such a pane is STRANDED (data-stranded):
// renderWorkContent shows it beside whichever agent is open (split layouts),
// with a note in the pane and one message, until its × removes it.
// live: the agent ids of the poll that just answered.
function strandOrphanPane(wrap, why) {
  if (wrap.dataset.stranded === "1") return;
  wrap.dataset.stranded = "1";
  const note = document.createElement("div");
  note.className = "split-pane-note";
  note.textContent = `Unsaved edits kept here — ${why}. Copy them or save, then close this pane (×).`;
  wrap.insertBefore(note, wrap.firstChild);
  if (typeof showCenterMessage === "function") showCenterMessage(`Unsaved edits kept in a pane — ${why}`, "warn");
}
function releaseOrphanPanes(live) {
  let released = 0;
  for (const wrap of [...orphanSplitPanes]) {
    if (live.has(wrap.dataset.sid)) continue;
    if (wrap.dataset.stranded === "1") continue;
    let keep = null;
    if (csvUnsaved(wrap)) keep = "its agent is gone and a CSV's unsaved text has no draft";
    if (typeof editorDrafts !== "undefined") {
      for (const ta of wrap.querySelectorAll(".text-edit-area")) {
        const path = ta.dataset.draftPath;
        const d = path ? editorDrafts.get(path) : null;
        if (d && d.content !== d.baseline && !persistDraftNow(path)) keep = keep || "its agent is gone and the draft could not be stored in this browser";
      }
    }
    if (keep) { strandOrphanPane(wrap, keep); continue; }
    const handle = wrap.previousElementSibling;
    if (handle && handle.classList.contains("split-handle")) handle.remove();
    wrap.remove();
    orphanSplitPanes.delete(wrap);
    released++;
  }
  return released;
}

// Atomic server-side: DELETE { index, value } under the same per-agent lock as
// append. 409 means the array drifted since this render (a concurrent CLI append /
// another tab's remove) — refetch and re-render so the next click operates on fresh
// indexes. Local state updates only from the 2xx response's returned array. No
// confirm dialog: this removes a reference, never the file.
async function removeArtifact(idx) {
  const sessionId = activeSessionId; // capture: completion may race a session switch
  const s = sessions.find((x) => x.id === sessionId);
  if (!s || !s.artifacts || !s.artifacts[idx]) return;
  const removed = s.artifacts[idx];
  const value = removed.value;
  let res;
  try {
    res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ index: idx, value }),
    });
  } catch { return; }
  if (res.status === 409) {
    await fetchSessions();
    render();
    return;
  }
  if (!res.ok) return;
  const j = await res.json();

  // ── local cleanup: tabs, splits, cache, mtime watches ──
  // A removed folder's toggle + listing cache go in adoptArtifacts
  // (forgetRemovedDirArts): a future re-add starts from the default.
  const tabId = `artifact:${idx}`;
  // Stop marimo/jupyter for the removed artifact while the OLD array can still
  // resolve its index, then adopt the server's array as authoritative.
  stopArtifactServer(s, tabId);
  // The server's array is authoritative and may differ from "old minus idx"
  // (a concurrent append): tabs, splits and cache follow it by value.
  adoptArtifacts(s, j.artifacts || []);
  render(); // rebuilds header/splits and restarts mtime polling for the new layout
  saveUIState();
}

// ═══ DIR ARTIFACTS (live folder groups) ═══
// Children of an EXPANDED dir artifact come from /api/files/browse. The artifacts
// panel already re-renders on the 3s deck cadence; dirArtChildren piggybacks on
// that — each render returns the cache and (at most once per cadence, per dir,
// never with a fetch already in flight) refreshes it, re-rendering the panel only
// when the listing actually changed. Collapsed groups never fetch.
const dirArtCache = new Map(); // "sid|dir" -> { entries, at, inflight, error }
const DIRART_FRESH_MS = 2500; // just under the 3s cadence → one fetch per tick

// Default collapsed unless the artifact carries `open: true`; the user's toggle is
// an override recorded in the existing collapsedArtFolders mechanism (per session).
function dirArtIsOpen(sid, art) {
  const toggled = (collapsedArtFolders[sid] || new Set()).has(`dirart:${art.value}`);
  return (art.open === true) !== toggled;
}

function toggleDirArtifact(sid, dir) {
  const set = (collapsedArtFolders[sid] ||= new Set());
  const key = `dirart:${dir}`;
  if (set.has(key)) set.delete(key); else set.add(key);
  noteArtFolderToggle(sid, key);
  renderRightPanel(); // expanding kicks off the child fetch via dirArtChildren
}

function dirArtChildren(sid, dir) {
  const key = `${sid}|${dir}`;
  let entry = dirArtCache.get(key);
  if (!entry) { entry = { entries: null, at: 0, inflight: false, error: false }; dirArtCache.set(key, entry); }
  if (!entry.inflight && Date.now() - entry.at > DIRART_FRESH_MS) {
    entry.inflight = true;
    fetch(`/api/files/browse?agentId=${encodeURIComponent(sid)}&path=${encodeURIComponent(wsRelativePath(dir))}`)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((j) => {
        const changed = JSON.stringify(j.entries) !== JSON.stringify(entry.entries);
        entry.entries = j.entries;
        entry.error = false;
        if (changed && sid === activeSessionId) renderRightPanel();
      })
      .catch(() => {
        const hadError = entry.error;
        entry.error = true;
        entry.entries = null;
        if (!hadError && sid === activeSessionId) renderRightPanel();
      })
      .finally(() => { entry.inflight = false; entry.at = Date.now(); });
  }
  return entry;
}

// Client-side identity of paths is the RESOLVED absolute form the server returns;
// the browse API wants them workspace-relative.
function wsRelativePath(p) {
  if (!p || !p.startsWith("/")) return p || "";
  if (typeof wsRoot === "string" && wsRoot) {
    if (p === wsRoot) return "";
    if (p.startsWith(wsRoot + "/")) return p.slice(wsRoot.length + 1);
  }
  return p;
}

// ═══ MARIMO NOTEBOOK ═══

function isMarimoNotebook(text, label) {
  if (!text) return false;
  if (label && (/marimo/i.test(label) || /\.marimo\.py$/i.test(label))) return true;
  const head = text.slice(0, 500);
  if (/^import\s+marimo/m.test(head)) return true;
  if (/marimo\.App\s*\(/.test(head) && /@app\.cell/.test(text)) return true;
  return false;
}

function parseMarimoNotebook(text) {
  const cells = [];
  const parts = text.split(/(?=@app\.cell)/);
  for (const part of parts) {
    const m = part.match(/@app\.cell[^\n]*\ndef\s+(\w+)\s*\([^)]*\)\s*(?:->.*?)?:\n([\s\S]*)/);
    if (!m) continue;
    const name = m[1];
    let body = m[2];
    const lines = body.split('\n');
    // Trim trailing empty lines
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    // Dedent: find minimum indentation of non-empty lines
    let minIndent = Infinity;
    for (const line of lines) {
      if (line.trim() === '') continue;
      const indent = line.match(/^(\s*)/)[1].length;
      if (indent < minIndent) minIndent = indent;
    }
    if (minIndent === Infinity) minIndent = 0;
    const dedented = lines.map(l => l.slice(minIndent)).join('\n').trimEnd();
    cells.push({ name, code: dedented });
  }
  return cells;
}

function renderMarimoNotebook(container, text, filePath) {
  const cells = parseMarimoNotebook(text);

  const widthMatch = text.match(/marimo\.App\(\s*width\s*=\s*"([^"]+)"/);
  const width = widthMatch ? widthMatch[1] : 'medium';
  const genMatch = text.match(/__generated_with\s*=\s*"([^"]+)"/);
  const genVersion = genMatch ? genMatch[1] : null;

  // Build static cell preview as fallback / loading state
  let cellsHtml = '';
  for (const cell of cells) {
    cellsHtml += `<div class="marimo-cell">`;
    cellsHtml += `<div class="marimo-cell-header"><span class="marimo-cell-icon">&#9654;</span><span class="marimo-cell-name">${esc(cell.name)}</span></div>`;
    cellsHtml += `<pre class="marimo-cell-code"><code>${esc(cell.code)}</code></pre>`;
    cellsHtml += `</div>`;
  }

  let headerHtml = `<div class="marimo-header">`;
  headerHtml += `<span class="marimo-logo">marimo</span>`;
  if (genVersion) headerHtml += `<span class="marimo-version">v${esc(genVersion)}</span>`;
  headerHtml += `<span class="marimo-cell-count">${cells.length} cell${cells.length !== 1 ? 's' : ''}</span>`;
  if (filePath) headerHtml += `<button class="marimo-launch-btn" id="marimo-launch-btn">Launch editor</button>`;
  headerHtml += `</div>`;

  // Auto-launch marimo editor if filePath available
  if (filePath) {
    container.innerHTML = `<div class="marimo-notebook" data-width="${esc(width)}">${headerHtml.replace('Launch editor', 'Starting...')}${cellsHtml}</div>`;
    startMarimoServer(container, filePath);
  } else {
    container.innerHTML = `<div class="marimo-notebook" data-width="${esc(width)}">${headerHtml}${cellsHtml}</div>`;
  }

  // Highlight cells if hljs available (shown briefly while marimo starts)
  container.querySelectorAll('.marimo-cell-code code').forEach((el) => {
    if (typeof hljs !== 'undefined') {
      el.classList.add('language-python');
      hljs.highlightElement(el);
    }
  });
}

async function startMarimoServer(container, filePath) {
  const btn = container.querySelector('#marimo-launch-btn');
  if (btn) { btn.textContent = 'Starting...'; btn.disabled = true; }

  try {
    const resp = await fetch('/api/marimo/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error);

    const iframeSrc = data.proxyBase;
    container.innerHTML = `<div class="marimo-live"><div class="marimo-live-header"><span class="marimo-logo">marimo</span><span class="marimo-live-status">Running on port ${data.port}</span><button class="marimo-stop-btn">Stop</button></div><iframe class="marimo-iframe" src="${esc(iframeSrc)}/"></iframe></div>`;

    const iframe = container.querySelector('.marimo-iframe');
    const stopBtn = container.querySelector('.marimo-stop-btn');

    if (stopBtn) {
      stopBtn.addEventListener('click', async () => {
        await fetch('/api/marimo/stop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath }),
        });
        const text = await fetch(`/api/file?path=${encodeURIComponent(filePath)}`).then(r => r.text());
        renderMarimoNotebook(container, text, filePath);
      });
    }
  } catch (e) {
    if (btn) { btn.textContent = `Failed: ${e.message}`; btn.disabled = false; }
  }
}

// ═══ JUPYTER NOTEBOOK ═══

function isJupyterNotebook(filePath) {
  if (!filePath) return false;
  return filePath.toLowerCase().endsWith('.ipynb');
}

async function startJupyterServer(filePath) {
  const res = await fetch("/api/jupyter/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filePath }),
  });
  return await res.json();
}

// Static-first: the on-disk notebook renders immediately (there's always
// something to read), while the live server launches in the background and
// swaps in when ready. onStatic fires right away so the caller reports the
// pane as non-iframe and starts mtime polling; onLive fires on the swap so it
// can flip the cache entry back to iframe (and drop it from polling).
function renderJupyterNotebook(container, text, filePath, onStatic, onLive) {
  const fileName = filePath.substring(filePath.lastIndexOf("/") + 1);
  renderJupyterNotebookStatic(container, text, filePath);
  if (onStatic) onStatic();
  const header = container.querySelector(".jupyter-header");
  let status = null;
  if (header) {
    status = document.createElement("span");
    status.className = "jupyter-launching";
    status.textContent = "launching live server…";
    header.appendChild(status);
  }

  // Baseline mtime taken BEFORE the server reads the file: a write landing
  // while jupyter starts must still show as an update, not get folded in.
  const baseMtimeP = headMtime(filePath);
  startJupyterServer(filePath).then(async ({ proxyBase }) => {
    if (!proxyBase) {
      if (status) status.remove();
      return;
    }
    if (!container.isConnected) return; // pane closed while the server came up
    const src = `${proxyBase}/notebooks/${encodeURIComponent(fileName)}`;
    const baseMtime = await baseMtimeP;
    // Even with a live server, surface error outputs from the on-disk notebook
    // above the iframe — catch them without scrolling (data-preview.js).
    let banner = "";
    try { banner = nbErrorBannerHTML(analyzeNotebookCells(JSON.parse(text).cells || [], filePath).errors); } catch {}
    const iframe = `<iframe class="jupyter-live" src="${src}" data-mtime="${esc(baseMtime || "")}" style="width:100%;${banner ? "flex:1;" : "height:100%;"}border:none;background:#111" allow="clipboard-read; clipboard-write"></iframe>`;
    container.innerHTML = banner ? `<div class="jupyter-live-wrap">${banner}${iframe}</div>` : iframe;
    if (onLive) onLive();
  }).catch(() => {
    if (status) status.remove();
  });
}

function renderJupyterNotebookStatic(container, text, filePath) {
  let nb;
  try {
    nb = JSON.parse(text);
  } catch (e) {
    container.innerHTML = `<pre class="artifact-code" style="color:var(--red)">Failed to parse notebook JSON: ${esc(e.message)}</pre>`;
    return;
  }

  const cells = nb.cells || [];
  const lang = (nb.metadata && nb.metadata.kernelspec && nb.metadata.kernelspec.language) || 'python';

  // Errored cells + source diff vs the previous render (data-preview.js).
  const diag = analyzeNotebookCells(cells, filePath);
  const erroredIdx = new Set(diag.errors.map((e) => e.index));

  let cellsHtml = '';
  for (let ci = 0; ci < cells.length; ci++) {
    const cell = cells[ci];
    const errCls = erroredIdx.has(ci) ? ' jupyter-cell-errored' : '';
    const changedBadge = diag.changed.has(ci) ? `<span class="jupyter-cell-badge">changed</span>` : '';
    const source = Array.isArray(cell.source) ? cell.source.join('') : (cell.source || '');

    if (cell.cell_type === 'markdown') {
      const mdHtml = mdRender(source); // markdown.js: marked + the allowlist sanitizer
      cellsHtml += `<div class="jupyter-cell jupyter-cell-md${errCls}">${changedBadge}<div class="md-preview">${mdHtml}</div></div>`;
    } else if (cell.cell_type === 'code') {
      const execCount = cell.execution_count != null ? cell.execution_count : ' ';
      cellsHtml += `<div class="jupyter-cell jupyter-cell-code${errCls}">${changedBadge}`;
      cellsHtml += `<div class="jupyter-input">`;
      cellsHtml += `<span class="jupyter-label jupyter-label-in">In [${esc(String(execCount))}]:</span>`;
      cellsHtml += `<pre class="jupyter-source"><code class="language-${esc(lang)}">${esc(source)}</code></pre>`;
      cellsHtml += `</div>`;

      if (cell.outputs && cell.outputs.length > 0) {
        cellsHtml += `<div class="jupyter-outputs">`;
        for (const out of cell.outputs) {
          cellsHtml += renderJupyterOutput(out, execCount);
        }
        cellsHtml += `</div>`;
      }

      cellsHtml += `</div>`;
    } else if (cell.cell_type === 'raw') {
      cellsHtml += `<div class="jupyter-cell jupyter-cell-raw${errCls}">${changedBadge}<pre class="jupyter-raw-text">${esc(source)}</pre></div>`;
    }
  }

  const kernelName = (nb.metadata && nb.metadata.kernelspec && nb.metadata.kernelspec.display_name) || '';
  let headerHtml = `<div class="jupyter-header">`;
  headerHtml += `<span class="jupyter-logo">Jupyter</span>`;
  if (kernelName) headerHtml += `<span class="jupyter-kernel">${esc(kernelName)}</span>`;
  headerHtml += `<span class="jupyter-cell-count">${cells.length} cell${cells.length !== 1 ? 's' : ''}</span>`;
  headerHtml += `</div>`;

  container.innerHTML = `<div class="jupyter-notebook">${headerHtml}${nbErrorBannerHTML(diag.errors)}${cellsHtml}</div>`;

  container.querySelectorAll('.jupyter-source code').forEach((el) => {
    if (typeof hljs !== 'undefined') hljs.highlightElement(el);
  });
}

function renderJupyterOutput(out, execCount) {
  const type = out.output_type;

  if (type === 'stream') {
    const text = Array.isArray(out.text) ? out.text.join('') : (out.text || '');
    return `<pre class="jupyter-output-stream">${esc(text)}</pre>`;
  }

  if (type === 'execute_result' || type === 'display_data') {
    const data = out.data || {};
    let label = '';
    if (type === 'execute_result' && out.execution_count != null) {
      label = `<span class="jupyter-label jupyter-label-out">Out[${esc(String(out.execution_count))}]:</span>`;
    }
    // Outputs are notebook text, hostile like any file: text/html goes through
    // the markdown sanitizer (a DataFrame's table stays, its <style> and any
    // script go), an SVG is drawn as an <img> (no script runs in one), and
    // javascript / widget outputs are never run — text/plain stands in.
    const joined = (v) => Array.isArray(v) ? v.join('') : String(v);
    if (data['text/html']) {
      const html = mdSanitize(joined(data['text/html']));
      if (html.replace(/<[^>]*>/g, '').trim() || /<(img|table|input|hr)\b/i.test(html)) {
        return `<div class="jupyter-output-rich">${label}<div class="jupyter-output-html">${html}</div></div>`;
      }
    }
    for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
      const b64 = data[mime] ? joined(data[mime]).replace(/\s+/g, '') : '';
      if (b64 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
        return `<div class="jupyter-output-rich">${label}<img class="jupyter-output-img" src="data:${mime};base64,${b64}" /></div>`;
      }
    }
    if (data['image/svg+xml']) {
      const svg = joined(data['image/svg+xml']);
      return `<div class="jupyter-output-rich">${label}<img class="jupyter-output-img" src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}" /></div>`;
    }
    if (data['text/plain']) {
      return `<div class="jupyter-output-rich">${label}<pre class="jupyter-output-text">${esc(joined(data['text/plain']))}</pre></div>`;
    }
    return '';
  }

  if (type === 'error') {
    const tb = (out.traceback || []).join('\n');
    const clean = tb.replace(/\x1b\[[0-9;]*m/g, '');
    return `<pre class="jupyter-output-error">${esc(clean)}</pre>`;
  }

  return '';
}

// ═══ ADD-ARTIFACT POPOVER ═══
function showArtifactPopover(e) {
  hideAddPopover();
  const btn = e.currentTarget;
  const rect = btn.getBoundingClientRect();
  const pop = document.createElement("div");
  pop.id = "add-popover";
  pop.className = "add-popover add-popover-wide";

  const s = sessions.find(x => x.id === activeSessionId);
  // De-dupe against the CANONICAL (resolved) values the server returns — candidates
  // arrive in other forms (workspace-relative from Browse, scan-root-relative from
  // Suggested), so each candidate is canonicalized before the comparison. Suggested
  // paths join against the `base` the server reports (its ACTUAL resolved scan
  // root), never a client guess from session.cwd.
  const existingCanon = () => new Set((s?.artifacts || []).map(a => a.value));
  const canonFromWsRel = (p) => p === "" || p === "." ? wsRoot : (p.startsWith("/") || !wsRoot) ? p : `${wsRoot}/${p}`;

  pop.innerHTML = `
    <div class="add-pop-tabs">
      <span class="add-pop-tab active" data-tab="suggest" role="button" tabindex="0">Suggested</span>
      <span class="add-pop-tab" data-tab="browse" role="button" tabindex="0">Browse</span>
      <span class="add-pop-tab" data-tab="url" role="button" tabindex="0">URL</span>
    </div>
    <div class="add-pop-body" id="art-suggest-body">
      <input class="add-pop-input add-pop-filter" id="art-filter" type="text" placeholder="Filter files..." spellcheck="false" />
      <div class="art-suggest-list" id="art-suggest-list">
        <div class="art-suggest-loading">Scanning...</div>
      </div>
    </div>
    <div class="add-pop-body" id="art-browse-body" style="display:none">
      <div class="art-browse-breadcrumb" id="art-browse-crumb"></div>
      <div class="art-browse-list" id="art-browse-list" tabindex="0"></div>
      <div class="art-browse-bar">
        <label class="art-browse-hidden"><input type="checkbox" id="art-hidden-toggle" /> 显示隐藏文件</label>
        <span class="art-browse-hint" id="art-hidden-hint"></span>
      </div>
      <div class="add-pop-hint">↑↓ move · Enter open/add · Backspace up · Esc close</div>
    </div>
    <div class="add-pop-body" id="art-url-body" style="display:none">
      <input class="add-pop-input" id="art-url-input" type="text" placeholder="https://..." spellcheck="false" />
      <input class="add-pop-input" id="art-url-label" type="text" placeholder="Label (optional)" spellcheck="false" />
      <div class="art-url-error" id="art-url-error"></div>
      <div class="add-pop-hint">Enter to add · Esc to cancel</div>
    </div>
  `;

  document.body.appendChild(pop);
  pop.style.left = Math.max(8, rect.left - 120) + "px";
  pop.style.top = (rect.bottom + 4) + "px";

  const bodyIds = { suggest: "art-suggest-body", browse: "art-browse-body", url: "art-url-body" };
  const focusMap = { suggest: "#art-filter", browse: "#art-browse-list", url: "#art-url-input" };

  const activateTab = (tab) => {
    pop.querySelectorAll(".add-pop-tab").forEach(t => t.classList.remove("active"));
    tab.classList.add("active");
    for (const [k, id] of Object.entries(bodyIds)) {
      pop.querySelector(`#${id}`).style.display = k === tab.dataset.tab ? "" : "none";
    }
    if (tab.dataset.tab === "browse" && browseRel === null) loadBrowseDir(null);
    const focusSel = focusMap[tab.dataset.tab];
    if (focusSel) pop.querySelector(focusSel)?.focus();
  };
  pop.querySelectorAll(".add-pop-tab").forEach(tab => {
    tab.addEventListener("click", () => activateTab(tab));
    tab.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); activateTab(tab); }
    });
  });

  // ── Suggested tab ──
  // The server derives the scan root from agentId (agent cwd, workspace-jailed) —
  // same ownership model as Browse; no client-supplied cwd.
  const agentParam = s?.id ? `agentId=${encodeURIComponent(s.id)}` : "";
  fetch(`/api/files/suggest?${agentParam}`)
    .then(r => r.json())
    .then(({ base, files }) => {
      const list = pop.querySelector("#art-suggest-list");
      if (!list) return;
      const canonFromSuggest = (p) => (p.startsWith("/") || !base) ? p : `${base}/${p}`;
      const canonSet = existingCanon();
      const filtered = (files || []).filter(f => !canonSet.has(canonFromSuggest(f.path)));
      if (!filtered.length) {
        list.innerHTML = '<div class="art-suggest-empty">No new files found</div>';
        return;
      }
      list.innerHTML = "";
      const allItems = [];
      let addedOtherHeader = false;
      filtered.forEach(f => {
        if (!addedOtherHeader && (f.score || 0) <= 0) {
          addedOtherHeader = true;
          const sep = document.createElement("div");
          sep.className = "art-suggest-sep";
          sep.textContent = "Other files";
          list.appendChild(sep);
        }
        const item = document.createElement("div");
        item.className = "art-suggest-item";
        item.innerHTML = `<span class="art-suggest-icon">${fileExtIcon(f.name)}</span><span class="art-suggest-path">${esc(f.path)}</span>`;
        item.addEventListener("click", async () => {
          hideAddPopover();
          await addArtifact("file", f.path, f.name, canonFromSuggest(f.path));
        });
        list.appendChild(item);
        allItems.push({ el: item, path: f.path.toLowerCase() });
      });

      const filterInput = pop.querySelector("#art-filter");
      filterInput.addEventListener("input", () => {
        const q = filterInput.value.toLowerCase();
        allItems.forEach(({ el, path }) => {
          el.style.display = path.includes(q) ? "" : "none";
        });
        list.querySelectorAll(".art-suggest-sep").forEach(sep => sep.style.display = q ? "none" : "");
      });
      filterInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          const first = list.querySelector(".art-suggest-item:not([style*='display: none'])");
          if (first) first.click();
        }
      });
    })
    .catch(() => {
      const list = pop.querySelector("#art-suggest-list");
      if (list) list.innerHTML = '<div class="art-suggest-empty">Could not scan files</div>';
    });

  // ── Browse tab ──
  // The server owns the jail (workspace root) and the start dir (agent cwd): the
  // first call omits `path` and the response's `rel` seeds the breadcrumb. All
  // navigation is by workspace-relative path. Monotonic token: a slow response
  // that arrives after the user navigated again is dropped, not painted.
  let browseRel = null; // workspace-relative path of the listed dir (null = not loaded yet)
  let browseToken = 0;
  let browseRows = [];
  let browseActive = -1;
  const HIDDEN_PREF_KEY = "hadron-browse-hidden";
  let browseHidden = false;
  try { browseHidden = localStorage.getItem(HIDDEN_PREF_KEY) === "1"; } catch {}

  const hiddenToggle = pop.querySelector("#art-hidden-toggle");
  const hiddenHint = pop.querySelector("#art-hidden-hint");
  const syncHiddenHint = () => { hiddenHint.textContent = browseHidden ? "internal dirs (.git/.hadron) excluded" : ""; };
  hiddenToggle.checked = browseHidden;
  syncHiddenHint();
  hiddenToggle.addEventListener("change", () => {
    browseHidden = hiddenToggle.checked;
    try { localStorage.setItem(HIDDEN_PREF_KEY, browseHidden ? "1" : "0"); } catch {}
    syncHiddenHint();
    loadBrowseDir(browseRel);
  });

  const browseUp = () => {
    if (!browseRel) return;
    loadBrowseDir(browseRel.includes("/") ? browseRel.slice(0, browseRel.lastIndexOf("/")) : "");
  };

  async function addDirArtifact(rel) {
    hideAddPopover();
    await addArtifact("dir", rel === "" ? "." : rel, null, canonFromWsRel(rel));
  }

  async function loadBrowseDir(rel) {
    const token = ++browseToken;
    const list = pop.querySelector("#art-browse-list");
    if (!list) return;
    list.innerHTML = '<div class="art-suggest-loading">Loading...</div>';
    const params = new URLSearchParams();
    if (s?.id) params.set("agentId", s.id);
    if (rel !== null && rel !== undefined) params.set("path", rel);
    if (browseHidden) params.set("hidden", "1");
    let payload = null, errMsg = null;
    try {
      const r = await fetch(`/api/files/browse?${params}`);
      if (r.ok) payload = await r.json();
      else {
        try { errMsg = (await r.json()).error || `HTTP ${r.status}`; } catch { errMsg = `HTTP ${r.status}`; }
      }
    } catch { errMsg = "network error"; }
    if (token !== browseToken || !pop.isConnected) return; // stale response — drop
    if (errMsg) {
      list.innerHTML = `<div class="art-suggest-empty">Could not list directory: ${esc(errMsg)}</div>`;
      browseRows = []; browseActive = -1;
      return;
    }
    browseRel = payload.rel || "";
    renderBrowseCrumb();
    renderBrowseList(payload.entries || []);
  }

  function renderBrowseCrumb() {
    const crumb = pop.querySelector("#art-browse-crumb");
    if (!crumb) return;
    const parts = browseRel ? browseRel.split("/").filter(Boolean) : [];
    let html = `<span class="art-browse-crumb-seg" data-path="">./</span>`;
    let acc = "";
    parts.forEach(p => {
      acc += (acc ? "/" : "") + p;
      html += `<span class="art-browse-crumb-seg" data-path="${esc(acc)}">${esc(p)}/</span>`;
    });
    html += `<span class="art-browse-addcur" id="art-browse-addcur" role="button" tabindex="0" title="把当前文件夹添加为 artifact">+ 添加此文件夹</span>`;
    crumb.innerHTML = html;
    crumb.querySelectorAll(".art-browse-crumb-seg").forEach(seg => {
      seg.addEventListener("click", () => loadBrowseDir(seg.dataset.path));
    });
    crumb.querySelector("#art-browse-addcur").addEventListener("click", () => addDirArtifact(browseRel));
  }

  function renderBrowseList(entries) {
    const list = pop.querySelector("#art-browse-list");
    if (!list) return;
    list.innerHTML = "";
    browseRows = [];
    browseActive = -1;
    if (browseRel) {
      const up = document.createElement("div");
      up.className = "art-browse-item art-browse-dir";
      up.innerHTML = `<span class="art-browse-icon">..</span>`;
      up.addEventListener("click", browseUp);
      list.appendChild(up);
      browseRows.push({ el: up, activate: browseUp });
    }
    const canonSet = existingCanon();
    entries.forEach(entry => {
      const item = document.createElement("div");
      const entryRel = browseRel ? `${browseRel}/${entry.name}` : entry.name;
      if (entry.type === "dir") {
        item.className = "art-browse-item art-browse-dir";
        item.innerHTML = `<span class="art-browse-icon">${folderIcon(false, 15)}</span><span class="art-browse-name">${esc(entry.name)}</span><span class="art-browse-adddir" role="button" title="添加文件夹为 artifact">+ 添加文件夹</span>`;
        const descend = () => loadBrowseDir(entryRel);
        item.addEventListener("click", (ev) => {
          if (ev.target.closest(".art-browse-adddir")) return; // the add affordance is separate from descend
          descend();
        });
        item.querySelector(".art-browse-adddir").addEventListener("click", (ev) => {
          ev.stopPropagation();
          addDirArtifact(entryRel);
        });
        browseRows.push({ el: item, activate: descend });
      } else {
        const already = canonSet.has(canonFromWsRel(entryRel));
        item.className = `art-browse-item art-browse-file${already ? " art-browse-exists" : ""}`;
        item.innerHTML = `<span class="art-browse-icon">${fileExtIcon(entry.name)}</span><span class="art-browse-name">${esc(entry.name)}</span>${already ? '<span class="art-browse-added">added</span>' : ""}`;
        if (!already) {
          const addIt = async () => {
            hideAddPopover();
            await addArtifact("file", entryRel, entry.name, canonFromWsRel(entryRel));
          };
          item.addEventListener("click", addIt);
          browseRows.push({ el: item, activate: addIt });
        } else {
          browseRows.push({ el: item, activate: () => {} });
        }
      }
      list.appendChild(item);
    });
    if (!entries.length) {
      const empty = document.createElement("div");
      empty.className = "art-suggest-empty";
      empty.textContent = "Empty directory";
      list.appendChild(empty);
    }
  }

  // Keyboard nav on the (focusable) list — Escape is handled at the popover level.
  const browseListEl = pop.querySelector("#art-browse-list");
  browseListEl.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      if (!browseRows.length) return;
      browseActive = ev.key === "ArrowDown"
        ? Math.min(browseRows.length - 1, browseActive + 1)
        : Math.max(0, browseActive - 1);
      browseRows.forEach((row, i) => row.el.classList.toggle("kb-active", i === browseActive));
      browseRows[browseActive].el.scrollIntoView({ block: "nearest" });
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (browseActive >= 0 && browseRows[browseActive]) browseRows[browseActive].activate();
    } else if (ev.key === "Backspace") {
      ev.preventDefault();
      browseUp();
    }
  });

  // ── URL tab ──
  const urlInput = pop.querySelector("#art-url-input");
  const urlLabel = pop.querySelector("#art-url-label");
  const urlErr = pop.querySelector("#art-url-error");
  const handleUrlKey = async (ev) => {
    if (ev.key !== "Enter") return;
    const value = urlInput.value.trim();
    if (!value) return;
    let u = null;
    try { u = new URL(value); } catch {}
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
      urlErr.textContent = "Enter a valid http(s) URL";
      return;
    }
    urlErr.textContent = "";
    const out = await addArtifact("url", value, urlLabel.value.trim());
    if (!pop.isConnected) return; // popover already dismissed some other way
    if (out && out.ok === false) {
      urlErr.textContent = out.error || "Could not add URL";
      return;
    }
    hideAddPopover();
  };
  urlInput.addEventListener("keydown", handleUrlKey);
  urlLabel.addEventListener("keydown", handleUrlKey);

  const filterInput = pop.querySelector("#art-filter");
  if (filterInput) filterInput.focus();

  clampPopover(pop, rect);
  armPopoverDismiss(btn);
}

// Add via the atomic append endpoint (the same one the CLI uses) — never a
// whole-array PATCH that can clobber a concurrent CLI append. The server response
// (the whole session, artifact values resolved) is authoritative for local state.
// The session is captured at gesture time: if the user switched agents before the
// POST landed, that session's data still updates but no tab steals focus.
// `canonValue` is the caller's canonical (resolved) form of `value` when it knows a
// better one than the default guess — used for de-dupe and to find the new tab.
// Returns { ok, error? } so popover callers can surface inline errors.
async function addArtifact(type, value, label, canonValue) {
  const sessionId = activeSessionId;
  const s = sessions.find((x) => x.id === sessionId);
  if (!s) return { ok: false, error: "no active session" };
  const canon = canonValue
    || (type !== "url" && value && !value.startsWith("/") && !value.startsWith("~") && wsRoot
      ? `${wsRoot}/${value}` : value);
  // Already an artifact (compare canonical forms): just focus its tab.
  const existing = (s.artifacts || []).findIndex((a) => a.value === value || a.value === canon);
  if (existing !== -1) {
    if (type !== "dir" && sessionId === activeSessionId) switchTab(`artifact:${existing}`);
    return { ok: true };
  }
  let res;
  try {
    // Submit the CANONICAL value, not the display-relative one: a bare relative
    // path is ambiguous server-side when the same filename exists at both the
    // workspace root and the agent cwd (codex round-3) — the client knows the
    // exact base it browsed/suggested from, so it must say so.
    res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type, value: canon, ...(label ? { label } : {}) }),
    });
  } catch {
    return { ok: false, error: "network error" };
  }
  if (!res.ok) {
    let msg = `add failed (${res.status})`;
    try { msg = (await res.json()).error || msg; } catch {}
    // A refused file or folder pin says why where every caller can see it
    // (the url form shows its own error inline).
    if (type !== "url" && typeof showCenterMessage === "function") showCenterMessage(msg, "error");
    return { ok: false, error: msg };
  }
  const updated = await res.json();
  adoptArtifacts(s, updated.artifacts || []);
  render();
  // Dir artifacts have no tab — the sidebar group is the result.
  if (type !== "dir" && sessionId === activeSessionId) {
    const idx = s.artifacts.findIndex((a) => a.value === canon || a.value === value);
    if (idx !== -1) switchTab(`artifact:${idx}`);
  }
  return { ok: true };
}
