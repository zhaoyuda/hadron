/**
 * Module M40 — a usage-limit block in the chat view (the client half; the
 * server half — when the queue goes out, the `usageLimit` / `handoffTo` wire —
 * is test-outbox.js 0 + 2g at the real tmux boundary).
 *
 * The agent is M38's codex agent (a conversation to draw); the sessions poll is
 * rewritten in the page (page.route) to say what the server says for a claude
 * agent blocked on its usage limit: state blocked, blockReason "Usage limit",
 * usageLimit {resetsAt, sendAt, retry?, gaveUp? + stopReason, holdReason?}, handoffTo, two
 * queued outbox entries. What this proves:
 *   - the HEAD queued row reads "Send when the limit resets · HH:MM" (local time
 *     of resetsAt; "Fri HH:MM" when the reset is not today), "Send now" still
 *     offered; the row after it says it follows the first; retry → "Still on the
 *     limit · trying once more at …", gaveUp → "Not sent after the limit reset —
 *     <stopReason>. Still queued: it goes when claude is back at its prompt, or use Send now / Edit / ×", holdReason → "Limit reset · waiting for claude's prompt — <why>";
 *     resetsAt null → "Waiting for the usage limit — reset time unknown"
 *   - the live line offers one "Continue in …" button per handoffTo entry, a
 *     click POSTs /handoff {to}, every button is disabled while the request is
 *     in flight (the stub answers after 1.5 s), a refusal is shown as "Handoff
 *     not done — …" and the buttons are usable again
 *   - the context menu offers exactly handoffTo
 * Not covered here: a real handoff from this button (test-handoff.js runs the route).
 *
 * Run: node test/e2e/m40-usage-limit.js
 */
import { chromium } from "playwright";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { bootWorkspace, reporter } from "./harness.js";

const r = reporter("M40 Usage limit");
const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, "..", "unit", "fixtures", "codex", "rollout-chat.jsonl");
const SID = "00000000-0000-7000-8000-00000000c0de";
const CODEX = mkdtempSync(join(tmpdir(), "hadron-m40-codex-"));
process.env.CODEX_HOME = CODEX;
const now = () => new Date().toISOString();

