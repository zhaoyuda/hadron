// ═══ CHAT VIEW ═══ (tab "chat") — the agent's conversation rebuilt from claude's own
// transcript (server/conversation.js → GET /api/sessions/:id/conversation). Classic
// <script> loaded before app.js; reads app.js globals (esc, sessions, switchTab,
// timeAgo) and markdown.js's mdRender (marked + the DOM sanitizer) at call time.
//
// Model per agent (chatModels): items by id, placed by `ord`, replaced when their
// `rev` moves (a tool result landing bumps its assistant message). A poll asks
// `?after=rev` and pages with `nextAfter` until `more` is false; a `generation`
// or conversationId change (file replaced, /clear, resume) drops the picture and
// reloads. Scroll follows the tail only while the reader is at the bottom
// (autoScrollPaused: a wheel/scroll away pauses it, a "↓ N new" pill jumps back);
// programmatic scrolls are flagged so they never count as the reader's. Unchanged
// items are left alone (a selection in them and the reader's place survive every
// poll); only an item whose rev moved is re-rendered, with its open thinking /
// tool cards kept (m.open). The paging cursor (m.rev) advances only as far as the
// pages actually applied, so a tick cut at CHAT_PAGES_PER_TICK resumes where it
// stopped; a page fetched with a cursor the server no longer honours (new
// conversation, rebuilt cache: rev went backwards) drops the picture and refetches
// the tail in the same tick.
//
// Reading is stable (G2b): the reader's place is an anchor {id, offset} taken on
// every reader scroll while paused and restored when the tab is drawn again or
// the server rebuilt its cache of the SAME conversation (earlier pages are
// loaded until the anchored item is back, bounded); only a different
// conversation goes to the bottom. While following, every arrival — a
// multi-screen reply included — keeps the view at the bottom (the operator's
// call, 2026-11-08: "有输出之后应该默认往下翻"); only a reader who scrolled up
// is left alone, with the pill. An
// assistant message is patched block by block (data-sig): a block whose content
// did not change keeps its node, so a selection in it and an open Thinking
// survive a tool result landing on the same message; the pill counts items that
// arrived AND messages that grew a visible block while the reader was away.
// The live line claims only what the transcript records ("last activity 12s
// ago"), is replaced by "Needs input — Open Primary" while the pane is blocked
// and by an offline banner when the server cannot be reached; attention is
// acked from the chat tab only while the latest content is actually visible
// (chatAttentionVisible, read by app.js's ackTick).
const CHAT_POLL_MS = 1000;
const CHAT_PAGE = 200;
const CHAT_PAGES_PER_TICK = 5;
const CHAT_MODELS_MAX = 6; // pictures kept for agents not on screen (LRU)
const chatModels = new Map(); // sessionId → model, insertion order = recency
const chatPolls = new WeakMap(); // container → interval id
// ── What is shown, collapsed or hidden: ONE table ────────────────────────
// Each row is a kind of thing in the conversation, each column a density
// (the header switch, persisted as chatDensity). Values:
//   open    drawn whole (a card / details starts open; a hand-close sticks)
//   line    one line, opened by a click (a hand-open sticks — m.open)
//   clamp   drawn CHAT_CLAMP_LINES lines tall (rendered height, so one long
//           unbroken paragraph folds too) + "Show all"
//   hidden  not drawn
//   group   consecutive tool calls (≥ 2, nothing said between them) share one
//           summary row — "Ran 3 commands, read 2 files · +12 −3" — opened by a click
//   cards   every tool call its own card
// A hand choice (open/close one item) is never overridden by a re-render; a
// density switch is a global choice and resets them.
const CHAT_DENSITIES = ["compact", "standard", "verbose"];
const CHAT_DENSITY_LABEL = { compact: "Compact", standard: "Standard", verbose: "Verbose" };
const CHAT_DENSITY_TITLE = {
  compact: "Replies, and one summary line per run of tool calls — no thinking",
  standard: "Replies, tool runs as summary lines, thinking as one collapsed line",
  verbose: "Everything open: every tool card, thinking, agent messages, long prompts",
};
const CHAT_RULES = {
  thinking:     { compact: "hidden", standard: "line",  verbose: "open" },
  toolRun:      { compact: "group",  standard: "group", verbose: "cards" },
  toolCard:     { compact: "line",   standard: "line",  verbose: "open" },
  agentMessage: { compact: "line",   standard: "line",  verbose: "open" }, // `hadron message` from another agent
  longPrompt:   { compact: "clamp",  standard: "clamp", verbose: "open" }, // the operator's own long prompt / paste
  output:       { compact: "line",   standard: "line",  verbose: "open" }, // slash-command output over CHAT_INLINE_OUTPUT
  turnFiles:    { compact: "clamp",  standard: "clamp", verbose: "clamp" }, // a "files changed" card's rows past CHAT_TURN_FILES_SHOWN
  turnSubagents: { compact: "hidden", standard: "line", verbose: "line" }, // a finished turn whose only changes went through subagents
  turnFold:     { compact: "fold",   standard: "fold",  verbose: "open" }, // a finished turn's work before its final reply
  turnProse:    { compact: "fold",   standard: "open",  verbose: "open" }, // a long or structured text block inside that work (CHAT_PROSE_*)
};
const CHAT_TURN_FILES_SHOWN = 8;     // rows of a files card drawn before "and N more"
const CHAT_CLAMP_LINES = 12;         // a prompt taller than this many drawn lines folds
const CHAT_CLAMP_MIN_CHARS = 200;    // shorter than this (and few lines) is never measured
const CHAT_OUTPUT_TAIL = 3;          // collapsed command output shows its last lines
const CHAT_AGENT_MSG_SHORT = 3;      // an agent message this short is drawn whole
const CHAT_INLINE_OUTPUT = { lines: 2, chars: 300 }; // command output this small is one inline line
// The phone page (client/m/m.js) sets this: Enter inserts a newline and only the
// send button sends — a soft keyboard's Enter is the line key. The desktop keeps false.
let chatEnterNewline = false;
let chatDensity = "standard";
function chatRule(kind) { return CHAT_RULES[kind][chatDensity]; }
// Open state of one collapsible: a hand choice wins, else the rule.
function chatIsOpen(m, key, rule) { return rule === "open" ? !m.shut.has(key) : m.open.has(key); }
function chatHandSet(m, key, open) { if (open) { m.open.add(key); m.shut.delete(key); } else { m.open.delete(key); m.shut.add(key); } }

function chatModel(sessionId) {
  let m = chatModels.get(sessionId);
  if (m) chatModels.delete(sessionId); else m = chatFreshModel(sessionId);
  chatModels.set(sessionId, m);
  while (chatModels.size > CHAT_MODELS_MAX) chatModels.delete(chatModels.keys().next().value);
  return m;
}
function chatFreshModel(sessionId) {
  return { sessionId, conversationId: null, generation: null, rev: null, items: new Map(), title: null, mode: null, permissionMode: null, model: null, effort: null,
    hidden: new Map(), // queue line id → the record that named it in `hides`: not drawn while that record names it
    firstOrd: null, earlier: false, headCut: false, evicted: 0, skipped: 0, orphanResults: 0, readable: true, complete: true, offline: false, reason: null, open: new Set(), shut: new Set(), paused: false, unseen: 0, unseenIds: new Set(),
    anchor: null, // {id, offset}: the item at the top of the view and its offset from it, while paused
    rebuild: null, // during a same-conversation cache rebuild: { anchor, lastOrd } to restore once the tail is back
    newOrd: null, // ord of the first item that arrived while the chat was not looked at: the "New" divider sits above it
    todoOpen: false, turnWorking: false,
  };
}
const chatTeardown = new WeakMap(); // container → fn run when the view is left (flushes the draft)
function stopChatPoll(el) {
  const t = chatPolls.get(el); if (t) { clearInterval(t); chatPolls.delete(el); }
  const td = chatTeardown.get(el); if (td) { chatTeardown.delete(el); try { td(); } catch {} }
}
// Is the conversation's latest content on screen for this agent? app.js's dwell
// ack counts the chat tab as "looking at the agent" only when this holds: a
// reader scrolled up, a picture the server stopped answering for, or a pane
// blocked on a dialog that exists only in the terminal must not be acked.
function chatAttentionVisible(sessionId) {
  const m = chatModels.get(sessionId);
  if (!m || !m.items.size || m.paused || m.offline || m.rebuild || m.readable === false) return false;
  const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
  if (sess && sess.state === "blocked") return false;
  return true;
}

