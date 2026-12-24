/**
 * Module M45 — composer conveniences under the chat view (client/chat.js).
 *
 * Alpha runs the M33 fixture (test/e2e/fixtures/claude-m33.sh, a process named
 * claude logging what it is typed); Beta runs the M34 fixture (claude's Bash
 * permission dialog, logging every key).
 *   - prompt recall: ↑ in an EMPTY composer brings back this conversation's
 *     prompts newest first, ↑ again further back, ↓ forward and back to empty;
 *     nothing while the IME composes; with typed text ↑ only moves the caret;
 *     an edit makes the text an ordinary draft (synced), and ↑ then recalls
 *     nothing. Queued messages come first: ↑ takes back the NEWEST queued row,
 *     ↑ again the next one (put above with a blank line — order kept), each
 *     DELETEd exactly once, nothing typed into the pane; "Took back N queued
 *     messages · Re-queue" queues the composer's text again as one entry, an
 *     edit takes the line away; a DELETE that fails stops it with what was taken
 *     kept in the composer
 *   - draft convergence: a PATCH held on the wire (route delayed) while the
 *     composer is cleared or the text is sent → the record ends cleared, no
 *     "Draft changed on another device"; a 409 carrying this device's id is
 *     adopted and resent only when the text is what THIS tab last sent —
 *     another tab's text is "Draft changed in another tab" with Use this tab /
 *     Use other tab; two pages of one context: a tab says "Draft synced" only
 *     for the record's text, the other offers the choice, nothing lost; a draft
 *     over 256 KB is "Draft too long to sync", no PATCH, no retry
 *   - Quote: a selection in a reply or a prompt bubble shows "Quote"; a click
 *     (or Enter on the focused button) puts "> " lines + a blank line in the
 *     composer, nothing sent; `<img onerror>` in the selection is inert text; a
 *     selection over two messages offers no Quote; capped at 4000 chars + "…";
 *     the button goes when the selection collapses or leaves the conversation,
 *     and on a scroll of the list (back once the scroll is quiet)
 *   - large paste: over 8000 chars / 120 lines goes to the upload route; it
 *     refuses text/plain today (415) → the text is inserted at the caret as the
 *     browser would have, saved as the draft, no error shown, and later large
 *     pastes in the page are left to the browser; another failure inserts it
 *     too with a line saying why — after a switch to another agent it lands in
 *     that agent's draft; with an upload that answers (route stubbed) the
 *     path is inserted and "Pasted N lines as <path> · Undo" puts the text back
 *   - blocked with no dialog: "Context full" → "Run /compact" (an idle-only
 *     outbox entry, sent only on the click), "Login needed" → Open Primary,
 *     "Usage limit" → "Choose another model" opens the model picker; a codex
 *     agent gets no /compact button and a disabled picker button with the reason
 *   - permission card: options stacked as full-width rows (number, label, scope
 *     detail under it); digits 1-9 and Esc answer ONLY while focus is inside the
 *     card (a click on it, Shift+Tab from the composer) — the hint "1-9 answer ·
 *     Esc cancel" shows then; a key with focus on the reply text, a file-panel
 *     button, a menu, a selection with Quote up, or typed into the empty composer
 *     is no answer; auto-repeat answers once; after an answer one line
 *     "Answered: <label>" stands in its place; the focus never carries over to
 *     the next showing (the same dialog again after a key answer, a 409 with
 *     another dialog); a click on the card's text gives it no focus, and a
 *     selection inside it turns the keys off
 *
 * Run: node test/e2e/m45-chat-composer.js
 */
import { chromium } from "playwright";
import { writeFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, chmodSync, rmSync } from "fs";
import { execFileSync } from "child_process";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { bootWorkspace, authHeaders, reporter, screenshotDir, waitPaneProvisioned } from "./harness.js";
import { claudeProjectDir } from "../../server/resume.js";

const r = reporter("M45 chat composer");
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-m45-claude-"));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const SID_A = randomUUID(), SID_B = randomUUID();
const now = () => new Date().toISOString();
const rec = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: now(), ...o }) + "\n";
const user = (text) => rec({ type: "user", message: { role: "user", content: text } });
const asst = (id, text) => rec({ type: "assistant", effort: "medium", message: { id, role: "assistant", content: [{ type: "text", text }], model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: "end_turn" } });
const FIXDIR = mkdtempSync(join(tmpdir(), "hadron-m45-fix-"));
const FIX_A = join(FIXDIR, "a", "claude"), FIX_B = join(FIXDIR, "b", "claude");
mkdirSync(join(FIXDIR, "a")); mkdirSync(join(FIXDIR, "b"));
const LOG_A = join(FIXDIR, "a.log"), LOG_B = join(FIXDIR, "b.log");
writeFileSync(FIX_A, readFileSync(new URL("./fixtures/claude-m33.sh", import.meta.url), "utf-8")); chmodSync(FIX_A, 0o755);
writeFileSync(FIX_B, readFileSync(new URL("./fixtures/claude-m34.sh", import.meta.url), "utf-8")); chmodSync(FIX_B, 0o755);
const P1 = "第一个问题 alpha", P2 = "second prompt <img src=x onerror=window.__pwn=1>", P3 = "第三个 newest";
const IMG = `<img src=x onerror="window.__pwn=2">`;
const LONG = "lorem ".repeat(800).trim();
let transcriptA;

