/**
 * Module M46 — the phone page (/m: client/m/index.html + m.js + m.css over chat.js).
 *
 * A phone context (412×915, dpr 3, touch) against a seeded workspace:
 *   - the agent list: "Needs you" first (newest raise on top), then the rest; an
 *     agent untouched for 5 days folds behind one "N quiet" row that opens in place
 *   - a tap opens the conversation (the seeded transcript), the URL is /m#<id>,
 *     history.back() is the list again; a reload of /m#<id> opens the agent
 *   - the composer: Enter is a newline (only ↑ sends); a send reaches a fixture
 *     process NAMED claude (fixtures/claude-m33.sh) exactly once and its bubble
 *     appears; while blocked the message is a queued row, delivered once idle;
 *     ■ (the send button while a turn runs and the box is empty) sends one Escape
 *   - a permission card (fixtures/claude-m34.sh) answered by a tap → claude gets "1"
 *   - ack on dwell: an unread agent's conversation on screen for a second → ackRev
 *     = attentionRev on the record, and it leaves "Needs you"
 *   - a shell agent says it has no conversation
 *   - no horizontal overflow at 360 and 412 px on both screens; the page never
 *     loads app.js or xterm; /m/manifest.webmanifest is the phone app's manifest
 * Screenshots: m46-list, m46-conversation, m46-draft, m46-sheet, m46-menu, m46-permission.
 *
 * Run: node test/e2e/m46-mobile.js
 */
import { chromium } from "playwright";
import { writeFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, chmodSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { bootWorkspace, authHeaders, reporter, screenshotDir, waitPaneProvisioned } from "./harness.js";
import { claudeProjectDir } from "../../server/resume.js";

const r = reporter("M46 phone page");
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-m46-claude-"));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const SID = { alpha: randomUUID(), beta: randomUUID(), carl: randomUUID() };
const iso = (agoMs = 0) => new Date(Date.now() - agoMs).toISOString();
const now = () => iso();
const rec = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: now(), ...o }) + "\n";
const user = (text) => rec({ type: "user", message: { role: "user", content: text } });
const asst = (id, content) => rec({ type: "assistant", effort: "medium", message: { id, role: "assistant", content: typeof content === "string" ? [{ type: "text", text: content }] : content, model: "claude-opus-5-5", usage: { input_tokens: 64000, output_tokens: 5 }, stop_reason: "end_turn" } });
const runtime = (sid) => ({ desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now(), sessionId: sid, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() });
let ws, transcript;
const FIXDIR = mkdtempSync(join(tmpdir(), "hadron-m46-fix-"));
const FIX33 = join(FIXDIR, "m33", "claude"), FIX34 = join(FIXDIR, "m34", "claude");
mkdirSync(join(FIXDIR, "m33")); mkdirSync(join(FIXDIR, "m34"));
writeFileSync(FIX33, readFileSync(new URL("./fixtures/claude-m33.sh", import.meta.url), "utf-8"));
writeFileSync(FIX34, readFileSync(new URL("./fixtures/claude-m34.sh", import.meta.url), "utf-8"));
chmodSync(FIX33, 0o755); chmodSync(FIX34, 0o755);
const LOG33 = join(FIXDIR, "claude-input.log"), LOG34 = join(FIXDIR, "claude-keys.log");