function renderChatView(el, s) {
  stopChatPoll(el);
  if (!s) return;
  const sessionId = s.id;
  const m = chatModel(sessionId);
  if (typeof perfMark === "function") perfMark("chat open");
  // Chat load: opened → first items drawn, when nothing was held for it yet.
  let loadT0 = m.items.size ? null : performance.now();
  el.innerHTML = `<div class="chat" data-chat-sid="${esc(sessionId)}">
    <div class="chat-hdr"><span class="chat-title"></span><span class="chat-note"></span><span class="chat-density" role="group" aria-label="How much of the work to show">${CHAT_DENSITIES.map((d) => `<span class="chat-dens${d === chatDensity ? " on" : ""}" data-d="${d}" role="button" tabindex="0" title="${esc(CHAT_DENSITY_TITLE[d])}">${CHAT_DENSITY_LABEL[d]}</span>`).join("")}</span></div>
    <div class="chat-banner" hidden></div>
    <div class="chat-scroll"><div class="chat-earlier" hidden></div><div class="chat-list"></div><div class="chat-live" hidden></div></div>
    <div class="chat-sticky" role="button" tabindex="0" hidden><span class="chat-sticky-txt"></span></div>
    <div class="chat-jump" hidden>↓</div>
    <div class="chat-notice" hidden></div>
    <div class="chat-outbox" hidden></div>
    <div class="chat-dialog" hidden></div>
    <div class="chat-todos" hidden></div>
    <div class="chat-composer"><button class="chat-attach" title="Attach images (or paste / drop them here)">📎</button><input class="chat-attach-in" type="file" accept="image/*" multiple hidden><textarea class="chat-input" rows="1" placeholder="Message claude — ↵ to send, ⇧↵ for a new line"></textarea><div class="chat-btns"><button class="chat-stop" title="Stop claude's turn (Esc in the pane)" hidden>■</button><button class="chat-send" title="Send (Enter)">↑</button></div><div class="chat-bar"><button class="chat-pick chat-pick-model" type="button"></button><button class="chat-pick chat-pick-effort" type="button"></button><span class="chat-perm"></span><span class="chat-bar-gap"></span><span class="chat-ring" hidden></span><div class="chat-menu" hidden></div></div><div class="chat-draft-st"></div></div>
  </div>`;
  const scroll = el.querySelector(".chat-scroll"), list = el.querySelector(".chat-list"), jump = el.querySelector(".chat-jump"), live = el.querySelector(".chat-live");
  // A programmatic scroll is consumed by the first scroll event that finds the
  // view where it was sent (no rAF: a hidden tab fires none, and the guard
  // would swallow the reader's first real scrolls after returning).
  let programmatic = null; // expected scrollTop, or null
  const atBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
  const scrollTo = (top) => { scroll.scrollTop = top; programmatic = scroll.scrollTop; };
  const toBottom = () => scrollTo(scroll.scrollHeight);
  // The reader's place: the item whose box spans the top of the view (binary
  // search over the list, items are stacked in ord order) and its offset.
  const takeAnchor = () => {
    if (!scroll.clientHeight) return; // hidden (another tab): every rect is 0, the place would be lost
    const kids = [...list.children].filter((c) => !c.hidden && c.dataset.id !== undefined && !c.classList.contains("ci-folded") && !c.classList.contains("ci-tfolded")), top = scroll.getBoundingClientRect().top;
    if (!kids.length) { m.anchor = null; return; }
    let lo = 0, hi = kids.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (kids[mid].getBoundingClientRect().bottom <= top) lo = mid + 1; else hi = mid; }
    const el = kids[lo];
    m.anchor = { id: el.dataset.id, offset: el.getBoundingClientRect().top - top };
  };
  // Put the anchored item back where it was; false when it is not on screen.
  const restoreAnchor = () => {
    if (!m.anchor) return false;
    let el = list.querySelector(`[data-id="${CSS.escape(m.anchor.id)}"]`);
    if (!el) return false;
    const anchored = el;
    while (el && (el.hidden || el.classList.contains("ci-folded") || el.classList.contains("ci-tfolded"))) el = el.previousElementSibling; // folded since: its fold row
    if (!el) return false;
    // A stand-in goes to the top of the view: the anchored item's offset was into a box that is gone.
    const offset = el === anchored ? m.anchor.offset : 0;
    scrollTo(scroll.scrollTop + (el.getBoundingClientRect().top - scroll.getBoundingClientRect().top) - offset);
    return true;
  };
  // Only the READER pauses the follow: a scroll with no wheel / touch / key /
  // scrollbar drag behind it is layout (an image or code block finishing its
  // height, the browser's scroll anchoring, a hidden tab shown again) — a
  // following view is put back on the tail instead of counting "↓ N new".
  let userScrollAt = 0, pointerDown = false;
  const userInput = () => { userScrollAt = Date.now(); };
  const byReader = () => pointerDown || Date.now() - userScrollAt < 1000;
  scroll.addEventListener("wheel", userInput, { passive: true });
  scroll.addEventListener("touchstart", userInput, { passive: true });
  scroll.addEventListener("touchmove", userInput, { passive: true });
  // A mouse held down on the list (the scrollbar, a text selection). Touch has
  // touchstart/touchmove; a panning finger ends in pointercancel, not pointerup,
  // and would leave this stuck.
  // Only a press on something that opens or closes holds the stick (below); a
  // tap or click on plain text does not, so it cannot strand a following reader.
  const OPENER = "summary, .chat-fold, .ci-tool-hd, button, a, [role=button]";
  scroll.addEventListener("pointerdown", (e) => { if (e.pointerType === "mouse") pointerDown = true; userInput(); if (e.target.closest?.(OPENER)) m.handAt = Date.now(); });
  // Enter / Space on something in the list (a fold row, a tool card) opens it by hand.
  scroll.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.closest?.(OPENER)) m.handAt = Date.now(); });
  // A size change that landed while the mouse was held was skipped: put a
  // following reader back on the tail once it is released.
  const onPointerUp = () => { if (pointerDown) { pointerDown = false; userInput(); requestAnimationFrame(() => { if (!m.paused && !m.rebuild && !byHand() && scroll.clientHeight && !atBottom()) toBottom(); }); } };
  const onBlur = () => { pointerDown = false; }; // a drag released outside the window
  // Keyboard scrolling targets the body (the list is not focusable), not the composer.
  const onKey = (e) => {
    if (e.isComposing || e.keyCode === 229) return; // the IME's own keys
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown") && promptKey(e)) return;
    if (/^(PageUp|PageDown|Home|End|ArrowUp|ArrowDown| )$/.test(e.key) && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && !e.target.isContentEditable) userInput();
  };
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("blur", onBlur);
  window.addEventListener("keydown", onKey, true);
  scroll.addEventListener("scroll", () => {
    schedSticky();
    if (programmatic !== null && Math.abs(scroll.scrollTop - programmatic) < 2) { programmatic = null; return; }
    programmatic = null;
    if (!byReader()) {
      // A paused view that something else took to the latest is following.
      if (m.paused) { if (!m.rebuild && scroll.clientHeight && atBottom()) follow(); else takeAnchor(); }
      else if (!m.rebuild && !atBottom()) toBottom();
      return;
    }
    const paused = !atBottom();
    if (!paused && m.newOrd != null) clearNew(); // the reader reached the latest
    if (paused) takeAnchor(); else m.anchor = null;
    if (paused === m.paused) return;
    m.paused = paused;
    if (!paused) { m.unseen = 0; m.unseenIds.clear(); }
    drawJump();
  });
  // The pill sits 12px above the bottom of the scroll viewport, whatever the
  // composer, outbox or dialog under it take — never over the send button.
  const placeJump = () => {
    const box = el.querySelector(".chat");
    if (!box || !scroll.clientHeight) return;
    jump.style.bottom = `${Math.max(0, box.clientHeight - (scroll.offsetTop + scroll.clientHeight)) + 12}px`;
  };
  // New items count while they are on show: one folded into a turn's or a run's
  // row since it arrived (chatNodeShown) is not news the reader can find.
  const unseenCount = () => {
    if (!m.unseenIds.size) return m.unseen;
    let n = m.unseen;
    for (const c of list.children) if (c.dataset.id !== undefined && m.unseenIds.has(c.dataset.id) && chatNodeShown(c)) n++;
    return n;
  };
  const drawJump = () => {
    placeJump();
    jump.hidden = !m.paused;
    const n = m.paused ? unseenCount() : 0;
    jump.textContent = n ? `↓ ${n} new` : "↓";
    jump.title = n ? `${n} new since you scrolled up — jump to the latest` : "Jump to the latest";
  };
  const follow = () => { m.paused = false; m.unseen = 0; m.unseenIds.clear(); m.anchor = null; toBottom(); drawJump(); };
  // Content or viewport changing size under a following reader (late layout,
  // the tab shown again after display:none) keeps the tail on screen.
  // Not right after the reader opened something by hand (a click, Enter /
  // Space): a tool card, Thinking or fold opened near the bottom stays where it
  // was. A wheel or touch scroll does not hold it — a reader who scrolled down
  // to the tail and stays there is following.
  const byHand = () => pointerDown || Date.now() - (m.handAt || 0) < 1000;
  const stick = new ResizeObserver(() => { if (!jump.hidden) placeJump(); if (!m.paused && !m.rebuild && !byHand() && scroll.clientHeight && !atBottom()) toBottom(); });
  stick.observe(list); stick.observe(scroll); if (live) stick.observe(live);
  jump.addEventListener("click", () => { clearNew(); follow(); });
  // ── "New" divider: above the first item that arrived while this chat was
  // not being looked at (another tab or agent, the page hidden). Set only
  // where items land, cleared when the reader scrolls to the latest, clicks
  // the pill or leaves; neither ever moves the view (a scrolled-up reader is
  // put back on their anchor, a following one stays on the tail).
  const viewed = () => el.isConnected && scroll.clientHeight > 0 && !document.hidden;
  let awayCatchUp = m.items.size > 0; // back to a picture already held: the first refresh brings what came meanwhile
  const drawNew = () => {
    let div = list.querySelector(":scope > .chat-new");
    const at = m.newOrd == null ? null : [...list.children].find((c) => c.dataset.ord !== undefined && Number(c.dataset.ord) >= m.newOrd);
    if (!at) { if (div) div.remove(); return; }
    if (!div) { div = document.createElement("div"); div.className = "chat-new"; div.setAttribute("role", "separator"); div.innerHTML = `<span>New</span>`; }
    let before = at;
    // Above the fold row when the first new item is folded behind it.
    for (let p = before.previousElementSibling; p && p !== div; p = before.previousElementSibling) {
      if (p.classList.contains("chat-turnfold") || (before.classList.contains("ci-tfolded") && p.classList.contains("ci-tfolded"))) before = p; else break;
    }
    if (div.nextElementSibling !== before) list.insertBefore(div, before);
  };
  const clearNew = () => { if (m.newOrd == null) return; m.newOrd = null; drawNew(); };
  // ── Sticky prompt: the current exchange's prompt as a one-line header at the
  // top of the scroll area while its reply is read (the prompt itself above
  // the view, the next prompt not reached yet). A click goes to the prompt;
  // Alt+↑ / Alt+↓ jump between prompts.
  const sticky = el.querySelector(".chat-sticky"), stickyTxt = sticky.firstElementChild;
  const prompts = () => [...list.querySelectorAll(":scope > .ci-user:not(.ci-env)")].filter((n) => !n.hidden && !n.classList.contains("ci-folded") && !n.classList.contains("ci-tfolded"));
  const drawSticky = () => {
    if (!scroll.clientHeight) return;
    const top = scroll.getBoundingClientRect().top, ps = prompts();
    let lo = 0, hi = ps.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ps[mid].getBoundingClientRect().bottom <= top) lo = mid + 1; else hi = mid; }
    const p = lo > 0 ? ps[lo - 1] : null, next = ps[lo];
    if (!p || (next && next.getBoundingClientRect().top <= top + sticky.offsetHeight)) { sticky.hidden = true; return; }
    if (sticky.dataset.id !== p.dataset.id) {
      const it = m.items.get(p.dataset.id), agent = chatAgentMessage(it && it.text);
      const txt = (agent ? `✉ ${agent.from} · ${agent.body}` : (it && it.text) || "").replace(/\s+/g, " ").trim().slice(0, 400);
      stickyTxt.textContent = txt; sticky.title = "Go to this prompt"; sticky.dataset.id = p.dataset.id;
    }
    sticky.style.top = `${scroll.offsetTop}px`;
    sticky.hidden = false;
  };
  let stickyRaf = 0;
  const schedSticky = () => { if (!stickyRaf) stickyRaf = requestAnimationFrame(() => { stickyRaf = 0; drawSticky(); drawTodos(); }); };
  // A jump to a prompt is the reader's own scroll: it pauses the follow like a wheel would.
  const goToPrompt = (node) => { if (!node) return; userInput(); scroll.scrollTop += node.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8; };
  const promptKey = (e) => {
    const t = e.target;
    if (!el.isConnected || !scroll.clientHeight || !(t === document.body || t === document.documentElement || el.contains(t))) return false;
    if ((t.tagName === "TEXTAREA" && t.value) || /^(INPUT|SELECT)$/.test(t.tagName) || t.isContentEditable) return false;
    const top = scroll.getBoundingClientRect().top + 9, ps = prompts();
    const node = e.key === "ArrowUp" ? ps.filter((n) => n.getBoundingClientRect().top < top - 4).pop() : ps.find((n) => n.getBoundingClientRect().top > top + 4);
    e.preventDefault();
    goToPrompt(node);
    return true;
  };
  sticky.addEventListener("click", () => goToPrompt(list.querySelector(`[data-id="${CSS.escape(sticky.dataset.id || "")}"]`)));
  sticky.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sticky.click(); } });
  // ── Todos strip: the latest TodoWrite list since the last compaction, pinned
  // above the composer while any item is unfinished; one line until opened
  // (m.todoOpen). Not shown once its turn ended with the pane no longer
  // working, nor while the list's own card sits on screen right above it.
  const todosEl = el.querySelector(".chat-todos");
  const drawTodos = () => {
    let latest = null, cut = -Infinity;
    for (const it of m.items.values()) if ((it.kind === "compact" || it.kind === "summary") && it.ord > cut) cut = it.ord;
    for (const it of m.items.values()) if (it.kind === "assistant" && it.ord > cut && (!latest || it.ord >= latest.ord)) for (const b of it.blocks) if (b.type === "tool_use" && b.name === "TodoWrite") latest = { ord: it.ord, b };
    const todos = latest ? chatTodos(latest.b.input) : [];
    const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
    const ended = () => [...m.items.values()].some((it) => it.ord > latest.ord && (it.kind === "turn" || chatTurnStarts(it) || (it.kind === "assistant" && it.stopReason === "end_turn")));
    const cardAbove = () => {
      const card = list.querySelector(`[data-tool="${CSS.escape(latest.b.id || "")}"]`);
      if (!card || !scroll.clientHeight) return false;
      // Right above = on screen with next to nothing drawn under it (content
      // terms: showing or hiding the strip resizes the view, never this).
      const c = card.getBoundingClientRect(), v = scroll.getBoundingClientRect();
      return c.height > 0 && c.top >= v.top && c.bottom <= v.bottom && list.getBoundingClientRect().bottom - c.bottom < 48;
    };
    if (!todos.some((t) => t.status !== "completed") || (!(sess && sess.state === "working") && ended()) || cardAbove()) { todosEl.hidden = true; todosEl.dataset.sig = ""; return; }
    const sig = JSON.stringify([todos.map((t) => [t.status, t.content, t.activeForm]), !!m.todoOpen]);
    if (!todosEl.hidden && todosEl.dataset.sig === sig) return;
    todosEl.dataset.sig = sig;
    const done = todos.filter((t) => t.status === "completed").length, cur = todos.find((t) => t.status === "in_progress");
    todosEl.classList.toggle("open", !!m.todoOpen);
    todosEl.innerHTML = `<div class="chat-todos-hd" role="button" tabindex="0" title="${m.todoOpen ? "Hide the list" : "Show the whole list"}"><span class="ci-tool-caret">▸</span><span class="chat-todos-name">Todos</span><span class="ci-dim">${done} of ${todos.length} done</span>${cur ? `<span class="chat-todos-cur">◐ ${esc(cur.activeForm || cur.content)}</span>` : ""}</div>${m.todoOpen ? chatTodoListHtml(todos) : ""}`;
    const hd = todosEl.firstElementChild, toggle = () => { m.todoOpen = !m.todoOpen; drawTodos(); };
    hd.addEventListener("click", toggle);
    hd.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    todosEl.hidden = false;
  };
  const pickDensity = (d) => {
    if (!CHAT_DENSITIES.includes(d) || d === chatDensity) return;
    chatDensity = d; if (typeof saveUIState === "function") saveUIState();
    el.querySelectorAll(".chat-dens").forEach((b) => b.classList.toggle("on", b.dataset.d === d));
    // A density is a fresh start: what was opened or shut by hand, in any
    // agent's chat, gives way to the new level's rule.
    for (const x of chatModels.values()) { x.open.clear(); x.shut.clear(); }
    m.handAt = Date.now(); // a re-render is not the tail moving
    if (m.paused) takeAnchor();
    chatRedrawAll(m, list);
    // Every height changed at once: a following reader stays on the tail, a
    // scrolled-up one on the item they were reading.
    if (!m.paused) toBottom(); else restoreAnchor();
    drawNew(); schedSticky();
  };
  el.querySelectorAll(".chat-dens").forEach((b) => {
    b.addEventListener("click", () => pickDensity(b.dataset.d));
    b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickDensity(b.dataset.d); } });
  });
  const earlier = el.querySelector(".chat-earlier"), banner = el.querySelector(".chat-banner"), root = el.querySelector(".chat");
  earlier.addEventListener("click", async () => {
    if (earlier.dataset.busy) return;
    const first = chatFirstOrd(m);
    if (first === null) return; // nothing drawn yet: the next poll brings the tail page
    earlier.dataset.busy = "1"; earlier.textContent = "Loading…";
    try {
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/conversation?before=${first}&limit=${CHAT_PAGE}`);
      if (r.ok) {
        const data = await r.json();
        if (data.generation === m.generation && data.conversationId === m.conversationId) {
          const h0 = scroll.scrollHeight, t0 = scroll.scrollTop;
          m.firstOrd = data.firstOrd; m.earlier = data.earlier === true;
          // A turn whose prompt arrives with this page keeps what the reader
          // already had of it unfolded (chatTurnFold, m.heldBefore).
          m.heldBefore = new Set(m.items.keys());
          try { chatApplyItems(m, list, data.items); } finally { m.heldBefore = null; }
          scrollTo(t0 + (scroll.scrollHeight - h0));
        }
      }
    } catch {}
    delete earlier.dataset.busy;
    drawHeader();
  });

  const drawHeader = () => {
    const title = el.querySelector(".chat-title"), note = el.querySelector(".chat-note");
    title.textContent = m.title || "Conversation";
    // Warnings get a banner of their own (never the ellipsized header slot);
    // bookkeeping notes stay in the header.
    let warn = "";
    if (m.offline) warn = "Offline — the server cannot be reached, retrying. What is shown may be behind.";
    else if (m.reason === "token") warn = "Sign-in needed — the server rejected the token.";
    else if (m.items.size && !m.conversationId) warn = "This agent is no longer running claude — showing the last picture.";
    else if (!m.readable) warn = "The transcript could not be read — showing the last picture.";
    banner.hidden = !warn; banner.textContent = warn;
    const notes = [];
    if (!warn && !m.complete) notes.push("reading…");
    if (m.evicted) notes.push(`${m.evicted} earlier item${m.evicted === 1 ? "" : "s"} not held`);
    else if (m.headCut) notes.push("earlier history not held");
    if (m.skipped) notes.push(`${m.skipped} oversize record${m.skipped === 1 ? "" : "s"} skipped`);
    if (m.orphanResults) notes.push(`${m.orphanResults} tool result${m.orphanResults === 1 ? "" : "s"} without a call`);
    note.textContent = notes.join(" · ");
    note.title = note.textContent;
    const first = chatFirstOrd(m);
    const older = first !== null && m.firstOrd !== null && first > m.firstOrd;
    // `earlier`: history the server has not read yet (it reads the transcript
    // tail-first) — no count to show, the click reads it.
    earlier.hidden = !older && !m.earlier;
    if (!earlier.hidden && !earlier.dataset.busy) earlier.textContent = older ? `Load earlier (${first - m.firstOrd} more)` : "Load earlier";
  };
  // What the live line may claim: the pane's state (from /api/sessions) and
  // the age of the last RECORDED item — not the turn's elapsed time (an
  // assistant item's `at` moves with every completed block). Blocked: the
  // dialog exists only in the terminal, say so and hand over. Offline: no live
  // claim at all (the banner says why).
  const drawLive = () => {
    const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
    const state = sess ? sess.state : null;
    root.classList.toggle("chat-working", state === "working" && !m.offline);
    root.classList.toggle("chat-claude", chatIsClaude(sess)); // ▾ "Run in claude's session" only here
    if (m.offline || !sess || (state !== "working" && state !== "blocked")) { live.hidden = true; delete live.dataset.sig; return; }
    live.hidden = false;
    if (state === "blocked") {
      live.className = "chat-live chat-live-blocked";
      if (sess.dialog && sess.dialog.key) { live.innerHTML = `<span class="chat-live-dot chat-live-dot-warn"></span>Needs input · answer below`; delete live.dataset.sig; return; }
      // One way out per reason (CHAT_BLOCK_ACTIONS), disabled with the reason
      // when it is not available; nothing is sent without the click. Redrawn
      // only when it changes, so a click is never lost to the 1-s refresh.
      const act = chatBlockAction(sess, composer);
      // A usage limit is no dead end: the work can go on in another CLI the
      // server would hand off to (sess.handoffTo — the route's own launcher lookup).
      const handoffs = sess.blockReason === "Usage limit" && Array.isArray(sess.handoffTo) && typeof handOff === "function" ? sess.handoffTo : [];
      const sig = `${sess.blockReason || ""}|${act.kind}|${act.why}|${handoffs.join(",")}|${m.handingOff ? 1 : 0}`;
      if (live.dataset.sig === sig) return;
      live.dataset.sig = sig;
      live.innerHTML = `<span class="chat-live-dot chat-live-dot-warn"></span>Needs input — ${esc(sess.blockReason || "claude is waiting in the terminal")} · `;
      const b = document.createElement("button");
      b.type = "button"; b.className = `chat-block-act chat-block-${act.kind}${act.kind === "primary" ? " chat-open-primary" : ""}`; b.textContent = act.label;
      b.title = act.why || act.title; b.disabled = !!act.why;
      b.addEventListener("click", () => {
        // the session as it is NOW (the drawn one may be seconds old): its reason decides
        const cur = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
        if (!cur || cur.state !== "blocked" || (cur.dialog && cur.dialog.key)) { delete live.dataset.sig; drawLive(); return; }
        const now = chatBlockAction(cur, composer);
        if (now.kind !== act.kind || now.why) { delete live.dataset.sig; drawLive(); return; }
        if (now.kind === "primary") { if (typeof switchTab === "function") switchTab("terminal"); }
        else if (now.kind === "compact") { composer.runCompact(); delete live.dataset.sig; drawLive(); }
        else if (now.kind === "model") composer.openModel();
      });
      live.appendChild(b);
      for (const to of handoffs) {
        const hb = document.createElement("button");
        hb.type = "button"; hb.className = "chat-handoff-btn";
        hb.dataset.to = to;
        hb.textContent = `Continue in ${CHAT_HANDOFF_LABEL[to] || to}`;
        hb.disabled = Boolean(m.handingOff);
        hb.addEventListener("click", async () => {
          if (m.handingOff) return;
          m.handingOff = true; drawLive();
          try { await handOff(sessionId, to); } finally { m.handingOff = false; drawLive(); }
        });
        live.appendChild(hb);
      }
      return;
    }
    delete live.dataset.sig;
    live.className = "chat-live";
    const last = chatLastItem(m);
    let since = "";
    if (last && last.at) { const sec = Math.max(0, Math.round((Date.now() - Date.parse(last.at)) / 1000)); if (Number.isFinite(sec)) since = sec >= 60 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${sec}s`; }
    let act = "";
    if (last && last.kind === "assistant") {
      const tu = [...last.blocks].reverse().find((b) => b.type === "tool_use");
      if (tu) act = tu.result ? `${tu.name} ${tu.result.isError ? "✗" : "✓"}` : `running: ${tu.name} ${chatToolSummary(tu, sess)}`.trim();
    }
    live.innerHTML = `<span class="chat-live-dot"></span>Working${since ? ` · last activity ${esc(since)} ago` : ""}${act ? ` · <span class="chat-live-act">${esc(act)}</span>` : ""}`;
    live.title = "The pane is working. The time is the age of the last item the transcript holds, not the turn's length.";
  };
  const drawEmpty = () => {
    const empty = list.querySelector(".chat-empty");
    if (m.items.size) { if (empty) empty.remove(); return; }
    const be = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId)?.backend;
    const prog = { pi: "Pi", codex: "codex", cursor: "cursor-agent" }[be] || "claude";
    const text = m.reason === "no session" ? (be === "codex" ? "No conversation yet — codex's session is found after its first turn." : `No conversation yet — this agent is not running ${prog}, or ${prog} has not written its first turn.`) : m.reason === "no transcript yet" ? `No conversation yet — waiting for ${prog}'s first turn.` : m.reason === "transcript unreadable" ? "The transcript could not be read — retrying." : m.reason === "token" ? "Sign-in needed — the server rejected the token." : m.offline ? "Could not reach the server." : "Nothing in this conversation yet.";
    if (empty) empty.textContent = text; else list.insertAdjacentHTML("beforeend", `<div class="chat-empty">${esc(text)}</div>`);
  };

  // Returns false when the page was fetched with a cursor this conversation
  // does not honour (the picture was dropped): the caller refetches the tail.
  const applyPage = (data, fromCursor) => {
    if (data.conversationId !== m.conversationId || (m.generation !== null && data.generation !== m.generation) || (m.rev !== null && data.rev < m.rev)) {
      // The picture is dropped, never silently extended. A different
      // conversation (/clear, resume) starts at the bottom; a rebuild of the
      // SAME one (replaced file, server cache rebuilt from scratch) keeps the
      // reader's place to restore once the tail is back (finishRebuild) and
      // remembers the last ord so what arrived meanwhile is counted.
      const same = data.conversationId === m.conversationId && m.items.size > 0;
      // A drop from a cursor is followed by the tail's drop (the model is
      // blank by then): the pending rebuild carries over, never a new one.
      const rebuild = same ? { anchor: m.paused ? m.anchor : null, unseen: m.paused ? unseenCount() : 0, lastOrd: chatLastItem(m)?.ord ?? null } : (m.conversationId === null ? m.rebuild : null);
      const fresh = chatFreshModel(sessionId);
      Object.assign(m, fresh, { open: m.open, shut: m.shut, rebuild, outbox: m.outbox, outboxGone: m.outboxGone });
      list.innerHTML = "";
      if (fromCursor) return false;
    }
    // The cursor advances only as far as this page: a tick cut short resumes
    // from nextAfter, not from the server's head (items would be lost for good).
    m.conversationId = data.conversationId; m.generation = data.generation; m.rev = data.more ? data.nextAfter : data.rev;
    m.title = data.title; m.mode = data.mode; m.permissionMode = data.permissionMode; m.model = data.model || null; m.effort = data.effort || null;
    m.firstOrd = data.firstOrd; m.earlier = data.earlier === true; m.headCut = data.headCut === true; m.evicted = data.evicted || 0; m.skipped = data.skipped || 0; m.orphanResults = data.orphanResults || 0;
    m.readable = data.readable !== false; m.complete = data.complete !== false; m.reason = data.reason || null;
    // A poll from the cursor carries items the server changed, which may lie
    // ABOVE the window this view holds (a backfill for an earlier page merged
    // the rest of a split message into one never loaded here). Placing it would
    // leave a hole that "Load earlier" (before = the first held ord) skips over:
    // only items already held, or inside the window, are taken.
    const firstHeld = fromCursor ? chatFirstOrd(m) : null;
    const incoming = (data.items || []).filter((it) => firstHeld === null || it.ord >= firstHeld || m.items.has(it.id));
    const { added, grew, first, firstAdded, addedIds, changed } = chatApplyItems(m, list, incoming);
    if (firstAdded && m.newOrd == null && (awayCatchUp || !viewed())) m.newOrd = Number(firstAdded.dataset.ord);
    if (first || firstAdded) drawNew();
    if (m.rebuild) return true; // placed, not scrolled: finishRebuild decides
    // A change may fold what was counted (a turn ending): the pill is redrawn.
    if (m.paused) { m.unseen += grew; for (const id of addedIds) m.unseenIds.add(id); if (changed) { drawJump(); restoreAnchor(); } return true; }
    if (!first) return true; // an unchanged tick never moves the view
    toBottom(); // following: the latest stays on screen however much arrived
    return true;
  };
  // The tail of a rebuilt picture is in: put the reader back where they were,
  // loading earlier pages (bounded) until the anchored item is on screen; a
  // place that cannot be found goes to the bottom, following.
  const finishRebuild = async () => {
    const rb = m.rebuild; if (!rb) return;
    m.rebuild = null;
    if (rb.lastOrd !== null) { let n = 0; for (const it of m.items.values()) if (it.ord > rb.lastOrd && !chatHidden(it)) n++; rb.unseen += n; }
    if (!rb.anchor) { follow(); return; }
    m.paused = true; m.anchor = rb.anchor; m.unseen = rb.unseen;
    for (let pages = 0; pages < CHAT_PAGES_PER_TICK && !list.querySelector(`[data-id="${CSS.escape(rb.anchor.id)}"]`); pages++) {
      const first = chatFirstOrd(m);
      if (first === null || m.firstOrd === null || (first <= m.firstOrd && !m.earlier)) break;
      const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/conversation?before=${first}&limit=${CHAT_PAGE}`);
      if (!r.ok || !el.isConnected) break;
      const data = await r.json();
      if (data.generation !== m.generation || data.conversationId !== m.conversationId) break;
      m.firstOrd = data.firstOrd; m.earlier = data.earlier === true;
      if (!(data.items || []).length) break;
      chatApplyItems(m, list, data.items || []);
    }
    if (restoreAnchor()) drawJump(); else follow();
  };
  // One refresh at a time: a tick that outlasts the interval (pages of a long
  // catch-up) is not overlapped by the next, whose stale cursor would place
  // pages out of order and move m.rev backwards.
  let busy = false;
  const refresh = async () => {
    if (!el.isConnected) { stopChatPoll(el); return; }
    if (busy) return;
    busy = true;
    try { await refreshOnce(); } finally { busy = false; }
  };
  const refreshOnce = async () => {
    let pages = 0, after = m.rev;
    try {
      while (pages < CHAT_PAGES_PER_TICK) {
        const q = after === null ? `limit=${CHAT_PAGE}` : `after=${after}&limit=${CHAT_PAGE}`;
        const r = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/conversation?${q}`);
        if (!r.ok) { m.offline = r.status !== 401; if (r.status === 401) m.reason = "token"; break; }
        const data = await r.json();
        if (!el.isConnected) return;
        m.offline = false; if (m.reason === "token") m.reason = null;
        pages++;
        if (!data.conversationId) { m.reason = data.reason || null; m.conversationId = null; break; }
        // An empty-state answer (no transcript yet / unreadable with nothing cached) carries no
        // rev: never a page. The cursor stays, the poll goes on, and the first turn fills it in.
        // One for a different conversation (adopted / resumed / cleared to a session with no
        // transcript yet) drops the old picture first, as applyPage would.
        if (data.reason) {
          if (data.conversationId !== m.conversationId) {
            Object.assign(m, chatFreshModel(sessionId), { open: m.open, shut: m.shut, outbox: m.outbox, outboxGone: m.outboxGone, conversationId: data.conversationId });
            list.innerHTML = "";
          }
          m.reason = data.reason; if (m.items.size) m.readable = false; break;
        }
        if (!applyPage(data, after !== null)) { after = null; continue; } // dropped: refetch the tail
        // A tail page says `more` for the EARLIER items it could not hold
        // (nextAfter = rev): nothing to page forward from.
        after = data.more && data.nextAfter !== data.rev ? data.nextAfter : null;
        if (after === null) break;
      }
    } catch { m.offline = true; }
    if (!el.isConnected) return;
    if (m.rebuild && !m.offline && after === null) { try { await finishRebuild(); } catch {} }
    if (!el.isConnected) return;
    drawHeader(); drawLive(); drawEmpty(); drawTodos();
    awayCatchUp = false;
    // The running turn folds once the pane stops working.
    const sessNow = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
    if (m.items.size && !!(sessNow && sessNow.state === "working") !== !!m.turnWorking) {
      chatTurnFold(m, list); drawNew();
      if (m.paused) restoreAnchor(); else if (!m.rebuild && scroll.clientHeight && !atBottom()) toBottom();
    }
    schedSticky();
    // Prompts placed while the tab was hidden are measured once it is laid out.
    if (scroll.clientHeight && list.querySelector(".ci-bubble[data-unmeasured]")) { chatMeasureClamps(list); if (m.paused) restoreAnchor(); }
    if (loadT0 !== null) { const ms = performance.now() - loadT0; loadT0 = null; if (m.items.size && !m.offline && typeof perfRecord === "function") perfRecord("chatload", ms, { items: m.items.size }); } // the first refresh only: an empty conversation filled later is no load time
    try { dialogCard.tick(); } catch {}
    try { await composer.tick(); } catch {}
  };
  const composer = chatComposer(el, m, sessionId, { list });
  const dialogCard = chatDialogCard(el, sessionId, composer);
  const quoteBtn = chatQuoteButton(el, list, composer);
  chatTeardown.set(el, () => { quoteBtn.dispose(); dialogCard.dispose(); m.newOrd = null; if (stickyRaf) cancelAnimationFrame(stickyRaf); stick.disconnect(); window.removeEventListener("pointerup", onPointerUp); window.removeEventListener("pointercancel", onPointerUp); window.removeEventListener("blur", onBlur); window.removeEventListener("keydown", onKey, true); composer.flush(); composer.dispose(); if (chatActiveComposer === composer) chatActiveComposer = null; });
  // Draw what the model already holds (back from another tab) before the first
  // poll — at the reader's place when they had scrolled up, with the pill.
  if (m.items.size) {
    chatApplyItems(m, list, [...m.items.values()]);
    drawHeader(); drawLive(); drawTodos();
    if (m.paused && restoreAnchor()) drawJump(); else follow();
  }
  try { dialogCard.tick(); } catch {}
  refresh();
  chatPolls.set(el, setInterval(refresh, CHAT_POLL_MS));
  composer.focus();
}

// "Quote": selecting text in a reply or a prompt bubble shows one button by the
// selection; it puts the selected plain text into the composer as "> " lines
// (composer.quote — never sent). The button lives in the .chat root, outside
// the nodes the poll patches, and follows the document's selection.
function chatQuoteButton(el, list, composer) {
  const root = el.querySelector(".chat");
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "chat-quote"; btn.textContent = "❝ Quote"; btn.title = "Quote the selection in the composer"; btn.hidden = true;
  root.appendChild(btn);
  let text = "";
  // Only a selection wholly inside ONE reply text block or ONE prompt bubble
  // qualifies: one that reaches a tool card, a plan card, or a second message
  // has no single region holding it and offers nothing.
  const regionOf = (range) => {
    const c = range.commonAncestorContainer;
    const e = c && (c.nodeType === 1 ? c : c.parentElement);
    const reg = e && e.closest(".ci-md, .ci-bubble");
    if (!reg || !list.contains(reg) || reg.closest("details")) return null;
    const ci = reg.closest(".ci");
    if (!ci) return null;
    if (reg.classList.contains("ci-md") ? !ci.classList.contains("ci-assistant") : !ci.classList.contains("ci-user")) return null;
    return reg;
  };
  const hide = () => { btn.hidden = true; text = ""; };
  let raf = 0;
  const onSel = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; place(); }); }; // one placement per frame
  // scrolling the list or resizing moves the text under the button: hide it at
  // once, and place it again once the movement has been quiet for 250 ms (a
  // selection still held gets its button back where it now is)
  let settle = 0;
  const onMove = () => {
    if (!btn.hidden && document.activeElement !== btn) hide();
    clearTimeout(settle); settle = setTimeout(onSel, 250);
  };
  const place = () => {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { if (document.activeElement !== btn) hide(); return; }
    if (!regionOf(sel.getRangeAt(0))) { hide(); return; }
    const t = sel.toString();
    if (!t.trim()) { hide(); return; }
    text = t;
    const r = sel.getRangeAt(0).getBoundingClientRect(), box = root.getBoundingClientRect();
    btn.hidden = false;
    const top = Math.max(0, r.top - box.top - btn.offsetHeight - 6);
    const left = Math.min(Math.max(0, r.left - box.left), Math.max(0, box.width - btn.offsetWidth - 4));
    btn.style.top = `${top}px`; btn.style.left = `${left}px`;
  };
  btn.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection
  btn.addEventListener("click", () => {
    const t = text;
    hide();
    if (!t || !composer) return;
    try { document.getSelection().removeAllRanges(); } catch {}
    composer.quote(t);
  });
  btn.addEventListener("blur", () => { const sel = document.getSelection(); if (!sel || sel.isCollapsed) hide(); });
  document.addEventListener("selectionchange", onSel);
  list.addEventListener("scroll", onMove, { passive: true });
  const scroller = list.closest(".chat-scroll");
  if (scroller && scroller !== list) scroller.addEventListener("scroll", onMove, { passive: true });
  window.addEventListener("resize", onMove);
  return { dispose: () => {
    document.removeEventListener("selectionchange", onSel); list.removeEventListener("scroll", onMove);
    if (scroller && scroller !== list) scroller.removeEventListener("scroll", onMove);
    window.removeEventListener("resize", onMove); if (raf) cancelAnimationFrame(raf); clearTimeout(settle); btn.remove();
  } };
}
// The live line's one button for a block with no dialog on screen.
function chatBlockAction(sess, composer) {
  const reason = sess.blockReason || "", be = sess.backend;
  if (reason === "Context full" && !["cursor", "pi", "codex"].includes(be)) {
    return { kind: "compact", label: "Run /compact", title: "Sends /compact — it runs once claude is at its prompt", why: composer ? composer.compactBlock() : "" };
  }
  if (reason === "Usage limit" || reason === "Model unavailable") {
    return { kind: "model", label: "Choose another model", title: "Opens the model picker under the composer", why: composer ? composer.barBlock() : "" };
  }
  return { kind: "primary", label: "Open Primary", title: reason === "Login needed" ? "Sign in in the terminal" : "The dialog is in the terminal", why: "" };
}
function chatFirstOrd(m) { let f = null; for (const it of m.items.values()) if (f === null || it.ord < f) f = it.ord; return f; }
function chatLastItem(m) { let l = null; for (const it of m.items.values()) if (!l || it.ord > l.ord) l = it; return l; }

// Place items by ord; an item whose rev moved is patched in place (assistant
// messages block by block). Returns how many VISIBLE new items landed, how many
// existing messages grew a visible block (text / tool call), and the first
// node that is new or changed (where a multi-screen arrival starts).
// A queue line (a typed prompt's, a notice's) is hidden by the server once its
// record lands — unless the server evicted the line first: then no update for
// it ever comes. The record names the line it replaces (`hides`, item ids): the
// id is remembered (m.hidden, so a copy arriving later — a slow Load earlier —
// lands hidden) and a line the client already holds is hidden here. The record
// owns the hiding: a newer copy of it that no longer names the line (history
// read back paired the record with an earlier line) lets the line show again —
// the server sends the line itself with dup false.
function chatHiddenCopies(m, items) {
  const inPage = new Set(items.map((it) => it.id));
  const out = [];
  for (const it of items) {
    const prev = m.items.get(it.id);
    // An older copy than the one held (overlapping page and poll) changes nothing.
    if (prev && it.rev < prev.rev) continue;
    if (prev && Array.isArray(prev.hides)) {
      const now = Array.isArray(it.hides) ? it.hides : [];
      for (const id of prev.hides) {
        if (now.includes(id) || m.hidden.get(id) !== it.id) continue;
        m.hidden.delete(id);
        // A line hidden here (clientDup: the server's own copy said dup false)
        // shows again; a line the server marked dup stays as the server has it.
        const h = m.items.get(id);
        if (h && h.clientDup && !inPage.has(id)) {
          inPage.add(id);
          const { clientDup, ...rest } = h;
          out.push({ ...rest, dup: false, rev: (h.rev + Math.floor(h.rev) + 1) / 2 });
        }
      }
    }
    if (!Array.isArray(it.hides)) continue;
    for (const id of it.hides) {
      m.hidden.set(id, it.id);
      const h = m.items.get(id);
      if (!h || h.dup || inPage.has(id)) continue;
      inPage.add(id);
      // rev + 0.5 is a client-only marker (above the held copy, below the server's
      // own dup update); it never feeds the cursor, which comes from data.rev / nextAfter.
      out.push({ ...h, dup: true, clientDup: true, rev: h.rev + 0.5 });
    }
  }
  return out;
}
function chatApplyItems(m, list, items) {
  typeof perfMark === "function" && perfMark("chat items");
  let added = 0, grew = 0, first = null, firstAdded = null, changed = false;
  const addedIds = [];
  const sorted = items.concat(chatHiddenCopies(m, items)).sort((a, b) => a.ord - b.ord);
  for (let it of sorted) {
    const prev = m.items.get(it.id);
    // A copy older than the one held (a page fetched before the item changed) never replaces it.
    if (prev && it.rev < prev.rev) it = prev;
    if (!it.dup && m.hidden.has(it.id)) it = { ...it, dup: true, clientDup: true };
    const old = list.querySelector(`[data-id="${CSS.escape(it.id)}"]`);
    if (prev && old && prev.rev === it.rev) continue;
    m.items.set(it.id, it);
    changed = true;
    if (old) {
      const touched = chatPatchItem(m, old, it);
      if (prev && chatVisibleBlocks(it) > chatVisibleBlocks(prev)) grew++;
      if (touched && !first) first = touched;
      continue;
    }
    const node = chatItemEl(m, it);
    if (!chatHidden(it)) { added++; addedIds.push(it.id); if (!first) first = node; if (!firstAdded) firstAdded = node; }
    let before = null;
    for (const c of list.children) { if (c.dataset.ord !== undefined && Number(c.dataset.ord) > it.ord) { before = c; break; } }
    list.insertBefore(node, before);
  }
  if (changed) { chatFold(m, list); chatGroup(m, list); chatTurnFold(m, list); chatMeasureClamps(list); } // an unchanged tick leaves the fold rows alone (a click mid-press lands)
  return { added, grew, first, firstAdded, addedIds, changed };
}
// Whether a drawn item shows anything: not hidden, not behind a fold row, and
// for a message, some block not folded into its turn's row.
function chatNodeShown(n) {
  if (n.hidden || n.classList.contains("ci-tfolded") || n.classList.contains("ci-folded") || n.classList.contains("ci-grouptail")) return false;
  if (n.classList.contains("ci-turn-inrow") && !n.querySelector(":scope > :not(.ci-turn-txt)")) return false; // its line is on the fold row
  const blks = n.querySelectorAll(":scope > [data-blk]");
  return !blks.length || [...blks].some((b) => !b.classList.contains("ci-tfolded"));
}
// A turn shorter than this draws no duration line (noise on every reply).
const CHAT_TURN_SHOWN_MS = 30000;
// An auto turn (started by a background-task notification, not by a person)
// is "quiet" when it called no tool and said little — a heartbeat.
const CHAT_QUIET_TEXT = 600;
// Items drawn as nothing never count: a turn without a long duration, a queue
// dequeue, the second copy of a notification (claude records it twice: in its
// queue and as the prompt it became).
// A turn that changed files always draws (its files card); one whose only
// changes went through subagents draws its line unless CHAT_RULES.turnSubagents hides it.
function chatTurnFilesShown(it) {
  return !!it.files && !(chatTurnSubagentsOnly(it.files) && chatRule("turnSubagents") === "hidden");
}
function chatTurnSubagentsOnly(f) { return !(Array.isArray(f.list) && f.list.length); }
function chatHidden(it) {
  return (it.kind === "turn" && !(it.durationMs >= CHAT_TURN_SHOWN_MS) && !chatTurnFilesShown(it)) || (it.kind === "queue" && (it.op !== "enqueue" || it.dup)) || (it.kind === "notice" && it.dup);
}