const env = await bootWorkspace({
  name: "m45",
  seed(ws) {
    const dir = join(CONFIG, "projects", claudeProjectDir(ws));
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(ws, ".hadron", "agents"), { recursive: true });
    for (const [id, name, sid] of [["alpha", "Alpha", SID_A], ["beta", "Beta", SID_B]]) {
      writeFileSync(join(ws, ".hadron", "agents", `${id}.json`), JSON.stringify({
        id, name, group: "Workers", cwd: ws,
        runtime: { desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now(), sessionId: sid, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() },
      }, null, 2));
    }
    transcriptA = join(dir, `${SID_A}.jsonl`);
    writeFileSync(transcriptA, user(P1) + asst("m1", "回答一") + user(P2) + asst("m2", `Here: \`${IMG}\` done.`) + user(P3) + asst("m3", LONG));
    writeFileSync(join(dir, `${SID_B}.jsonl`), user("删掉 zz.txt") + asst("b1", "好的，我来删。"));
  },
});
let browser;
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await fn()) return true; await wait(200); }
  return fn();
}
const api = (method, path, body) => fetch(`${env.baseUrl}${path}`, { method, headers: authHeaders(env.token), ...(body ? { body: JSON.stringify(body) } : {}) });
const sessOf = async (id) => (await (await api("GET", "/api/sessions")).json()).find((s) => s.id === id);
const outbox = async () => (await (await api("GET", "/api/sessions/alpha/outbox")).json()).outbox;
const draft = async () => (await (await api("GET", "/api/sessions/alpha/draft")).json()).draft;
const typedA = () => (existsSync(LOG_A) ? readFileSync(LOG_A, "utf-8") : "").replace(/\x1b\[20[01]~/g, "").split("\n").filter(Boolean);
const keysB = () => (existsSync(LOG_B) ? readFileSync(LOG_B, "utf-8") : "").split("\n").filter(Boolean);
const tmuxOf = (id) => `hadron-${env.wsName}-${id}`;
const tmux = (args) => execFileSync("tmux", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, TMUX: undefined } }).trim();

