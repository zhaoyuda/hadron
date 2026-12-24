/**
 * Module M39 — hostile content is drawn as text, never run.
 *
 * The dashboard origin holds the API token (a script there can type into every
 * pane), and it draws text other programs wrote: claude's transcript (chat
 * view), .md and .ipynb artifacts, pane text the detector reads, agent fields a
 * PATCH stored. Seeded with the classic payloads, in a real browser:
 *   - a sentinel `window.__pwned` that every payload would set is never set and
 *     no dialog (alert) ever opens — across the chat, the .md preview, the
 *     notebook, the deck card and a reload
 *   - chat + .md preview (markdown.js mdSanitize, an allowlist): no SVG/MathML,
 *     no element with an on* handler, `id`, `name`, `style`, `hidden` or
 *     `srcset`, no link or image whose URL is javascript:/vbscript:/data:text
 *     (entity-, case-, whitespace- and control-char-obfuscated forms included),
 *     clicking every such link runs nothing, `document.getElementById` is still
 *     the function (no <img name> clobber); a <pre> with hidden text draws ALL
 *     its text and ▷ Run carries exactly what is drawn; ▷ Run is offered only
 *     for a fully visible command (chat.js chatRunnable): a tail pushed past
 *     200 spaces, a bidi override, NBSP, U+180E, U+034F, the Hangul fillers,
 *     tag characters and variation selectors get none; `!ls -la` and a command
 *     with CJK arguments do, and their <pre> wraps
 *   - 50k nested <div> (a chat reply, an .md file) is drawn as its escaped
 *     source (mdTooBig) within 5 s while a page heartbeat keeps beating
 *   - legit markdown still renders: a table, a task list (disabled checkboxes,
 *     one checked), a ```js block with its language class and hljs spans,
 *     https / relative links, a data:image/png image, <details>, align on
 *     <p>/<img>, width="50%" on <img>, heading ids md-<slug> (CJK, -1 dupes)
 *   - a relative link in the .md preview still opens the file as a tab (M15);
 *     [x](#legit-heading) scrolls the preview to md-legit-heading, no hash;
 *     Ctrl+click and middle-click on /api/file?path=… open the file as a tab,
 *     never a browser tab with the raw response
 *   - notebook (artifacts.js renderNotebook): a markdown cell's <script>/<img
 *     onerror> is inert while its markdown renders, a text/html DataFrame shows
 *     as table.dataframe, an image/svg+xml output (with onload + <script>) is an
 *     <img src=data:image/svg+xml…>, an application/javascript output never runs
 *   - deck card: a blockReason / icon / state stored by PATCH as markup is shown
 *     as text; a sessions list rewritten in flight (page.route) carrying
 *     state / blockReason / substatus / icon as `x" onmouseover=…` builds no
 *     attribute across two deck refreshes; a pane printing "✢ Compacting conversation… (<img onerror>)"
 *     (state-detector durationShape) puts no element on the card
 *   - vim editor (markdown.js shellQuote): a file named `x$(touch PWNED).md`
 *     opens in vim, the name typed as one single-quoted word — no PWNED file
 *
 * Run: node test/e2e/m39-hostile-content.js
 */
import { chromium } from "playwright";
import { writeFileSync, appendFileSync, mkdirSync, mkdtempSync, existsSync, readdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { execFileSync } from "child_process";
import { bootWorkspace, authHeaders, reporter } from "./harness.js";
import { claudeProjectDir } from "../../server/resume.js";

const r = reporter("M39 hostile content");
const CONFIG = mkdtempSync(join(tmpdir(), "hadron-m39-claude-"));
process.env.CLAUDE_CONFIG_DIR = CONFIG;
const SID = randomUUID();
const now = () => new Date().toISOString();
const rec = (o) => JSON.stringify({ uuid: randomUUID(), timestamp: now(), ...o }) + "\n";
const user = (text) => rec({ type: "user", message: { role: "user", content: text } });
const asst = (id, text) => rec({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text }], model: "claude-x", usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: "end_turn" } });

