/**
 * Integration tests for POST /api/sessions/:id/message + `hadron message` (CLI).
 *
 * The route's contract: text lands in the pane INTACT (multiline + special chars,
 * via tmux load-buffer → bracketed paste-buffer), Enter is a separate keystroke,
 * and nothing leaks (tmux buffers, temp dirs).
 *
 * Self-contained: boots its own Hadron server on a throwaway workspace + port,
 * runs assertions over HTTP and tmux capture-pane, then tears everything down.
 *
 * Run: node test/unit/test-message.js
 * Requires: tmux on PATH.
 */
import "./hadron-home.js"; // private HADRON_HOME before any server spawns
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { privateTmux, trackChild, trackDir } from "./private-tmux.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
// Random high port — never 3000 (production), never the other suites' fixed ports.
const PORT = 4600 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

const WS = mkdtempSync(join(tmpdir(), "hadron-msgtest-"));
// Private tmux server for this suite's Hadron (and every tmux call it makes) — never the shared one.
const PT = privateTmux(WS);
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
let server, TOKEN;

const POST = (p, body) => fetch(`${BASE}${p}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "x-hadron-token": TOKEN, "Origin": BASE },
  body: JSON.stringify(body ?? {}),
});

async function createAgent(name) {
  const r = await POST("/api/sessions", { name, launchCommand: "shell" });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status}`);
  const id = (await r.json()).id;
  // tmux 3.4 sizes a new detached session from the server's LATEST client (a tiny
  // hidden web terminal on the developer's tmux → 10x5 panes where readline
  // hard-wraps). Give this throwaway pane a real width for capture-pane.
  try { PT.tmux(["resize-window", "-t", `hadron-${WS_NAME}-${id}`, "-x", "120", "-y", "30"], { stdio: "ignore" }); } catch {}
  return id;
}

