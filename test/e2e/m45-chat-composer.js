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
 *     nothing. Queued messages come first: ↑ takes them back for editing — each
 *     DELETEd exactly once, joined by a blank line, nothing typed into the pane;
 *     a DELETE that fails stops it with what was taken kept in the composer
 *   - Quote: a selection in a reply or a prompt bubble shows "Quote"; a click
 *     (or Enter on the focused button) puts "> " lines + a blank line in the
 *     composer, nothing sent; `<img onerror>` in the selection is inert text; a
 *     selection over two items is quoted as the text selected; capped at 4000
 *     chars + "…"; the button goes when the selection collapses or leaves the
 *     conversation
 *   - large paste: over 8000 chars / 120 lines is not inserted; the upload route
 *     refuses text/plain today → "Large paste (N lines) — attach it as a file",
 *     nothing inserted; with an upload that answers (route stubbed) the path is
 *     inserted and "Pasted N lines as <path> · Undo" puts the text back
 *   - blocked with no dialog: "Context full" → "Run /compact" (an idle-only
 *     outbox entry, sent only on the click), "Login needed" → Open Primary,
 *     "Usage limit" → "Choose another model" opens the model picker; a codex
 *     agent gets no /compact button and a disabled picker button with the reason
 *   - permission card: options stacked as full-width rows (number, label, scope
 *     detail under it); a digit with the composer empty answers like a click,
 *     Esc is Cancel; a digit while the IME composes or into a non-empty composer
 *     is no answer; after an answer one line "Answered: <label>" stands in its place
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
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "排队一\n\n排队二" && (await row.count()) === 0), `↑ in the empty composer takes the queued messages back, joined by a blank line ("${await ta.inputValue()}")`);
  const dels = reqs.filter((q) => q.method === "DELETE");
  r.ok(dels.length === 2 && new Set(dels.map((q) => q.url)).size === 2, `…each row DELETEd exactly once (${dels.length} DELETEs)`);
  r.ok((await outbox()).length === 0, "…the record holds none");
  await ta.fill("");
  await api("PATCH", "/api/sessions/alpha", { state: "idle" });
  await wait(2500);
  r.ok(!typedA().join("\n").includes("排队"), "…and nothing was typed into the pane");
  // a DELETE that fails stops it, what was taken stays
  await api("PATCH", "/api/sessions/alpha", { state: "blocked" });
  await ta.type("保留一", { delay: 20 }); await ta.press("Enter");
  await ta.type("保留二", { delay: 20 }); await ta.press("Enter");
  r.ok(await until(async () => (await row.count()) === 2), "two queued again");
  let delN = 0;
  await page.route("**/api/sessions/alpha/outbox/*", (rt) => { if (rt.request().method() !== "DELETE") return rt.continue(); delN++; return delN === 1 ? rt.continue() : rt.abort(); });
  await ta.focus();
  await ta.press("ArrowUp");
  r.ok(await until(async () => (await ta.inputValue()) === "保留一" && (await row.count()) === 1), `a DELETE with no answer stops: the first is in the composer, the second stays queued ("${await ta.inputValue()}")`);
  r.ok(/^Stopped — the server did not answer; 1 message taken back/.test(await chat.locator(".chat-paste-note").textContent().catch(() => "")), `…a line under the composer says so ("${await chat.locator(".chat-paste-note").textContent().catch(() => "")}")`);
  await page.unroute("**/api/sessions/alpha/outbox/*");
  await row.locator(".ob-act[data-act=cancel]").click();
  r.ok(await until(async () => (await row.count()) === 0 && (await outbox()).length === 0), "× clears the rest");
  await ta.fill("");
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
  r.ok(await until(async () => quoteBtn.isVisible(), 2000), "a selection over two items shows Quote");
  await quoteBtn.click();
  let v = await ta.inputValue();
  r.ok(v.startsWith(`> ${P1}`) && v.includes("回答一") && v.endsWith("\n\n") && v.split("\n").filter((l) => l && !l.startsWith(">")).length === 0, `…quoted as the text selected, every line "> " (${JSON.stringify(v)})`);
  await ta.fill("");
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
  r.ok(await until(async () => /^Large paste \(200 lines\) — attach it as a file/.test((await note.textContent().catch(() => "")) || ""), 5000), `the server refuses text/plain → "${await note.textContent().catch(() => "")}"`);
  r.ok((await ta.inputValue()) === "", "…nothing inserted");
  const wide = "x".repeat(9000);
  await paste(wide);
  r.ok(await until(async () => /^Large paste \(1 line\)/.test((await note.textContent().catch(() => "")) || ""), 5000), "a 9000-char single line is a large paste too");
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
  await ta2.focus();
  const before = keysB().length;
  await ta2.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "1", isComposing: true, bubbles: true, cancelable: true })));
  await wait(1500);
  r.ok(keysB().length === before && (await card.locator(".cd-opt").count()) === 4, "a digit while the IME composes is no answer");
  await ta2.fill("1");
  await ta2.press("End");
  await ta2.press("2");
  r.ok((await ta2.inputValue()) === "12", "…a digit into a non-empty composer is text");
  await wait(1500);
  r.ok(keysB().length === before && !(await card.locator(".cd-receipt").count()), "…no answer reached claude");
  await ta2.fill("");
  r.ok(await until(async () => (await ta2.inputValue()) === "", 1000), "composer empty");
  await page.keyboard.press("1");
  r.ok(await until(() => keysB().slice(before).includes("1"), 5000), `1 with the composer empty answers option 1 (claude got ${JSON.stringify(keysB().slice(before))})`);
  r.ok(keysB().slice(before).length === 1, "…exactly one key");
  r.ok((await ta2.inputValue()) === "", "…and the composer stays empty");
  const receipt = card.locator(".cd-receipt");
  r.ok(await until(async () => (await receipt.count()) === 1 && (await receipt.textContent()) === "Answered: Yes" || (await card.isHidden()), 3000), `one line "Answered: Yes" stands in the card's place (${await card.textContent().catch(() => "")})`);
  r.ok(await until(async () => card.isHidden(), 8000), "…until the pane leaves blocked");
  await api("POST", "/api/sessions/beta/send-keys", { keys: "D", enter: false });
  r.ok(await until(async () => (await card.isVisible()) && (await card.locator(".cd-opt").count()) === 4, 10000), "the dialog back → the card back");
  const b2 = keysB().length;
  await ta2.focus();
  await page.keyboard.press("Escape");
  r.ok(await until(() => keysB().slice(b2).includes("ESC"), 5000), `Esc with the composer empty is Cancel (claude got ${JSON.stringify(keysB().slice(b2))})`);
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