// Fold pass over the drawn list: an auto turn (a notification that arrives
// between turns, and what claude did with it) is a segment; a quiet one is
// dimmed (.ci-auto), and in a run of two or more quiet segments in a row all
// but the latest are folded behind one "N earlier background updates" row.
// Runs are keyed by their first notice's id (m.foldOpen holds the open ones).
function chatFold(m, list) {
  if (!m.foldOpen) m.foldOpen = new Set();
  const nodes = new Map();
  for (const c of list.children) if (c.dataset.id !== undefined) nodes.set(c.dataset.id, c);
  const rows = new Map([...list.querySelectorAll(":scope > .chat-fold")].map((c) => [c.dataset.fold, c]));
  const sorted = [...m.items.values()].filter((it) => nodes.has(it.id)).sort((a, b) => a.ord - b.ord);
  const runs = []; let run = [], seg = null, inTurn = false;
  const closeSeg = () => {
    if (!seg) return;
    if (seg.quiet) run.push(seg); else endRun();
    seg = null;
  };
  const endRun = () => { if (run.length) runs.push(run); run = []; };
  // A notice that reports a failure, or an agent's final result, is news: its
  // segment is never quiet (never dimmed, never folded behind a heartbeat).
  // The words are read outside quotes: a task NAMED "wait until jobs finished" is not news.
  const news = (it) => {
    const s = (it.summary || "").replace(/"[^"]*"/g, '""');
    return /^(failed|error|killed|stopped|cancel)/i.test(it.status || "") || /\b(failed|killed|stopped)\b/i.test(s) || /^Agent\b.*\b(finished|completed)\s*$/i.test(s);
  };
  for (const it of sorted) {
    // Only a person's prompt starts a human turn; meta / summary / compact
    // break a run of background updates but leave the turn as it was.
    if (it.kind === "user" || it.kind === "command") { closeSeg(); endRun(); inTurn = true; continue; }
    if (it.kind === "summary" || it.kind === "compact" || it.kind === "meta") { closeSeg(); endRun(); continue; }
    // A notice queued during the previous turn becomes its own prompt after
    // it: its queue line (hidden once the record lands) stays where it was,
    // the record starts the segment.
    if (it.kind === "notice" && it.dup) { if (seg) seg.items.push(it); continue; }
    if (it.kind === "notice" && !inTurn) { closeSeg(); seg = { key: it.id, items: [it], quiet: !news(it), text: 0 }; inTurn = true; continue; }
    if (!seg) { if (it.kind === "turn" || (it.kind === "assistant" && it.stopReason === "end_turn")) inTurn = false; continue; }
    seg.items.push(it);
    if (it.kind === "notice" && news(it)) seg.quiet = false;
    if (it.kind === "system" && it.level === "error") seg.quiet = false;
    if (it.kind === "assistant") {
      if (it.error) seg.quiet = false;
      for (const b of it.blocks) {
        if (b.type === "tool_use") seg.quiet = false;
        else if (b.type === "text") seg.text += (b.text || "").length;
      }
      if (seg.text > CHAT_QUIET_TEXT) seg.quiet = false;
      if (it.stopReason === "end_turn") inTurn = false;
    } else if (it.kind === "turn") inTurn = false;
  }
  closeSeg(); endRun();
  const auto = new Set(), folded = new Set();
  for (const r of runs) for (const sg of r) for (const it of sg.items) auto.add(it.id);
  for (const r of runs) {
    if (r.length < 2) continue;
    // Open by any of its segments: "Load earlier" prepending to the run or a
    // new update appended to it keeps a fold the reader opened open.
    const key = r[0].key, keys = r.map((sg) => sg.key), open = keys.some((k) => m.foldOpen.has(k)), n = r.length - 1;
    if (!open) for (const sg of r.slice(0, -1)) for (const it of sg.items) folded.add(it.id);
    let ctl = keys.map((k) => rows.get(k)).find(Boolean);
    for (const k of keys) rows.delete(k);
    if (!ctl) {
      ctl = document.createElement("div");
      ctl.className = "chat-fold"; ctl.dataset.fold = key; ctl.setAttribute("role", "button"); ctl.tabIndex = 0;
      ctl.title = "Turns claude ran on its own when a background task reported, with no tool call and a short reply";
      const toggle = () => {
        m.handAt = Date.now();
        const ks = (ctl.dataset.keys || "").split(" ").filter(Boolean);
        if (ks.some((k) => m.foldOpen.has(k))) for (const k of ks) m.foldOpen.delete(k); else for (const k of ks) m.foldOpen.add(k);
        chatFold(m, list);
      };
      ctl.addEventListener("click", toggle);
      ctl.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    }
    ctl.dataset.fold = key; ctl.dataset.keys = keys.join(" ");
    ctl.textContent = open ? `▾ hide ${n} earlier background update${n === 1 ? "" : "s"}` : `▸ ${n} earlier background update${n === 1 ? "" : "s"}`;
    const at = nodes.get(r[0].items[0].id);
    if (ctl.nextElementSibling !== at) list.insertBefore(ctl, at);
  }
  for (const c of rows.values()) c.remove();
  for (const [id, node] of nodes) {
    node.classList.toggle("ci-auto", auto.has(id));
    node.classList.toggle("ci-folded", folded.has(id));
  }
}
// Group pass (CHAT_RULES.toolRun = "group"): a run of tool calls with nothing
// said between them — across assistant messages, thinking blocks inside the run
// count as part of it — becomes one summary row before its first card, the
// cards behind it (.ci-ingroup) until the row is opened. A run is broken by
// a text block, a visible item of any other kind, or an API-error message.
// Keyed by the run's tool ids (m.open "grp:<id>"): a run that grows, or gets
// earlier members from "Load earlier", stays open if the reader opened it.
const CHAT_TOOL_KIND = {
  Bash: "cmd", BashOutput: "cmd", KillShell: "cmd", Read: "read", NotebookRead: "read",
  Grep: "search", Glob: "search", LS: "search", WebSearch: "web", WebFetch: "web",
  Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit", Delete: "edit", Agent: "agent", Task: "agent",
  TodoWrite: "todo", AskUserQuestion: "ask",
};
// Calls drawn as a card of their own, never inside a run: the plan and the question.
const CHAT_TOOL_ALONE = new Set(["ExitPlanMode", "AskUserQuestion"]);
const CHAT_KIND_WORDS = {
  cmd: (n) => `ran ${n === 1 ? "a command" : `${n} commands`}`,
  read: (n) => `read ${n === 1 ? "a file" : `${n} files`}`,
  search: (n) => `searched ${n === 1 ? "once" : `${n} times`}`,
  web: (n) => `fetched ${n === 1 ? "a page" : `${n} pages`}`,
  edit: (n) => `edited ${n === 1 ? "a file" : `${n} files`}`,
  agent: (n) => `ran ${n === 1 ? "a subagent" : `${n} subagents`}`,
  todo: (n) => `updated the todo list${n === 1 ? "" : ` ${n} times`}`,
  ask: (n) => `asked ${n === 1 ? "a question" : `${n} questions`}`,
  other: (n) => `used ${n === 1 ? "a tool" : `${n} tools`}`,
};
// Line counts come from client/tool-lines.js (shared with the server's
// per-turn file list): one counter for every "+N −M" in the chat.
const chatToolLines = globalThis.hadronToolLines;
function chatGroupSummary(tools, sess) {
  const counts = new Map(), edited = new Set();
  let add = 0, del = 0, failed = 0;
  for (const b of tools) {
    const k = CHAT_TOOL_KIND[b.name] || "other", i = b.input || {};
    if (k === "edit") {
      edited.add(i.file_path || i.notebook_path || b.id);
      // Lines count once the edit landed: a failed or still pending edit changed nothing.
      const c = b.result && !b.result.isError ? chatToolLines.toolLineDelta(b.name, i) : null;
      if (c) { add += c.add; del += c.del; }
    } else counts.set(k, (counts.get(k) || 0) + 1);
    if (b.result && b.result.isError) failed++;
  }
  if (edited.size) counts.set("edit", edited.size);
  const order = ["cmd", "read", "search", "web", "edit", "agent", "todo", "ask", "other"];
  const words = order.filter((k) => counts.has(k)).map((k) => CHAT_KIND_WORDS[k](counts.get(k))).join(", ");
  // Calls finish out of order (parallel tool use): the run is pending while
  // ANY member has no result; "now" names the latest such call.
  const waiting = tools.filter((b) => !b.result), last = waiting[waiting.length - 1];
  return {
    text: words.charAt(0).toUpperCase() + words.slice(1),
    diff: add || del ? `+${add} −${del}` : "",
    failed,
    pending: !!last,
    now: last ? `${last.name} ${chatToolSummary(last, sess)}`.trim() : "",
  };
}
function chatGroup(m, list) {
  const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === m.sessionId);
  const on = chatRule("toolRun") === "group";
  // Every row by each tool id it covers: a run that merged with its neighbour
  // (a queue line between them went hidden) keeps one row, the other goes.
  const rowsAll = [...list.querySelectorAll(".ci-group")], rows = new Map();
  for (const r of rowsAll) for (const id of (r.dataset.ids || "").split(" ")) if (id && !rows.has(id)) rows.set(id, r);
  const used = new Set(), inGroup = new Set(), tails = new Set(), kids = new Set();
  const runs = [];
  if (on) {
    const nodes = new Map();
    for (const c of list.children) if (c.dataset.id !== undefined) nodes.set(c.dataset.id, c);
    const sorted = [...m.items.values()].filter((it) => nodes.has(it.id)).sort((a, b) => a.ord - b.ord);
    let run = null;
    const end = () => { if (run && run.tools.length >= 2) runs.push(run); run = null; };
    for (const it of sorted) {
      if (chatHidden(it) || nodes.get(it.id).hidden) continue;
      if (it.kind !== "assistant" || it.error) { end(); continue; }
      const div = nodes.get(it.id);
      it.blocks.forEach((b, i) => {
        const node = div.querySelector(`:scope > [data-blk="${i}"]`);
        if (b.type === "text") { if ((b.text || "").trim()) end(); return; }
        if (b.type === "thinking") { if (run && node) run.members.push(node); return; }
        if (b.type !== "tool_use" || !node) return;
        if (CHAT_TOOL_ALONE.has(b.name)) { end(); return; } // a plan / a question is a card of its own
        if (!run) run = { tools: [], members: [], items: new Set() };
        run.tools.push(b); run.members.push(node); run.items.add(div);
      });
    }
    end();
  }
  for (const run of runs) {
    const ids = run.tools.map((b) => b.id), key = ids[0];
    // Open when the reader opened the run. A run that forms around a card the
    // reader opened (a lone call, then the next call arrived) starts open, and
    // that is recorded as the run's own state: closing the card later does not
    // fold the run, and a run the reader closed stays closed (m.shut "grp:").
    let open = ids.some((id) => m.open.has(`grp:${id}`));
    if (!open && ids.some((id) => m.open.has(id)) && !ids.some((id) => m.shut.has(`grp:${id}`))) { m.open.add(`grp:${key}`); open = true; }
    let row = ids.map((id) => rows.get(id)).find((r) => r && !used.has(r));
    if (row) used.add(row);
    if (!row) {
      row = document.createElement("div");
      row.className = "ci-group"; row.setAttribute("role", "button"); row.tabIndex = 0;
      const toggle = () => {
        m.handAt = Date.now();
        const ks = (row.dataset.ids || "").split(" ").filter(Boolean);
        // The run's state only: the cards behind it keep theirs (open again, a
        // card opened before is still open, model and DOM alike).
        if (row.classList.contains("open")) { for (const id of ks) m.open.delete(`grp:${id}`); m.shut.add(`grp:${ks[0]}`); }
        else { for (const id of ks) m.shut.delete(`grp:${id}`); m.open.add(`grp:${ks[0]}`); }
        row.dataset.sig = ""; // repaint the caret/title
        chatGroup(m, list);
      };
      row.addEventListener("click", toggle);
      row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    }
    const sum = chatGroupSummary(run.tools, sess);
    row.dataset.grp = key; row.dataset.ids = ids.join(" ");
    row.classList.toggle("open", open);
    row.classList.toggle("err", sum.failed > 0);
    // Rewritten only when what it says changed (a long history's rows are left alone).
    const sig = JSON.stringify([sum, open, ids.length]);
    if (row.dataset.sig !== sig) { row.dataset.sig = sig; row.innerHTML = `<span class="ci-tool-st ci-tool-st-${sum.pending ? "pending" : sum.failed ? "err" : "ok"}">${sum.pending ? "" : sum.failed ? "✗" : "✓"}</span><span class="ci-group-txt">${esc(sum.text)}</span>${sum.diff ? `<span class="ci-group-diff">${esc(sum.diff)}</span>` : ""}${sum.failed ? `<span class="ci-group-fail">· ${sum.failed} failed</span>` : ""}${sum.now ? `<span class="ci-group-now">· ${esc(sum.now)}</span>` : ""}<span class="ci-tool-caret">▸</span>`;
    row.title = `${ids.length} tool calls — click to ${open ? "collapse" : "show each"}`; }
    const first = run.members[0];
    if (row.nextElementSibling !== first) first.parentNode.insertBefore(row, first);
    if (!open) for (const n of run.members) inGroup.add(n);
    else for (const n of run.members) kids.add(n); // an open run's cards: indented under its row
    // A message whose every drawn block sits in a collapsed run shows nothing of
    // its own (its timestamp folds with it), except the one carrying the row.
    if (!open) for (const div of run.items) if (div !== first.parentNode && ![...div.querySelectorAll(":scope > [data-blk]")].some((n) => !inGroup.has(n))) tails.add(div);
  }
  for (const r of rowsAll) if (!used.has(r)) r.remove();
  // Classes moved only where they change.
  for (const n of list.querySelectorAll(".ci-ingroup")) if (!inGroup.has(n)) n.classList.remove("ci-ingroup");
  for (const n of inGroup) n.classList.add("ci-ingroup");
  for (const n of list.querySelectorAll(".ci-grouptail")) if (!tails.has(n)) n.classList.remove("ci-grouptail");
  for (const n of tails) n.classList.add("ci-grouptail");
  for (const n of list.querySelectorAll(".ci-grpkid")) if (!kids.has(n)) n.classList.remove("ci-grpkid");
  for (const n of kids) n.classList.add("ci-grpkid");
}
// Turn fold (CHAT_RULES.turnFold = "fold"): a finished human turn folds its
// work before the final reply's last text block — tool calls, thinking, short
// interim lines — behind a row "Worked for 2m 14s · Ran 5 commands, edited 3
// files · +40 −12 · 1 failed"; the prompt and the final reply stay. A text block
// that matters (CHAT_RULES.turnProse "open": over CHAT_PROSE_CHARS, or holding a
// code block, table, list or heading) stays visible and splits the work: each
// stretch of work around it with a tool call gets its own row ("Worked for …"
// on the first). Never folded: the running turn (no end recorded, or the last
// turn while the pane works with no turn record yet), a turn with an API error,
// an error line, an abort (stopReason "aborted" / "error", a reply that is
// "Aborted" — Pi, codex) or claude's "[Request interrupted by user…" line in
// it, a plan (ExitPlanMode), a question (AskUserQuestion), a compaction, and
// work with no tool call. A turn that becomes foldable while the reader is
// scrolled up inside it, or while "Load earlier" brings the prompt of a turn
// the reader already had on screen, starts open (a hand choice: it stays so).
// Keyed by the prompt's id (m.open / m.shut "turn:<id>", "turn:<id>#k" for
// the k-th row), so the hand choice holds across polls and a density switch
// resets it.
const CHAT_PROSE_CHARS = 280;
const CHAT_PROSE_RE = /```|^\s*[-*+]\s|^\s*\d+[.)]\s|^#{1,6}\s|^\s*\|.*\|\s*$/m;
const CHAT_INTERRUPTED = "[Request interrupted by user";
function chatProse(b) {
  if (b.type !== "text" || chatRule("turnProse") !== "open") return false;
  const t = (b.text || "").trim();
  return t.length > CHAT_PROSE_CHARS || CHAT_PROSE_RE.test(t);
}
function chatInterrupted(it) { return it.kind === "user" && typeof it.text === "string" && it.text.startsWith(CHAT_INTERRUPTED); }
function chatTurnStarts(it) {
  if (it.kind === "command") return true;
  return it.kind === "user" && !chatInterrupted(it) && !(!it.images && chatEnvelope(it.text));
}
function chatTurns(m, nodes, working) {
  const sorted = [...m.items.values()].filter((it) => nodes.has(it.id)).sort((a, b) => a.ord - b.ord);
  const turns = []; let t = null;
  for (const it of sorted) {
    if (chatTurnStarts(it)) { if (t) turns.push(t); t = { prompt: it, items: [], ended: false, record: null }; continue; }
    // A background update after the turn ended is chatFold's segment; one that
    // lands mid-turn is part of the turn (chatFold reads it the same way).
    if (it.kind === "notice" && !it.dup && (!t || t.ended)) { if (t) turns.push(t); t = null; continue; }
    if (!t) continue;
    t.items.push(it);
    if (it.kind === "turn") { t.ended = true; t.record = it; }
    else if (it.kind === "assistant" && it.stopReason === "end_turn") t.ended = true;
  }
  if (t) turns.push(t);
  const out = [];
  turns.forEach((t, k) => {
    const last = k === turns.length - 1;
    const keep = t.items.some((it) => it.kind === "summary" || it.kind === "compact" || (it.kind === "system" && it.level === "error") || chatInterrupted(it)
      || (it.kind === "assistant" && (it.error || it.stopReason === "aborted" || it.stopReason === "error"
        || it.blocks.some((b) => b.type === "tool_use" && (b.name === "ExitPlanMode" || b.name === "AskUserQuestion")))));
    if (keep) return;
    const asst = t.items.filter((it) => it.kind === "assistant");
    const tail = asst.length ? asst[asst.length - 1].blocks.filter((b) => b.type === "tool_use" || (b.type === "text" && (b.text || "").trim())) : [];
    // A turn ended by the next prompt alone (a dialect with no end record) is
    // finished when its last message ends on text.
    const finished = (t.ended || (!last && tail.length && tail[tail.length - 1].type === "text")) && !(last && working && !t.record);
    if (!finished) return;
    let final = null, finalIdx = -1;
    for (let j = asst.length - 1; j >= 0 && !final; j--) {
      const bs = asst[j].blocks;
      for (let i = bs.length - 1; i >= 0; i--) if (bs[i].type === "text" && (bs[i].text || "").trim()) { final = asst[j]; finalIdx = i; break; }
    }
    if (!final || final.blocks[finalIdx].text.trim() === "Aborted") return;
    const before = t.items.slice(0, t.items.indexOf(final)).filter((it) => !chatHidden(it));
    let ms = t.record && Number.isFinite(t.record.durationMs) ? t.record.durationMs : null;
    const fromRecord = ms !== null;
    // A queued prompt splits claude's turn in two: the duration belongs to the
    // part that owns the turn record, the part before it gets none.
    const split = !t.ended && turns[k + 1] && turns[k + 1].record;
    if (ms === null && !split && t.prompt.at && final.at) { const d = Date.parse(final.at) - Date.parse(t.prompt.at); if (d >= 0) ms = d; }
    out.push({ key: `turn:${t.prompt.id}`, ids: t.items.map((it) => it.id), record: t.record, before, final, finalIdx, ms, fromRecord });
  });
  return out;
}
// The turn's work as fold units in drawn order: whole items, or the block
// nodes of a message that holds a visible prose block (and of the final one,
// up to its final text). `prose` units stay visible and split the work.
function chatTurnUnits(t, nodes) {
  const units = [];
  const blocks = (it, div, upto) => {
    for (const c of div.children) {
      if (c.classList.contains("chat-turnfold")) continue;
      if (c.dataset.blk === undefined) { units.push({ node: c, tools: [] }); continue; } // a run row, the timestamp
      const i = Number(c.dataset.blk), b = it.blocks[i];
      if (upto !== undefined && i >= upto) break;
      if (!b) continue;
      units.push({ node: c, tools: b.type === "tool_use" ? [b] : [], prose: chatProse(b) });
    }
  };
  for (const it of t.before) {
    const div = nodes.get(it.id);
    if (it.kind === "assistant" && it.blocks.some(chatProse)) blocks(it, div);
    else units.push({ node: div, tools: it.kind === "assistant" ? it.blocks.filter((b) => b.type === "tool_use") : [] });
  }
  blocks(t.final, nodes.get(t.final.id), t.finalIdx);
  return units;
}
function chatTurnFold(m, list) {
  const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === m.sessionId);
  m.turnWorking = !!(sess && sess.state === "working");
  if (!m.turnSeen) m.turnSeen = new Set();
  const rowsAll = [...list.querySelectorAll(".chat-turnfold")], rows = new Map(rowsAll.map((r) => [r.dataset.turn, r]));
  const used = new Set(), folded = new Set(), inRow = new Set();
  if (chatRule("turnFold") === "fold") {
    const nodes = new Map();
    for (const c of list.children) if (c.dataset.id !== undefined) nodes.set(c.dataset.id, c);
    for (const t of chatTurns(m, nodes, m.turnWorking)) {
      if (!nodes.get(t.final.id).querySelector(`:scope > [data-blk="${t.finalIdx}"]`)) continue;
      const segs = []; let cur = { nodes: [], tools: [] };
      for (const u of chatTurnUnits(t, nodes)) {
        if (u.prose) { segs.push(cur); cur = { nodes: [], tools: [] }; continue; }
        cur.nodes.push(u.node); cur.tools.push(...u.tools);
      }
      segs.push(cur);
      const work = segs.filter((sg) => sg.nodes.length && sg.tools.length);
      // Never fold away what a reader is on: scrolled up into this turn when it
      // ends, or holding its work before "Load earlier" brought its prompt.
      const guard = (m.paused && m.anchor && t.ids.includes(m.anchor.id)) || (m.heldBefore && t.ids.some((id) => m.heldBefore.has(id)));
      work.forEach((sg, k) => {
        const key = k ? `${t.key}#${k}` : t.key;
        if (!m.turnSeen.has(key)) { m.turnSeen.add(key); if (guard && !m.open.has(key) && !m.shut.has(key)) chatHandSet(m, key, true); }
        const open = chatIsOpen(m, key, "line");
        let row = rows.get(key);
        if (!row) {
          row = document.createElement("div");
          row.className = "chat-turnfold"; row.setAttribute("role", "button"); row.tabIndex = 0;
          const toggle = () => { m.handAt = Date.now(); chatHandSet(m, row.dataset.turn, !row.classList.contains("open")); chatTurnFold(m, list); };
          row.addEventListener("click", toggle);
          row.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
        }
        used.add(row);
        const sum = chatGroupSummary(sg.tools, sess);
        const head = k ? sum.text : `${t.ms !== null ? `Worked for ${chatDuration(t.ms)}` : "Worked"} · ${sum.text}`;
        row.dataset.turn = key;
        row.classList.toggle("open", open);
        row.classList.toggle("err", sum.failed > 0);
        const sig = JSON.stringify([head, sum.diff, sum.failed, open]);
        if (row.dataset.sig !== sig) {
          row.dataset.sig = sig;
          row.innerHTML = `<span class="ci-tool-st ci-tool-st-${sum.failed ? "err" : "ok"}">${sum.failed ? "✗" : "✓"}</span><span class="ci-group-txt">${esc(head)}</span>${sum.diff ? `<span class="ci-group-diff">· ${esc(sum.diff)}</span>` : ""}${sum.failed ? `<span class="ci-group-fail">· ${sum.failed} failed</span>` : ""}<span class="ci-tool-caret">▸</span>`;
          row.title = open ? "The work of this turn — click to fold it" : "The work of this turn is folded — click to show it";
        }
        const at = sg.nodes[0];
        if (row.nextElementSibling !== at) at.parentNode.insertBefore(row, at);
        if (!open) for (const n of sg.nodes) folded.add(n);
      });
      // The row says how long the turn took: the turn record's own line goes.
      if (work.length && t.fromRecord && t.record && nodes.get(t.record.id)) inRow.add(nodes.get(t.record.id));
    }
  }
  for (const r of rowsAll) if (!used.has(r)) r.remove();
  for (const n of list.querySelectorAll(".ci-tfolded")) if (!folded.has(n)) n.classList.remove("ci-tfolded");
  for (const n of folded) n.classList.add("ci-tfolded");
  for (const n of list.querySelectorAll(".ci-turn-inrow")) if (!inRow.has(n)) n.classList.remove("ci-turn-inrow");
  for (const n of inRow) n.classList.add("ci-turn-inrow");
}
// Every item drawn again under the current rules (the density switch).
function chatRedrawAll(m, list) {
  for (const c of [...list.children]) {
    if (c.dataset.id === undefined) continue;
    const it = m.items.get(c.dataset.id);
    if (it) c.replaceWith(chatItemEl(m, it));
  }
  chatFold(m, list);
  chatGroup(m, list);
  chatTurnFold(m, list);
  chatMeasureClamps(list);
}
function chatVisibleBlocks(it) { return it.kind === "assistant" ? it.blocks.filter((b) => b.type === "text" || b.type === "tool_use").length : 0; }
// Re-render an item whose rev moved. Assistant messages keep every block whose
// signature is unchanged (its node, selection, open state); other kinds are
// replaced whole. Returns the first new/changed node, or null.
function chatPatchItem(m, old, it) {
  if (it.kind !== "assistant") { const node = chatItemEl(m, it); old.replaceWith(node); return node; }
  old.dataset.rev = it.rev;
  return chatRenderAssistant(m, old, it);
}

