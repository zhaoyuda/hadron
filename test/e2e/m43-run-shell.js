/**
 * Module M43 — ▷ Run on a chat code block runs it in a shell tab.
 *
 * chat.js chatDecorateCode / chatRunPlan + terminal.js runInShellTab over
 * POST /api/sessions/:id/shell-run (test-shell-run.js is the server side):
 *   - a seeded transcript with a ```bash block → ▷ Run opens the agent's shell
 *     tab "Shell 1", makes it the active tab and the command's output is on
 *     its screen; nothing is typed into the agent's own pane; the note under
 *     the block names the tab and the cwd it ran in
 *   - a two-line bash block first shows a confirm row with the whole text, the
 *     tab and its cwd (POST dryRun, nothing typed); Run there types it whole
 *     into the same tab (both outputs)
 *   - a console block mixing "$ " prompts with output offers no Run
 *   - a cursor-backend agent's chat offers no ▾ "Run in claude's session"
 *   - the ▾ item on a claude agent opens an inline confirm row naming the
 *     exact `!cmd` and the agent's cwd; Cancel and Esc send nothing; Run sends
 *     the `!cmd` to the outbox
 *   - with a permission dialog up (sessions list rewritten in flight) the item
 *     is disabled with the reason as its tooltip; while working it says
 *     "queued until the turn ends"
 *
 * Run: node test/e2e/m43-run-shell.js
 */
import { chromium } from "playwright";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { execFileSync } from "child_process";
import { bootWorkspace, reporter, screenshotDir } from "./harness.js";
import { claudeProjectDir } from "../../server/resume.js";

const r = reporter("M43 run in a shell tab");
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-m43-claude-"));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const SID = randomUUID();
const now = () => new Date().toISOString();
const rec = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: now(), ...o }) + "\n";
const REPLY = [
  "Run this:",
  "```bash\necho M43_$((40+3))_OUT\n```",
  "Then these two:",
  "```bash\necho M43_FIRST_$((1+1))\necho M43_SECOND_$((2+1))\n```",
  "And this one:",
  "```sh\npwd\n```",
  "Output looks like:",
  "```console\n$ ls\nfile-a\n```",
].join("\n\n");