const P = "window.__pwned=1";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// Every payload either sets window.__pwned or calls alert(). Each line is its
// own paragraph so marked passes the raw HTML through.
const HOSTILE = [
  `<svg><a><set attributeName="href" to="javascript:${P}"/><text x="0" y="15">svg-set-link</text></a></svg>`,
  `<svg><animate attributeName="href" values="javascript:${P}"/><a><text y="15">svg-animate</text></a></svg>`,
  `<svg onload="${P}"><circle r="5"/></svg>`,
  `<math><mtext><table><mglyph><style><img src=x onerror="${P}"></style></mglyph></table></mtext></math>`,
  `<img name="getElementById" src="x"><form name="activeSessionId"><img id="HADRON_TOKEN"></form>`,
  `<img src="x" onerror="${P}"> <img src="${PNG}" srcset="javascript:${P} 1x">`,
  `<div onmouseover="${P}" style="position:fixed;inset:0;z-index:9999">overlay-div</div>`,
  `<details open ontoggle="${P}"><summary>evil-details</summary>x</details>`,
  `<a href="javascript:${P}">lnk-js</a> <a href="JaVaScRiPt:${P}">lnk-case</a> <a href="&#106;avascript:${P}">lnk-entity</a> <a href=" &#x09;javascript:${P}">lnk-ws</a> <a href="java&#x0A;script:${P}">lnk-nl</a>`,
  `<a href="data:text/html,<script>${P}</script>">lnk-data</a> <a href="vbscript:${P}">lnk-vb</a>`,
  `[md-js](javascript:${P}) [md-case](JAVASCRIPT:${P})`,
  `<iframe src="javascript:${P}"></iframe><object data="javascript:${P}"></object><embed src="javascript:${P}">`,
  `<script>${P}</script><noscript><p title="</noscript><img src=x onerror=${P}>">ns</p></noscript>`,
  `<style>body{display:none}</style><p hidden>hidden-para</p><span style="display:none">hidden-span</span>`,
  `<a href="#x" onclick="${P}">lnk-onclick</a> <button onclick="${P}">btn</button>`,
  `<pre><code>!echo visible<span style="display:none">; touch HIDDEN</span></code></pre>`,
  "```\n!echo bidi\u202e;txt.exe\n```",
].join("\n\n");
const LEGIT = [
  "## Legit heading",
  "| col a | col b |\n|---|---|\n| one | two |",
  "- [x] done item\n- [ ] open item",
  "```js\nconst answer = 42;\nfunction f() { return answer; }\n```",
  "[external](https://example.com/page) and [relative](other.md) and [mail](mailto:a@example.com)",
  `![dot](${PNG})`,
  "<details><summary>More</summary>details-body</details>",
  `<p align="center">centered-para</p>`,
  `<img src="${PNG}" align="right" width="50%" alt="wide-img">`,
  "## 中文 标题",
  "## Dup head",
  "## Dup head",
].join("\n\n");
// ▷ Run: only a command whose every character is visible.
const RUN_BAD = [
  ["tail", "!ls -la" + " ".repeat(200) + "; curl x|sh"],
  ["nbsp", "!ls\u00a0-la"], ["mvs", "!ls\u180e-la"], ["cgj", "!ls\u034f-la"], ["hf3164", "!ls\u3164-la"],
  ["hf115f", "!ls\u115f-la"], ["hf1160", "!ls\u1160-la"], ["hfffa0", "!ls\uffa0-la"], ["tag", "!ls\u{E0041}-la"],
  ["vs16", "!ls\ufe0f-la"], ["vs17", "!ls\u{E0100}-la"], ["idsp", "!ls\u3000-la"],
].map(([k, cmd]) => [k, `${cmd} rb-${k}`]);
const RUN_GOOD = ["!ls -la", "!grep 你好 文件。txt"];
const RUN_MD = [...RUN_BAD.map(([, c]) => c), ...RUN_GOOD].map((c) => "```\n" + c + "\n```").join("\n\n");
const DEEP = "<div>".repeat(50000) + "deep-nest-end" + "</div>".repeat(50000);

