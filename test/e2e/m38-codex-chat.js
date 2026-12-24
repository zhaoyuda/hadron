/**
 * Module M38 — the chat view of a codex agent.
 *
 * A codex agent's conversation is its rollout (CODEX_HOME/sessions/…/
 * rollout-<ts>-<id>.jsonl), read through conversation.js's codex dialect
 * (test-codex-state.js has the record mapping). What this proves in a real
 * browser, from the synthetic fixture test/unit/fixtures/codex/rollout-chat.jsonl
 * (a TUI session opened from codex's home screen: originator codex-tui,
 * source "vscode") seeded under a relocated CODEX_HOME:
 *   - the Chat tab paints the prompt (Chinese verbatim), the replies, the turn
 *     durations and the usage-limit error turn
 *   - Verbose opens the cards: a command (Bash, ✗ + exit code when it failed),
 *     an update as an Edit whose hunk-only unified diff is coloured +/−, an
 *     add as Write, a delete as "file deleted"
 *   - the bar shows codex's model and effort from the last turn_context, the
 *     pickers are off with a reason naming codex's terminal, and the menu
 *     offers no claude /model rows
 *   - the turn that changed files ends with a files card: README.md edited
 *     +1 −1, NOTES.md created, old.txt deleted (not a link: it is gone)
 *   - a codex agent with no rollout yet says so
 *
 * Run: node test/e2e/m38-codex-chat.js
 */
import { chromium } from "playwright";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { bootWorkspace, authHeaders, reporter } from "./harness.js";

const r = reporter("M38 Codex chat");
const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, "..", "unit", "fixtures", "codex", "rollout-chat.jsonl");
const SID = "00000000-0000-7000-8000-00000000c0de";
const SID2 = "00000000-0000-7000-8000-0000000000e2";
const CODEX = mkdtempSync(join(tmpdir(), "hadron-m38-codex-"));
process.env.CODEX_HOME = CODEX; // the harness spreads process.env into the server's
const now = () => new Date().toISOString();

const env = await bootWorkspace({
  name: "m38",
  landing: "chat",
  seed(ws) {
    const day = join(CODEX, "sessions", "2026", "12", "06");
    mkdirSync(day, { recursive: true });
    // The fixture's folder is /work/demo: it becomes the workspace, so the
    // rollout belongs to the agent's cwd.
    writeFileSync(join(day, `rollout-2026-12-06T10-00-00-${SID}.jsonl`), readFileSync(FX, "utf8").replaceAll("/work/demo", ws));
    const dir = join(ws, ".hadron", "agents");
    mkdirSync(dir, { recursive: true });
    const rec = (id, sid) => ({
      id, name: id[0].toUpperCase() + id.slice(1), group: "Workers", cwd: ws, backend: "codex", launchCommand: "codex",
      // A manual id with a clean-exit tombstone: pinned, never auto-resumed.
      runtime: { desiredRuntime: "codex", observedRuntime: "shell", cleanExitAt: now(), sessionId: sid, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() },
    });
    writeFileSync(join(dir, "cx.json"), JSON.stringify(rec("cx", SID), null, 2));
    writeFileSync(join(dir, "fresh.json"), JSON.stringify(rec("fresh", SID2), null, 2));
  },
});
let browser;
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, timeout = 12000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (await fn()) return true; await wait(250); }
  return fn();
}

