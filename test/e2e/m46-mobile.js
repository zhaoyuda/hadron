/**
 * Module M46 — the phone client (/m: client/m/index.html + m.js + m.css, standalone).
 *
 * A phone context (412×915, dpr 3, isMobile, touch) against a seeded workspace:
 *   - the list: every agent with its backend mark, state and last-reply snippet;
 *     blocked first, then done-unread, then working, then idle
 *   - a tap opens the conversation (/m#<id>); a run of tool calls is ONE row
 *     ("Ran 2 commands, edited 1 file · 1 failed") that expands to one-line rows,
 *     a row tap shows its clipped result; thinking is not drawn
 *   - a new exchange lands at the bottom when following; scrolled up a "↓ N new" pill
 *   - send → a pending bubble → recorded by the fixture claude (claude-m33.sh), once
 *   - a send whose POST is lost → "Not sure this was sent" → Retry delivers exactly once
 *   - a permission card (claude-m34.sh) answered by a tap; a stale card's 409 repaints
 *   - ■ stop while working → POST /interrupt → one Escape
 *   - the offline banner while /api fails, gone once it answers
 *   - a codex conversation (m38's rollout) paints
 *   - a hostile reply (<img onerror>, <script>, [x](javascript:)) renders inert
 *   - the page requests none of the desktop client's files
 * Screenshots: m46-list, m46-conversation, m46-permission, m46-composer.
 *
 * Run: node test/e2e/m46-mobile.js
 */
