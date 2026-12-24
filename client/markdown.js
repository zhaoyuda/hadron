// ═══ MARKDOWN / HTML RENDERING + IN-PLACE EDITOR ═══ — extracted from app.js (classic <script>, before app.js).
// Holds markdown/HTML artifact preview + the Edit-mode editors: built-in textarea (default,
// openTextEditor) and opt-in vim (openVimEditor/closeVimEditor/activeEditors), routed by the
// "hadron-editor" localStorage pref (editorPref). Reads app.js helpers (esc, getLanguageFromPath,
// activeSessionId, wsTokenParam) and CDN globals (marked, hljs, Terminal, FitAddon) at call time.
// marked: GitHub-flavoured, single newlines as <br>. Code highlighting is done
// by mdSanitize on the sanitised tree (marked has no highlight hook).
if (typeof marked !== 'undefined') marked.setOptions({ breaks: true, gfm: true });

// Markdown and notebook HTML → HTML through an ALLOWLIST sanitizer. marked
// ships none, and the dashboard origin holds the API token: a transcript (chat
// view), a .md artifact or a notebook output quoting fetched/hostile content
// must never run script, clobber `document`/`window` properties (no `id`/`name`
// survives) or hide text from the reader (no `style`/`hidden`). The input is
// parsed into an inert DOMParser document (nothing executes or loads there) and
// a NEW tree is built in a second inert document from the allowed elements and
// attributes only; it is serialised once. Elements outside the allowlist are
// unwrapped (their text stays), except the ones in MD_DROP_SUBTREE and every
// non-HTML namespace (SVG, MathML), which go with their whole subtree. URLs:
// http, https, mailto, relative and #fragment on links and images, plus
// data:image/(png|jpeg|gif|webp) on an <img>. Every <pre> is rebuilt as
// <pre><code> holding its plain text (the language class kept): what a code
// block shows is exactly what Copy and ▷ Run read. Code with a known language
// is highlighted afterwards from that text (hljs escapes it). Headings get an
// id "md-<slug>" after sanitising (mdHeadingIds), the target of a "#slug" link.
const MD_ALLOW = {
  H1: ["align"], H2: ["align"], H3: ["align"], H4: ["align"], H5: ["align"], H6: ["align"],
  P: ["align"], BR: [], HR: [], DIV: ["align"], SPAN: [],
  EM: [], STRONG: [], B: [], I: [], U: [], S: [], DEL: [], INS: [], MARK: [], SMALL: [], Q: [], ABBR: ["title"],
  CODE: [], KBD: [], SAMP: [], VAR: [], SUB: [], SUP: [], BLOCKQUOTE: [],
  UL: [], OL: ["start"], LI: [], DL: [], DT: [], DD: [],
  TABLE: ["class"], CAPTION: [], THEAD: [], TBODY: [], TFOOT: [], TR: [],
  TH: ["align", "colspan", "rowspan", "width", "height"], TD: ["align", "colspan", "rowspan", "width", "height"],
  A: ["href", "title"], IMG: ["src", "alt", "title", "width", "height", "align"],
  DETAILS: ["open"], SUMMARY: [], INPUT: [],
};
const MD_DROP_SUBTREE = new Set(["SCRIPT", "STYLE", "TEMPLATE", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "APPLET",
  "NOSCRIPT", "NOEMBED", "NOFRAMES", "XMP", "PLAINTEXT", "TEXTAREA", "SELECT", "OPTION", "TITLE", "HEAD", "META", "LINK", "BASE",
  "AUDIO", "VIDEO", "SOURCE", "TRACK", "CANVAS", "MAP", "AREA", "PORTAL", "DIALOG", "SLOT"]);