const env = await bootWorkspace({
  name: "m46",
  seed(w) {
    ws = w;
    const dir = join(CONFIG, "projects", claudeProjectDir(ws));
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(ws, ".hadron", "agents"), { recursive: true });
    const agent = (o) => writeFileSync(join(ws, ".hadron", "agents", `${o.id}.json`), JSON.stringify({ group: "Workers", cwd: ws, ...o }, null, 2));
    agent({ id: "alpha", name: "Alpha", runtime: runtime(SID.alpha) });
    agent({ id: "beta", name: "Beta", attentionRev: 2, ackRev: 0, attentionAt: iso(60e3), runtime: runtime(SID.beta) });
    agent({ id: "gamma", name: "Gamma", group: "Ops", attentionRev: 1, ackRev: 0, attentionAt: iso(3600e3) });
    agent({ id: "carl", name: "Carl", runtime: runtime(SID.carl) });
    agent({ id: "old", name: "Oldie", attentionRev: 1, ackRev: 1, attentionAt: iso(5 * 86400e3), ackAt: iso(5 * 86400e3) });
    let t = "";
    for (let i = 0; i < 6; i++) {
      t += user(`第 ${i} 个问题：看看 \`server/index.js\``);
      t += asst(`a${i}`, [
        { type: "text", text: `回答 ${i}，这里有 \`inline\` 代码。\n\n\`\`\`js\nconst veryLongIdentifierName = someFunction(argumentNumberOne, argumentNumberTwo, argumentNumberThree);\n\`\`\`\n\n| 列 | 值 |\n|---|---|\n| a | ${i} |` },
        { type: "tool_use", id: `tu${i}`, name: "Bash", input: { command: "ls -la" } },
      ]);
      t += rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu${i}`, content: "ok" }] } });
    }
    transcript = join(dir, `${SID.alpha}.jsonl`);
    writeFileSync(transcript, t + user("最后一问") + asst("alast", "最后的回答。"));
    writeFileSync(join(dir, `${SID.beta}.jsonl`), user("beta 做完了吗") + asst("b1", "做完了，测试都过了。"));
    writeFileSync(join(dir, `${SID.carl}.jsonl`), user("删掉 zz.txt") + asst("c1", "好的，我来删。"));
  },
});
let browser;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await fn()) return true; await sleep(200); }
  return fn();
}
const api = (method, path, body) => fetch(`${env.baseUrl}${path}`, { method, headers: authHeaders(env.token), ...(body ? { body: JSON.stringify(body) } : {}) });
const agentRec = async (id) => (await (await api("GET", "/api/sessions")).json()).find((s) => s.id === id);
const typed = () => (existsSync(LOG33) ? readFileSync(LOG33, "utf-8") : "").replace(/\x1b\[20[01]~/g, "").split("\n").filter(Boolean);
const keys = () => (existsSync(LOG34) ? readFileSync(LOG34, "utf-8") : "").split("\n").filter(Boolean);
const tmuxOf = (id) => `hadron-${env.wsName}-${id}`;
const tmux = (args) => env.tmux(args).trim();
const shot = (page, name) => page.screenshot({ path: join(screenshotDir(), `m46-${name}.png`) });
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

try {
  browser = await chromium.launch();

  // ── provision the two fixture agents' panes through the dashboard (a terminal connect creates the session) ──
  const desk = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const dp = await desk.newPage();
  await dp.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  for (const [id, fix, args] of [["alpha", FIX33, `${transcript} ${LOG33}`], ["carl", FIX34, LOG34]]) {
    await dp.locator(`.dk[data-sid="${id}"]`).first().click();
    const tn = tmuxOf(id);
    r.ok(await until(() => { try { tmux(["has-session", "-t", tn]); return true; } catch { return false; } }) && await waitPaneProvisioned(tn), `${id}'s pane is provisioned`);
    if (id === "carl") tmux(["resize-window", "-t", tn, "-x", "130", "-y", "40"]);
    tmux(["send-keys", "-t", tn, `exec ${fix} ${args}`, "Enter"]);
    r.ok(await until(() => tmux(["display-message", "-t", tn, "-p", "#{pane_current_command}"]) === "claude"), `…and a process named claude runs in it`);
  }
  await desk.close();
  r.ok(await until(async () => (await agentRec("alpha"))?.state === "idle" && (await agentRec("carl"))?.state === "blocked"), "alpha idle at its prompt, carl blocked on a permission dialog");
  // carl's block raised attention: ack it on the record so it is ordinary for the list check
  { const c = await agentRec("carl"); await api("PATCH", "/api/sessions/carl", { ackRev: c.attentionRev || 0 }); }

  // ── the phone ──
  const phone = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const page = await phone.newPage();
  const pageErrors = [], requests = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("request", (q) => requests.push(new URL(q.url()).pathname));
  await page.goto(`${env.baseUrl}/m`, { waitUntil: "domcontentloaded" });
  const rows = page.locator("#m-rows");
  r.ok(await until(async () => (await rows.locator(".m-row").count()) >= 4), "the list paints the agents");
  const order = await rows.locator(":scope > .m-sec, :scope > .m-row").evaluateAll((els) => els.map((e) => e.classList.contains("m-sec") ? `#${e.textContent}` : e.dataset.sid));
  r.ok(order.slice(0, 3).join(",") === "#Needs you,beta,gamma", `"Needs you" first, newest raise on top (${order.join(" ")})`);
  r.ok(!order.includes("old") && (await rows.locator(".m-fold").textContent()).startsWith("1 quiet"), "the 5-day-old agent folds behind one \"1 quiet\" row");
  await rows.locator(".m-fold").tap();
  r.ok(await until(async () => (await rows.locator('.m-stale .m-row[data-sid="old"]').count()) === 1), "…which opens in place");
  await rows.locator(".m-fold").tap();
  r.ok(await rows.locator('.m-row[data-sid="beta"] .m-text').textContent() === "做完了，测试都过了。", "a row carries the last reply");
  r.ok(await overflow(page), "list: no horizontal overflow at 412");
  await shot(page, "list");
  await page.setViewportSize({ width: 360, height: 800 });
  r.ok(await overflow(page), "list: no horizontal overflow at 360");
  await page.setViewportSize({ width: 412, height: 915 });

  // ── open alpha ──
  await rows.locator('.m-row[data-sid="alpha"]').tap();
  const panel = page.locator("#m-panel");
  r.ok(await until(async () => (await panel.locator(".ci-user").count()) === 7), "a tap opens the seeded conversation (7 prompts)");
  r.ok(new URL(page.url()).hash === "#alpha" && (await page.locator("#m-title").textContent()) === "Alpha", `URL /m#alpha, title Alpha (${page.url()})`);
  r.ok(await until(async () => /^\d+$/.test((await page.locator("#m-ring").textContent()).trim())), "the header ring shows the context percent");
  r.ok(await overflow(page), "conversation: no horizontal overflow at 412 (code blocks and tables scroll inside)");
  await page.setViewportSize({ width: 360, height: 800 });
  r.ok(await overflow(page), "conversation: no horizontal overflow at 360");
  await page.setViewportSize({ width: 412, height: 915 });
  await shot(page, "conversation");
  await page.evaluate(() => history.back());
  r.ok(await until(async () => (await page.locator("#m-list").isVisible()) && !(await page.locator("#m-conv").isVisible()) && new URL(page.url()).hash === ""), "history.back() → the list");
  await rows.locator('.m-row[data-sid="alpha"]').tap();
  const ta = panel.locator(".chat-input");
  await ta.waitFor({ state: "visible", timeout: 8000 });

  // ── composer: Enter is a newline, the draft, the model/effort sheet ──
  await ta.tap();
  await ta.type("第一行", { delay: 20 });
  await ta.press("Enter");
  await ta.type("第二行", { delay: 20 });
  await sleep(400);
  r.ok((await ta.inputValue()) === "第一行\n第二行" && !typed().join("\n").includes("第一行"), "Enter is a newline on the phone, nothing sent");
  await shot(page, "draft");
  const chip = panel.locator(".m-chip");
  r.ok(await until(async () => /Opus 5\.5 · Medium/.test(await chip.textContent())), `one chip carries model + effort ("${await chip.textContent()}")`);
  await chip.tap();
  const sheet = panel.locator(".chat-menu");
  r.ok(await until(() => sheet.isVisible()) && (await sheet.locator(".m-tab").count()) === 2, "the chip opens a sheet with Model / Effort tabs");
  await sleep(300);
  await shot(page, "sheet");
  await page.touchscreen.tap(200, 120);
  r.ok(await until(() => sheet.isHidden()), "a tap above the sheet closes it");

  // ── send: reaches claude once, the bubble appears ──
  await ta.fill("");
  await ta.type("手机发的消息", { delay: 20 });
  await panel.locator(".chat-send").tap();
  r.ok(await until(async () => typed().filter((l) => l.includes("手机发的消息")).length === 1, 15000), "↑ → the message reaches claude");
  r.ok(await until(async () => (await panel.locator(".ci-user").count()) === 8 && (await panel.locator(".ob-row").count()) === 0), "…its bubble appears, the outbox row goes");
  await sleep(1500);
  r.ok(typed().filter((l) => l.includes("手机发的消息")).length === 1, "…exactly once");
  r.ok((await ta.inputValue()) === "", "the composer is empty after the send");

  // ── blocked: queued, delivered once idle ──
  await api("PATCH", "/api/sessions/alpha", { state: "blocked" });
  await sleep(500);
  await ta.type("等一下再发", { delay: 20 });
  await panel.locator(".chat-send").tap();
  const row = panel.locator(".ob-row");
  r.ok(await until(async () => (await row.count()) === 1 && (await row.locator(".ob-st").textContent()) === "Send after this turn"), "while blocked the message is a queued row");
  r.ok(!typed().join("\n").includes("等一下再发"), "…nothing typed into the pane");
  await api("PATCH", "/api/sessions/alpha", { state: "idle" });
  r.ok(await until(async () => typed().join("\n").includes("等一下再发"), 15000), "idle → delivered");
  r.ok(await until(async () => (await row.count()) === 0), "…and the row goes");

  // ── ■ stop: the send button while a turn runs and the box is empty ──
  tmux(["send-keys", "-t", tmuxOf("alpha"), "M33WORK", "Enter"]);
  r.ok(await until(async () => (await agentRec("alpha"))?.state === "working"), "the fixture shows a running turn");
  const stop = panel.locator(".chat-stop");
  r.ok(await until(async () => (await stop.isVisible()) && !(await panel.locator(".chat-send").isVisible())), "working + empty box: ■ in place of ↑");
  await ta.type("x");
  r.ok(await until(async () => (await panel.locator(".chat-send").isVisible()) && !(await stop.isVisible())), "text in the box: ↑ again (a mid-turn send)");
  await ta.fill("");
  const linesBefore = typed().length;
  const stopped = page.waitForResponse((x) => x.url().includes("/interrupt"), { timeout: 10000 }).catch(() => null);
  await stop.tap();
  r.ok((await stopped)?.status() === 200, "■ → POST /interrupt 200");
  r.ok(await until(() => { tmux(["send-keys", "-t", tmuxOf("alpha"), "Enter"]); return typed().slice(linesBefore).some((l) => l.includes("\x1b")); }, 5000), "■ sends one Escape to the pane");
  r.ok(await until(async () => (await agentRec("alpha"))?.state !== "working"), "the turn is over");

  // ── ⋮ menu ──
  await page.locator("#m-more").tap();
  const pop = page.locator("#m-pop");
  r.ok(await until(() => pop.isVisible()) && /Open desktop view/.test(await pop.textContent()) && (await pop.locator(".m-seg-b").count()) === 3, "⋮ → density + Open desktop view");
  r.ok(!/copy|share|rename|archive/i.test(await pop.textContent()), "…no copy / share / rename / archive");
  await sleep(300);
  await shot(page, "menu");
  await page.locator("#m-scrim").tap({ position: { x: 20, y: 600 } });
  r.ok(await until(() => pop.isHidden()), "a tap outside closes it");

  // ── reload restores the agent ──
  await page.reload({ waitUntil: "domcontentloaded" });
  r.ok(await until(async () => (await page.locator("#m-conv").isVisible()) && (await page.locator("#m-title").textContent()) === "Alpha" && (await panel.locator(".ci-user").count()) >= 8), "a reload of /m#alpha opens Alpha again");
  await page.locator("#m-back").tap();
  r.ok(await until(() => page.locator("#m-list").isVisible()), "← → the list");

  // ── permission card ──
  await rows.locator('.m-row[data-sid="carl"]').tap();
  const card = panel.locator(".chat-dialog");
  r.ok(await until(() => card.isVisible()) && (await card.locator(".cd-opt").count()) === 4, "carl's conversation shows the permission card with four options");
  r.ok((await card.locator(".cd-opt").first().boundingBox()).height >= 44, "the option buttons are at least 44 px tall");
  await shot(page, "permission");
  await card.locator(".cd-opt").first().tap();
  r.ok(await until(() => keys().join(",") === "1", 5000), `a tap on Yes → claude got "1" (${keys().join(",")})`);
  r.ok(await until(() => card.isHidden(), 10000), "…the card goes once the pane is idle");
  await page.locator("#m-back").tap();

  // ── ack on dwell ──
  r.ok((await agentRec("beta")).ackRev === 0, "beta is unread on the record");
  await rows.locator('.m-row[data-sid="beta"]').tap();
  r.ok(await until(async () => (await panel.locator(".ci-user").count()) === 1), "beta's conversation paints");
  r.ok(await until(async () => (await agentRec("beta")).ackRev === 2, 6000), "a second on screen → ackRev = attentionRev on the record");
  await page.locator("#m-back").tap();
  r.ok(await until(async () => !(await rows.locator(".m-row.need[data-sid=beta]").count())), "…and beta leaves \"Needs you\"");

  // ── a shell agent ──
  await rows.locator('.m-row[data-sid="gamma"]').tap();
  r.ok(await until(async () => /No conversation/.test(await panel.textContent())), "a shell agent says it has no conversation");
  r.ok(await overflow(page), "…no overflow there either");
  r.ok((await agentRec("gamma")).ackRev === 0, "…and is not acked (nothing to read)");

  // ── what the page loads, the manifest ──
  r.ok(!requests.some((p) => p === "/app.js" || /xterm/.test(p) || /^\/(artifacts|annotations|palette|terminal)\.js$/.test(p)), `no app.js / xterm / artifacts / terminal requests (${[...new Set(requests.filter((p) => !p.startsWith("/api/")))].join(" ")})`);
  r.ok(await page.locator('link[rel="manifest"][href="/m/manifest.webmanifest"]').count() === 1, "the page links the phone manifest");
  const man = await (await fetch(`${env.baseUrl}/m/manifest.webmanifest`)).json();
  r.ok(man.start_url === "/m" && man.scope === "/m" && man.display === "standalone" && man.name === "Hadron — m46" && Array.isArray(man.icons) && man.icons.length >= 1, `manifest: "${man.name}", start_url ${man.start_url}, standalone`);
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.fail(`threw: ${e.stack || e.message}`);
} finally {
  await browser?.close().catch(() => {});
  await env.stop();
}
r.finish();
