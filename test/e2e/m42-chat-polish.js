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
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.fail(`threw: ${e.stack || e}`);
} finally {
  if (browser) await browser.close();
  env.stop();
  rmSync(CONFIG, { recursive: true, force: true });
}
process.exit(r.finish() ? 0 : 1);
