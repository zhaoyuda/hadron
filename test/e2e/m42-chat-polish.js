/**
 * Module M42 — chat polish: readable and honest (client/chat.js + style.css).
 *
 * One seeded conversation (CLAUDE_CONFIG_DIR relocated), each check named after
 * the rule it proves:
 *   - diff rows are one line each (inline-block rows, no blank line between them)
 *   - a run row's "+N −M" counts only edits whose result succeeded (a failed
 *     Edit of 5 lines and a pending one are left out)
 *   - Delete says "file deleted" only for a successful result, "not deleted" for a failed one
 *   - MultiEdit shows "edit k of n" + a diff per edit, no JSON
 *   - secondary text in the chat reads at ≥ 4.5:1 on --bg and --bg2; .ci-auto is
 *     opacity .75 and its blended text still ≥ 4.5:1
 *   - reply headings are 18/16/14px with no underline
 *   - the "↓ N new" pill is centred over the scroll area and clear of the send button
 *   - the hover timestamp is clear of a tool card's caret
 *   - command output reaches the DOM without terminal escapes (server strips them)
 *   - a <system-reminder> meta record and a prompt that is wholly a hook envelope
 *     are one dim line naming the kind, the body behind a click, no tags
 *   - a long unbroken CJK paragraph folds by drawn height; a 250-char one fits and
 *     has no button
 *   - a Bash row shows its description, the command in the tooltip and in the card;
 *     no description → the command, not repeated in the card
 *   - collapsed output shows its last 3 lines under "… +N lines"
 *   - an open run's cards hang under its row: 14px indent, 2px rail, no card border
 *   - Copy on a code block copies without the trailing newline
 *   - the column stays 860px
 * Batch 2, what to hide (appended turns):
 *   - a finished turn folds its work before the final reply into one row
 *     "Worked for 2m 14s · Ran a command, edited 2 files · +1 −1 · 1 failed";
 *     a click opens it in place, the hand choice holds across polls, a density
 *     switch resets it, Verbose folds nothing; an API-error turn, a plan turn
 *     and a turn with no end recorded stay unfolded; the last one folds once it ends
 *   - ExitPlanMode is an open plan card (markdown, code header), AskUserQuestion
 *     an open question card with the answer marked, TodoWrite a checklist; an
 *     unfinished list is pinned above the composer (one line, a click opens it)
 *     and goes once every item is done
 *   - the prompt above the view sticks as a one-line header; a click goes to
 *     it; Alt+↓ / Alt+↑ jump between prompts
 *   - a "New" divider above what arrived while the page was hidden, the view
 *     unmoved; it clears when the reader scrolls to the bottom
 *   - a plan's "! npm test" code block has Copy, no ▷ Run; a turn with an answered
 *     question stays unfolded once it ends
 * Batch 3, review fixes:
 *   - an abort ("Aborted", stopReason aborted) and claude's "[Request interrupted
 *     by user]" line keep their turn unfolded
 *   - a long structured report stays visible and splits the work into two rows
 *     ("Worked for 50s · Ran 2 commands", "Ran a command"); the short interim line
 *     folds; no "turn · 50s" line under the row
 *   - a turn that ends while the reader is scrolled up inside it stays open; the
 *     pill counts only what is on show (a turn arriving whole folds and counts
 *     its prompt and reply)
 *   - a "New" divider whose first new item is folded sits above the fold row
 *   - the todo strip is not shown while its card is right above it, comes back
 *     once text is drawn under the card, and goes once the turn ended at rest
 *   - at 1280×600 the strip, two outbox rows, a permission card and the composer
 *     all fit (state, dialog and outbox stubbed on the poll)
 *
 * Run: node test/e2e/m42-chat-polish.js
 */