function chatSetOpen(m, toolEl, open) {
  toolEl.classList.toggle("open", open);
  chatHandSet(m, toolEl.dataset.tool, open);
}

function chatItemEl(m, it) {
  const div = document.createElement("div");
  div.className = `ci ci-${it.kind}`;
  div.dataset.id = it.id; div.dataset.ord = it.ord; div.dataset.rev = it.rev;
  const when = it.at ? `<span class="ci-when" title="${esc(it.at)}">${esc(timeAgo(it.at) || "")}</span>` : "";
  const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === m.sessionId);
  switch (it.kind) {
    case "user":
      chatRenderUser(m, div, it, when);
      break;
    case "assistant":
      chatRenderAssistant(m, div, it);
      break;
    case "command":
      div.innerHTML = it.name === "!"
        ? `<div class="ci-line"><span class="ci-cmd">!</span> <code>${esc(it.args || "")}</code></div>${when}`
        : `<div class="ci-line"><span class="ci-cmd">/${esc(String(it.name || "").replace(/^\//, ""))}</span> ${esc(it.args || "")}</div>${when}`;
      break;
    case "output": {
      const t = (it.text || "").replace(/\s+$/, "");
      if (t.split("\n").length <= CHAT_INLINE_OUTPUT.lines && t.length <= CHAT_INLINE_OUTPUT.chars) { div.innerHTML = `<div class="ci-line ci-out-inline">${esc(t)}</div>`; break; }
      // Collapsed: its last lines, under "… +N lines" (the end is where the
      // result is); opened: all of it.
      const key = `${it.id}:out`, lines = t.split("\n"), tail = lines.slice(-CHAT_OUTPUT_TAIL).join("\n");
      const more = lines.length - CHAT_OUTPUT_TAIL;
      const head = more > 0 ? `… +${chatLines(more)}` : `command output`;
      div.innerHTML = `<details class="ci-out" data-key="${esc(key)}"${chatIsOpen(m, key, chatRule("output")) ? " open" : ""}><summary><span class="ci-out-hd">${esc(head)} <span class="ci-dim">· ${esc(chatCount(t))}</span></span><span class="ci-out-tail">${esc(tail)}</span></summary><pre>${esc(t)}${it.truncated ? "\n… (clipped)" : ""}</pre></details>`;
      div.firstElementChild.addEventListener("toggle", (e) => chatHandSet(m, key, e.target.open));
      break;
    }
    case "summary":
      div.innerHTML = `<details class="ci-boundary"><summary>— context compacted — summary <span class="ci-dim">${esc(chatCount(it.text))}</span></summary><div class="ci-md md-preview">${chatMarkdown(it.text || "")}</div></details>`;
      break;
    case "compact":
      div.innerHTML = `<div class="ci-boundary-line">— context compacted${it.trigger ? ` (${esc(it.trigger)})` : ""}${it.preTokens ? ` · ${esc(String(Math.round(it.preTokens / 1000)))}k tokens before` : ""} —</div>`;
      break;
    case "turn":
      if (chatHidden(it)) { div.hidden = true; break; }
      if (chatTurnFilesShown(it)) div.append(chatTurnFilesCard(m, it, sess));
      if (it.durationMs >= CHAT_TURN_SHOWN_MS) div.insertAdjacentHTML("beforeend", `<div class="ci-turn-txt">turn · ${esc(chatDuration(it.durationMs))}</div>`);
      break;
    case "notice": {
      // A background task reporting back (claude's <task-notification>): one
      // line — what it said, how long it ran — the raw envelope behind it.
      if (it.dup) { div.hidden = true; break; }
      const st = (it.status || "").toLowerCase(), sum = it.summary || "background task update";
      const glyph = /waiting/i.test(sum) ? "⏳" : /^(completed|done|success)/.test(st) ? "✓" : /^(failed|error)/.test(st) ? "✗" : /^(killed|stopped|cancel)/.test(st) ? "■" : "•";
      const meta = [it.durationMs ? chatDuration(it.durationMs) : null, it.toolUses ? `${it.toolUses} tool${it.toolUses === 1 ? "" : "s"}` : null].filter(Boolean).join(" · ");
      div.innerHTML = `<details class="ci-nt" title="task notification"><summary><span class="ci-nt-g">${glyph}</span> ${esc(sum)}${meta ? ` <span class="ci-dim">· ${esc(meta)}</span>` : ""}</summary><pre>${esc(chatEnvelopeBody(it.text || ""))}${it.truncated ? "\n… (clipped)" : ""}</pre></details>${when}`;
      break;
    }
    case "queue":
      // claude's OWN message queue as the transcript recorded it (historical) —
      // not Hadron's outbox, which G3 draws in the composer.
      div.innerHTML = it.op === "enqueue" ? `<div class="ci-line ci-queue" title="Recorded by claude's own message queue (historical, already consumed)">claude queue · ${esc(it.text || "")}</div>` : "";
      if (chatHidden(it)) div.hidden = true;
      break;
    case "system":
      div.innerHTML = `<div class="ci-line ci-sys${it.level === "error" ? " ci-sys-error" : ""}">${esc(it.text || it.subtype || "")}</div>`;
      break;
    case "meta": {
      const env = chatEnvelope(it.text || "");
      if (env) { chatRenderEnvelope(m, div, it, env, when); break; }
      div.innerHTML = `<div class="ci-line ci-sys">${esc(it.text || "")}</div>`;
      break;
    }
    default:
      div.innerHTML = `<div class="ci-line ci-sys">${esc(it.kind)}</div>`;
  }
  return div;
}