try {
  const wire = await (await fetch(`${env.baseUrl}/api/sessions/cx/conversation`, { headers: authHeaders(env.token) })).json();
  r.ok(Array.isArray(wire.items) && wire.items.length >= 15 && wire.model === "gpt-6.1-sol" && wire.effort === "high", `GET /conversation reads the rollout (${wire.items?.length} items, ${wire.model} ${wire.effort})`);
  r.ok(!JSON.stringify(wire).includes(SID), "…and carries no session id");

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator(`.dk[data-sid="cx"]`).first().click();
  const chat = page.locator("#chat-container");
  r.ok(await until(async () => (await chat.locator(".ci-user").count()) >= 2), `the Chat tab paints codex's conversation (${await chat.locator(".ci").count()} items)`);
  r.ok((await chat.locator(".ci-user .ci-bubble").first().textContent()).includes("把 README 的标题改一下"), "the prompt is a bubble with the Chinese text verbatim");
  r.ok(await chat.locator(".ci-md", { hasText: "Demo project" }).count() >= 1, "the final reply's markdown is rendered");
  r.ok(await chat.locator(".ci-assistant.error, .ci-error", { hasText: /usage limit/ }).count() >= 1 || await chat.locator(".ci", { hasText: /usage limit/ }).count() >= 1, "the turn that ended in a usage-limit error shows it");

  const files = chat.locator(".ci-turn .ci-files");
  r.ok(await until(async () => (await files.count()) === 1), "the turn that changed files ends with a files card");
  const fr = async () => (await files.locator(".ci-files-row").allTextContents()).map((t) => t.replace(/\s+/g, " ").trim());
  const frs = await fr();
  r.ok(frs.length === 3 && /^edited\s*README\.md\s*\+1 −1$/.test(frs[0]) && /^created\s*NOTES\.md\s*\+2 −0$/.test(frs[1]) && /^deleted\s*old\.txt$/.test(frs[2]), `…README.md edited +1 −1, NOTES.md created, old.txt deleted (${frs.join(" | ")})`);
  r.ok((await files.locator(".ci-files-path.ci-link").count()) === 2, "…the deleted file is not a link");
  await wait(1500); // the git probe answers
  r.ok(await files.locator(".ci-files-changes").isHidden(), "…no \"⎇ Changes\" link: the folder is not a git repo");

  await chat.locator('.chat-dens[data-d="verbose"]').click();
  r.ok(await until(async () => (await chat.locator(".ci-group").count()) === 0 && (await chat.locator(".ci-tool.open").count()) >= 8), `Verbose opens every card (${await chat.locator(".ci-tool.open").count()})`);
  const card = (name, has) => chat.locator(".ci-tool", { has: page.locator(".ci-tool-name", { hasText: new RegExp(`^${name}$`) }), ...(has ? { hasText: has } : {}) });
  const edit = card("Edit");
  r.ok((await edit.count()) === 1 && (await edit.locator(".ci-diff .ci-l-add").first().textContent()).includes("# Demo project") && (await edit.locator(".ci-diff .ci-l-del").first().textContent()).includes("# Demo"), "an update is an Edit card with the diff coloured + / −");
  r.ok((await card("Write").count()) === 1 && /file deleted/.test(await card("Delete").textContent()), "an add is a Write card, a delete says the file was deleted");
  const failed = card("Bash", "nope");
  r.ok((await failed.locator(".ci-tool-st").textContent()) === "✗" && /exit 2/.test(await failed.textContent()), "a failed command is ✗ with its exit code");

  const pickM = chat.locator(".chat-pick-model"), pickE = chat.locator(".chat-pick-effort");
  r.ok(await until(async () => /gpt-6\.1-sol/.test(await pickM.textContent()) && /High/.test(await pickE.textContent())), `the bar shows codex's model and effort (${await pickM.textContent()} / ${await pickE.textContent()})`);
  r.ok(await pickM.evaluate((b) => b.classList.contains("chat-pick-off") && /Switch codex's model .* in its terminal/.test(b.title)), "…the pickers are off, the reason says to switch in codex's terminal");
  await pickM.click();
  const menu = chat.locator(".chat-menu");
  r.ok(await until(async () => (await menu.isVisible()) && /Switch codex's model .* in its terminal/.test(await menu.textContent())) && (await menu.locator(".chat-menu-row").count()) === 0, "…the menu offers no claude /model rows");
  r.ok((await chat.locator(".chat-input").getAttribute("placeholder")).startsWith("Message codex"), "the composer names codex");

  await page.locator(`.dk[data-sid="fresh"]`).first().click();
  r.ok(await until(async () => /codex's session is found after its first turn|waiting for codex's first turn/.test(await chat.locator(".chat-empty").textContent().catch(() => ""))), `a codex agent with no rollout yet says so (${await chat.locator(".chat-empty").textContent().catch(() => "")})`);
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.fail(`threw: ${e.stack || e}`);
} finally {
  try { await browser?.close(); } catch {}
  await env.stop();
}
if (!r.finish()) process.exitCode = 1;
