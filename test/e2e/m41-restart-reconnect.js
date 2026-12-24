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
 *
 * Run: node test/e2e/m41-restart-reconnect.js
 */
import { chromium } from "playwright";
import { writeFileSync, mkdirSync } from "fs";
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
    const restarting = env.restart({ signal, downMs: 6000 });
    const shown = await until(() => page.locator("#server-offline").isVisible(), 6000);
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
} catch (e) {
  r.fail(`unexpected error: ${e.stack || e.message}`);
} finally {
  if (browser) try { await browser.close(); } catch {}
  env.stop();
}

process.exit(r.finish() ? 0 : 1);
