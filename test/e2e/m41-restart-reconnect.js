/**
 * Module M41 — the dashboard across a server restart and a reload.
 *
 * Runs on a PRIVATE tmux server (bootWorkspace privateTmux) because it restarts
 * the Hadron server under an open page with harness restart().
 *
 *  1. Restart with the tab open (SIGTERM, then SIGKILL, 6 s down each): while
 *     the server is unreachable the top bar says so (#server-offline) and the
 *     deck is dimmed — the cards are the last picture, not live — the quota
 *     widget keeps its picture; once it is back the pill goes, the terminal
 *     shows what it showed (the agent's tmux pane outlived the server), the
 *     primary terminal and the shell tab are connected again with exactly one
 *     live WebSocket each.
 *  2. Artifact panel state is browser state that survives a reload and a
 *     restart: a collapsed folder group and an expanded folder artifact
 *     (collapsedArtFolders → ui state `artFolders`).
 *  3. Tabs named by index follow their artifact when the array changes under
 *     the page: `hadron artifacts unpin` of an earlier artifact while a later
 *     one is open keeps the open tab on its file — live (next poll), and across
 *     a reload whose array changed while the page was closed (ui state
 *     `artValues`). Before, the tab silently showed the next file over.
 *  4. Two dashboard tabs: a remap one tab broadcasts is not applied twice by
 *     the other.
 *     A tab still pending waits for a poll that STARTED after the message — a
 *     poll in flight may carry the array from before the sender's pin.
 *  5. Split layout: after an unpin from outside, the removed file's pane goes,
 *     the other panes stay (the same elements — nothing rebuilt) and each
 *     pane's × closes its own file. A removed file whose pane holds unsaved
 *     edits (dirty text editor, CSV in edit mode) keeps its pane — the same
 *     node, edits intact — through the next render and the next poll, until
 *     its × removes it.
 *  6. The "Server unreachable" pill needs 2 failed polls in a row; polls the
 *     server answers with an HTTP error say "Server error (HTTP 500)" /
 *     "Server refused the dashboard (HTTP 401)".
 *  7. A config.json that does not parse: GET /api/workspace says
 *     configProblem: true, the page loads without a dialog and makes no
 *     automatic group save, a #config-problem banner says so, a group the user
 *     creates is refused with an alert; the banner goes once the file parses.
 *  8. A folder artifact unpinned from outside drops its expand toggle
 *     (`dirart:<value>`) live and from the saved ui state.
 *  9. Split panes: a CSV pane's Save is conditional like the tab's (a change
 *     on disk brings the conflict dialog, the file is not overwritten); a
 *     cross-tab message that arrives before the poll and no longer names a
 *     dirty pane's tab orphans it like the poll path does; once the agent is
 *     archived its orphaned panes are released on the next poll — a text
 *     editor's unsaved text stays in its draft (M16), a CSV's edit-mode text
 *     goes with its pane.
 *  Also in 3: after the remap, an edit on disk still repaints the open file
 *  (the mtime watch reads the tab's key when it runs).
 *
 * Run: node test/e2e/m41-restart-reconnect.js
 */
import { chromium } from "playwright";
import { writeFileSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { bootWorkspace, authHeaders, reporter, waitPaneProvisioned } from "./harness.js";

const r = reporter("M41 Restart and reconnect");
const env = await bootWorkspace({ name: "m41", privateTmux: true });
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
let browser;

async function until(fn, timeoutMs, stepMs = 200) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch {}
    await wait(stepMs);
  }
  return null;
}