import { chromium } from "playwright";
import { writeFileSync, mkdirSync, mkdtempSync, appendFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { bootWorkspace, reporter, screenshotDir } from "./harness.js";
import { claudeProjectDir } from "../../server/resume.js";

const r = reporter("M42 chat polish");
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-m42-claude-"));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const SID = randomUUID();
const now = () => new Date().toISOString();
const rec = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: now(), ...o }) + "\n";
const user = (text) => rec({ type: "user", message: { role: "user", content: text } });
const asst = (id, block, extra = {}) => rec({ type: "assistant", message: { id, role: "assistant", content: [block], model: "claude-x", usage: { input_tokens: 10, output_tokens: 5 }, ...extra } });
const result = (toolId, text, isError = false) => rec({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: text, is_error: isError }] } });
const LONG_CJK = "这是一段没有换行的很长的需求说明".repeat(80); // 1280 chars, one line
const MID_CJK = "短一点的说明文字".repeat(31); // 248 chars: a few drawn lines, fits
const LONG_OUT = Array.from({ length: 10 }, (_, i) => `row ${i + 1}`).join("\n");
const FIVE = "a\nb\nc\nd\ne";
let transcript, ws;
const env = await bootWorkspace({
  name: "m42",
  landing: "chat",
  seed(w) {
    ws = w;
    const dir = join(CONFIG, "projects", claudeProjectDir(ws));
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(ws, ".hadron", "agents"), { recursive: true });
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "app.js"), "one\ntwo\n");
    writeFileSync(join(ws, ".hadron", "agents", "alpha.json"), JSON.stringify({
      id: "alpha", name: "Alpha", group: "Workers", cwd: ws,
      runtime: { desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now(), sessionId: SID, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() },
    }, null, 2));
    const f = join(ws, "src", "app.js");
    transcript = join(dir, `${SID}.jsonl`);
    writeFileSync(transcript,
      rec({ type: "user", isMeta: true, message: { role: "user", content: "<system-reminder>\nRemember the style guide.\n<rule>no tabs</rule>\n</system-reminder>" } }) +
      user("<user-prompt-submit-hook>hook says hi</user-prompt-submit-hook>") +
      user(LONG_CJK) +
      user(MID_CJK) +
      asst("m1", { type: "text", text: "# 标题一\n\n## 标题二\n\n### 标题三\n\n正文。\n\n```js\nconst a = 1;\n```\n" }) +
      // run 1: a described Bash, an Edit that succeeded, a 5-line Edit that failed, a MultiEdit of two edits
      asst("m2", { type: "tool_use", id: "t-desc", name: "Bash", input: { command: "ls -la src", description: "List the source files" } }) +
      result("t-desc", "app.js") +
      asst("m3", { type: "tool_use", id: "t-ok", name: "Edit", input: { file_path: f, old_string: "one", new_string: "uno" } }) +
      result("t-ok", "ok") +
      asst("m4", { type: "tool_use", id: "t-bad", name: "Edit", input: { file_path: f, old_string: FIVE, new_string: FIVE.toUpperCase() } }) +
      result("t-bad", "String to replace not found in file.", true) +
      asst("m5", { type: "tool_use", id: "t-multi", name: "MultiEdit", input: { file_path: f, edits: [{ old_string: "two", new_string: "dos" }, { old_string: "uno", new_string: "eins", replace_all: true }] } }) +
      result("t-multi", "ok") +
      asst("m5", { type: "text", text: "改好了。" }) +
      // run 2: a plain Bash, a multi-line Bash, two Deletes (ok / failed) and a pending Edit
      asst("m6", { type: "tool_use", id: "t-plain", name: "Bash", input: { command: "pwd" } }) +
      result("t-plain", ws) +
      asst("m6", { type: "tool_use", id: "t-ml", name: "Bash", input: { command: "cd src &&\nls" } }) +
      result("t-ml", "app.js") +
      asst("m7", { type: "tool_use", id: "t-del", name: "Delete", input: { file_path: join(ws, "src", "old.js") } }) +
      result("t-del", "deleted") +
      asst("m7", { type: "tool_use", id: "t-delbad", name: "Delete", input: { file_path: join(ws, "src", "gone.js") } }) +
      result("t-delbad", "no such file", true) +
      asst("m8", { type: "tool_use", id: "t-pend", name: "Edit", input: { file_path: f, old_string: FIVE, new_string: FIVE } }) +
      user("<bash-input>ls --color</bash-input>") +
      user("<bash-stdout>\u001b[1;32mgreen\u001b[0m line\u001b]0;title\u0007</bash-stdout><bash-stderr></bash-stderr>") +
      user(`<local-command-stdout>${LONG_OUT}</local-command-stdout>`) +
      asst("m9", { type: "text", text: "完成。" }, { stop_reason: "end_turn" }));
  },
});
let browser;
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await fn()) return true; await wait(250); }
  return fn();
}
const overlap = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const chat = page.locator("#chat-container");
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator(`.dk[data-sid="alpha"]`).first().waitFor({ state: "visible", timeout: 10000 });
  await page.locator(`.dk[data-sid="alpha"]`).first().click();
  await chat.locator(".ci-md", { hasText: "完成" }).waitFor({ state: "visible", timeout: 10000 });

  // ── column, headings, contrast ──
  r.ok((await chat.locator(".chat-list").evaluate((el) => getComputedStyle(el).maxWidth)) === "860px", "the column stays 860px");
  const heads = await chat.locator(".ci-md").first().evaluate((md) => ["h1", "h2", "h3"].map((h) => { const s = getComputedStyle(md.querySelector(h)); return [s.fontSize, s.borderBottomStyle]; }));
  r.ok(JSON.stringify(heads) === JSON.stringify([["18px", "none"], ["16px", "none"], ["14px", "none"]]), `reply headings are 18/16/14px with no underline (${JSON.stringify(heads)})`);
  const contrast = await page.evaluate(() => {
    const rgb = (s) => s.match(/[\d.]+/g).slice(0, 4).map(Number);
    const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const blend = (fg, bg, a) => fg.slice(0, 3).map((c, i) => a * c + (1 - a) * bg[i]);
    const list = document.querySelector("#chat-container .chat-list");
    const probe = document.createElement("span"); probe.className = "ci-dim"; probe.textContent = "x"; list.appendChild(probe);
    const auto = document.createElement("div"); auto.className = "ci ci-auto"; auto.innerHTML = `<div class="ci-line ci-sys">x</div>`; list.appendChild(auto);
    const dim = rgb(getComputedStyle(probe).color), autoFg = rgb(getComputedStyle(auto.firstChild).color), op = Number(getComputedStyle(auto).opacity);
    probe.remove(); auto.remove();
    const bg = [13, 17, 23], bg2 = [22, 27, 34];
    return { dimBg: ratio(dim, bg), dimBg2: ratio(dim, bg2), op, autoBg: ratio(blend(autoFg, bg, op), bg), autoBg2: ratio(blend(autoFg, bg2, op), bg2) };
  });
  r.ok(contrast.dimBg >= 4.5 && contrast.dimBg2 >= 4.5, `secondary text ≥ 4.5:1 on #0d1117 and #161b22 (${contrast.dimBg.toFixed(2)} / ${contrast.dimBg2.toFixed(2)})`);
  r.ok(contrast.op === 0.75 && contrast.autoBg >= 4.5 && contrast.autoBg2 >= 4.5, `.ci-auto is opacity .75 and its text still ≥ 4.5:1 (${contrast.op}, ${contrast.autoBg.toFixed(2)} / ${contrast.autoBg2.toFixed(2)})`);

  // ── envelopes ──
  const envs = chat.locator(".ci-env");
  r.ok((await envs.count()) === 2, `the system-reminder and the hook prompt are envelope lines (${await envs.count()})`);
  const sr = envs.nth(0);
  r.ok(/^⟨⟩ system reminder · Remember the style guide\./.test((await sr.locator("summary").textContent()).trim()) && !(await sr.locator("pre").isVisible()), `…one dim line naming the kind, body hidden (${(await sr.locator("summary").textContent()).trim()})`);
  await sr.locator("summary").click();
  const srBody = await sr.locator("pre").textContent();
  r.ok(srBody.includes("Remember the style guide.") && srBody.includes("rule: no tabs") && !/[<>]/.test(srBody), `…a click shows the body without tags (${JSON.stringify(srBody)})`);
  r.ok(/user prompt submit hook · hook says hi/.test(await envs.nth(1).locator("summary").textContent()) && (await chat.locator(".ci-bubble", { hasText: "hook says hi" }).count()) === 0, "…a prompt that is wholly a hook envelope is a line, not a bubble");
  r.ok(!/<\/?(system-reminder|user-prompt-submit-hook|rule)>/.test(await chat.locator(".chat-list").textContent()), "no raw envelope tags anywhere in the list");

  // ── height clamp ──
  const longP = chat.locator(".ci-user", { hasText: "这是一段没有换行" });
  const lbox = await longP.locator(".ci-clamp-txt").evaluate((t) => ({ h: t.clientHeight, sh: t.scrollHeight, lh: parseFloat(getComputedStyle(t).lineHeight) })).catch(() => null);
  r.ok(lbox && lbox.sh > lbox.h + lbox.lh && Math.abs(lbox.h - 12 * lbox.lh) < lbox.lh && /Show all · 1,?280 chars|Show all · 1\.3k chars|Show all · .*chars/.test(await longP.locator(".ci-clamp-btn").textContent()), `a one-line 1280-char CJK prompt folds at 12 drawn lines (${JSON.stringify(lbox)}, ${await longP.locator(".ci-clamp-btn").textContent().catch(() => "no button")})`);
  const midP = chat.locator(".ci-user", { hasText: "短一点的说明文字" });
  r.ok((await midP.locator(".ci-clamped").count()) === 0 && (await midP.locator(".ci-clamp-btn").count()) === 0 && (await midP.locator("[data-unmeasured]").count()) === 0, "a 248-char prompt that fits is drawn whole with no button");

  // ── run 1: success-only diff, labels, grouped cards ──
  const grp1 = chat.locator('.ci-group[data-grp="t-desc"]');
  const g1 = (await grp1.textContent()).trim();
  r.ok(/\+3 −3/.test(g1) && /1 failed/.test(g1) && !/\+8|−8/.test(g1), `the run's "+N −M" counts only the edits that succeeded: +1 −1 and +2 −2, not the failed 5-line Edit (${g1})`);
  await page.screenshot({ path: join(screenshotDir(), "m42-standard.png") });
  await grp1.click();
  r.ok(await until(async () => chat.locator('[data-tool="t-desc"]').isVisible()), "a click opens run 1");
  const kid = await chat.locator('[data-tool="t-desc"]').evaluate((el) => { const s = getComputedStyle(el); return { cls: el.classList.contains("ci-grpkid"), ml: s.marginLeft, rail: s.borderLeftWidth, top: s.borderTopWidth, right: s.borderRightWidth }; });
  r.ok(kid.cls && kid.ml === "14px" && kid.rail === "2px" && kid.top === "0px" && kid.right === "0px", `…its cards hang under the row: 14px indent, 2px rail, no card border (${JSON.stringify(kid)})`);
  const railGap = await page.evaluate(() => { const q = (id) => document.querySelector(`#chat-container [data-tool="${id}"]`).getBoundingClientRect(); return q("t-ok").top - q("t-desc").bottom; });
  r.ok(Math.abs(railGap) < 1, `…the rail runs on from one message's card to the next (gap ${railGap})`);
  const descSum = chat.locator('[data-tool="t-desc"] .ci-tool-sum');
  r.ok((await descSum.textContent()) === "List the source files" && (await descSum.getAttribute("title")) === "ls -la src", `a Bash row shows its description, the command in the tooltip (${await descSum.textContent()} / ${await descSum.getAttribute("title")})`);
  await chat.locator('[data-tool="t-desc"] .ci-tool-hd').click();
  r.ok(await until(async () => (await chat.locator('[data-tool="t-desc"] .ci-cmdline').textContent().catch(() => "")) === "ls -la src"), "…and the command in the opened card");
  // timestamp vs caret: hover the message whose first block is the card
  const descMsg = chat.locator('.ci-assistant[data-id="a:m2"]');
  await descMsg.hover();
  await wait(300);
  const whenBox = await descMsg.locator(".ci-when").boundingBox(), carets = await descMsg.locator(".ci-tool-caret").evaluateAll((els) => els.map((e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; }));
  const caretBox = carets[carets.length - 1];
  r.ok(whenBox && carets.length === 2 && carets.every((c) => !overlap(whenBox, c)) && (await descMsg.locator(".ci-when").evaluate((e) => getComputedStyle(e).opacity)) === "1", `the hover timestamp is clear of the run row's and the card's caret (${JSON.stringify(whenBox)} vs ${JSON.stringify(caretBox)})`);
  await chat.locator('[data-tool="t-ok"] .ci-tool-hd').click();
  const rows = await chat.locator('[data-tool="t-ok"] .ci-diff').evaluate((pre) => { const d = pre.querySelector(".ci-l-del").getBoundingClientRect(), a = pre.querySelector(".ci-l-add").getBoundingClientRect(); return { step: a.top - d.top, h: d.height, lh: parseFloat(getComputedStyle(pre).lineHeight) }; });
  r.ok(Math.abs(rows.step - rows.lh) < 2 && Math.abs(rows.h - rows.lh) < 2, `diff rows are one line each, no blank line between (${JSON.stringify(rows)})`);
  await chat.locator('[data-tool="t-multi"] .ci-tool-hd').click();
  const multi = chat.locator('[data-tool="t-multi"] .ci-tool-body');
  const mtxt = await multi.textContent();
  r.ok((await multi.locator(".ci-diff").count()) === 2 && /edit 1 of 2/.test(mtxt) && /edit 2 of 2 · every occurrence/.test(mtxt) && !/[{}]|old_string/.test(mtxt), `MultiEdit shows a diff per edit, no JSON (${mtxt.slice(0, 120)})`);

  // ── run 2: plain Bash, multi-line Bash, Delete, pending Edit ──
  const grp2 = chat.locator('.ci-group[data-grp="t-plain"]');
  const g2 = (await grp2.textContent()).trim();
  r.ok(!/\+5|−5/.test(g2), `a pending Edit is left out of the run's line count (${g2})`);
  await grp2.click();
  await until(async () => chat.locator('[data-tool="t-plain"]').isVisible());
  for (const id of ["t-plain", "t-ml", "t-del", "t-delbad"]) await chat.locator(`[data-tool="${id}"] .ci-tool-hd`).click();
  r.ok((await chat.locator('[data-tool="t-plain"] .ci-tool-sum').textContent()) === "pwd" && (await chat.locator('[data-tool="t-plain"] .ci-cmdline').count()) === 0, "a Bash without a description shows the command, not repeated in the card");
  r.ok((await chat.locator('[data-tool="t-ml"] .ci-tool-sum').textContent()) === "cd src &&" && (await chat.locator('[data-tool="t-ml"] .ci-cmdline').textContent()) === "cd src &&\nls", "…a multi-line command's card shows all of it");
  r.ok(await until(async () => (await chat.locator('[data-tool="t-del"] .ci-deleted').textContent().catch(() => "")) === "file deleted"), "Delete with a successful result says \"file deleted\"");
  r.ok((await chat.locator('[data-tool="t-delbad"]').textContent()).includes("not deleted") && !(await chat.locator('[data-tool="t-delbad"]').textContent()).includes("file deleted"), "…a failed Delete says \"not deleted\"");

  // ── command output ──
  const green = chat.locator(".ci-out-inline", { hasText: "green line" });
  r.ok((await green.count()) === 1 && !/\u001b|\[1;32m|\]0;title/.test(await green.textContent()), `command output reaches the DOM without terminal escapes (${JSON.stringify(await green.textContent().catch(() => ""))})`);
  const lout = chat.locator("details.ci-out");
  const hd = (await lout.locator(".ci-out-hd").textContent()).trim(), tail = await lout.locator(".ci-out-tail").textContent();
  r.ok(/^… \+7 lines/.test(hd) && tail === "row 8\nrow 9\nrow 10" && (await lout.locator(".ci-out-tail").isVisible()) && !(await lout.locator("pre").isVisible()), `collapsed output shows its last 3 lines under "… +7 lines" (${hd} / ${JSON.stringify(tail)})`);
  await lout.locator("summary").click();
  r.ok(await until(async () => (await lout.locator("pre").isVisible()) && !(await lout.locator(".ci-out-tail").isVisible()) && /row 1\n/.test(await lout.locator("pre").textContent())), "…opened: all of it, the tail gone");

  // ── Copy ──
  await page.evaluate(() => { window.__copied = []; window.copyTextToClipboard = async (t) => { window.__copied.push(t); }; });
  await chat.locator(".ci-code-copy").first().click();
  r.ok(await until(async () => JSON.stringify(await page.evaluate(() => window.__copied)) === JSON.stringify(["const a = 1;"])), `Copy copies the code without the trailing newline (${JSON.stringify(await page.evaluate(() => window.__copied))})`);
  await page.screenshot({ path: join(screenshotDir(), "m42-open.png") });

  // ── the pill ──
  const scroll = chat.locator(".chat-scroll");
  await scroll.hover();
  await page.mouse.wheel(0, -2000);
  await until(async () => chat.locator(".chat-jump").isVisible());
  appendFileSync(transcript, user("新问题") + asst("m10", { type: "text", text: "新回答。" }, { stop_reason: "end_turn" }));
  r.ok(await until(async () => /↓ \d+ new/.test(await chat.locator(".chat-jump").textContent())), "scrolled up, a new exchange counts on the pill");
  const jb = await chat.locator(".chat-jump").boundingBox(), sb = await chat.locator(".chat-send").boundingBox(), vb = await scroll.boundingBox();
  const jc = jb.x + jb.width / 2, vc = vb.x + vb.width / 2;
  r.ok(!overlap(jb, sb) && Math.abs(jc - vc) < 2 && jb.y + jb.height <= vb.y + vb.height, `the pill is centred over the scroll area and clear of the send button (pill ${JSON.stringify(jb)}, send ${JSON.stringify(sb)}, centre Δ ${(jc - vc).toFixed(1)})`);
  await page.screenshot({ path: join(screenshotDir(), "m42-pill.png") });

  // ══ batch 2: what to hide ══
  await chat.locator(".chat-jump").click();
  await until(async () => !(await chat.locator(".chat-jump").isVisible()));
  const sys = (o) => rec({ type: "system", ...o });
  const f2 = join(ws, "src", "app.js");
  // Turn A: finished, 2m 14s, a command + two edits (one failed) before the final reply.
  appendFileSync(transcript,
    user("请修复登录") +
    asst("a1", { type: "thinking", thinking: "先看看。" }) +
    asst("a1", { type: "tool_use", id: "t-a1", name: "Bash", input: { command: "grep -n login src" } }) + result("t-a1", "src/app.js:1") +
    asst("a2", { type: "tool_use", id: "t-a2", name: "Edit", input: { file_path: f2, old_string: "one", new_string: "uno" } }) + result("t-a2", "ok") +
    asst("a3", { type: "tool_use", id: "t-a3", name: "Edit", input: { file_path: join(ws, "src", "b.js"), old_string: "zzz", new_string: "y" } }) + result("t-a3", "not found", true) +
    asst("a4", { type: "text", text: "修好了。" }, { stop_reason: "end_turn" }) +
    sys({ subtype: "turn_duration", durationMs: 134000 }));
  const foldA = chat.locator(".chat-turnfold").first();
  r.ok(await until(async () => (await chat.locator(".chat-turnfold").count()) === 1 && (await chat.locator(".ci-md", { hasText: "修好了" }).isVisible())), `a finished turn folds into one row (${await chat.locator(".chat-turnfold").count()} rows)`);
  const rowA = (await foldA.textContent()).trim();
  r.ok(/^✓?✗?Worked for 2m 14s · Ran a command, edited 2 files/.test(rowA) && /\+1 −1/.test(rowA) && /· 1 failed/.test(rowA), `…"Worked for 2m 14s · Ran a command, edited 2 files · +1 −1 · 1 failed" (${rowA})`);
  r.ok(!(await chat.locator('.ci-group[data-grp="t-a1"]').isVisible()) && !(await chat.locator(".ci-think", { hasText: "Thinking" }).last().isVisible()) && (await chat.locator(".ci-bubble", { hasText: "请修复登录" }).isVisible()) && (await chat.locator(".ci-md", { hasText: "修好了" }).isVisible()), "…the work is hidden, the prompt and the final reply stay");
  // The row stays where the reader clicked it; opening shows the work below it.
  const yBefore = (await foldA.boundingBox()).y;
  await foldA.click();
  r.ok(await until(async () => chat.locator('.ci-group[data-grp="t-a1"]').isVisible()), "a click opens the turn's work");
  const yAfter = (await foldA.boundingBox()).y;
  r.ok(Math.abs(yAfter - yBefore) < 2 || (await scroll.evaluate((s) => s.scrollHeight - s.scrollTop - s.clientHeight < 48)), `…the reader's place holds (row at ${yBefore.toFixed(0)} → ${yAfter.toFixed(0)})`);
  // Error turn, plan turn and a turn with no end recorded: none folds.
  appendFileSync(transcript,
    user("再试一次") +
    asst("e1", { type: "tool_use", id: "t-e1", name: "Bash", input: { command: "make" } }) + result("t-e1", "ok") +
    rec({ type: "assistant", isApiErrorMessage: true, message: { id: "e2", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "API Error: overloaded" }], stop_reason: "end_turn" } }) +
    sys({ subtype: "turn_duration", durationMs: 5000 }) +
    user("先出个计划") +
    asst("p1", { type: "tool_use", id: "t-p1", name: "Read", input: { file_path: f2 } }) + result("t-p1", "one") +
    asst("p2", { type: "tool_use", id: "t-plan", name: "ExitPlanMode", input: { plan: "## 计划\n\n1. 改 A\n2. 改 B\n\n```sh\n! npm test\n```" } }) + result("t-plan", "User has approved your plan.") +
    asst("p3", { type: "text", text: "开始改。" }, { stop_reason: "end_turn" }) +
    sys({ subtype: "turn_duration", durationMs: 4000 }) +
    user("列个清单") +
    asst("d1", { type: "tool_use", id: "t-todo", name: "TodoWrite", input: { todos: [{ content: "读代码", status: "completed", activeForm: "读代码中" }, { content: "改代码", status: "in_progress", activeForm: "正在改代码" }, { content: "跑测试", status: "pending", activeForm: "跑测试中" }] } }) + result("t-todo", "Todos have been modified successfully.") +
    asst("d2", { type: "tool_use", id: "t-ask", name: "AskUserQuestion", input: { questions: [{ question: "用哪个库？", header: "库", multiSelect: false, options: [{ label: "marked", description: "轻" }, { label: "markdown-it", description: "全" }] }] } }) +
    result("t-ask", 'User has answered your questions: "用哪个库？"="markdown-it". You can now continue with the user\'s answers in mind.') +
    asst("d3", { type: "text", text: "用 markdown-it。" }));
  r.ok(await until(async () => chat.locator(".ci-md", { hasText: "用 markdown-it" }).isVisible()), "the later turns arrive");
  r.ok((await chat.locator('[data-tool="t-e1"]').isVisible()) && (await chat.locator(".chat-turnfold").count()) === 1, "a turn that ended in an API error is not folded");
  r.ok(await chat.locator('[data-tool="t-p1"]').isVisible(), "a turn with a plan is not folded");
  r.ok(await chat.locator('[data-tool="t-todo"]').isVisible(), "a turn with no end recorded (still running) is not folded");
  // Plan card
  const plan = chat.locator('[data-tool="t-plan"]');
  r.ok((await plan.evaluate((n) => n.classList.contains("ci-plan") && n.classList.contains("open"))) && (await plan.locator(".ci-plan-body h2").textContent()) === "计划" && (await plan.locator(".ci-plan-body li").count()) === 2 && (await plan.locator(".ci-code .ci-code-copy").count()) === 1 && (await plan.locator(".ci-code-run").count()) === 0 && /Plan\s*approved/.test(await plan.locator(".ci-tool-hd").textContent()), `ExitPlanMode is an open plan card rendered as markdown, its "! npm test" block Copy only — no ▷ Run (${(await plan.locator(".ci-tool-hd").textContent()).trim()})`);
  // Question card
  const ask = chat.locator('[data-tool="t-ask"]');
  const picked = await ask.locator(".ci-q-opts li.picked").allTextContents();
  r.ok((await ask.evaluate((n) => n.classList.contains("open"))) && (await ask.locator(".ci-q-text").textContent()) === "用哪个库？" && (await ask.locator(".ci-q-opts li").count()) === 2 && picked.length === 1 && /markdown-it/.test(picked[0]) && (await ask.locator(".ci-tool-res").count()) === 0, `AskUserQuestion is an open question card with its options and the answer marked (${JSON.stringify(picked)})`);
  // Todo card + strip
  const todo = chat.locator('[data-tool="t-todo"]');
  r.ok(/Todos\s*1 of 3 done/.test(await todo.locator(".ci-tool-hd").textContent()), `TodoWrite's card header counts what is done (${(await todo.locator(".ci-tool-hd").textContent()).trim()})`);
  await todo.locator(".ci-tool-hd").click();
  const lis = await todo.locator(".ci-todo li").evaluateAll((els) => els.map((e) => `${e.className}:${e.textContent}`));
  r.ok(JSON.stringify(lis) === JSON.stringify(["ci-todo-completed:☑读代码", "ci-todo-in_progress:◐正在改代码", "ci-todo-pending:☐跑测试"]), `…a checklist of pending / in progress / done (${JSON.stringify(lis)})`);
  const strip = chat.locator(".chat-todos");
  r.ok(await until(async () => (await strip.isVisible()) && /Todos\s*1 of 3 done\s*◐ 正在改代码/.test(await strip.textContent()) && (await strip.locator(".ci-todo").count()) === 0), `an unfinished list is pinned above the composer, one line (${(await strip.textContent()).trim()})`);
  const stripBox = await strip.boundingBox(), compBox = await chat.locator(".chat-composer").boundingBox();
  r.ok(stripBox.y + stripBox.height <= compBox.y + 1, "…above the composer, not over it");
  await strip.locator(".chat-todos-hd").click();
  r.ok(await until(async () => (await strip.locator(".ci-todo li").count()) === 3), `…a click shows the whole list (strip ${await strip.isVisible() ? "shown" : "hidden"}: ${(await strip.textContent()).trim()})`);
  await page.screenshot({ path: join(screenshotDir(), "m42-cards.png") });
  // The hand-opened fold A holds across polls and a new turn; a density switch resets it.
  await wait(2500);
  r.ok(await chat.locator('.ci-group[data-grp="t-a1"]').isVisible(), "the hand-opened turn stays open across polls");
  await chat.locator('.chat-dens[data-d="verbose"]').click();
  r.ok(await until(async () => (await chat.locator(".chat-turnfold").count()) === 0 && (await chat.locator('[data-tool="t-a2"]').isVisible())), "Verbose folds no turn");
  await chat.locator('.chat-dens[data-d="standard"]').click();
  r.ok(await until(async () => (await chat.locator(".chat-turnfold").count()) === 1 && !(await chat.locator('.ci-group[data-grp="t-a1"]').isVisible())), "a density switch resets the hand choice: back in Standard the turn is folded");
  // Finishing the list hides the strip; the running turn ends and folds.
  appendFileSync(transcript,
    asst("d4", { type: "tool_use", id: "t-todo2", name: "TodoWrite", input: { todos: [{ content: "读代码", status: "completed" }, { content: "改代码", status: "completed" }, { content: "跑测试", status: "completed" }] } }) + result("t-todo2", "ok") +
    asst("d5", { type: "text", text: "全部完成。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 61000 }));
  r.ok(await until(async () => !(await strip.isVisible())), "a list with every item done is not pinned");
  await wait(2500);
  r.ok((await chat.locator(".chat-turnfold").count()) === 1 && (await chat.locator('[data-tool="t-todo"]').isVisible()) && (await chat.locator('[data-tool="t-ask"]').isVisible()), `a turn with an answered question stays unfolded once it ends (${await chat.locator(".chat-turnfold").count()} rows)`);

  // ── sticky prompt + Alt+↑/↓ ──
  await foldA.click();
  await until(async () => chat.locator('.ci-group[data-grp="t-a1"]').isVisible());
  await chat.locator('.ci-group[data-grp="t-a1"]').click();
  await until(async () => chat.locator('[data-tool="t-a2"]').isVisible());
  const railGap2 = await page.evaluate(() => { const q = (id) => document.querySelector(`#chat-container [data-tool="${id}"]`).getBoundingClientRect(); return q("t-a2").top - q("t-a1").bottom; });
  r.ok(Math.abs(railGap2) < 1, `…the rail runs on after a message that starts with Thinking (gap ${railGap2})`);
  const promptA = chat.locator(".ci-user", { hasText: "请修复登录" });
  await scroll.hover();
  await page.mouse.wheel(0, -50);
  await wait(600); // the wheel's smooth scroll ends before the jump below
  await scroll.evaluate((s, sel) => { const p = [...s.querySelectorAll(".ci-user")].find((n) => n.textContent.includes(sel)); s.scrollTop += p.getBoundingClientRect().bottom - s.getBoundingClientRect().top + 10; }, "请修复登录");
  const sticky = chat.locator(".chat-sticky");
  r.ok(await until(async () => (await sticky.isVisible()) && (await sticky.textContent()) === "请修复登录"), `the prompt above the view sticks at the top while its reply is read (${await sticky.textContent().catch(() => "")})`);
  const stBox = await sticky.boundingBox(), scBox = await scroll.boundingBox();
  r.ok(Math.abs(stBox.y - scBox.y) < 2 && stBox.height < 40 && (await sticky.locator(".chat-sticky-txt").evaluate((e) => getComputedStyle(e).whiteSpace)) === "nowrap", `…one line at the top of the scroll area (${JSON.stringify(stBox)})`);
  await page.screenshot({ path: join(screenshotDir(), "m42-sticky.png") });
  await sticky.click();
  r.ok(await until(async () => { const pb = await promptA.boundingBox(); return pb && Math.abs(pb.y - scBox.y - 8) < 3; }), "a click scrolls to the prompt");
  const topPrompt = () => scroll.evaluate((s) => { const t = s.getBoundingClientRect().top; const ps = [...s.querySelectorAll(".chat-list > .ci-user:not(.ci-env)")].filter((n) => n.offsetParent); let best = null; for (const p of ps) { const d = Math.abs(p.getBoundingClientRect().top - t - 8); if (!best || d < best.d) best = { d, txt: (p.querySelector(".ci-bubble") || p).textContent.slice(0, 10) }; } return best && best.d < 3 ? best.txt : null; });
  await chat.locator(".chat-input").focus();
  await page.keyboard.press("Alt+ArrowDown");
  r.ok(await until(async () => (await topPrompt()) === "再试一次"), `Alt+↓ jumps to the next prompt (${await topPrompt()})`);
  await page.keyboard.press("Alt+ArrowUp");
  r.ok(await until(async () => (await topPrompt()) === "请修复登录"), `Alt+↑ jumps back (${await topPrompt()})`);

  // ── New divider ──
  const sTop = await scroll.evaluate((s) => s.scrollTop);
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
  appendFileSync(transcript, user("离开时的问题") + asst("n1", { type: "text", text: "离开时的回答。" }, { stop_reason: "end_turn" }));
  r.ok(await until(async () => (await chat.locator(".chat-new").count()) === 1), "an item that arrived while the chat was not looked at gets a \"New\" divider");
  const nextOf = await chat.locator(".chat-new").evaluate((d) => d.nextElementSibling && (d.nextElementSibling.querySelector(".ci-bubble") || d.nextElementSibling).textContent);
  r.ok(nextOf === "离开时的问题" && (await chat.locator(".chat-new").textContent()) === "New", `…right above the first such item (${nextOf})`);
  r.ok(Math.abs((await scroll.evaluate((s) => s.scrollTop)) - sTop) < 2, "…and the view did not move");
  await page.evaluate(() => { delete document.hidden; });
  await scroll.hover();
  await page.mouse.wheel(0, 100000);
  r.ok(await until(async () => (await chat.locator(".chat-new").count()) === 0), "the divider clears once the reader reaches the bottom");

  // ══ batch 3: what never folds, prose that stays, a paused reader ══
  const rowsOf = () => chat.locator(".chat-turnfold").allTextContents().then((a) => a.map((t) => t.trim()));
  const folded = (sel) => (typeof sel === "string" ? chat.locator(sel) : sel).evaluate((n) => !!n.closest(".ci-tfolded"));
  // An abort (Pi / codex shape: the reply "Aborted", stopReason aborted) and
  // claude's interrupted line keep their turn open.
  appendFileSync(transcript,
    user("停下") +
    asst("ab1", { type: "tool_use", id: "t-ab", name: "Bash", input: { command: "sleep 100" } }) + result("t-ab", "") +
    asst("ab2", { type: "text", text: "Aborted" }, { stop_reason: "aborted" }) +
    user("跑一下") +
    asst("i1", { type: "tool_use", id: "t-i1", name: "Bash", input: { command: "make all" } }) + result("t-i1", "ok") +
    asst("i2", { type: "text", text: "我先说明一下。" }) +
    user("[Request interrupted by user]") +
    asst("i3", { type: "text", text: "好的，停了。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 9000 }) +
    user("继续") + asst("i4", { type: "text", text: "继续中。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 1000 }));
  r.ok(await until(async () => chat.locator(".ci-md", { hasText: "继续中" }).isVisible()), "the abort and interrupt turns arrive");
  r.ok(!(await folded('[data-tool="t-ab"]')) && (await chat.locator('[data-tool="t-ab"]').isVisible()), "a turn that ended \"Aborted\" (stopReason aborted) is not folded");
  r.ok(!(await folded('[data-tool="t-i1"]')) && (await chat.locator('[data-tool="t-i1"]').isVisible()), "a turn with claude's \"[Request interrupted by user]\" line is not folded");
  // Prose that matters stays: a long structured report splits the work in two rows.
  const REPORT = "## 结果\n\n" + "这次改动把登录流程拆成了三个步骤，每一步都有自己的错误处理和重试。".repeat(5) + "\n\n- 第一步：读取配置\n- 第二步：校验令牌";
  appendFileSync(transcript,
    user("写报告") +
    asst("r1", { type: "tool_use", id: "t-r1", name: "Bash", input: { command: "git log" } }) + result("t-r1", "ok") +
    asst("r2", { type: "text", text: "先看一下。" }) +
    asst("r3", { type: "tool_use", id: "t-r2", name: "Bash", input: { command: "git diff" } }) + result("t-r2", "ok") +
    asst("r4", { type: "text", text: REPORT }) +
    asst("r5", { type: "tool_use", id: "t-r3", name: "Bash", input: { command: "npm test" } }) + result("t-r3", "ok") +
    asst("r6", { type: "text", text: "报告在上面。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 50000 }));
  r.ok(await until(async () => chat.locator(".ci-md", { hasText: "报告在上面" }).isVisible()), "the report turn arrives");
  const rows3 = await rowsOf();
  r.ok(rows3.some((t) => /^✓Worked for 50s · Ran 2 commands▸$/.test(t)) && rows3.some((t) => /^✓Ran a command▸$/.test(t)), `the work around a long report folds as two rows (${JSON.stringify(rows3)})`);
  r.ok((await chat.locator(".ci-md", { hasText: "第一步：读取配置" }).isVisible()) && (await folded(chat.locator(".ci-md", { hasText: "先看一下" }))), "…the report stays visible, a short interim line folds");
  r.ok(!(await chat.locator(".ci-turn-txt", { hasText: "turn · 50s" }).isVisible()), "…the fold row carries the duration: no \"turn · 50s\" line");
  // A paused reader inside a turn: it does not fold under them when it ends.
  appendFileSync(transcript,
    user("长任务") +
    asst("q1", { type: "tool_use", id: "t-q1", name: "Bash", input: { command: "make one" } }) + result("t-q1", "ok") +
    asst("q2", { type: "text", text: ("中途说明，这里写了很多内容。".repeat(6) + "\n\n").repeat(14) }) +
    asst("q3", { type: "tool_use", id: "t-q2", name: "Bash", input: { command: "make two" } }) + result("t-q2", "ok"));
  r.ok(await until(async () => chat.locator('[data-tool="t-q2"]').isVisible()), "the long task is running");
  await scroll.hover();
  await page.mouse.wheel(0, -50);
  await wait(600);
  // The top of the view inside the running turn (the reader's anchor is there).
  await scroll.evaluate((s) => { const n = s.querySelector('[data-tool="t-q1"]'); s.scrollTop += n.getBoundingClientRect().top - s.getBoundingClientRect().top + 4; });
  r.ok(await until(async () => chat.locator(".chat-jump").isVisible()), "the reader scrolls up into the running turn");
  await wait(300);
  const nRows = (await rowsOf()).length;
  appendFileSync(transcript, asst("q4", { type: "text", text: "做完了。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 40000 }));
  r.ok(await until(async () => (await chat.locator(".ci-md", { hasText: "做完了" }).count()) === 1), "the long task ends while the reader is scrolled up");
  await wait(1500);
  r.ok(!(await folded('[data-tool="t-q1"]')) && !(await folded('[data-tool="t-q2"]')), `…its work is not folded under the reader (rows ${nRows} → ${(await rowsOf()).length})`);
  const jumpTxt = (await chat.locator(".chat-jump").textContent()).trim();
  r.ok(jumpTxt === "↓ 1 new", `…the pill counts what is on show (${jumpTxt})`);
  // Folded arrivals are not counted on the pill.
  appendFileSync(transcript,
    user("再来") +
    asst("w1", { type: "tool_use", id: "t-w1", name: "Bash", input: { command: "ls" } }) + result("t-w1", "ok") +
    asst("w2", { type: "text", text: "好了。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 2000 }));
  r.ok(await until(async () => (await chat.locator(".ci-md", { hasText: /^\s*好了。\s*$/ }).count()) === 1 && (await folded('[data-tool="t-w1"]'))), `a turn that arrives whole while scrolled up folds (${await chat.locator(".ci-md", { hasText: /^\s*好了。\s*$/ }).count()} replies, rows ${JSON.stringify(await rowsOf())}, ${await chat.locator('[data-tool="t-w1"]').evaluate((n) => n.closest(".ci")?.className + "|" + n.className)})`);
  const jumpTxt2 = (await chat.locator(".chat-jump").textContent()).trim();
  r.ok(jumpTxt2 === "↓ 3 new", `…and only its prompt and reply count on the pill (${jumpTxt2})`);
  await chat.locator(".chat-jump").click();
  await until(async () => !(await chat.locator(".chat-jump").isVisible()));
  // A "New" divider whose first new item is folded sits above the fold row.
  appendFileSync(transcript, user("后台任务") + asst("h1", { type: "text", text: "开始。" }));
  await until(async () => chat.locator(".ci-md", { hasText: "开始。" }).isVisible());
  await page.evaluate(() => Object.defineProperty(document, "hidden", { configurable: true, get: () => true }));
  appendFileSync(transcript,
    asst("h2", { type: "tool_use", id: "t-h1", name: "Bash", input: { command: "make bg" } }) + result("t-h1", "ok") +
    asst("h3", { type: "text", text: "后台完成。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 3000 }));
  r.ok(await until(async () => (await chat.locator(".chat-new").count()) === 1 && (await folded('[data-tool="t-h1"]'))), "a turn finished while away folds and gets a \"New\" divider");
  const divNext = await chat.locator(".chat-new").evaluate((d) => d.nextElementSibling && d.nextElementSibling.className);
  r.ok(/chat-turnfold/.test(divNext || ""), `…above the fold row hiding its first new item (${divNext})`);
  await page.evaluate(() => { delete document.hidden; });
  await scroll.hover();
  await page.mouse.wheel(0, 100000);
  await until(async () => (await chat.locator(".chat-new").count()) === 0);
  // The todo strip: not while the list's own card is the last thing on screen
  // right above it; once that turn ended with the pane at rest, not at all.
  appendFileSync(transcript, user("新清单") +
    asst("k1", { type: "tool_use", id: "t-k1", name: "TodoWrite", input: { todos: [{ content: "第一项", status: "in_progress", activeForm: "做第一项" }, { content: "第二项", status: "pending" }] } }) + result("t-k1", "ok"));
  r.ok(await until(async () => chat.locator('[data-tool="t-k1"]').isVisible()), "a new unfinished list arrives as the last item");
  await wait(1500);
  r.ok(!(await strip.isVisible()), "…its card is right above the composer: no strip repeating it");
  appendFileSync(transcript, asst("k2", { type: "text", text: "第一项".repeat(10) + "\n\n" + "说明。".repeat(40) + "\n\n" + "继续写。".repeat(40) }));
  r.ok(await until(async () => strip.isVisible()), "…text below the card brings the strip back");
  appendFileSync(transcript, asst("k3", { type: "text", text: "先停在这里。" }, { stop_reason: "end_turn" }) + sys({ subtype: "turn_duration", durationMs: 2000 }));
  r.ok(await until(async () => !(await strip.isVisible())), "…the turn ended with the pane at rest: the unfinished list is not pinned");
  await page.screenshot({ path: join(screenshotDir(), "m42-folded.png") });
  // A 600-px-high window holds the todo strip, two outbox rows, a permission
  // card and the composer at once. The blocked state, the dialog and the outbox
  // are stubbed on the sessions poll (M34 / M33 prove them live).
  appendFileSync(transcript, user("最后一轮") +
    asst("z1", { type: "tool_use", id: "t-z1", name: "TodoWrite", input: { todos: [{ content: "收尾", status: "in_progress", activeForm: "正在收尾" }, { content: "提交", status: "pending" }] } }) + result("t-z1", "ok") +
    asst("z2", { type: "text", text: "接下来要运行一个命令。".repeat(20) }));
  const OUTBOX = [{ id: "ob-1", text: "然后把日志也发我", at: now(), state: "queued", chars: 8 }, { id: "ob-2", text: "还有截图", at: now(), state: "queued", chars: 4 }];
  await page.route(/\/api\/sessions(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch(), body = await res.json();
    const at = new Date().toISOString();
    for (const a of body) if (a.id === "alpha") {
      a.state = "blocked"; a.blockReason = "Needs input";
      a.dialog = { kind: "permission", title: "Bash command", question: "Do you want to proceed?", sections: [{ code: true, text: "npm run build" }], options: [{ n: 1, label: "Yes", selected: true }, { n: 2, label: "Yes, and don't ask again for npm run build", detail: "in this project" }, { n: 3, label: "No" }], hints: ["Esc to cancel"], numbered: true, cancel: true, amend: true, key: "abcd1234", at };
      a.outbox = OUTBOX;
    }
    await route.fulfill({ response: res, json: body });
  });
  await page.route(/\/api\/sessions\/alpha\/outbox$/, (route) => route.request().method() === "GET" ? route.fulfill({ json: { outbox: OUTBOX } }) : route.continue());
  await page.setViewportSize({ width: 1280, height: 600 });
  const dlg = chat.locator(".chat-dialog"), obRows = chat.locator(".chat-outbox .ob-row");
  r.ok(await until(async () => (await dlg.isVisible()) && (await obRows.count()) >= 2 && (await strip.isVisible()), 15000), `600 px high: the strip, the outbox rows and the permission card are drawn (${await dlg.isVisible()}, ${await obRows.count()}, ${await strip.isVisible()})`);
  const boxes = { strip: await strip.boundingBox(), outbox: await chat.locator(".chat-outbox").boundingBox(), dialog: await dlg.boundingBox(), composer: await chat.locator(".chat-input").boundingBox(), send: await chat.locator(".chat-send").boundingBox(), scroll: await scroll.boundingBox() };
  const inView = Object.values(boxes).every((b) => b && b.y >= 0 && b.y + b.height <= 600 + 0.5);
  r.ok(inView && boxes.scroll.height >= 60, `…all inside the window, the conversation keeps ≥ 60 px (${JSON.stringify(Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, b && [Math.round(b.y), Math.round(b.height)]])))})`);
  await page.screenshot({ path: join(screenshotDir(), "m42-600.png") });
  await page.unroute(/\/api\/sessions(\?.*)?$/);
  await page.unroute(/\/api\/sessions\/alpha\/outbox$/);
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.fail(`threw: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  env.stop();
  rmSync(CONFIG, { recursive: true, force: true });
}
process.exit(r.finish() ? 0 : 1);