try {
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } }); // one context: a second tab shares its storage
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  // every outbox request the page makes (method + url + body)
  const reqs = [];
  page.on("request", (q) => { if (/\/api\/sessions\/alpha\/(outbox|message)/.test(q.url())) reqs.push({ method: q.method(), url: q.url(), body: q.postData() }); });
  // a sessions-list override for alpha (the blocked reasons with no dialog)
  let override = null;
  await page.route((u) => new URL(u).pathname === "/api/sessions", async (rt) => {
    const resp = await rt.fetch();
    if (!override) return rt.fulfill({ response: resp });
    const j = await resp.json();
    rt.fulfill({ response: resp, json: Array.isArray(j) ? j.map((s) => (s.id === "alpha" ? { ...s, ...override } : s)) : j });
  });

  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.bringToFront();
  const start = async (id, cmd) => {
    await page.locator(`.dk[data-sid="${id}"]`).waitFor({ state: "visible", timeout: 10000 });
    await page.locator(`.dk[data-sid="${id}"]`).first().click();
    r.ok(await until(() => { try { tmux(["has-session", "-t", tmuxOf(id)]); return true; } catch { return false; } }), `${id}'s tmux session exists`);
    r.ok(await waitPaneProvisioned(tmuxOf(id)), `…and its pane is the provisioned shell`);
    tmux(["send-keys", "-t", tmuxOf(id), cmd, "Enter"]);
    r.ok(await until(() => tmux(["display-message", "-t", tmuxOf(id), "-p", "#{pane_current_command}"]) === "claude"), `…a process named claude runs in ${id}'s pane`);
  };
  await start("alpha", `exec ${FIX_A} ${transcriptA} ${LOG_A}`);
  r.ok(await until(async () => (await sessOf("alpha"))?.state === "idle"), "alpha reads idle");
  await page.locator("#af-chat-btn").click();
  const chat = page.locator("#chat-container");
  const ta = chat.locator(".chat-input");
  await ta.waitFor({ state: "visible", timeout: 5000 });
  r.ok(await until(async () => (await chat.locator(".ci-user").count()) === 3), "the chat paints the three seeded prompts");
  await ta.focus();

  // ── 1. prompt recall ──
  await ta.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", isComposing: true, bubbles: true, cancelable: true })));
  r.ok((await ta.inputValue()) === "", "↑ while the IME composes recalls nothing");
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === P3, 2000), `↑ in an empty composer → the newest prompt ("${await ta.inputValue()}")`);
  await ta.press("ArrowUp");
  r.ok((await ta.inputValue()) === P2, "↑ again → the one before (its <img> as text)");
  await ta.press("ArrowUp");
  r.ok((await ta.inputValue()) === P1, "↑ again → the oldest");
  await ta.press("ArrowUp");
  r.ok((await ta.inputValue()) === P1, "↑ at the oldest stays there");
  await ta.press("ArrowDown");
  r.ok((await ta.inputValue()) === P2, "↓ comes forward");
  await ta.press("ArrowDown"); await ta.press("ArrowDown");
  r.ok((await ta.inputValue()) === "", "↓ past the newest → back to empty");
  r.ok(!(await draft()), "…recalling saved no draft");
  r.ok(await page.evaluate(() => window.__pwn === undefined), "no <img onerror> ran");
  // an edit ends recall: the text is an ordinary draft
  await ta.press("ArrowUp");
  await ta.press("End");
  await ta.type("!", { delay: 20 });
  r.ok(await until(async () => (await draft())?.text === `${P3}!`, 5000), "an edit makes the recalled text a draft (synced)");
  await ta.press("ArrowUp");
  r.ok((await ta.inputValue()) === `${P3}!`, "…and ↑ then recalls nothing (recall mode ended)");
  // typed text: ↑ moves the caret only
  await ta.fill("abc");
  await ta.press("End");
  await ta.press("ArrowUp");
  r.ok((await ta.inputValue()) === "abc" && (await ta.evaluate((el) => el.selectionStart)) === 0, "↑ with typed text moves the caret to the start, nothing recalled");
  await ta.fill("");
  r.ok(await until(async () => !(await draft()), 5000), "the draft is cleared again");

  // queued rows are taken back first
  const row = chat.locator(".ob-row:not(.ob-merge)");
  await api("PATCH", "/api/sessions/alpha", { state: "blocked" });
  await ta.type("排队一", { delay: 20 }); await ta.press("Enter");
  await ta.type("排队二", { delay: 20 }); await ta.press("Enter");
  r.ok(await until(async () => (await row.count()) === 2 && (await outbox()).filter((e) => e.state === "queued").length === 2), "two messages queued while blocked");
  reqs.length = 0;
  await ta.focus();
  const pnote = chat.locator(".chat-paste-note");
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "排队二" && (await row.count()) === 1), `↑ in the empty composer takes back the NEWEST queued message only ("${await ta.inputValue()}", ${await row.count()} still queued)`);
  r.ok(await until(async () => /^Took back 1 queued message · Re-queue$/.test((await pnote.textContent().catch(() => "")) || ""), 2000), `…"${await pnote.textContent().catch(() => "")}" under the composer`);
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "排队一\n\n排队二" && (await row.count()) === 0), `↑ again takes the next one, above with a blank line ("${await ta.inputValue()}")`);
  r.ok(/^Took back 2 queued messages · Re-queue$/.test((await pnote.textContent().catch(() => "")) || ""), `…"${await pnote.textContent().catch(() => "")}"`);
  const dels = reqs.filter((q) => q.method === "DELETE");
  r.ok(dels.length === 2 && new Set(dels.map((q) => q.url)).size === 2, `…each row DELETEd exactly once (${dels.length} DELETEs)`);
  r.ok((await outbox()).length === 0, "…the record holds none");
  await pnote.locator(".chat-paste-undo").click();
  r.ok(await until(async () => (await ta.inputValue()) === "" && (await outbox()).some((e) => e.state === "queued" && e.text === "排队一\n\n排队二")), `Re-queue: the composer's text queued again as one message, the composer empty (${JSON.stringify((await outbox()).map((e) => e.text))})`);
  r.ok((await pnote.count()) === 0, "…and the line goes");
  await ta.focus();
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "排队一\n\n排队二" && (await row.count()) === 0), "↑ takes it back again");
  await ta.press("End"); await ta.type("x", { delay: 20 });
  r.ok(await until(async () => (await pnote.count()) === 0, 2000), "an edit takes the Re-queue line away");
  await ta.fill("");
  await api("PATCH", "/api/sessions/alpha", { state: "idle" });
  await wait(2500);
  r.ok(!typedA().join("\n").includes("排队"), "…and nothing was typed into the pane");
  // a DELETE that fails stops it, what was taken stays
  await api("PATCH", "/api/sessions/alpha", { state: "blocked" });
  await ta.type("保留一", { delay: 20 }); await ta.press("Enter");
  await ta.type("保留二", { delay: 20 }); await ta.press("Enter");
  r.ok(await until(async () => (await row.locator(".ob-act[data-act=now]").count()) === 2), "two queued again");
  let delN = 0;
  await page.route("**/api/sessions/alpha/outbox/*", (rt) => { if (rt.request().method() !== "DELETE") return rt.continue(); delN++; return delN === 1 ? rt.continue() : rt.abort(); });
  await ta.focus();
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "保留二" && (await row.count()) === 1), `the first ↑ takes the newest back ("${await ta.inputValue()}")`);
  await ta.press("ArrowUp");
  r.ok(await until(async () => /^Stopped/.test((await chat.locator(".chat-paste-note").textContent().catch(() => "")) || "")), "the second ↑'s DELETE gets no answer");
  r.ok((await ta.inputValue()) === "保留二" && (await row.count()) === 1, `a DELETE with no answer stops: what was taken stays in the composer, the other stays queued ("${await ta.inputValue()}")`);
  r.ok(/^Stopped — the server did not answer; 1 message taken back/.test(await chat.locator(".chat-paste-note").textContent().catch(() => "")), `…a line under the composer says so ("${await chat.locator(".chat-paste-note").textContent().catch(() => "")}")`);
  await page.unroute("**/api/sessions/alpha/outbox/*");
  await row.locator(".ob-act[data-act=cancel]").click();
  r.ok(await until(async () => (await row.count()) === 0 && (await outbox()).length === 0), "× clears the rest");
  await ta.fill("");
  r.ok(await until(async () => !(await draft()), 8000), `the draft converges to cleared after the stopped pull-back (${JSON.stringify((await draft())?.text)}; notice "${await chat.locator(".chat-notice").textContent()}")`);
  // a PATCH held on the wire while the composer is cleared / the text is sent
  const conflictShown = async () => /another device/.test((await chat.locator(".chat-notice").textContent()) || "");
  let held = 0;
  await page.route("**/api/sessions/alpha/draft", async (rt) => { if (rt.request().method() !== "PATCH") return rt.continue(); held++; await wait(1500); return rt.continue().catch(() => {}); });
  await ta.type("拉回一", { delay: 20 }); await ta.press("Enter");
  r.ok(await until(async () => (await row.locator(".ob-act[data-act=now]").count()) === 1), "one queued");
  held = 0;
  await ta.focus(); await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "拉回一"), "taken back");
  r.ok(await until(() => held > 0, 5000), "…its draft PATCH is on the wire (held 1.5 s)");
  await ta.fill("");
  r.ok(await until(async () => !(await draft()) && held >= 2, 10000), `cleared while the PATCH was held → the record ends cleared (${JSON.stringify((await draft())?.text)}, ${held} PATCHes)`);
  await wait(800);
  r.ok(!(await conflictShown()), "…no \"Draft changed on another device\"");
  held = 0;
  await api("PATCH", "/api/sessions/alpha", { state: "blocked" });
  await ta.type("草稿二", { delay: 20 });
  r.ok(await until(() => held > 0, 5000), "a fresh draft's PATCH is on the wire");
  await ta.press("Enter");
  r.ok(await until(async () => !(await draft()) && held >= 2, 10000), `sent while its PATCH was held → the record ends cleared (${JSON.stringify((await draft())?.text)})`);
  r.ok(!(await conflictShown()), "…no conflict notice");
  await page.unroute("**/api/sessions/alpha/draft");
  r.ok(await until(async () => (await outbox()).some((e) => e.text === "草稿二" && e.state === "queued")), `…the message is queued (${JSON.stringify((await outbox()).map((e) => [e.text, e.state]))})`);
  for (const e of await outbox()) await api("DELETE", `/api/sessions/alpha/outbox/${encodeURIComponent(e.id)}`);
  r.ok(await until(async () => (await row.count()) === 0), "…cancelled");
  // a 409 carrying this device's id with a text THIS tab never sent (another tab of this
  // browser wrote it) is a conflict like another device's — never adopted over it
  const devId = await page.evaluate(() => localStorage.getItem("hadron-device-id") || "");
  const noticeTxt = (p = page) => p.locator("#chat-container .chat-notice").textContent().then((t) => t || "", () => "");
  if (devId) {
    await api("PATCH", "/api/sessions/alpha/draft", { text: "另一个标签页", attachments: [], deviceId: devId, revision: 0, conversationId: null });
    await ta.type("我的", { delay: 20 });
    r.ok(await until(async () => /^Draft changed in another tab: “另一个标签页”/.test(await noticeTxt()), 8000), `a 409 with this device's id but another tab's text → "Draft changed in another tab" ("${await noticeTxt()}")`);
    r.ok((await draft())?.text === "另一个标签页" && (await ta.inputValue()) === "我的", `…nothing replaced: the record keeps the other tab's text, the composer this one's (${JSON.stringify((await draft())?.text)})`);
    r.ok(/Use this tab/.test(await noticeTxt()) && /Use other tab/.test(await noticeTxt()), "…offered Use this tab / Use other tab");
    const useThis = chat.locator(".chat-notice .chat-notice-btn", { hasText: "Use this tab" });
    if (await useThis.count()) await useThis.click();
    r.ok(await until(async () => (await draft())?.text === "我的", 8000), `Use this tab → this tab's text on the record (${JSON.stringify((await draft())?.text)})`);
    await ta.fill("");
    r.ok(await until(async () => !(await draft()), 8000), "…cleared");
  } else r.fail("the page's device id was not found in localStorage");
  // two tabs of one browser (one context: same device id, same localStorage)
  {
    const page2 = await ctx.newPage();
    page2.on("pageerror", (e) => pageErrors.push(`page2: ${e.message}`));
    await page2.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
    await page2.locator('.dk[data-sid="alpha"]').first().click();
    await page2.locator("#af-chat-btn").click();
    const ta3 = page2.locator("#chat-container .chat-input");
    await ta3.waitFor({ state: "visible", timeout: 5000 });
    await wait(1500); // its load() has run
    await page.bringToFront();
    await ta.fill("标签一");
    r.ok(await until(async () => (await draft())?.text === "标签一" && (await chat.locator(".chat-draft-st").textContent()) === "Draft synced", 8000), "tab 1's draft synced");
    await page2.bringToFront();
    await ta3.fill("标签二");
    await wait(5000);
    const rec = (await draft())?.text;
    const tabs = [];
    for (const [p, t] of [[page, ta], [page2, ta3]]) tabs.push({ text: await t.inputValue(), st: await p.locator("#chat-container .chat-draft-st").textContent(), notice: await noticeTxt(p) });
    r.ok(rec === "标签一" || rec === "标签二", `the record holds one tab's text (${JSON.stringify(rec)})`);
    r.ok(tabs.every((t) => t.st !== "Draft synced" || t.text === rec), `no tab says "Draft synced" for text not on the record (${JSON.stringify(tabs)}, record ${JSON.stringify(rec)})`);
    r.ok(tabs.every((t) => t.text === rec || (/Draft changed in another tab/.test(t.notice) && t.notice.includes(rec))), `the tab whose text is not on the record shows the other tab's text with Use this / Use other — nothing lost (${JSON.stringify(tabs.map((t) => [t.text, t.notice]))})`);
    r.ok(tabs.some((t) => /Draft changed in another tab/.test(t.notice)), "…one of the two says so");
    await page2.close();
    await page.bringToFront();
    if (/Use this tab/.test(await noticeTxt())) await chat.locator(".chat-notice .chat-notice-btn", { hasText: "Use this tab" }).click();
    await ta.fill("");
    r.ok(await until(async () => !(await draft()), 8000), `…cleared (${JSON.stringify((await draft())?.text)})`);
  }
  // a draft over the server's cap: said once, not sent until the text changes
  {
    let patches = 0;
    const onReq = (q) => { if (q.method() === "PATCH" && /\/api\/sessions\/alpha\/draft$/.test(q.url())) patches++; };
    page.on("request", onReq);
    await ta.fill("y".repeat(256 * 1024 + 1));
    const st = chat.locator(".chat-draft-st");
    r.ok(await until(async () => (await st.textContent()) === "Draft too long to sync (kept on this device)", 5000), `a draft over the cap → "${await st.textContent()}"`);
    await wait(6500);
    r.ok(patches === 0, `…no PATCH sent, none retried (${patches})`);
    page.off("request", onReq);
    await ta.fill("");
  }
  await api("PATCH", "/api/sessions/alpha", { state: "idle" });

  // ── 2. Quote ──
  const quoteBtn = chat.locator(".chat-quote");
  const selectIn = (sel, idx = 0) => page.evaluate(({ sel, idx }) => {
    const n = document.querySelectorAll(sel)[idx];
    const rg = document.createRange(); rg.selectNodeContents(n);
    const s = getSelection(); s.removeAllRanges(); s.addRange(rg);
  }, { sel, idx });
  r.ok(await quoteBtn.isHidden(), "no Quote button without a selection");
  await selectIn("#chat-container .ci-assistant code");
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "selecting text in a reply shows Quote");
  await quoteBtn.click();
  r.ok(await until(async () => (await ta.inputValue()) === `> ${IMG}\n\n`, 2000), `Quote puts "> " + the text + a blank line in the composer ("${JSON.stringify(await ta.inputValue())}")`);
  r.ok(await page.evaluate(() => window.__pwn === undefined && !document.querySelector(".chat-composer img")), "…the <img onerror> in it is inert text");
  r.ok(await ta.evaluate((el) => document.activeElement === el), "…the composer is focused");
  r.ok(await until(async () => (await draft())?.text === `> ${IMG}\n\n`, 8000), `…and saved as the draft (${JSON.stringify((await draft())?.text)}; status "${await chat.locator(".chat-draft-st").textContent()}"; notice "${await chat.locator(".chat-notice").textContent()}")`);
  await wait(1200);
  r.ok(!reqs.some((q) => q.method === "POST" && q.url.endsWith("/message") && (q.body || "").includes("onerror")), "…nothing sent");
  await ta.fill("");
  // a prompt bubble, by keyboard
  await selectIn("#chat-container .ci-user .ci-bubble", 1);
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "selecting text in a prompt bubble shows Quote");
  await quoteBtn.focus();
  await page.keyboard.press("Enter");
  r.ok(await until(async () => (await ta.inputValue()) === `> ${P2}\n\n`, 2000), `…reachable by keyboard: Enter on it quotes ("${JSON.stringify(await ta.inputValue())}")`);
  await ta.fill("");
  // collapsed / outside the conversation → gone
  await selectIn("#chat-container .ci-assistant code");
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "Quote again");
  await page.evaluate(() => getSelection().removeAllRanges());
  r.ok(await until(async () => quoteBtn.isHidden(), 2000), "the selection collapsed → the button goes");
  await selectIn("#chat-container .ci-assistant code");
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "Quote again");
  await selectIn("#chat-container .chat-perm");
  r.ok(await until(async () => quoteBtn.isHidden(), 2000), "a selection outside the conversation → the button goes");
  // across two items
  await page.evaluate(() => {
    const a = document.querySelectorAll("#chat-container .ci-user .ci-bubble")[0], b = document.querySelectorAll("#chat-container .ci-assistant .ci-md")[0];
    const rg = document.createRange(); rg.setStart(a, 0); rg.setEnd(b, b.childNodes.length);
    const s = getSelection(); s.removeAllRanges(); s.addRange(rg);
  });
  await wait(500);
  r.ok(await quoteBtn.isHidden(), "a selection over two messages offers no Quote");
  // a scroll of the list hides it
  await selectIn("#chat-container .ci-assistant code");
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "Quote again");
  r.ok(await chat.locator(".chat-scroll").evaluate((e) => { e.dispatchEvent(new Event("scroll")); return document.querySelector("#chat-container .chat-quote").hidden; }), "…a scroll of the list hides it at once");
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "…and it comes back once the scroll is quiet, the selection still held");
  await page.evaluate(() => getSelection().removeAllRanges());
  let v;
  // the cap
  await selectIn("#chat-container .ci-assistant .ci-md", 2);
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "Quote on the long reply");
  await quoteBtn.click();
  v = await ta.inputValue();
  r.ok(v.startsWith("> lorem") && v.endsWith("…\n\n") && v.length === 2 + 4000 + 1 + 2, `…capped at 4000 chars + "…" (length ${v.length})`);
  await ta.fill("");
  r.ok(await until(async () => !(await draft()), 8000), `draft cleared (${JSON.stringify((await draft())?.text)}; status "${await chat.locator(".chat-draft-st").textContent()}"; notice "${await chat.locator(".chat-notice").textContent()}")`);

  // ── 5. large paste ──
  const paste = (text) => ta.evaluate((el, text) => {
    const dt = new DataTransfer(); dt.setData("text/plain", text);
    return el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
  const note = chat.locator(".chat-paste-note");
  r.ok((await paste("a short paste\nof two lines")) === true, "a paste under the limits is left to the browser (not prevented)");
  const big = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
  r.ok((await paste(big)) === false, "a paste of 200 lines is taken over");
  r.ok(await until(async () => (await ta.inputValue()) === big, 5000), `the server refuses text/plain (415) → the text is inserted itself (${(await ta.inputValue()).length} chars)`);
  r.ok(await until(async () => (await draft())?.text === big, 8000), "…and saved as the draft");
  r.ok((await note.count()) === 0, `…no error line for a 415 ("${await note.textContent().catch(() => "")}")`);
  r.ok((await paste(big)) === true, "after a 415 the page leaves large pastes to the browser");
  await ta.fill("");
  // any other failure: inserted too, with a line that wraps
  await page.evaluate(() => { chatTextUploadRefused = false; });
  await page.route("**/api/sessions/alpha/upload", (rt) => rt.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk full" }) }));
  await ta.fill("前 "); await ta.press("End");
  const wide = "x".repeat(9000);
  r.ok((await paste(wide)) === false, "a 9000-char single line is a large paste too");
  r.ok(await until(async () => (await ta.inputValue()) === `前 ${wide}`, 5000), "a failed upload (500) inserts the text at the caret");
  r.ok(/^Pasted 1 line as text — could not attach it as a file \(disk full\)$/.test((await note.textContent().catch(() => "")) || ""), `…"${await note.textContent().catch(() => "")}"`);
  r.ok(await note.evaluate((e) => getComputedStyle(e).whiteSpace !== "nowrap" && getComputedStyle(e).textOverflow !== "ellipsis"), "…the line wraps, never ellipsized");
  await page.unroute("**/api/sessions/alpha/upload");
  await ta.fill("");
  // the answer comes after a switch to another agent: the text is alpha's draft when back
  await page.route("**/api/sessions/alpha/upload", async (rt) => { await wait(2500); rt.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "disk full" }) }).catch(() => {}); });
  await ta.fill("尾 "); await ta.press("End");
  await paste(big);
  await page.locator('.dk[data-sid="beta"]').first().click();
  await wait(3500);
  await page.locator('.dk[data-sid="alpha"]').first().click();
  await page.locator("#af-chat-btn").click();
  await ta.waitFor({ state: "visible", timeout: 5000 });
  r.ok(await until(async () => (await ta.inputValue()) === `尾 ${big}`, 5000), `an answer that came while another agent was shown: the text is alpha's draft on return (${(await ta.inputValue()).length} chars)`);
  await page.unroute("**/api/sessions/alpha/upload");
  await ta.fill("");
  r.ok(await until(async () => !(await draft()), 8000), "…cleared");
  // an upload route that takes it
  let upType = null;
  await page.route("**/api/sessions/alpha/upload", (rt) => { upType = rt.request().headers()["content-type"]; rt.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ path: "/tmp/hadron-uploads/paste-1.txt" }) }); });
  await ta.fill("前 ");
  await ta.press("End");
  await paste(big);
  r.ok(await until(async () => (await ta.inputValue()) === "前 /tmp/hadron-uploads/paste-1.txt ", 5000), `an upload that answers → its path at the caret ("${await ta.inputValue()}")`);
  r.ok(upType === "text/plain", `…sent as text/plain (${upType})`);
  r.ok(/^Pasted 200 lines as \/tmp\/hadron-uploads\/paste-1\.txt · Undo$/.test(await note.textContent()), `…"${await note.textContent()}"`);
  await note.locator(".chat-paste-undo").click();
  r.ok(await until(async () => (await ta.inputValue()) === `前 ${big}`, 2000), "Undo puts the text itself in place of the path");
  r.ok(await note.count() === 0, "…and the line goes");
  await page.unroute("**/api/sessions/alpha/upload");
  await ta.fill("");

  // ── 3. blocked with no dialog: one way out ──
  const live = chat.locator(".chat-live");
  const act = live.locator(".chat-block-act");
  override = { state: "blocked", blockReason: "Context full", dialog: null };
  r.ok(await until(async () => (await act.count()) === 1 && (await act.textContent()) === "Run /compact" && !(await act.isDisabled()), 8000), `Context full → "Run /compact" (${await live.textContent().catch(() => "")})`);
  reqs.length = 0;
  await wait(1500);
  r.ok(!reqs.some((q) => q.method === "POST"), "…nothing sent before the click");
  await act.click();
  r.ok(await until(() => reqs.some((q) => q.method === "POST" && q.url.endsWith("/message")), 3000), "the click posts a message");
  const cpost = JSON.parse(reqs.find((q) => q.method === "POST" && q.url.endsWith("/message")).body);
  r.ok(cpost.text === "/compact" && cpost.when === "idle" && cpost.requestId, `…/compact as an idle-only outbox entry, like a typed slash command (${JSON.stringify({ text: cpost.text, when: cpost.when })})`);
  r.ok(await until(async () => (await act.isDisabled()) && /on its way/.test(await act.getAttribute("title")), 3000), `…then the button is disabled, saying why ("${await act.getAttribute("title")}")`);
  r.ok(await until(() => typedA().some((l) => l.includes("/compact")), 15000), "…and claude gets /compact (the pane really is at its prompt)");
  override = { state: "blocked", blockReason: "Login needed", dialog: null };
  r.ok(await until(async () => (await act.count()) === 1 && (await act.textContent()) === "Open Primary", 8000), "Login needed → Open Primary");
  await act.click();
  r.ok(await until(async () => (await page.locator(".wh-tab.active").textContent()).includes("Primary")), "…which switches to the terminal");
  override = { state: "blocked", blockReason: "Usage limit", dialog: null };
  await page.locator("#af-chat-btn").click();
  r.ok(await until(async () => (await act.count()) === 1 && (await act.textContent()) === "Choose another model" && !(await act.isDisabled()), 8000), `Usage limit → "Choose another model"`);
  await act.click();
  const menu = chat.locator(".chat-menu");
  r.ok(await until(async () => (await menu.isVisible()) && (await menu.locator(".chat-menu-row").count()) > 0, 3000), "…which opens the model picker");
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  override = { state: "blocked", blockReason: "Model unavailable", dialog: null, backend: "codex" };
  r.ok(await until(async () => (await act.count()) === 1 && (await act.textContent()) === "Choose another model" && (await act.isDisabled()) && !!(await act.getAttribute("title")), 8000), `a codex agent: the picker button is disabled with the reason ("${await act.getAttribute("title").catch(() => "")}")`);
  override = { state: "blocked", blockReason: "Context full", dialog: null, backend: "codex" };
  r.ok(await until(async () => (await act.count()) === 1 && (await act.textContent()) === "Open Primary", 8000), "…and no /compact button: Context full on codex is Open Primary");
  override = null;
  r.ok(await until(async () => live.isHidden(), 8000), "back to idle: the live line goes");
  await page.screenshot({ path: join(screenshotDir(), "m45-composer.png") });

  // ── 4. permission card (Beta, the M34 fixture) ──
  await start("beta", `exec ${FIX_B} ${LOG_B}`);
  tmux(["resize-window", "-t", tmuxOf("beta"), "-x", "130", "-y", "40"]);
  r.ok(await until(async () => { const s = await sessOf("beta"); return s?.state === "blocked" && s.dialog?.key; }, 15000), "beta is blocked on the Bash dialog");
  await page.locator("#af-chat-btn").click();
  const card = chat.locator(".chat-dialog");
  const ta2 = chat.locator(".chat-input");
  r.ok(await until(async () => (await card.isVisible()) && (await card.locator(".cd-opt").count()) === 4, 8000), "the card shows four options");
  const boxes = await card.locator(".cd-opt").evaluateAll((els) => els.map((e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width }; }));
  const optsW = await card.locator(".cd-opts").evaluate((e) => e.clientWidth);
  r.ok(boxes.every((b, i) => i === 0 || b.y > boxes[i - 1].y) && boxes.every((b) => Math.abs(b.x - boxes[0].x) < 1 && Math.abs(b.w - boxes[0].w) < 1 && b.w > optsW * 0.8), `options stacked, one full-width row each (${boxes.map((b) => `${Math.round(b.y)}/${Math.round(b.w)}`).join(" ")}, row ${optsW})`);
  const o2 = card.locator(".cd-opt").nth(1);
  r.ok((await o2.locator(".cd-n").textContent()) === "2" && (await o2.locator(".cd-detail").count()) === 1, `option 2: its number, label and scope detail under it ("${await o2.textContent()}")`);
  const dbox = await o2.locator(".cd-detail").boundingBox(), lbox = await o2.locator(".cd-lab").boundingBox();
  r.ok(dbox.y > lbox.y, "…the detail sits under the label");
  await card.screenshot({ path: join(screenshotDir(), "m45-card.png") });
  const before = keysB().length;
  const none = async (what) => { await wait(1200); r.ok(keysB().length === before && (await card.locator(".cd-opt").count()) === 4 && !(await card.locator(".cd-receipt").count()), `${what} — claude got nothing (${JSON.stringify(keysB().slice(before))})`); };
  const inCard = () => page.evaluate(() => { const b = document.querySelector("#chat-container .chat-dialog"); return !!b && b.contains(document.activeElement); });
  r.ok(!(await inCard()), "the card never takes focus by itself");
  // A: focus on the reply text
  await chat.locator(".ci-assistant .ci-md").first().click();
  await page.keyboard.press("2");
  await none("A: a digit after clicking the reply text");
  // B: a file-panel button focused
  await page.locator("#af-chat-btn").focus();
  await page.keyboard.press("4");
  await none("B: a digit with a file-panel button focused");
  // C: a menu open, Esc
  await page.locator('.dk[data-sid="alpha"]').first().click({ button: "right" });
  await page.keyboard.press("Escape");
  await none("C: Esc with the agent context menu open");
  await page.mouse.click(5, 5);
  await chat.locator(".chat-pick-model").click();
  await page.keyboard.press("Escape");
  await none("C: Esc with the model picker open");
  await page.mouse.click(5, 5);
  // D: a selection with Quote up, Esc
  await page.evaluate(() => { const n = document.querySelector("#chat-container .ci-assistant .ci-md"); const rg = document.createRange(); rg.selectNodeContents(n); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); });
  r.ok(await until(async () => chat.locator(".chat-quote").isVisible(), 2000), "D: Quote is up");
  await page.keyboard.press("Escape");
  await none("D: Esc with a selection and Quote up");
  await page.evaluate(() => getSelection().removeAllRanges());
  // E: typing into the empty composer the moment the card is up
  await ta2.fill(""); await ta2.focus();
  await page.keyboard.type("2 files to check", { delay: 15 });
  r.ok((await ta2.inputValue()) === "2 files to check", `E: typed into the empty composer, every character is text ("${await ta2.inputValue()}")`);
  await none("E: typing into the empty composer");
  await ta2.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "1", isComposing: true, bubbles: true, cancelable: true })));
  await none("a digit while the IME composes");
  await ta2.fill("");
  // focus inside the card: a click on its non-button area
  const hint = card.locator(".cd-keys");
  r.ok(await hint.isHidden(), "no key hint while the card has no focus");
  await card.locator(".cd-hdr .cd-kind").click();
  r.ok(await until(inCard, 1000), "a click on the card's header gives it focus");
  r.ok(await until(async () => (await hint.isVisible()) && (await hint.textContent()) === "1-9 answer · Esc cancel", 1000), `…the hint "${await hint.textContent().catch(() => "")}" shows`);
  await card.evaluate((b) => b.dispatchEvent(new KeyboardEvent("keydown", { key: "1", repeat: true, bubbles: true, cancelable: true })));
  await none("an auto-repeat keydown alone");
  await card.evaluate((b) => b.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true, cancelable: true })));
  await none("a digit with a modifier");
  // held down: the first keydown answers, the repeats do nothing
  await page.keyboard.down("1"); await page.keyboard.down("1"); await page.keyboard.down("1"); await page.keyboard.up("1");
  r.ok(await until(() => keysB().slice(before).includes("1"), 5000), `1 with focus in the card answers option 1 (claude got ${JSON.stringify(keysB().slice(before))})`);
  await wait(800);
  r.ok(keysB().slice(before).length === 1, `…held down (auto-repeat), it answers once (${keysB().slice(before).length} keys)`);
  r.ok((await ta2.inputValue()) === "", "…the composer untouched");
  const receipt = card.locator(".cd-receipt");
  r.ok(await until(async () => (await receipt.count()) === 1 && (await receipt.textContent()) === "Answered: Yes" || (await card.isHidden()), 3000), `one line "Answered: Yes" stands in the card's place (${await card.textContent().catch(() => "")})`);
  r.ok(await until(async () => card.isHidden(), 8000), "…until the pane leaves blocked");
  await api("POST", "/api/sessions/beta/send-keys", { keys: "D", enter: false });
  r.ok(await until(async () => (await card.isVisible()) && (await card.locator(".cd-opt").count()) === 4, 10000), "the dialog back → the card back");
  // answered by key, the same dialog shown again at once (a retried tool): focus does not carry over
  await api("POST", "/api/sessions/beta/send-keys", { keys: "A", enter: false });
  r.ok(await until(() => keysB().includes("A"), 3000), "the fixture is armed to show the dialog again after the answer");
  const b1 = keysB().length;
  const firstAt = (await sessOf("beta"))?.dialog?.at;
  await card.locator(".cd-hdr .cd-kind").click();
  r.ok(await until(inCard, 1000), "focus in the card (header click)");
  await page.keyboard.press("1");
  r.ok(await until(() => keysB().slice(b1).includes("1"), 5000), `1 answers (${JSON.stringify(keysB().slice(b1))})`);
  r.ok(await until(async () => { const s = await sessOf("beta"); return s?.state === "blocked" && s.dialog?.at && s.dialog.at !== firstAt && !s.dialog.answeredAt; }, 10000), "the dialog is shown again (a new showing)");
  r.ok(await until(async () => (await card.isVisible()) && (await card.locator(".cd-opt").count()) === 4 && !(await card.evaluate((b) => b.classList.contains("cd-answered"))), 8000), "…the card draws it with its options");
  r.ok(!(await inCard()), "…focus is NOT in the card after a key answer and a new showing");
  r.ok(await hint.isHidden(), "…the key hint is hidden");
  await page.keyboard.press("2");
  await wait(1200);
  r.ok(keysB().slice(b1).length === 1, `…a further 2 reaches nothing (${JSON.stringify(keysB().slice(b1))})`);
  // a 409 that carries a DIFFERENT dialog: drawn without the focus
  let answers = 0;
  await page.route("**/api/sessions/beta/dialog/answer", (rt) => { answers++; rt.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "the dialog changed", state: "blocked", blockReason: "Needs input", dialog: { key: "0badc0de", at: new Date().toISOString(), kind: "permission", title: "Write file", question: "Do you want to create it?", sections: [{ code: false, text: "Write file" }], options: [{ n: 1, label: "Yes" }, { n: 2, label: "No" }], numbered: true, cancel: true, hints: [] } }) }); });
  await card.locator(".cd-hdr .cd-kind").click();
  r.ok(await until(inCard, 1000), "focus in the card again");
  await page.keyboard.press("1");
  r.ok(await until(async () => (await card.getAttribute("data-key")) === "0badc0de", 3000), "a 409 carrying another dialog redraws the card from it");
  r.ok(!(await inCard()) && (await hint.isHidden()), "…without the focus (hint hidden)");
  await page.keyboard.press("2");
  await page.keyboard.press("Escape");
  await wait(800);
  r.ok(answers === 1 && keysB().slice(b1).length === 1, `…2 and Esc then answer nothing (${answers} POSTs, keys ${JSON.stringify(keysB().slice(b1))})`);
  await page.unroute("**/api/sessions/beta/dialog/answer");
  r.ok(await until(async () => (await card.getAttribute("data-key")) !== "0badc0de" && (await card.locator(".cd-opt").count()) === 4, 8000), "the next poll draws the real dialog again");
  // a click on the card's text gives it no focus: Esc (clearing a selection) cancels nothing
  const b3 = keysB().length;
  const none3 = async (what) => { await wait(1200); r.ok(keysB().length === b3 && (await card.locator(".cd-opt").count()) === 4 && !(await card.locator(".cd-receipt").count()), `${what} — claude got nothing (${JSON.stringify(keysB().slice(b3))})`); };
  await card.locator(".cd-code").first().click();
  r.ok(!(await inCard()), "a click on the command text leaves focus out of the card");
  await page.keyboard.press("Escape");
  await none3("Esc after a click on the command text");
  await card.locator(".cd-q").click();
  await page.keyboard.press("1");
  await none3("a digit after a click on the question");
  // focus in the card AND a selection inside it: keys off
  await card.locator(".cd-hdr .cd-kind").click();
  r.ok(await until(inCard, 1000), "focus in the card (header)");
  await card.locator(".cd-code").first().evaluate((n) => { const rg = document.createRange(); rg.selectNodeContents(n); const s = getSelection(); s.removeAllRanges(); s.addRange(rg); });
  r.ok(await inCard(), "…a selection made inside it, focus still there");
  await page.keyboard.press("Escape");
  await none3("Esc with a selection inside the card");
  await page.keyboard.press("2");
  await none3("a digit with a selection inside the card");
  await page.evaluate(() => getSelection().removeAllRanges());
  // Shift+Tab from the composer reaches the card
  const b2 = keysB().length;
  await ta2.focus();
  for (let k = 0; k < 4 && !(await inCard()); k++) await page.keyboard.press("Shift+Tab");
  r.ok(await inCard(), "Shift+Tab from the composer reaches the card");
  r.ok(await until(async () => hint.isVisible(), 1000), "…the hint shows");
  await page.keyboard.press("Escape");
  r.ok(await until(() => keysB().slice(b2).includes("ESC"), 5000), `Esc with focus in the card is Cancel (claude got ${JSON.stringify(keysB().slice(b2))})`);
  r.ok(keysB().slice(b2).length === 1, "…exactly one key");
  r.ok(await until(async () => (await receipt.count()) === 1 && (await receipt.textContent()) === "Answered: Cancel" || (await card.isHidden()), 3000), "…receipt \"Answered: Cancel\"");
  r.ok(await until(async () => card.isHidden(), 8000), "…card gone once idle");

  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join("; ")})`);
} catch (e) {
  r.fail(`exception: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  env.stop();
  rmSync(FIXDIR, { recursive: true, force: true });
  rmSync(CONFIG, { recursive: true, force: true });
}
process.exit(r.finish() ? 0 : 1);