try {
  mkdirSync(join(env.ws, "out", "dir"), { recursive: true });
  for (const n of ["a", "b", "c"]) writeFileSync(join(env.ws, "out", `${n}.md`), `# doc ${n.toUpperCase()}\n\nbody of ${n}\n`);
  writeFileSync(join(env.ws, "out", "dir", "inner.md"), "# inner\n");
  const res = await fetch(`${env.baseUrl}/api/sessions`, {
    method: "POST", headers: authHeaders(env.token),
    body: JSON.stringify({
      name: "alpha", launchCommand: "shell",
      artifacts: [
        { type: "file", value: "out/a.md" },
        { type: "file", value: "out/b.md" },
        { type: "file", value: "out/c.md" },
        { type: "dir", value: "out/dir" },
      ],
    }),
  });
  r.ok(res.status === 201, `agent created (${res.status})`);

  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1300, height: 800 } });   // one context: section 4 opens a second tab in it
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__ws = [];
    const W = window.WebSocket;
    window.WebSocket = function (url, p) {
      const w = new W(url, p);
      const rec = { path: String(url).replace(/^.*\/ws\?/, "").replace(/token=[^&]*&?/, ""), open: false, closed: false };
      window.__ws.push(rec);
      w.addEventListener("open", () => { rec.open = true; });
      w.addEventListener("close", () => { rec.closed = true; });
      return w;
    };
    window.WebSocket.prototype = W.prototype;
    Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  });
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator('.dk[data-sid="alpha"]').click();
  await waitPaneProvisioned(`hadron-${env.wsName}-alpha`, 20000, env.tmuxSocket);
  await wait(1200);
  await page.locator("#terminal-container").click();
  await page.keyboard.type("echo MARK-$((40+2))\n");
  const termText = () => page.evaluate(() => {
    const b = term.buffer.active; let s = "";
    for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + "\n";
    return s;
  });
  r.ok(await until(async () => (await termText()).includes("MARK-42"), 5000), "terminal round-trips before the restart");
  await page.evaluate(() => createShellTab());
  await wait(2000);
  await page.evaluate(() => switchTab("terminal"));
  await wait(500);
  const liveWs = () => page.evaluate(() => window.__ws.filter((w) => w.open && !w.closed).map((w) => w.path));

  // ── 1. restart with the tab open ──
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    // The pill needs two failed polls in a row (3-s cadence): down long enough for both.
    const restarting = env.restart({ signal, downMs: 10000 });
    const shown = await until(() => page.locator("#server-offline").isVisible(), 10000);
    r.ok(shown, `${signal}: "Server unreachable" pill while the server is down`);
    r.ok(await page.evaluate(() => document.body.classList.contains("server-offline")
      && parseFloat(getComputedStyle(document.getElementById("deck-groups")).opacity) < 1), `${signal}: deck dimmed while down`);
    r.ok(await page.locator('.dk[data-sid="alpha"]').count() === 1, `${signal}: the last picture of the deck stays`);
    await restarting;
    const gone = await until(async () => !(await page.locator("#server-offline").isVisible()), 10000);
    r.ok(gone, `${signal}: the pill goes once the server answers again`);
    r.ok(!(await page.evaluate(() => document.body.classList.contains("server-offline"))), `${signal}: deck no longer dimmed`);
    const reconnected = await until(async () => {
      const live = await liveWs();
      return live.filter((p) => !/shell=/.test(p)).length === 1 && live.filter((p) => /shell=/.test(p)).length === 1;
    }, 15000);
    r.ok(reconnected, `${signal}: one live primary WebSocket and one shell-tab WebSocket (${JSON.stringify(await liveWs())})`);
    r.ok(await page.locator("#status").textContent() === "", `${signal}: terminal status clear (no "reconnecting")`);
    // The re-attached pty repaints the pane a moment after the socket opens.
    r.ok(await until(async () => (await termText()).includes("MARK-42"), 8000), `${signal}: the terminal still shows what it showed`);
  }
  await page.locator("#terminal-container").click();
  await page.keyboard.type("echo AFTER-$((1+1))\n");
  r.ok(await until(async () => (await termText()).includes("AFTER-2"), 5000), "keystrokes reach the pane after the restarts");

  // ── 2. folder collapse + dir artifact expansion survive a reload and a restart ──
  const fileGroup = page.locator('.af-group:not([data-af-default="closed"])').filter({ has: page.locator('.af[data-art-idx="0"]') }).first();
  await fileGroup.waitFor({ state: "visible", timeout: 5000 });
  const groupOpen = () => page.evaluate(() => {
    const row = document.querySelector('.af[data-art-idx="0"]');
    return row?.closest(".af-group")?.classList.contains("open");
  });
  r.ok(await groupOpen() === true, "the out/ folder group starts open");
  await fileGroup.locator(".af-group-hdr").first().click();
  r.ok(await groupOpen() === false, "collapsed by a click");
  const dirOpen = () => page.evaluate(() => [...(collapsedArtFolders.alpha || [])].some((k) => k.startsWith("dirart:")));
  await page.evaluate(() => toggleDirArtifact("alpha", sessions.find((x) => x.id === "alpha").artifacts.find((a) => a.type === "dir").value));
  await wait(300);
  const dirToggled = await dirOpen();
  r.ok(dirToggled, "the folder artifact toggled by a click");
  await page.reload({ waitUntil: "domcontentloaded" });
  await until(() => page.evaluate(() => typeof sessions !== "undefined" && sessions.length > 0), 8000);
  await wait(800);
  r.ok(await until(async () => (await groupOpen()) === false, 4000), "folder group still collapsed after a reload");
  r.ok(await dirOpen() === dirToggled, "folder artifact toggle kept across the reload");
  await env.restart({ signal: "SIGTERM" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await until(() => page.evaluate(() => typeof sessions !== "undefined" && sessions.length > 0), 8000);
  await wait(800);
  r.ok(await until(async () => (await groupOpen()) === false, 4000), "folder group still collapsed after a restart + reload");
  r.ok(await dirOpen() === dirToggled, "folder artifact toggle kept across the restart");

  // ── 3. index-named tabs follow their artifact ──
  const docShown = () => page.evaluate(() => {
    const vis = [...document.querySelectorAll("#ws-content h1")].filter((e) => e.offsetParent);
    return vis.map((e) => e.textContent).join("|");
  });
  await page.evaluate(() => switchTab("artifact:2"));
  r.ok(await until(async () => (await docShown()) === "doc C", 5000), "c.md open in its tab");
  let del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: "out/a.md" }),
  });
  r.ok(del.status === 200, `a.md unpinned from outside the page (${del.status})`);
  r.ok(await until(() => page.evaluate(() => activeTab === "artifact:1"), 6000), "the open tab now names c.md's new index");
  await page.evaluate(() => render());
  await wait(500);
  r.ok(await docShown() === "doc C", `a re-render still shows c.md (${await docShown()})`);
  r.ok(await page.evaluate(() => [...document.querySelectorAll(".wh-tab")].some((t) => /c\.md/.test(t.textContent))), "the tab is labelled c.md");
  // The mtime watch and the render callback read the tab's key when they run:
  // after the remap an edit on disk still repaints the open file.
  writeFileSync(join(env.ws, "out", "c.md"), "# doc C2\n\nbody of c\n");
  r.ok(await until(async () => (await docShown()) === "doc C2", 8000), `after the remap an on-disk edit of c.md repaints its tab (${await docShown()})`);
  writeFileSync(join(env.ws, "out", "c.md"), "# doc C\n\nbody of c\n");
  await until(async () => (await docShown()) === "doc C", 8000);

  // Closed page: the array changes, then the page loads with the saved state.
  await page.evaluate(() => switchTab("artifact:1"));
  await wait(300);
  await page.evaluate(() => saveUIState());
  await page.goto("about:blank");
  await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: "out/a.md" }),
  });
  del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: "out/b.md" }),
  });
  r.ok(del.status === 200, "b.md unpinned while the page was closed");
  await env.restart({ signal: "SIGTERM" });
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  r.ok(await until(async () => (await docShown()) === "doc C", 8000), `after the restart + load the saved tab still shows c.md (${await docShown()})`);
  r.ok(await page.evaluate(() => activeTab === "artifact:0"), "and names its index of today");

  // ── 4. two dashboard tabs: a remap one of them broadcasts is not remapped twice ──
  // [c, dir, a] → pin b → [c, dir, a, b], both tabs on b; unpin c → [dir, a, b].
  const page2 = await page.context().newPage();
  await page2.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page2.locator('.dk[data-sid="alpha"]').click();
  await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: "out/b.md" }),
  });
  const shownIn = (p) => p.evaluate(() => [...document.querySelectorAll("#ws-content h1")].filter((e) => e.offsetParent).map((e) => e.textContent).join("|"));
  await until(() => page.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).length === 4), 6000);
  await until(() => page2.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).length === 4), 6000);
  await page2.evaluate(() => switchTab("artifact:3"));
  r.ok(await until(async () => (await shownIn(page)) === "doc B" && (await shownIn(page2)) === "doc B", 6000), "both tabs show b.md");
  del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: "out/c.md" }),
  });
  r.ok(del.status === 200, "c.md unpinned from outside");
  await wait(8000);   // both tabs have polled (3 s) and broadcast at least twice
  const tabs = [await page.evaluate(() => activeTab), await page2.evaluate(() => activeTab)];
  r.ok(tabs.every((t) => t === "artifact:2"), `both tabs name b.md's new index (${tabs.join(", ")})`);
  const shown = [await shownIn(page), await shownIn(page2)];
  r.ok(shown.every((t) => t === "doc B"), `both tabs still show b.md (${shown.join(", ")})`);
  await page2.close();

  // ── 4b. a tab named for a pin this page has not polled yet waits for the poll ──
  // The sessions poll is held while d.md is pinned and another tab's message
  // names it: the tab is pending (not dropped, not opened on a wrong index),
  // and opens on d.md once the held poll answers.
  // The held poll was answered by the server BEFORE the pin and is delivered
  // after the message: it is stale, so the pending tab waits for a poll that
  // started after the message (it is neither dropped nor opened by it).
  writeFileSync(join(env.ws, "out", "d.md"), "# doc D\n\nbody of d\n");
  const held = [];
  let holding = true;
  await page.route("**/api/sessions", async (route) => {
    if (!holding) return route.continue();
    const resp = await route.fetch();   // the server's answer at the poll's start
    held.push({ route, resp });
  });
  await until(() => held.length > 0, 5000);   // a poll in flight, already answered without d.md
  await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: "out/d.md" }),
  });
  const pending = await page.evaluate(() => {
    const arts = sessions.find((s) => s.id === "alpha").artifacts;
    const bVal = arts.find((a) => /b\.md$/.test(a.value)).value;
    const dVal = bVal.replace(/b\.md$/, "d.md");
    const before = arts.some((a) => a.value === dVal);
    uiSync.onmessage({ data: { sessionId: "alpha", activeTab: "artifact:3", layoutMode: "tabs", openTabs: ["artifact:2", "artifact:3"], artValues: { 2: bVal, 3: dVal } } });
    return { before, pending: !!pendingArtTabs.alpha?.values?.has(dVal), open: [...(openTabsPerSession.alpha || [])].includes("artifact:3") };
  });
  r.ok(!pending.before && pending.pending && !pending.open, `cross-tab: d.md unknown to this page is pending, no tab opened on index 3 (${JSON.stringify(pending)})`);
  holding = false;
  for (const { route, resp } of held.splice(0)) await route.fulfill({ response: resp });
  await page.unroute("**/api/sessions");
  await wait(150);
  const afterStale = await page.evaluate(() => ({ pending: !!pendingArtTabs.alpha?.values?.size, open: [...(openTabsPerSession.alpha || [])].includes("artifact:3") }));
  r.ok(afterStale.pending || afterStale.open, `cross-tab: a poll that started before the message does not drop the pending tab (${JSON.stringify(afterStale)})`);
  r.ok(await until(async () => (await shownIn(page)) === "doc D", 8000), `cross-tab: the pending tab opens on d.md after the poll (${await shownIn(page)})`);
  r.ok(await page.evaluate(() => activeTab === "artifact:3" && openTabsPerSession.alpha.has("artifact:3")), "cross-tab: and names its index");
  del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: "out/d.md" }),
  });
  r.ok(del.status === 200, "d.md unpinned again");
  await until(() => page.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).length === 3), 6000);

  // ── 5. split layout: panes follow a remap without being rebuilt ──
  // [dir, a, b] → pin c → [dir, a, b, c]; a, b, c open as split panes; unpin a
  // → [dir, b, c]: a's pane goes, b's and c's stay (same elements), and each
  // pane's × closes its own file.
  await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: "out/c.md" }),
  });
  await until(() => page.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).length === 4), 6000);
  await page.evaluate(() => { for (const i of [1, 2, 3]) switchTab(`artifact:${i}`); cycleLayout(); });
  const paneDocs = () => page.evaluate(() => [...document.querySelectorAll(".split-pane-wrap")]
    .map((w) => w.querySelector("h1")?.textContent).filter(Boolean).sort().join("|"));
  r.ok(await until(async () => (await paneDocs()) === "doc A|doc B|doc C", 6000), `split: a, b and c as panes (${await paneDocs()})`);
  await page.evaluate(() => {
    for (const w of document.querySelectorAll(".split-pane-wrap")) if (/doc [BC]/.test(w.querySelector("h1")?.textContent || "")) w.querySelector(".split-pane").__kept = true;
  });
  del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, {
    method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: "out/a.md" }),
  });
  r.ok(del.status === 200, "a.md unpinned from outside while split");
  r.ok(await until(async () => (await paneDocs()) === "doc B|doc C", 8000), `split: the removed file's pane is gone (${await paneDocs()})`);
  r.ok(await page.evaluate(() => [...document.querySelectorAll(".split-pane")].filter((p) => p.__kept).length === 2), "split: the other panes were not rebuilt");
  await page.evaluate(() => {
    const w = [...document.querySelectorAll(".split-pane-wrap")].find((x) => x.querySelector("h1")?.textContent === "doc B");
    w.querySelector(".split-pane-close").click();
  });
  await wait(400);
  r.ok(await paneDocs() === "doc C", `split: b's × closed b, c stays (${await paneDocs()})`);
  r.ok(await page.evaluate(() => { const o = openTabsPerSession.alpha; return o.has("artifact:2") && !o.has("artifact:1"); }), "split: the open set names c's index, not b's");

  // Unsaved edits on files unpinned from outside: a text file with a dirty
  // editor and a CSV in edit mode keep their panes (orphaned, no tab behind
  // them) through the remap, the next render and the next poll; × removes them.
  writeFileSync(join(env.ws, "out", "e.txt"), "plain e\n");
  writeFileSync(join(env.ws, "out", "f.csv"), "k,v\n1,2\n");
  for (const v of ["out/e.txt", "out/f.csv"]) {
    await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, { method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: v }) });
  }
  await until(() => page.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).length === 5), 6000);
  await page.evaluate(() => { switchTab("artifact:3"); switchTab("artifact:4"); });
  const txtArea = page.locator(".split-pane-wrap .text-edit-area");
  r.ok(await until(async () => (await txtArea.count()) === 1, 6000), "split: e.txt opens in the text editor");
  await txtArea.fill("plain e\nUNSAVED-TEXT\n");
  const csvEdit = page.locator('.split-pane-wrap .csv-toggle-btn[data-mode="edit"]');
  r.ok(await until(async () => (await csvEdit.count()) === 1, 6000), "split: f.csv shows its table");
  await csvEdit.click();
  await page.locator(".split-pane-wrap .csv-edit-area").fill("k,v\n1,2\nUNSAVED,CSV\n");
  await page.evaluate(() => { for (const a of document.querySelectorAll(".split-pane-wrap .text-edit-area, .split-pane-wrap .csv-edit-area")) a.closest(".split-pane-wrap").__dirtyPane = true; });
  for (const v of ["out/e.txt", "out/f.csv"]) {
    del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, { method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: v }) });
    r.ok(del.status === 200, `${v} unpinned from outside while it holds unsaved edits`);
  }
  const orphans = () => page.evaluate(() => [...document.querySelectorAll(".split-pane-wrap")].filter((w) => w.isConnected && w.offsetParent && w.dataset.tabId === "").map((w) => ({
    same: !!w.__dirtyPane, text: w.querySelector(".text-edit-area")?.value || null, csv: w.querySelector(".csv-edit-area")?.value || null,
  })));
  const bothKept = (o) => o.length === 2 && o.every((x) => x.same) && o.some((x) => x.text?.includes("UNSAVED-TEXT")) && o.some((x) => x.csv?.includes("UNSAVED,CSV"));
  r.ok(await until(async () => (await page.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).length === 3)) && bothKept(await orphans()), 8000), `split: both dirty panes kept after the poll, edits intact (${JSON.stringify(await orphans())})`);
  await page.evaluate(() => render());
  await wait(300);
  r.ok(bothKept(await orphans()), `split: both still there (same nodes, text and CSV edits) after the next render (${JSON.stringify(await orphans())})`);
  await wait(3500);
  r.ok(bothKept(await orphans()), "split: and after the next poll");
  r.ok(await paneDocs() === "doc C", `split: c's pane unaffected (${await paneDocs()})`);
  await page.evaluate(() => { for (const w of [...document.querySelectorAll(".split-pane-wrap")].filter((x) => x.dataset.tabId === "")) w.querySelector(".split-pane-close").click(); });
  await page.evaluate(() => render());
  await wait(300);
  r.ok((await orphans()).length === 0 && await page.evaluate(() => orphanSplitPanes.size === 0), "split: each orphan's × removes it for good");
  await page.evaluate(() => { cycleLayout(); cycleLayout(); });

  // ── 6. the offline pill: one failed poll is no outage; an HTTP error says so ──
  await page.evaluate(() => {
    window.__pillSeen = [];
    const el = document.getElementById("server-offline");
    new MutationObserver(() => { if (!el.hidden) window.__pillSeen.push(el.textContent); })
      .observe(el, { attributes: true, childList: true, characterData: true, subtree: true });
  });
  let failLeft = 1, failStatus = 500;
  await page.route("**/api/sessions", (route) => {
    if (failLeft > 0) { failLeft--; return route.fulfill({ status: failStatus, contentType: "application/json", body: "{}" }); }
    return route.continue();
  });
  await wait(7000);
  r.ok(await page.evaluate(() => window.__pillSeen.length === 0), `one failed poll raises no pill (${await page.evaluate(() => JSON.stringify(window.__pillSeen))})`);
  failLeft = 1e9;
  r.ok(await until(async () => (await page.locator("#server-offline").isVisible()) && (await page.locator("#server-offline").textContent()) === "Server error (HTTP 500)", 9000),
    `polls answered 500 → "Server error (HTTP 500)" (${await page.locator("#server-offline").textContent()})`);
  failStatus = 401;
  r.ok(await until(async () => (await page.locator("#server-offline").textContent()) === "Server refused the dashboard (HTTP 401)", 6000),
    `polls answered 401 → its own wording (${await page.locator("#server-offline").textContent()})`);
  failLeft = 0;
  r.ok(await until(async () => !(await page.locator("#server-offline").isVisible()), 6000), "the pill goes on the next answered poll");
  await page.unroute("**/api/sessions");

  // ── 7. a broken config.json: no dialog on load or on automatic saves, one quiet banner ──
  const CONFIG = join(env.ws, ".hadron", "config.json");
  const cfgText = readFileSync(CONFIG, "utf-8");
  writeFileSync(CONFIG, "");
  const dialogs = [], patches = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); d.dismiss().catch(() => {}); });
  page.on("request", (q) => { if (q.method() === "PATCH" && /\/api\/workspace$/.test(q.url())) patches.push(q.url()); });
  const wsInfo = await (await fetch(`${env.baseUrl}/api/workspace`, { headers: authHeaders(env.token) })).json();
  r.ok(wsInfo.configProblem === true && !("groups" in wsInfo), `GET /api/workspace says configProblem: true (${JSON.stringify(Object.keys(wsInfo))})`);
  await page.reload({ waitUntil: "domcontentloaded" });
  await until(() => page.evaluate(() => typeof sessions !== "undefined" && sessions.length > 0), 8000);
  await wait(1500);
  r.ok(dialogs.length === 0, `no dialog on load (${JSON.stringify(dialogs)})`);
  r.ok(patches.length === 0, `no automatic group save while the config is broken (${patches.length} PATCH)`);
  r.ok(await page.locator("#config-problem").isVisible(), "a banner says the workspace config does not parse");
  await page.evaluate(() => syncGroupList());
  await wait(800);
  r.ok(dialogs.length === 0 && patches.length === 0, "an automatic sync stays silent");
  await page.evaluate(() => createEmptyGroup("Brand New"));
  await until(() => dialogs.length > 0, 4000);
  r.ok(dialogs.length === 1 && /^Groups not saved: \.hadron\/config\.json is empty/.test(dialogs[0]), `a group the user creates is refused out loud (${JSON.stringify(dialogs)})`);
  writeFileSync(CONFIG, cfgText);
  r.ok(await until(async () => !(await page.locator("#config-problem").isVisible()), 15000), "the banner goes once the file parses again");

  // ── 8. a folder unpinned from outside drops its expand toggle ──
  await page.evaluate(() => { const d = sessions.find((x) => x.id === "alpha").artifacts.find((a) => a.type === "dir"); if (!collapsedArtFolders.alpha?.has(`dirart:${d.value}`)) toggleDirArtifact("alpha", d.value); });
  await wait(300);
  r.ok(await dirOpen(), "the folder artifact is toggled");
  del = await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, { method: "DELETE", headers: authHeaders(env.token), body: JSON.stringify({ value: "out/dir" }) });
  r.ok(del.status === 200, "the folder unpinned from outside the page");
  r.ok(await until(async () => !(await dirOpen()), 8000), "its dirart: toggle is dropped on the next poll");
  r.ok(await until(() => page.evaluate(() => !JSON.stringify(JSON.parse(localStorage.getItem("hadron-ui-state") || "{}").artFolders?.alpha || []).includes("dirart:")), 4000), "and from the saved ui state (artFolders)");

  // ── 9. split panes: a CSV pane saves conditionally; a cross-tab message
  // before the poll orphans a dirty pane; an archived agent's orphans go ──
  writeFileSync(join(env.ws, "out", "g.csv"), "k,v\n1,2\n");
  writeFileSync(join(env.ws, "out", "h.txt"), "plain h\n");
  for (const v of ["out/g.csv", "out/h.txt"]) {
    await fetch(`${env.baseUrl}/api/sessions/alpha/artifacts`, { method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: v }) });
  }
  // [b, c, g, h] after section 8 dropped the folder
  await until(() => page.evaluate(() => (sessions.find((s) => s.id === "alpha")?.artifacts || []).some((a) => /h\.txt$/.test(a.value))), 6000);
  const idxOf = (re) => page.evaluate((src) => sessions.find((s) => s.id === "alpha").artifacts.findIndex((a) => new RegExp(src).test(a.value)), re);
  const gi = await idxOf("g\\.csv$"), hi = await idxOf("h\\.txt$");
  await page.evaluate(([g, h]) => { switchTab(`artifact:${g}`); switchTab(`artifact:${h}`); if (layoutMode === "tabs") cycleLayout(); }, [gi, hi]);
  const gEdit = page.locator('.split-pane-wrap .csv-toggle-btn[data-mode="edit"]');
  r.ok(await until(async () => (await gEdit.count()) === 1, 6000), "9: g.csv opens as a split pane");
  await gEdit.click();
  await page.locator(".split-pane-wrap .csv-edit-area").fill("k,v\n1,2\nMINE,1\n");
  writeFileSync(join(env.ws, "out", "g.csv"), "k,v\nDISK,9\n");   // the file changes on disk under the pane
  await page.locator(".split-pane-wrap .csv-edit-save").click();
  r.ok(await until(() => page.locator(".editor-conflict-overlay").isVisible(), 5000), "9: the CSV pane's Save is conditional — a change on disk brings the conflict dialog");
  r.ok(readFileSync(join(env.ws, "out", "g.csv"), "utf-8") === "k,v\nDISK,9\n", "9: and the file on disk is not overwritten");
  await page.evaluate(() => document.querySelector(".editor-conflict-overlay")?.remove());

  // A cross-tab message that no longer lists g.csv's tab, delivered while the
  // page's polls are held: the dirty pane is orphaned (same node, edits kept).
  const txt = page.locator(".split-pane-wrap .text-edit-area");
  r.ok(await until(async () => (await txt.count()) === 1, 6000), "9: h.txt opens in the text editor");
  await txt.fill("plain h\nUNSAVED-H\n");
  await page.evaluate(() => { for (const a of document.querySelectorAll(".split-pane-wrap .csv-edit-area")) a.closest(".split-pane-wrap").__g = true; });
  await page.route("**/api/sessions", () => {});   // no poll answers meanwhile
  await wait(3500);
  const crossTab = await page.evaluate(([g, h]) => {
    const arts = sessions.find((s) => s.id === "alpha").artifacts;
    const keep = arts.map((a, i) => i).filter((i) => i !== g);
    const artValues = Object.fromEntries(keep.map((i) => [i, arts[i].value]));
    uiSync.onmessage({ data: { sessionId: "alpha", activeTab: `artifact:${h}`, layoutMode, openTabs: [`artifact:${h}`], artValues } });
    const w = [...orphanSplitPanes].find((x) => x.__g);
    return { orphaned: !!w, connected: !!w?.isConnected, csv: w?.querySelector(".csv-edit-area")?.value || null };
  }, [gi, hi]);
  r.ok(crossTab.orphaned && crossTab.connected && /MINE,1/.test(crossTab.csv || ""), `9: a cross-tab message before the poll orphans the dirty CSV pane, edits kept (${JSON.stringify(crossTab)})`);

  // The cross-tab message made h.txt the active tab and its pane is rebuilt for
  // it (the textarea sits in the artifact pool meanwhile): wait for the pane to
  // hold the editor again, unsaved text restored, before orphaning it by hand.
  // The polls stay held until the archive so nothing rebuilds it in between.
  r.ok(await until(() => page.evaluate(() => [...document.querySelectorAll(".split-pane-wrap .text-edit-area")].filter((t) => /UNSAVED-H/.test(t.value)).length === 1), 8000),
    "9: h.txt's pane is back after the cross-tab rebuild, unsaved text in it");
  // The agent is archived: the text editor's pane is released on the next poll
  // (its unsaved text is in its draft — M16 recovery); the CSV's edit-mode text
  // has no draft, so its pane is kept (stranded) with a note and a message, and
  // shows beside the next agent opened until its × closes it.
  const hPath = await page.evaluate((h) => sessions.find((s) => s.id === "alpha").artifacts[h].value, hi);
  await page.evaluate(() => {   // h.txt's pane orphaned too (its tab named nowhere)
    for (const w of document.querySelectorAll(".split-pane-wrap")) if (w.querySelector(".text-edit-area")) { w.dataset.tabId = ""; orphanSplitPanes.add(w); }
  });
  const orphanKinds = await page.evaluate(() => [...orphanSplitPanes].map((w) => (w.querySelector(".text-edit-area") ? "text" : w.querySelector("[data-csv-host]") ? "csv" : "other") + (w.isConnected ? "" : ":detached")));
  r.ok(orphanKinds.length === 2, `9: two orphaned panes before the archive (${JSON.stringify(orphanKinds)})`);
  // The CSV pane goes Edit → Preview → Edit → Preview: its unsaved text now
  // lives in the preview's buffer (no textarea), and was rebuilt into a fresh
  // textarea on the way — neither may read as "saved".
  const flips = await page.evaluate(async () => {
    const w = [...orphanSplitPanes].find((x) => x.__g);
    const out = [];
    for (const m of ["preview", "edit", "preview"]) {
      w.querySelector(`.csv-toggle-btn[data-mode="${m}"]`)?.click();
      await new Promise((r) => setTimeout(r, 50));
      out.push(m === "edit" ? (w.querySelector(".csv-edit-area")?.value || "") : String(!w.querySelector(".csv-edit-area")));
    }
    return out;
  });
  r.ok(flips[0] === "true" && /MINE,1/.test(flips[1]) && flips[2] === "true", `9: the CSV pane flipped Edit → Preview → Edit → Preview, its text carried along (${JSON.stringify(flips)})`);
  // Another file's draft that cannot be stored (over DRAFT_MAX_BYTES): it must
  // not strand the h.txt pane, whose own draft stores fine.
  await page.evaluate(() => editorDrafts.set("/m41/not-in-any-pane.txt", { content: "x".repeat(DRAFT_MAX_BYTES + 10), baseline: "", baselineRev: null }));
  const arch = await fetch(`${env.baseUrl}/api/sessions/alpha`, { method: "DELETE", headers: authHeaders(env.token) });
  r.ok(arch.ok, `9: alpha archived (${arch.status})`);
  await page.unroute("**/api/sessions");
  let sawWarn = false;
  const strandedOk = await until(async () => {
    const st = await page.evaluate(() => {
      const ws = [...orphanSplitPanes];
      return { n: ws.length, g: ws.length === 1 && !!ws[0].__g && ws[0].dataset.stranded === "1", csv: ws[0]?.querySelector(".csv-root")?.textContent || "", note: ws[0]?.querySelector(".split-pane-note")?.textContent || "", warn: !!document.querySelector(".center-notif.cn-warn"), txt: ws.some((w) => w.querySelector(".text-edit-area")) };
    });
    if (st.warn) sawWarn = true;
    return st.g && !st.txt && /MINE/.test(st.csv) && /Unsaved edits kept here/.test(st.note) && sawWarn;
  }, 8000, 100);
  r.ok(strandedOk, `9: the text pane is released (another file's undurable draft strands nothing else); the CSV pane in PREVIEW mode with unsaved text is kept, with a note and a message (warn seen: ${sawWarn})`);
  const draft = await page.evaluate((p) => localStorage.getItem(`hadron-draft:${p}`), hPath);
  r.ok(/UNSAVED-H/.test(draft || ""), "9: the text editor's unsaved text survives as its draft (reopening the file restores it)");
  await wait(3500);
  r.ok(await page.evaluate(() => orphanSplitPanes.size === 1), "9: the kept CSV pane survives the next polls");
  // A new agent opened in a split layout: the kept pane is shown beside it; × closes it.
  const mk = await fetch(`${env.baseUrl}/api/sessions`, { method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ name: "gamma", launchCommand: "shell", cwd: env.ws }) });
  const gammaId = (await mk.json()).id;
  r.ok(mk.status === 201 && gammaId, `9: a second agent created (${mk.status})`);
  await until(() => page.evaluate((id) => sessions.some((s) => s.id === id), gammaId), 6000);
  await page.evaluate((id) => { switchSession(id); if (layoutMode === "tabs") cycleLayout(); else renderWorkContent(); }, gammaId);
  const strandedPane = page.locator('.split-pane-wrap[data-stranded="1"]');
  r.ok(await until(async () => (await strandedPane.count()) === 1 && await strandedPane.isVisible(), 6000), "9: the kept pane shows beside the next agent");
  await strandedPane.locator('.csv-toggle-btn[data-mode="edit"]').click();
  r.ok(/MINE,1/.test(await strandedPane.locator(".csv-edit-area").inputValue()), "9: its Edit mode holds the unsaved text intact");
  await strandedPane.locator(".split-pane-close").click();
  r.ok(await until(() => page.evaluate(() => orphanSplitPanes.size === 0 && !document.querySelector('.split-pane-wrap[data-stranded="1"]')), 4000), "9: its × closes it");
} catch (e) {
  r.fail(`unexpected error: ${e.stack || e.message}`);
} finally {
  if (browser) try { await browser.close(); } catch {}
  env.stop();
}

process.exit(r.finish() ? 0 : 1);
