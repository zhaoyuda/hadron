/**
 * Integration tests for POST /api/sessions/:id/upload (paste-to-upload images).
 *
 * The route's contract: raw image bytes + a whitelisted image Content-Type in,
 * file saved verbatim under <workspace>/.hadron/uploads/<agentId>/, absolute
 * path out. The client supplies no path — wrong type 415, empty body 400,
 * unknown session 404, no token 401, >12mb 413.
 *
 * Self-contained: boots its own Hadron server on a throwaway workspace + port,
 * runs assertions over HTTP and the filesystem, then tears everything down.
 *
 * Run: node test/unit/test-upload.js
 * Requires: tmux on PATH.
 */
import "./hadron-home.js"; // private HADRON_HOME before any server spawns
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join, dirname, isAbsolute } from "path";
import { fileURLToPath } from "url";
import { privateTmux, trackChild } from "./private-tmux.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
// Random high port — never 3000 (production), never the other suites' ranges.
const PORT = 5100 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

const WS = mkdtempSync(join(tmpdir(), "hadron-uploadtest-"));
// Private tmux server for this suite's Hadron (and every tmux call it makes) — never the shared one.
const PT = privateTmux(WS);
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
let server, TOKEN;

// 1x1 transparent PNG — real bytes so the saved file is a valid image.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

const upload = (path, body, contentType, extraHeaders = {}) => fetch(`${BASE}${path}`, {
  method: "POST",
  headers: { "Content-Type": contentType, "x-hadron-token": TOKEN, "Origin": BASE, ...extraHeaders },
  body,
});

async function createAgent(name) {
  const r = await fetch(`${BASE}/api/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-hadron-token": TOKEN, "Origin": BASE },
    body: JSON.stringify({ name, launchCommand: "shell" }),
  });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  return (await r.json()).id;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/api/sessions`); if (r.ok) return; } catch {}
    await sleep(200);
  }
  throw new Error("server did not start");
}

// Called after the Hadron server is killed: the private tmux server goes whole.
function killTmux() { PT.kill(); }