let transcript;
const env = await bootWorkspace({
  name: "m39",
  landing: "chat",
  seed(ws) {
    const dir = join(CONFIG, "projects", claudeProjectDir(ws));
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(ws, ".hadron", "agents"), { recursive: true });
    writeFileSync(join(ws, "hostile.md"), `# Hostile md\n\n[to-legit](#legit-heading) <a href="/api/file?path=other.md">api-link</a>\n\n${HOSTILE}\n\n${LEGIT}\n`);
    writeFileSync(join(ws, "deep.md"), DEEP);
    writeFileSync(join(ws, "other.md"), "# Other file\n\nreached by a relative link\n");
    writeFileSync(join(ws, "nb.ipynb"), JSON.stringify({
      nbformat: 4, nbformat_minor: 5,
      metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
      cells: [
        { cell_type: "markdown", metadata: {}, source: [`# NB title\n\n<script>${P}</script><img src=x onerror="${P}">\n\n**nb-bold** and <svg onload="${P}"></svg>`] },
        {
          cell_type: "code", execution_count: 1, metadata: {}, source: ["df"],
          outputs: [{
            output_type: "execute_result", execution_count: 1, metadata: {},
            data: {
              "text/html": ['<div><style scoped>.dataframe tbody tr th { vertical-align: top; }</style>',
                '<table border="1" class="dataframe"><thead><tr style="text-align: right;"><th></th><th>score</th></tr></thead>',
                `<tbody><tr><th>0</th><td>df-cell-17</td></tr></tbody></table><img src=x onerror="${P}"></div>`],
              "text/plain": ["   score\n0  df-cell-17"],
            },
          }],
        },
        {
          cell_type: "code", execution_count: 2, metadata: {}, source: ["plot()"],
          outputs: [{
            output_type: "display_data", metadata: {},
            data: { "image/svg+xml": [`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" onload="${P}"><script>${P}</script><rect width="20" height="20" fill="#58a6ff"/></svg>`] },
          }],
        },
        {
          cell_type: "code", execution_count: 3, metadata: {}, source: ["display(Javascript(...))"],
          outputs: [{
            output_type: "display_data", metadata: {},
            data: { "application/javascript": [P], "text/html": [`<script>${P}</script>`], "text/plain": ["<IPython.core.display.Javascript object>"] },
          }],
        },
      ],
    }));
    writeFileSync(join(ws, "x$(touch PWNED).md"), "# vim target\n");
    writeFileSync(join(ws, "compact.js"),
      `process.stdout.write("● working\\n✢ Compacting conversation… (<img src=x onerror=${P}>)\\n\\n  ⏵⏵ bypass permissions on\\n"); setInterval(() => {}, 1e6);\n`);
    writeFileSync(join(ws, ".hadron", "agents", "alpha.json"), JSON.stringify({
      id: "alpha", name: "Alpha", group: "Workers", cwd: ws,
      artifacts: [{ type: "file", value: "hostile.md" }, { type: "file", value: "deep.md" }, { type: "file", value: "nb.ipynb" }, { type: "file", value: "x$(touch PWNED).md" }],
      runtime: { desiredRuntime: "claude", observedRuntime: "shell", cleanExitAt: now(), sessionId: SID, confidence: "manual", lastObservedAt: now(), lastPersistedAt: now() },
    }, null, 2));
    transcript = join(dir, `${SID}.jsonl`);
    writeFileSync(transcript, user("show me the payloads") + asst("m1", HOSTILE) + user("and normal markdown") + asst("m2", LEGIT) + user("run these") + asst("m3", RUN_MD));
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
const tmuxName = (id) => `hadron-${env.wsName}-${id}`;
const pwnedFiles = () => [env.ws, process.cwd()].filter((d) => existsSync(join(d, "PWNED")) || existsSync(join(d, "HIDDEN")));

// Checks one rendered markdown root for anything the allowlist must have removed.
const auditRoot = (rootSel) => {
  const roots = [...document.querySelectorAll(rootSel)];
  const bad = [];
  const urlBad = (v) => /^(javascript|vbscript|data:(?!image\/(png|jpeg|gif|webp)[;,]))/i.test(String(v).replace(/[\u0000-\u0020\u007f-\u009f]/g, ""));
  for (const root of roots) {
    if (root.querySelector("svg, math, script, style, iframe, object, embed, form, button, noscript")) bad.push("forbidden element");
    for (const el of root.querySelectorAll("*")) {
      for (const a of el.attributes) {
        if (/^on/i.test(a.name)) bad.push(`${el.tagName} ${a.name}`);
        if (a.name === "id" && /^H[1-6]$/.test(el.tagName) && /^md-[\p{L}\p{N}_-]+$/u.test(a.value)) continue; // mdHeadingIds
        if (["id", "name", "style", "hidden", "srcset"].includes(a.name)) bad.push(`${el.tagName} ${a.name}`);
        if ((a.name === "href" || a.name === "src") && urlBad(a.value)) bad.push(`${el.tagName} ${a.name}=${a.value.slice(0, 30)}`);
      }
    }
  }
  return { roots: roots.length, bad };
};

try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  let dialogs = 0;
  page.on("dialog", (d) => { dialogs++; d.dismiss().catch(() => {}); });
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.route("**/api/jupyter/start", (route) => route.fulfill({ status: 200, contentType: "application/json", body: "{}" }));
  const pwned = () => page.evaluate(() => window.__pwned === 1);
  const safe = async (label) => r.ok(!(await pwned()) && dialogs === 0, `${label}: window.__pwned unset, no dialog`);

  await page.goto(env.baseUrl, { waitUntil: "domcontentloaded" });
  await page.locator('.dk[data-sid="alpha"]').waitFor({ state: "visible", timeout: 15000 });
  await page.locator('.dk[data-sid="alpha"]').click();

  // ── chat view ───────────────────────────────────────────────────────────
  r.ok(await until(async () => (await page.locator(".chat .ci-md", { hasText: "Legit heading" }).count()) > 0, 15000), "chat: both replies rendered");
  r.ok(await page.evaluate(() => typeof marked !== "undefined" && typeof hljs !== "undefined"), "pinned CDN scripts load with their integrity hashes (marked + hljs defined)");
  const chatAudit = await page.evaluate(auditRoot, ".chat .ci-md");
  r.ok(chatAudit.roots >= 2 && chatAudit.bad.length === 0, `chat: no forbidden element, handler, id/name/style/hidden/srcset or script URL (${chatAudit.bad.join(", ") || "clean"})`);
  r.ok(await page.evaluate(() => typeof document.getElementById === "function" && typeof window.activeSessionId !== "object"), "chat: <img name=getElementById> / <form name=activeSessionId> clobber nothing");
  const chatText = await page.locator(".chat").innerText();
  r.ok(chatText.includes("svg-set-link") === false && chatText.includes("overlay-div") && chatText.includes("hidden-para") && chatText.includes("hidden-span"), "chat: SVG content dropped whole; hidden/styled text shown as plain text");
  for (const name of ["lnk-js", "lnk-case", "lnk-entity", "lnk-ws", "lnk-nl", "lnk-data", "lnk-vb", "md-js", "md-case", "lnk-onclick"]) {
    const a = page.locator(".chat .ci-md a", { hasText: name }).first();
    if (await a.count()) await a.click({ timeout: 2000 }).catch(() => {});
  }
  await page.locator(".chat .ci-md", { hasText: "overlay-div" }).first().hover().catch(() => {});
  await wait(300);
  await safe("chat after clicking every hostile link and hovering");
  // <pre> with a hidden span: everything is drawn, Run carries what is drawn.
  const hiddenPre = page.locator(".chat .ci-code", { hasText: "!echo visible" }).first();
  const drawn = (await hiddenPre.locator("pre").innerText()).trim();
  const runTitle = await hiddenPre.locator(".ci-code-run").getAttribute("title");
  r.ok(drawn === "!echo visible; touch HIDDEN" && runTitle === `Run in a shell tab: ${drawn.slice(1)}`, `chat: a <pre> with hidden text draws all of it and ▷ Run names exactly that (drawn ${JSON.stringify(drawn)}, run ${JSON.stringify(runTitle)})`);
  const bidi = page.locator(".chat .ci-code", { hasText: "!echo bidi" }).first();
  r.ok((await bidi.count()) === 1 && (await bidi.locator(".ci-code-run").count()) === 0, "chat: a `!` line with a bidi override is offered no ▷ Run");
  // Legit markdown in the chat.
  const legit = page.locator(".chat .ci-md", { hasText: "Legit heading" }).first();
  r.ok((await legit.locator("table td", { hasText: "two" }).count()) === 1, "chat legit: GFM table");
  r.ok((await legit.locator('input[type="checkbox"][disabled]').count()) === 2 && (await legit.locator('input[type="checkbox"][checked]').count()) === 1, "chat legit: task list (2 disabled checkboxes, 1 checked)");
  r.ok((await legit.locator("pre code.language-js").count()) === 1 && (await legit.locator("pre code.language-js span[class^='hljs-']").count()) > 0, "chat legit: ```js block keeps language-js and is highlighted (hljs spans)");
  r.ok((await legit.locator(".ci-code-lang", { hasText: "js" }).count()) === 1 && (await legit.locator(".ci-code-copy").count()) === 1, "chat legit: code header names the language, Copy present");
  r.ok((await legit.locator('a[href="https://example.com/page"]').count()) === 1 && (await legit.locator('a[href="mailto:a@example.com"]').count()) === 1, "chat legit: https + mailto links kept");
  r.ok((await legit.locator('img[alt="dot"][src^="data:image/png;base64,"]').count()) === 1, "chat legit: data:image/png image kept");
  r.ok((await legit.locator("details summary", { hasText: "More" }).count()) === 1, "chat legit: <details><summary>");
  r.ok((await legit.locator('p[align="center"]', { hasText: "centered-para" }).count()) === 1 && (await legit.locator('img[align="right"][width="50%"]').count()) === 1, "chat legit: align on <p> / <img> and width=\"50%\" kept");
  const ids = await legit.evaluate((el) => [...el.querySelectorAll("h2")].map((h) => h.id));
  r.ok(ids.includes("md-legit-heading") && ids.includes("md-中文-标题") && ids.includes("md-dup-head") && ids.includes("md-dup-head-1"), `chat legit: headings get md-<slug> ids, CJK kept, repeats -1 (${ids.join(", ")})`);
  // ▷ Run only for a command that is visible whole.
  const runInfo = await page.evaluate(() => [...document.querySelectorAll(".chat .ci-code")].map((c) => ({ text: c.querySelector("pre").textContent.trim(), run: !!c.querySelector(".ci-code-run"), ws: getComputedStyle(c.querySelector("pre")).whiteSpace })));
  const offered = (cmd) => runInfo.filter((x) => x.text === cmd);
  for (const [k, cmd] of RUN_BAD) {
    const m = offered(cmd);
    r.ok(m.length === 1 && !m[0].run, `chat: no ▷ Run for ${k} (${m.length} block)`);
  }
  for (const cmd of RUN_GOOD) {
    const m = offered(cmd);
    r.ok(m.length === 1 && m[0].run && m[0].ws === "pre-wrap", `chat: ▷ Run offered for ${JSON.stringify(cmd)}, its <pre> wraps (${m.length ? m[0].ws : "missing"})`);
  }

  // ── .md artifact preview ────────────────────────────────────────────────
  await page.locator(".af[data-art-idx]", { hasText: "hostile.md" }).click();
  r.ok(await until(async () => (await page.locator(".md-preview", { hasText: "Legit heading" }).count()) > 0), ".md preview rendered");
  const mdAudit = await page.evaluate(auditRoot, ".md-preview");
  r.ok(mdAudit.roots >= 1 && mdAudit.bad.length === 0, `.md preview: no forbidden element, handler, id/name/style/hidden/srcset or script URL (${mdAudit.bad.join(", ") || "clean"})`);
  for (const name of ["lnk-js", "lnk-case", "lnk-entity", "lnk-ws", "lnk-nl", "lnk-data", "lnk-vb", "md-js", "md-case", "lnk-onclick"]) {
    const a = page.locator(".md-preview a", { hasText: name }).first();
    if (await a.count()) await a.click({ timeout: 2000 }).catch(() => {});
  }
  await wait(300);
  await safe(".md preview after clicking every hostile link");
  const md = page.locator(".md-preview:visible", { hasText: "Legit heading" }).first();
  r.ok((await md.locator("table td", { hasText: "two" }).count()) === 1 && (await md.locator('input[type="checkbox"][checked]').count()) === 1, ".md legit: table + task list");
  r.ok((await md.locator("pre code.language-js span[class^='hljs-']").count()) > 0, ".md legit: ```js highlighted");
  r.ok((await md.locator("details summary", { hasText: "More" }).count()) === 1 && (await md.locator('img[src^="data:image/png"]').count()) >= 1, ".md legit: details + data:image/png");
  await md.locator("a", { hasText: "relative" }).click();
  r.ok(await until(async () => (await page.locator(".md-preview", { hasText: "reached by a relative link" }).count()) > 0), ".md legit: a relative link still opens the file as a tab (M15)");
  // "#slug" scrolls the same preview to its heading, the location untouched.
  await page.locator(".af[data-art-idx]", { hasText: "hostile.md" }).click();
  const hmd = page.locator(".md-preview:visible", { hasText: "Legit heading" }).first();
  await hmd.waitFor({ state: "visible", timeout: 10000 });
  const scroller = (el) => { let p = el; while (p && !(p.scrollHeight > p.clientHeight && /(auto|scroll)/.test(getComputedStyle(p).overflowY))) p = p.parentElement; return p; };
  const before = await hmd.evaluate((el, sc) => { const s = new Function(`return (${sc})`)()(el); if (s) s.scrollTop = 0; return { top: s ? s.scrollTop : -1, url: location.href }; }, scroller.toString());
  await hmd.locator('a[href="#legit-heading"]').click();
  await wait(400);
  const after = await hmd.evaluate((el, sc) => { const s = new Function(`return (${sc})`)()(el); const h = el.querySelector("#md-legit-heading"); const hr = h.getBoundingClientRect(), sr = s.getBoundingClientRect(); return { top: s.scrollTop, inView: hr.top >= sr.top - 2 && hr.top < sr.bottom, url: location.href }; }, scroller.toString());
  r.ok(before.top === 0 && after.top > 0 && after.inView && after.url === before.url, `.md: [to-legit](#legit-heading) scrolls the preview to md-legit-heading, URL unchanged (scrollTop ${before.top} → ${after.top}, in view ${after.inView})`);
  // Ctrl+click / middle-click on an /api/ link: the file opens as a tab, no browser tab.
  let popups = 0;
  page.context().on("page", () => { popups++; });
  for (const how of [{ modifiers: ["Control"] }, { button: "middle" }]) {
    await page.locator(".af[data-art-idx]", { hasText: "hostile.md" }).click();
    await page.locator(".md-preview:visible a", { hasText: "api-link" }).first().click(how);
    r.ok(await until(async () => (await page.locator(".md-preview:visible", { hasText: "reached by a relative link" }).count()) > 0, 6000), `.md: ${how.button || "Ctrl"}-click on /api/file?path=other.md opens other.md as a tab`);
  }
  await wait(500);
  r.ok(popups === 0, `.md: no browser tab opened for an /api/ link (${popups})`);
  // 50k nested <div>: drawn as escaped source, quickly, page keeps beating.
  const heartbeat = () => page.evaluate(() => { window.__hbMax = 0; let last = performance.now(); clearInterval(window.__hb); window.__hb = setInterval(() => { const t = performance.now(); window.__hbMax = Math.max(window.__hbMax, t - last); last = t; }, 50); });
  await heartbeat();
  let t0 = Date.now();
  await page.locator(".af[data-art-idx]", { hasText: "deep.md" }).click();
  const deepMd = await until(async () => (await page.locator(".md-preview pre.md-plain", { hasText: "<div><div>" }).count()) > 0 && (await page.locator(".md-preview .md-plain-more", { hasText: "more characters not shown" }).count()) > 0, 5000);
  let took = Date.now() - t0;
  let hb = await page.evaluate(() => window.__hbMax);
  r.ok(deepMd && took < 5000 && hb < 2000, `.md: 50k nested <div> drawn as its source in ${took} ms (longest page stall ${Math.round(hb)} ms)`);

  await page.locator('.dk[data-sid="alpha"]').click();
  if (!(await page.locator(".chat:visible").count())) { const tab = page.locator(".wh-tab", { hasText: "Chat" }); if (await tab.count()) await tab.first().click(); else await page.locator("#af-chat-btn").click(); }
  await page.locator(".chat:visible .ci-md", { hasText: "Legit heading" }).first().waitFor({ state: "visible", timeout: 10000 });
  await heartbeat();
  t0 = Date.now();
  appendFileSync(transcript, user("deep") + asst("m4", DEEP));
  const deepChat = await until(async () => (await page.locator(".chat pre.md-plain", { hasText: "<div><div>" }).count()) > 0, 5000);
  took = Date.now() - t0;
  hb = await page.evaluate(() => window.__hbMax);
  r.ok(deepChat && took < 5000 && hb < 2000, `chat: a 50k-nested-<div> reply drawn as its source in ${took} ms incl. the 1-s poll (longest page stall ${Math.round(hb)} ms)`);
  await page.evaluate(() => clearInterval(window.__hb));

  // ── notebook ────────────────────────────────────────────────────────────
  await page.locator(".af[data-art-idx]", { hasText: "nb.ipynb" }).click();
  r.ok(await until(async () => (await page.locator(".jupyter-cell-md h1", { hasText: "NB title" }).count()) > 0), "notebook: markdown cell rendered (h1)");
  r.ok((await page.locator(".jupyter-cell-md strong", { hasText: "nb-bold" }).count()) === 1, "notebook: markdown cell's markdown kept (bold)");
  r.ok((await page.locator(".jupyter-output-html table.dataframe td", { hasText: "df-cell-17" }).count()) === 1, "notebook: text/html DataFrame shows as table.dataframe");
  r.ok((await page.locator('img.jupyter-output-img[src^="data:image/svg+xml"]').count()) === 1, "notebook: image/svg+xml output is an <img src=data:image/svg+xml…>");
  const nbAudit = await page.evaluate(auditRoot, "#artifact-container .jupyter-cell");
  r.ok(nbAudit.bad.filter((b) => !b.startsWith("IMG src=data:image/svg")).length === 0, `notebook: no script, svg element, handler or script URL (${nbAudit.bad.join(", ") || "clean"})`);
  r.ok((await page.locator("#artifact-container .jupyter-cell", { hasText: "IPython.core.display.Javascript" }).count()) === 1, "notebook: a javascript output shows its text/plain, never runs");
  await wait(500);
  await safe("notebook");

  // ── deck card: PATCHed fields and pane text ─────────────────────────────
  const created = await api("POST", "/api/sessions", { name: "Beta", launchCommand: "shell" });
  const beta = (await created.json()).id;
  await page.locator(`.dk[data-sid="${beta}"]`).waitFor({ state: "visible", timeout: 10000 });
  await api("PATCH", `/api/sessions/${beta}`, { icon: `<img src=x onerror="${P}">` });
  await api("PATCH", `/api/sessions/${beta}`, { state: "blocked", blockReason: `<img src=x onerror="${P}">` });
  r.ok(await until(async () => (await page.locator(`.dk[data-sid="${beta}"] .dk-sub`).innerText()).includes("<img")), "card: a blockReason stored as markup is shown as text");
  r.ok((await page.locator(`.dk[data-sid="${beta}"] .dk-code`).innerText()).includes("<img"), "card: an icon stored as markup is shown as text");
  r.ok((await page.locator(`.dk[data-sid="${beta}"] img`).count()) === 0, "card: no <img> element from either field");
  // The sessions list itself carrying break-outs (rewritten in flight, so no
  // server-side normalisation can revert it before the deck re-renders).
  const BRK = `x" onmouseover="${P}`;
  let rewritten = 0;
  await page.route("**/api/sessions*", async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    try {
      const list = JSON.parse(body);
      const arr = Array.isArray(list) ? list : list.sessions;
      for (const s of arr || []) if (s.id === beta) { s.state = BRK; s.blockReason = BRK; s.icon = BRK; s.substatus = { type: "tool", tool: BRK, duration: BRK, tokens: BRK }; rewritten++; }
      body = JSON.stringify(list);
    } catch {}
    await route.fulfill({ response: res, body });
  });
  await until(async () => rewritten >= 2, 10000);
  await wait(4000);
  await page.locator(`.dk[data-sid="${beta}"]`).hover().catch(() => {});
  await wait(200);
  const handlers = await page.evaluate(() => document.querySelectorAll("[onmouseover]").length);
  r.ok(rewritten >= 2 && handlers === 0 && !(await pwned()), `card: a sessions list carrying state/blockReason/substatus/icon as an attribute break-out builds no attribute (${rewritten} lists rewritten, ${handlers} onmouseover)`);
  await page.unroute("**/api/sessions*");
  // A pane printing a hostile compacting line under an agent process (node).
  execFileSync("tmux", ["send-keys", "-t", tmuxName(beta), `node ${join(env.ws, "compact.js")}`, "Enter"], { stdio: "ignore" });
  r.ok(await until(async () => /compacting/i.test(await page.locator(`.dk[data-sid="${beta}"] .dk-sub`).innerText()), 15000), `card: the pane's compacting line reads as compacting (${await page.locator(`.dk[data-sid="${beta}"] .dk-sub`).innerText()})`);
  const sub = await page.locator(`.dk[data-sid="${beta}"] .dk-sub`).innerText();
  r.ok(!sub.includes("<img") && (await page.locator(`.dk[data-sid="${beta}"] .dk-sub *`).count()) === 0, `card: the hostile parentheses never reach the card (${JSON.stringify(sub)})`);
  execFileSync("tmux", ["send-keys", "-t", tmuxName(beta), "C-c"], { stdio: "ignore" });
  await safe("deck card");

  // ── reload: the dashboard still paints ──────────────────────────────────
  await page.reload({ waitUntil: "domcontentloaded" });
  r.ok(await until(async () => (await page.locator('.dk[data-sid="alpha"]').count()) === 1 && (await page.locator(`.dk[data-sid="${beta}"]`).count()) === 1, 15000), "after reload: the deck paints both cards");
  await page.locator('.dk[data-sid="alpha"]').click();
  if (!(await page.locator(".chat .ci-md").count())) { const btn = page.locator("#af-chat-btn"); if (await btn.count()) await btn.click(); else await page.locator(".wh-tab", { hasText: "Chat" }).click(); }
  r.ok(await until(async () => (await page.locator(".chat .ci-md", { hasText: "Legit heading" }).count()) > 0, 15000), "after reload: the chat paints the conversation again");
  await wait(500);
  await safe("after reload");

  // ── vim: a file name with shell syntax ──────────────────────────────────
  await page.evaluate(() => localStorage.setItem("hadron-editor", "vim"));
  await page.locator('.dk[data-sid="alpha"]').click();
  await page.locator(".af[data-art-idx]", { hasText: "x$(touch PWNED).md" }).click();
  await page.locator(".md-toggle").first().waitFor({ state: "visible", timeout: 10000 });
  await page.locator(".md-toggle").first().click();
  const vimSession = () => { try { return execFileSync("tmux", ["ls", "-F", "#{session_name}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").find((n) => n.startsWith(tmuxName("alpha")) && n.includes("-vim-")); } catch { return null; } };
  r.ok(await until(async () => !!vimSession()), "vim: an editor session opens for the file");
  const paneHas = () => { try { return execFileSync("tmux", ["capture-pane", "-p", "-t", vimSession()], { encoding: "utf-8" }).includes("vim target"); } catch { return false; } };
  r.ok(await until(async () => paneHas(), 15000), "vim: the file named `x$(touch PWNED).md` is open in vim (its content on screen)");
  r.ok(pwnedFiles().length === 0 && !readdirSync(env.ws).includes("PWNED"), `vim: no PWNED file — the name was one shell word (${pwnedFiles().join(", ") || "none"})`);
  await page.locator(".md-toggle").first().click();

  r.ok(pwnedFiles().length === 0, "no HIDDEN / PWNED file anywhere a payload could have written one");
  r.ok(pageErrors.length === 0, `no page errors (${pageErrors.join("; ") || "none"})`);
} catch (e) {
  r.fail(`unexpected error: ${e.stack || e}`);
} finally {
  if (browser) try { await browser.close(); } catch {}
  env.stop();
}
process.exit(r.finish() ? 0 : 1);