// A `hadron message` from another agent carries the CLI's attribution line
// "[hadron message from NAME (id)]" first; the id is never drawn.
const CHAT_AGENT_MSG_RE = /^\[hadron message from (.+?) \([^()\n]*\)\]\n?/;
function chatAgentMessage(text) {
  const mm = CHAT_AGENT_MSG_RE.exec(text || "");
  return mm ? { from: mm[1], body: text.slice(mm[0].length) } : null;
}
function chatLines(n) { return `${n} line${n === 1 ? "" : "s"}`; }
// Text claude's harness wraps in an XML-ish tag (<system-reminder>,
// <task-notification>, a hook's output …) is drawn as one dim line naming the
// kind, its body behind a click — the tags themselves never reach the screen.
const CHAT_ENVELOPE_KINDS = new Set(["system-reminder", "task-notification", "user-prompt-submit-hook", "local-command-caveat", "command-message", "session-start-hook", "post-tool-use-hook", "pre-tool-use-hook", "stop-hook", "hook-output", "background-task", "agent-notification"]);
const CHAT_ENVELOPE_RE = /^\s*<([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>\s*$/;
function chatEnvelope(text) {
  const mm = CHAT_ENVELOPE_RE.exec(text || "");
  if (!mm || (!CHAT_ENVELOPE_KINDS.has(mm[1]) && !/-(?:reminder|notification|hook|caveat)$/.test(mm[1]))) return null;
  return { kind: mm[1].replace(/-/g, " "), body: chatEnvelopeBody(mm[2]) };
}
// An envelope's body as plain lines: <field>value</field> → "field: value",
// any other tag dropped, entities decoded by esc()'s caller (text only).
function chatEnvelopeBody(text) {
  let t = String(text || "");
  const outer = CHAT_ENVELOPE_RE.exec(t);
  if (outer) t = outer[2];
  t = t.replace(/<([a-z][\w-]*)(?:\s[^>]*)?>([^<\n]*)<\/\1>/gi, (_, k, v) => `${k.replace(/[-_]/g, " ")}: ${v.trim()}`);
  t = t.replace(/<\/?[a-z][\w-]*(?:\s[^>]*)?\/?>/gi, "");
  t = t.replace(/&(quot|amp|lt|gt|#39|apos);/g, (_, e) => ({ quot: '"', amp: "&", lt: "<", gt: ">", "#39": "'", apos: "'" })[e]);
  return t.replace(/\n{3,}/g, "\n\n").trim();
}
function chatRenderEnvelope(m, div, it, env, when) {
  const key = `${it.id}:env`, first = (env.body.split("\n").find((l) => l.trim()) || "").trim();
  div.classList.add("ci-env");
  div.innerHTML = `<details class="ci-nt" data-key="${esc(key)}"${m.open.has(key) ? " open" : ""}><summary><span class="ci-nt-g">⟨⟩</span> ${esc(env.kind)}${first ? ` <span class="ci-dim">· ${esc(first.length > 100 ? `${first.slice(0, 100)}…` : first)}</span>` : ""}</summary><pre>${esc(env.body || "(empty)")}</pre></details>${when}`;
  div.firstElementChild.addEventListener("toggle", (e) => chatHandSet(m, key, e.target.open));
}
// The operator's prompt (a bubble, clamped when long — CHAT_RULES.longPrompt)
// or another agent's message (a line `✉ from X · first line · N lines` —
// CHAT_RULES.agentMessage). Open states are hand choices keyed by the item id.
function chatRenderUser(m, div, it, when) {
  const tail = `${it.truncated ? `<span class="ci-trunc">… (clipped)</span>` : ""}${it.images ? `<span class="ci-chip">🖼 ${it.images} image${it.images === 1 ? "" : "s"}</span>` : ""}`;
  const agent = chatAgentMessage(it.text);
  if (agent) {
    const body = agent.body.replace(/\s+$/, ""), lines = body.split("\n"), key = `${it.id}:msg`;
    div.classList.add("ci-agentmsg");
    if (lines.length < CHAT_AGENT_MSG_SHORT) {
      div.innerHTML = `<div class="ci-amsg"><div class="ci-amsg-from">✉ from ${esc(agent.from)}</div><div class="ci-amsg-body">${esc(body)}${tail}</div></div>${when}`;
      return;
    }
    const first = (lines.find((l) => l.trim()) || "").trim();
    const head = first.length > 80 ? `${first.slice(0, 80)}…` : first;
    div.innerHTML = `<details class="ci-amsg" data-key="${esc(key)}"${chatIsOpen(m, key, chatRule("agentMessage")) ? " open" : ""}><summary><span class="ci-amsg-from">✉ from ${esc(agent.from)}</span> · <span class="ci-amsg-head">${esc(head)}</span> <span class="ci-dim">· ${chatLines(lines.length)}</span></summary><div class="ci-amsg-body">${esc(body)}${tail}</div></details>${when}`;
    div.firstElementChild.addEventListener("toggle", (e) => chatHandSet(m, key, e.target.open));
    return;
  }
  const env = !it.images && chatEnvelope(it.text);
  if (env) { chatRenderEnvelope(m, div, it, env, when); return; }
  const text = it.text || "", lines = text.split("\n"), key = `${it.id}:full`;
  // Folded by its DRAWN height (CSS max-height = CHAT_CLAMP_LINES lines):
  // chatMeasureClamps unfolds a prompt that turns out to fit once laid out.
  const maybeLong = lines.length > CHAT_CLAMP_LINES || text.length > CHAT_CLAMP_MIN_CHARS;
  const rule = chatRule("longPrompt");
  if (!maybeLong || chatIsOpen(m, key, rule === "clamp" ? "line" : rule)) {
    div.innerHTML = maybeLong
      ? `<div class="ci-bubble" data-unmeasured="1"><div class="ci-full-txt">${esc(text)}</div>${tail}<span class="ci-clamp-btn" role="button" tabindex="0">Show less</span></div>${when}`
      : `<div class="ci-bubble">${esc(text)}${tail}</div>${when}`;
  } else {
    const what = lines.length > 1 ? `${chatLines(lines.length)}, ${chatCount(text)}` : chatCount(text);
    div.innerHTML = `<div class="ci-bubble ci-clamped" data-unmeasured="1"><div class="ci-clamp-txt">${esc(text)}<span class="ci-clamp-fade"></span></div>${tail}<span class="ci-clamp-btn" role="button" tabindex="0">Show all · ${esc(what)}</span></div>${when}`;
  }
  const btn = div.querySelector(".ci-clamp-btn");
  if (btn) {
    const toggle = () => { chatHandSet(m, key, !chatIsOpen(m, key, rule === "clamp" ? "line" : rule)); m.handAt = Date.now(); const node = chatItemEl(m, it); div.replaceWith(node); if (node.parentNode) chatMeasureClamps(node.parentNode); };
    btn.addEventListener("click", toggle);
    btn.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
  }
}

// A prompt folded (or offered "Show less") by text length alone is measured
// once it is laid out: one that fits CHAT_CLAMP_LINES drawn lines is shown
// whole with no button. A node not laid out yet (a hidden tab) waits for a
// later call — every page applied and every redraw calls this.
function chatMeasureClamps(list) {
  for (const b of list.querySelectorAll(".ci-bubble[data-unmeasured]")) {
    const txt = b.querySelector(".ci-clamp-txt, .ci-full-txt");
    if (!txt || !txt.clientHeight) continue;
    delete b.dataset.unmeasured;
    const lh = parseFloat(getComputedStyle(txt).lineHeight) || 21;
    const fits = b.classList.contains("ci-clamped") ? txt.scrollHeight <= txt.clientHeight + 2 : txt.scrollHeight <= lh * CHAT_CLAMP_LINES + 2;
    if (!fits) continue;
    b.classList.remove("ci-clamped");
    b.querySelector(".ci-clamp-fade")?.remove();
    b.querySelector(".ci-clamp-btn")?.remove();
  }
}

// Draw an assistant message into `div`, block by block. Each block node carries
// data-sig (its content's signature): a node whose sig is unchanged is left
// alone; a changed one is replaced; new blocks are appended. The timestamp and
// the "more blocks" note are redrawn. Returns the first node new or changed.
function chatRenderAssistant(m, div, it) {
  const sess = (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === m.sessionId);
  div.classList.toggle("ci-error", !!it.error);
  let first = null;
  // Nodes are looked up by their block index, never by position: a block that
  // renders nothing (an empty thinking block) has no node, so a positional
  // list would be off by one from there on and every later block would be
  // torn down and recreated on each patch.
  const olds = [...div.querySelectorAll(":scope > [data-blk]")];
  const byIdx = new Map(olds.map((n) => [Number(n.dataset.blk), n]));
  it.blocks.forEach((b, i) => {
    const { sig, html } = chatBlockDesc(m, b, it, i, sess);
    const old = byIdx.get(i);
    if (old && old.dataset.sig === sig) return;
    if (!html) { if (old) old.remove(); return; }
    const node = chatBlockNode(m, html, i, sig);
    if (old) old.replaceWith(node); else {
      const anchor = olds.find((n) => n.isConnected && Number(n.dataset.blk) > i) || div.querySelector(":scope > .ci-more, :scope > .ci-when");
      div.insertBefore(node, anchor || null);
    }
    if (!first) first = node;
  });
  for (const n of olds) if (Number(n.dataset.blk) >= it.blocks.length) n.remove();
  div.querySelectorAll(":scope > .ci-more, :scope > .ci-when").forEach((n) => n.remove());
  if (it.blocksTruncated) div.insertAdjacentHTML("beforeend", `<div class="ci-trunc ci-more">… more blocks not shown</div>`);
  if (it.at) div.insertAdjacentHTML("beforeend", `<span class="ci-when" title="${esc(it.at)}">${esc(timeAgo(it.at) || "")}</span>`);
  return first;
}
function chatBlockDesc(m, b, it, i, sess) {
  if (b.type === "thinking") {
    const rule = chatRule("thinking");
    if (!b.text || rule === "hidden") return { sig: "t:0", html: "" };
    const key = `${it.id}:think:${i}`;
    return { sig: `t:${chatSig(b.text)}`, html: `<details class="ci-think" data-think="${esc(key)}"${chatIsOpen(m, key, rule) ? " open" : ""}><summary>Thinking <span class="ci-dim">${esc(chatCount(b.text))}</span></summary><div class="ci-think-body">${esc(b.text)}</div></details>` };
  }
  if (b.type === "text") return { sig: `x:${chatSig(b.text || "")}${b.truncated ? ":T" : ""}`, html: `<div class="ci-md md-preview">${chatMarkdown(b.text || "")}${b.truncated ? `<div class="ci-trunc">… (clipped)</div>` : ""}</div>` };
  if (b.type === "tool_use") return { sig: `u:${b.id}:${b.result ? `${b.result.isError ? "e" : "o"}${chatSig(b.result.text || "")}${b.result.truncated ? "T" : ""}` : "-"}${b.inputTruncated ? ":I" : ""}`, html: chatToolHtml(m, b, it, sess) };
  return { sig: `?:${b.type}`, html: "" };
}
function chatBlockNode(m, html, i, sig) {
  const wrap = document.createElement("div");
  wrap.innerHTML = html;
  const node = wrap.firstElementChild;
  node.dataset.blk = i; node.dataset.sig = sig;
  if (node.classList.contains("ci-tool")) {
    node.querySelector(".ci-tool-hd").addEventListener("click", (e) => { if (e.target.closest("a,[data-open-path]")) return; chatSetOpen(m, node, !node.classList.contains("open")); });
    node.querySelectorAll("[data-open-path]").forEach((a) => a.addEventListener("click", (e) => { e.stopPropagation(); if (typeof switchTab === "function") switchTab(`file:${a.dataset.openPath}`); }));
    chatDecorateCode(node); // the plan's code blocks
  } else if (node.classList.contains("ci-think")) {
    node.addEventListener("toggle", () => chatHandSet(m, node.dataset.think, node.open));
  } else chatDecorateCode(node);
  return node;
}
// Content signature: length + a 32-bit FNV-1a over the text (cheap, only computed for an item whose rev moved).
function chatSig(text) { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); } return `${text.length}.${(h >>> 0).toString(36)}`; }

function chatCount(text) { const n = (text || "").length; return n >= 1000 ? `${(n / 1000).toFixed(1)}k chars` : `${n} chars`; }
function chatDuration(ms) { const s = Math.round(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; }
function chatMarkdown(text) {
  const plain = () => `<pre class="md-plain">${esc(text)}</pre>`;
  try { return typeof mdRender === "function" ? mdRender(text) : plain(); } catch { return plain(); }
}

// The "files changed" card at the end of a finished turn — `files` on the turn
// item, computed by the server (conversation.js turnFiles): {list [{path,
// status, add, del, from?, approx?}], total, truncated?, partial?, subagents?}.
// An empty list (only subagent calls) is one dim line instead of a card.
// Every value goes in through textContent.
function chatTurnFilesCard(m, it, sess) {
  const f = it.files, list = Array.isArray(f.list) ? f.list : [];
  const changes = document.createElement("span");
  changes.className = "ci-files-changes";
  changes.textContent = "⎇ Changes";
  changes.title = "Open the Changes view (git's picture of the agent's folder)";
  changes.hidden = m.git !== true;
  changes.addEventListener("click", () => { if (typeof switchTab === "function") switchTab("changes"); });
  chatGitProbe(m);
  if (!list.length) {
    // Only subagent calls changed anything: one dim line, no "Files changed" header.
    const line = document.createElement("div");
    line.className = "ci-files-sub ci-dim";
    const n = f.subagents || 0, txt = document.createElement("span");
    txt.textContent = `${n} subagent ${n === 1 ? "call" : "calls"} — files they wrote are not listed `;
    line.append(txt, changes);
    return line;
  }
  const card = document.createElement("div");
  card.className = "ci-files";
  const hd = document.createElement("div");
  hd.className = "ci-files-hd";
  const title = document.createElement("span");
  title.textContent = f.partial ? "Files changed in the loaded part of this turn" : "Files changed";
  const n = document.createElement("span");
  n.className = "ci-dim";
  n.textContent = ` · ${f.total || list.length}`;
  hd.append(title, n);
  if (f.partial) hd.title = "The turn started before the part of the conversation read so far — Load earlier completes the list";
  hd.append(changes);
  card.append(hd);
  const key = `${it.id}:files`, rule = chatRule("turnFiles");
  const all = chatIsOpen(m, key, rule === "clamp" ? "line" : rule);
  const long = list.length > CHAT_TURN_FILES_SHOWN;
  const shown = all || !long ? list : list.slice(0, CHAT_TURN_FILES_SHOWN);
  for (const r of shown) card.append(chatTurnFileRow(r, sess));
  if (long) {
    const more = document.createElement("div");
    more.className = "ci-files-more";
    more.setAttribute("role", "button");
    more.tabIndex = 0;
    more.textContent = all ? "Show less" : `and ${list.length - shown.length} more`;
    // A hand action: the tail-follow does not snap the reader down for it.
    const toggle = () => { chatHandSet(m, key, !all); m.handAt = Date.now(); card.replaceWith(chatTurnFilesCard(m, it, sess)); };
    more.addEventListener("click", toggle);
    more.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); } });
    card.append(more);
  }
  const notes = [];
  if (f.truncated && f.total > list.length) notes.push(`${f.total - list.length} more not listed`);
  if (f.subagents) notes.push(`${f.subagents} subagent ${f.subagents === 1 ? "call" : "calls"} — their writes are not listed`);
  if (notes.length) {
    const nt = document.createElement("div");
    nt.className = "ci-files-note ci-dim";
    nt.textContent = notes.join(" · ");
    card.append(nt);
  }
  return card;
}
const CHAT_FILE_STATUS = { edited: "edited", created: "created", deleted: "deleted", moved: "moved" };
// A path as written (Pi writes paths relative to its folder) → absolute, when
// it can be; a relative path climbing out with ".." stays unresolved.
function chatAbsPath(p, sess) {
  if (typeof p !== "string" || !p) return null;
  if (p.startsWith("/")) return p;
  if (!sess || !sess.cwd || p.split("/").includes("..")) return null;
  return sess.cwd.replace(/\/+$/, "") + "/" + p.replace(/^\.\//, "");
}
function chatTurnFileRow(r, sess) {
  const row = document.createElement("div");
  row.className = "ci-files-row";
  const st = document.createElement("span");
  st.className = `ci-files-st${r.status ? ` st-${CHAT_FILE_STATUS[r.status] || "x"}` : ""}`;
  st.textContent = CHAT_FILE_STATUS[r.status] || "";
  const abs = chatAbsPath(r.path, sess);
  const path = document.createElement("span");
  path.className = "ci-files-path";
  path.textContent = abs ? chatRelPath(abs, sess) : String(r.path || "");
  if (r.from) path.title = `moved from ${r.from}`;
  if (abs && r.status !== "deleted" && chatPathLinkable(abs, sess)) {
    path.classList.add("ci-link");
    path.dataset.openPath = abs;
    path.title = `Open ${abs}${r.from ? ` (moved from ${r.from})` : ""}`;
    path.addEventListener("click", () => { if (typeof switchTab === "function") switchTab(`file:${abs}`); });
  }
  const nums = document.createElement("span");
  nums.className = "ci-files-n";
  const add = Number(r.add) || 0, del = Number(r.del) || 0;
  if (add || del) {
    const a = document.createElement("span"); a.className = "ci-add"; a.textContent = `${r.approx ? "≈" : ""}+${add}`;
    const d = document.createElement("span"); d.className = "ci-del"; d.textContent = ` −${del}`;
    nums.append(a, d);
  }
  row.append(st, path, nums);
  return row;
}
// Whether the agent's folder is a git repo (the Changes view has something to
// show), asked when a card is built: a yes is kept for the chat model, a no or
// a failed request is asked again after CHAT_GIT_RETRY_MS (a later `git init`
// shows "⎇ Changes"), never more often.
const CHAT_GIT_RETRY_MS = 60000;
function chatGitProbe(m) {
  if (m.git === true || m.gitAsking || Date.now() - (m.gitAt || 0) < CHAT_GIT_RETRY_MS) return;
  m.gitAsking = true;
  m.gitAt = Date.now();
  fetch(`/api/sessions/${encodeURIComponent(m.sessionId)}/changes`).then((r) => (r.ok ? r.json() : null)).then((j) => {
    m.git = !!(j && j.root);
    if (m.git) document.querySelectorAll(".ci-files-changes").forEach((el) => { if (el.closest(`[data-chat-sid]`)?.dataset.chatSid === m.sessionId) el.hidden = false; });
  }).catch(() => { m.git = false; }).finally(() => { m.gitAsking = false; });
}

const CHAT_PATH_TOOLS = new Set(["Edit", "Write", "Read", "MultiEdit", "NotebookEdit", "Delete"]);
function chatRelPath(p, sess) {
  if (typeof p !== "string") return "";
  const cwd = sess && sess.cwd ? sess.cwd.replace(/\/+$/, "") + "/" : null;
  return cwd && p.startsWith(cwd) ? p.slice(cwd.length) : p;
}
// Offer a path as a link only inside the agent's cwd or the workspace: the
// server's jail decides anyway, but a Read of /etc/passwd should not look like
// a tab waiting to open.
function chatPathLinkable(p, sess) {
  const bases = [sess && sess.cwd, typeof wsRoot !== "undefined" ? wsRoot : null].filter((b) => typeof b === "string" && b).map((b) => b.replace(/\/+$/, "") + "/");
  return bases.some((b) => p.startsWith(b));
}
// claude writes a one-line `description` with every Bash call: the row says
// what the command is for, the command itself is in the tooltip and the card.
function chatBashLabel(i) { return typeof i.description === "string" ? i.description.trim().split("\n")[0].slice(0, 160) : ""; }
// A −/+ diff of one replacement (Edit, each edit of a MultiEdit). The spans
// are inline-block lines: a block span plus the "\n" in a pre-wrap <pre>
// would draw an empty line after every row.
function chatOldNewDiff(oldS, newS) {
  return `<pre class="ci-diff">${String(oldS).split("\n").map((l) => `<span class="ci-l-del">− ${esc(l)}</span>`).join("\n")}\n${String(newS || "").split("\n").map((l) => `<span class="ci-l-add">+ ${esc(l)}</span>`).join("\n")}</pre>`;
}
function chatToolSummary(b, sess) {
  const i = b.input || {};
  if (CHAT_PATH_TOOLS.has(b.name)) return chatRelPath(i.file_path || i.notebook_path || "", sess);
  if (b.name === "Bash") return chatBashLabel(i) || String(i.command || "").split("\n")[0].slice(0, 160);
  if (b.name === "Grep" || b.name === "Glob") return String(i.pattern || "").slice(0, 120);
  if (b.name === "Agent" || b.name === "Task") return String(i.description || "").slice(0, 120);
  if (b.name === "WebFetch" || b.name === "WebSearch") return String(i.url || i.query || "").slice(0, 120);
  if (b.name === "Skill") return String(i.skill || "").slice(0, 80);
  for (const v of Object.values(i)) if (typeof v === "string" && v.trim()) return v.split("\n")[0].slice(0, 120);
  return "";
}
// Structured cards: TodoWrite as a checklist, ExitPlanMode as the plan
// rendered, AskUserQuestion as the questions with their options and, once the
// result is in, the answers. The plan and the question start open.
const CHAT_TODO_GLYPH = { pending: "☐", in_progress: "◐", completed: "☑" };
function chatTodos(input) {
  const list = input && Array.isArray(input.todos) ? input.todos : [];
  return list.filter((t) => t && typeof t === "object" && typeof t.content === "string")
    .map((t) => ({ content: t.content, activeForm: typeof t.activeForm === "string" ? t.activeForm : "", status: CHAT_TODO_GLYPH[t.status] ? t.status : "pending" }));
}
function chatTodoListHtml(todos) {
  return `<ul class="ci-todo">${todos.map((t) => `<li class="ci-todo-${t.status}"><span class="ci-todo-gl">${CHAT_TODO_GLYPH[t.status]}</span><span class="ci-todo-txt">${esc(t.status === "in_progress" && t.activeForm ? t.activeForm : t.content)}</span></li>`).join("")}</ul>`;
}
// claude's AskUserQuestion result: `… "question"="answer", "question"="answer" …`.
function chatAnswers(text) {
  const out = new Map(), re = /"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g;
  let mt;
  while ((mt = re.exec(text || ""))) out.set(mt[1].replace(/\\(.)/g, "$1"), mt[2].replace(/\\(.)/g, "$1"));
  return out;
}
function chatQuestionHtml(b) {
  const qs = b.input && Array.isArray(b.input.questions) ? b.input.questions.filter((q) => q && typeof q === "object") : [];
  const answers = b.result && !b.result.isError ? chatAnswers(b.result.text) : new Map();
  return `<div class="ci-qs">${qs.map((q) => {
    const question = typeof q.question === "string" ? q.question : "";
    const ans = answers.get(question);
    const picked = ans === undefined ? new Set() : new Set(ans.split(/,\s*/));
    const opts = Array.isArray(q.options) ? q.options.filter((o) => o && typeof o === "object" && typeof o.label === "string") : [];
    const known = opts.some((o) => picked.has(o.label));
    return `<div class="ci-q">${q.header ? `<span class="ci-q-hd">${esc(String(q.header))}</span>` : ""}<div class="ci-q-text">${esc(question)}</div><ul class="ci-q-opts">${opts.map((o) => `<li class="${picked.has(o.label) ? "picked" : ""}"><span class="ci-q-gl">${picked.has(o.label) ? "●" : "○"}</span><span class="ci-q-lbl">${esc(o.label)}</span>${o.description ? `<span class="ci-q-desc">${esc(String(o.description))}</span>` : ""}</li>`).join("")}</ul>${ans !== undefined && !known ? `<div class="ci-q-ans">Answer: ${esc(ans)}</div>` : ""}</div>`;
  }).join("")}</div>`;
}
function chatToolHtml(m, b, it, sess) {
  const special = b.name === "ExitPlanMode" || b.name === "AskUserQuestion";
  const open = chatIsOpen(m, b.id, special ? "open" : chatRule("toolCard"));
  const path = CHAT_PATH_TOOLS.has(b.name) ? (b.input && (b.input.file_path || b.input.notebook_path)) : null;
  const summary = chatToolSummary(b, sess);
  const linkable = path && typeof path === "string" && path.startsWith("/") && chatPathLinkable(path, sess);
  const cmd = b.name === "Bash" && b.input && typeof b.input.command === "string" ? b.input.command : null;
  const sumTitle = cmd !== null ? ` title="${esc(cmd.length > 2000 ? `${cmd.slice(0, 2000)}…` : cmd)}"` : "";
  const sumHtml = linkable ? `<span class="ci-tool-sum" data-open-path="${esc(path)}" title="Open ${esc(path)}">${esc(summary)}</span>` : `<span class="ci-tool-sum"${sumTitle}>${esc(summary)}</span>`;
  let status, cls;
  if (b.result) { status = b.result.isError ? "✗" : "✓"; cls = b.result.isError ? "err" : "ok"; }
  else { status = ""; cls = "pending"; } // glyph from CSS: "…" while the pane works (.chat-working), "–" otherwise
  let body = "", name = b.name, sumText = summary, extra = "";
  if (b.name === "TodoWrite" && b.input && Array.isArray(b.input.todos)) {
    const todos = chatTodos(b.input);
    name = "Todos"; sumText = `${todos.filter((t) => t.status === "completed").length} of ${todos.length} done`;
    body += chatTodoListHtml(todos);
  } else if (b.name === "ExitPlanMode" && b.input && typeof b.input.plan === "string") {
    name = "Plan"; sumText = b.result ? (b.result.isError ? "not approved" : "approved") : "waiting for approval"; extra = " ci-plan";
    body += `<div class="ci-md md-preview ci-plan-body">${chatMarkdown(b.input.plan)}</div>`;
  } else if (b.name === "AskUserQuestion" && b.input && Array.isArray(b.input.questions)) {
    const n = b.input.questions.length;
    name = n === 1 ? "Question" : "Questions"; sumText = b.result ? (b.result.isError ? "not answered" : "answered") : "waiting for an answer"; extra = " ci-ask";
    body += chatQuestionHtml(b);
  } else if (b.name === "Edit" && b.input && typeof b.input.unified_diff === "string") {
    const cls = (l) => (l[0] === "+" ? "ci-l-add" : l[0] === "-" ? "ci-l-del" : l.startsWith("@@") ? "ci-dim" : "");
    if (b.input.move_path) body += `<div class="ci-dim">moved to ${esc(b.input.move_path)}</div>`;
    body += `<pre class="ci-diff">${b.input.unified_diff.replace(/\n$/, "").split("\n").map((l) => (cls(l) ? `<span class="${cls(l)}">${esc(l)}</span>` : esc(l))).join("\n")}</pre>`;
  } else if (b.name === "Delete") {
    // Said only once the result says it happened.
    if (b.result && !b.result.isError) body += `<div class="ci-dim ci-deleted">file deleted</div>`;
    else if (b.result) body += `<div class="ci-dim">not deleted</div>`;
  } else if (b.name === "Edit" && b.input && typeof b.input.old_string === "string") {
    body += chatOldNewDiff(b.input.old_string, b.input.new_string);
  } else if (b.name === "MultiEdit" && b.input && Array.isArray(b.input.edits)) {
    const edits = b.input.edits.filter((e) => e && typeof e === "object");
    edits.forEach((e, k) => {
      body += `<div class="ci-dim ci-medit-hd">edit ${k + 1} of ${edits.length}${e.replace_all ? " · every occurrence" : ""}</div>`;
      body += chatOldNewDiff(typeof e.old_string === "string" ? e.old_string : "", typeof e.new_string === "string" ? e.new_string : "");
    });
  } else if (b.name === "Write" && b.input && typeof b.input.content === "string") {
    body += `<pre class="ci-pre">${esc(b.input.content)}</pre>`;
  } else if (cmd !== null) {
    // The command is in the card unless the header already shows all of it.
    if (summary !== cmd) body += `<pre class="ci-pre ci-cmdline">${esc(cmd)}</pre>`;
  } else {
    let j = ""; try { j = JSON.stringify(b.input || {}, null, 2); } catch { j = String(b.input); }
    body += `<pre class="ci-pre">${esc(j)}</pre>`;
  }
  if (b.inputTruncated) body += `<div class="ci-trunc">… input clipped</div>`;
  if (b.result && (extra || name === "Todos") && !b.result.isError) {
    // The card itself says what came back.
  } else if (b.result) {
    const t = b.result.text || "";
    body += `<div class="ci-tool-res${b.result.isError ? " err" : ""}"><div class="ci-tool-res-hd">${b.result.isError ? "error" : "result"}${b.result.images ? ` · ${b.result.images} image${b.result.images === 1 ? "" : "s"}` : ""}</div>${t ? `<pre class="ci-pre">${esc(t)}</pre>` : `<div class="ci-dim">(empty)</div>`}${b.result.truncated ? `<div class="ci-trunc">… result clipped</div>` : ""}</div>`;
  } else body += `<div class="ci-dim ci-tool-nores">no result recorded</div>`;
  const hdSum = sumText === summary ? sumHtml : `<span class="ci-tool-sum">${esc(sumText)}</span>`;
  return `<div class="ci-tool${extra}${open ? " open" : ""}" data-tool="${esc(b.id)}"><div class="ci-tool-hd"><span class="ci-tool-st ci-tool-st-${cls}">${status}</span><span class="ci-tool-name">${esc(name)}</span>${hdSum}<span class="ci-tool-caret">▸</span></div><div class="ci-tool-body">${body}</div></div>`;
}

// Code blocks in assistant markdown get a sticky header: language + Copy.
// ▷ Run is offered only for a command every character of which is visible:
// printable ASCII, single spaces between words, and CJK letters / punctuation
// (Han, Hiragana, Katakana, Hangul without its blank fillers, CJK symbols
// U+3001-U+303E without the combining tone marks, fullwidth forms), no
// combining mark and no conjoining vowel / trailing jamo. No run of two spaces
// (a tail pushed off-screen), no leading space, no tab.
// CHAT_RUN_CHAR is server/shell-run.js RUN_CHAR character for character (the
// server checks the text again; test-shell-run.js fails when the two differ).
const CHAT_RUN_CHAR = "(?!\\p{M})(?![\\u115f\\u1160-\\u11ff\\u3164\\uffa0\\ud7b0-\\ud7ff])[\\x21-\\x7e\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u3001-\\u3029\\u3030-\\u303e\\uff01-\\uff5e]";
const CHAT_RUN_OK = new RegExp(`^!(?:${CHAT_RUN_CHAR})*(?: (?:${CHAT_RUN_CHAR})+)*$`, "u");
const CHAT_RUN_LINE = new RegExp(`^(?:(?:${CHAT_RUN_CHAR})+(?: (?:${CHAT_RUN_CHAR})+)*)?$`, "u");
const CHAT_RUN_MAX = 300; // a `!cmd` line for claude's bash mode
const CHAT_SHELL_RUN_MAX = 2000, CHAT_SHELL_RUN_LINES = 20; // server/shell-run.js limits
const CHAT_SHELL_LANGS = new Set(["bash", "sh", "zsh", "shell", "console"]);
function chatRunnable(text) {
  return text.length <= CHAT_RUN_MAX && text.length > 1 && CHAT_RUN_OK.test(text);
}
// What ▷ Run may do with a block: `shell` = the text typed into a run tab,
// `bang` = the `!cmd` line for claude's session (single line only); either may
// be null, both null → no Run. A single `!cmd` line (unlabelled or
// shell-language) runs as cmd; a shell-language block runs whole when every
// line passes the rule (≤ 20 lines, ≤ 2000 chars). A console prompt: when
// every line starts "$ " the prompts are dropped, when only some do the
// others are output — nothing is offered. A `!` anywhere, or a line starting
// with `^` (quick substitution), is history expansion in a shell: no shell Run
// (the server refuses it too); claude's bash mode has no history expansion, so
// the ▾ path keeps it.
function chatRunPlan(lang, raw) {
  const l = (lang || "").toLowerCase();
  if ((!l || CHAT_SHELL_LANGS.has(l)) && chatRunnable(raw)) {
    const cmd = raw.slice(1);
    return { shell: cmd.includes("!") || cmd.startsWith("$ ") || cmd.startsWith("^") ? null : cmd, bang: raw };
  }
  if (!CHAT_SHELL_LANGS.has(l) || !raw) return null;
  let lines = raw.split("\n");
  const prompted = lines.filter((x) => x.startsWith("$ ")).length, filled = lines.filter((x) => x).length;
  if (prompted && prompted < filled) return null;
  if (prompted) lines = lines.map((x) => x.slice(2));
  const text = lines.join("\n").trim();
  if (!text || text.length > CHAT_SHELL_RUN_MAX || lines.length > CHAT_SHELL_RUN_LINES || !text.split("\n").every((x) => CHAT_RUN_LINE.test(x))) return null;
  const single = !text.includes("\n");
  const bang = single && chatRunnable(`!${text}`) ? `!${text}` : null;
  const shell = text.includes("!") || text.split("\n").some((x) => x.startsWith("$ ") || x.startsWith("^")) ? null : text;
  return shell || bang ? { shell, bang } : null;
}
const chatSessOf = (sid) => (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sid);
// The `!` path is claude's bash mode: claude backends only.
const chatIsClaude = (s) => !!s && (s.handoffFrom === "claude" || (s.handoffFrom === undefined && !s.backend));
// The ▾ item's state right now: hidden (not claude), disabled with a reason
// (a dialog is up), queued (claude is mid-turn) or ready.
function chatBangState(s) {
  if (!chatIsClaude(s)) return { hidden: true };
  if (s.dialog || s.state === "blocked") return { disabled: `claude is waiting on ${s.dialog ? "a permission dialog" : s.blockReason || "a dialog"} — answer it first` };
  if (s.state === "working") return { queued: true };
  return {};
}
function chatDecorateCode(root) {
  root.querySelectorAll("pre").forEach((pre) => {
    if (!pre.closest(".ci-md")) return;
    if (pre.parentElement.classList.contains("ci-code") || pre.classList.contains("md-plain")) return;
    const code = pre.querySelector("code");
    const lang = code ? (code.className.match(MD_LANG_CLASS_RE) || [])[1] || "" : ""; // markdown.js
    const wrap = document.createElement("div");
    wrap.className = "ci-code";
    const hd = document.createElement("div");
    hd.className = "ci-code-hd";
    // ▷ Run types the block into a shell tab of the agent (cwd = the agent's)
    // and shows that tab — never into the agent's pane; it works for every
    // backend. ▾ → "Run in claude's session (!)" sends a single `!cmd` line
    // through the outbox after an inline confirm (claude's bash mode: the
    // output enters the conversation; it gives the command no input, so a
    // password prompt cannot be answered there).
    // mdSanitize rebuilds every <pre> as plain text, so the text drawn is the
    // text Copy and Run read; Run is offered only when the whole command is
    // visible (chatRunPlan) and its <pre> wraps, so no part sits off-screen.
    const raw = (code || pre).textContent.trim();
    // A plan's code is to read: Copy only.
    const plan = pre.closest(".ci-plan") ? null : chatRunPlan(lang, raw);
    if (plan) wrap.classList.add("ci-code-runnable");
    hd.innerHTML = `<span class="ci-code-lang">${esc(lang || "text")}</span><span class="ci-code-acts">${plan && plan.shell ? `<span class="ci-code-run" title="${esc(`Run in a shell tab: ${plan.shell}`)}">▷ Run</span>` : ""}${plan && plan.bang ? `<span class="ci-code-more" title="${plan.shell ? "More ways to run it" : "Run it in claude's session"}">▾</span>` : ""}<span class="ci-code-copy" title="Copy code">Copy</span></span>`;
    if (plan) chatWireRun(wrap, hd, plan);
    hd.querySelector(".ci-code-copy").addEventListener("click", async (e) => {
      // Without the trailing newline: pasted into a shell, it would run at once.
      const text = (code || pre).textContent.replace(/\n+$/, "");
      let ok = false;
      try { await copyTextToClipboard(text); ok = true; } catch {} // artifacts.js: execCommand fallback for plain http
      e.target.textContent = ok ? "Copied" : "Copy failed";
      setTimeout(() => { e.target.textContent = "Copy"; }, 1500);
    });
    pre.replaceWith(wrap);
    wrap.appendChild(hd);
    wrap.appendChild(pre);
  });
}
function chatWireRun(wrap, hd, plan) {
  const runBtn = hd.querySelector(".ci-code-run"), more = hd.querySelector(".ci-code-more");
  const compOf = () => chatComposerOf.get(wrap.closest(".chat"));
  const note = (text, ok = false) => {
    let n = wrap.querySelector(".ci-code-err");
    if (!text) { if (n) n.remove(); return; }
    if (!n) { n = document.createElement("div"); n.className = "ci-code-err"; hd.after(n); }
    n.classList.toggle("ci-code-ok", ok);
    n.textContent = text;
  };
  // One line runs at once and the note under the block names the tab and the
  // cwd it ran in — unless the tab is outside the agent's folder: then the
  // server asks to confirm (409 confirm) and the row names that cwd. Several
  // lines first ask the server (dryRun) which tab and cwd they would go to and
  // show them, with the whole text, in a confirm row; the run then sends what
  // the row showed and the server types only there. Changed since (409
  // changed) → the row comes back with the new facts.
  const confirmAt = (d) => chatConfirmRow(wrap, {
    label: `Run in ${d.shell}${d.created ? " (a new tab)" : ""} in`, cwd: d.cwd || "the agent's folder", text: plan.shell,
    go: (row) => { row.remove(); runNow(d.created ? { expectNew: true, cwd: d.cwd } : { shell: d.shell, cwd: d.cwd }); },
  });
  const askAgain = async () => {
    const comp = compOf();
    if (!comp) return;
    let d;
    try { d = await runInShellTab(comp.sessionId, plan.shell, { dryRun: true }); } catch { d = { error: "the server did not answer" }; }
    if (d.error) { note(`Not run — ${d.error}`); return; }
    confirmAt(d);
  };
  const runNow = async (opts = {}) => {
    const comp = compOf();
    if (!comp || runBtn.dataset.busy || typeof runInShellTab !== "function") return;
    note(null);
    runBtn.dataset.busy = "1";
    runBtn.classList.add("ci-code-running");
    runBtn.textContent = "◌ Run";
    let r;
    try { r = await runInShellTab(comp.sessionId, plan.shell, opts); } catch { r = { error: "could not open the shell tab" }; }
    delete runBtn.dataset.busy;
    runBtn.classList.remove("ci-code-running");
    runBtn.textContent = "▷ Run";
    if (r && r.confirm && r.shell && r.cwd) { confirmAt({ shell: r.shell, cwd: r.cwd, created: false }); return; }
    if (r && r.changed) { note(`Not run — ${r.error}`); askAgain(); return; }
    if (r && r.error) note(`Not run — ${r.error}`);
    else if (r) {
      note(`Typed into ${r.shell} · ${r.cwd || "the agent's folder"}`, true);
      runBtn.title = `Typed into ${r.shell} · ${r.cwd || "the agent's folder"} — the tab shows the result; click to type it again`;
    }
  };
  if (runBtn) runBtn.addEventListener("click", async () => {
    if (!plan.shell.includes("\n")) return runNow();
    const comp = compOf();
    if (!comp || runBtn.dataset.busy || typeof runInShellTab !== "function") return;
    note(null);
    askAgain();
  });
  if (!more) return;
  more.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = hd.querySelector(".ci-code-menu");
    if (open) { open.remove(); return; }
    const comp = compOf();
    const st = chatBangState(comp && chatSessOf(comp.sessionId));
    if (st.hidden) return;
    const menu = document.createElement("div");
    menu.className = "ci-code-menu";
    const item = document.createElement("div");
    item.className = `ci-code-menu-item${st.disabled ? " disabled" : ""}`;
    item.textContent = `Run in claude's session (!)${st.queued ? " — queued until the turn ends" : ""}`;
    item.title = st.disabled || `Types ${plan.bang} at claude's prompt — claude runs it in its bash mode and the output enters the conversation`;
    menu.appendChild(item);
    more.after(menu);
    const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener("pointerdown", close, true); } };
    document.addEventListener("pointerdown", close, true);
    item.addEventListener("click", () => {
      if (st.disabled) return;
      menu.remove(); document.removeEventListener("pointerdown", close, true);
      chatBangConfirm(wrap, plan.bang, compOf);
    });
  });
}
// The inline confirm row under a block: what will run (the exact line, or the
// whole multi-line text), where, and Run / Cancel. Enter runs, Esc cancels.
// go(row) runs it (and removes the row, or says why not).
function chatConfirmRow(wrap, { label, cwd, text, go }) {
  wrap.querySelector(".ci-code-confirm")?.remove();
  const row = document.createElement("div");
  const multi = text.includes("\n");
  row.className = `ci-code-confirm${multi ? " ci-cc-multi" : ""}`;
  row.innerHTML = `<div class="ci-cc-text"><span class="ci-cc-label"></span> <code class="ci-cc-cwd"></code>${multi ? `<pre class="ci-cc-cmd"></pre>` : `: <code class="ci-cc-cmd"></code>`}</div><div class="ci-cc-acts"><button class="ci-cc-run" title="Enter">Run</button><button class="ci-cc-cancel" title="Esc">Cancel</button></div>`;
  row.querySelector(".ci-cc-label").textContent = label;
  row.querySelector(".ci-cc-cmd").textContent = text;
  row.querySelector(".ci-cc-cwd").textContent = cwd;
  wrap.appendChild(row);
  const runB = row.querySelector(".ci-cc-run");
  const done = () => row.remove();
  runB.addEventListener("click", () => go(row));
  row.querySelector(".ci-cc-cancel").addEventListener("click", done);
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); go(row); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(); }
  });
  runB.focus();
  return row;
}
// Before a `!cmd` goes to claude's session: the exact line and the cwd claude
// runs it in.
function chatBangConfirm(wrap, bang, compOf) {
  const comp = compOf();
  const s = comp && chatSessOf(comp.sessionId);
  chatConfirmRow(wrap, {
    label: "Run in claude's session, in", cwd: (s && s.cwd) || "the agent's folder", text: bang,
    go: (row) => {
      const c = compOf(), now = c && chatSessOf(c.sessionId);
      const st = chatBangState(now);
      if (!c || st.hidden || st.disabled) { row.querySelector(".ci-cc-text").textContent = st.disabled ? `Not sent — ${st.disabled}` : "Not sent — this agent is not running claude"; row.querySelector(".ci-cc-run")?.remove(); return; }
      c.run(bang);
      row.remove();
    },
  });
}