const MD_HTML_NS = "http://www.w3.org/1999/xhtml";
function mdUrlOk(value, isImg) {
  const v = String(value).replace(/[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, "").toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(v);
  if (!scheme) return true; // relative, #fragment, //host
  if (["http", "https"].includes(scheme[1])) return true;
  if (!isImg) return scheme[1] === "mailto";
  return /^data:image\/(png|jpeg|gif|webp)[;,]/.test(v);
}
function mdCleanAttrs(src, out, tag) {
  for (const name of MD_ALLOW[tag]) {
    if (!src.hasAttribute(name)) continue;
    const v = src.getAttribute(name);
    if (name === "href" || name === "src") { if (!mdUrlOk(v, tag === "IMG")) continue; }
    else if (name === "class") { if (v.trim() !== "dataframe") continue; } // pandas' DataFrame tables
    else if (name === "align") { if (!/^(left|right|center)$/i.test(v)) continue; }
    else if (name === "width" || name === "height") { if (!/^\d{1,5}%?$/.test(v)) continue; }
    else if (name === "start" || name === "colspan" || name === "rowspan") { if (!/^\d{1,5}$/.test(v)) continue; }
    out.setAttribute(name, v);
  }
}
// A code block's language class, here and in the chat's code header (chat.js).
const MD_LANG_CLASS_RE = /(?:^|\s)language-([\w+#.-]{1,40})(?=\s|$)/;
function mdCleanPre(src, doc) {
  const pre = doc.createElement("pre");
  const code = doc.createElement("code");
  const first = src.querySelector("code");
  const lang = first && (first.getAttribute("class") || "").match(MD_LANG_CLASS_RE);
  if (lang) code.setAttribute("class", `language-${lang[1]}`);
  code.textContent = src.textContent;
  pre.appendChild(code);
  return pre;
}
// Nesting past MD_MAX_DEPTH is kept as its text (a hostile 100k-deep tree must
// not overflow the stack and take the whole preview down).
const MD_MAX_DEPTH = 200;
function mdCleanChildren(src, out, doc, depth = 0) {
  if (depth > MD_MAX_DEPTH) { out.appendChild(doc.createTextNode(src.textContent)); return; }
  for (const n of src.childNodes) {
    if (n.nodeType === 3) { out.appendChild(doc.createTextNode(n.data)); continue; }
    if (n.nodeType !== 1) continue; // comments, processing instructions
    if (n.namespaceURI !== MD_HTML_NS) continue; // SVG / MathML: the whole subtree goes
    const tag = n.tagName.toUpperCase();
    if (MD_DROP_SUBTREE.has(tag)) continue;
    if (tag === "PRE") { out.appendChild(mdCleanPre(n, doc)); continue; }
    if (tag === "INPUT") {
      // GFM task lists: a disabled checkbox, nothing else.
      if ((n.getAttribute("type") || "").toLowerCase() !== "checkbox") continue;
      const box = doc.createElement("input");
      box.setAttribute("type", "checkbox");
      box.setAttribute("disabled", "");
      if (n.hasAttribute("checked")) box.setAttribute("checked", "");
      out.appendChild(box);
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(MD_ALLOW, tag)) { mdCleanChildren(n, out, doc, depth + 1); continue; } // unwrap
    const el = doc.createElement(tag.toLowerCase());
    mdCleanAttrs(n, el, tag);
    mdCleanChildren(n, el, doc, depth + 1);
    out.appendChild(el);
  }
}
function mdHighlight(root) {
  if (typeof hljs === "undefined") return;
  root.querySelectorAll("pre > code[class^='language-']").forEach((code) => {
    const lang = code.getAttribute("class").slice(9);
    const text = code.textContent;
    if (text.length > 200000 || !hljs.getLanguage(lang)) return;
    try { code.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch {}
  });
}
// Heading anchors: "md-" + the heading's text lowercased, spaces → "-", only
// letters, numbers, "-" and "_" kept (CJK included); a repeat gets -1, -2.
// The prefix keeps them off every id the dashboard itself uses.
function mdSlug(text) {
  return String(text).trim().toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_-]/gu, "");
}
function mdHeadingIds(root) {
  const seen = new Map();
  root.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach((h) => {
    const slug = mdSlug(h.textContent);
    if (!slug) return;
    const n = seen.get(slug);
    seen.set(slug, n === undefined ? 0 : n + 1);
    h.setAttribute("id", `md-${n === undefined ? slug : `${slug}-${n + 1}`}`);
  });
}
// The browser's HTML parser is quadratic in nesting depth (50k nested <div>:
// ~20 s of frozen page). Input with more than MD_PLAIN_MAX_LT "<" or longer
// than MD_PLAIN_MAX_LEN is drawn as its escaped source instead, never parsed.
// mdRender counts the markdown source (a 1 MB markdown file of tables has no
// "<"; marked's HTML for it holds ~258k), notebook HTML is counted as given.
// 10k nested <div> parse in ~0.6 s; a chat reply (clipped at 100k chars) can
// hold 20k "<div>", which would cost ~2 s.
const MD_PLAIN_MAX_LT = 10000, MD_PLAIN_MAX_LEN = 2000000;
function mdTooBig(s) {
  if (s.length > MD_PLAIN_MAX_LEN) return true;
  let n = 0;
  for (let i = s.indexOf("<"); i !== -1; i = s.indexOf("<", i + 1)) if (++n > MD_PLAIN_MAX_LT) return true;
  return false;
}
// The source is drawn up to MD_PLAIN_SHOW chars (one unbroken 500k-char line
// takes seconds to lay out); the rest is counted under it.
const MD_PLAIN_SHOW = 100000;
function mdPlain(s) {
  const more = s.length - MD_PLAIN_SHOW;
  const note = more > 0 ? `<div class="md-plain-more">${more.toLocaleString("en-US")} more characters not shown</div>` : "";
  return `<pre class="md-plain">${esc(more > 0 ? s.slice(0, MD_PLAIN_SHOW) : s)}</pre>${note}`;
}
function mdSanitize(html, { counted = false } = {}) {
  html = String(html);
  if (!counted && mdTooBig(html)) return mdPlain(html);
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const doc = document.implementation.createHTMLDocument("");
  const root = doc.createElement("div");
  mdCleanChildren(parsed.body, root, doc);
  mdHighlight(root);
  mdHeadingIds(root);
  return root.innerHTML;
}
function mdRender(text) {
  const src = String(text == null ? "" : text);
  if (typeof marked === "undefined" || mdTooBig(src)) return mdPlain(src);
  try { return mdSanitize(marked.parse(src), { counted: true }); } catch { return mdPlain(src); }
}

function isMarkdownFile(filePath) {
  if (!filePath) return false;
  const lower = filePath.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown');
}

function isHTMLFile(filePath) {
  if (!filePath) return false;
  const lower = filePath.toLowerCase();
  return lower.endsWith('.html') || lower.endsWith('.htm');
}

function isEditableFile(filePath) {
  if (!filePath) return false;
  if (isMarkdownFile(filePath)) return true;
  return getLanguageFromPath(filePath) !== null;
}

// Relative <img src> in a markdown file (md syntax or inline HTML) means
// "relative to the .md file's directory", but in the preview it would resolve
// against the dashboard origin. Rewrite those srcs to go through /api/file,
// which serves images with their real mime. Absolute filesystem paths (what
// paste-to-upload inserts) get the same treatment — an origin-relative URL was
// never meaningful in this app, so "/..." that isn't /api/ or protocol-relative
// is a filesystem path.
function rewriteRelativeImages(previewEl, filePath) {
  const dir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
  previewEl.querySelectorAll("img").forEach((img) => {
    const src = img.getAttribute("src") || "";
    if (!src || /^(https?:|data:)/.test(src) || src.startsWith("/api/") || src.startsWith("//")) return;
    if (src.startsWith("/")) {
      img.src = `/api/file?path=${encodeURIComponent(src)}`;
      return;
    }
    const rel = src.replace(/^\.\//, "");
    img.src = `/api/file?path=${encodeURIComponent(dir ? `${dir}/${rel}` : rel)}`;
  });
}

function renderMarkdownArtifact(container, text, filePath) {
  container.style.position = "relative";
  container.dataset.mdPath = filePath;
  container.dataset.editablePath = filePath;

  // A re-render (agent switch, mtime-triggered rebuild) must not present the
  // DISK version as if the user's work vanished. With a dirty draft: return
  // straight to Edit if that's where they were (draft + caret restore), else
  // preview the DRAFT with the unsaved-changes note.
  const draft = getDraft(filePath);
  const dirty = !!(draft && draft.content !== draft.baseline);
  let lastMode = null;
  try { lastMode = sessionStorage.getItem(`hadron-mdmode:${filePath}`); } catch {}
  if (dirty && lastMode === "edit") {
    container.dataset.mdMode = "edit";
    container.dataset.mdRaw = text;
    openTextEditor(container, filePath); // vim pref: dirty drafts route here anyway
    return;
  }

  const content = dirty ? draft.content : text;
  container.dataset.mdRaw = content;
  container.dataset.mdMode = "preview";
  const note = dirty ? `<span class="md-toggle-draftnote">unsaved changes</span>` : "";
  const html = mdRender(content);
  container.innerHTML = `<div class="md-toggle" onclick="toggleEditMode(this.parentElement)">Preview ${note}<span class="md-toggle-key">${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+Shift+E</span></div><div class="md-preview">${html}</div>`;
  rewriteRelativeImages(container.querySelector(".md-preview"), filePath);
  if (typeof annotationsOnPreviewRendered === "function") annotationsOnPreviewRendered(container, filePath);
}

// A failed /api/file answer as the line to show. A 403 is the file jail's
// refusal and carries its reason ("… outside the workspace and no agent's
// folder — pin it to open it", a credential store, the access token).
function fileErrorText(r, filePath) {
  if (r && r.status === 403) return r.json().catch(() => ({})).then((j) => j.error || `${filePath} cannot be opened here`);
  return Promise.resolve(`Could not load file: ${filePath}`);
}
// HEAD answers carry no body: a GET fetches the reason.
function fileErrorTextFor(filePath) {
  return fetch(`/api/file?path=${encodeURIComponent(filePath)}`)
    .then((r) => (r.ok ? `Could not load file: ${filePath}` : fileErrorText(r, filePath)))
    .catch(() => `Could not load file: ${filePath}`);
}
function showFileError(container, msg) {
  container.innerHTML = `<div class="artifact-file-error">${esc(msg)}</div>`;
}

function renderHTMLArtifact(container, filePath, mtime) {
  container.style.cssText = "position:relative;width:100%;height:100%;overflow:hidden;";
  container.dataset.htmlPath = filePath;
  const iframe = document.createElement("iframe");
  const bust = mtime ? `&_=${encodeURIComponent(mtime)}` : "";
  iframe.src = `/api/file?path=${encodeURIComponent(filePath)}${bust}`;
  iframe.style.cssText = "position:absolute;top:0;left:0;width:100%;height:100%;border:none;background:#fff;border-radius:4px;";
  // No allow-same-origin: the page is agent-written and runs in an opaque
  // origin, so it cannot reach this window, the token or the API (the server
  // sends the same sandbox as a CSP header for direct navigations). Relative
  // sub-resources (<img src="x.png">) resolve against /api/ and do not load.
  iframe.sandbox = "allow-scripts allow-forms allow-popups allow-downloads";
  iframe.dataset.htmlIframe = "1";
  container.appendChild(iframe);
  // No mtime: the caller's HEAD failed or never ran. A refused file shows the
  // jail's reason in place of the iframe (which would paint the JSON).
  if (!mtime) {
    fetch(`/api/file?path=${encodeURIComponent(filePath)}`, { method: "HEAD" })
      .then((r) => (r.status === 403 ? fileErrorTextFor(filePath) : null))
      .then((msg) => { if (msg && container.contains(iframe)) showFileError(container, msg); })
      .catch(() => {});
  }
}

// Re-set the HTML artifact iframe src with a fresh cache-buster (in-place
// reload — no DOM teardown, no flash of the cache entry being evicted).
function reloadHTMLIframe(el, filePath, mtime) {
  if (!el) return false;
  const iframe = el.querySelector('iframe[data-html-iframe="1"]');
  if (!iframe) return false;
  const bust = mtime ? `&_=${encodeURIComponent(mtime)}` : "";
  iframe.src = `/api/file?path=${encodeURIComponent(filePath)}${bust}`;
  return true;
}

// ── Editor preference (View ▸ Editor) ──
// "text" (default): built-in plain textarea. "vim": terminal vim in a throwaway tmux session.
function editorPref() {
  try { return localStorage.getItem("hadron-editor") === "vim" ? "vim" : "text"; }
  catch { return "text"; }
}
function setEditorPref(mode) {
  try { localStorage.setItem("hadron-editor", mode); } catch {}
}

// ── Editor draft store ──
// The textarea's content is a DRAFT — user data, distinct from the file on
// disk. Three states drive every behavior (design-notes/editor-ux-design.md):
//   baseline = disk content + revision the draft started from
//   draft    = current textarea content
//   dirty    = draft !== baseline
// Drafts live in a path-keyed Map (never tied to DOM lifecycle) and are
// debounce-persisted to localStorage so tab switches, page reloads and browser
// crashes all recover them (VS Code Hot Exit / github.dev model). beforeunload
// is only a last-resort flush, not the protection mechanism.
const editorDrafts = new Map(); // path -> {content, baseline, baselineRev}
const DRAFT_LS_PREFIX = "hadron-draft:";
const DRAFT_MAX_BYTES = 400000; // localStorage budget; bigger drafts stay memory-only
const draftPersistTimers = new Map();

function draftLsKey(path) { return DRAFT_LS_PREFIX + path; }

function getDraft(path) {
  if (editorDrafts.has(path)) return editorDrafts.get(path);
  try {
    const raw = localStorage.getItem(draftLsKey(path));
    if (!raw) return null;
    const d = JSON.parse(raw);
    editorDrafts.set(path, d);
    return d;
  } catch { return null; }
}

function isDraftDirty(path) {
  const d = getDraft(path);
  return !!(d && d.content !== d.baseline);
}

function persistDraftNow(path) {
  const d = editorDrafts.get(path);
  try {
    if (!d || d.content === d.baseline) { localStorage.removeItem(draftLsKey(path)); return true; }
    const raw = JSON.stringify(d);
    if (raw.length > DRAFT_MAX_BYTES) return false; // too big — memory-only
    localStorage.setItem(draftLsKey(path), raw);
    return true;
  } catch { return false; }
}

function scheduleDraftPersist(path) {
  clearTimeout(draftPersistTimers.get(path));
  draftPersistTimers.set(path, setTimeout(() => persistDraftNow(path), 500));
}

function clearDraft(path) {
  editorDrafts.delete(path);
  clearTimeout(draftPersistTimers.get(path));
  try { localStorage.removeItem(draftLsKey(path)); } catch {}
  updateTabDirtyDots(path);
}

// Instant dirty dot on the artifact tab(s) showing this file — no re-render.
function updateTabDirtyDots(path) {
  const dirty = isDraftDirty(path);
  document.querySelectorAll(".wh-tab-art").forEach((tab) => {
    if (tab.dataset.artValue === path) tab.classList.toggle("wh-tab-hasdraft", dirty);
  });
}

// Exposed for app.js's tab renderer (markdown.js loads first).
function hasDirtyDraft(path) { return isDraftDirty(path); }

// Last-resort flush: persist every in-memory draft synchronously. Only warn
// the user when a dirty draft could NOT be persisted (too big / quota).
window.addEventListener("beforeunload", (e) => {
  let unsaved = false;
  for (const [path, d] of editorDrafts) {
    if (d.content !== d.baseline && !persistDraftNow(path)) unsaved = true;
  }
  if (unsaved) { e.preventDefault(); e.returnValue = ""; }
});

// ── Per-file caret/scroll memory (UI state, session-scoped — NOT user data) ──
function saveEditPos(path, ta) {
  try {
    sessionStorage.setItem(`hadron-editpos:${path}`,
      JSON.stringify({ s: ta.selectionStart, e: ta.selectionEnd, top: ta.scrollTop }));
  } catch {}
}
function restoreEditPos(path, ta) {
  let pos = null;
  try { pos = JSON.parse(sessionStorage.getItem(`hadron-editpos:${path}`) || "null"); } catch {}
  const len = ta.value.length;
  // Default = document start (never the old cursor-at-end behavior); clamp a
  // remembered position to the current content length.
  const s = Math.min(pos ? pos.s : 0, len), e = Math.min(pos ? pos.e : 0, len);
  try { ta.setSelectionRange(s, e); } catch {}
  ta.scrollTop = pos ? pos.top : 0;
}

// Transient toast inside the editor (keybinding hints, restored-draft notice).
function editorHint(container, text, ms = 2600) {
  let el = container.querySelector(".editor-hint-toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "editor-hint-toast";
    container.appendChild(el);
  }
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), ms);
}

// Track active vim editor instances: container -> { term, fitAddon, ws, shellName, resizeObserver }
let activeEditors = new Map();

function toggleEditMode(container) {
  if (!container) return;
  const filePath = container.dataset.editablePath;
  if (!filePath) return;

  const mode = container.dataset.mdMode || "preview";
  const rememberMode = (m) => { try { sessionStorage.setItem(`hadron-mdmode:${filePath}`, m); } catch {} };
  if (mode === "preview") {
    container.dataset.mdMode = "edit";
    rememberMode("edit");
    // vim edits the DISK version directly — with an unsaved textarea draft
    // pending, that forks two divergent edit states (codex QA P1). Route to
    // the text editor until the draft is saved or discarded.
    if (editorPref() === "vim" && isDraftDirty(filePath)) {
      openTextEditor(container, filePath);
      editorHint(container, "Unsaved draft — opened in the text editor (vim would edit the disk version). Save or discard first.", 5000);
    } else if (editorPref() === "vim") openVimEditor(container, filePath);
    else openTextEditor(container, filePath);
  } else {
    container.dataset.mdMode = "preview";
    rememberMode("preview");
    closeVimEditor(container);
    // Preview is a VIEW of the draft, not a reload: with unsaved edits, render
    // the draft (toggling never discards work). Clean → fetch fresh from disk.
    const draft = getDraft(filePath);
    const renderPreview = (text, draftNote) => {
      container.dataset.mdRaw = text;
      const key = navigator.platform.includes('Mac') ? '⌘' : 'Ctrl';
      const note = draftNote ? `<span class="md-toggle-draftnote">unsaved changes</span>` : "";
      const html = mdRender(text);
      container.innerHTML = `<div class="md-toggle" onclick="toggleEditMode(this.parentElement)">Preview ${note}<span class="md-toggle-key">${key}+Shift+E</span></div><div class="md-preview">${html}</div>`;
      rewriteRelativeImages(container.querySelector(".md-preview"), filePath);
      // Same hook as the initial render path — without it an edit→preview
      // toggle never repaints annotations (and in split mode the context
      // re-derivation for this pane never fires).
      if (typeof annotationsOnPreviewRendered === "function") annotationsOnPreviewRendered(container, filePath);
    };
    if (draft && draft.content !== draft.baseline) {
      renderPreview(draft.content, true);
    } else {
      fetch(`/api/file?path=${encodeURIComponent(filePath)}`)
        .then((r) => r.ok ? r.text() : Promise.reject())
        .then((text) => renderPreview(text, false))
        .catch(() => {});
    }
  }
}

// One POSIX shell word for the vim command typed into the editor's shell: the
// whole value in single quotes, an embedded ' as '\'' — no $( ), backquote or
// variable expands inside. A path holding a control character (a newline would
// be an Enter keystroke) never reaches the shell: openVimEditor refuses it.
function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
const VIM_PATH_REFUSED = /[\u0000-\u001f\u007f]/;

function openVimEditor(container, filePath, showToggle = true) {
  if (VIM_PATH_REFUSED.test(String(filePath))) {
    openTextEditor(container, filePath, showToggle);
    editorHint(container, "This file name holds a control character — opened in the text editor (vim is typed into a shell).", 6000);
    return;
  }
  const shellName = `vim-${Date.now()}`;

  if (showToggle) {
    container.innerHTML = `<div class="md-toggle" onclick="toggleEditMode(this.parentElement)">Editing <span class="md-toggle-key">${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl'}+Shift+E</span></div>`;
  } else {
    container.innerHTML = "";
  }
  const termDiv = document.createElement("div");
  termDiv.className = showToggle ? "vim-editor-container" : "vim-editor-container no-toggle";
  container.appendChild(termDiv);

  const editorTerm = new Terminal({
    cursorBlink: true,
    scrollback: 1000,
    fontSize: 14,
    fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Menlo, monospace",
    theme: {
      background: "#0d1117",
      foreground: "#c9d1d9",
      cursor: "#58a6ff",
      selectionBackground: "#264f78",
      black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922",
      blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
      brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364",
      brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff",
      brightCyan: "#56d4dd", brightWhite: "#f0f6fc",
    },
    allowProposedApi: true,
  });

  const editorFit = new FitAddon.FitAddon();
  editorTerm.loadAddon(editorFit);
  editorTerm.open(termDiv);

  // The server starts vim on the file from an argv (nothing is typed into a
  // shell). A name with a control character is never sent: in a terminal it is
  // a keystroke, and the server refuses it too.
  if (/[\x00-\x1f\x7f-\x9f]/.test(filePath)) {
    editorTerm.write("\r\nThis file name has a control character in it — open it from the agent's terminal.\r\n");
    activeEditors.set(container, { term: editorTerm, fitAddon: editorFit, ws: null, shellName, resizeObserver: null });
    return;
  }
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const editorWs = new WebSocket(`${protocol}//${location.host}/ws?session=${encodeURIComponent(activeSessionId)}&shell=${encodeURIComponent(shellName)}&file=${encodeURIComponent(filePath)}${wsTokenParam()}`);

  editorTerm.onData((data) => {
    if (editorWs.readyState === WebSocket.OPEN) {
      editorWs.send(JSON.stringify({ type: "input", data }));
    }
  });

  editorWs.onopen = () => {
    requestAnimationFrame(() => {
      editorFit.fit();
      if (editorWs.readyState === WebSocket.OPEN) {
        editorWs.send(JSON.stringify({ type: "resize", cols: editorTerm.cols, rows: editorTerm.rows }));
      }
    });
  };

  editorWs.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "output") editorTerm.write(msg.data);
    } catch {
      editorTerm.write(event.data);
    }
  };

  editorWs.onclose = () => {};
  editorWs.onerror = () => { editorWs.close(); };

  const ro = new ResizeObserver(() => {
    if (termDiv.offsetWidth < 50 || termDiv.offsetHeight < 50) return;
    editorFit.fit();
    if (editorWs.readyState === WebSocket.OPEN) {
      editorWs.send(JSON.stringify({ type: "resize", cols: editorTerm.cols, rows: editorTerm.rows }));
    }
  });
  ro.observe(termDiv);

  activeEditors.set(container, { term: editorTerm, fitAddon: editorFit, ws: editorWs, shellName, resizeObserver: ro });
}