const env = await bootWorkspace({
  name: "m40",
  landing: "chat",
  seed(ws) {
    const day = join(CODEX, "sessions", "2026", "12", "06");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, `rollout-2026-12-06T10-00-00-${SID}.jsonl`), readFileSync(FX, "utf8").replaceAll("/work/demo", ws));
    const dir = join(ws, ".hadron", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ul.json"), JSON.stringify({
      id: "ul", name: "Ul", group: "Workers", cwd: ws, backend: "codex", launchCommand: "codex",
      runtime: { desiredRuntime: "codex", observedRuntime: "shell", cleanExitAt: now(), sessionId: SID, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() },
    }, null, 2));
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
  const resetsAt = new Date(Date.now() + 2 * 3600 * 1000);
  resetsAt.setSeconds(0, 0);
  // chat.js chatWhen: HH:MM today, "Fri HH:MM" within the week
  const when = (t) => {
    const hm = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
    return t.toDateString() === new Date().toDateString() ? hm : `${t.toLocaleDateString("en-US", { weekday: "short" })} ${hm}`;
  };
  const hhmm = when(resetsAt);
  let usage = { resetsAt: resetsAt.toISOString(), sendAt: new Date(+resetsAt + 90000).toISOString() };
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.route(/\/api\/sessions(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const list = await res.json();
    for (const s of list) {
      if (s.id !== "ul") continue;
      Object.assign(s, { state: "blocked", blockReason: "Usage limit", usageLimit: usage, handoffTo: ["claude", "cursor"], handoffFrom: "codex",
        outbox: [{ id: "q-usage-1", text: "继续写测试", at: now(), state: "queued", chars: 5 },
          { id: "q-usage-2", text: "then the docs", at: now(), state: "queued", chars: 13 }] });
    }
    await route.fulfill({ response: res, json: list });
  });
  const posted = [];
  await page.route(/\/api\/sessions\/ul\/handoff$/, async (route) => {
    posted.push(route.request().postDataJSON());
    await new Promise((res) => setTimeout(res, 1500)); // in flight long enough to look at the buttons
    await route.fulfill({ status: 409, json: { error: "stubbed refusal" } });
  });
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator(`.dk[data-sid="ul"]`).first().click();
  const chat = page.locator("#chat-container");
  const rows = chat.locator(".ob-row.ob-queued");
  const row = rows.first();
  r.ok(await until(async () => (await rows.count()) === 2 && (await row.textContent()).includes(`Send when the limit resets · ${hhmm}`)),
    `the head queued row says when the limit resets (${await row.textContent().catch(() => "")})`);
  r.ok(/Send now/.test(await row.textContent()), "…and still offers Send now");
  r.ok(/Follows the first queued message/.test(await rows.nth(1).textContent()) && !/limit resets/.test(await rows.nth(1).textContent()),
    `the row after it says it follows the first (${await rows.nth(1).textContent()})`);
  const live = chat.locator(".chat-live-blocked");
  r.ok(await until(async () => (await live.locator(".chat-handoff-btn").count()) === 2), `the live line offers one button per handoffTo entry (${await live.textContent().catch(() => "")})`);
  const labels = await live.locator(".chat-handoff-btn").allTextContents();
  r.ok(JSON.stringify(labels) === JSON.stringify(["Continue in Claude", "Continue in Cursor"]), `…labelled by backend (${labels.join(", ")})`);
  r.ok(/Usage limit/.test(await live.textContent()) && (await live.locator(".chat-block-act").count()) === 1, "…beside the block reason and Choose another model");
  await live.locator('.chat-handoff-btn[data-to="cursor"]').click();
  r.ok(await until(async () => posted.length === 1 && posted[0].to === "cursor"), `a click POSTs /handoff {to: "cursor"} (${JSON.stringify(posted)})`);
  const inFlight = await live.locator(".chat-handoff-btn").evaluateAll((bs) => bs.map((b) => b.disabled));
  r.ok(inFlight.length === 2 && inFlight.every(Boolean), `…every Continue button is disabled while the request is in flight (${JSON.stringify(inFlight)})`);
  r.ok(await until(async () => (await page.locator(".center-notif", { hasText: "Handoff not done — stubbed refusal" }).count()) === 1), "…and a refusal is shown like the context menu's");
  r.ok(await until(async () => !(await live.locator(".chat-handoff-btn").first().isDisabled())), "…the buttons are usable again after it");

  // A reset on another day names the day.
  const friday = new Date(); friday.setDate(friday.getDate() + 3); friday.setHours(9, 0, 0, 0);
  usage = { resetsAt: friday.toISOString(), sendAt: new Date(+friday + 90000).toISOString() };
  const fri = `${friday.toLocaleDateString("en-US", { weekday: "short" })} 09:00`;
  r.ok(await until(async () => (await row.textContent()).includes(`Send when the limit resets · ${fri}`)), `a reset three days out → "${fri}" (${await row.textContent()})`);
  usage = { resetsAt: resetsAt.toISOString(), sendAt: new Date(+resetsAt + 15 * 60000).toISOString(), retry: true };
  r.ok(await until(async () => (await row.textContent()).includes(`Still on the limit · trying once more at ${when(new Date(+resetsAt + 15 * 60000))}`)),
    `retry → the row says the one more attempt (${await row.textContent()})`);
  usage = { resetsAt: resetsAt.toISOString(), sendAt: null, gaveUp: true, stopReason: "the message sent after the reset met the limit again — nothing more is sent for this reset" };
  r.ok(await until(async () => (await row.textContent()).includes("Not sent after the limit reset — the message sent after the reset met the limit again — nothing more is sent for this reset. Still queued: it goes when claude is back at its prompt, or use Send now / Edit / ×")), `gaveUp → the row says so, with the server's reason (${await row.textContent()})`);
  usage = { resetsAt: resetsAt.toISOString(), sendAt: usage.sendAt, holdReason: "a dialog is on screen" };
  r.ok(await until(async () => (await row.textContent()).includes("Limit reset · waiting for claude's prompt — a dialog is on screen")), `holdReason → the row says why it waits (${await row.textContent()})`);

  usage = { resetsAt: null };
  r.ok(await until(async () => (await row.textContent()).includes("Waiting for the usage limit — reset time unknown")), `resetsAt null → the row says the reset time is unknown (${await row.textContent()})`);

  await page.locator(`.dk[data-sid="ul"]`).first().click({ button: "right" });
  const items = await page.locator('#ctx-menu .cm-item[data-action="handoff"]').allTextContents();
  r.ok(JSON.stringify(items) === JSON.stringify(["Continue in Claude", "Continue in Cursor"]), `the context menu offers exactly handoffTo (${items.join(", ")})`);
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join(" | ")})`);
} catch (e) {
  r.fail(`threw: ${e.stack || e}`);
} finally {
  try { await browser?.close(); } catch {}
  await env.stop();
  rmSync(CODEX, { recursive: true, force: true });
}
if (!r.finish()) process.exitCode = 1;