async function main() {
  server = trackChild(spawn("node", [join(REPO, "server", "index.js"), WS], {
    env: { ...process.env, ...PT.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  }));
  server.stderr.on("data", (d) => process.env.DEBUG && console.error(`[server] ${d}`));
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();

  const A = await createAgent("upload-a");

  console.log("\n[png happy path]");
  {
    const r = await upload(`/api/sessions/${A}/upload`, PNG, "image/png");
    const j = await r.json();
    ok(r.status === 200 && j.ok === true, "POST png → 200 {ok:true}");
    ok(j.bytes === PNG.length, `bytes echoes payload size (${j.bytes})`);
    ok(isAbsolute(j.path || ""), "response path is absolute");
    ok((j.path || "").startsWith(join(WS, ".hadron", "uploads", A) + "/"), "path is inside <workspace>/.hadron/uploads/<agentId>/");
    ok(/\/img-\d+-[a-z0-9]{4}\.png$/.test(j.path || ""), `filename matches img-<ts>-<rand>.png (${(j.path || "").split("/").pop()})`);
    let onDisk = null;
    try { onDisk = readFileSync(j.path); } catch {}
    ok(onDisk && onDisk.equals(PNG), "bytes on disk match the uploaded payload exactly");
  }

  console.log("\n[content-type → extension]");
  {
    const r = await upload(`/api/sessions/${A}/upload`, PNG, "image/jpeg");
    const j = await r.json();
    ok(r.status === 200 && /\.jpg$/.test(j.path || ""), "image/jpeg saves with a .jpg extension");
  }

  console.log("\n[rejections]");
  {
    const r415 = await upload(`/api/sessions/${A}/upload`, Buffer.from("<svg/>"), "image/svg+xml");
    ok(r415.status === 415, "non-whitelisted image type (svg) → 415");
    const r415b = await upload(`/api/sessions/${A}/upload`, Buffer.from("hello"), "text/plain");
    ok(r415b.status === 415, "non-image content-type → 415");
    const r400 = await upload(`/api/sessions/${A}/upload`, Buffer.alloc(0), "image/png");
    ok(r400.status === 400, "empty body → 400");
    const r404 = await upload(`/api/sessions/no-such-agent/upload`, PNG, "image/png");
    ok(r404.status === 404, "unknown session id → 404");
    const r401 = await fetch(`${BASE}/api/sessions/${A}/upload`, {
      method: "POST", headers: { "Content-Type": "image/png" }, body: PNG,
    });
    ok(r401.status === 401, "no token → 401 (mutating route is guarded)");
    const big = Buffer.alloc(13 * 1024 * 1024, 1);
    const rBig = await upload(`/api/sessions/${A}/upload`, big, "image/png");
    ok(rBig.status === 413, `oversize body (13mb > 12mb limit) → 413 (got ${rBig.status})`);
  }

  console.log("\n[non-image files: X-Upload-Ext]");
  {
    const TXT = Buffer.from("第一行\nline two\n");
    const r = await upload(`/api/sessions/${A}/upload`, TXT, "application/octet-stream", { "X-Upload-Ext": "md" });
    const j = await r.json();
    ok(r.status === 200 && /\/file-\d+-[a-z0-9]{4}\.md$/.test(j.path || "") && (j.path || "").startsWith(join(WS, ".hadron", "uploads", A) + "/"), `octet-stream + X-Upload-Ext md → file-<ts>-<rand>.md in the agent's uploads (${(j.path || "").split("/").pop()})`);
    ok(readFileSync(j.path).equals(TXT) && j.bytes === TXT.length, "…bytes on disk match");
    const rPdf = await upload(`/api/sessions/${A}/upload`, Buffer.from("%PDF-1.4"), "application/pdf", { "X-Upload-Ext": "PDF" });
    ok(rPdf.status === 200 && /\.pdf$/.test((await rPdf.json()).path || ""), "application/pdf + PDF (case folded) → .pdf");
    const rTxt = await upload(`/api/sessions/${A}/upload`, TXT, "text/plain", { "X-Upload-Ext": "txt" });
    ok(rTxt.status === 200 && /\.txt$/.test((await rTxt.json()).path || ""), "text/plain + txt → .txt");
    for (const bad of ["html", "svg", "htm", "exe", "a.b", "../x", "toolongext", ""]) {
      const rb = await upload(`/api/sessions/${A}/upload`, TXT, "application/octet-stream", bad ? { "X-Upload-Ext": bad } : {});
      ok(rb.status === 415, `X-Upload-Ext ${JSON.stringify(bad)} → 415 (got ${rb.status})`);
    }
    const rNoExt = await upload(`/api/sessions/${A}/upload`, Buffer.alloc(13 * 1024 * 1024, 65), "text/plain");
    ok(rNoExt.status === 415, `a header-less text/plain body over 12 MB is still 415, never read (got ${rNoExt.status})`);
    const rBigF = await upload(`/api/sessions/${A}/upload`, Buffer.alloc(13 * 1024 * 1024, 65), "application/octet-stream", { "X-Upload-Ext": "txt" });
    ok(rBigF.status === 413, `a 13 MB file → 413 (got ${rBigF.status})`);
    const rImg = await upload(`/api/sessions/${A}/upload`, PNG, "image/png", { "X-Upload-Ext": "txt" });
    const ji = await rImg.json();
    ok(rImg.status === 200 && /\/img-\d+-[a-z0-9]{4}\.png$/.test(ji.path || ""), "an image ignores X-Upload-Ext (img-…png)");
    const rSvg = await upload(`/api/sessions/${A}/upload`, Buffer.from("<svg/>"), "image/svg+xml", { "X-Upload-Ext": "txt" });
    ok(rSvg.status === 415, "svg with X-Upload-Ext txt → still 415");
    const rJson = await upload(`/api/sessions/${A}/upload`, Buffer.from("{}"), "application/json", { "X-Upload-Ext": "json" });
    ok(rJson.status === 415, `application/json is not an upload type (the client sends octet-stream) → 415 (got ${rJson.status})`);
  }

  console.log("\n[uploads accumulate, never clobber]");
  {
    const r1 = await upload(`/api/sessions/${A}/upload`, PNG, "image/png");
    const r2 = await upload(`/api/sessions/${A}/upload`, PNG, "image/png");
    const [j1, j2] = [await r1.json(), await r2.json()];
    ok(j1.path !== j2.path, "two uploads get distinct paths");
    ok(statSync(j1.path).isFile() && statSync(j2.path).isFile(), "both files exist on disk");
  }

  console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} passed, ${failed} failed`);
}

main()
  .catch((e) => { console.error(e); failed++; })
  .finally(() => {
    if (server) try { server.kill("SIGKILL"); } catch {}
    killTmux();
    try { rmSync(WS, { recursive: true, force: true }); } catch {}
    process.exit(failed === 0 ? 0 : 1);
  });
