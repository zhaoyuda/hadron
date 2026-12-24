/**
 * Module M7 — Editor setting (built-in textarea vs vim).
 *
 * Edit mode on an artifact is now routed by the "hadron-editor" localStorage
 * pref (View ▸ Editor): default "text" opens a plain textarea with a Save
 * button (POST /api/file) — no tmux session at all; opt-in "vim" keeps the
 * original terminal-vim-in-throwaway-tmux behavior. This module drives the
 * golden path like a user:
 *   - default (no localStorage): toggle Edit on an md artifact → textarea
 *     appears with the exact file content, and NO vim tmux session exists
 *   - type a change + Ctrl+S → file content on disk updates; Save button
 *     shows "Saved ✓"; the mtime poller (3s) does not clobber the editor
 *   - toggle back to Preview → rendered markdown includes the new text
 *   - paste an image (synthetic ClipboardEvent with real PNG bytes) into the
 *     textarea → uploads to .hadron/uploads/<id>/, md image ref lands at the
 *     cursor, file exists on disk; Save + Preview → the <img> rewrites through
 *     /api/file and actually loads
 *   - View menu → Editor → "Vim (terminal)" (real clicks) → toggle Edit
 *     again → a vim tmux session IS created
 *
 * Run: node test/e2e/m7-editor.js
 */