const paneOf = (agentId) => `hadron-${WS_NAME}-${agentId}`;
function capturePane(agentId) {
  // -J joins wrapped screen rows back into logical lines — a long shell prompt
  // (e.g. CI's runner@host:path$) can push pasted line 1 past 80 cols.
  try {
    return PT.tmux(["capture-pane", "-t", paneOf(agentId), "-p", "-J"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; }
}
// Discard whatever is sitting unsubmitted on the prompt between checks.
function clearPrompt(agentId) {
  PT.tmux(["send-keys", "-t", paneOf(agentId), "C-c"]);
}
function listBuffers() {
  try {
    return PT.tmux(["list-buffers", "-F", "#{buffer_name}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; }
}
// The server's TMPDIR: its hadron-msg-* paste dirs land here, so the leak check
// sees this server's and no other run's.
const STMP = trackDir(mkdtempSync(join(tmpdir(), "hadron-msgtmp-")));
function tmpLeaks() {
  return readdirSync(STMP).filter((n) => n.startsWith("hadron-msg-"));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// runs OUTSIDE any tmux pane (TMUX unset) → no whoami, no sender attribution
function hadron(args, opts = {}) {
  return execFileSync("node", [join(REPO, "bin", "hadron.js"), ...args], {
    encoding: "utf-8",
    env: { ...process.env, HADRON_PORT: String(PORT), HADRON_TOKEN: TOKEN, TMUX: "" },
    ...opts,
  });
}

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
  // Baseline leak sets — assert no NEW leaks, so a concurrent run can't false-fail us.
  const tmpBefore = new Set(tmpLeaks());

  server = trackChild(spawn("node", [join(REPO, "server", "index.js"), WS], {
    env: { ...process.env, ...PT.env, PORT: String(PORT), HADRON_HOST: "127.0.0.1", TMPDIR: STMP },
    stdio: ["ignore", "pipe", "pipe"],
  }));
  server.stderr.on("data", (d) => process.env.DEBUG && console.error(`[server] ${d}`));
  await waitForServer();
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();

  const A = await createAgent("msg-a");    // delivery happy paths (API + CLI)
  const DEAD = await createAgent("msg-dead"); // 409: agent exists, tmux gone
  await sleep(500); // let the shells paint their prompts

  console.log("\n[multiline + special chars, enter:false]");
  {
    // Every class send-keys -l historically mangled: quotes, $(), backticks,
    // : = #, backslash, a leading dash, across 3+ lines.
    const payload = [
      `key: value = ok # not "a comment" 'quoted'`,
      "-leading-dash $(echo INJECTED) `echo INJECTED` \\back\\slash",
      "third line survives intact",
    ].join("\n");
    const r = await POST(`/api/sessions/${A}/message`, { text: payload, enter: false, force: true });
    const j = await r.json();
    ok(r.status === 200 && j.ok === true, "POST → 200 {ok:true}");
    ok(j.bytes === Buffer.byteLength(payload), `bytes echoes payload size (${j.bytes})`);
    await sleep(400);
    const pane = capturePane(A);
    ok(pane.includes(`key: value = ok # not "a comment" 'quoted'`), "line 1 intact (: = # \" ')");
    ok(pane.includes("-leading-dash $(echo INJECTED) `echo INJECTED` \\back\\slash"), "line 2 intact (leading -, $(), backticks, backslash)");
    ok(pane.includes("third line survives intact"), "line 3 intact (multiline did not truncate)");
    ok(!/^INJECTED$/m.test(pane), "nothing executed — bracketed paste held the multiline text on the prompt");
    clearPrompt(A);
  }

  console.log("\n[enter:true submits]");
  {
    const r = await POST(`/api/sessions/${A}/message`, { text: "echo hadron-msg-ok", force: true });
    ok(r.status === 200, "POST (enter default true) → 200");
    await sleep(600); // paste + 250ms Enter delay + shell echo
    ok(/^hadron-msg-ok$/m.test(capturePane(A)), "command OUTPUT in pane — Enter submitted after the paste");
  }

  console.log("\n[shell prompt refused — the agent has exited, its pane is zsh/bash]");
  {
    // 2026-09 field report: a 937-byte deliverable was "delivered" straight
    // into zsh (agent's claude had exited) and lost; a message with backticks
    // or ; would have executed in the target cwd. Default = refuse, 409.
    const marker = "echo SHELL-ATE-THIS";
    const r = await POST(`/api/sessions/${A}/message`, { text: marker });
    const j = await r.json();
    ok(r.status === 409 && /not running/.test(j.error) && /force/.test(j.error), `bare shell pane → 409 naming the shell + the force escape hatch (${j.shell})`);
    ok(/^(bash|zsh|sh|fish)$/.test(j.shell || ""), "response carries the foreground shell name");
    await sleep(500);
    ok(!capturePane(A).includes("SHELL-ATE-THIS"), "nothing was pasted into the shell");
    const cli = (() => { try { hadron(["message", A, marker], { stdio: ["ignore", "pipe", "pipe"] }); return null; } catch (e) { return { status: e.status, stderr: String(e.stderr) }; } })();
    ok(cli && cli.status !== 0 && /not running/.test(cli.stderr), "CLI without --force exits non-zero with the server's reason (no 'delivered N bytes' lie)");
    ok(!capturePane(A).includes("SHELL-ATE-THIS"), "…and still nothing reached the pane");
    for (const bad of ["false", "true", 1, [], {}]) {
      const rb = await POST(`/api/sessions/${A}/message`, { text: marker, force: bad });
      ok(rb.status === 400, `non-boolean force ${JSON.stringify(bad)} → 400 (truthy strings/objects must not bypass the guard)`);
    }
    await sleep(300);
    ok(!capturePane(A).includes("SHELL-ATE-THIS"), "nothing pasted by the malformed-force probes");
    const rf = await POST(`/api/sessions/${A}/message`, { text: "echo SHELL-FORCED", force: true });
    ok(rf.status === 200, "force:true → 200 (explicit shell delivery still possible)");
    await sleep(600);
    ok(/^SHELL-FORCED$/m.test(capturePane(A)), "forced text executed in the shell");
  }

  console.log("\n[validation]");
  {
    const r404 = await POST("/api/sessions/no-such-agent/message", { text: "hi" });
    ok(r404.status === 404, "unknown session id → 404");
    PT.tmux(["kill-session", "-t", paneOf(DEAD)]);
    const r409 = await POST(`/api/sessions/${DEAD}/message`, { text: "hi" });
    const j409 = await r409.json();
    ok(r409.status === 409 && /not running/.test(j409.error), "agent without a live tmux session → 409 with clear error");
    const r400a = await POST(`/api/sessions/${A}/message`, { text: "" });
    const r400b = await POST(`/api/sessions/${A}/message`, { text: 42 });
    ok(r400a.status === 400 && r400b.status === 400, "empty / non-string text → 400");
  }

  console.log("\n[CLI: hadron message]");
  {
    const out = hadron(["message", A, "echo hadron-cli-ok", "--force"]);
    ok(/delivered \d+ bytes/.test(out), "CLI reports delivered bytes");
    await sleep(600);
    ok(/^hadron-cli-ok$/m.test(capturePane(A)), "CLI positional text landed and submitted");

    // stdin path: `cat brief.md | hadron message <id> -`
    const brief = "stdin line one\nstdin line two with $(echo INJECTED)\nstdin line three";
    hadron(["message", A, "-", "--no-enter", "--force"], { input: brief });
    await sleep(400);
    const pane = capturePane(A);
    ok(pane.includes("stdin line two with $(echo INJECTED)") && pane.includes("stdin line three"), "stdin-piped multiline text landed intact");
    ok(!/^INJECTED$/m.test(pane), "--no-enter left it unsubmitted");
    clearPrompt(A);
  }

  console.log("\n[endpoint is attribution-agnostic]");
  {
    // Sender attribution is composed CLIENT-side by `hadron message` (agent-ops
    // spec M2) — the route itself must deliver text VERBATIM, never prefix it.
    const r = await POST(`/api/sessions/${A}/message`, { text: "verbatim-attr-probe", enter: false, force: true });
    ok(r.status === 200, "plain POST → 200");
    await sleep(400);
    const pane = capturePane(A);
    ok(pane.includes("verbatim-attr-probe"), "text arrived verbatim");
    ok(!pane.includes("[hadron message from"), "no attribution prefix added by the server");
    clearPrompt(A);
  }

  console.log("\n[no leaks]");
  {
    ok(!listBuffers().includes("hadron-msg-"), "no hadron-msg-* tmux buffers left behind (-d reclaimed them)");
    const leaked = tmpLeaks().filter((n) => !tmpBefore.has(n));
    ok(leaked.length === 0, `no temp dirs left behind${leaked.length ? ` (leaked: ${leaked.join(", ")})` : ""}`);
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