import { chromium } from "playwright";
import { writeFileSync, appendFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, chmodSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { bootWorkspace, authHeaders, reporter, screenshotDir, waitPaneProvisioned } from "./harness.js";
import { claudeProjectDir } from "../../server/resume.js";

const r = reporter("M46 phone client");
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-m46-claude-"));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const CODEX = mkdtempSync(join(tmpdir(), "hadron-m46-codex-"));
process.env.CODEX_HOME = CODEX;
const CX_SID = "00000000-0000-7000-8000-00000000c0de";
const SID = { alpha: randomUUID(), beta: randomUUID(), carl: randomUUID(), evil: randomUUID() };
const now = () => new Date().toISOString();
const rec = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: now(), ...o }) + "\n";
const user = (text) => rec({ type: "user", message: { role: "user", content: text } });
const asst = (id, content) => rec({ type: "assistant", message: { id, role: "assistant", content: typeof content === "string" ? [{ type: "text", text: content }] : content, model: "claude-opus-5-5", usage: { input_tokens: 64000, output_tokens: 5 }, stop_reason: "end_turn" } });
const result = (id, content, isError) => rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } });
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
    agent({ id: "beta", name: "Beta", attentionRev: 2, ackRev: 0, attentionAt: now(), runtime: runtime(SID.beta) });
    agent({ id: "carl", name: "Carl", runtime: runtime(SID.carl) });
    agent({ id: "evil", name: "Evil", runtime: runtime(SID.evil) });
    agent({ id: "dave", name: "Dave", launchCommand: "shell" });
    agent({ id: "cx", name: "Codex agent", backend: "codex", launchCommand: "codex", runtime: { ...runtime(CX_SID), desiredRuntime: "codex" } });
    let t = "";
    for (let i = 0; i < 6; i++) {
      t += user(`第 ${i} 个问题：看看 \`server/index.js\``);
      t += asst(`a${i}`, [
        { type: "thinking", thinking: `SECRET-THOUGHT-${i}` },
        { type: "text", text: `回答 ${i}，这里有 \`inline\` 代码。\n\n\`\`\`js\nconst veryLongIdentifierName = someFunction(argumentNumberOne, argumentNumberTwo, argumentNumberThree);\n\`\`\`` },
        { type: "tool_use", id: `tb${i}`, name: "Bash", input: { command: "ls -la" } },
      ]);
      t += result(`tb${i}`, `total ${i}\nfile-a\nfile-b`);
      t += asst(`a${i}b`, [{ type: "tool_use", id: `te${i}`, name: "Edit", input: { file_path: join(ws, "server/index.js"), old_string: "a", new_string: "b" } }]);
      t += result(`te${i}`, "ok");
      t += asst(`a${i}c`, [{ type: "tool_use", id: `tf${i}`, name: "Bash", input: { command: "npm test" } }]);
      t += result(`tf${i}`, "exit 1: 3 failing", true);
    }
    transcript = join(dir, `${SID.alpha}.jsonl`);
    writeFileSync(transcript, t + user("最后一问") + asst("alast", "最后的回答。"));
    writeFileSync(join(dir, `${SID.beta}.jsonl`), user("beta 做完了吗") + asst("b1", "做完了，测试都过了。"));
    writeFileSync(join(dir, `${SID.carl}.jsonl`), user("删掉 zz.txt") + asst("c1", "好的，我来删。"));
    writeFileSync(join(dir, `${SID.evil}.jsonl`), user("show me") + asst("e1", `HOSTILE <img src=x onerror="window.__pwn=1"> <script>window.__pwn=2</script> [click](javascript:window.__pwn=3) <iframe src="https://example.com"></iframe> <a href="data:text/html,x" onclick="window.__pwn=4">d</a> \`ok\``));
    const day = join(CODEX, "sessions", "2026", "12", "06");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-12-06T10-00-00-${CX_SID}.jsonl`), readFileSync(new URL("../unit/fixtures/codex/rollout-chat.jsonl", import.meta.url), "utf8").replaceAll("/work/demo", ws));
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
const count = (s) => typed().filter((l) => l.includes(s)).length;
const keys = () => (existsSync(LOG34) ? readFileSync(LOG34, "utf-8") : "").split("\n").filter(Boolean);
const tmuxOf = (id) => `hadron-${env.wsName}-${id}`;
const tmux = (args) => env.tmux(args).trim();
const SHOTS = process.env.M46_SHOTS || screenshotDir();
const shot = (page, name) => page.screenshot({ path: join(SHOTS, `m46-${name}.png`) });
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

try {
  browser = await chromium.launch();

  // ── provision the two fixture agents' panes through the dashboard ──
  const desk = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const dp = await desk.newPage();
  await dp.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  for (const [id, fix, args] of [["alpha", FIX33, `${transcript} ${LOG33}`], ["carl", FIX34, LOG34]]) {
    await dp.locator(`.dk[data-sid="${id}"]`).first().click();
    const tn = tmuxOf(id);
    r.ok(await until(() => { try { tmux(["has-session", "-t", tn]); return true; } catch { return false; } }) && await waitPaneProvisioned(tn), `${id}'s pane is provisioned`);
    if (id === "carl") tmux(["resize-window", "-t", tn, "-x", "130", "-y", "40"]);
    tmux(["send-keys", "-t", tn, `exec ${fix} ${args}`, "Enter"]);
    r.ok(await until(() => tmux(["display-message", "-t", tn, "-p", "#{pane_current_command}"]) === "claude"), "…and a process named claude runs in it");
  }
  await desk.close();
  r.ok(await until(async () => (await agentRec("alpha"))?.state === "idle" && (await agentRec("carl"))?.state === "blocked"), "alpha idle at its prompt, carl blocked on a permission dialog");

  // ── the phone ──
  const phone = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const page = await phone.newPage();
  const pageErrors = [], requests = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("request", (q) => requests.push(q.url()));
  const paths = () => requests.map((u) => new URL(u).pathname);
  await page.goto(`${env.baseUrl}/m`, { waitUntil: "domcontentloaded" });
  const rows = page.locator("#rows");
  r.ok(await until(async () => (await rows.locator(".row").count()) >= 6), "the list paints every agent");
  const hasMarked = await page.evaluate(() => typeof marked !== "undefined");
  r.ok(true, `marked from the CDN ${hasMarked ? "loaded" : "NOT loaded (markdown falls back to plain text)"}`);
  const order = await rows.locator(".row").evaluateAll((els) => els.map((e) => e.dataset.id));
  r.ok(order[0] === "carl" && order[1] === "beta", `blocked, then done-unread first (${order.join(" ")})`);
  const rowText = async (id, sel) => (await rows.locator(`.row[data-id="${id}"] ${sel}`).textContent()).trim();
  r.ok(await rows.locator('.row[data-id="carl"].st-need').count() === 1 && (await rowText("carl", ".row-state")) === "Needs input", "carl: needs input");
  r.ok(await rows.locator('.row[data-id="beta"].st-done').count() === 1 && (await rowText("beta", ".row-snip")) === "做完了，测试都过了。", "beta: done-unread with its last reply");
  r.ok((await rowText("dave", ".av")) === "$" && (await rowText("dave", ".row-snip")) === "shell", "dave: a shell agent, shell mark");
  r.ok((await rowText("alpha", ".av")) === "C" && (await rowText("cx", ".av")) === "X" && await rows.locator('.row[data-id="alpha"].st-idle').count() === 1, "backend marks C / X, alpha idle");
  r.ok((await rows.locator(".row").first().boundingBox()).height >= 44, "rows are at least 44 px tall");
  r.ok(await overflow(page), "list: no horizontal overflow at 412");
  await shot(page, "list");

  // ── open alpha: tool runs, thinking hidden ──
  await rows.locator('.row[data-id="alpha"]').tap();
  const items = page.locator("#items");
  r.ok(await until(async () => (await items.locator(".msg.user").count()) === 7), "a tap opens the seeded conversation (7 prompts)");
  r.ok(new URL(page.url()).hash === "#alpha" && (await page.locator("#title").textContent()) === "Alpha", "URL /m#alpha, title Alpha");
  r.ok(!(await items.textContent()).includes("SECRET-THOUGHT"), "thinking is not drawn");
  const heads = items.locator(".tools-head");
  r.ok((await heads.count()) === 6, `each run of tool calls is one row (${await heads.count()})`);
  const headText = (await heads.first().textContent()).replace(/\s+/g, " ");
  r.ok(/^Ran 2 commands, edited 1 file\s*· 1 failed/.test(headText), `summary "${headText}"`);
  r.ok(await until(async () => !(await page.locator("#ring").isHidden()) && (await page.locator("#ring-n").textContent()) === "32"), "the header ring shows the context (32)");
  r.ok(await overflow(page), "conversation: no horizontal overflow (code scrolls inside)");
  await heads.last().tap();
  const tools = items.locator(".msg.tools").last().locator(".tool");
  r.ok(await until(async () => (await tools.count()) === 3), "a tap expands the run to three one-line rows");
  r.ok((await tools.nth(2).locator(".tool-mark").textContent()) === "✗" && (await tools.nth(1).locator(".tool-arg").textContent()) === "server/index.js", "rows carry ✓/✗ and the path relative to the cwd");
  await tools.nth(2).tap();
  r.ok(await until(async () => /3 failing/.test(await items.locator(".msg.tools").last().locator(".tool-out").textContent().catch(() => ""))), "a row tap shows its clipped result");
  await page.locator("#scroll").evaluate((s) => { s.scrollTop = s.scrollHeight; });
  await sleep(300);
  await shot(page, "conversation");

  // ── a new exchange: at the bottom it follows, scrolled up it is a pill ──
  appendFileSync(transcript, user("新的问题 A") + asst("anew1", "新的回答 A。"));
  r.ok(await until(async () => /新的回答 A/.test(await items.locator(".msg.md").last().textContent())), "a new exchange lands at the bottom");
  r.ok(await page.locator("#scroll").evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight < 48), "…and the view follows it");
  await page.locator("#scroll").evaluate((s) => { s.scrollTop = 0; s.dispatchEvent(new Event("scroll")); });
  await sleep(300);
  appendFileSync(transcript, user("新的问题 B") + asst("anew2", "新的回答 B。"));
  const pill = page.locator("#pill");
  r.ok(await until(async () => (await pill.isVisible()) && /↓ \d+ new/.test(await pill.textContent())), "scrolled up: a \"↓ N new\" pill");
  r.ok(await page.locator("#scroll").evaluate((s) => s.scrollTop < 50), "…and the reader stays where they were");
  await pill.tap();
  r.ok(await until(async () => (await pill.isHidden()) && await page.locator("#scroll").evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight < 48)), "the pill jumps to the bottom");

  // ── composer: Enter is a newline; send → pending → recorded ──
  const ta = page.locator("#input");
  await ta.tap();
  await ta.type("第一行", { delay: 15 });
  await ta.press("Enter");
  await ta.type("第二行", { delay: 15 });
  await sleep(300);
  r.ok((await ta.inputValue()) === "第一行\n第二行" && !typed().join("\n").includes("第一行"), "Enter is a newline, nothing sent");
  r.ok(await page.evaluate(() => localStorage.getItem("hadron-m-draft-alpha")) === "第一行\n第二行", "…the draft is kept on this device");
  await shot(page, "composer");
  await ta.fill("");
  await ta.type("手机发的消息", { delay: 15 });
  await page.locator("#send").tap();
  r.ok((await ta.inputValue()) === "", "the composer empties at once");
  r.ok(await until(async () => (await page.locator("#pending .pend").count()) === 1, 3000), "a pending bubble shows");
  r.ok(await until(() => count("手机发的消息") === 1, 15000), "the message reaches claude");
  r.ok(await until(async () => (await items.locator(".msg.user .bubble", { hasText: "手机发的消息" }).count()) === 1 && (await page.locator("#pending .pend").count()) === 0), "…recorded: the bubble is in the conversation, the pending row is gone");
  await sleep(1500);
  r.ok(count("手机发的消息") === 1, "…exactly once");

  // ── a lost POST: uncertain, Retry delivers once ──
  let aborted = 0;
  await page.route("**/api/sessions/alpha/message", (route) => { if (!aborted++) return route.abort(); return route.continue(); });
  await ta.type("丢失的消息", { delay: 15 });
  await page.locator("#send").tap();
  const pend = page.locator("#pending .pend");
  r.ok(await until(async () => (await pend.count()) === 1 && /Not sure this was sent/.test(await pend.textContent())), "a lost POST → \"Not sure this was sent\" with Retry");
  await sleep(1500);
  r.ok(count("丢失的消息") === 0, "…never resent on its own");
  await pend.locator("button", { hasText: "Retry" }).tap();
  r.ok(await until(() => count("丢失的消息") === 1, 15000), "Retry delivers it");
  r.ok(await until(async () => (await pend.count()) === 0), "…and the row goes once recorded");
  await sleep(1500);
  r.ok(count("丢失的消息") === 1, "…exactly once");
  await page.unroute("**/api/sessions/alpha/message");

  // ── ■ stop ──
  tmux(["send-keys", "-t", tmuxOf("alpha"), "M33WORK", "Enter"]);
  r.ok(await until(async () => (await agentRec("alpha"))?.state === "working"), "the fixture shows a running turn");
  const stop = page.locator("#stop");
  r.ok(await until(async () => (await stop.isVisible()) && !(await page.locator("#send").isVisible())), "working + empty box: ■ in place of ↑");
  r.ok(await rows.locator('.row[data-id="alpha"].st-work .row-state').textContent() === "Working", "…and the list marks alpha Working");
  await ta.type("x");
  r.ok(await until(async () => (await page.locator("#send").isVisible()) && !(await stop.isVisible())), "text in the box: ↑ again");
  await ta.fill("");
  const linesBefore = typed().length;
  r.ok(await until(() => stop.isVisible(), 3000), "box emptied: ■ again");
  const stopped = page.waitForResponse((x) => x.url().includes("/interrupt"), { timeout: 10000 }).catch(() => null);
  await stop.tap();
  r.ok((await stopped)?.status() === 200, "■ → POST /interrupt 200");
  r.ok(await until(() => { tmux(["send-keys", "-t", tmuxOf("alpha"), "Enter"]); return typed().slice(linesBefore).some((l) => l.includes("\x1b")); }, 5000), "…one Escape reaches the pane");
  r.ok(await until(async () => (await agentRec("alpha"))?.state !== "working"), "the turn is over");

  // ── offline banner ──
  await page.route("**/api/**", (route) => route.abort());
  r.ok(await until(() => page.locator("#offline").isVisible(), 8000) && /Offline/.test(await page.locator("#offline").textContent()), "polls failing → the offline banner");
  await page.unroute("**/api/**");
  r.ok(await until(() => page.locator("#offline").isHidden(), 8000), "…gone once the server answers");

  // ── permission card ──
  await page.locator("#back").tap();
  r.ok(await until(() => page.locator("#list-screen").isVisible()), "← → the list");
  await rows.locator('.row[data-id="carl"]').tap();
  const card = page.locator("#card");
  r.ok(await until(() => card.isVisible()) && (await card.locator(".opt").count()) === 4, "carl's conversation shows the permission card with four options");
  r.ok(/rm -f zz\.txt/.test(await card.locator(".card-code").textContent()) && (await card.locator(".opt").first().boundingBox()).height >= 44, "…with the command and ≥ 44 px options");
  await shot(page, "permission");
  await card.locator(".opt").first().tap();
  r.ok(await until(() => keys().join(",") === "1", 5000), `a tap on Yes → claude got "1" (${keys().join(",")})`);
  r.ok(await until(() => card.isHidden(), 10000), "…the card goes once the pane is idle");

  // stale card: the list is frozen with the dialog, the terminal answers it first
  tmux(["send-keys", "-t", tmuxOf("carl"), "D"]);
  r.ok(await until(async () => (await agentRec("carl"))?.dialog?.key && (await agentRec("carl")).state === "blocked"), "the dialog is back");
  r.ok(await until(() => card.isVisible()), "…and so is the card");
  const frozen = JSON.stringify(await (await api("GET", "/api/sessions")).json());
  await page.route("**/api/sessions", (route) => route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: frozen }) : route.continue());
  tmux(["send-keys", "-t", tmuxOf("carl"), "1"]);
  r.ok(await until(async () => (await agentRec("carl"))?.state !== "blocked"), "answered in the terminal");
  const before = keys().length;
  const ans = page.waitForResponse((x) => x.url().includes("/dialog/answer"), { timeout: 8000 }).catch(() => null);
  await card.locator(".opt").first().tap();
  r.ok((await ans)?.status() === 409, "the stale card's tap → 409");
  r.ok(await until(() => card.isHidden(), 3000) && /Already answered/.test(await page.locator("#toast").textContent()), "…the card repaints from the server's picture (gone, \"Already answered\")");
  await sleep(500);
  r.ok(keys().length === before, "…nothing typed into the pane");
  await page.unroute("**/api/sessions");

  // ── a hostile reply ──
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="evil"]').tap();
  r.ok(await until(async () => /HOSTILE/.test(await items.textContent())), "evil's reply paints");
  await sleep(500);
  const inert = await items.evaluate((box) => ({
    bad: box.querySelectorAll("img, script, iframe, [onerror], [onclick]").length,
    hrefs: [...box.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    pwn: window.__pwn,
  }));
  r.ok(inert.bad === 0 && inert.pwn === undefined && inert.hrefs.every((h) => h === null), `hostile markup is inert (${JSON.stringify(inert)})`);

  // ── codex ──
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="cx"]').tap();
  r.ok(await until(async () => (await items.locator(".msg.user").count()) >= 1 && (await items.locator(".msg.md").count()) >= 1), `a codex conversation paints (${await items.locator(".msg.user").count()} prompts)`);
  r.ok(/[\u4e00-\u9fff]/.test(await items.locator(".msg.user").first().textContent()) && /^codex/.test(await page.locator("#sub").textContent()), "…its Chinese prompt, the header says codex");

  // ── ack on dwell ──
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="beta"]').tap();
  r.ok(await until(async () => (await agentRec("beta")).ackRev === 2, 8000), "a second on beta's conversation acks it");

  // ── what the page loads ──
  const desktop = ["/chat.js", "/markdown.js", "/tool-lines.js", "/chat.css", "/app.js", "/style.css"];
  r.ok(!paths().some((p) => desktop.includes(p) || /xterm/.test(p)), `none of the desktop files are requested (${[...new Set(paths().filter((p) => !p.startsWith("/api/")))].join(" ")})`);
  r.ok(!requests.some((u) => u.includes(env.token)), "no token in any URL");
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.fail(`threw: ${e.stack || e.message}`);
} finally {
  await browser?.close().catch(() => {});
  await env.stop();
}
r.finish();