import { chromium } from "playwright";
import { execFileSync } from "child_process";
import { writeFileSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { bootWorkspace, reporter, screenshotDir, authHeaders } from "./harness.js";

const r = reporter("M7 Editor setting (textarea / vim)");
const env = await bootWorkspace({ name: "m7" });
const prefix = `hadron-${env.wsName}`;
let browser;

function tmuxSessions() {
  try {
    const out = env.tmux(["ls", "-F", "#{session_name}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    return out.trim().split("\n");
  } catch { return []; }
}
const vimSessionExists = () => tmuxSessions().some((n) => n.startsWith(prefix) && n.includes("-vim-"));
const wait = (ms) => new Promise((res) => setTimeout(res, ms));
async function until(fn, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { if (fn()) return true; await wait(150); }
  return fn();
}

const mdPath = join(env.ws, "notes.md");
const original = "# Field Notes\n\nfirst draft\n";

try {
  // ── script: fixture on disk + agent created over the HTTP API ──
  writeFileSync(mdPath, original);
  const resp = await fetch(`${env.baseUrl}/api/sessions`, {
    method: "POST",
    headers: authHeaders(env.token),
    body: JSON.stringify({
      name: "editor demo", group: "Demo", launchCommand: "shell",
      artifacts: [{ type: "file", value: "notes.md" }],
    }),
  });
  r.ok(resp.status === 201, "agent created via HTTP API with an md artifact");

  // ── browser: default setting (no localStorage) → built-in textarea ──
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 850 } });
  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });

  await page.locator('.dk[data-sid="editor-demo"]').waitFor({ state: "visible", timeout: 10000 });
  await page.locator('.dk[data-sid="editor-demo"]').click();
  await page.locator('.af[data-art-idx]', { hasText: "notes.md" }).click();
  await page.locator(".md-toggle").waitFor({ state: "visible", timeout: 10000 });

  // 1. Toggle Edit → textarea with the exact file content, no vim tmux session.
  await page.locator(".md-toggle").click();
  const ta = page.locator(".text-edit-area");
  await ta.waitFor({ state: "visible", timeout: 5000 });
  await page.waitForFunction(() => {
    const el = document.querySelector(".text-edit-area");
    return el && !el.disabled && el.value.length > 0;
  }, null, { timeout: 5000 });
  r.ok((await ta.inputValue()) === original, "Edit (default) opens a textarea with the exact file content");
  await wait(700); // would-be vim WS/tmux spin-up window
  r.ok(!vimSessionExists(), "no vim tmux session is created in text mode");

  const dir = screenshotDir();
  await page.locator("#artifact-container").screenshot({ path: join(dir, "m7-text-editor.png") });
  console.log(`  📸 ${join(dir, "m7-text-editor.png")}`);

  // 2. Type a change, Ctrl+S → disk updated, button shows saved feedback.
  const edited = original + "\nsecond draft via textarea\n";
  await ta.fill(edited);
  await ta.press("Control+s");
  await page.waitForFunction(() => {
    const btn = document.querySelector(".text-editor-save");
    return btn && btn.textContent.includes("Saved ✓");
  }, null, { timeout: 4000 });
  r.ok(true, 'Save button shows "Saved ✓" feedback');
  r.ok(readFileSync(mdPath, "utf-8") === edited, "Ctrl+S writes the edited content to disk");

  // Ride out a full mtime-poll cycle (3s): our own save must not trigger a
  // reload that rebuilds the pane out from under the editor.
  await wait(3800);
  r.ok((await page.locator(".text-edit-area").count()) === 1 && (await ta.inputValue()) === edited,
    "mtime poller does not clobber the open editor after a save");

  // 3. Toggle back to Preview → rendered output includes the new text.
  await page.locator(".md-toggle").click();
  await page.locator(".md-preview").waitFor({ state: "visible", timeout: 5000 });
  const preview = await page.locator(".md-preview").innerText();
  r.ok(preview.includes("second draft via textarea"), "Preview after save renders the new text");
  r.ok(preview.includes("Field Notes"), "Preview keeps the original content too");

  // 4. Paste an image into the textarea → upload + md ref + preview renders it.
  // 1x1 transparent PNG — real bytes, so /api/file serves a decodable image.
  const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  await page.locator(".md-toggle").click();
  await page.waitForFunction(() => {
    const el = document.querySelector(".text-edit-area");
    return el && !el.disabled && el.value.length > 0;
  }, null, { timeout: 5000 });
  await page.evaluate((b64) => {
    const el = document.querySelector(".text-edit-area");
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "screenshot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PNG_B64);
  await page.waitForFunction(() => {
    const el = document.querySelector(".text-edit-area");
    return el && /!\[screenshot\]\(\/[^)]*\.hadron\/uploads\/[^)]+\.png\)/.test(el.value);
  }, null, { timeout: 6000 });
  const taValue = await page.locator(".text-edit-area").inputValue();
  const uploadPath = (taValue.match(/!\[screenshot\]\((\/[^)]+\.png)\)/) || [])[1];
  r.ok(!!uploadPath && uploadPath.includes(`/.hadron/uploads/`), `paste inserts an md image ref with an absolute uploads path (${uploadPath})`);
  r.ok(uploadPath && existsSync(uploadPath), "uploaded file exists on disk");
  r.ok((await page.locator(".text-edit-area").getAttribute("data-dirty")) === "1", "paste marks the textarea dirty like typing does");

  await page.locator(".text-edit-area").press("Control+s");
  await page.waitForFunction(() => {
    const btn = document.querySelector(".text-editor-save");
    return btn && btn.textContent.includes("Saved ✓");
  }, null, { timeout: 4000 });
  r.ok(readFileSync(mdPath, "utf-8").includes(`![screenshot](${uploadPath})`), "Save persists the image ref to the md file");

  await page.locator(".md-toggle").click();
  await page.locator(".md-preview").waitFor({ state: "visible", timeout: 5000 });
  const imgLoaded = await page.waitForFunction(() => {
    const img = document.querySelector('.md-preview img[src*="/api/file?path="]');
    return !!img && img.complete && img.naturalWidth > 0;
  }, null, { timeout: 6000 }).then(() => true).catch(() => false);
  r.ok(imgLoaded, "preview rewrites the absolute path through /api/file and the image actually loads");

  await page.locator("#artifact-container").screenshot({ path: join(dir, "m7-pasted-image-preview.png") });
  console.log(`  📸 ${join(dir, "m7-pasted-image-preview.png")}`);

  // 4b. Notes copies (sidebar notes beside a split's notes pane). Stand-ins of the same field,
  // both on screen: the paste lands in one; the other never received the placeholder (a split's
  // notes are not mirrored) — that stale copy is no deletion, the path lands. Then a placeholder
  // the user deleted from the pasted copy before the upload answered: nothing is written.
  const pasteNotes = (b64) => {
    const el = document.getElementById("m7-notes-a");
    el.focus(); el.setSelectionRange(el.value.length, el.value.length);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  };
  await page.evaluate(() => {
    for (const id of ["m7-notes-a", "m7-notes-b"]) {
      const t = document.createElement("textarea");
      t.id = id; t.className = "split-pane-notes"; t.value = "notes";
      t.style.cssText = "width:200px;height:60px"; // in the flow: offsetParent is how "on screen" is read
      document.body.appendChild(t);
    }
  });
  await page.evaluate(pasteNotes, PNG_B64);
  const staleOk = await page.waitForFunction(() => /!\[screenshot\]\(\/[^)]+\.png\)/.test(document.getElementById("m7-notes-a").value), null, { timeout: 6000 }).then(() => true).catch(() => false);
  r.ok(staleOk, "notes: a copy on screen that never received the placeholder does not block the swap");
  const notesA = await page.evaluate(() => document.getElementById("m7-notes-a").value);
  r.ok(!notesA.includes("uploading"), `…no placeholder left in the pasted copy (${JSON.stringify(notesA.slice(0, 80))})`);
  let releaseUpload; const held = new Promise((res) => { releaseUpload = res; });
  await page.route("**/upload", async (route) => { await held; await route.continue(); });
  await page.evaluate(pasteNotes, PNG_B64);
  await page.waitForFunction(() => document.getElementById("m7-notes-a").value.includes("![uploading"), null, { timeout: 4000 });
  const before = await page.evaluate(() => {
    const a = document.getElementById("m7-notes-a");
    a.value = a.value.replace(/!\[uploading [0-9a-z]+…\]\(\)/, "");
    return { a: a.value, b: document.getElementById("m7-notes-b").value };
  });
  releaseUpload();
  await page.waitForTimeout(1500);
  const after = await page.evaluate(() => ({ a: document.getElementById("m7-notes-a").value, b: document.getElementById("m7-notes-b").value }));
  r.ok(after.a === before.a && after.b === before.b, "notes: a placeholder deleted before the upload answered — nothing written anywhere");
  await page.unroute("**/upload");
  await page.evaluate(() => { document.getElementById("m7-notes-a").remove(); document.getElementById("m7-notes-b").remove(); });

  // 5. View ▸ Editor ▸ "Vim (terminal)" via real clicks → Edit opens vim tmux.
  await page.locator("#menu-view").click();
  const editorItem = page.locator(".menu-dropdown-item.has-submenu", { hasText: "Editor" });
  await editorItem.waitFor({ state: "visible", timeout: 5000 });
  await editorItem.hover();
  await page.locator('.menu-submenu .menu-dropdown-item[data-editor="vim"]').click();
  const pref = await page.evaluate(() => localStorage.getItem("hadron-editor"));
  r.ok(pref === "vim", `menu click persists the setting (localStorage hadron-editor=${pref})`);

  await page.locator(".md-toggle").click();
  r.ok(await until(() => vimSessionExists()), "Edit with vim setting creates a vim tmux session");
  r.ok((await page.locator(".text-edit-area").count()) === 0, "no textarea in vim mode");
  r.ok((await page.locator(".vim-editor-container").count()) === 1, "vim terminal container is rendered");

  // Close the editor (back to preview) → vim tmux session is reaped.
  await page.locator(".md-toggle").click();
  r.ok(await until(() => !vimSessionExists()), "toggling back to Preview reaps the vim tmux session");

  // 6. A file name is one shell word on vim's command line: $(…) in it is text.
  const evilName = "a$(touch pwned).md";
  writeFileSync(join(env.ws, evilName), "# evil name\n");
  const pinEvil = await fetch(`${env.baseUrl}/api/sessions/editor-demo/artifacts`, {
    method: "POST", headers: authHeaders(env.token), body: JSON.stringify({ type: "file", value: evilName }),
  });
  r.ok(pinEvil.ok, `a file named ${evilName} pins (${pinEvil.status})`);
  const evilRow = page.locator(".af[data-art-idx]", { hasText: "touch pwned" });
  await evilRow.waitFor({ state: "visible", timeout: 10000 });
  await evilRow.click();
  await page.locator("#artifact-container .md-toggle").waitFor({ state: "visible", timeout: 10000 });
  await page.locator("#artifact-container .md-toggle").click();
  r.ok(await until(() => vimSessionExists()), "it opens in vim");
  const vimName = () => tmuxSessions().find((n) => n.startsWith(prefix) && n.includes("-vim-"));
  const shown = () => { try { return env.tmux(["capture-pane", "-p", "-t", vimName()]); } catch { return ""; } };
  // vim's own argv (the pane's process or a child of it): the "name" 1L message
  // on its last row goes with the first redraw, so the screen alone is no proof.
  const vimArgv = () => {
    try {
      const pid = env.tmux(["display-message", "-p", "-t", vimName(), "#{pane_pid}"]).trim();
      return execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf-8" }).split("\n")
        .filter((l) => { const m = l.trim().match(/^(\d+)\s+(\d+)\s/); return m && (m[1] === pid || m[2] === pid); }).join("\n");
    } catch { return ""; }
  };
  const sawName = await until(() => shown().includes("touch pwned).md") || vimArgv().includes("a$(touch pwned).md"), 15000);
  if (!sawName) console.log("  [m7 debug] vim pane:\n" + shown().split("\n").filter((l) => l.trim()).slice(-6).join("\n"));
  r.ok(sawName, "vim was given the whole name (its argv or its status line shows it)");
  await wait(500);
  r.ok(!existsSync(join(env.ws, "pwned")) && !existsSync(join(process.cwd(), "pwned")), "the $(…) in the name ran nothing (no pwned file)");
  await page.locator("#artifact-container .md-toggle").click();
  r.ok(await until(() => !vimSessionExists()), "…and its vim session is reaped");
} catch (e) {
  r.fail(`unexpected error: ${e.message}`);
} finally {
  if (browser) try { await browser.close(); } catch {}
  env.stop();
}

process.exit(r.finish() ? 0 : 1);