let WS;
const env = await bootWorkspace({
  name: "m43",
  landing: "chat",
  seed(ws) {
    WS = ws;
    const dir = join(CONFIG, "projects", claudeProjectDir(ws));
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(ws, ".hadron", "agents"), { recursive: true });
    writeFileSync(join(ws, ".hadron", "agents", "alpha.json"), JSON.stringify({
      id: "alpha", name: "Alpha", group: "Workers", cwd: ws,
      runtime: { desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now(), sessionId: SID, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() },
    }, null, 2));
    writeFileSync(join(ws, ".hadron", "agents", "curs.json"), JSON.stringify({ id: "curs", name: "Curs", group: "Workers", cwd: ws, backend: "cursor", launchCommand: "cursor" }, null, 2));
    writeFileSync(join(dir, `${SID}.jsonl`),
      rec({ type: "user", message: { role: "user", content: "what should I run?" } }) +
      rec({ type: "assistant", message: { id: "m1", role: "assistant", model: "claude-x", content: [{ type: "text", text: REPLY }], usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: "end_turn" } }));
  },
});
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, timeout = 12000) { const s = Date.now(); while (Date.now() - s < timeout) { if (await fn()) return true; await wait(200); } return fn(); }
const capture = (name) => { try { return execFileSync("tmux", ["capture-pane", "-t", name, "-p", "-S", "-200"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
let browser;

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const posts = [];
  page.on("request", (q) => { if (q.method() === "POST" && /\/api\/sessions\/[^/]+\/(message|shell-run)/.test(q.url())) posts.push({ url: q.url(), body: q.postData() }); });
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator(`.dk[data-sid="alpha"]`).first().click();
  const chat = page.locator("#chat-container");
  const blocks = chat.locator(".ci-code");
  r.ok(await until(async () => (await blocks.count()) === 4), `the reply's four code blocks are drawn (${await blocks.count()})`);
  r.ok((await chat.locator(".ci-code-run").count()) === 3, "each shell-language block offers ▷ Run");
  r.ok((await blocks.nth(3).locator(".ci-code-run").count()) === 0 && (await blocks.nth(3).locator(".ci-code-more").count()) === 0, "a console block mixing \"$ \" prompts with output offers no Run and no ▾");
  const title0 = await blocks.nth(0).locator(".ci-code-run").getAttribute("title");
  r.ok(title0 === "Run in a shell tab: echo M43_$((40+3))_OUT", `the tooltip names the shell tab and the exact command (${title0})`);
  r.ok((await blocks.nth(1).locator(".ci-code-more").count()) === 0 && (await blocks.nth(0).locator(".ci-code-more").count()) === 1, "a two-line block has no ▾ (the ! path is single-line only), a one-line block has one");

  // ── ▷ Run → shell tab ──
  await blocks.nth(0).locator(".ci-code-run").click();
  r.ok(await until(() => page.evaluate(() => activeTab === "shell:1")), `the shell tab becomes the active tab (${await page.evaluate(() => activeTab)})`);
  const shellText = () => page.evaluate(() => {
    const inst = shellInstances.get(`${activeSessionId}:shell:1`);
    if (!inst) return "";
    const b = inst.term.buffer.active; let s = "";
    for (let i = 0; i < b.length; i++) s += b.getLine(i).translateToString(true) + "\n";
    return s;
  });
  r.ok(await until(async () => (await shellText()).includes("M43_43_OUT")), "the command's output is on the shell tab's screen");
  r.ok((await page.locator("#ws-header").textContent().catch(() => "")).includes("Shell 1") || (await page.locator("text=Shell 1").count()) > 0, "a \"Shell 1\" tab is listed");
  await page.screenshot({ path: join(screenshotDir(), "m43-shell-tab.png") });
  r.ok(!capture(`hadron-${env.wsName}-alpha`).includes("M43_"), "nothing was typed into the agent's own pane");
  r.ok(capture(`hadron-${env.wsName}-alpha-sh1`).split("M43_43_OUT").length - 1 === 1, "the shell tab ran it exactly once (tmux capture)");
  const note0 = await blocks.nth(0).locator(".ci-code-err.ci-code-ok").textContent().catch(() => "");
  r.ok(note0 === `Typed into sh1 · ${WS}`, `the note under the block names the tab and the cwd it ran in (${note0})`);

  // back to the chat, run the two-line block: same tab, both lines
  await page.locator(`.dk[data-sid="alpha"]`).first().click();
  await page.evaluate(() => switchTab("chat"));
  r.ok(await until(async () => (await blocks.count()) === 4), "back on the chat");
  await blocks.nth(1).locator(".ci-code-run").click();
  const mconf = blocks.nth(1).locator(".ci-code-confirm");
  r.ok(await until(async () => (await mconf.count()) === 1), "a two-line block opens a confirm row first");
  const mtext = await mconf.locator("pre.ci-cc-cmd").textContent().catch(() => ""), mlabel = await mconf.locator(".ci-cc-label").textContent().catch(() => ""), mcwd = await mconf.locator(".ci-cc-cwd").textContent().catch(() => "");
  r.ok(mtext === "echo M43_FIRST_$((1+1))\necho M43_SECOND_$((2+1))" && /\bsh1\b/.test(mlabel) && mcwd === WS, `the confirm row shows the whole text, the tab and its cwd (${JSON.stringify({ mtext, mlabel, mcwd })})`);
  await wait(500);
  r.ok(!(await shellText()).includes("M43_FIRST_2") && posts.filter((p) => /shell-run/.test(p.url)).length === 2 && JSON.parse(posts.at(-1).body).dryRun === true, "the confirm row asked with dryRun and nothing was typed yet");
  await page.screenshot({ path: join(screenshotDir(), "m43-multiline-confirm.png") });
  await mconf.locator(".ci-cc-run").click();
  const mran = await until(async () => { const t = await shellText(); return t.includes("M43_FIRST_2") && t.includes("M43_SECOND_3"); }), mtab = await page.evaluate(() => activeTab);
  r.ok(mran && mtab === "shell:1", `a two-line block runs whole in the same tab (both outputs, still Shell 1)${mran && mtab === "shell:1" ? "" : ` (tab ${mtab}; sh1 shows: ${JSON.stringify(capture(`hadron-${env.wsName}-alpha-sh1`).trim().split("\n").slice(-6))})`}`);
  r.ok(posts.filter((p) => /shell-run/.test(p.url)).length === 3 && posts.every((p) => !/\/message/.test(p.url)), `three POSTs to /shell-run (run, dryRun, run), none to /message (${posts.map((p) => p.url.split("/").pop()).join(",")})`);
  const bound = JSON.parse(posts.filter((p) => /shell-run/.test(p.url)).at(-1).body);
  r.ok(bound.shell === "sh1" && bound.cwd === WS && !bound.dryRun, `the run sends the tab and cwd the confirm row showed (${JSON.stringify({ shell: bound.shell, cwd: bound.cwd })})`);
  r.ok(!(await chat.locator(".ci-code-err:not(.ci-code-ok)").count()), "no inline error");

  // the run tab moved out of the agent's folder: one line asks first, naming it
  await wait(400);
  execFileSync("tmux", ["send-keys", "-t", `hadron-${env.wsName}-alpha-sh1`, "cd /tmp", "Enter"], { stdio: "ignore" });
  await wait(600);
  await page.evaluate(() => switchTab("chat"));
  await until(async () => (await blocks.count()) === 4);
  await blocks.nth(0).locator(".ci-code-run").click();
  const oconf = blocks.nth(0).locator(".ci-code-confirm");
  r.ok(await until(async () => (await oconf.count()) === 1), "one line into a run tab outside the agent's folder opens a confirm row");
  const ocwd = await oconf.locator(".ci-cc-cwd").textContent().catch(() => "");
  r.ok(ocwd === "/tmp" && capture(`hadron-${env.wsName}-alpha-sh1`).split("M43_43_OUT").length - 1 === 1, `…naming that cwd, nothing typed yet (${ocwd})`);
  await oconf.locator(".ci-cc-run").click();
  r.ok(await until(() => capture(`hadron-${env.wsName}-alpha-sh1`).split("M43_43_OUT").length - 1 === 2), "confirmed → it runs there");
  const onote = await blocks.nth(0).locator(".ci-code-err.ci-code-ok").textContent().catch(() => "");
  r.ok(onote === "Typed into sh1 · /tmp", `the note names /tmp (${onote})`);

  // ── ▾ Run in claude's session ──
  await page.evaluate(() => switchTab("chat"));
  await until(async () => (await blocks.count()) === 4);
  posts.length = 0;
  const pwdBlock = blocks.nth(2);
  await pwdBlock.locator(".ci-code-more").click();
  const item = pwdBlock.locator(".ci-code-menu-item");
  r.ok((await item.count()) === 1 && (await item.textContent()) === "Run in claude's session (!)", `▾ offers "Run in claude's session (!)" (${await item.textContent().catch(() => "-")})`);
  await item.click();
  const confirm = pwdBlock.locator(".ci-code-confirm");
  r.ok((await confirm.locator(".ci-cc-cmd").textContent()) === "!pwd" && (await confirm.locator(".ci-cc-cwd").textContent()) === WS, `the confirm row names the exact !cmd and the agent's cwd (${await confirm.locator(".ci-cc-cmd").textContent()} in ${await confirm.locator(".ci-cc-cwd").textContent()})`);
  await page.screenshot({ path: join(screenshotDir(), "m43-confirm.png") });
  await confirm.locator(".ci-cc-cancel").click();
  await wait(600);
  r.ok((await confirm.count()) === 0 && posts.length === 0, "Cancel closes the row and sends nothing");
  await pwdBlock.locator(".ci-code-more").click();
  await pwdBlock.locator(".ci-code-menu-item").click();
  await page.keyboard.press("Escape");
  await wait(600);
  r.ok((await confirm.count()) === 0 && posts.length === 0, "Esc closes the row and sends nothing");
  await pwdBlock.locator(".ci-code-more").click();
  await pwdBlock.locator(".ci-code-menu-item").click();
  await page.keyboard.press("Enter");
  r.ok(await until(() => posts.some((p) => /\/message/.test(p.url) && JSON.parse(p.body).text === "!pwd")), `Enter sends "!pwd" to the outbox (${posts.map((p) => p.body).join(" | ")})`);

  // ── a dialog up / working (sessions list rewritten in flight) ──
  let mode = "blocked";
  await page.route("**/api/sessions*", async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    try {
      const list = JSON.parse(body);
      for (const s of list) if (s.id === "alpha") {
        s.state = mode;
        if (mode === "blocked") { s.blockReason = "Needs input"; s.dialog = { kind: "permission", title: "Bash command", key: "abcd1234", options: [{ n: 1, label: "Yes" }] }; }
      }
      body = JSON.stringify(list);
    } catch {}
    await route.fulfill({ response: res, body });
  });
  await until(() => page.evaluate(() => sessions.find((s) => s.id === "alpha")?.state === "blocked"), 10000);
  await pwdBlock.locator(".ci-code-more").click();
  const dis = pwdBlock.locator(".ci-code-menu-item");
  r.ok((await dis.getAttribute("class")).includes("disabled") && /permission dialog/.test(await dis.getAttribute("title")), `with a dialog up the item is disabled, the reason its tooltip (${await dis.getAttribute("title")})`);
  posts.length = 0;
  await dis.click();
  await wait(400);
  r.ok((await confirm.count()) === 0 && posts.length === 0, "…a click on it opens nothing and sends nothing");
  await page.screenshot({ path: join(screenshotDir(), "m43-disabled.png") });
  await pwdBlock.locator(".ci-code-more").click(); // close
  mode = "working";
  await until(() => page.evaluate(() => sessions.find((s) => s.id === "alpha")?.state === "working"), 10000);
  await pwdBlock.locator(".ci-code-more").click();
  r.ok((await pwdBlock.locator(".ci-code-menu-item").textContent()) === "Run in claude's session (!) — queued until the turn ends", `while working the item says it is queued (${await pwdBlock.locator(".ci-code-menu-item").textContent()})`);
  await pwdBlock.locator(".ci-code-more").click();
  await page.unroute("**/api/sessions*");

  // ── a cursor agent: no claude's-session item ──
  await page.locator(`.dk[data-sid="curs"]`).first().click();
  await until(() => page.evaluate(() => activeSessionId === "curs"));
  const cur = await page.evaluate(() => {
    const root = document.querySelector("#chat-container .chat");
    const s = sessions.find((x) => x.id === "curs");
    const host = document.createElement("div"); host.className = "ci-md md-preview";
    host.innerHTML = '<pre><code class="language-bash">pwd</code></pre>';
    root.querySelector(".chat-list").appendChild(host);
    chatDecorateCode(host);
    const more = host.querySelector(".ci-code-more");
    return { claudeClass: root.classList.contains("chat-claude"), run: !!host.querySelector(".ci-code-run"), moreShown: !!more && getComputedStyle(more).display !== "none", hidden: chatBangState(s).hidden === true, handoffFrom: s.handoffFrom };
  });
  r.ok(cur.run && !cur.moreShown && !cur.claudeClass && cur.hidden, `a cursor agent's block keeps ▷ Run and shows no ▾ claude's-session item (${JSON.stringify(cur)})`);

  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.ok(false, `unexpected: ${e.stack || e}`);
} finally {
  try { await browser?.close(); } catch {}
  env.stop();
  try { rmSync(CONFIG, { recursive: true, force: true }); } catch {}
}
process.exit(r.finish() ? 0 : 1);