// ── The composer: drafts, sending, the outbox ─────────────────────────────
// Drafts live in two places: localStorage (every keystroke, this device) and
// the agent record (PATCH /draft, debounced, every device). The server keeps a
// revision; a PATCH names the revision it last saw and is refused 409 when
// another device moved on — both versions are then offered, never merged.
// Sending hands the text to the outbox: POST /message with a request id (a
// retry can never paste twice), `when: auto` (queued on the record while the
// pane is working or blocked, delivered by the server once it is at its
// prompt). Rows under the composer follow the entry's state until claude
// records the turn (the user bubble appears) — or say honestly that it has
// not. An uncertain send (no answer from the server) is never resent on its own.
const CHAT_DRAFT_DEBOUNCE_MS = 500, CHAT_DRAFT_MAX_WAIT_MS = 3000, CHAT_DRAFT_RETRY_MS = 5000;
const CHAT_HANDED_TERMINAL_MS = 4000; // handed with no conversation to watch → the row goes after this
const CHAT_HANDED_WARN_MS = 20000; // handed, no user turn seen for this long → "Handed to claude, not in the conversation yet"
const CHAT_OUTBOX_GONE_MS = 10000; // a row removed here is ignored on the (3-s old) sessions list for this long
let chatActiveComposer = null;
const chatComposerOf = new WeakMap(); // .chat element → its composer (code blocks' ▷ Run)
function chatDeviceId() {
  try {
    let d = localStorage.getItem("hadron-device-id");
    if (!d || !/^[A-Za-z0-9._:-]{1,128}$/.test(d)) { d = `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; localStorage.setItem("hadron-device-id", d); }
    return d;
  } catch { return "d-mem"; }
}
function chatLocalDraft(sessionId) {
  try { const v = JSON.parse(localStorage.getItem(`hadron-draft-${sessionId}`) || "null"); return v && typeof v.text === "string" && Number.isInteger(v.revision) ? v : null; } catch { return null; }
}
function chatSaveLocalDraft(sessionId, d) {
  try { if (d) localStorage.setItem(`hadron-draft-${sessionId}`, JSON.stringify(d)); else localStorage.removeItem(`hadron-draft-${sessionId}`); } catch {}
}
// Every tab of a browser shares the device id and the saved draft (localStorage). What
// THIS tab last sent in a draft PATCH is kept per tab (sessionStorage — it survives a
// reload of the tab, not another tab): a 409 carrying this device's id is this tab's own
// write only when the stored text is that one; anything else is another tab's.
function chatTabWrote(sessionId) {
  try { const v = sessionStorage.getItem(`hadron-draft-wrote-${sessionId}`); return v === null ? null : JSON.parse(v); } catch { return null; }
}
function chatSetTabWrote(sessionId, text) {
  try { sessionStorage.setItem(`hadron-draft-wrote-${sessionId}`, JSON.stringify(String(text))); } catch {}
}
// The server's cap on a draft's text (server/conversation.js DRAFT_TEXT_MAX).
const CHAT_DRAFT_TEXT_MAX = 256 * 1024;
// An image upload finishing while no composer of this agent is on the page (the
// operator switched away): the path goes into the saved draft — the one the next
// composer opens with and syncs — never into a detached composer, whose input
// handler would save its stale text over newer typing.
function chatDraftReplace(sessionId, placeholder, replacement) {
  const d = chatLocalDraft(sessionId);
  if (!d || !d.text.includes(placeholder)) return; // removed meanwhile — don't fight it
  // `from` keeps the lineage: the `at` of every text this one came from by an upload swap, so
  // a PATCH of any of them may move it forward (sync()); another copy's typing may not.
  chatSaveLocalDraft(sessionId, { ...d, text: d.text.replace(placeholder, replacement), synced: false, from: [...(Array.isArray(d.from) ? d.from : []), d.at].slice(-20), at: Date.now() });
}
const chatRequestId = () => `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
// Has claude recorded this handed message as a user turn? Same text (a clipped
// bubble matches its prefix), recorded no earlier than the send.
// A message that IS a slash command: "/name" (letters, digits, - _ : .) then
// whitespace or the end — never a path like "/tmp/x is broken".
const CHAT_SLASH_RE = /^\/[A-Za-z][\w:.-]*(?:\s|$)/;
function chatCommandText(it) {
  if (it.name === "!") return `!${it.args || ""}`;
  return `/${String(it.name || "").replace(/^\//, "")}${it.args ? ` ${it.args}` : ""}`;
}
function chatObserved(m, row) {
  const t0 = Date.parse(row.at || "") - 5000;
  for (const it of m.items.values()) {
    if (Number.isFinite(t0) && it.at && Date.parse(it.at) < t0) continue;
    // A slash command is recorded as a command item, never a prompt.
    if (it.kind === "command" && row.text.startsWith("/")) {
      if (chatCommandText(it) === row.text.trim()) return true;
      // claude records an alias by its full name (/rc → /remote-control): the
      // first command recorded after the paste with the same arguments is it.
      const args = row.text.trim().replace(/^\S+\s*/, "");
      if (it.name !== "!" && (it.args || "") === args && row.handedAt && Date.parse(it.at || "") >= Date.parse(row.handedAt) - 1000) return true;
      continue;
    }
    // A `! command` (▷ Run) is recorded as bash input: name "!", the command trimmed.
    if (it.kind === "command" && row.text.startsWith("!")) { if (it.name === "!" && it.args === row.text.slice(1).trim()) return true; continue; }
    if (it.kind !== "user" || typeof it.text !== "string") continue;
    if (it.text === row.text || (it.truncated && row.text.startsWith(it.text)) || (row.truncated && it.text.startsWith(row.text))) return true;
  }
  return false;
}

// ── the dialog card (G4) ──
// The dialog claude is showing, parsed from the pane by the server (the
// command, the file, the choices — never generic 1/2/Esc buttons). Every
// answer carries the dialog's key: 409 means the dialog on screen is not the
// one that was read (another device answered, claude moved on) and the card
// repaints from the server's answer instead of guessing. After an answer the
// card says so until the pane stops being blocked or a NEW dialog appears.
function chatDialogCard(el, sessionId, composer) {
  const box = el.querySelector(".chat-dialog");
  const api = (path) => `/api/sessions/${encodeURIComponent(sessionId)}${path}`;
  const sess = () => (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
  let shownKey = null, shownSig = null, answered = null, busy = false, notice = "";
  let receipt = null; // { showing, label } — what THIS card answered, drawn as "Answered: <label>"
  // The showing keyboard focus was given to. Focus is kept across a redraw of THAT showing
  // only (the ❯ moved, a failed delivery); an answer sent or a new showing — another dialog,
  // or this one drawn again — drops it, so a further digit never answers a dialog it was not
  // meant for.
  let focusShowing = null, curShowing = null;
  const KIND = { permission: "Permission", plan: "Plan", question: "Question", select: "Choose" };
  const hide = () => { if (!box.hidden) { box.hidden = true; box.innerHTML = ""; box.className = "chat-dialog"; } shownKey = null; shownSig = null; busy = false; };
  // "answered" is this dialog's showing, not its key: the same dialog shown
  // again after the pane was idle (a retried tool) carries a fresh `at`
  const showing = (d) => `${d.key}@${d.at || ""}`;
  // what the card is drawn from: the showing, its answered state, the row the ❯
  // is on (it moves when the operator uses the terminal), a failed delivery
  const sigOf = (d, isAnswered) => `${showing(d)}|${isAnswered ? 1 : 0}|${(d.options || []).findIndex((o) => o.selected)}|${d.answerError || ""}`;
  const node = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const render = (d, state) => {
    shownKey = d.key; busy = false;
    const hadFocus = box.contains(document.activeElement) && !box.hidden;
    const keep = hadFocus && state !== "answered" && focusShowing === showing(d);
    curShowing = state === "answered" ? null : showing(d);
    focusShowing = keep ? curShowing : null;
    // dropped: a plain blur (focus goes nowhere — never into the composer, a selection there stays)
    if (hadFocus && !keep) { const a = document.activeElement; if (a && a !== document.body && typeof a.blur === "function") a.blur(); box.removeAttribute("tabindex"); }
    if (keep) setTimeout(() => { if (!box.hidden && !box.contains(document.activeElement) && (document.activeElement === document.body || !document.activeElement)) { box.tabIndex = -1; box.focus({ preventScroll: true }); } }, 0);
    box.innerHTML = ""; box.hidden = false; box.className = "chat-dialog";
    box.dataset.key = d.key; box.dataset.kind = d.kind; box.dataset.numbered = d.numbered ? "1" : "";
    // answered from this card: one line in its place until the pane moves on
    if (state === "answered" && receipt && receipt.showing === showing(d)) {
      box.classList.add("cd-answered");
      box.appendChild(node("div", "cd-status cd-receipt", `Answered: ${receipt.label}`));
      shownSig = sigOf(d, true);
      return;
    }
    const hdr = node("div", "cd-hdr");
    hdr.appendChild(node("span", "cd-kind", KIND[d.kind] || "Dialog"));
    hdr.appendChild(node("span", "cd-title", d.title || ""));
    const open = node("span", "cd-open", "Open Primary"); open.title = "See the dialog in the terminal";
    open.addEventListener("click", () => { if (typeof switchTab === "function") switchTab("terminal"); });
    hdr.appendChild(open);
    box.appendChild(hdr);
    const body = node("div", "cd-body");
    for (const sec of d.sections || []) {
      if (sec.code) { const pre = node("pre", "cd-code", sec.text); body.appendChild(pre); continue; }
      let text = sec.text;
      if (sec === d.sections[0] && d.title && text.startsWith(d.title)) text = text.slice(d.title.length).replace(/^\n+/, "");
      if (sec === d.sections[d.sections.length - 1] && d.question && text.endsWith(d.question)) text = text.slice(0, -d.question.length).replace(/\n+$/, "");
      if (text.trim()) body.appendChild(node("div", "cd-text", text));
    }
    if (d.truncated) body.appendChild(node("div", "cd-trunc", "… (clipped — the terminal has all of it)"));
    if (d.question) body.appendChild(node("div", "cd-q", d.question));
    box.appendChild(body);
    const opts = node("div", "cd-opts");
    const status = node("div", "cd-status");
    const done = state === "answered";
    const setBusy = (b) => { busy = b; box.classList.toggle("cd-busy", b); for (const el2 of box.querySelectorAll("button")) el2.disabled = b || done; };
    const answer = async (payload, label, what) => {
      if (busy || done) return;
      setBusy(true); notice = ""; status.textContent = `Sending ${label}…`;
      let r = null, j = {};
      try { r = await fetch(api("/dialog/answer"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, key: d.key }) }); j = await r.json().catch(() => ({})); } catch { r = null; }
      if (!el.isConnected) return;
      if (r && r.ok) { answered = showing(d); receipt = { showing: answered, label: what || label }; render(d, "answered"); return; }
      setBusy(false);
      if (!r) { status.textContent = "Not sent — the server could not be reached"; return; }
      notice = r.status === 409 ? (j.error || "the dialog changed") : `Not sent — ${j.error || `HTTP ${r.status}`}`;
      // the refusal carries the pane's current picture: draw that, not the stale card
      if (j.dialog && j.dialog.key) { render(j.dialog, j.dialog.answeredAt ? "answered" : null); return; }
      if (j.state && j.state !== "blocked") { hide(); return; }
      status.textContent = notice;
    };
    let textRow = null;
    const askText = (placeholder, submit) => {
      if (textRow) textRow.remove();
      textRow = node("div", "cd-textrow");
      const inp = node("input", "cd-input"); inp.type = "text"; inp.placeholder = placeholder; inp.maxLength = 500;
      const go = node("button", "cd-go", "Send");
      go.addEventListener("click", () => submit(inp.value.trim()));
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); submit(inp.value.trim()); } });
      textRow.appendChild(inp); textRow.appendChild(go);
      opts.after(textRow); inp.focus();
    };
    for (const o of d.options || []) {
      if (o.sepAbove) opts.appendChild(node("div", "cd-sep"));
      const b = node("button", `cd-opt${o.selected ? " cd-sel" : ""}`);
      b.dataset.n = String(o.n);
      b.appendChild(node("span", "cd-n", d.numbered ? `${o.n}` : "›"));
      const lab = node("span", "cd-lab", o.label);
      if (o.detail) lab.appendChild(node("span", "cd-detail", o.detail));
      b.appendChild(lab);
      const twoDigits = d.numbered && o.n > 9;
      b.title = twoDigits ? "A two-digit option is chosen in the terminal" : d.numbered ? `Types ${o.n} into the dialog` : "Moves the ❯ there (from where the terminal has it when you click) and presses Enter";
      if (twoDigits) b.disabled = true;
      if (o.disabled) { b.disabled = true; b.title = "Claude shows this option disabled — picking it does nothing"; }
      b.addEventListener("click", () => {
        if (o.text) askText("What should claude do? (optional — Send with nothing to just pick this)", (t) => answer({ action: "option", n: o.n, ...(t ? { text: t } : {}) }, `${o.n}`, t ? `${o.label} — ${t}` : o.label));
        else answer({ action: "option", n: o.n }, `${o.n}`, o.label);
      });
      opts.appendChild(b);
    }
    box.appendChild(opts);
    const foot = node("div", "cd-foot");
    if (d.amend) { const am = node("button", "cd-amend", "Amend…"); am.title = "Tab in the dialog: say what to do instead"; am.addEventListener("click", () => askText("Tell claude what to do instead", (t) => { if (t) answer({ action: "amend", text: t }, "the amendment", `amended — ${t}`); })); foot.appendChild(am); }
    if (d.cancel) { const c = node("button", "cd-cancel", "Cancel (Esc)"); c.title = "Escape in the dialog"; c.addEventListener("click", () => answer({ action: "cancel" }, "Escape", "Cancel")); foot.appendChild(c); }
    const keys = [d.numbered && (d.options || []).some((o) => o.n <= 9) ? "1-9 answer" : "", d.cancel ? "Esc cancel" : ""].filter(Boolean).join(" · ");
    if (keys) { const k = node("span", "cd-keys", keys); k.hidden = true; foot.appendChild(k); }
    foot.appendChild(status);
    box.appendChild(foot);
    keysHint();
    if (done) { status.textContent = "Answered · waiting for claude…"; box.classList.add("cd-answered"); for (const el2 of box.querySelectorAll("button")) el2.disabled = true; }
    else if (notice) status.textContent = notice;
    shownSig = sigOf(d, done);
  };
  const tick = () => {
    const s = sess();
    if (!s || s.state !== "blocked") { hide(); answered = null; receipt = null; return; }
    const d = s.dialog;
    if (!d || !d.key) {
      // blocked with no readable dialog: the live line hands over to the
      // terminal; after an answer the card stays as "waiting" until the pane moves on
      if (answered && box.classList.contains("cd-answered")) return;
      hide(); return;
    }
    const isAnswered = Boolean(d.answeredAt) || answered === showing(d);
    if (sigOf(d, isAnswered) === shownSig) return;
    if (busy && d.key === shownKey) return;
    if (d.answerError && !isAnswered) notice = `Not delivered — ${d.answerError}. Check the terminal before answering again`;
    render(d, isAnswered ? "answered" : null);
  };
  // Keys ONLY while keyboard focus is inside the card: a digit 1-9 picks that
  // numbered option (the same click: same POST, same key), Esc is Cancel. The
  // card never takes focus by itself — a click on its header or empty frame
  // (tabindex -1 set then) or Shift+Tab from the composer (its buttons come right
  // before it) puts focus there; a click on its text (the command, the question)
  // never does, and a selection inside the card turns the keys off (Esc there is
  // a reflex to clear it). A keystroke anywhere else — the composer, the
  // conversation, a menu — is never an answer. Not on auto-repeat, with a
  // modifier, while the IME composes, from the card's own text field, or on a
  // disabled option. Listened on the card, so every other Esc handler on the page
  // works as before.
  const keysHint = () => {
    const h = box.querySelector(".cd-keys");
    if (h) h.hidden = !(box.contains(document.activeElement) && !(document.activeElement && document.activeElement.classList.contains("cd-input")));
  };
  const onFocus = (e) => {
    if (e.type === "focusin") focusShowing = curShowing;
    setTimeout(() => { keysHint(); if (!box.contains(document.activeElement)) box.removeAttribute("tabindex"); }, 0);
  };
  const selInBox = () => { const s = getSelection(); return !!s && !s.isCollapsed && (box.contains(s.anchorNode) || box.contains(s.focusNode)); };
  const onKey = (e) => {
    if (box.hidden || busy || box.classList.contains("cd-answered")) return;
    if (e.repeat || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target;
    if (t && t.nodeType === 1 && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (selInBox()) return;
    if (/^[1-9]$/.test(e.key)) {
      if (box.dataset.numbered !== "1") return;
      const b = box.querySelector(`button.cd-opt[data-n="${e.key}"]`);
      if (!b) return;
      e.preventDefault(); e.stopPropagation();
      if (!b.disabled) b.click();
    } else if (e.key === "Escape") {
      const c = box.querySelector("button.cd-cancel");
      if (!c || c.disabled) return;
      e.preventDefault(); e.stopPropagation();
      c.click();
    }
  };
  // a click on the card's header or empty frame gives it focus (keys + hint); a click on its
  // text takes focus OUT of the card (the tabindex goes, so the browser focuses nothing)
  const onDown = (e) => {
    if (box.hidden || e.target.closest?.("button, input, a, textarea")) return;
    if (e.target.closest?.(".cd-body, .cd-status, .cd-receipt")) {
      box.removeAttribute("tabindex");
      if (box.contains(document.activeElement)) document.activeElement.blur();
      return;
    }
    box.tabIndex = -1; box.focus({ preventScroll: true });
  };
  box.addEventListener("keydown", onKey);
  box.addEventListener("focusin", onFocus);
  box.addEventListener("focusout", onFocus);
  box.addEventListener("pointerdown", onDown);
  return { tick, dispose: () => { box.removeEventListener("keydown", onKey); box.removeEventListener("focusin", onFocus); box.removeEventListener("focusout", onFocus); box.removeEventListener("pointerdown", onDown); } };
}

// The composer bar's pickers. Aliases are claude's own (/model sonnet|opus|haiku|fable,
// with "[1m]" for the 1M-context window); efforts are /effort's levels.
const CHAT_MODELS = [
  { alias: "fable", family: "fable", long: false, label: "Fable" },
  { alias: "fable[1m]", family: "fable", long: true, label: "Fable · 1M context" },
  { alias: "opus", family: "opus", long: false, label: "Opus" },
  { alias: "opus[1m]", family: "opus", long: true, label: "Opus · 1M context" },
  { alias: "sonnet", family: "sonnet", long: false, label: "Sonnet" },
  { alias: "sonnet[1m]", family: "sonnet", long: true, label: "Sonnet · 1M context" },
  { alias: "haiku", family: "haiku", long: false, label: "Haiku" },
];
const CHAT_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CHAT_PERM_LABEL = { default: "Ask", auto: "Auto", acceptEdits: "Accept edits", plan: "Plan", bypassPermissions: "Bypass", dontAsk: "Don't ask" };
function chatCap(s) { return s === "xhigh" ? "XHigh" : s.charAt(0).toUpperCase() + s.slice(1); }
// "claude-opus-5-5" → "Opus 5.5", "claude-fable-5-1[1m]" → "Fable 5.1 (1M context)";
// a label claude printed ("Opus 5.5 (1M context)") is shown as it is.
// Mirrors server/outbox.js SWITCH_BLOCKS.
// A text paste over either limit is attached as a file (chatComposer).
const CHAT_PASTE_MAX_CHARS = 8000, CHAT_PASTE_MAX_LINES = 120;
let chatTextUploadRefused = false; // the upload route answered 415 to text: this page stops asking
const CHAT_QUOTE_MAX = 4000;
const CHAT_HANDOFF_LABEL = { claude: "Claude", cursor: "Cursor", codex: "Codex" };
// "09:00" today, "Fri 09:00" within the week ahead, "Dec 31 09:00" beyond it.
function chatWhen(t, now = new Date()) {
  const hm = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
  if (t.toDateString() === now.toDateString()) return hm;
  const days = (t - now) / 86400000;
  if (days > -1 && days < 6) return `${t.toLocaleDateString("en-US", { weekday: "short" })} ${hm}`;
  return `${t.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${hm}`;
}
const CHAT_SWITCH_BLOCKS = new Set(["Model unavailable", "Usage limit", "Context full", "Login needed"]);
function chatModelLabel(model) {
  if (!model) return "";
  const mm = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/i.exec(model);
  if (!mm) return model;
  return `${chatCap(mm[1].toLowerCase())} ${mm[2]}${mm[3] ? `.${mm[3]}` : ""}${mm[4] ? " (1M context)" : ""}`;
}

function chatComposer(el, m, sessionId, { list }) {
  const root = el.querySelector(".chat"), ta = el.querySelector(".chat-input"), sendBtn = el.querySelector(".chat-send");
  const status = el.querySelector(".chat-draft-st"), notice = el.querySelector(".chat-notice"), obEl = el.querySelector(".chat-outbox");
  ta.dataset.sid = sessionId; // markdown.js tells a composer's hidden copy from the one on screen by it
  const deviceId = chatDeviceId();
  const api = (path) => `/api/sessions/${encodeURIComponent(sessionId)}${path}`;
  const sess = () => (typeof sessions !== "undefined" ? sessions : []).find((x) => x.id === sessionId);
  const prog = () => ({ pi: "Pi", codex: "codex", cursor: "cursor-agent" }[sess()?.backend] || "claude");
  // A row whose arrival the conversation cannot show: no transcript, or a codex
  // slash command / `!cmd` (codex records neither as a prompt).
  const terminalOnly = (row) => m.readable === false || !m.conversationId || (sess()?.backend === "codex" && /^[/!]/.test(row.text));

  // ── draft ──
  let local = chatLocalDraft(sessionId); // { text, revision, conversationId, synced, at }
  let touched = false, timer = null, firstEdit = 0, inflight = false, offline = false, lastTry = 0, conflict = null;
  // a text the server will not take (over its cap, or a 400): said once, not sent again until the text changes
  let refused = null; // { text, why }
  const autosize = () => {
    ta.style.height = "auto";
    const max = Math.max(80, Math.floor((root.clientHeight || 600) * 0.4));
    ta.style.height = `${Math.min(ta.scrollHeight, max)}px`;
    ta.style.overflowY = ta.scrollHeight > max ? "auto" : "hidden";
  };
  // An image that could not be attached says why, for a while, where the draft status is.
  let imgErr = null, imgErrTimer = null;
  const showImgErr = (msg) => {
    imgErr = String(msg || "Image not attached"); clearTimeout(imgErrTimer);
    imgErrTimer = setTimeout(() => { imgErr = null; drawStatus(); }, 10000);
  };
  ta.addEventListener("hadron-image-error", (e) => {
    showImgErr(e.detail); drawStatus();
  });
  // 📎 and drag-and-drop go through the same upload as a paste.
  const attachIn = el.querySelector(".chat-attach-in");
  el.querySelector(".chat-attach").addEventListener("click", () => attachIn.click());
  attachIn.addEventListener("change", () => {
    const files = [...attachIn.files]; attachIn.value = "";
    const imgs = files.filter(isImageBlob);
    if (imgs.length < files.length) ta.dispatchEvent(new CustomEvent("hadron-image-error", { detail: "Only images can be attached", bubbles: true }));
    if (imgs.length) { ta.focus(); uploadImagesInto(ta, imgs, sessionId); }
  });
  const composerEl = el.querySelector(".chat-composer");
  const dragHasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  composerEl.addEventListener("dragover", (e) => { if (!dragHasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; composerEl.classList.add("chat-drop"); });
  composerEl.addEventListener("dragleave", (e) => { if (!composerEl.contains(e.relatedTarget)) composerEl.classList.remove("chat-drop"); });
  composerEl.addEventListener("drop", (e) => {
    composerEl.classList.remove("chat-drop");
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    const files = [...(e.dataTransfer.files || [])], imgs = files.filter(isImageBlob);
    // Photos.app drags a file promise the page cannot read: say so instead of nothing.
    if (!files.length) ta.dispatchEvent(new CustomEvent("hadron-image-error", { detail: "Nothing attached — this drag carries no file the page can read; drag it from Finder, or copy and paste it", bubbles: true }));
    if (imgs.length < files.length) ta.dispatchEvent(new CustomEvent("hadron-image-error", { detail: "Only images can be attached", bubbles: true }));
    if (imgs.length) { ta.focus(); uploadImagesInto(ta, imgs, sessionId); }
  });
  const drawStatus = () => {
    let t = "";
    // An upload that failed while no composer of this agent was on screen is said by the
    // first one shown (a hidden or never-attached composer takes nothing; tick re-checks).
    if (ta.offsetParent !== null && typeof imageErrors !== "undefined" && imageErrors.has(sessionId)) { showImgErr(imageErrors.get(sessionId)); imageErrors.delete(sessionId); }
    if (imgErr) { status.textContent = imgErr; status.className = "chat-draft-st chat-draft-off chat-img-err"; return; }
    if (conflict) t = "";
    else if (local && refused && refused.text === local.text) t = refused.why ? `Draft not synced — ${refused.why} (kept on this device)` : "Draft too long to sync (kept on this device)";
    else if (local && (local.text || !local.synced)) t = inflight ? "Saving draft…" : local.synced ? "Draft synced" : offline ? "Offline — draft saved locally" : "Draft saved locally";
    status.textContent = t;
    status.className = `chat-draft-st${offline && local && !local.synced ? " chat-draft-off" : ""}`;
  };
  const drawNotice = () => {
    notice.innerHTML = ""; notice.hidden = !conflict;
    if (!conflict) return;
    const c = conflict;
    const span = document.createElement("span"); span.className = "chat-notice-txt";
    if (c.kind === "stale") span.textContent = `Draft from an earlier conversation: “${c.draft.text.slice(0, 80)}${c.draft.text.length > 80 ? "…" : ""}”`;
    else span.textContent = `Draft changed ${c.sameDevice ? "in another tab" : "on another device"}: “${(c.draft?.text || "").slice(0, 80)}${(c.draft?.text || "").length > 80 ? "…" : ""}”`;
    notice.appendChild(span);
    const btn = (label, title, fn) => { const b = document.createElement("span"); b.className = "chat-notice-btn"; b.textContent = label; b.title = title; b.addEventListener("click", fn); notice.appendChild(b); };
    if (c.kind === "stale") {
      btn("Restore", "Put that draft in the composer, for this conversation", () => { conflict = null; ta.value = c.draft.text; touched = true; local = { text: c.draft.text, revision: c.draft.revision, conversationId: m.conversationId || null, synced: false, at: Date.now() }; chatSaveLocalDraft(sessionId, local); autosize(); drawNotice(); sync(); });
      btn("Discard", "Forget that draft", () => { conflict = null; local = { text: "", revision: c.draft.revision, conversationId: null, synced: false, at: Date.now() }; drawNotice(); sync(); });
    } else {
      const where = c.sameDevice ? "tab" : "device";
      btn(`Use this ${where}`, `Keep what is in the composer here; the other ${where}'s draft is replaced`, () => { conflict = null; local = { ...(local || { text: ta.value, conversationId: m.conversationId || null }), revision: c.draft ? c.draft.revision : 0, synced: false, at: Date.now() }; chatSaveLocalDraft(sessionId, local); drawNotice(); sync(); });
      btn(`Use other ${where}`, `Replace the composer with the other ${where}'s draft`, () => { conflict = null; const d = c.draft; ta.value = d ? d.text : ""; local = d ? { text: d.text, revision: d.revision, conversationId: d.conversationId || null, synced: true, at: Date.now() } : null; chatSaveLocalDraft(sessionId, local); autosize(); drawNotice(); drawStatus(); });
    }
  };
  const schedule = () => {
    if (!firstEdit) firstEdit = Date.now();
    clearTimeout(timer);
    const wait = Math.max(0, Math.min(CHAT_DRAFT_DEBOUNCE_MS, firstEdit + CHAT_DRAFT_MAX_WAIT_MS - Date.now()));
    timer = setTimeout(() => { timer = null; sync(); }, wait);
  };
  // Another copy's accepted PATCH moved the saved draft's revision past this copy's: when the
  // saved text is what this copy holds, take its record (revision, lineage) — never a 409 or a
  // "changed on another device" against this device's own text.
  const catchUp = () => {
    const st = chatLocalDraft(sessionId);
    if (st && local && st.text === local.text && st.revision > local.revision) local = { ...st };
  };
  const sync = async () => {
    clearTimeout(timer); timer = null; firstEdit = 0;
    if (inflight || conflict || !local || local.synced) return;
    if (refused && refused.text === local.text) return;
    if (local.text.length > CHAT_DRAFT_TEXT_MAX) { refused = { text: local.text, why: "" }; drawStatus(); return; }
    inflight = true; lastTry = Date.now(); drawStatus();
    catchUp();
    const snap = { ...local };
    // Later typing keeps this record in its lineage. Marked on the saved draft only when it IS this
    // record — an upload swap may have written a newer one, never saved over.
    local.sent = true;
    const cur = chatLocalDraft(sessionId);
    if (cur && cur.at === local.at) chatSaveLocalDraft(sessionId, { ...cur, sent: true });
    let r = null, j = null;
    chatSetTabWrote(sessionId, snap.text);
    try {
      r = await fetch(api("/draft"), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: snap.text, attachments: [], deviceId, revision: snap.revision, conversationId: snap.conversationId || m.conversationId || null }) });
      j = await r.json().catch(() => ({}));
    } catch { r = null; }
    inflight = false;
    // The server took this text: the saved draft moves to the new revision even when this
    // composer was retired or someone wrote the draft meanwhile (an image upload finishing into
    // it) — on this device every later text descends from this one. Left behind, the next
    // composer would read the server's copy as newer and paste it over what the user has.
    const newRev = r && r.ok ? (j.draft ? j.draft.revision : 0) : null;
    let stored = chatLocalDraft(sessionId);
    if (newRev !== null && stored && stored.revision === snap.revision && (stored.text === snap.text || (Array.isArray(stored.from) && stored.from.includes(snap.at)))) {
      stored = stored.text === snap.text ? (newRev ? { ...stored, revision: newRev, synced: true } : null) : { ...stored, revision: newRev, synced: false };
      chatSaveLocalDraft(sessionId, stored);
    }
    if (!el.isConnected || !ta.isConnected) return; // a retired composer: the next one owns the draft
    if (!r) { offline = true; drawStatus(); return; }
    offline = false;
    // Someone else wrote the saved draft meanwhile (an image upload finishing into it, the
    // composer's other copy): never save this answer over it — the writer syncs its own.
    if (stored && stored.text !== snap.text && (!local || stored.text !== local.text)) {
      if (newRev !== null && local && local.revision === snap.revision) local.revision = newRev;
      // The upload's silent put made this textarea show the saved draft: adopt it and send it.
      if (ta.value === stored.text) { local = { ...stored }; schedule(); }
      drawStatus(); return;
    }
    if (r.ok) {
      const rev = j.draft ? j.draft.revision : 0;
      if (local && local.text === snap.text) local = rev ? { ...local, revision: rev, synced: true } : null;
      else if (local) { local.revision = rev; schedule(); }
      chatSaveLocalDraft(sessionId, local);
    } else if (r.status === 409) {
      const d = j.draft || null;
      if (!d) { if (local) { local.revision = 0; schedule(); } } // cleared on another device (sent, probably): our newer typing stands
      else if (local && d.text === snap.text) { local = { ...local, revision: d.revision, synced: local.text === snap.text }; if (!local.synced) schedule(); chatSaveLocalDraft(sessionId, local); }
      // written by THIS tab (an answer this composer never saw — a reload mid-PATCH, a retired
      // copy's PATCH): take its revision and send what is here. Another tab of this browser
      // shares the device id but not this tab's record of what it sent: a conflict like any other.
      else if (local && d.deviceId === deviceId && chatTabWrote(sessionId) === d.text) { local = { ...local, revision: d.revision, synced: false }; chatSaveLocalDraft(sessionId, local); schedule(); }
      else { conflict = { kind: "conflict", draft: d, sameDevice: d.deviceId === deviceId }; drawNotice(); }
    } else if (r.status === 400 && local && local.text === snap.text) { refused = { text: snap.text, why: snap.text.length > CHAT_DRAFT_TEXT_MAX ? "" : String(j.error || "refused by the server").slice(0, 120) }; }
    else if (r.status === 401) { offline = true; }
    drawStatus();
  };
  const onInput = () => {
    touched = true; recall = null;
    if (pasteNote && pasteNote.endsOnEdit) clearPasteNote();
    // An upload swap already wrote this exact text into the saved draft (chatDraftReplace):
    // take that record whole — its revision and lineage — so sync() can tell it from typing.
    const st = chatLocalDraft(sessionId);
    if (st && !st.synced && st.text === ta.value) local = { ...st };
    // Typing descends from the record it edits; a record that went out in a PATCH is kept in the
    // lineage (one per PATCH, not one per keystroke) so that PATCH, answered after this composer
    // was retired, still moves the saved draft to its new revision however much was typed since.
    else local = { text: ta.value, revision: local ? local.revision : 0, conversationId: m.conversationId || null, synced: false, from: local ? [...(Array.isArray(local.from) ? local.from : []), ...(local.sent ? [local.at] : [])].slice(-20) : [], at: Date.now() };
    // Emptied before anything was saved: nothing to clear — unless a PATCH is out right now,
    // whose answer creates a record this empty text must then clear (sent with that answer's revision).
    if (!local.text && !local.revision && !inflight) local = null;
    chatSaveLocalDraft(sessionId, local);
    autosize(); drawStatus();
    if (local) schedule();
  };
  ta.addEventListener("input", onInput);
  // Put text at the caret as if typed: one input event, so it is an ordinary
  // draft (recall ends, the draft path saves it).
  const insertAtCaret = (text) => {
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a;
    ta.setRangeText(text, a, b, "end");
    onInput();
  };

  // ── one line under the composer: a large paste's Undo, a pull-back's Re-queue, a stop ──
  let pasteNote = null; // { el, timer?, endsOnEdit? }
  const clearPasteNote = () => { if (pasteNote) { pasteNote.el.remove(); clearTimeout(pasteNote.timer); pasteNote = null; } };
  // act: { label, title, fn } — a button after the text; without one the line ages out after 15 s.
  // endsOnEdit: the next edit of the composer takes the line away.
  const showPasteNote = (msg, act, endsOnEdit = false) => {
    clearPasteNote();
    const n = document.createElement("div"); n.className = "chat-paste-note";
    const t = document.createElement("span"); t.className = "chat-paste-txt"; t.textContent = msg; n.appendChild(t);
    pasteNote = { el: n, endsOnEdit };
    if (act) {
      const b = document.createElement("button"); b.type = "button"; b.className = "chat-paste-undo"; b.textContent = act.label; b.title = act.title;
      b.addEventListener("click", act.fn); n.appendChild(document.createTextNode(" · ")); n.appendChild(b);
    } else pasteNote.timer = setTimeout(clearPasteNote, 15000);
    status.before(n);
  };
  // ── a large text paste is attached as a file ──
  // Over CHAT_PASTE_MAX_CHARS or CHAT_PASTE_MAX_LINES the text goes up as a
  // .txt through the upload route and its path is inserted like an image's,
  // with "Pasted N lines as <path> · Undo". The route takes images only today:
  // its 415 (or any failure) inserts the text itself at the caret, as the
  // browser would have, and after a 415 this page stops trying.
  ta.addEventListener("paste", (e) => {
    const cd = e.clipboardData;
    if (!cd || [...(cd.items || [])].some((it) => it.kind === "file")) return; // an image: markdown.js uploads it
    const text = cd.getData("text/plain") || "";
    const lines = text.split("\n").length;
    if (text.length <= CHAT_PASTE_MAX_CHARS && lines <= CHAT_PASTE_MAX_LINES) return; // under the limits: the browser inserts it
    if (chatTextUploadRefused) return; // the server said it takes no text: the browser inserts it
    e.preventDefault();
    const a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? a, v0 = ta.value;
    const what = `${lines} line${lines === 1 ? "" : "s"}`;
    showPasteNote(`Attaching the paste (${what})…`);
    // Where the caret was at the paste; when the text was edited while the upload ran, where
    // the caret is now (the recorded offsets no longer name the same place).
    const putAt = (s) => {
      const [x, y] = ta.value === v0 ? [a, b] : [ta.selectionStart ?? ta.value.length, ta.selectionEnd ?? ta.value.length];
      const at = Math.min(x, ta.value.length);
      ta.setRangeText(s, at, Math.min(Math.max(y, at), ta.value.length), "end");
      onInput();
    };
    // This composer was retired (an agent switch) before the answer: the text goes to the
    // agent's composer on screen as typing, else onto the end of its saved draft — the one the
    // next composer opens with and syncs.
    const putAway = (s) => {
      const live = [...document.querySelectorAll(".chat-input")].find((t) => t !== ta && t.dataset.sid === sessionId && t.offsetParent !== null);
      if (live) { live.setRangeText(`${live.value && !/\s$/.test(live.value) ? "\n" : ""}${s}`, live.value.length, live.value.length, "end"); live.dispatchEvent(new Event("input", { bubbles: true })); return; }
      const d = chatLocalDraft(sessionId);
      const base = d ? d.text : "";
      chatSaveLocalDraft(sessionId, { text: `${base}${base && !/\s$/.test(base) ? "\n" : ""}${s}`, revision: d ? d.revision : 0, conversationId: d ? d.conversationId : null, synced: false, from: d ? [...(Array.isArray(d.from) ? d.from : []), d.at].filter(Boolean).slice(-20) : [], at: Date.now() });
    };
    // not attached: the text goes in where the caret was, through the input path (draft saved)
    const asText = (why) => {
      if (!el.isConnected || !ta.isConnected) { putAway(text); return; }
      putAt(text);
      if (why) showPasteNote(`Pasted ${what} as text — could not attach it as a file (${why})`); else clearPasteNote();
    };
    fetch(api("/upload"), { method: "POST", headers: { "Content-Type": "text/plain" }, body: new Blob([text], { type: "text/plain" }) })
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (r.status === 415) { chatTextUploadRefused = true; asText(null); return; } // the expected answer today
        if (!r.ok || typeof j.path !== "string" || !j.path) { asText(j.error || `HTTP ${r.status}`); return; }
        const ins = `${j.path} `;
        if (!el.isConnected || !ta.isConnected) { putAway(ins); return; }
        putAt(ins);
        showPasteNote(`Pasted ${what} as ${j.path}`, { label: "Undo", title: "Take the path out and insert the text itself", fn: () => {
          const i = ta.value.indexOf(ins);
          clearPasteNote();
          if (i >= 0) { ta.setRangeText(text, i, i + ins.length, "end"); onInput(); ta.focus(); }
          else insertAtCaret(text);
        } });
      })
      .catch(() => asText("the server could not be reached"));
  });
  // What the server has, once, when the composer opens: a newer draft from
  // another device fills an untouched composer; one for an earlier
  // conversation is offered, not pasted in; unsynced local typing is sent.
  const load = async () => {
    const seenRev = chatLocalDraft(sessionId)?.revision || 0;
    let d;
    try { const r = await fetch(api("/draft")); if (!r.ok) { if (r.status !== 401) offline = true; drawStatus(); return; } d = (await r.json()).draft; } catch { offline = true; drawStatus(); return; }
    if (!el.isConnected || !ta.isConnected) return;
    offline = false;
    catchUp();
    // A PATCH accepted while this GET was out moved the saved draft past what the answer knows:
    // the answer is older than this device's own draft, never a reason to clear or replace it.
    if ((chatLocalDraft(sessionId)?.revision || 0) > seenRev) { if (local && !local.synced) sync(); drawStatus(); return; }
    if (!d) {
      if (local && !local.synced && local.text) sync();
      else if (local && local.synced) { local = null; chatSaveLocalDraft(sessionId, null); if (!touched && !recall) { ta.value = ""; autosize(); } }
    } else if (d.stale) {
      if (!ta.value.trim() && !conflict) { conflict = { kind: "stale", draft: d }; drawNotice(); }
    } else if (!local || d.revision > local.revision) {
      if (!local || (local.synced && !touched) || !ta.value || recall) {
        recall = null; // a draft from the server ends recall before it takes the composer
        ta.value = d.text; local = { text: d.text, revision: d.revision, conversationId: d.conversationId || null, synced: true, at: Date.now() };
        chatSaveLocalDraft(sessionId, local); autosize();
      } else if (local.text === d.text) { local = { ...local, revision: d.revision, synced: true }; chatSaveLocalDraft(sessionId, local); }
      else { conflict = { kind: "conflict", draft: d }; drawNotice(); }
    } else if (!local.synced) sync();
    drawStatus();
  };
  if (local && local.text) ta.value = local.text;
  autosize(); drawStatus();
  load();

  // ── outbox ──
  if (!m.outbox) m.outbox = new Map();
  if (!m.outboxGone) m.outboxGone = new Map();
  let obSig = "";
  // Blocked on claude's usage limit: the server sends the head of the queue
  // once the reset it read from claude's statusline receipt has passed
  // (usageLimit: resetsAt, sendAt, retry, gaveUp + stopReason, holdReason); the rows behind
  // it follow it as usual.
  const usageLabel = (row) => {
    const u = sess()?.usageLimit;
    if (!u) return "";
    const head = [...m.outbox.values()].sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0))
      .find((r) => r.state === "queued" && !r.stale && !r.idleOnly);
    if (head && head.id !== row.id) return "Follows the first queued message";
    if (u.holdReason) return `Limit reset · waiting for claude's prompt — ${u.holdReason}`;
    if (u.gaveUp) return `Not sent after the limit reset — ${u.stopReason || "no attempt left"}. Still queued: it goes when claude is back at its prompt, or use Send now / Edit / ×`;
    const t = u.retry ? (u.sendAt ? new Date(u.sendAt) : null) : (u.resetsAt ? new Date(u.resetsAt) : null);
    if (!t || !Number.isFinite(t.getTime())) return "Waiting for the usage limit — reset time unknown";
    return u.retry ? `Still on the limit · trying once more at ${chatWhen(t)}` : `Send when the limit resets · ${chatWhen(t)}`;
  };
  const label = (row) => {
    switch (row.state) {
      case "pending": case "sending": return "Sending…";
      case "queued": return row.stale ? "Written for an earlier conversation — held" : row.idleOnly ? (row.text.startsWith("!") ? "Runs once claude is at its prompt" : /^\/(model|effort)\b/.test(row.text) ? "Switches once claude is at its prompt" : row.text.startsWith("/") ? "Runs once claude is at its prompt" : "Sends once claude is at its prompt") : usageLabel(row) || "Send after this turn";
      case "handed":
        if (terminalOnly(row)) return "Handed to the terminal"; // no transcript to see it recorded in
        // Pasted while claude was working: claude takes it with its next step and
        // records it as a prompt then (staging 2026-11-08: the bubble came at the
        // end of a 25-s tool call), so the wait is as long as the turn — the
        // warning counts only once the pane has left `working`.
        let late = Date.now() - Date.parse(row.handedAt || row.at || 0) > CHAT_HANDED_WARN_MS;
        if (row.handedWhile === "working") {
          if (!m.handedIdleAt) m.handedIdleAt = new Map();
          if (sess()?.state === "working") { m.handedIdleAt.delete(row.id); return `Delivered mid-turn · ${prog()} reads it with its next step`; }
          if (!m.handedIdleAt.has(row.id)) m.handedIdleAt.set(row.id, Date.now());
          late = Date.now() - m.handedIdleAt.get(row.id) > CHAT_HANDED_WARN_MS;
          return late ? `Delivered mid-turn, not in the conversation — Primary shows what ${prog()} did with it` : `Delivered mid-turn · waiting for ${prog()}…`;
        }
        return late ? `Handed to ${prog()}, not in the conversation yet` : `Sent · waiting for ${prog()}…`;
      case "failed": return `Not delivered — ${row.error || "refused"}`;
      case "uncertain": return `Not sure this was sent — ${row.error || "the server did not answer"}`;
      default: return row.state;
    }
  };
  const drawOutbox = () => {
    const rows = [...m.outbox.values()].sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0));
    const sig = rows.map((r) => `${r.id}:${r.state}:${r.text.length}:${label(r)}`).join("|");
    if (sig === obSig) return;
    obSig = sig;
    obEl.innerHTML = "";
    obEl.hidden = !rows.length;
    for (const row of rows) {
      const div = document.createElement("div");
      div.className = `ob-row ob-${row.state}${row.stale ? " ob-stale" : ""}`; div.dataset.oid = row.id;
      const text = document.createElement("div"); text.className = "ob-text"; text.textContent = row.text; text.title = row.text.length > 200 ? row.text.slice(0, 2000) : "";
      const meta = document.createElement("div"); meta.className = "ob-meta";
      const st = document.createElement("span"); st.className = "ob-st"; st.textContent = label(row);
      meta.appendChild(st);
      const act = (name, lbl, title) => { const b = document.createElement("span"); b.className = "ob-act"; b.dataset.act = name; b.textContent = lbl; b.title = title; b.addEventListener("click", () => action(name, row)); meta.appendChild(b); };
      if (row.state === "queued") { if (!row.stale && !row.idleOnly) act("now", "Send now", "Send it now, mid-turn — the agent takes it with its next step; never while a dialog is up"); act("edit", "Edit", row.stale ? "Take it back into the composer, for this conversation" : "Take it back into the composer"); act("cancel", "×", "Cancel — not sent"); }
      if (row.state === "failed") { act("retry", "Retry", "Send it again"); act("edit", "Edit", "Take it back into the composer"); act("discard", "Discard", "Forget it"); }
      if (row.state === "uncertain") { act("retry", "Send again", "Send it again — if the first one did land, claude gets it twice"); act("edit", "Edit", "Take it back into the composer — if the first one did land, claude gets it twice"); act("discard", "Discard", "Forget it"); }
      div.appendChild(text); div.appendChild(meta);
      obEl.appendChild(div);
    }
    // Several messages waiting: one button folds them into a single queued
    // message (in order, a blank line between) — one paste, one bubble.
    const queued = rows.filter((r) => r.state === "queued" && !r.stale && !r.idleOnly); // a /model pick is never folded into a message
    if (queued.length > 1) {
      const bar = document.createElement("div"); bar.className = "ob-row ob-merge";
      const b = document.createElement("span"); b.className = "ob-act"; b.dataset.act = "merge"; b.textContent = `Merge ${queued.length} into one message`; b.title = "Send them as one message, in this order";
      b.addEventListener("click", () => action("merge", queued));
      bar.appendChild(b); obEl.appendChild(bar);
    }
  };
  // The record may hold the entry even when this tab never heard so (a POST
  // without an answer): the DELETE is always tried; 409 = being delivered now.
  const remove = (row, del) => {
    m.outbox.delete(row.id); m.outboxGone.set(row.id, Date.now());
    if (del) fetch(api(`/outbox/${encodeURIComponent(row.id)}`), { method: "DELETE" }).catch(() => {});
    drawOutbox();
  };
  const lookup = async (row) => {
    try { const g = await fetch(api("/outbox")); if (g.ok) return ((await g.json()).outbox || []).find((e) => e.id === row.id) || null; } catch {}
    return null;
  };
  const post = async (row) => {
    row.state = "pending"; delete row.error; drawOutbox();
    let r = null, j = {};
    try {
      r = await fetch(api("/message"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: row.text, requestId: row.id, when: row.idleOnly ? "idle" : "auto", deviceId }) });
      j = await r.json().catch(() => ({}));
    } catch { r = null; }
    if (!m.outbox.has(row.id)) return; // removed meanwhile
    if (r && j.entry) { Object.assign(row, { state: j.entry.state, error: j.entry.error, handedAt: j.entry.handedAt, handedWhile: j.entry.handedWhile, at: j.entry.at || row.at, stale: j.entry.stale, server: true }); }
    else {
      // No entry in the answer (or no answer): the POST may still have landed.
      // Ask the record before claiming anything.
      const found = await lookup(row);
      if (found) Object.assign(row, { state: found.state, error: found.error, handedAt: found.handedAt, at: found.at, stale: found.stale, server: true });
      else if (r) { row.state = "failed"; row.error = j.error || `HTTP ${r.status}`; row.server = false; }
      else { row.state = "uncertain"; row.error = "the server could not be reached"; row.server = false; }
    }
    drawOutbox();
  };
  // A row that came off the sessions list carries the wire form (500 chars,
  // `truncated`); Edit and Merge need the whole text — one GET /outbox fills
  // every clipped row. False when the record could not be read.
  const fullText = async (rows) => {
    if (!rows.some((r) => r.truncated)) return true;
    let list = null;
    try { const g = await fetch(api("/outbox")); if (g.ok) list = (await g.json()).outbox || []; } catch {}
    if (!list) return false;
    for (const r of rows) { const e = list.find((x) => x.id === r.id); if (e) { r.text = e.text; r.truncated = false; } else r.gone = true; }
    return rows.every((r) => !r.truncated || r.gone); // a row the record no longer has is the merge loop's 404, not a failed read
  };
  // Take queued rows back off the record, in order — Merge and ↑ in an empty
  // composer share this. Clipped rows are filled from GET /outbox first; each
  // row is DELETEd, and folded in only when the DELETE says it was still
  // waiting (removed: "queued") — one the record says went out must not be
  // sent twice; one being delivered right now is left alone. A DELETE the
  // server does not answer stops the loop: what was taken is returned with
  // stopped, the rows after it stay queued. Null when the record could not be read.
  const takeBack = async (rows, what) => {
    if (!(await fullText(rows))) { status.textContent = `Could not read the whole messages from the server — ${what}`; return null; }
    const parts = [];
    let stopped = false;
    for (const q of rows) {
      let r = null, j = {};
      try { r = await fetch(api(`/outbox/${encodeURIComponent(q.id)}`), { method: "DELETE" }); j = await r.json().catch(() => ({})); } catch {}
      if (r && r.status === 409) { q.state = "sending"; continue; } // going out right now: not ours to fold in
      if (r && r.status === 404) { m.outbox.delete(q.id); m.outboxGone.set(q.id, Date.now()); continue; } // already gone
      if (!r || !r.ok) { stopped = true; break; } // the server did not answer: the rows after this one stay as they are
      m.outbox.delete(q.id); m.outboxGone.set(q.id, Date.now());
      if (j.removed === "queued") parts.push(q.text);
    }
    return { parts, stopped };
  };
  const action = async (name, row) => {
    if (name === "cancel" || name === "edit") {
      if (name === "edit" && !(await fullText([row]))) { status.textContent = "Could not read the whole message from the server — try again"; return; }
      let r = null;
      try { r = await fetch(api(`/outbox/${encodeURIComponent(row.id)}`), { method: "DELETE" }); } catch {}
      if (r && r.status === 409) { row.state = "sending"; drawOutbox(); return; } // being delivered right now
      if (r && !r.ok && r.status !== 404) return;
      m.outbox.delete(row.id); m.outboxGone.set(row.id, Date.now()); drawOutbox();
      if (name === "edit") { ta.value = ta.value.trim() ? `${row.text}\n${ta.value}` : row.text; onInput(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    } else if (name === "retry") {
      let r = null;
      try { r = await fetch(api(`/outbox/${encodeURIComponent(row.id)}`), { method: "DELETE" }); } catch {}
      if (r && r.status === 409) { row.state = "sending"; drawOutbox(); return; } // the first one IS going out
      m.outbox.delete(row.id); m.outboxGone.set(row.id, Date.now());
      const fresh = { id: chatRequestId(), text: row.text, state: "pending", at: new Date().toISOString(), server: false, ...(row.idleOnly ? { idleOnly: true } : {}) };
      m.outbox.set(fresh.id, fresh); post(fresh);
    } else if (name === "discard") remove(row, true);
    else if (name === "now") {
      row.state = "sending"; drawOutbox();
      let r = null, j = {};
      try { r = await fetch(api(`/outbox/${encodeURIComponent(row.id)}/send`), { method: "POST" }); j = await r.json().catch(() => ({})); } catch {}
      if (!el.isConnected) return;
      if (j.entry) Object.assign(row, { state: j.entry.state, error: j.entry.error, handedAt: j.entry.handedAt, handedWhile: j.entry.handedWhile });
      else if (r && r.status === 404) { m.outbox.delete(row.id); m.outboxGone.set(row.id, Date.now()); }
      else row.state = "queued"; // no answer: the record decides on the next tick
      drawOutbox();
    } else if (name === "merge") {
      // `row` is the queued list, in order. Each is cancelled (one being
      // delivered right now is left alone and out of the merge), then the
      // texts go out as one new entry through the normal path.
      const got = await takeBack(row, "not merged");
      if (!got || !el.isConnected) return;
      const { parts, stopped } = got;
      if (stopped) {
        // Nothing is lost and nothing is reordered: what was taken off the
        // record goes back into the composer, the rest stays queued.
        if (parts.length) { ta.value = ta.value.trim() ? `${parts.join("\n\n")}\n${ta.value}` : parts.join("\n\n"); onInput(); ta.focus(); }
        status.textContent = `Merge stopped — the server did not answer${parts.length ? `; ${parts.length} message${parts.length === 1 ? "" : "s"} taken back into the composer` : ""}`;
        drawOutbox(); return;
      }
      if (!parts.length) { drawOutbox(); return; }
      const fresh = { id: chatRequestId(), text: parts.join("\n\n"), state: "pending", at: new Date().toISOString(), server: false };
      m.outbox.set(fresh.id, fresh); post(fresh);
    }
  };
  const send = () => {
    const text = ta.value.replace(/\s+$/, "");
    if (!text) return;
    const hold = imageUploadHold(text);
    if (hold) { status.textContent = hold; return; }
    // The draft is cleared on this device at once and on the record right after;
    // the message is a separate thing from here on.
    ta.value = ""; touched = true; autosize();
    // A PATCH still out (the text pulled back a moment ago, say) creates a record when it is
    // answered: keep an empty draft to send after it, with the revision that answer returns.
    const rev = local ? local.revision : 0;
    local = rev || inflight ? { text: "", revision: rev, conversationId: null, synced: false, at: Date.now() } : null;
    chatSaveLocalDraft(sessionId, local); drawStatus();
    if (rev) sync();
    recall = null; clearPasteNote();
    enqueue(text);
    ta.focus();
  };
  // The one way a message goes out: a slash command (/rc, /compact …) pasted
  // mid-turn would be queued by claude as prompt TEXT, so it waits for the
  // prompt (idleOnly), like the bar's /model. The live line's "Run /compact"
  // goes through here too.
  const enqueue = (text) => {
    const s = sess();
    const command = CHAT_SLASH_RE.test(text) && !(s && ["cursor", "pi", "codex"].includes(s.backend));
    const row = { id: chatRequestId(), text, state: "pending", at: new Date().toISOString(), server: false, ...(command ? { idleOnly: true } : {}) };
    m.outbox.set(row.id, row);
    post(row);
    return row;
  };
  // ── prompt recall: ↑ in an EMPTY composer walks back through this
  // conversation's prompts (newest first), ↓ comes forward and back to empty.
  // The recalled text is not a draft until it is edited (the input event ends
  // recall and saves it like any typing). Queued messages come first: the
  // first ↑ takes them back for editing through the Merge path (takeBack).
  let recall = null, pulling = false; // recall: { list, i }
  const recallList = () => {
    const out = [];
    const items = [...m.items.values()].filter((it) => it.kind === "user" && typeof it.text === "string" && it.text.trim() && !it.images && !chatAgentMessage(it.text) && !chatEnvelope(it.text)).sort((a, b) => b.ord - a.ord);
    for (const it of items) if (out[out.length - 1] !== it.text) out.push(it.text);
    return out;
  };
  const caretLine = () => {
    if (ta.selectionStart !== ta.selectionEnd) return null;
    const v = ta.value, p = ta.selectionStart;
    return { first: v.lastIndexOf("\n", p - 1) === -1, last: v.indexOf("\n", p) === -1 };
  };
  const showRecall = (atStart) => {
    ta.value = recall.i < 0 ? "" : recall.list[recall.i];
    autosize();
    const p = atStart ? 0 : ta.value.length;
    ta.setSelectionRange(p, p);
  };
  const queuedRows = () => [...m.outbox.values()].filter((r) => r.state === "queued" && !r.stale && !r.idleOnly).sort((a, b) => Date.parse(a.at || 0) - Date.parse(b.at || 0));
  // One press takes back the NEWEST queued row; a press again (the composer
  // still holding only what was taken back) takes the next one and puts it
  // above with a blank line, so the order stays. "Took back N · Re-queue"
  // sends the composer's text back as one queued entry; an edit ends it.
  let pulled = null; // { text, n } — what the composer holds from pull-backs, untouched since
  const pullQueued = async (rows) => {
    pulling = true;
    try {
      const got = await takeBack([rows[rows.length - 1]], "not taken back");
      if (!got || !el.isConnected) return;
      const { parts, stopped } = got;
      if (parts.length) {
        const n = (pulled && ta.value === pulled.text ? pulled.n : 0) + 1;
        ta.value = ta.value ? `${parts[0]}\n\n${ta.value}` : parts[0];
        onInput(); ta.focus(); ta.setSelectionRange(0, 0);
        pulled = { text: ta.value, n };
        showPasteNote(`Took back ${n} queued message${n === 1 ? "" : "s"}`, { label: "Re-queue", title: "Queue what is in the composer again, as one message", fn: () => {
          const t = ta.value.trim();
          clearPasteNote(); pulled = null;
          if (!t) return;
          ta.value = ""; onInput(); enqueue(t); drawOutbox(); ta.focus();
        } }, true);
      }
      if (stopped) showPasteNote(`Stopped — the server did not answer${pulled && ta.value === pulled.text ? `; ${pulled.n} message${pulled.n === 1 ? "" : "s"} taken back into the composer` : ""}`);
      drawOutbox();
    } finally { pulling = false; }
  };
  ta.addEventListener("keydown", (e) => {
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.isComposing || e.keyCode === 229 || pulling) return; // the IME's own arrows
      const cl = caretLine();
      if (!cl) return;
      if (e.key === "ArrowUp") {
        if (!cl.first) return;
        if (!recall) {
          const q = queuedRows();
          const onlyPulled = pulled && ta.value === pulled.text;
          if (q.length && (ta.value === "" || onlyPulled)) { e.preventDefault(); pullQueued(q); return; }
          if (ta.value !== "") return; // text the user typed: the caret moves, nothing is recalled
          const list = recallList();
          if (!list.length) return;
          recall = { list, i: -1 };
        }
        if (recall.i + 1 >= recall.list.length) { e.preventDefault(); return; } // the oldest: stay
        e.preventDefault(); recall.i++; showRecall(true);
      } else {
        if (!recall || !cl.last) return;
        e.preventDefault(); recall.i--; showRecall(false);
        if (recall.i < 0) recall = null;
      }
      return;
    }
    if (e.key !== "Enter") return;
    if (e.isComposing || e.keyCode === 229) return; // the IME is composing: Enter commits the candidate, never sends
    if (e.shiftKey || chatEnterNewline) return; // newline (the phone page: only the send button sends)
    e.preventDefault();
    send();
  });
  sendBtn.addEventListener("click", send);
  // Each tick: the record's picture (fresh while anything is in flight, else
  // the sessions list for entries made elsewhere), handed rows that claude has
  // recorded since are done, a draft that could not sync is tried again.
  const tick = async () => {
    if (ta.offsetParent !== null && typeof imageErrors !== "undefined" && imageErrors.has(sessionId)) drawStatus();
    const wire = sess()?.outbox;
    let fresh = null;
    if (m.outbox.size) { try { const g = await fetch(api("/outbox")); if (g.ok) fresh = (await g.json()).outbox || []; } catch {} }
    if (!el.isConnected) return;
    const src = fresh || (Array.isArray(wire) ? wire : null);
    if (src) {
      const now = Date.now();
      for (const [id, t] of m.outboxGone) if (now - t > CHAT_OUTBOX_GONE_MS) m.outboxGone.delete(id);
      const seen = new Set();
      for (const e of src) {
        seen.add(e.id);
        if (m.outboxGone.has(e.id)) continue;
        const row = m.outbox.get(e.id);
        if (row) { if (row.state !== "pending") Object.assign(row, { state: e.state, error: e.error, handedAt: e.handedAt, handedWhile: e.handedWhile, at: e.at, stale: e.stale, server: true }, fresh ? { text: e.text, truncated: false } : {}); }
        else m.outbox.set(e.id, { id: e.id, text: e.text, idleOnly: e.idleOnly === true, truncated: !fresh && Boolean(e.truncated), state: e.state, at: e.at, error: e.error, handedAt: e.handedAt, handedWhile: e.handedWhile, stale: e.stale, server: true });
      }
      if (fresh) for (const row of m.outbox.values()) if (row.server && row.state !== "pending" && !seen.has(row.id)) m.outbox.delete(row.id);
    }
    // A handed row goes once claude recorded the text as a prompt — a mid-turn
    // paste included (claude records it when it takes it, at its next step). A
    // paste that got lost stays as a row that never goes, which is the truth;
    // the label says so once the turn is over.
    for (const row of m.outbox.values()) if (row.state === "handed" && chatObserved(m, row)) remove(row, true);
    // No conversation to see it in (terminalOnly: no transcript yet, or a codex
    // slash command): the paste reached the terminal, which is all there is to know — the row
    // says so for a few seconds and goes.
    for (const row of m.outbox.values()) {
      if (terminalOnly(row) && row.state === "handed" && Date.now() - Date.parse(row.handedAt || row.at || 0) > CHAT_HANDED_TERMINAL_MS) remove(row, true);
    }
    drawOutbox(); drawBar();
    if (local && !local.synced && !inflight && !timer && !conflict && Date.now() - lastTry > CHAT_DRAFT_RETRY_MS) sync();
  };
  // ── the bar under the input: model ▾ · effort ▾ · permission mode · context ring ──
  // Model and effort come from the transcript (the last assistant record, or
  // claude's own "Set model to …" output); a pick is sent as `/model <alias>` /
  // `/effort <level>` through the outbox, so it shows up as a row until claude
  // records the command, and the new value arrives the same way as any other.
  // Picks are offered only at claude's prompt: a slash command typed mid-turn
  // would be queued as a message.
  const barEl = el.querySelector(".chat-bar"), menu = el.querySelector(".chat-menu");
  const pickModel = el.querySelector(".chat-pick-model"), pickEffort = el.querySelector(".chat-pick-effort");
  const permEl = el.querySelector(".chat-perm"), ring = el.querySelector(".chat-ring"), stopBtn = el.querySelector(".chat-stop");
  let menuKind = null, stopping = 0;
  // Pi: model and thinking level are switched through Hadron's Pi extension
  // (POST /pi/setting → pi.setModel / pi.setThinkingLevel) — the live values
  // come back on the sessions poll (piControl), sent by the extension.
  let piSwitch = null; // { kind, want, at, error? }
  const piCtl = () => (sess()?.backend === "pi" ? sess()?.piControl || { connected: false } : null);
  const piModelKey = (o) => (o ? `${o.provider}/${o.id}` : "");
  const pending = (prefix) => [...m.outbox.values()].some((r) => r.text.startsWith(prefix) && r.state !== "failed" && r.state !== "uncertain");
  const barBlock = () => {
    const st = sess()?.state;
    if (piCtl()) return piCtl().connected ? "" : "Hadron's Pi extension is not connected — switch in Pi's terminal (/model, Shift+Tab)";
    // codex's model and reasoning effort come from its rollout; switching is codex's own /model in its terminal.
    if (sess()?.backend === "codex") return "Switch codex's model and reasoning effort in its terminal (/model)";
    if (!m.conversationId) return "No claude conversation in this agent";
    if (st === "working") return "Claude is working — switch once the turn is over";
    // claude refusing a turn at its empty prompt (the server's SWITCH_BLOCKS) —
    // a model switch is the way out of "Model unavailable", so it is offered.
    const sw = sess();
    if (st === "blocked" && !sw?.dialog && CHAT_SWITCH_BLOCKS.has(sw?.blockReason)) return "";
    if (st === "blocked") return "Claude is waiting on a dialog — answer it first";
    if (st !== "idle" && st !== "done") return "Claude is not at its prompt";
    return "";
  };
  const closeMenu = () => { menu.hidden = true; menu.innerHTML = ""; menuKind = null; };
  const choose = (text) => {
    closeMenu();
    // when:"idle" — the server holds it until claude is at its prompt, however
    // stale this tab's picture of the state is.
    const row = { id: chatRequestId(), text, idleOnly: true, state: "pending", at: new Date().toISOString(), server: false };
    m.outbox.set(row.id, row); post(row); drawBar();
  };
  const piChoose = async (kind, want) => {
    closeMenu();
    piSwitch = { kind, want, at: Date.now() };
    drawBar();
    const body = kind === "model" ? { model: want } : { thinking: want };
    let error = null, settled = want;
    try {
      const r = await fetch(api("/pi/setting"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) error = j.error || `HTTP ${r.status}`;
      else if (kind === "thinking" && typeof j.thinking === "string") settled = j.thinking;
    } catch { error = "the server did not answer"; }
    if (piSwitch && piSwitch.want === want) { if (error) piSwitch.error = error; else piSwitch.settled = settled; }
    drawBar();
  };
  const openMenu = (kind) => {
    if (menuKind === kind) { closeMenu(); return; }
    const why = barBlock();
    menuKind = kind;
    let rows = "";
    const pc = piCtl();
    if (pc) {
      if (kind === "model") {
        const cur = piModelKey(pc.model), list = pc.models || [];
        rows = list.map((o, i) => `<div class="chat-menu-row${piModelKey(o) === cur ? " chat-menu-cur" : ""}" data-provider="${esc(o.provider)}" data-id="${esc(o.id)}" title="${esc(o.provider)}/${esc(o.id)}">${esc(o.name || o.id)} <span class="chat-menu-dim">${esc(o.provider)}</span></div>`).join("")
          + (pc.connected && !list.length ? `<div class="chat-menu-note">Pi lists no models it has credentials for.</div>` : "")
          + `<div class="chat-menu-note">Switches Pi's model for this session.</div>`;
      } else {
        rows = (pc.levels || []).map((e) => `<div class="chat-menu-row${pc.thinking === e ? " chat-menu-cur" : ""}" data-v="${esc(e)}">${esc(chatCap(e))}</div>`).join("")
          + `<div class="chat-menu-note">Pi's thinking level for this session (clamped to what the model supports).</div>`;
      }
    } else if (sess()?.backend === "codex") {
      rows = ""; // the reason line says where to switch
    } else if (kind === "model") {
      const cur = (m.model || "").toLowerCase(), cur1m = /1m/.test(cur);
      rows = CHAT_MODELS.map((o) => `<div class="chat-menu-row${cur.includes(o.family) && cur1m === o.long ? " chat-menu-cur" : ""}" data-v="${esc(o.alias)}">${esc(o.label)}</div>`).join("")
        + `<div class="chat-menu-note">Sends /model — claude also saves it as the default for new sessions.</div>`;
    } else {
      rows = CHAT_EFFORTS.map((e) => `<div class="chat-menu-row${m.effort === e ? " chat-menu-cur" : ""}" data-v="${e}">${chatCap(e)}</div>`).join("")
        + `<div class="chat-menu-note">Sends /effort to this session.</div>`;
    }
    menu.innerHTML = (why ? `<div class="chat-menu-why">${esc(why)}</div>` : "") + rows;
    menu.classList.toggle("chat-menu-off", !!why);
    menu.style.left = `${(kind === "model" ? pickModel : pickEffort).offsetLeft}px`;
    menu.hidden = false;
    for (const r of menu.querySelectorAll(".chat-menu-row")) r.addEventListener("click", () => {
      if (barBlock()) return;
      if (pc) {
        if (kind === "model" && r.dataset.provider && r.dataset.id) piChoose("model", { provider: r.dataset.provider, id: r.dataset.id });
        else if (kind !== "model") piChoose("thinking", r.dataset.v);
        return;
      }
      choose(kind === "model" ? `/model ${r.dataset.v}` : `/effort ${r.dataset.v}`);
    });
  };
  pickModel.addEventListener("click", () => openMenu("model"));
  pickEffort.addEventListener("click", () => openMenu("effort"));
  const onDocDown = (e) => { if (!menu.hidden && !barEl.contains(e.target)) closeMenu(); };
  document.addEventListener("pointerdown", onDocDown, true);
  menu.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });
  stopBtn.addEventListener("click", async () => {
    stopping = Date.now(); drawBar();
    try { await fetch(api("/interrupt"), { method: "POST" }); } catch {}
  });
  const drawBar = () => {
    if (!el.isConnected) return;
    const s = sess(), why = barBlock();
    const ph = `Message ${{ pi: "Pi", codex: "codex", cursor: "cursor-agent" }[s?.backend] || "claude"}${chatEnterNewline ? "" : " — ↵ to send, ⇧↵ for a new line"}`;
    if (ta.placeholder !== ph) ta.placeholder = ph;
    const pc = piCtl();
    if (pc) {
      // The switch is done once the extension reports the value (its next
      // poll follows the command at once); 10 s without that → shown as is.
      if (piSwitch) {
        const now = Date.now(), live = piSwitch.kind === "model" ? piModelKey(pc.model) === piModelKey(piSwitch.want) : pc.thinking === (piSwitch.settled || piSwitch.want);
        if ((live && !piSwitch.error) || now - piSwitch.at > (piSwitch.error ? 6000 : 10000)) piSwitch = null;
      }
      const sw = piSwitch && !piSwitch.error ? piSwitch.kind : null;
      const curModel = pc.model && (pc.models || []).find((o) => piModelKey(o) === piModelKey(pc.model));
      pickModel.textContent = `${sw === "model" ? "switching…" : curModel?.name || pc.model?.id || chatModelLabel(m.model) || "Model"} ▾`;
      pickEffort.textContent = `${sw === "thinking" ? "switching…" : pc.thinking ? chatCap(pc.thinking) : m.effort ? chatCap(m.effort) : "Thinking"} ▾`;
      const err = piSwitch?.error ? `Not switched — ${piSwitch.error}` : "";
      for (const b of [pickModel, pickEffort]) { b.classList.toggle("chat-pick-off", !!why); b.classList.toggle("chat-pick-err", !!err && piSwitch.kind === (b === pickModel ? "model" : "thinking")); b.title = why || (b.classList.contains("chat-pick-err") ? err : b === pickModel ? "Switch Pi's model" : "Switch Pi's thinking level"); }
    } else {
    const mPend = pending("/model "), ePend = pending("/effort ");
    pickModel.textContent = `${mPend ? "switching…" : chatModelLabel(m.model) || "Model"} ▾`;
    pickEffort.textContent = `${ePend ? "switching…" : m.effort ? chatCap(m.effort) : "Effort"} ▾`;
    for (const b of [pickModel, pickEffort]) { b.classList.toggle("chat-pick-off", !!why); b.title = why || (b === pickModel ? "Switch model (/model)" : "Switch effort (/effort)"); }
    }
    if (menuKind && !menu.hidden) { const w = menu.querySelector(".chat-menu-why"); if (!!why !== !!w || (w && w.textContent !== why)) { const k = menuKind; menuKind = null; openMenu(k); } }
    const pm = m.permissionMode;
    permEl.textContent = pm ? CHAT_PERM_LABEL[pm] || pm : "";
    permEl.title = pm ? `Permission mode: ${pm} (Shift+Tab in the terminal cycles it)` : "";
    const c = s && s.context;
    if (c && Number.isFinite(c.pct)) {
      const pct = Math.max(0, Math.min(100, c.pct)), r = 7, len = 2 * Math.PI * r;
      ring.hidden = false;
      ring.className = `chat-ring${c.level === "hot" ? " chat-ring-hot" : c.level === "warn" ? " chat-ring-warn" : ""}`;
      ring.innerHTML = `<svg width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="${r}" class="chat-ring-bg"/><circle cx="9" cy="9" r="${r}" class="chat-ring-fg" stroke-dasharray="${(len * pct / 100).toFixed(2)} ${len.toFixed(2)}" transform="rotate(-90 9 9)"/></svg>`;
      ring.title = typeof contextLine === "function" ? contextLine(s) : `context ${Math.round(pct)}% used`;
    } else { ring.hidden = true; ring.innerHTML = ""; }
    // Pi stops through Hadron's extension; without it, Escape in its terminal.
    // codex: Escape, sent by the server only while its screen says "esc to interrupt".
    const working = s && s.state === "working" && (s.backend === "pi" ? !!s.piControl?.connected : s.backend === "codex" || !!m.conversationId);
    if (!working) stopping = 0;
    stopBtn.hidden = !working;
    stopBtn.disabled = !!stopping && Date.now() - stopping < 3000;
  };
  drawBar();
  const flush = () => { clearTimeout(timer); timer = null; if (local && !local.synced) sync(); };
  const focus = () => { try { if (!matchMedia("(pointer: coarse)").matches) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } } catch {} };
  drawOutbox();
  // Another tab of this browser saved this agent's draft (a storage event never fires in the
  // writing tab): what this tab calls "Draft synced" is checked against the record — the same
  // text stays synced, another text is the conflict notice (both offered), a cleared record
  // makes this tab's text unsynced again (sent from there, probably: this text stands).
  let checking = false, recheck = false;
  const onStorage = async (e) => {
    if (e.key !== `hadron-draft-${sessionId}` || !el.isConnected) return;
    if (!local || !local.synced || conflict) return;
    if (checking) { recheck = true; return; }
    checking = true;
    try {
      do {
        recheck = false;
        let d;
        try { const r = await fetch(api("/draft")); if (!r.ok) break; d = (await r.json()).draft; } catch { break; }
        if (!el.isConnected || !local || !local.synced || conflict) break;
        if (d && d.text === local.text) { if (d.revision > local.revision) local = { ...local, revision: d.revision }; continue; }
        if (!d) { local = { ...local, revision: 0, synced: false }; drawStatus(); schedule(); break; }
        local = { ...local, synced: false };
        conflict = { kind: "conflict", draft: d, sameDevice: d.deviceId === deviceId };
        drawNotice(); drawStatus(); break;
      } while (recheck);
    } finally { checking = false; }
  };
  window.addEventListener("storage", onStorage);
  const dispose = () => { document.removeEventListener("pointerdown", onDocDown, true); window.removeEventListener("storage", onStorage); };
  // ▷ Run: an idle-only entry — the server holds it until claude is at its
  // prompt with an empty box (a `!` line typed mid-turn would be a message).
  const run = (text) => choose(text);
  // "> " per line, a blank line after, at the caret — never sent.
  const quote = (text) => {
    let t = String(text || "").replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
    if (!t) return;
    if (t.length > CHAT_QUOTE_MAX) t = `${t.slice(0, CHAT_QUOTE_MAX)}…`;
    const q = t.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n") + "\n\n";
    if (recall) { ta.value = ""; recall = null; }
    const a = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, a);
    ta.focus();
    insertAtCaret(before && !before.endsWith("\n") ? `\n\n${q}` : before && !before.endsWith("\n\n") ? `\n${q}` : q);
    autosize();
  };
  // The live line's ways out of a block (renderChatView drawLive).
  const compactBlock = () => {
    if (!m.conversationId) return "No claude conversation in this agent";
    if (pending("/compact")) return "/compact is on its way — waiting for claude";
    return "";
  };
  const runCompact = () => { if (!compactBlock()) { enqueue("/compact"); drawOutbox(); } };
  const openModel = () => { if (menuKind !== "model") openMenu("model"); pickModel.focus(); };
  const c = { tick, flush, focus, dispose, run, sessionId, quote, compactBlock, runCompact, openModel, barBlock, empty: () => ta.value === "", input: ta };
  chatActiveComposer = c;
  chatComposerOf.set(root, c);
  return c;
}
document.addEventListener("visibilitychange", () => { if (document.hidden && chatActiveComposer) chatActiveComposer.flush(); });
window.addEventListener("pagehide", () => { if (chatActiveComposer) chatActiveComposer.flush(); });