function closeVimEditor(container) {
  const editor = activeEditors.get(container);
  if (!editor) return;
  if (editor.ws) { editor.ws.onclose = null; editor.ws.close(); }
  editor.term.dispose();
  if (editor.resizeObserver) editor.resizeObserver.disconnect();
  // Kill tmux session
  fetch(`/api/sessions/${encodeURIComponent(activeSessionId)}/shells/${encodeURIComponent(editor.shellName)}`, { method: "DELETE" }).catch(() => {});
  activeEditors.delete(container);
}

// ── Built-in plain-textarea editor ── (default Edit mode; vim is opt-in via View ▸ Editor).
// The textarea holds a DRAFT (see draft store above). Open restores any stored
// draft over the fresh disk read; save is a CONDITIONAL write (baseRevision) —
// a 409 means someone (usually an agent) wrote the file since the baseline and
// opens the conflict dialog instead of silently overwriting them.
function openTextEditor(container, filePath, showToggle = true) {
  const macKey = navigator.platform.includes('Mac') ? '⌘' : 'Ctrl';
  const isMac = navigator.platform.includes('Mac');

  if (showToggle) {
    container.innerHTML = `<div class="md-toggle" onclick="toggleEditMode(this.parentElement)">Editing <span class="md-toggle-key">${macKey}+Shift+E</span></div>`;
  } else {
    container.innerHTML = "";
  }

  const bar = document.createElement("div");
  bar.className = "text-editor-bar" + (showToggle ? "" : " no-toggle");
  bar.innerHTML =
    `<span class="text-editor-status"></span>` +
    `<div class="text-editor-discard" title="Discard changes and reload from disk">Discard changes…</div>` +
    `<div class="text-editor-wrapbtn" title="Toggle word wrap (Alt+Z)">Wrap</div>` +
    `<div class="text-editor-save" title="Save file">Save <span class="md-toggle-key">${macKey}+S</span></div>`;
  container.appendChild(bar);

  const wrap = document.createElement("div");
  wrap.className = "text-editor-wrap";
  const ta = document.createElement("textarea");
  ta.className = "text-edit-area";
  ta.dataset.draftPath = filePath;   // releaseOrphanPanes: this pane's own draft
  ta.spellcheck = false;
  ta.setAttribute("autocomplete", "off");
  ta.setAttribute("autocapitalize", "off");
  ta.disabled = true;
  wrap.appendChild(ta);
  container.appendChild(wrap);

  const status = bar.querySelector(".text-editor-status");
  const saveBtn = bar.querySelector(".text-editor-save");
  const discardBtn = bar.querySelector(".text-editor-discard");
  const wrapBtn = bar.querySelector(".text-editor-wrapbtn");
  const saveBtnHtml = saveBtn.innerHTML;

  // Word wrap — VS Code convention: off for code, ON for markdown/plain text
  // (its language default), Alt+Z to toggle, remembered per extension.
  const fileExt = (filePath.split(".").pop() || "").toLowerCase();
  const wrapDefault = isMarkdownFile(filePath) || fileExt === "txt" ? "on" : "off";
  function wrapPref() {
    try { return localStorage.getItem(`hadron-wrap:${fileExt}`) || wrapDefault; }
    catch { return wrapDefault; }
  }
  function applyWrap(w) {
    ta.setAttribute("wrap", w === "on" ? "soft" : "off");
    ta.classList.toggle("nowrap", w !== "on");
    wrapBtn.classList.toggle("on", w === "on");
  }
  function toggleWrap() {
    const w = wrapPref() === "on" ? "off" : "on";
    try { localStorage.setItem(`hadron-wrap:${fileExt}`, w); } catch {}
    applyWrap(w);
  }
  wrapBtn.addEventListener("mousedown", (e) => e.preventDefault());
  wrapBtn.addEventListener("click", toggleWrap);
  applyWrap(wrapPref());

  // Save-button state machine: Saved / Unsaved / Saving… / Save failed / Conflict.
  let savedTimer = null;
  function setSaveState(state) {
    saveBtn.classList.remove("saved", "unsaved", "conflict");
    if (savedTimer) { clearTimeout(savedTimer); savedTimer = null; }
    if (state === "saved") {
      saveBtn.innerHTML = "Saved ✓"; saveBtn.classList.add("saved");
      savedTimer = setTimeout(() => { saveBtn.innerHTML = saveBtnHtml; syncDirtyUi(); }, 1500);
    } else if (state === "saving") saveBtn.innerHTML = "Saving…";
    else if (state === "conflict") { saveBtn.innerHTML = "Conflict"; saveBtn.classList.add("conflict"); }
    else { saveBtn.innerHTML = saveBtnHtml; if (state === "unsaved") saveBtn.classList.add("unsaved"); }
  }

  function draft() { return editorDrafts.get(filePath); }
  let readOnly = false;

  // Persistent note in the editor bar (restored-draft / oversize warnings) —
  // toasts alone are too transient for high-risk states (codex QA P3).
  function setStatusNote(text, cls) {
    status.textContent = text || "";
    status.classList.remove("note", "warn");
    if (text && cls) status.classList.add(cls);
  }

  function syncDirtyUi() {
    if (readOnly) return;
    const dirty = isDraftDirty(filePath);
    ta.dataset.dirty = dirty ? "1" : "0";
    discardBtn.style.display = dirty ? "" : "none";
    if (!saveBtn.classList.contains("saved") && !saveBtn.classList.contains("conflict")) {
      setSaveState(dirty ? "unsaved" : "idle");
    }
    updateTabDirtyDots(filePath);
  }

  let warnedOversize = false;
  function onEdited() {
    const d = draft();
    if (!d) return;
    d.content = ta.value;
    scheduleDraftPersist(filePath);
    // localStorage can't hold this draft → recovery after a crash won't work.
    // Persistent warning, not a toast (the length check is approximate — JS
    // string length, not UTF-8 bytes — so warn with margin).
    if (!warnedOversize && ta.value.length > DRAFT_MAX_BYTES - 30000) {
      warnedOversize = true;
      setStatusNote("Draft too large for auto-recovery storage — save often (a crash won't restore it)", "warn");
    }
    syncDirtyUi();
  }

  // Fresh disk read establishes the baseline; a stored dirty draft (from a tab
  // switch, reload or crash) is then restored ON TOP, never silently replaced.
  fetch(`/api/file?path=${encodeURIComponent(filePath)}`)
    .then((r) => r.ok
      ? r.text().then((text) => ({ text, rev: r.headers.get("X-File-Revision"), ro: r.headers.get("X-File-Read-Only") }))
      : fileErrorText(r, filePath).then((msg) => Promise.reject(new Error(msg))))
    .then(({ text, rev, ro }) => {
      // A file the file API reads but will not write (outside the workspace,
      // .hadron internals) opens read-only and says why, before any Save.
      if (ro) {
        readOnly = true;
        ta.value = text;
        ta.readOnly = true;
        ta.disabled = false;
        saveBtn.style.display = "none";
        discardBtn.style.display = "none";
        ta.dataset.readonly = "1";
        setStatusNote(ro === "hadron" ? ".hadron internals are read-only here" : "outside the workspace — read-only here; edit it in the terminal", "note");
        restoreEditPos(filePath, ta);
        return;
      }
      const stored = getDraft(filePath);
      if (stored && stored.content !== stored.baseline) {
        // Keep the draft's ORIGINAL baseline + revision. Rebasing baselineRev
        // to the current disk revision would make a later Save pass the
        // conditional check and silently overwrite whatever was written while
        // the draft slept (codex QA P0-1). A draft with no recorded revision
        // gets a sentinel that can never match — Save then forces the
        // conflict flow instead of guessing.
        const keptRev = stored.baselineRev != null ? stored.baselineRev : "stale-unknown";
        editorDrafts.set(filePath, { content: stored.content, baseline: stored.baseline, baselineRev: keptRev });
        ta.value = stored.content;
        if (stored.baseline !== text) {
          setStatusNote("Restored draft — file changed on disk since (Save will offer Compare)", "warn");
        } else {
          setStatusNote("Restored unsaved draft", "note");
          editorHint(container, "Restored unsaved draft");
        }
      } else {
        editorDrafts.set(filePath, { content: text, baseline: text, baselineRev: rev });
        ta.value = text;
      }
      ta.disabled = false;
      restoreEditPos(filePath, ta);
      ta.focus();
      restoreEditPos(filePath, ta); // focus() can scroll-to-caret; re-apply
      syncDirtyUi();
    })
    .catch((e) => { status.textContent = (e && e.message) || "Could not load file"; });

  ta.addEventListener("input", onEdited);
  const posSave = () => { if (!ta.disabled) saveEditPos(filePath, ta); };
  ta.addEventListener("blur", posSave);
  ta.addEventListener("scroll", posSave, { passive: true });
  ta.addEventListener("keyup", posSave);
  ta.addEventListener("mouseup", posSave);

  ta.addEventListener("keydown", (e) => {
    if (e.key === "Tab") {
      // Tab inserts two spaces instead of moving focus
      e.preventDefault();
      ta.setRangeText("  ", ta.selectionStart, ta.selectionEnd, "end");
      onEdited();
    } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveTextEditor();
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyZ") {
      e.preventDefault();
      toggleWrap();
    } else if (isMac && e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "v") {
      // macOS Emacs binding (Ctrl+V = page down) reads as a broken paste to
      // most users — neutralize it and point at ⌘V (VS Code-style habits).
      e.preventDefault();
      editorHint(container, "Paste is ⌘V (Ctrl+V is a macOS page-down key)");
    } else if (isMac && e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "k") {
      // macOS Emacs kill-line silently deletes to end of line — too destructive
      // to leave as a surprise.
      e.preventDefault();
      editorHint(container, "Ctrl+K (macOS delete-to-end-of-line) is disabled here");
    }
  });

  discardBtn.addEventListener("click", () => {
    const fname = filePath.split("/").pop();
    if (!confirm(`Discard changes to ${fname}?\n\nYour unsaved edits will be removed.`)) return;
    clearDraft(filePath);
    openTextEditor(container, filePath, showToggle); // reload fresh from disk
  });

  // The save request carries a SNAPSHOT of the draft. By the time the response
  // lands the user may have typed more — the snapshot becomes the new baseline,
  // but the LIVE textarea content stays the draft (still dirty if it moved).
  // Marking the pane clean here would vanish the typed-while-saving text on
  // the next preview toggle (codex QA P0-2).
  function markSaved(savedContent, newRev, newMtime) {
    if (container.dataset.mdRaw !== undefined) container.dataset.mdRaw = savedContent;
    if (newMtime) {
      // Pre-set the cache entry's mtime (the poller's baseline) to our own
      // write's mtime so it isn't treated as an external change.
      try {
        const key = container.dataset.cacheKey;
        const entry = key && typeof artifactCache !== "undefined" ? artifactCache.get(key) : null;
        if (entry) entry.mtime = newMtime;
      } catch {}
    }
    const live = ta.value;
    editorDrafts.set(filePath, { content: live, baseline: savedContent, baselineRev: newRev });
    persistDraftNow(filePath);
    setStatusNote("");
    if (live === savedContent) {
      setSaveState("saved");
    } else {
      // Edits arrived mid-save: baseline advanced, draft still dirty.
      setSaveState("idle");
    }
    syncDirtyUi();
    if (live === savedContent) setSaveState("saved"); // keep the ✓ over syncDirtyUi's reset
  }

  let saving = false;
  function doConditionalSave(content, baseRevision) {
    saving = true;
    setSaveState("saving");
    status.textContent = "";
    return fetch(`/api/file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: filePath, content, baseRevision }),
    }).then((r) => {
      if (r.ok) {
        markSaved(content, r.headers.get("X-File-Revision"), r.headers.get("X-File-Mtime"));
        return;
      }
      if (r.status === 409) {
        return r.json().then((j) => {
          if (j.currentContent === content) {
            // The disk already holds exactly what we tried to write (e.g. a
            // double-clicked Save racing itself) — idempotent success, not a
            // conflict to alarm the user with.
            markSaved(content, j.currentRevision, null);
            return;
          }
          setSaveState("conflict");
          showSaveConflictDialog({
            filePath, container,
            draftContent: content,
            diskContent: j.currentContent,
            onOverwrite: () => doConditionalSave(content, j.currentRevision),
            onDismiss: () => { setSaveState("idle"); syncDirtyUi(); },
          });
        });
      }
      return r.json().catch(() => ({})).then((j) => Promise.reject(new Error(j.error || `save failed (${r.status})`)));
    }).catch((e) => {
      // Keep the draft — the user's edits are never lost by a failed save.
      setSaveState("idle"); syncDirtyUi();
      status.textContent = e && e.message ? e.message : "Save failed";
    }).finally(() => { saving = false; });
  }

  function saveTextEditor() {
    if (readOnly) return;
    if (ta.disabled || saving) return; // no concurrent saves racing themselves
    const d = draft();
    doConditionalSave(ta.value, d ? d.baselineRev : undefined);
  }

  // Toolbar buttons must not steal focus from the textarea — typing right
  // after clicking Save should keep flowing into the document.
  saveBtn.addEventListener("mousedown", (e) => e.preventDefault());
  discardBtn.addEventListener("mousedown", (e) => e.preventDefault());
  saveBtn.addEventListener("click", saveTextEditor);
  syncDirtyUi();
}

// ── Save-conflict dialog ── the file changed on disk after the draft's
// baseline. Cancel (default, safe) / Compare (read-only two-pane) /
// Overwrite… (second confirm, conditional on the revision just seen — if the
// file changes AGAIN mid-dialog the save re-conflicts instead of punching
// through). Every path keeps the draft.
function showSaveConflictDialog({ filePath, container, draftContent, diskContent, onOverwrite, onDismiss }) {
  document.querySelector(".editor-conflict-overlay")?.remove();
  const fname = filePath.split("/").pop();
  const ov = document.createElement("div");
  ov.className = "editor-conflict-overlay";
  ov.innerHTML = `
    <div class="editor-conflict-box">
      <div class="ec-title">Save blocked: <b>${esc(fname)}</b> changed on disk after you started editing.</div>
      <div class="ec-compare" style="display:none">
        <div class="ec-col"><div class="ec-col-hd">Your draft</div><pre></pre></div>
        <div class="ec-col"><div class="ec-col-hd">Current file on disk</div><pre></pre></div>
      </div>
      <div class="ec-actions">
        <button class="ec-btn ec-compare-btn">Compare</button>
        <button class="ec-btn ec-overwrite-btn">Overwrite…</button>
        <button class="ec-btn ec-cancel-btn">Cancel</button>
      </div>
      <div class="ec-note">Cancel keeps your draft untouched. Overwrite replaces the on-disk version.</div>
    </div>`;
  const pres = ov.querySelectorAll(".ec-compare pre");
  pres[0].textContent = draftContent;
  pres[1].textContent = diskContent == null ? "(file is gone)" : diskContent;
  // Two-way synced scrolling so the panes can actually be compared.
  let syncing = false;
  const link = (a, b) => a.addEventListener("scroll", () => {
    if (syncing) return; syncing = true;
    b.scrollTop = a.scrollTop; b.scrollLeft = a.scrollLeft;
    syncing = false;
  }, { passive: true });
  link(pres[0], pres[1]); link(pres[1], pres[0]);
  const close = () => { ov.remove(); if (onDismiss) onDismiss(); };
  ov.querySelector(".ec-cancel-btn").addEventListener("click", close);
  ov.querySelector(".ec-compare-btn").addEventListener("click", () => {
    const cmp = ov.querySelector(".ec-compare");
    const open = cmp.style.display === "none";
    cmp.style.display = open ? "" : "none";
    ov.querySelector(".editor-conflict-box").classList.toggle("wide", open);
  });
  ov.querySelector(".ec-overwrite-btn").addEventListener("click", () => {
    if (!confirm(`Overwrite ${fname} on disk with your draft?\n\nThe other version will be replaced.`)) return;
    ov.remove();
    onOverwrite();
  });
  // Esc closes the DIALOG only (never discards the draft).
  ov.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
  document.body.appendChild(ov);
  ov.querySelector(".ec-cancel-btn").focus();
}

// ── Paste-to-upload ── an image on the clipboard (OS screenshot) pasted into the
// built-in editor or a notes textarea uploads to the server (which stores it under
// <workspace>/.hadron/uploads/<agentId>/ and returns the absolute path) and inserts
// a markdown image ref at the cursor. One delegated listener instead of per-textarea
// wiring: the targets are created and destroyed constantly (editor opens, notes tabs
// re-render), a document-level handler survives all of that. Non-image pastes fall
// through untouched. The dispatched "input" event is what keeps the host textarea's
// own contract intact — it fires the editor's dirty-flag listener and the notes
// textareas' inline oninput autosave exactly as typing would.
const IMAGE_PASTE_TARGETS = ".text-edit-area, #notes-textarea, #rp-notes-textarea, .split-pane-notes, .chat-input";

function imagePasteInsert(ta, text, start, end, mode = "end") {
  ta.setRangeText(text, start, end, mode);
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

// What the server stores and claude reads. Anything else the browser can decode
// (a Mac clipboard TIFF, HEIC, BMP) is re-encoded to PNG first; an image over
// the upload cap is re-encoded to JPEG. Before, both were refused (415 / 413) and
// the placeholder vanished without a word.
const UPLOAD_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const UPLOAD_MAX = 12 * 1024 * 1024 - 64 * 1024; // the server takes 12 MiB
const IMAGE_NAME_RE = /\.(png|jpe?g|gif|webp|heic|heif|tiff?|bmp)$/i;

// artifacts.js has a global isImageFile(path) — this one takes a File.
function isImageBlob(f) { return !!f && (/^image\//.test(f.type) || (!f.type && IMAGE_NAME_RE.test(f.name || ""))); }

async function reencodeImage(file, type, quality) {
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { throw new Error(`this ${file.type || "image"} cannot be read by the browser — save it as PNG or JPEG`); }
  const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext("2d");
  // JPEG has no alpha: transparency would turn black and take dark text with it.
  if (type === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); }
  g.drawImage(bmp, 0, 0); bmp.close?.();
  const blob = await new Promise((res) => c.toBlob(res, type, quality));
  if (!blob) throw new Error("could not convert the image");
  return blob;
}

async function uploadableImage(file) {
  let blob = file;
  if (!UPLOAD_TYPES.includes(file.type)) blob = await reencodeImage(file, "image/png");
  if (blob.size > UPLOAD_MAX) blob = await reencodeImage(file, "image/jpeg", 0.9);
  if (blob.size > UPLOAD_MAX) throw new Error(`image too large (${Math.round(blob.size / 1048576)} MB)`);
  return blob;
}

// Upload each image and put its path (a markdown image tag outside the chat
// composer) where its placeholder is. Every upload has its own placeholder (a
// random id: the draft keeps it across a reload), so uploads finishing out of
// order — or one removed by the user — never land in another's place, and the
// replacement keeps the caret where the user has it. The composer may have been
// re-rendered or doubled meanwhile (agent switched away and back, a split): the
// path goes into every textarea on the page holding the placeholder. A failure
// removes the placeholder and is SAID: an "hadron-image-error" event on the
// textarea (the chat composer shows it), and a console line everywhere.
const imageErrors = new Map(); // sid → an upload error no composer was on the page to show
function imageErrorToast(msg) {
  const el = document.createElement("div");
  el.className = "img-err-toast"; el.textContent = msg; el.setAttribute("role", "alert");
  document.body.appendChild(el); setTimeout(() => el.remove(), 8000);
}
const pendingImageUploads = new Set(); // placeholders whose upload runs in THIS page
const IMAGE_PLACEHOLDER_RE = /\[uploading image [0-9a-z]+…\]/g;
function uploadImagesInto(ta, files, sessionId) {
  const bare = ta.matches(".chat-input");
  for (const file of files) {
    const id = Math.random().toString(36).slice(2, 8);
    const placeholder = bare ? `[uploading image ${id}…]` : `![uploading ${id}…]()`;
    pendingImageUploads.add(placeholder);
    imagePasteInsert(ta, placeholder + (files.length > 1 && bare ? " " : ""), ta.selectionStart, ta.selectionEnd);
    // Which copies of the field existed at the paste and which got the placeholder (the
    // input handler mirrors it to some, never to all — saveRpNotes leaves a split's notes alone).
    const copiesAtPaste = new Set(document.querySelectorAll(IMAGE_PASTE_TARGETS));
    const hadPlaceholder = new Set([...copiesAtPaste].filter((o) => o.value.includes(placeholder)));
    const sid = ta.dataset.sid || ""; // a chat composer: its saved draft is the truth
    const swap = (replacement) => {
      pendingImageUploads.delete(placeholder);
      const all = [...document.querySelectorAll(IMAGE_PASTE_TARGETS)];
      const shown = (t) => t.offsetParent !== null;
      const put = (t, notify) => {
        const idx = t.value.indexOf(placeholder);
        if (idx === -1) return false; // the user removed it — don't fight them
        if (notify) imagePasteInsert(t, replacement, idx, idx + placeholder.length, "preserve");
        else t.setRangeText(replacement, idx, idx + placeholder.length, "preserve");
        return true;
      };
      if (sid) {
        // A composer can exist more than once (re-rendered after a switch, the tab's hidden copy
        // beside a split's): the saved draft is written once, the copy on screen gets the text as
        // typing (it saves the same), hidden or detached copies only silently — their input
        // handlers would save stale text over what the user typed elsewhere.
        if (typeof chatDraftReplace === "function") chatDraftReplace(sid, placeholder, replacement);
        const mine = all.filter((t) => t.dataset.sid === sid);
        let target = null;
        for (const t of mine) if (put(t, shown(t)) && shown(t)) target = t;
        if (!ta.isConnected) put(ta, false);
        return target || mine.find(shown) || ta;
      }
      // Notes / editor: the copy on screen holding the placeholder gets it as typing (it saves);
      // hidden copies only silently — a stale hidden copy's save would drop what was typed since.
      // A copy on screen that held the placeholder (or was drawn after the paste, from text that
      // held it) and no longer does means the user deleted it: that wins, nothing is written
      // anywhere. A copy that never received it (a split's notes left stale) decides nothing.
      const NOTES = "#notes-textarea, #rp-notes-textarea, .split-pane-notes";
      const copies = ta.matches(NOTES) ? all.filter((o) => o.matches(NOTES)) : [ta];
      const holders = copies.filter((o) => o.value.includes(placeholder));
      if (!holders.includes(ta) && ta.value.includes(placeholder)) holders.push(ta);
      const shownCopies = copies.filter((o) => o.isConnected && shown(o));
      const deleted = shownCopies.some((o) => !o.value.includes(placeholder) && (hadPlaceholder.has(o) || !copiesAtPaste.has(o)));
      const t = deleted ? null : holders.find(shown) || (shownCopies.length ? null : (ta.isConnected ? ta : holders[0])) || null;
      if (!t) return shownCopies[0] || ta;
      for (const o of holders) put(o, o === t);
      return t;
    };
    uploadableImage(file)
      .then((blob) => fetch(`/api/sessions/${encodeURIComponent(sessionId)}/upload`, { method: "POST", headers: { "Content-Type": blob.type }, body: blob }))
      .then(async (r) => { if (r.ok) return r.json(); let j = {}; try { j = await r.json(); } catch {} throw new Error(j.error || `upload failed (HTTP ${r.status})`); })
      .then((j) => swap(bare ? `${j.path} ` : `![screenshot](${j.path})`))
      .catch((err) => {
        const t = swap("");
        const msg = `Image not attached — ${err && err.message ? err.message : err}`;
        console.warn("[hadron]", msg);
        if (sid && t.offsetParent === null) imageErrors.set(sid, msg); // no composer on screen: the next one shown says it
        else if (sid) t.dispatchEvent(new CustomEvent("hadron-image-error", { detail: msg, bubbles: true }));
        else imageErrorToast(msg); // editor / notes have no status line of their own
      });
  }
}

// What stops a chat send: an upload still running here, or a placeholder whose
// upload is gone (the page was reloaded under it) — null when the text may go.
function imageUploadHold(text) {
  const found = text.match(IMAGE_PLACEHOLDER_RE) || [];
  if (found.some((p) => pendingImageUploads.has(p))) return "Wait for the image to upload…";
  if (found.length) return `An image upload was interrupted — remove ${found[0]} and attach the image again`;
  return null;
}

function clipboardImages(dt) {
  const out = [];
  for (const item of (dt && dt.items) || []) if (item.kind === "file") { const f = item.getAsFile(); if (isImageBlob(f)) out.push(f); }
  if (!out.length) for (const f of (dt && dt.files) || []) if (isImageBlob(f)) out.push(f);
  return out;
}

function handleImagePaste(e) {
  const ta = e.target;
  if (!ta || !ta.matches || !ta.matches(IMAGE_PASTE_TARGETS)) return;
  const files = clipboardImages(e.clipboardData);
  const target = ta.dataset.sid || activeSessionId; // a chat composer uploads for its own agent
  if (files.length && !target) return;
  if (!files.length) {
    // A file that is not an image, pasted into the chat: say so instead of nothing.
    const types = [...((e.clipboardData && e.clipboardData.types) || [])];
    if (ta.matches(".chat-input") && types.includes("Files") && !e.clipboardData.getData("text/plain")) {
      ta.dispatchEvent(new CustomEvent("hadron-image-error", { detail: `Nothing attached — the clipboard holds a file that is not an image (${types.join(", ")})`, bubbles: true }));
    }
    return; // non-image paste (or no agent) falls through untouched
  }
  e.preventDefault();
  uploadImagesInto(ta, files, target);
}

document.addEventListener("paste", handleImagePaste);

// ── Clicking a link in a markdown preview ──
// A relative/absolute link to another local file (e.g. [design](./notes/plan.md)
// or [report](../out/report.md)) opens in-place as an artifact tab of the current
// agent — the same "open as this agent's artifact" model as clicking a terminal
// path — instead of navigating the whole dashboard away. Links are resolved
// against the .md file's own directory (matching rewriteRelativeImages). A link
// to this dashboard's own /api/ (e.g. /api/file?path=…) opens the named file as
// a tab, any other /api/ link does nothing: the raw response never opens, with
// Ctrl/⌘/Shift/middle-click too. External http(s)/mailto links open in a new
// tab. "#slug" scrolls to the heading id "md-slug" inside the same preview (or
// the same chat), without touching the location.
function resolveMdLinkPath(mdPath, href) {
  href = href.replace(/[?#].*$/, "");            // drop query / fragment
  try { href = decodeURIComponent(href); } catch {}
  href = href.replace(/^file:\/\//, "");
  if (!href) return null;
  if (href.startsWith("~") || href.startsWith("/")) return href; // ~ / filesystem-absolute
  const dir = mdPath && mdPath.includes("/") ? mdPath.slice(0, mdPath.lastIndexOf("/")) : "";
  const parts = dir ? dir.split("/") : [];
  for (const seg of href.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") { if (parts.length) parts.pop(); continue; }
    parts.push(seg);
  }
  return parts.join("/");
}

function flashMdLinkMissing(a, msg) {
  a.classList.add("md-link-missing");
  setTimeout(() => a.classList.remove("md-link-missing"), 1200);
  if (msg && typeof showCenterMessage === "function") showCenterMessage(msg, "warn");
}

function mdScrollToAnchor(a, frag) {
  try { frag = decodeURIComponent(frag); } catch {}
  const ids = [`md-${mdSlug(frag)}`, frag];
  for (const scope of [a.closest(".md-preview"), a.closest(".chat, [data-md-path], #artifact-container")]) {
    if (!scope) continue;
    for (const id of ids) {
      if (!id.startsWith("md-")) continue;
      const el = scope.querySelector(`#${CSS.escape(id)}`);
      if (el) { el.scrollIntoView({ block: "start" }); return true; }
    }
  }
  return false;
}

