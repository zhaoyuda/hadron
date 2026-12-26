/**
 * Module M46 — the phone client (/m: client/m/index.html + m.js + m.css, standalone).
 *
 * A phone context (412×915, dpr 3, isMobile, touch) against a seeded workspace:
 *   - the list: every agent with its backend mark, state and last-reply snippet;
 *     blocked first, then done-unread, then working, then idle
 *   - a tap opens the conversation (/m#<id>); a run of tool calls is ONE row
 *     ("3 tool calls · 1 failed") that expands to one-line rows,
 *     a row tap shows its clipped result; thinking is not drawn
 *   - a new exchange lands at the bottom when following; scrolled up a "↓ New" pill
 *   - send → a pending bubble → recorded by the fixture claude (claude-m33.sh), once
 *   - a send answered 502 with an unreadable body → "Not sure this was sent", kept across a
 *     reload, never resent, still unsure whatever the outbox says short of delivery; a lost
 *     RESPONSE is settled only by the outbox; Not delivered / Not sure rows offer Edit (the text
 *     back into the composer) and Discard, which remove the row whatever the DELETE answers
 *     (404, aborted); no row action POSTs
 *   - a Send tapped mid IME composition sends nothing
 *   - a queued message whose text was already in the conversation is not taken as delivered
 *   - a permission card (claude-m34.sh) answered by a tap; a stale card's 409 repaints;
 *     the folder-trust card shows the folder and both choices; a WebFetch note (option 3) never
 *     goes out once the pane shows another dialog (client closes the field, server 409s text);
 *     a note never carries over to another option; a truncated dialog disables every option, Cancel stays; "Needs input" with no dialog → the terminal
 *   - an empty conversation, an unreadable one, Load earlier ending on an empty page, and
 *     1500 items arriving while scrolled up (held window capped, reader's item kept; the end of the
 *     cut window says "Newer messages not loaded · Jump to latest", newer items are not taken in, a tap loads the tail); a page of only hidden items is empty and not acked
 *   - a new generation repaints; "no transcript yet" says so; a conversation that fails to
 *     load is not acked; a hung request does not stop the polling; Back frees the DOM
 *   - with the box empty while working Send is ■ (no separate button) → POST /interrupt → one Escape;
 *     disabled in flight, a refusal "Not stopped — …"; text in the box makes it Send
 *   - the offline banner while /api fails, gone once it answers
 *   - a codex conversation (m38's rollout) paints
 *   - a hostile reply (<img onerror>, <script>, [x](javascript:)) renders inert
 *   - an expanded tool row spans the conversation (> 200 px, its group is no flex row — the
 *     composer's button row is .cbar / .cbtn)
 *   - bottom sheets (Back / backdrop close): ⋮ = Session details (state, folder, group, the
 *     background counts) / Pin (PATCH, pinned first with a mark); Files = download links; the
 *     context ring opens Usage with the quota (stubbed /api/quota, fetched only when the
 *     sheet opens, nothing periodic; a failure says "Couldn't load usage — <reason>")
 *   - the model sheet: groups Anthropic / OpenAI / Google / Pi with logos, one open at a time, the
 *     agent's vendor open by default; Google, and Pi on an agent that is not Pi, are dimmed headers
 *     (aria-disabled, no chevron, a tap opens nothing); Claude rows carry the version ("Fable 5.2",
 *     the current row's from the recorded id: "Opus 5.5"), no 1M rows, Haiku behind "More models";
 *     codex's first two rows are the wire's order (the server puts the newest Astra and Sol first);
 *     "More models" expands in place, that opening only; no description nodes; a claude pick is ONE idle outbox entry; the effort row follows
 *     the highlighted codex model (stubbed codexModels gpt-9.9-astra 7 levels / gpt-9.8-sol 5 levels, default preselected);
 *     the lazy handoff: a pick across vendors ("Use Sol · High", under the notice "Switches this agent to Codex with your next
 *     message…") sends nothing — it is a pending target kept per agent in localStorage (hadron-m-handoff-<id>): a chip above
 *     the composer "Next message → Codex · Sol · High ✕", the pill shows the target with its logo, the sheet reopens on it;
 *     ✕ or a pick of the agent's own vendor clears it with no request; a reload keeps it; Send is never disabled while alpha
 *     works: ONE POST /handoff {to, model, effort, when "idle", message} (stubbed 202) → a pending row "Switches to Codex
 *     when Claude finishes this turn ✕" (✕ → DELETE /handoff/queued, text and chip back), "Waiting for Claude to finish…",
 *     after the wait "Stop it and switch now?" (Stop and switch → /interrupt, Keep waiting), "Handing off to Codex…" once
 *     started; the fired handoff moves the view to the peer ("Starting Codex…", the message as its pending row), its
 *     error is #hand-err; a refusal or handoffQueued.error keeps the text and the chip ("Handoff not done — …");
 *     an empty list → "Codex model list unavailable" + plain Codex row → {to: "codex"}; a running codex peer (wire
 *     handoffPeers) is ONE row whose target sends no model; a codex agent says "Switch in its terminal" and its Claude row
 *     is a pending target too; a Pi agent (stubbed piControl)
 *     lists Pi's models and levels and posts /pi/setting, the provider shown only for a name two
 *     providers share; 7 levels fit one row at 360 px, a 10-level model's (gpt-0.1-testwide, behind More models) row scrolls sideways
 *     and every level can be tapped
 *   - the sheet follows the polls while open (redrawn only when what it shows changed, the open
 *     group, highlight and effort kept): a claude turn starting/ending disables/enables the rows
 *     with a note, a model or effort change moves the marks, a codex peer starting to run
 *     collapses OpenAI to the one "Codex · <label> · <effort>" row; a current model behind "More
 *     models" (Haiku, a [1m] variant, a lower Pi model) shows, checked, on open; claude's effort
 *     marks nothing while unknown; codex: the stopped peer's model else config.toml's
 *     (codexDefaults) is highlighted, effort = the peer's stored one for that model, else
 *     config.toml's when the model has it, else the default; re-tapping the selected model keeps
 *     the effort; a fresher list without the chosen effort falls back to the default (render and
 *     Go); an older /api/workspace answer never replaces a newer one
 *   - vendor logos on list rows, the top bar and the model pill; a handoff family (stubbed wire)
 *     is one row, a member needing attention keeps its own; "Continued from Claude" opens the source;
 *     the peer's handoff.error is a one-line "Handoff not delivered — …" notice above the composer
 *   - "+" attachments: greyed while uploading (Send disabled), never attached to another agent,
 *     paths appended to the message one per line; 13 MB image / .exe fail with reasons and hold
 *     Send until removed with ×; an upload with no answer for 60 s fails "No answer from the
 *     server" with its request aborted, headers or not (setTimeout's 60000 shortened in the page)
 *   - the page requests none of the desktop client's files
 * marked is served from /m (no outside request is made). Screenshots: m46-list,
 * m46-conversation, m46-permission, m46-composer, m46-360 (360×780), sheet-anthropic and
 * sheet-openai (360×780); sheet3-anthropic, sheet3-openai and sheet3-pending (412×915) go to
 * $M46_SHEET3 (default: the screenshots folder).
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
let ws, transcript, carlTranscript;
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
    carlTranscript = join(dir, `${SID.carl}.jsonl`);
    writeFileSync(carlTranscript, user("删掉 zz.txt") + asst("c1", "好的，我来删。"));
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
const SHEET3 = process.env.M46_SHEET3 || SHOTS; // the 412 × 915 model-sheet screenshots (sheet3-*.png)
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
  const outside = [];
  await phone.route((u) => !u.href.startsWith(env.baseUrl), (route) => { outside.push(route.request().url()); return route.abort(); });
  const page = await phone.newPage();
  const pageErrors = [], requests = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("request", (q) => requests.push(q.url()));
  const answers = [];
  page.on("request", (q) => { if (q.url().includes("/dialog/answer")) answers.push(q.postDataJSON()); });
  const paths = () => requests.map((u) => new URL(u).pathname);
  await page.goto(`${env.baseUrl}/m`, { waitUntil: "domcontentloaded" });
  const rows = page.locator("#rows");
  r.ok(await until(async () => (await rows.locator(".row").count()) >= 6), "the list paints every agent");
  r.ok(await page.evaluate(() => typeof marked !== "undefined") && paths().includes("/m/marked.min.js") && outside.length === 0, `marked is served by Hadron, no outside request (${outside.join(" ")})`);
  const order = await rows.locator(".row").evaluateAll((els) => els.map((e) => e.dataset.id));
  r.ok(order[0] === "carl" && order[1] === "beta", `blocked, then done-unread first (${order.join(" ")})`);
  const rowText = async (id, sel) => (await rows.locator(`.row[data-id="${id}"] ${sel}`).textContent()).trim();
  r.ok(await rows.locator('.row[data-id="carl"].st-need').count() === 1 && (await rowText("carl", ".row-state")) === "Needs input", "carl: needs input");
  r.ok(await rows.locator('.row[data-id="beta"].st-done').count() === 1 && (await rowText("beta", ".row-snip")) === "做完了，测试都过了。", "beta: done-unread with its last reply");
  r.ok((await rowText("dave", ".av")) === "$" && (await rowText("dave", ".row-snip")) === "shell", "dave: a shell agent, shell mark");
  r.ok(await rows.locator('.row[data-id="alpha"] .av svg.lg-claude').count() === 1 && await rows.locator('.row[data-id="cx"] .av svg.lg-codex').count() === 1 && await rows.locator('.row[data-id="alpha"].st-idle').count() === 1, "vendor logos: Claude on alpha, OpenAI on cx; alpha idle");
  r.ok((await rows.locator(".row").first().boundingBox()).height >= 44, "rows are at least 44 px tall");
  r.ok(await overflow(page), "list: no horizontal overflow at 412");
  await shot(page, "list");

  // ── open alpha: tool runs, thinking hidden ──
  await rows.locator('.row[data-id="alpha"]').tap();
  const items = page.locator("#items");
  r.ok(await until(async () => (await items.locator(".msg.user").count()) === 7), "a tap opens the seeded conversation (7 prompts)");
  r.ok(new URL(page.url()).hash === "#alpha" && (await page.locator("#title").textContent()) === "Alpha", "URL /m#alpha, title Alpha");
  r.ok(await page.locator("#title svg.lg-claude").count() === 1, "…the Claude logo before the name in the top bar");
  r.ok(await page.locator("#sub").isHidden(), "an idle agent has no second header line");
  const h = await page.evaluate(() => { document.documentElement.style.setProperty("--app-h", "500px"); const v = document.getElementById("conv-screen").getBoundingClientRect().height; document.documentElement.style.setProperty("--app-h", `${innerHeight}px`); return v; });
  r.ok(h === 500, `the screen follows --app-h (the visual viewport's height): ${h}`);
  r.ok(!(await items.textContent()).includes("SECRET-THOUGHT"), "thinking is not drawn");
  const heads = items.locator(".tools-head");
  r.ok((await heads.count()) === 6, `each run of tool calls is one row (${await heads.count()})`);
  const headText = (await heads.first().textContent()).replace(/\s+/g, " ");
  r.ok(/^3 tool calls\s*· 1 failed/.test(headText), `summary "${headText}"`);
  r.ok(await overflow(page), "conversation: no horizontal overflow (code scrolls inside)");
  await heads.last().tap();
  const tools = items.locator(".msg.tools").last().locator(".tool");
  r.ok(await until(async () => (await tools.count()) === 3), "a tap expands the run to three one-line rows");
  const tw = (await tools.first().boundingBox())?.width || 0, gd = await items.locator(".msg.tools").last().evaluate((g) => getComputedStyle(g).display);
  r.ok(tw > 200 && gd !== "flex", `an expanded tool row spans the conversation (${Math.round(tw)} px, group display ${gd})`);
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
  r.ok(await until(async () => (await pill.isVisible()) && (await pill.textContent()) === "↓ New" && (await pill.boundingBox()).height >= 44), "scrolled up: a 44-px \"↓ New\" pill");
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
  // a Send tap during an uncommitted composition sends nothing, then or later
  await page.evaluate(() => { const i = document.getElementById("input"); i.focus(); i.value = "输入法"; i.dispatchEvent(new Event("input")); i.dispatchEvent(new CompositionEvent("compositionstart")); });
  await page.locator("#send").tap();
  await page.evaluate(() => { const i = document.getElementById("input"); i.value = "输入法还在打字"; i.dispatchEvent(new CompositionEvent("compositionend", { data: "还在打字" })); i.dispatchEvent(new Event("input")); });
  await sleep(1500);
  r.ok(count("输入法") === 0 && (await ta.inputValue()) === "输入法还在打字" && (await page.locator("#pending .pend").count()) === 0, `a Send tap mid-composition is ignored: nothing sent when the IME commits, the text stays (${typed().filter((x) => x.includes("输入法")).join("|")})`);
  await ta.fill("");

  // ── a 502 with a body that is no JSON: "Not sure this was sent", kept, never resent; Edit / Discard only ──
  const posts = [], dels = [];
  page.on("request", (q) => { if (q.method() === "POST" && q.url().includes("/api/sessions/alpha/message")) posts.push(q.postDataJSON()?.requestId); if (q.method() === "DELETE" && q.url().includes("/api/sessions/alpha/outbox/")) dels.push(q.url()); });
  const pend = page.locator("#pending .pend");
  const pendText = async () => (await pend.textContent().catch(() => "")).trim();
  const pendButtons = () => pend.locator("button").allTextContents();
  const storedRows = () => page.evaluate(() => JSON.parse(localStorage.getItem("hadron-m-pending-alpha") || "[]"));
  await page.route("**/api/sessions/alpha/message", (route) => route.fulfill({ status: 502, contentType: "text/html", body: "<html>bad gateway" }));
  await ta.type("丢失的消息", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(async () => (await pend.count()) === 1 && /Not sure this was sent — HTTP 502/.test(await pendText())), "a 502 with an unreadable body → \"Not sure this was sent — HTTP 502\"");
  r.ok(/Check the conversation/.test(await pendText()) && JSON.stringify(await pendButtons()) === '["Edit","Discard"]', `…it says to check the conversation and offers Edit and Discard only (${await pendText()})`);
  await page.unroute("**/api/sessions/alpha/message");
  await sleep(1500);
  r.ok(count("丢失的消息") === 0 && posts.length === 1, "…never resent on its own");
  // the server answering short of delivery (its outbox says failed) never turns it into "Not delivered"
  const lostId = (await storedRows()).find((x) => x.text === "丢失的消息")?.id;
  const failedEntry = { id: lostId, text: "丢失的消息", at: now(), state: "failed", error: "pane gone (test)", deviceId: await page.evaluate(() => localStorage.getItem("hadron-m-device")) };
  await page.route("**/api/sessions/alpha/outbox", (route) => (route.request().method() === "GET" ? route.fulfill({ json: { outbox: [failedEntry] } }) : route.continue()));
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch(), j = await res.json();
    for (const s of j) if (s.id === "alpha") s.outbox = [failedEntry];
    return route.fulfill({ response: res, json: j });
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  r.ok(await until(async () => (await pend.count()) === 1 && /pane gone \(test\)/.test(await pendText())), `a reload restores the row and reads the server's failed entry (${await pendText()})`);
  await sleep(4000);
  r.ok(/^Not sure this was sent/.test((await pendText()).replace(/^丢失的消息/, "")) && !/Not delivered/.test(await pendText()) && (await storedRows()).find((x) => x.id === lostId)?.state === "uncertain", `…it stays "Not sure this was sent" (${await pendText()})`);
  r.ok(count("丢失的消息") === 0 && posts.length === 1, "…still not resent");
  await page.unroute("**/api/sessions/alpha/outbox"); await page.unroute("**/api/sessions");
  // Edit: the text goes back into the composer (after what is there, a blank line between), the row goes, nothing is POSTed
  await page.route("**/api/sessions/alpha/outbox/*", (route) => (route.request().method() === "DELETE" ? route.fulfill({ status: 404, json: { error: "unknown entry" } }) : route.continue()));
  await ta.fill("前面的话");
  const nDel = dels.length;
  await pend.locator("button", { hasText: "Edit" }).tap();
  r.ok(await until(async () => (await pend.count()) === 0) && (await ta.inputValue()) === "前面的话\n\n丢失的消息", `Edit (DELETE answers 404): the text is back in the composer after a blank line, the row is gone (${JSON.stringify(await ta.inputValue())})`);
  r.ok(await until(() => dels.length === nDel + 1, 3000) && posts.length === 1, `…one DELETE asked, no POST (${dels.length - nDel} deletes, ${posts.length} posts)`);
  await sleep(1500);
  r.ok((await pend.count()) === 0 && !(await storedRows()).some((x) => x.id === lostId) && (await ta.inputValue()) === "前面的话\n\n丢失的消息", "…and it stays that way");
  await page.unroute("**/api/sessions/alpha/outbox/*");
  await ta.fill("");

  // ── a lost RESPONSE (delivered, the reply never arrives): unsure until the server's outbox shows it delivered ──
  let lostResp = 0, blindOutbox = true;
  await page.route("**/api/sessions/alpha/message", async (route) => { if (lostResp++) return route.continue(); await route.fetch(); return route.abort(); });
  await page.route("**/api/sessions/alpha/outbox", (route) => (route.request().method() === "GET" && blindOutbox ? route.abort() : route.continue()));
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch(), j = await res.json();
    if (blindOutbox) for (const s of j) if (s.id === "alpha") delete s.outbox;
    return route.fulfill({ response: res, json: j });
  });
  await ta.type("回复丢失", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(() => count("回复丢失") === 1, 15000), "the message reaches claude, its response is lost");
  r.ok(await until(async () => (await items.locator(".msg.user .bubble", { hasText: "回复丢失" }).count()) === 1, 10000), "…claude records it");
  await sleep(3000);
  r.ok((await pend.count()) === 1 && /Not sure this was sent/.test(await pendText()), `…the conversation alone does not settle an unsure row (${await pendText()})`);
  const nPosts = posts.length;
  blindOutbox = false;
  r.ok(await until(async () => (await pend.count()) === 0, 10000), "…the sessions list's outbox holds it as handed: the row goes, no tap needed");
  await sleep(2000);
  r.ok(count("回复丢失") === 1 && posts.length === nPosts, `…typed exactly once (${count("回复丢失")})`);
  await page.unroute("**/api/sessions/alpha/message"); await page.unroute("**/api/sessions/alpha/outbox"); await page.unroute("**/api/sessions");

  // ── a refused send: "Not delivered — <error>"; Edit with the DELETE aborted still returns the text; Discard ──
  await page.route("**/api/sessions/alpha/message", (route) => {
    const id = route.request().postDataJSON().requestId;
    return route.fulfill({ status: 409, json: { error: "pane gone (test)", entry: { id, text: "x", at: now(), state: "failed", error: "pane gone (test)" } } });
  });
  await page.route("**/api/sessions/alpha/outbox/*", (route) => (route.request().method() === "DELETE" ? route.abort() : route.continue()));
  await ta.type("失败的消息", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(async () => /Not delivered — pane gone/.test(await pendText())) && JSON.stringify(await pendButtons()) === '["Edit","Discard"]', `a refused send → "Not delivered — <error>" with Edit and Discard (${await pendText()})`);
  const postsBefore = posts.length;
  await pend.locator("button", { hasText: "Edit" }).tap();
  r.ok(await until(async () => (await pend.count()) === 0) && (await ta.inputValue()) === "失败的消息", `Edit with the DELETE aborted: the text is back in the empty composer, the row is gone (${JSON.stringify(await ta.inputValue())})`);
  await ta.fill("");
  await ta.type("丢弃的消息", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(async () => /Not delivered/.test(await pendText())), "another refused send");
  await page.unroute("**/api/sessions/alpha/outbox/*");
  await pend.locator("button", { hasText: "Discard" }).tap();
  r.ok(await until(async () => (await pend.count()) === 0) && (await ta.inputValue()) === "", "Discard: the row goes, the composer is untouched");
  await sleep(1500);
  r.ok(posts.length === postsBefore + 1 && count("失败的消息") === 0 && count("丢弃的消息") === 0, `…no row action POSTs: only the composer's own send (${posts.length - postsBefore} posts)`);
  await page.unroute("**/api/sessions/alpha/message");

  // ── another tab removed a row: this tab's next save does not bring it back ──
  await page.route("**/api/sessions/alpha/message", (route) => {
    const id = route.request().postDataJSON().requestId;
    return route.fulfill({ status: 409, json: { error: "pane gone (test)", entry: { id, text: "x", at: now(), state: "failed", error: "pane gone (test)" } } });
  });
  const storedTexts = () => page.evaluate(() => (JSON.parse(localStorage.getItem("hadron-m-pending-alpha") || "[]")).map((x) => x.text));
  await ta.type("别的标签删了", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(async () => /Not delivered/.test(await pend.textContent().catch(() => "")) && (await storedTexts()).includes("别的标签删了")), "a failed row, stored");
  await page.evaluate(() => { const k = "hadron-m-pending-alpha"; localStorage.setItem(k, JSON.stringify(JSON.parse(localStorage.getItem(k)).filter((x) => x.text !== "别的标签删了"))); });
  await ta.type("这一个留下", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(async () => (await storedTexts()).includes("这一个留下")), "this tab saves its next row");
  const afterSave = await storedTexts();
  r.ok(!afterSave.includes("别的标签删了") && await until(async () => (await pend.count()) === 1 && /这一个留下/.test(await pend.textContent())), `…the row the other tab removed stays removed (${JSON.stringify(afterSave)})`);
  await page.unroute("**/api/sessions/alpha/message");
  await pend.locator("button", { hasText: "Discard" }).tap();
  r.ok(await until(async () => (await pend.count()) === 0), "…discarded");

  // ── ■ stop ──
  tmux(["send-keys", "-t", tmuxOf("alpha"), "M33WORK", "Enter"]);
  r.ok(await until(async () => (await agentRec("alpha"))?.state === "working"), "the fixture shows a running turn");
  const stop = page.locator("#send"), isStop = () => stop.evaluate((b) => b.classList.contains("stop") && b.getAttribute("aria-label") === "Stop");
  r.ok(await page.locator("#stop").count() === 0, "one button: no separate #stop");
  r.ok(await until(async () => (await stop.isVisible()) && await isStop()), "working + empty box: the send button is ■");
  r.ok(await rows.locator('.row[data-id="alpha"].st-work .row-state').textContent() === "Working", "…and the list marks alpha Working");
  await ta.type("x");
  r.ok(await until(async () => !(await isStop()) && (await stop.getAttribute("aria-label")) === "Send" && await stop.isEnabled()), "text in the box: the button is send again");
  await ta.fill("");
  await page.route("**/api/sessions/alpha/interrupt", async (route) => { await sleep(1500); return route.fulfill({ status: 409, json: { error: "no running turn (test)" } }); });
  r.ok(await until(() => isStop(), 3000), "box emptied: ■ again");
  await stop.tap();
  r.ok(await until(() => stop.isDisabled(), 1000), "■ is disabled while its request is in flight");
  r.ok(await until(async () => (await page.locator("#send-err").textContent()) === "Not stopped — no running turn (test)", 5000), `…a refusal shows the server's reason in one line (${await page.locator("#send-err").textContent()})`);
  await page.unroute("**/api/sessions/alpha/interrupt");
  r.ok(await until(() => stop.isEnabled(), 3000), "…and ■ is back");
  const linesBefore = typed().length;
  let nInt = 0; const onInt = (q) => { if (q.method() === "POST" && q.url().includes("/alpha/interrupt")) nInt++; };
  page.on("request", onInt);
  const stopped = page.waitForResponse((x) => x.url().includes("/interrupt"), { timeout: 10000 }).catch(() => null);
  await stop.tap();
  r.ok((await stopped)?.status() === 200, "■ → POST /interrupt 200");
  r.ok(await until(() => { tmux(["send-keys", "-t", tmuxOf("alpha"), "Enter"]); return typed().slice(linesBefore).some((l) => l.includes("\x1b")); }, 5000), "…one Escape reaches the pane");
  r.ok(await until(async () => (await agentRec("alpha"))?.state !== "working"), "the turn is over");
  page.off("request", onInt);
  r.ok(nInt === 1, `…exactly one /interrupt for one tap (${nInt})`);
  r.ok(await until(async () => !(await isStop()), 5000), "turn over: no ■");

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
  appendFileSync(carlTranscript, user("重复的话"));
  r.ok(await until(async () => (await items.locator(".msg.user .bubble", { hasText: "重复的话" }).count()) === 1), "carl's conversation records \"重复的话\"");
  await ta.type("重复的话", { delay: 15 });
  await page.locator("#send").tap();
  r.ok(await until(async () => /Will send after this turn/.test(await pend.textContent().catch(() => ""))), "the same text sent while carl is blocked is queued");
  await sleep(4000);
  const carlBox = (await agentRec("carl")).outbox || [];
  r.ok(carlBox.length === 1 && carlBox[0].state === "queued" && /Will send after this turn/.test(await pend.textContent().catch(() => "")), `…an earlier identical prompt never counts as its delivery (${carlBox.map((e) => e.state).join(",")})`);
  for (const e of carlBox) await api("DELETE", `/api/sessions/carl/outbox/${e.id}`);
  r.ok(await until(async () => (await pend.count()) === 0, 8000), "…cancelled elsewhere: the row goes");
  const shownAt = (await agentRec("carl")).dialog?.at;
  await card.locator(".opt").first().tap();
  r.ok(await until(() => keys().join(",") === "1", 5000), `a tap on Yes → claude got "1" (${keys().join(",")})`);
  r.ok(shownAt && answers.at(-1)?.at === shownAt, `…the answer names the showing it was drawn for (at ${answers.at(-1)?.at})`);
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

  // the folder-trust list: the card shows the folder being trusted
  tmux(["send-keys", "-t", tmuxOf("carl"), "T"]);
  r.ok(await until(async () => card.isVisible() && /Choose/.test(await card.textContent())), "the folder-trust card is up");
  r.ok(/\/home\/user\/proj/.test(await card.textContent()), "…it shows the folder path");
  r.ok(/Quick safety check/.test(await card.textContent()) && (await card.locator(".opt").count()) === 2, `…its text and its two choices (${(await card.textContent()).slice(0, 300)} / ${await card.locator(".opt").count()})`);
  tmux(["send-keys", "-t", tmuxOf("carl"), "Escape"]);
  r.ok(await until(async () => (await agentRec("carl"))?.state !== "blocked" && await card.isHidden()), "Esc in the terminal: the trust card goes");

  // a note is bound to the dialog it was written for: WebFetch option 3 opens
  // a field; the pane switching to the Bash dialog closes it, nothing is sent
  tmux(["send-keys", "-t", tmuxOf("carl"), "W"]);
  r.ok(await until(async () => card.isVisible() && (await card.locator(".opt").count()) === 3), "the WebFetch card is up with three options");
  await card.locator(".opt").nth(2).tap();
  const note = card.locator(".card-field input");
  r.ok(await until(() => note.isVisible()) && (await note.getAttribute("maxlength")) === "500", "option 3 opens a note field (maxlength 500)");
  r.ok(await page.locator(".composer").isHidden(), "…the composer is hidden while the note is open");
  await note.type("No", { delay: 15 });
  await sleep(4000);
  r.ok((await note.isVisible()) && (await note.inputValue()) === "No", "…the note survives the polls of the same showing");
  const nAns = answers.length;
  tmux(["send-keys", "-t", tmuxOf("carl"), "D"]);
  r.ok(await until(async () => (await card.locator(".opt").count()) === 4 && await note.isHidden(), 8000), "the pane switches to the Bash dialog: the card redraws, the note field is gone");
  r.ok(answers.length === nAns, `…no answer was posted (${JSON.stringify(answers.slice(nAns))})`);
  // frozen list, field open, pane switched: Send re-checks and the server refuses anyway
  tmux(["send-keys", "-t", tmuxOf("carl"), "W"]);
  r.ok(await until(async () => (await card.locator(".opt").count()) === 3), "WebFetch again");
  await card.locator(".opt").nth(2).tap(); await note.type("No", { delay: 15 });
  const frozenW = JSON.stringify(await (await api("GET", "/api/sessions")).json());
  await page.route("**/api/sessions", (route) => route.request().method() === "GET" ? route.fulfill({ status: 200, contentType: "application/json", body: frozenW }) : route.continue());
  tmux(["send-keys", "-t", tmuxOf("carl"), "D"]);
  r.ok(await until(async () => ((await agentRec("carl"))?.dialog?.options || []).length === 4), "the pane shows the Bash dialog (the phone's list is frozen on WebFetch)");
  const kBefore = keys().length;
  const ansW = page.waitForResponse((x) => x.url().includes("/dialog/answer"), { timeout: 8000 }).catch(() => null);
  await card.locator(".card-field .go").tap();
  r.ok((await ansW)?.status() === 409, "…Send → the server refuses (409)");
  await sleep(800);
  r.ok(!keys().slice(kBefore).some((k) => /^[0-9]$|No/.test(k)), `…nothing typed into the pane (${keys().slice(kBefore).join(",")})`);
  await page.unroute("**/api/sessions");
  tmux(["send-keys", "-t", tmuxOf("carl"), "Escape"]);
  r.ok(await until(async () => (await agentRec("carl"))?.state !== "blocked" && await card.isHidden(), 10000), "Esc: carl back at its prompt");

  // a dialog the server shows incomplete, and a "Needs input" it could not parse
  let stubCarl = null;
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() !== "GET" || !stubCarl) return route.continue();
    const res = await route.fetch(); const list = await res.json();
    for (const x of list) if (x.id === "carl") Object.assign(x, stubCarl);
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(list) });
  });
  stubCarl = { state: "blocked", blockReason: "Needs input", dialog: { key: "k-trunc", at: now(), kind: "permission", title: "Bash command", numbered: true, truncated: true, cancel: true, sections: [], question: "Do you want to proceed?", options: [{ n: 1, label: "Yes", selected: true }, { n: 2, label: "Yes, and don't ask again" }, { n: 3, label: "No, and tell Claude what to do differently (esc)" }] } };
  r.ok(await until(async () => /Shown incomplete — answer in the terminal/.test(await card.textContent())), "a truncated dialog says it is shown incomplete");
  const dis = await card.locator(".opt").evaluateAll((bs) => bs.map((b) => b.disabled));
  r.ok(dis.join() === "true,true,true" && (await card.locator(".card-foot button", { hasText: "Cancel" }).isEnabled()), `…every option is disabled, the Cancel (Esc) action stays (${dis.join()})`);
  stubCarl = { state: "blocked", blockReason: "Needs input", dialog: { key: "k-two", at: now(), kind: "question", title: "Pick", numbered: true, cancel: true, sections: [], question: "Which?", options: [{ n: 1, label: "Plain" }, { n: 2, label: "First, with a note", text: true }, { n: 3, label: "Second, with a note", text: true }] } };
  r.ok(await until(async () => (await card.locator(".opt").count()) === 3 && await card.locator(".opt").nth(1).isEnabled()), "a dialog with two options that open a note");
  await card.locator(".opt").nth(1).tap();
  r.ok(await until(() => note.isVisible()), "…option 2 opens its note");
  await note.type("只给第一个", { delay: 15 });
  await card.locator(".opt").nth(2).tap();
  r.ok(await until(() => note.isVisible()) && (await note.inputValue()) === "", `…option 3 opens an empty note: nothing carries over (${await note.inputValue().catch(() => "")})`);
  stubCarl = { state: "blocked", blockReason: "Needs input", dialog: null };
  r.ok(await until(async () => (await card.textContent()) === "Answer this in the terminal" && (await card.locator(".opt").count()) === 0), "\"Needs input\" with no parsed dialog → \"Answer this in the terminal\"");
  stubCarl = null;
  await page.unroute("**/api/sessions");
  r.ok(await until(() => card.isHidden()), "…stub gone, no card");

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
  r.ok(await items.locator(".msg.md code", { hasText: "ok" }).count() === 1, "…and the markdown around it was parsed (`ok` is a code span)");

  // ── codex ──
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="cx"]').tap();
  r.ok(await until(async () => (await items.locator(".msg.user").count()) >= 1 && (await items.locator(".msg.md").count()) >= 1), `a codex conversation paints (${await items.locator(".msg.user").count()} prompts)`);
  r.ok(/[\u4e00-\u9fff]/.test(await items.locator(".msg.user").first().textContent()), "…its Chinese prompt");

  await page.locator("#back").tap();
  r.ok(await until(async () => (await page.locator("#items").evaluate((e) => e.childElementCount)) === 0, 3000), "back on the list the conversation's DOM is freed");

  // ── a conversation replaced under the same ids, and one with no transcript yet ──
  let phase = 0;
  const page_ = (gen, text) => ({ conversationId: "conv-a", generation: gen, rev: 5, more: false, earlier: false, readable: true, items: [{ id: "x1", kind: "assistant", ord: 1, rev: 5, blocks: [{ type: "text", text }] }] });
  await page.route("**/api/sessions/dave/conversation*", (route) => route.fulfill({ json: phase === 0 ? { conversationId: null, reason: "no transcript yet", items: [] } : page_(phase, phase === 1 ? "旧的文本 OLD" : "新的文本 NEW") }));
  await rows.locator('.row[data-id="dave"]').tap();
  r.ok(await until(async () => /first turn/.test(await page.locator("#empty").textContent()), 5000), `"no transcript yet" replaces Loading (${await page.locator("#empty").textContent()})`);
  phase = 1;
  r.ok(await until(async () => /OLD/.test(await items.textContent()), 5000), "the conversation paints");
  phase = 2;
  r.ok(await until(async () => /NEW/.test(await items.textContent()) && !/OLD/.test(await items.textContent()), 5000), `a new generation with the same item ids repaints (${await items.textContent()})`);
  phase = 3; // the transcript stops being readable: the held copy stays, marked
  await page.unroute("**/api/sessions/dave/conversation*");
  await page.route("**/api/sessions/dave/conversation*", (route) => route.fulfill({ json: { ...page_(2, "新的文本 NEW"), readable: false } }));
  r.ok(await until(async () => (await page.locator("#note").isVisible()) && /older copy — transcript unreadable/.test(await page.locator("#note").textContent()), 5000) && /NEW/.test(await items.textContent()), "readable:false → \"Showing an older copy — transcript unreadable\" over the held picture");
  await page.unroute("**/api/sessions/dave/conversation*");
  await page.locator("#back").tap();

  // an empty conversation; Load earlier goes once an (empty) page says history is done
  let emptyPhase = 0;
  await page.route("**/api/sessions/dave/conversation*", (route) => {
    const u = new URL(route.request().url());
    if (emptyPhase === 0) return route.fulfill({ json: { conversationId: "conv-e", generation: 1, rev: 0, more: false, earlier: false, readable: true, complete: true, items: [] } });
    if (u.searchParams.has("before")) return route.fulfill({ json: { conversationId: "conv-h", generation: 1, rev: 3, more: false, earlier: false, readable: true, items: [] } });
    return route.fulfill({ json: { conversationId: "conv-h", generation: 1, rev: 3, more: false, earlier: true, readable: true, complete: true, items: [{ id: "h1", kind: "assistant", ord: 7, rev: 3, blocks: [{ type: "text", text: "最后一条 LAST" }] }] } });
  });
  await rows.locator('.row[data-id="dave"]').tap();
  r.ok(await until(async () => (await page.locator("#empty").isVisible()) && (await page.locator("#empty").textContent()) === "No messages yet", 5000), `an empty conversation → "No messages yet" (${await page.locator("#empty").textContent()})`);
  emptyPhase = 1;
  r.ok(await until(async () => /LAST/.test(await items.textContent()) && await page.locator("#earlier").isVisible(), 5000), "a conversation with earlier history offers Load earlier");
  await page.locator("#earlier").tap();
  r.ok(await until(() => page.locator("#earlier").isHidden(), 5000), "…an empty last page: Load earlier goes");
  await sleep(1500);
  r.ok(await page.locator("#earlier").isHidden(), "…and stays gone");
  await page.unroute("**/api/sessions/dave/conversation*");
  await page.locator("#back").tap();

  // scrolled up while ~1500 items arrive: the held window is capped and the reader keeps their place
  let N = 50, grow = false; const PAGE_T = 200;
  const tItem = (i) => ({ id: `t${i}`, kind: "assistant", ord: i, rev: i, blocks: [{ type: "text", text: `条目 ITEM${i}` }] });
  await page.route("**/api/sessions/dave/conversation*", (route) => {
    const u = new URL(route.request().url()), a = u.searchParams.get("after");
    if (grow && N < 1500) N += 300;
    const base = { conversationId: "conv-t", generation: 1, readable: true, rev: N };
    const b = u.searchParams.get("before");
    if (b !== null) { const hi = Math.min(Number(b) - 1, N), lo = Math.max(1, hi - PAGE_T + 1); return route.fulfill({ json: { ...base, more: lo > 1, earlier: false, complete: true, items: Array.from({ length: hi - lo + 1 }, (_, k) => tItem(lo + k)) } }); }
    if (a === null) return route.fulfill({ json: { ...base, more: false, earlier: false, complete: true, items: Array.from({ length: Math.min(N, 50) }, (_, k) => tItem(N - Math.min(N, 50) + 1 + k)) } });
    const from = Number(a), to = Math.min(from + 200, N);
    return route.fulfill({ json: { ...base, more: to < N, nextAfter: to, complete: to >= N, items: Array.from({ length: to - from }, (_, k) => tItem(from + 1 + k)) } });
  });
  await rows.locator('.row[data-id="dave"]').tap();
  r.ok(await until(async () => /ITEM50/.test(await items.textContent()), 5000), "50 items paint");
  await page.locator("#scroll").evaluate((s) => { s.scrollTop = 0; s.dispatchEvent(new Event("scroll")); });
  const firstTop = async () => page.locator(".msg", { hasText: /^\s*条目 ITEM1\s*$/ }).first().evaluate((e) => e.getBoundingClientRect().top).catch(() => null);
  const top0 = await firstTop();
  grow = true;
  r.ok(await until(async () => N >= 1500, 20000), `1500 items were offered (${N})`);
  await sleep(2500);
  const heldN = await page.locator("#items").evaluate((b) => b.childElementCount);
  const top1 = await firstTop();
  r.ok(heldN <= 450 && heldN >= 300, `…the held window is capped (${heldN} nodes)`);
  r.ok(top0 !== null && top1 !== null && Math.abs(top1 - top0) < 3, `…the reader's item stays put (${top0} → ${top1})`);
  r.ok(await page.locator("#pill").isVisible(), "…and the pill says there is more below");
  // reading down to the end of the cut window: "Newer messages not loaded · Jump to latest", no request, no jump;
  // newer items are not taken in meanwhile; a tap loads the tail, a failed load leaves the row tappable
  const heldNums = async () => ((await items.textContent()).match(/ITEM\d+/g) || []).map((x) => Number(x.slice(4)));
  const newer = page.locator("#newer");
  const convReqs = [];
  const onReq = (q) => { if (q.url().includes("/api/sessions/dave/conversation")) convReqs.push(new URL(q.url()).searchParams); };
  page.on("request", onReq);
  await page.locator("#scroll").evaluate((s) => { s.scrollTop = s.scrollHeight; s.dispatchEvent(new Event("scroll")); });
  const maxBefore = Math.max(...(await heldNums()));
  r.ok(await until(() => newer.isVisible(), 3000), "…the cut window ends in \"Newer messages not loaded · Jump to latest\"");
  const lastTop = () => page.locator("#items > *").last().evaluate((e) => Math.round(e.getBoundingClientRect().top));
  let st0 = await lastTop(); // settled: the same position twice, 300 ms apart
  for (let i = 0; i < 10; i++) { await sleep(300); const t = await lastTop(); if (t === st0) break; st0 = t; }
  N = 1600; // one more item written meanwhile
  await sleep(2500);
  const heldNow = await heldNums(), st1 = await lastTop();
  r.ok(Math.max(...heldNow) === maxBefore && maxBefore < 1500 && heldNow.length === new Set(heldNow).size, `…newer items are not appended while it is cut (last ${maxBefore} → ${Math.max(...heldNow)}, ${heldNow.length} items, no duplicates)`);
  r.ok(Math.abs(st1 - st0) < 3 && convReqs.every((p) => p.get("before") === null && (p.get("after") !== null)), `…no jump (${st0} → ${st1}) and no request for other items (${convReqs.map((p) => p.toString()).join(" ; ")})`);
  r.ok((await newer.textContent()).trim() === "Newer messages not loaded · Jump to latest", "…its text");
  // a failed tail load
  let failTail = true;
  await page.route("**/api/sessions/dave/conversation*", (route) => (failTail && new URL(route.request().url()).searchParams.get("after") === null && new URL(route.request().url()).searchParams.get("before") === null ? route.fulfill({ status: 500, json: { error: "x" } }) : route.fallback()));
  await newer.tap();
  await sleep(1500);
  r.ok((await newer.isVisible()) && (await newer.isEnabled()) && (await newer.textContent()).trim() === "Newer messages not loaded · Jump to latest" && Math.max(...(await heldNums())) === maxBefore, "…a failed tail load leaves the window and the row as they were, tappable");
  failTail = false;
  await newer.tap();
  r.ok(await until(async () => (await heldNums()).includes(N) && !(await newer.isVisible()), 5000), `…a tap loads the tail (ITEM${N}) and the row goes`);
  r.ok(!(await page.locator("#pill").isVisible()), "…and the pill with it");
  page.off("request", onReq);
  await page.unroute("**/api/sessions/dave/conversation*");
  await page.locator("#back").tap();

  // ── ack only once the conversation was read ──
  await page.route("**/api/sessions/beta/conversation*", (route) => route.fulfill({ status: 500, json: { error: "test" } }));
  await rows.locator('.row[data-id="beta"]').tap();
  await sleep(3500);
  r.ok((await agentRec("beta")).ackRev === 0, "a conversation that does not load is not acked");
  await page.unroute("**/api/sessions/beta/conversation*");
  await page.locator("#back").tap();
  // the picture is judged when the ack would go, not only when the dwell began
  const bItem = { id: "b1", kind: "assistant", ord: 1, rev: 1, blocks: [{ type: "text", text: "看过了 READ" }] };
  for (const [what, later] of [["empty", null], ["readable:false", { readable: false }], ["complete:false", { complete: false, more: false }]]) {
    let n = 0;
    await page.route("**/api/sessions/beta/conversation*", (route) => {
      const base = { conversationId: "conv-b", generation: 1, rev: 1, more: false, earlier: false, readable: true, complete: true };
      if (!later) return route.fulfill({ json: { ...base, rev: 0, items: [] } });
      return route.fulfill({ json: n++ ? { ...base, items: [], ...later } : { ...base, items: [bItem] } });
    });
    await rows.locator('.row[data-id="beta"]').tap();
    await sleep(4500);
    r.ok((await agentRec("beta")).ackRev === 0, `a conversation that turns ${what} is not acked`);
    await page.unroute("**/api/sessions/beta/conversation*");
    await page.locator("#back").tap();
  }
  await page.route("**/api/sessions/beta/conversation*", (route) => route.fulfill({ json: { conversationId: "conv-h", generation: 1, rev: 2, more: false, earlier: false, readable: true, complete: true, items: [{ id: "h1", kind: "meta", ord: 1, rev: 1, text: "hook output" }, { id: "h2", kind: "turn", ord: 2, rev: 2, durationMs: 1000 }] } }));
  await rows.locator('.row[data-id="beta"]').tap();
  r.ok(await until(async () => (await page.locator("#empty").isVisible()) && /No messages yet/.test(await page.locator("#empty").textContent()), 5000), "a complete page holding only hidden items says \"No messages yet\"");
  await sleep(3500);
  r.ok((await agentRec("beta")).ackRev === 0, "…and is not acked");
  await page.unroute("**/api/sessions/beta/conversation*");
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="beta"]').tap();
  r.ok(await until(async () => (await agentRec("beta")).ackRev === 2, 8000), "…once it shows, a second on it acks it");

  // ── a request that never answers does not stop the polling ──
  const held = []; let seen = 0;
  await page.route("**/api/sessions", (route) => { seen++; held.push(route); });
  await page.locator("#back").tap();
  await sleep(13000);
  r.ok(seen >= 2, `a hung GET /api/sessions times out and polling goes on (${seen} requests in 13 s)`);
  await page.unroute("**/api/sessions");
  for (const x of held) await x.abort().catch(() => {});
  r.ok(await until(() => page.locator("#offline").isHidden(), 10000), "…and recovers once the server answers");

  // ── bottom sheets: ⋮ menu, Back closes, pin / unpin ──
  const sheet = page.locator("#sheet"), sheetRows = page.locator("#sheet-body .sh-row");
  const reqs = [];
  page.on("request", (q) => { if (q.method() !== "GET" && q.url().includes("/api/")) reqs.push({ m: q.method(), p: new URL(q.url()).pathname, b: q.postData() }); });
  await rows.locator('.row[data-id="alpha"]').tap();
  r.ok(await until(async () => (await items.locator(".msg.user").count()) > 0), "alpha opens again");
  await page.locator("#more").tap();
  r.ok(await until(() => sheet.isVisible(), 3000), "⋮ opens a bottom sheet");
  const menu = (await sheetRows.allTextContents()).map((t) => t.trim());
  r.ok(menu.join("|") === "Session details|Pin", `the menu is exactly Session details / Pin (${menu.join(" / ")})`);
  await page.goBack();
  r.ok(await until(() => sheet.isHidden(), 3000) && new URL(page.url()).hash === "#alpha" && await page.locator("#conv-screen").isVisible(), "Back closes the sheet and stays on the conversation");
  await page.locator("#more").tap(); await until(() => sheet.isVisible(), 3000);
  await page.locator("#sheet-back").tap({ position: { x: 200, y: 40 } });
  r.ok(await until(() => sheet.isHidden(), 3000) && new URL(page.url()).hash === "#alpha", "a backdrop tap closes it");
  await page.goBack();
  r.ok(await until(() => page.locator("#list-screen").isVisible(), 3000), "…and the next Back goes to the list (the sheet's history entry was taken off)");
  await rows.locator('.row[data-id="alpha"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  await page.locator("#more").tap(); await until(() => sheet.isVisible(), 3000);
  await sheetRows.nth(0).tap();
  const details = await page.locator("#sheet-body").textContent();
  r.ok((await page.locator("#sheet-title").textContent()) === "Session details" && !/Name|Alpha/.test(details) && details.includes(ws) && /Workers/.test(details) && !/Backend|Model|Context|background/.test(details), `Session details: folder, group (the name is the sheet's title already); no name row, no backend / model / context, no background line while nothing runs (${details})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.locator("#more").tap(); await until(() => sheet.isVisible(), 3000);
  const nPatch = reqs.length;
  await sheetRows.nth(1).tap();
  r.ok(await until(async () => (await agentRec("alpha")).pinned === true, 5000), "Pin → PATCH {pinned: true} on the record");
  const pinReq = reqs.slice(nPatch).filter((x) => x.m === "PATCH" && x.b && "pinned" in JSON.parse(x.b));
  r.ok(pinReq.length === 1 && pinReq[0].p === "/api/sessions/alpha" && JSON.parse(pinReq[0].b).pinned === true, "…one PATCH to alpha");
  r.ok(await until(() => sheet.isHidden(), 3000) && new URL(page.url()).hash === "#alpha", "…the sheet closes, still on alpha");
  await page.locator("#back").tap();
  r.ok(await until(async () => (await rows.locator(".row").first().getAttribute("data-id")) === "alpha" && await rows.locator('.row[data-id="alpha"] .pin-mark').count() === 1, 5000), "a pinned agent sorts first with a pin mark");

  // ── Files sheet ──
  await rows.locator('.row[data-id="alpha"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  await page.locator("#files").tap(); await until(() => sheet.isVisible(), 3000);
  const fileLink = page.locator('#sheet-body a.sh-row[download]').first();
  r.ok(await until(async () => (await fileLink.count()) === 1, 3000), "Files: the file the session edited is a download link");
  const href = await fileLink.getAttribute("href");
  r.ok(href === `/api/file?path=${encodeURIComponent(join(ws, "server/index.js"))}` && (await fileLink.getAttribute("download")) === "index.js" && /server\/index\.js/.test(await fileLink.textContent()), `…href ${href}, download index.js, name + path`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="dave"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  await page.locator("#files").tap(); await until(() => sheet.isVisible(), 3000);
  r.ok(/No files yet/.test(await page.locator("#sheet-body").textContent()), "a shell agent: \"No files yet\"");
  r.ok(await page.locator("#model").isHidden() && await page.locator("#ctx").isHidden(), "…no model pill, no context ring");
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.locator("#back").tap();

  // ── context ring + Usage sheet (sessions and /api/quota stubbed) ──
  await page.route("**/api/sessions", async (route) => {
    const res = await route.fetch(); const list = await res.json();
    for (const s of list) if (s.id === "alpha") s.context = { pct: 64, level: "warn", source: "transcript", tokens: 128000, window: 200000 };
    return route.fulfill({ response: res, json: list });
  });
  let quotaN = 0;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  await page.route("**/api/quota", (route) => { quotaN++; return route.fulfill({ json: {
    claude: { at: now(), windows: [{ key: "five_hour", label: "5h", usedPct: 61, resetsAt: reset }, { key: "seven_day", label: "7d", usedPct: 12, resetsAt: reset + 86400 * 3 }] },
    codex: { at: now(), windows: [{ key: "primary", label: "5h", usedPct: 90, resetsAt: reset }] },
    sources: [{ name: "modal", label: "Modal", at: now(), windows: [{ key: "m", label: "credits", usedPct: 40, resetsAt: null, detail: "$12 of $30", level: "ok" }] }],
    sourceProblems: [{ name: "colab", file: "colab.json", error: "bad json" }], at: now() } }); });
  await rows.locator('.row[data-id="alpha"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  await sleep(1500);
  r.ok(quotaN === 0, `opening a conversation fetches no quota (${quotaN})`);
  const ring = page.locator("#ctx");
  r.ok(await until(async () => (await ring.isVisible()) && (await ring.textContent()).trim() === "64", 6000) && /warn/.test(await ring.getAttribute("class")), "the context ring shows 64 (amber)");
  await ring.tap(); await until(() => sheet.isVisible(), 3000);
  const usage = page.locator("#sheet-body");
  r.ok(await until(async () => /Modal/.test(await usage.textContent()), 4000), "Usage sheet loads the quota");
  const ut = await usage.textContent();
  r.ok(/64% used · 128k of 200k tokens/.test(ut), "…context line: 64% used · 128k of 200k");
  r.ok(/Claude/.test(ut) && /61%/.test(ut) && /12%/.test(ut) && /Codex/.test(ut) && /90%/.test(ut) && /\$12 of \$30/.test(ut) && /colab: bad json/.test(ut), "…Claude, Codex, the Modal source with its detail, the colab problem line");
  r.ok(/resets \d\d:\d\d/.test(ut) && /resets [A-Z][a-z]{2} \d\d:\d\d/.test(ut), "…resets as HH:MM today, weekday HH:MM later");
  r.ok(await usage.locator(".qbar.bad").count() === 1 && await usage.locator(".qbar.warn").count() === 1, "…90% red, 61% amber");
  r.ok(quotaN === 1, `…fetched once, when the sheet opened (${quotaN})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await sleep(1500);
  r.ok(quotaN === 1, "closed: no more quota requests");
  await page.unroute("**/api/quota");
  await page.route("**/api/quota", (route) => route.fulfill({ status: 500, json: { error: "quota reader broke (test)" } }));
  await ring.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok(await until(async () => /Couldn't load usage — quota reader broke \(test\)/.test(await usage.textContent()), 4000), `a failed quota request: "Couldn't load usage — <reason>" (${await usage.textContent()})`);
  r.ok(/64% used · 128k of 200k tokens/.test(await usage.textContent()), "…the context figure from the sessions poll still shows");
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.unroute("**/api/sessions"); await page.unroute("**/api/quota");

  // ── model sheet (alpha runs the m33 fixture, not a real claude) ──
  // handoffTo / handoff / parked / piControl are rewritten on the wire (the server's own come from the box's
  // installed CLIs); codex's model list on GET /api/workspace is stubbed: one 7-level model, one 5-level, a third
  // behind "More models"
  const CODEX_MODELS = [
    { id: "gpt-9.9-astra", label: "Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persist"], defaultEffort: "high" },
    { id: "gpt-9.8-sol", label: "Sol", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
    { id: "gpt-9.7-luna", label: "Luna", efforts: ["low", "medium", "high"], defaultEffort: "low" },
  ];
  // codexDefaults (the server reads ~/.codex/config.toml) is stubbed too; wsDelays holds an answer back (the
  // list and defaults are taken when the request arrives, so a held answer is the older one)
  const NODEF = { model: null, effort: null };
  let codexList = CODEX_MODELS, codexDefs = NODEF, wsDelays = [];
  const stubSheetWire = async () => {
    await page.route("**/api/workspace", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const list = codexList, defs = codexDefs, d = wsDelays.shift() || 0;
      const res = await route.fetch(), j = await res.json();
      if (d) await sleep(d);
      return route.fulfill({ response: res, json: { ...j, codexModels: list, codexDefaults: defs } });
    });
    await page.route("**/api/sessions", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const res = await route.fetch(), j = await res.json();
      for (const s of j) { if (s.id === "alpha") s.handoffTo = ["codex", "cursor"]; if (s.id === "cx") s.handoffTo = ["claude"]; }
      return route.fulfill({ response: res, json: wire(j) });
    });
  };
  let wire = (j) => j;
  await stubSheetWire();
  const gheads = page.locator("#sheet-body .sh-ghead"), openHeads = page.locator('#sheet-body .sh-ghead[aria-expanded="true"]');
  const gbody = page.locator("#sheet-body .sh-gbody"), effBtns = page.locator("#sheet-body .sh-effort button");
  const texts = async (loc) => (await loc.allTextContents()).map((t) => t.trim());
  const head = (g) => page.locator(`#sheet-body .sh-ghead[data-g="${g}"]`);
  const mpill = page.locator("#model");
  r.ok(await until(async () => /^Opus 5\.5/.test((await mpill.textContent()) || ""), 6000), `the pill shows the conversation's model (${await mpill.textContent()})`);
  r.ok(await page.locator("#model svg.lg-claude").count() === 1, "…with the Claude logo before it");
  const ast = await until(async () => ["idle", "done"].includes((await agentRec("alpha")).state), 8000);
  r.ok(ast, `alpha at its prompt before the pick (${(await agentRec("alpha")).state})`);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok((await texts(gheads)).join("|") === "Anthropic›|OpenAI›|Google|Pi" && await gheads.locator("svg.lg-claude").count() === 1 && await gheads.locator("svg.lg-codex").count() === 1, `four groups, Anthropic and OpenAI with their logos, Google and Pi without a chevron (${(await texts(gheads)).join(" / ")})`);
  r.ok(await head("google").getAttribute("aria-disabled") === "true" && await head("pi").getAttribute("aria-disabled") === "true" && await head("google").getAttribute("aria-expanded") === null && await head("anthropic").getAttribute("aria-disabled") === null && await head("google").evaluate((h) => +getComputedStyle(h).opacity < 0.8), "…Google and Pi (not a Pi agent) are dimmed placeholders, aria-disabled");
  r.ok((await openHeads.count()) === 1 && await head("anthropic").getAttribute("aria-expanded") === "true", "a claude agent: Anthropic is the one group open");
  r.ok((await texts(sheetRows)).join("|") === "Fable 5.2|Opus 5.5✓|Sonnet 5.6|More models›", `Anthropic: the versions, the current row named from the recorded id (claude-opus-5-5), More models (${(await texts(sheetRows)).join(", ")})`);
  r.ok(await page.locator("#sheet-body .sh-dim").count() === 0, "no description text under any model name");
  await sleep(300); await page.screenshot({ path: `${SHEET3}/sheet3-anthropic.png` });
  const rowHs = await sheetRows.evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().height)));
  r.ok(rowHs.every((h) => h >= 44 && h < 60), `single-line rows of at least 44 px (${rowHs.join(",")})`);
  const effTops = await effBtns.evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().top)));
  r.ok((await texts(effBtns)).join("|") === "Low|Med|High|XHigh|Max" && new Set(effTops).size === 1, `claude's effort: one segmented row (${(await texts(effBtns)).join(" ")})`);
  await sheetRows.filter({ hasText: "More models" }).tap();
  r.ok((await texts(sheetRows)).join("|") === "Fable 5.2|Opus 5.5✓|Sonnet 5.6|Haiku 5.5", `More models expands in place, Haiku its only row (${(await texts(sheetRows)).join(", ")})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok((await sheetRows.count()) === 4, "…for that opening only: the next one shows the first three again");
  // exclusive groups
  await head("openai").tap();
  r.ok(await until(async () => (await texts(sheetRows)).join("|") === "Astra|Sol|More models›", 4000), `OpenAI: codex's two strongest + More models (${(await texts(sheetRows)).join(", ")})`);
  r.ok((await openHeads.count()) === 1 && await head("openai").getAttribute("aria-expanded") === "true" && (await gbody.count()) === 1, "…and Anthropic closed: one group open at a time");
  r.ok((await effBtns.count()) === 0, "…no effort row before a model is chosen");
  await sheetRows.filter({ hasText: "Astra" }).tap();
  const e7 = await texts(effBtns), e7tops = await effBtns.evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().top)));
  r.ok(e7.join("|") === "Low|Med|High|XHigh|Max|Ultra|Persist" && new Set(e7tops).size === 1, `Astra highlighted: its 7 levels in one row (${e7.join(" ")})`);
  r.ok((await texts(page.locator("#sheet-body .sh-effort button.on"))).join() === "High" && (await texts(sheetRows))[0] === "Astra✓", "…its default (High) preselected, the row checked");
  await sleep(300); await page.screenshot({ path: `${SHEET3}/sheet3-openai.png` });
  await sheetRows.filter({ hasText: "Sol" }).tap();
  r.ok((await texts(effBtns)).join("|") === "Low|Med|High|XHigh|Max" && (await texts(page.locator("#sheet-body .sh-effort button.on"))).join() === "Med", `Sol: the effort row follows it — 5 levels, Med preselected (${(await texts(effBtns)).join(" ")})`);
  await sheetRows.filter({ hasText: "More models" }).tap();
  r.ok((await texts(sheetRows)).join("|") === "Astra|Sol✓|Luna", "…More models adds Luna");
  await head("google").tap({ force: true }); await head("pi").tap({ force: true }); await sleep(200);
  r.ok((await openHeads.count()) === 1 && await head("openai").getAttribute("aria-expanded") === "true" && (await gbody.count()) === 1 && (await texts(sheetRows)).join("|") === "Astra|Sol✓|Luna", "a tap on Google or Pi does nothing: OpenAI stays open as it was");
  await head("openai").tap();
  r.ok((await openHeads.count()) === 0 && (await gbody.count()) === 0, "…tapping the open group closes it");
  await head("anthropic").tap();
  const nMsg = reqs.length;
  await sheetRows.filter({ hasText: /^Sonnet 5\.6$/ }).tap();
  r.ok(await until(() => sheet.isHidden(), 3000) && /Switching…/.test(await mpill.textContent()), "a pick closes the sheet; the pill says Switching…");
  await sleep(800);
  const picks = reqs.slice(nMsg).filter((x) => x.p.endsWith("/message"));
  const pb = picks[0] && JSON.parse(picks[0].b);
  r.ok(picks.length === 1 && picks[0].p === "/api/sessions/alpha/message" && pb.text === "/model sonnet" && pb.when === "idle" && pb.requestId && pb.deviceId, `exactly one idle outbox entry to alpha: /model sonnet (${picks.length})`);
  r.ok(await until(() => count("/model sonnet") === 1, 10000), "…typed into alpha's fixture once");
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="cx"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  r.ok(await until(async () => /gpt/.test((await mpill.textContent()) || ""), 6000), `codex: the pill shows its model (${await mpill.textContent()})`);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok(await head("openai").getAttribute("aria-expanded") === "true" && (await openHeads.count()) === 1, "a codex agent: OpenAI is the group open");
  r.ok(/^gpt/.test((await page.locator("#sheet-body .sh-cur").textContent()) || "") && /Switch in its terminal/.test(await gbody.textContent()) && (await page.locator("#sheet-body .sh-gbody button").count()) === 0, `…its current model and "Switch in its terminal", nothing to pick (${await gbody.textContent()})`);
  await head("anthropic").tap();
  r.ok((await texts(sheetRows)).join("|") === "Claude" && (await gbody.textContent()).startsWith("Switches this agent to Claude with your next message. A handoff carries the context over and takes a while."), `…Anthropic offers the handoff to Claude, with the notice (${(await gbody.textContent())})`);
  r.ok(await page.locator("#model svg.lg-codex").count() === 1 && await page.locator("#title svg.lg-codex").count() === 1, "…the OpenAI logo on the pill and the top bar");
  const nCx = reqs.length, chip = page.locator("#hand-chip"), chipText = page.locator("#hand-chip .hand-text"), chipX = page.locator("#hand-chip .hand-x");
  // (an ack, and the DELETE that tidies an earlier delivered outbox row, are not sends)
  const sentSince = (from) => reqs.slice(from).filter((x) => !(x.m === "PATCH" && /ackRev/.test(x.b || "")) && !(x.m === "DELETE" && /\/outbox\//.test(x.p)));
  await sheetRows.filter({ hasText: "Claude" }).tap();
  r.ok(await until(() => sheet.isHidden(), 3000) && await until(() => chip.isVisible(), 3000) && (await chipText.textContent()) === "Next message → Claude" && (await mpill.textContent()) === "Claude" && await page.locator("#model svg.lg-claude").count() === 1, `the Claude row: the sheet closes, a pending target — chip and pill (${await chipText.textContent()} / ${await mpill.textContent()})`);
  await chipX.tap();
  r.ok(await until(() => chip.isHidden(), 3000) && /gpt/.test(await mpill.textContent()) && sentSince(nCx).length === 0, `…✕ clears it, nothing was sent (${sentSince(nCx).map((x) => x.p).join(" ")})`);
  r.ok(!reqs.slice(nMsg + 1).some((x) => x.p.endsWith("/message") && /\/(model|effort)/.test(x.b || "")), "no other /model or /effort was sent");
  await page.locator("#back").tap();

  // ── lazy handoff: a pick across vendors is a pending target; Send asks the server for the handoff with the message in it (stubbed routes) ──
  let hoAnswer = null, hoN = 0, hoAbort = 0;
  await page.route("**/api/sessions/alpha/handoff", async (route) => { hoN++; await sleep(1200); if (hoAbort > 0) { hoAbort--; return route.abort(); } return route.fulfill(typeof hoAnswer === "function" ? hoAnswer(JSON.parse(route.request().postData())) : hoAnswer); });
  await rows.locator('.row[data-id="alpha"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  const openCodex = async (model) => {
    await mpill.tap(); await until(() => sheet.isVisible(), 3000);
    if (await head("openai").getAttribute("aria-expanded") !== "true") await head("openai").tap();
    await until(async () => (await sheetRows.count()) >= 1, 4000);
    if (model) await sheetRows.filter({ hasText: model }).tap();
  };
  const sendErr = page.locator("#send-err"), hos = (from) => reqs.slice(from).filter((x) => x.p.endsWith("/handoff"));
  const nHo = reqs.length;
  await openCodex("Sol");
  await page.locator('#sheet-body .sh-effort button[data-e="high"]').tap();
  r.ok((await gbody.textContent()).startsWith("Switches this agent to Codex with your next message. A handoff carries the context over and takes a while.") && (await page.locator("#sheet-body .sh-go").textContent()) === "Use Sol · High", `a highlighted codex model + effort: the notice and "Use Sol · High" (${await page.locator("#sheet-body .sh-go").textContent()})`);
  await page.locator("#sheet-body .sh-go").tap();
  r.ok(await until(() => sheet.isHidden(), 3000) && await until(() => chip.isVisible(), 3000) && (await chipText.textContent()) === "Next message → Codex · Sol · High" && await chip.locator("svg.lg-codex").count() === 1, `…the sheet closes, the chip names the target (${await chipText.textContent()})`);
  r.ok((await mpill.textContent()) === "Sol · High" && await page.locator("#model svg.lg-codex").count() === 1, `…the pill shows the target with the OpenAI logo (${await mpill.textContent()})`);
  await sleep(800);
  r.ok(sentSince(nHo).length === 0 && hoN === 0, `…and nothing but GETs was sent (${sentSince(nHo).map((x) => x.p).join(" ")})`);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok(await head("openai").getAttribute("aria-expanded") === "true" && (await texts(sheetRows)).join("|") === "Astra|Sol✓|More models›" && (await texts(page.locator("#sheet-body .sh-effort button.on"))).join() === "High", `the sheet reopens on the target: OpenAI, Sol checked, High (${(await texts(sheetRows)).join(", ")})`);
  await head("anthropic").tap();
  await sheetRows.filter({ hasText: "Fable 5.2" }).tap();
  r.ok(await until(() => sheet.isHidden(), 3000) && await until(() => chip.isHidden(), 3000) && !/Sol/.test(await mpill.textContent()) && await page.locator("#model svg.lg-claude").count() === 1, `a Claude row clears the target (${await mpill.textContent()})`);
  await sleep(800);
  r.ok(sentSince(nHo).length === 0, `…still nothing sent, no /model either (${sentSince(nHo).map((x) => x.p + " " + x.b).join(" ")})`);
  await openCodex("Sol"); await page.locator('#sheet-body .sh-effort button[data-e="high"]').tap(); await page.locator("#sheet-body .sh-go").tap();
  r.ok(await until(() => chip.isVisible(), 3000), "a codex target again");
  await page.locator("#input").fill("hello codex");
  const lsBefore = await page.evaluate(() => localStorage.getItem("hadron-m-handoff-alpha"));
  await sleep(300); await page.screenshot({ path: `${SHEET3}/sheet3-pending.png` });
  await page.reload(); await until(() => page.locator("#conv-screen").isVisible(), 5000);
  r.ok(await until(async () => await chip.isVisible() && (await chipText.textContent()) === "Next message → Codex · Sol · High" && (await page.locator("#input").inputValue()) === "hello codex", 5000), `a reload keeps the chip and the text (${await chip.innerText()} / ${await page.locator("#input").inputValue()} / ${lsBefore} → ${await page.evaluate(() => localStorage.getItem("hadron-m-handoff-alpha"))})`);
  // alpha working: Send queues the switch — ONE POST /handoff {…, when: "idle", message}; nothing is stopped, nothing goes to the peer
  let hq = null, alphaWorking = true, hqDel = 0, fired = null;
  const ints = (from) => reqs.slice(from).filter((x) => x.p.endsWith("/interrupt"));
  wire = (j) => {
    for (const s of j) {
      if (s.id === "alpha") { if (alphaWorking) s.state = "working"; if (hq) s.handoffQueued = hq; if (fired) Object.assign(s, { parked: true, handoff: { peer: "cx", dir: "out", at: now() } }); }
      if (s.id === "cx" && fired) { s.outbox = fired.out; s.handoff = { peer: "alpha", dir: "in", at: now(), pending: fired.pending, ...(fired.error ? { error: fired.error } : {}) }; }
    }
    return j;
  };
  await page.route("**/api/sessions/alpha/handoff/queued", (route) => { hqDel++; const texts = hq ? hq.messages.map((m) => m.text) : []; hq = null; return route.fulfill({ json: { ok: true, texts } }); });
  const queueAnswer = (b) => {
    const m = { text: b.message.text, requestId: b.message.requestId, at: now(), chars: b.message.text.length };
    hq = hq ? { ...hq, messages: [...hq.messages, m] } : { to: b.to, model: b.model, effort: b.effort, messages: [m], at: now() };
    return { status: 202, json: { ok: true, queued: true, handoffQueued: hq } };
  };
  const seText = sendErr.locator(".se-text"), seBtn = (name) => sendErr.locator("button", { hasText: name }), sendBtn = page.locator("#send");
  const pendLast = page.locator("#pending .pend").last();
  await sleep(3500);
  r.ok(await sendBtn.isEnabled() && (await sendBtn.getAttribute("aria-label")) === "Send" && await sendErr.isHidden(), `while alpha works, Send stays enabled with text in the box (${await sendErr.textContent()})`);
  hoAnswer = queueAnswer;
  const nQ = reqs.length;
  await sendBtn.tap();
  r.ok(await until(async () => (await seText.textContent()) === "Waiting for Claude to finish…" && (await pendLast.locator(".bubble").textContent()) === "hello codex" && (await pendLast.locator(".pend-meta").textContent()).startsWith("Switches to Codex when Claude finishes this turn"), 6000), `a queued switch: the row "Switches to Codex when Claude finishes this turn", the line "Waiting for Claude to finish…" (${await sendErr.textContent()} / ${await pendLast.textContent()})`);
  const qb = hos(nQ).map((x) => JSON.parse(x.b));
  r.ok(qb.length === 1 && qb[0].to === "codex" && qb[0].model === "gpt-9.8-sol" && qb[0].effort === "high" && qb[0].when === "idle" && qb[0].message?.text === "hello codex" && /^c-/.test(qb[0].message?.requestId || "") && Object.keys(qb[0]).join() === "to,model,effort,when,message", `…exactly one POST /handoff {to, model, effort, when: "idle", message} (${hos(nQ).map((x) => x.b).join(" ")})`);
  r.ok(ints(nQ).length === 0 && !reqs.slice(nQ).some((x) => x.p.endsWith("/message")) && (await page.locator("#input").inputValue()) === "" && await chip.isHidden() && new URL(page.url()).hash === "#alpha", "…no /interrupt, no /message, the composer empty, no chip, still on alpha");
  await sleep(300); await page.screenshot({ path: `${SHEET3}/sheet3-queued.png` });
  // ✕ cancels: one DELETE /handoff/queued, the text back in the composer, the target back on the chip
  await pendLast.locator("button.hand-x").tap();
  r.ok(await until(async () => (await page.locator("#input").inputValue()) === "hello codex" && (await page.locator("#pending .pend").count()) === 0 && await sendErr.isHidden(), 5000) && hqDel === 1, `✕ → one DELETE /handoff/queued, the text back in the composer, the row gone (${hqDel} / ${await page.locator("#input").inputValue()})`);
  r.ok(await until(async () => await chip.isVisible() && (await chipText.textContent()) === "Next message → Codex · Sol · High", 4000), "…and the target is on the chip again");
  // a refusal (4xx): the text kept, one reason line, Send retries
  hoAnswer = { status: 409, json: { error: "boom (test)" } };
  const nF = reqs.length;
  await sendBtn.tap();
  r.ok(await until(async () => (await sendErr.textContent()) === "Handoff not done — boom (test)" && (await page.locator("#input").inputValue()) === "hello codex" && await chip.isVisible(), 6000) && await sendErr.locator("button").count() === 0 && hos(nF).length === 1, `a 4xx: "Handoff not done — boom (test)", one POST, the text and the chip kept, no buttons (${await sendErr.textContent()})`);
  hoAnswer = queueAnswer;
  await sendBtn.tap();
  r.ok(await until(() => hos(nF).length === 2, 5000) && await until(async () => (await seText.textContent()) === "Waiting for Claude to finish…", 5000), "…Send again is the retry: a second POST, now queued");
  // no answer: asked again with the SAME requestId, never "not done"
  await pendLast.locator("button.hand-x").tap();
  r.ok(await until(async () => (await page.locator("#input").inputValue()) === "hello codex" && await chip.isVisible(), 5000) && hqDel === 2, "(cancelled again for the next case)");
  hoAbort = 1;
  const nA = reqs.length;
  await sendBtn.tap();
  r.ok(await until(async () => (await seText.textContent()) === "Waiting for Claude to finish…", 10000), `the first POST aborted: retried, then queued (${await sendErr.textContent()})`);
  const ab = hos(nA).map((x) => JSON.parse(x.b).message?.requestId);
  r.ok(ab.length === 2 && ab[0] === ab[1] && !!ab[0] && (await page.locator("#input").inputValue()) === "", `…two POSTs with the same requestId, the composer empty (${ab.join(" ")})`);
  await pendLast.locator("button.hand-x").tap();
  r.ok(await until(async () => (await page.locator("#input").inputValue()) === "hello codex" && await chip.isVisible(), 5000) && hqDel === 3, "(cancelled again)");
  // no answer at all (a 5xx is no refusal either): "Not sure this was sent", Try again reuses the id
  hoAnswer = { status: 502, json: { error: "bad gateway (test)" } }; hoAbort = 2;
  const nU = reqs.length;
  await sendBtn.tap();
  r.ok(await until(async () => (await seText.textContent()) === "Not sure this was sent — bad gateway (test)" && await seBtn("Try again").isVisible(), 15000) && (await page.locator("#input").inputValue()) === "", `three tries without a readable answer: "Not sure this was sent", Try again, the text not back in the composer (${await sendErr.textContent()})`);
  hoAnswer = queueAnswer;
  await seBtn("Try again").tap();
  r.ok(await until(async () => (await seText.textContent()) === "Waiting for Claude to finish…", 6000), "Try again → queued");
  const ub = hos(nU).map((x) => JSON.parse(x.b).message?.requestId);
  r.ok(ub.length === 4 && new Set(ub).size === 1, `…all four POSTs carried one requestId (${ub.join(" ")})`);
  // a fire-time error on the server (handoffQueued.error): the queue is taken back, the text in the composer, one reason line
  hq = { ...hq, error: "no codex launcher (test)" };
  r.ok(await until(async () => (await sendErr.textContent()) === "Handoff not done — no codex launcher (test)" && (await page.locator("#input").inputValue()) === "hello codex", 8000) && hqDel === 4, `handoffQueued.error: one DELETE, the text back, "Handoff not done — …" (${hqDel} / ${await sendErr.textContent()})`);
  // the 5-min prompt (shortened by the test hook): Keep waiting hides it, Stop and switch sends one /interrupt
  await page.evaluate(() => localStorage.setItem("hadron-m-test-stop-prompt-ms", "2000"));
  await sendBtn.tap();
  const PROMPT = "Claude is still working. Stop it and switch now?";
  r.ok(await until(async () => (await seText.textContent()) === "Waiting for Claude to finish…", 5000) && await until(async () => (await seText.textContent()) === PROMPT && await seBtn("Stop and switch").isVisible() && await seBtn("Keep waiting").isVisible(), 8000), `after the wait: "${PROMPT}" with Stop and switch / Keep waiting (${await sendErr.textContent()})`);
  await seBtn("Keep waiting").tap();
  r.ok(await until(async () => (await seText.textContent()) === "Waiting for Claude to finish…", 2000), "Keep waiting: back to the waiting line");
  r.ok(await until(async () => (await seText.textContent()) === PROMPT, 8000), "…and the prompt comes back after another wait");
  let intAnswer = { status: 409, json: { error: "no running turn (test)" } };
  await page.route("**/api/sessions/alpha/interrupt", (route) => route.fulfill(intAnswer));
  const nI = reqs.length;
  await seBtn("Stop and switch").tap();
  r.ok(await until(async () => (await sendErr.textContent()) === "Not stopped — no running turn (test)", 5000) && ints(nI).length === 1 && hos(nI).length === 0, `an interrupt refused: "Not stopped — …", one /interrupt, no handoff (${await sendErr.textContent()})`);
  intAnswer = { status: 200, json: { ok: true } };
  r.ok(await until(async () => (await seText.textContent()) === PROMPT, 8000), "…the prompt again after the wait");
  const nI2 = reqs.length;
  await seBtn("Stop and switch").tap();
  r.ok(await until(() => ints(nI2).length === 1, 3000) && await until(async () => (await seText.textContent()) !== PROMPT, 3000), "Stop and switch → one /interrupt");
  // the server fires the handoff once alpha left working: the poll shows the peer → the view moves there, "Starting Codex…"
  const qm = hq.messages[hq.messages.length - 1];
  alphaWorking = false; hq = { ...hq, started: true };
  r.ok(await until(async () => (await seText.textContent()) === "Handing off to Codex…", 6000), `handoffQueued.started: "Handing off to Codex…" (${await sendErr.textContent()})`);
  fired = { out: [{ id: qm.requestId, text: qm.text, at: now(), state: "queued" }], pending: true }; hq = null;
  r.ok(await until(() => new URL(page.url()).hash === "#cx", 8000) && await until(async () => (await seText.textContent()) === "Starting Codex…" && (await pendLast.locator(".bubble").textContent()) === "hello codex", 6000), `the poll shows the handoff made: the peer's view, "Starting Codex…", our message as its pending row (${page.url()} / ${await sendErr.textContent()})`);
  r.ok(hos(nI2).length === 0 && !reqs.slice(nI2).some((x) => x.p.endsWith("/message")), "…the client made no handoff and no message POST of its own");
  // the peer fails: its conversation says so, no Retry / Back buttons
  fired = { ...fired, pending: false, error: "codex never came up (test)" };
  r.ok(await until(async () => (await page.locator("#hand-err").textContent()) === "Handoff not delivered — codex never came up (test)" && await page.locator("#hand-err").isVisible() && await sendErr.isHidden(), 8000) && await page.locator("#hand-err button").count() === 0, `the peer's handoff.error is its state: one line "Handoff not delivered — …", no buttons, no progress line (${await page.locator("#hand-err").textContent()} / ${await sendErr.textContent()})`);
  fired = null; await page.unroute("**/api/sessions/alpha/interrupt"); await page.evaluate(() => localStorage.removeItem("hadron-m-test-stop-prompt-ms"));
  await page.goBack(); await until(() => new URL(page.url()).hash === "#alpha", 3000);
  r.ok(await until(async () => await chip.isHidden() && await page.evaluate(() => localStorage.getItem("hadron-m-handoff-alpha")) === null, 3000), "back on alpha: the target is gone");
  // alpha at rest: the handoff runs at once (200) — the server queued the message on the peer, the client opens it
  wire = (j) => j;
  await page.route("**/api/sessions/cx/outbox", (route) => route.fulfill({ json: { outbox: [] } }));
  await openCodex("Astra"); await page.locator("#sheet-body .sh-go").tap(); await until(() => chip.isVisible(), 3000);
  await page.locator("#input").fill("hello again");
  const cxRec = await agentRec("cx");
  hoAnswer = (b) => ({ status: 200, json: { ok: true, peer: cxRec, created: false, _b: b } });
  const nOk = reqs.length;
  await sendBtn.tap();
  r.ok(await until(() => new URL(page.url()).hash === "#cx", 6000), "Send with a target and alpha at rest opens the peer's conversation");
  const okb = hos(nOk).map((x) => JSON.parse(x.b));
  r.ok(okb.length === 1 && okb[0].model === "gpt-9.9-astra" && okb[0].effort === "high" && okb[0].when === "idle" && okb[0].message?.text === "hello again" && !reqs.slice(nOk).some((x) => x.p.endsWith("/message")), `…one POST /handoff (Astra at its default effort, the message in it), no message POST (${hos(nOk).map((x) => x.b).join(" ")})`);
  r.ok((await page.locator("#input").inputValue()) === "" && await chip.isHidden(), "…its composer empty, no chip on the peer");
  await page.unroute("**/api/sessions/cx/outbox"); await page.unroute("**/api/sessions/alpha/handoff/queued");
  await page.goBack(); await until(() => new URL(page.url()).hash === "#alpha", 3000);
  r.ok(await until(() => chip.isHidden(), 3000), "…Back returns to alpha, the target gone");
  // codex's list unavailable: a dim line and a plain Codex row whose target sends no model
  codexList = [];
  await openCodex(null);
  r.ok(await until(async () => /Codex model list unavailable/.test((await gbody.textContent()) || ""), 4000) && (await texts(sheetRows)).join("|") === "Codex", `an empty codex list: "Codex model list unavailable" + a plain Codex row (${await gbody.textContent()})`);
  hoAnswer = { status: 409, json: { error: "test" } };
  await sheetRows.filter({ hasText: "Codex" }).tap();
  r.ok(await until(() => chip.isVisible(), 3000) && (await chipText.textContent()) === "Next message → Codex", `…a target "Codex" (${await chipText.textContent()})`);
  await page.locator("#input").fill("x");
  const nPlain = reqs.length;
  await page.locator("#send").tap();
  r.ok(await until(() => hos(nPlain).length === 1, 4000) && (() => { const b = JSON.parse(hos(nPlain)[0].b); return b.to === "codex" && !("model" in b) && !("effort" in b) && b.when === "idle"; })(), `…which posts {to: codex} with no model (${hos(nPlain).map((x) => x.b).join(" ")})`);
  await until(() => sendErr.isVisible(), 4000);
  await chipX.tap(); await page.locator("#input").fill("");
  codexList = CODEX_MODELS;
  await page.unroute("**/api/sessions/alpha/handoff");
  // a Pi agent (beta rewritten on the wire) with Hadron's extension connected; "Astra" is offered by two providers
  let piModel = { provider: "openai", id: "gpt-6-astra" };
  wire = (j) => { for (const s of j) if (s.id === "beta") Object.assign(s, { backend: "pi", piControl: { connected: true, models: [{ provider: "anthropic", id: "claude-opus-5-5", name: "Opus 5.5" }, { provider: "openai", id: "gpt-6-astra", name: "Astra" }, { provider: "google", id: "gemini-4", name: "Gemini 4" }, { provider: "openrouter", id: "gpt-6-astra", name: "Astra" }], model: piModel, thinking: "medium", levels: ["off", "minimal", "low", "medium", "high", "xhigh"] } }); return j; };
  let piBody = null;
  await page.route("**/api/sessions/beta/pi/setting", (route) => { piBody = route.request().postData(); return route.fulfill({ status: 200, json: { ok: true } }); });
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="beta"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  r.ok(await until(async () => (await mpill.textContent()) === "Astra · medium", 6000), `a Pi agent: the pill shows Pi's model and thinking (${await mpill.textContent()})`);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok(await head("pi").getAttribute("aria-expanded") === "true" && (await openHeads.count()) === 1, "…Pi is the group open");
  r.ok((await texts(sheetRows)).join("|") === "Opus 5.5|Astraopenai✓|More models›" && (await texts(effBtns)).join("|") === "Off|Minimal|Low|Med|High|XHigh" && (await texts(page.locator("#sheet-body .sh-effort button.on"))).join() === "Med", `…its models (first two + More) and its levels as the effort row (${(await texts(sheetRows)).join(", ")} / ${(await texts(effBtns)).join(" ")})`);
  await page.locator('#sheet-body .sh-effort button[data-e="high"]').tap();
  r.ok(await until(() => piBody !== null, 3000) && piBody === JSON.stringify({ thinking: "high" }) && await sheet.isHidden(), `an effort tap posts pi/setting {thinking} (${piBody})`);
  piBody = null;
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  await sheetRows.filter({ hasText: "More models" }).tap();
  r.ok((await texts(sheetRows)).join("|") === "Opus 5.5|Astraopenai✓|Gemini 4|Astraopenrouter" && (await texts(page.locator("#sheet-body .sh-dim"))).join() === "openai,openrouter", `…a name two providers share carries the provider, the others none (${(await texts(sheetRows)).join(", ")})`);
  await sheetRows.filter({ hasText: "Gemini 4" }).tap();
  r.ok(await until(() => piBody !== null, 3000) && piBody === JSON.stringify({ model: { provider: "google", id: "gemini-4" } }), `…a model tap posts pi/setting {model} (${piBody})`);
  piModel = { provider: "google", id: "gemini-4" };
  await sleep(1500);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok((await texts(sheetRows)).join("|") === "Opus 5.5|Astraopenai|Gemini 4✓|More models›", `…Pi's current model behind "More models" shows, checked, when the sheet opens (${(await texts(sheetRows)).join(", ")})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.unroute("**/api/sessions/beta/pi/setting");
  wire = (j) => j;
  await page.locator("#back").tap();

  // ── families: alpha → cx linked by handoff show as one row ──
  const at0 = new Date(Date.now() - 60000).toISOString(), at1 = now();
  const link = (alpha, cx) => { wire = (j) => { for (const s of j) { if (s.id === "alpha") Object.assign(s, { handoff: { peer: "cx", dir: "out", at: at0 }, attentionRev: 0, ackRev: 0, state: "idle" }, alpha); if (s.id === "cx") Object.assign(s, { handoff: { peer: "alpha", dir: "in", at: at1 } }, cx); } return j; }; };
  const shown = async (id) => (await rows.locator(`.row[data-id="${id}"]`).count()) === 1;
  link({ parked: true }, {});
  r.ok(await until(async () => !(await shown("alpha")) && await shown("cx"), 8000), "a parked source and its peer: one row, the unparked peer");
  r.ok(await rows.locator('.row[data-id="cx"] .av svg.lg-codex').count() === 1, "…carrying the working member's logo");
  link({ parked: true, state: "blocked", blockReason: "Needs input" }, {});
  r.ok(await until(async () => (await shown("alpha")) && await shown("cx"), 8000), "a member that needs attention keeps its own row");
  link({ parked: true, attentionRev: 3, ackRev: 1, attentionAt: now() }, {});
  r.ok(await until(async () => (await shown("alpha")) && await shown("cx"), 8000), "…an unread one too");
  link({}, {});
  r.ok(await until(async () => !(await shown("alpha")) && await shown("cx"), 8000), "both unparked: the one handed to last is the row");
  link({}, { handoff: { peer: "alpha", dir: "in" } });
  r.ok(await until(async () => (await shown("alpha")) && await shown("cx"), 8000), "…when that cannot be told, both show");
  link({ parked: true }, {});
  await until(async () => !(await shown("alpha")), 8000);
  await rows.locator('.row[data-id="cx"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  const from = page.locator("#from");
  r.ok(await until(() => from.isVisible(), 5000) && (await from.textContent()) === "Continued from Claude" && await from.locator("svg.lg-claude").count() === 1, `the peer's conversation starts with "Continued from Claude" (${await from.textContent()})`);
  await from.tap();
  r.ok(await until(async () => new URL(page.url()).hash === "#alpha" && (await page.locator("#title").textContent()) === "Alpha", 5000), "…a tap opens the source agent");
  r.ok(await from.isHidden(), "…which has no divider (it handed out)");
  await page.goBack();
  r.ok(await until(async () => new URL(page.url()).hash === "#cx" && await from.isVisible(), 5000), "…Back returns to the peer");
  link({ parked: true }, { handoff: { peer: "alpha", dir: "in", at: at1, error: "codex never came up (test)" } });
  const herr = page.locator("#hand-err");
  r.ok(await until(async () => (await herr.isVisible()) && (await herr.textContent()) === "Handoff not delivered — codex never came up (test)", 5000), `the peer's handoff.error is a notice (${await herr.textContent()})`);
  const eb = await herr.boundingBox(), cb = await page.locator(".composer").boundingBox();
  r.ok(eb && cb && eb.y + eb.height <= cb.y + 1 && eb.y >= 0 && eb.y + eb.height <= 915 && eb.height < 40, `…one line directly above the composer, in the viewport (${eb && Math.round(eb.y)}–${eb && Math.round(eb.y + eb.height)}, composer at ${cb && Math.round(cb.y)})`);
  r.ok(await page.locator("#scroll #hand-err").count() === 0, "…nothing at the top of the transcript");
  link({ parked: true }, {});
  r.ok(await until(() => herr.isHidden(), 5000), "…gone once the record carries no error");
  // a long transcript (alpha's) with the notice: still on screen, the transcript opened at its end
  link({}, {});
  await from.tap(); await until(async () => new URL(page.url()).hash === "#alpha", 5000);
  link({ handoff: { peer: "cx", dir: "in", at: at1, error: "codex never came up (test)" } }, { handoff: { peer: "alpha", dir: "out", at: at0 } });
  r.ok(await until(() => herr.isVisible(), 5000), "a long transcript with a handoff error: the notice shows");
  const longT = await page.locator("#scroll").evaluate((x) => x.scrollHeight > x.clientHeight * 1.5);
  const lb = await herr.boundingBox();
  r.ok(longT && lb && lb.y >= 0 && lb.y + lb.height <= 915, `…inside the viewport (transcript scrolls: ${longT}; notice at ${lb && Math.round(lb.y)})`);
  link({ parked: true }, {});
  r.ok(await until(() => herr.isHidden(), 5000), "…gone once the record carries no error");
  await page.goBack(); await until(async () => new URL(page.url()).hash === "#cx", 5000);
  // a running codex peer (the server's handoffPeers): one row with its model and effort, sent without a model
  link({ parked: true, handoffPeers: [{ backend: "codex", id: "cx", running: false, model: null }] }, { parked: true });
  await from.tap(); await until(async () => new URL(page.url()).hash === "#alpha", 5000);
  await openCodex(null);
  r.ok(await until(async () => (await texts(sheetRows)).join("|") === "Astra|Sol|More models›", 4000), `a codex peer that is not running: the model rows (${(await texts(sheetRows)).join(" | ")})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.goBack(); await until(async () => new URL(page.url()).hash === "#cx", 5000);
  link({ parked: true, handoffPeers: [{ backend: "codex", id: "cx", running: true, model: "gpt-9.8-sol", effort: "high" }] }, { parked: true });
  let liveHo = null;
  await page.route("**/api/sessions/alpha/handoff", (route) => { liveHo = route.request().postData(); return route.fulfill({ status: 409, json: { error: "test" } }); });
  await from.tap(); await until(async () => new URL(page.url()).hash === "#alpha", 5000);
  await openCodex(null);
  await sleep(1000);
  r.ok((await texts(sheetRows)).join("|") === "Codex · Sol · High" && (await effBtns.count()) === 0, `a running codex peer (parked on the record) is one row with its model and effort (${(await texts(sheetRows)).join(" | ")})`);
  await sheetRows.filter({ hasText: "Codex · Sol" }).tap();
  r.ok(await until(() => sheet.isHidden(), 3000) && await until(() => chip.isVisible(), 3000) && (await chipText.textContent()) === "Next message → Codex · Sol · High" && liveHo === null, `…a tap makes it the target, naming its model and effort (${await chipText.textContent()})`);
  await openCodex(null);
  r.ok((await texts(sheetRows)).join("|") === "Codex · Sol · High✓", `…checked when the sheet reopens (${(await texts(sheetRows)).join(" | ")})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.locator("#input").fill("to the running peer"); await page.locator("#send").tap();
  r.ok(await until(() => liveHo !== null, 4000) && (() => { const b = JSON.parse(liveHo); return b.to === "codex" && !("model" in b) && !("effort" in b) && b.when === "idle" && b.message?.text === "to the running peer"; })(), `…its POST /handoff carries no model (${liveHo})`);
  await until(() => sendErr.isVisible(), 4000);
  await chipX.tap(); await page.locator("#input").fill("");
  await page.unroute("**/api/sessions/alpha/handoff");

  // ── the sheet follows the polls; a selection under "More models" shows; codex effort preselection ──
  let alphaPatch = {}, convPatch = null;
  wire = (j) => { for (const s of j) if (s.id === "alpha") Object.assign(s, { state: "idle", attentionRev: 0, ackRev: 0, parked: false }, alphaPatch); return j; };
  await page.route("**/api/sessions/alpha/conversation*", async (route) => {
    const res = await route.fetch(), j = await res.json();
    if (convPatch && j.conversationId) Object.assign(j, convPatch);
    return route.fulfill({ response: res, json: j });
  });
  const onBtn = page.locator("#sheet-body .sh-effort button.on"), shNote = page.locator("#sheet-body .sh-gbody .sh-note");
  const markBody = () => page.evaluate(() => { const b = document.querySelector("#sheet-body .sh-gbody"); if (b) b.dataset.old = "1"; });
  const redrawn = async () => (await page.locator("#sheet-body .sh-gbody[data-old]").count()) === 0;
  const rowsAre = (t) => until(async () => (await texts(sheetRows)).join("|") === t, 5000);
  convPatch = { model: "claude-opus-5-5", effort: null };
  r.ok(await until(async () => (await mpill.textContent()) === "Opus 5.5", 6000), `the conversation carries no effort (${await mpill.textContent()})`);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok((await effBtns.count()) === 5 && (await onBtn.count()) === 0, "claude's effort not known: no level marked");
  convPatch = { model: "claude-haiku-4-5", effort: "xhigh" };
  r.ok(await rowsAre("Fable 5.2|Opus 5.6|Sonnet 5.6|Haiku 4.5✓|More models›") && await until(async () => (await texts(onBtn)).join() === "XHigh", 3000), `the open sheet follows the conversation: Haiku (behind More models) shows checked, XHigh marked (${(await texts(sheetRows)).join(", ")} / ${(await texts(onBtn)).join()})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok((await texts(sheetRows)).join("|") === "Fable 5.2|Opus 5.6|Sonnet 5.6|Haiku 4.5✓|More models›" && (await texts(onBtn)).join() === "XHigh", `…and so when the sheet opens (${(await texts(sheetRows)).join(", ")})`);
  await sheetRows.filter({ hasText: "More models" }).tap();
  r.ok((await texts(sheetRows)).join("|") === "Fable 5.2|Opus 5.6|Sonnet 5.6|Haiku 4.5✓", `…More models lists it once, named from the recorded id, in its place (${(await texts(sheetRows)).join(", ")})`);
  alphaPatch = { state: "working" };
  r.ok(await until(async () => (await shNote.count()) === 1 && (await shNote.textContent()) === "Claude is working — switch once the turn is over", 5000), `alpha starts a turn while the sheet is open: the sheet says so (${await gbody.textContent()})`);
  r.ok((await sheetRows.count()) === 4 && (await sheetRows.evaluateAll((bs) => bs.every((b) => b.disabled))) && await head("anthropic").getAttribute("aria-expanded") === "true", "…rows disabled, More models still expanded, Anthropic still open");
  alphaPatch = {};
  r.ok(await until(async () => (await shNote.count()) === 0 && !(await sheetRows.first().isDisabled()), 5000), "…and the turn's end takes the note away");
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  convPatch = { model: "claude-opus-5-5[1m]", effort: "high" };
  await until(async () => (await mpill.textContent()) === "Opus 5.5 · High", 6000);
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  r.ok((await texts(sheetRows)).join("|") === "Fable 5.2|Opus 5.5✓|Sonnet 5.6|More models›" && (await texts(onBtn)).join() === "High", `a [1m] model checks its family's row (no 1M rows; pill "Opus 5.5 · High") when the sheet opens, its effort marked (${(await texts(sheetRows)).join(", ")} / ${(await texts(onBtn)).join()})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  convPatch = null;
  // codex: re-tapping the highlighted model keeps the effort; a redraw keeps highlight and effort
  await openCodex("Sol");
  await page.locator('#sheet-body .sh-effort button[data-e="xhigh"]').tap();
  await sheetRows.filter({ hasText: "Sol" }).tap();
  r.ok((await texts(onBtn)).join() === "XHigh", `tapping the highlighted codex model again keeps the effort chosen (${(await texts(onBtn)).join()})`);
  await markBody(); alphaPatch = { state: "working" };
  r.ok(await until(redrawn, 5000) && (await texts(sheetRows)).join("|") === "Astra|Sol✓|More models›" && (await texts(onBtn)).join() === "XHigh" && await head("openai").getAttribute("aria-expanded") === "true", `a poll that changes the agent redraws the sheet with Sol and XHigh kept (${(await texts(sheetRows)).join(", ")} / ${(await texts(onBtn)).join()})`);
  // a codex peer that starts running while the sheet is open
  await markBody(); alphaPatch = { handoffPeers: [{ backend: "codex", id: "cx", running: false, model: null }] };
  await until(redrawn, 5000);
  await sheetRows.filter({ hasText: "Astra" }).tap();
  alphaPatch = { handoffPeers: [{ backend: "codex", id: "cx", running: true, model: "gpt-9.8-sol", effort: "high" }] };
  r.ok(await rowsAre("Codex · Sol · High") && (await effBtns.count()) === 0, `a codex peer starts running while the sheet is open: one row (${(await texts(sheetRows)).join(" | ")})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  // preselection: config.toml's model and effort (stubbed codexDefaults), then a peer's stored effort
  alphaPatch = {}; codexDefs = { model: "gpt-9.7-luna", effort: "xhigh" };
  await sleep(1500);
  await openCodex(null);
  r.ok(await rowsAre("Astra|Sol|Luna✓|More models›") && (await texts(onBtn)).join() === "Low", `config.toml's model (behind More models) shows highlighted; it has no xhigh, so its default Low (${(await texts(sheetRows)).join(", ")} / ${(await texts(onBtn)).join()})`);
  await sheetRows.filter({ hasText: "Sol" }).tap();
  r.ok((await texts(onBtn)).join() === "XHigh", `…Sol takes config.toml's xhigh over its default (${(await texts(onBtn)).join()})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  alphaPatch = { handoffPeers: [{ backend: "codex", id: "cx", running: false, model: "gpt-9.8-sol", effort: "max" }] };
  await sleep(1500);
  await openCodex(null);
  r.ok(await rowsAre("Astra|Sol✓|More models›") && (await texts(onBtn)).join() === "Max", `a stopped codex peer's stored model and effort come first (${(await texts(sheetRows)).join(", ")} / ${(await texts(onBtn)).join()})`);
  await sheetRows.filter({ hasText: "Astra" }).tap();
  r.ok((await texts(onBtn)).join() === "XHigh", `…another model takes config.toml's effort (${(await texts(onBtn)).join()})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  alphaPatch = {}; codexDefs = NODEF;
  await sleep(1500);
  // the effort is checked against the model's levels again: a fresher list without the level chosen
  codexList = [{ ...CODEX_MODELS[0], efforts: ["low", "medium", "high"], defaultEffort: "medium" }, CODEX_MODELS[1]];
  wsDelays = [2500];
  await openCodex("Astra");
  await page.locator('#sheet-body .sh-effort button[data-e="persist"]').tap();
  r.ok((await texts(onBtn)).join() === "Persist", "a level of the list shown so far is chosen");
  r.ok(await until(async () => (await texts(effBtns)).join("|") === "Low|Med|High" && (await texts(onBtn)).join() === "Med", 5000), `the fresher list lacks it: the model's default is marked (${(await texts(effBtns)).join(" ")} / ${(await texts(onBtn)).join()})`);
  await page.locator("#sheet-body .sh-go").tap();
  r.ok(await until(() => chip.isVisible(), 3000) && (await chipText.textContent()) === "Next message → Codex · Astra · Med", `…and is what the target holds (${await chipText.textContent()})`);
  await chipX.tap(); await until(() => chip.isHidden(), 3000);
  // an older /api/workspace answer never replaces a newer one
  codexList = [{ id: "gpt-old", label: "Old", efforts: ["low"], defaultEffort: "low" }]; wsDelays = [3000];
  await mpill.tap(); await until(() => sheet.isVisible(), 3000); await head("openai").tap();
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  codexList = CODEX_MODELS; wsDelays = [];
  await openCodex(null);
  await rowsAre("Astra|Sol|More models›");
  await sleep(3500);
  await head("openai").tap(); await head("openai").tap();
  r.ok((await texts(sheetRows)).join("|") === "Astra|Sol|More models›", `an older /api/workspace answer arriving last is ignored (${(await texts(sheetRows)).join(", ")})`);
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  await page.unroute("**/api/sessions/alpha/conversation*");
  wire = (j) => j;
  await page.unroute("**/api/sessions"); await page.unroute("**/api/workspace");
  for (let i = 0; i < 3 && await page.locator("#conv-screen").isVisible(); i++) { await page.locator("#back").tap(); await sleep(300); }

  // ── attachments ──
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  let release; const gate = new Promise((res) => { release = res; });
  await page.route("**/api/sessions/alpha/upload", async (route) => { await gate; return route.continue(); });
  await rows.locator('.row[data-id="alpha"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  const chips = page.locator("#chips .chip");
  const nUp = reqs.length;
  await page.setInputFiles("#file", [{ name: "shot.png", mimeType: "image/png", buffer: PNG }, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello\n") }]);
  r.ok(await until(async () => (await chips.count()) === 2 && (await page.locator("#chips .chip.up").count()) === 2, 3000), "two files picked → two greyed chips");
  r.ok(await page.locator("#chips .chip img").count() === 1, "…the image has a thumbnail");
  await page.locator("#input").fill("看这两个");
  r.ok(await sendBtn.isDisabled(), "Send is disabled while an upload is in flight");
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="beta"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  release(); await sleep(1500);
  r.ok(await page.locator("#chips").isHidden() && await chips.count() === 0, "an upload finishing while another agent is open attaches nothing there");
  await page.locator("#back").tap();
  await rows.locator('.row[data-id="alpha"]').tap(); await until(() => page.locator("#conv-screen").isVisible(), 3000);
  r.ok(await until(async () => (await page.locator("#chips .chip.done").count()) === 2, 5000), "back on alpha: both chips solid");
  const ups = reqs.slice(nUp).filter((x) => x.p.endsWith("/upload"));
  r.ok(ups.length === 2 && ups.every((x) => x.p === "/api/sessions/alpha/upload"), "…two uploads, both to alpha");
  if (!(await page.locator("#input").inputValue())) await page.locator("#input").fill("看这两个");
  r.ok(await sendBtn.isEnabled(), "…Send enabled");
  const nSend = reqs.length;
  await sendBtn.tap();
  await sleep(800);
  const sent = reqs.slice(nSend).filter((x) => x.p.endsWith("/message")).map((x) => JSON.parse(x.b).text);
  const lines = (sent[0] || "").split("\n");
  r.ok(sent.length === 1 && lines[0] === "看这两个" && /\/\.hadron\/uploads\/alpha\/img-[^/]+\.png$/.test(lines[1]) && /\/\.hadron\/uploads\/alpha\/file-[^/]+\.txt$/.test(lines[2]) && lines.length === 3, `the message ends with the two uploaded paths, one per line (${JSON.stringify(sent)})`);
  r.ok(await chips.count() === 0, "…the chips are gone after Send");
  await page.unroute("**/api/sessions/alpha/upload");
  const nBig = reqs.length;
  await page.setInputFiles("#file", [{ name: "big.png", mimeType: "image/png", buffer: Buffer.alloc(13 * 1024 * 1024) }, { name: "tool.exe", mimeType: "application/x-msdownload", buffer: Buffer.from("MZ") }]);
  r.ok(await until(async () => (await page.locator("#chips .chip.failed").count()) === 2, 5000), "a 13 MB image and an .exe fail");
  const errs = await page.locator("#chips .chip-err").allTextContents();
  r.ok(errs[0] === "Too large (13.0 MB, limit 12 MB)" && /\.exe files cannot be attached/.test(errs[1]), `…with their reasons (${errs.join(" | ")})`);
  r.ok(reqs.slice(nBig).filter((x) => x.p.endsWith("/upload")).length === 1, "…the oversized image is never uploaded");
  await page.locator("#input").fill("with text");
  r.ok(await sendBtn.isDisabled(), "…failed chips hold Send even with text typed");
  await page.locator("#chips .chip-x").first().tap();
  r.ok(await chips.count() === 1 && await sendBtn.isDisabled(), "…one × leaves the other failed chip and Send still disabled");
  await page.locator("#chips .chip-x").first().tap();
  r.ok(await page.locator("#chips").isHidden() && await sendBtn.isEnabled(), "× removes them; Send comes back");
  // an upload that never answers: failed after the wait (60 s, shortened in the page), its request aborted
  const aborted = [];
  page.on("requestfailed", (q) => { if (q.url().includes("/upload")) aborted.push(q.url()); });
  await page.route("**/api/sessions/alpha/upload", () => {});
  await page.evaluate(() => { const st = window.setTimeout; window.__st = st; window.setTimeout = (f, ms, ...a) => st(f, ms === 60000 ? 1500 : ms, ...a); });
  await page.setInputFiles("#file", [{ name: "slow.txt", mimeType: "text/plain", buffer: Buffer.from("slow\n") }]);
  r.ok(await until(async () => (await page.locator("#chips .chip.up").count()) === 1, 3000) && await sendBtn.isDisabled(), "a hanging upload: greyed chip, Send disabled");
  r.ok(await until(async () => (await page.locator("#chips .chip.failed").count()) === 1, 6000) && (await page.locator("#chips .chip-err").textContent()) === "No answer from the server", "…after the wait it fails: \"No answer from the server\"");
  r.ok(await until(() => aborted.length === 1, 3000), `…and its request is aborted (${aborted.length})`);
  r.ok(await sendBtn.isDisabled(), "…Send stays disabled until it is removed");
  await page.evaluate(() => { window.setTimeout = window.__st; });
  await page.unroute("**/api/sessions/alpha/upload");
  await page.locator("#chips .chip-x").first().tap();
  r.ok(await page.locator("#chips").isHidden(), "× removes it");
  // headers arrive (200), the body never does: the timeout still says "No answer from the server"
  await page.evaluate(() => {
    const st = window.setTimeout, f0 = window.fetch; window.__st = st; window.__f0 = f0;
    window.setTimeout = (f, ms, ...a) => st(f, ms === 60000 ? 1500 : ms, ...a);
    window.fetch = (u, o) => !String(u).includes("/upload") ? f0(u, o) : Promise.resolve(new Response(new ReadableStream({ start(c) { o.signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError"))); } }), { status: 200, headers: { "content-type": "application/json" } }));
  });
  await page.setInputFiles("#file", [{ name: "half.txt", mimeType: "text/plain", buffer: Buffer.from("half\n") }]);
  r.ok(await until(async () => (await page.locator("#chips .chip.failed").count()) === 1, 6000) && (await page.locator("#chips .chip-err").textContent()) === "No answer from the server", `an upload whose headers came but whose body stalled: "No answer from the server" (${await page.locator("#chips .chip-err").textContent()})`);
  await page.evaluate(() => { window.setTimeout = window.__st; window.fetch = window.__f0; });
  await page.locator("#chips .chip-x").first().tap();
  await page.locator("#input").fill("");
  await shot(page, "sheets");
  await page.locator("#back").tap();

  // ── 360 × 780 ──
  await page.setViewportSize({ width: 360, height: 780 });
  await rows.locator('.row[data-id="alpha"]').tap();
  r.ok(await until(async () => (await items.locator(".tools-head").count()) >= 6), "alpha at 360 px");
  await page.locator("#scroll").evaluate((s) => { s.scrollTop = s.scrollHeight; });
  await sleep(400);
  const hb = await items.locator(".tools-head").first().boundingBox();
  r.ok(await overflow(page) && hb.height <= 48, `360 px: no horizontal overflow, the tool summary stays one row (${hb.height}px)`);
  await shot(page, "360");
  // the model sheet at 360 px (screenshots for the review)
  wire = (j) => j; await stubSheetWire();
  await mpill.tap(); await until(() => sheet.isVisible(), 3000); await sleep(400);
  await page.screenshot({ path: `${SHOTS}/sheet-anthropic.png` });
  await head("openai").tap(); await until(async () => (await sheetRows.count()) >= 2, 4000);
  await sheetRows.filter({ hasText: "Astra" }).tap();
  const segBox = await page.locator("#sheet-body .sh-effort").boundingBox();
  const e360 = await effBtns.evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().top)));
  const clipped = await effBtns.evaluateAll((bs) => bs.filter((b) => b.scrollWidth > b.clientWidth).length);
  r.ok(clipped === 0, `360 px: no effort label is cut (${clipped} cut)`);
  r.ok((await effBtns.count()) === 7 && new Set(e360).size === 1 && segBox && segBox.x >= 0 && segBox.x + segBox.width <= 360 && await overflow(page), `360 px: 7 effort levels in one row inside the sheet (${segBox && Math.round(segBox.width)} px wide)`);
  await sleep(200); await page.screenshot({ path: `${SHOTS}/sheet-openai.png` });
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  // a 10-level model: the row scrolls sideways, every level can be tapped
  const WIDE = { id: "gpt-0.1-testwide", label: "GPT-0.1 Testwide", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persist", "deep", "deeper", "deepest"], defaultEffort: "high" };
  codexList = [...CODEX_MODELS, WIDE]; codexDefs = { model: "gpt-0.1-testwide", effort: null };
  await mpill.tap(); await until(() => sheet.isVisible(), 3000);
  await head("openai").tap();
  r.ok(await rowsAre("Astra|Sol|GPT-0.1 Testwide✓|More models›") && (await effBtns.count()) === 10, `360 px: a 10-level model, highlighted from config.toml (${(await texts(sheetRows)).join(", ")})`);
  const seg10 = page.locator("#sheet-body .sh-effort");
  const sx = await seg10.evaluate((x) => ({ ox: getComputedStyle(x).overflowX, sw: x.scrollWidth, cw: x.clientWidth }));
  const t10 = await effBtns.evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().top)));
  r.ok(sx.ox === "auto" && sx.sw > sx.cw && new Set(t10).size === 1 && await overflow(page), `360 px: the 10 levels are one row that scrolls inside the sheet (${sx.ox}, ${sx.sw} > ${sx.cw})`);
  let tapped = 0;
  for (const e of WIDE.efforts) { await page.locator(`#sheet-body .sh-effort button[data-e="${e}"]`).tap({ timeout: 3000 }); if ((await onBtn.getAttribute("data-e")) === e) tapped++; }
  r.ok(tapped === 10, `360 px: every one of the 10 levels can be tapped (${tapped})`);
  await page.setViewportSize({ width: 412, height: 915 }); await sleep(300);
  await seg10.evaluate((x) => { x.scrollLeft = 0; });
  await page.locator('#sheet-body .sh-effort button[data-e="high"]').tap(); await seg10.evaluate((x) => { x.scrollLeft = 0; }); await sleep(200);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goBack(); await until(() => sheet.isHidden(), 3000);
  codexList = CODEX_MODELS; codexDefs = NODEF;
  await page.unroute("**/api/sessions"); await page.unroute("**/api/workspace");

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