function handleMdLinkClick(e) {
  if (e.defaultPrevented) return;
  if (e.type === "auxclick" ? e.button !== 1 : e.button !== 0) return;
  const a = e.target.closest && e.target.closest("a[href]");
  if (!a || !a.closest(".md-preview")) return; // only links inside a rendered preview
  const href = a.getAttribute("href") || "";
  if (!href) return;
  if (href.startsWith("#")) { e.preventDefault(); mdScrollToAnchor(a, href.slice(1)); return; }
  let url = null;
  try { url = new URL(href, location.href); } catch {}
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(href) && !/^file:/i.test(href);
  const sameOrigin = !!url && url.origin === location.origin && (hasScheme || href.startsWith("/"));
  // External / non-file scheme → a plain new-tab anchor, don't hijack it into an
  // artifact. Left to the browser's own navigation (not window.open): an installed
  // web app keeps window.open inside its window, while an out-of-scope anchor goes
  // to the default browser.
  if (!sameOrigin && (hasScheme || href.startsWith("//"))) {
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return;
  }
  e.preventDefault(); // never let a preview link (e.g. "?q=1", or /api/…) navigate or open a tab of the dashboard origin
  let resolved;
  if (sameOrigin && url.pathname.startsWith("/api/")) {
    resolved = url.pathname === "/api/file" ? url.searchParams.get("path") : null;
    if (!resolved) { flashMdLinkMissing(a); return; }
  } else if (sameOrigin && hasScheme) {
    flashMdLinkMissing(a); return;
  } else {
    const host = a.closest("[data-md-path]");
    resolved = resolveMdLinkPath(host && host.dataset.mdPath, href);
  }
  if (!resolved) return;
  // Confirm it exists before adding a tab, so a broken link doesn't leave junk;
  // otherwise flash the link so the click doesn't feel dead.
  fetch(`/api/file?path=${encodeURIComponent(resolved)}`, { method: "HEAD" })
    .then((r) => {
      if (r.ok && typeof addArtifact === "function") addArtifact("file", resolved);
      else if (r.status === 403) fileErrorTextFor(resolved).then((msg) => flashMdLinkMissing(a, msg));
      else flashMdLinkMissing(a);
    })
    .catch(() => flashMdLinkMissing(a));
}

document.addEventListener("click", handleMdLinkClick);
document.addEventListener("auxclick", handleMdLinkClick);

