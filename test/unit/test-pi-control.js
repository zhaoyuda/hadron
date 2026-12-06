/**
 * Pi's control channel — server/pi-control.js + POST /api/hook/pi-control and
 * what rides on it: the outbox / `hadron message` delivery for Pi agents,
 * /interrupt, POST /api/sessions/:id/pi/setting, the `piControl` wire field.
 *
 * Pure: validatePiInfo / validatePiPoll / validatePiCommand, the long-poll
 * registry (createPiControl): hold + answer, command → result, a command
 * never picked up (notDelivered) vs picked up and unanswered (noAnswer), a
 * restarted Pi (pid change) fails what the old one was asked, drop.
 *
 * Live, at the REAL tmux boundary (private socket): fixtures/pi/fake-pi.mjs
 * runs as `pi` in the agent's pane and loads Hadron's REAL extension
 * (extensions/pi/hadron.ts) with a fake of Pi's API — the extension's events
 * and long poll reach the server, the server's claim check passes for it, and
 * every command lands as a Pi API call (logged), never as keystrokes. A Pi
 * whose extension cannot poll (--noctl, an older extension) gets the paste
 * path, a 409 from /interrupt and /pi/setting, and a doctor note.
 *
 * Run: node test/unit/test-pi-control.js      Requires: tmux on PATH.
 */
import "./hadron-home.js";
import { spawn, execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync, copyFileSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { createServer } from "net";
import { createPiControl, validatePiInfo, validatePiPoll, validatePiCommand, piTypedOnly } from "../../server/pi-control.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..");
let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 100) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(step); }
}

// ── pure ────────────────────────────────────────────────────────────────────
console.log("1. validation");
{
  const info = validatePiInfo({ models: [{ provider: "openai", id: "gpt-4o", name: "GPT\u001b[31m 4o ", reasoning: true }, { provider: "bad provider", id: "x" }, { provider: "a", id: "b".repeat(200) }, null], model: { provider: "openai", id: "gpt-4o" }, thinking: "high" });
  ok(info.models.length === 1 && info.models[0].name === "GPT [31m 4o" && info.models[0].reasoning === true, `models: bad ids dropped, names cleaned (${JSON.stringify(info.models)})`);
  ok(info.model?.id === "gpt-4o" && info.thinking === "high", "model + thinking kept");
  ok(validatePiInfo({ thinking: "turbo", model: { provider: "x y", id: "z" } }).thinking === null && validatePiInfo({ model: { provider: "x y" } }).model === null, "an unknown level / a bad model → null, never echoed");
  ok(validatePiInfo({ models: Array.from({ length: 300 }, (_, i) => ({ provider: "p", id: `m${i}` })) }).models.length === 200, "at most 200 models");
  ok(validatePiInfo("x") === null, "non-object info → null");
  ok(validatePiPoll({ pane: "1", pid: 5 }).error && validatePiPoll({ pane: "%1", pid: -1 }).error && validatePiPoll({ pane: "%1", pid: 5, results: {} }).error && validatePiPoll(null).error, "pane %N, positive pid, results an array");
  const p = validatePiPoll({ pane: "%3", pid: 77, results: [{ id: "c1", ok: true, value: { as: "steer", level: "max", x: 1 } }, { id: "c2", ok: false, error: "nope\x07" }, { id: "bad id!", ok: true }, { id: "c3" }] });
  ok(p.pane === "%3" && p.pid === 77 && p.info === undefined, "pane, pid; no info → undefined");
  ok(p.results.length === 3 && p.results[0].value.as === "steer" && p.results[0].value.level === "max" && !("x" in p.results[0].value), "results: value allowlisted, a bad id dropped");
  ok(p.results[1].error === "nope" && p.results[2].ok === false && p.results[2].error === "Pi refused it", "an error is cleaned; no ok → refused");
  ok(validatePiPoll({ pane: "%1", pid: 1, results: Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, ok: true })) }).results.length === 20, "at most 20 results");
  ok(validatePiCommand("send", { text: "" }).error && validatePiCommand("send", { text: "hi" }).text === "hi", "send needs text");
  ok(validatePiCommand("model", { provider: "openai", model: "a b" }).error && validatePiCommand("model", { provider: "openai", model: "gpt-4o" }).model === "gpt-4o", "model ids checked");
  ok(validatePiCommand("thinking", { level: "turbo" }).error && validatePiCommand("thinking", { level: "off" }).level === "off", "thinking level from the list");
  ok(validatePiCommand("abort").op === "abort" && validatePiCommand("rm").error, "abort; unknown op refused");
  ok(piTypedOnly("/tree") && piTypedOnly("  !ls") && !piTypedOnly("fix /tmp/x") && !piTypedOnly("hello"), "Pi's own commands and bash lines are typed, prose is sent");
}

console.log("\n2. the long-poll registry");
const keepAlive = setInterval(() => {}, 1000); // the registry's timers are unref'd
{
  let t = 1000;
  const pc = createPiControl({ now: () => t, holdMs: 300 });
  const answers = [];
  const poll = (body, onClose) => new Promise((res) => pc.poll("a", { pane: "%1", pid: 10, results: [], ...body }, (b) => { answers.push(b); res(b); }, onClose));
  ok(!pc.connected("a") && pc.info("a") === null, "nothing polled → not connected");
  const first = await poll({});
  ok(first.needInfo === true && first.commands.length === 0, "a poll without info is answered at once, asking for it");
  const info = { models: [{ provider: "p", id: "m", name: "m", reasoning: false }], model: { provider: "p", id: "m" }, thinking: "low" };
  const held = poll({ info });
  ok(pc.connected("a") && pc.info("a")?.thinking === "low", "a held poll → connected, info kept");
  const cmd = pc.command("a", "thinking", { level: "high" }, { timeoutMs: 2000 });
  const got = await held;
  ok(got.commands.length === 1 && got.commands[0].op === "thinking" && got.commands[0].level === "high" && !got.needInfo, "a command answers the held poll at once");
  poll({ results: [{ id: got.commands[0].id, ok: true, value: { level: "high" } }] });
  const r = await cmd;
  ok(r.ok && r.value.level === "high", "the next poll's result resolves the command");
  // Held → empty answer after holdMs.
  const before = answers.length;
  await sleep(400);
  ok(answers.length === before + 1 && answers.at(-1).commands.length === 0, "a quiet hold is answered empty after holdMs");
  // No poll waiting and the last one older than the gap → not connected.
  t += 6000;
  ok(!pc.connected("a"), "no poll for more than the gap → not connected");
  ok((await pc.command("a", "abort")).notConnected === true, "…a command then says notConnected");
  // A command queued while the extension is between polls but never picked up → notDelivered.
  t += 0;
  const pc2 = createPiControl({ now: () => t, holdMs: 300 });
  pc2.poll("b", { pane: "%2", pid: 20, results: [], info }, () => {}, (fn) => fn()); // closed at once
  const nd = await pc2.command("b", "abort", {}, { timeoutMs: 150 });
  ok(nd.notDelivered === true && !nd.noAnswer, "queued, never handed out → notDelivered (safe to paste instead)");
  // Handed out, never answered → noAnswer.
  let handed = null;
  pc2.poll("b", { pane: "%2", pid: 20, results: [] }, (b) => { handed = b; });
  const na = await pc2.command("b", "send", { text: "x" }, { timeoutMs: 150 });
  ok(handed?.commands?.[0]?.op === "send" && na.noAnswer === true, "handed out, no result → noAnswer (may or may not have landed)");
  // A pid change: what the old Pi was handed fails, what it was never handed goes to the new one.
  let h2 = null;
  pc2.poll("b", { pane: "%2", pid: 20, results: [] }, (b) => { h2 = b; });
  const lost = pc2.command("b", "abort", {}, { timeoutMs: 2000 });
  await sleep(10);
  const carried = pc2.command("b", "thinking", { level: "low" }, { timeoutMs: 2000 }); // between polls: queued
  let h3 = null;
  pc2.poll("b", { pane: "%2", pid: 21, results: [], info }, (b) => { h3 = b; });
  const lr = await lost;
  ok(h2?.commands?.length === 1 && lr.ok === false && lr.noAnswer && /restarted/.test(lr.error), "another pid in the pane: what the old Pi was handed → noAnswer");
  ok(h3?.commands?.length === 1 && h3.commands[0].op === "thinking", "…what it was never handed goes to the new Pi");
  pc2.poll("b", { pane: "%2", pid: 21, results: [{ id: h3.commands[0].id, ok: true }] }, () => {});
  ok((await carried).ok === true, "…and resolves with the new Pi's result");
  // A second poll from the same pid answers the first one, flagged replaced, without the queue.
  let firstAns = null, secondAns = null;
  pc2.poll("b", { pane: "%2", pid: 21, results: [] }, (b) => { firstAns = b; });
  pc2.poll("b", { pane: "%2", pid: 21, results: [] }, (b) => { secondAns = b; });
  ok(firstAns && firstAns.replaced === true && firstAns.commands.length === 0 && !secondAns, "a second poll replaces the first (answered replaced, the second held)");
  const toSecond = pc2.command("b", "abort", {}, { timeoutMs: 2000 });
  ok(secondAns?.commands?.length === 1 && !secondAns.replaced, "…commands go to the poll that holds now");
  // The extension's final POST (Pi tearing it down): results land, answered at once, nothing held.
  let fin = null;
  pc2.poll("b", { pane: "%2", pid: 21, results: [{ id: secondAns.commands[0].id, ok: true }], final: true }, (b) => { fin = b; });
  ok((await toSecond).ok === true && fin && fin.commands.length === 0 && !pc2.connected("b"), "a final POST reports results, is answered at once, holds nothing");
  let stale = null;
  pc2.poll("b", { pane: "%2", pid: 99, results: [], final: true }, (b) => { stale = b; });
  pc2.poll("b", { pane: "%2", pid: 21, results: [] }, () => {});
  ok(stale && pc2.connected("b"), "…a final POST from another pid changes nothing");
  // Pi could not take it (compacting / no model / no credentials) → notDelivered: the caller types it.
  let h4 = null;
  pc2.poll("b", { pane: "%2", pid: 21, results: [] }, (b) => { h4 = b; });
  const nt = pc2.command("b", "send", { text: "y" }, { timeoutMs: 2000 });
  pc2.poll("b", { pane: "%2", pid: 21, results: [{ id: h4.commands[0].id, ok: false, notTaken: true, error: "Pi is compacting the conversation" }] }, () => {}, (fn) => fn()); // closed: nothing held
  const ntr = await nt;
  ok(ntr.notDelivered === true && !ntr.noAnswer && /compacting/.test(ntr.error), "a result Pi did not take → notDelivered");
  // More queued than one poll can report: handed out RESULTS_MAX at a time.
  const many = Array.from({ length: 25 }, () => pc2.command("b", "abort", {}, { timeoutMs: 2000 }));
  let batch = null;
  pc2.poll("b", { pane: "%2", pid: 21, results: [] }, (b) => { batch = b; });
  ok(batch?.commands?.length === 20, `at most 20 commands per answer (${batch?.commands?.length})`);
  let batch2 = null;
  pc2.poll("b", { pane: "%2", pid: 21, results: batch.commands.map((c) => ({ id: c.id, ok: true })) }, (b) => { batch2 = b; });
  ok(batch2?.commands?.length === 5, "…the rest on the next poll");
  pc2.poll("b", { pane: "%2", pid: 21, results: batch2.commands.map((c) => ({ id: c.id, ok: true })) }, () => {}, (fn) => fn());
  ok((await Promise.all(many)).every((x) => x.ok), "…all 25 resolved");
  // drop
  const dropped = pc2.command("b", "abort", {}, { timeoutMs: 2000 });
  await sleep(10);
  pc2.drop("b");
  const dr = await dropped;
  ok(dr.ok === false && dr.notDelivered && !pc2.connected("b"), "drop fails the pending command (never handed: notDelivered) and forgets the channel");
  ok((await pc.command("a", "fly")).error === "unknown command", "an invalid command is refused before anything");
}
clearInterval(keepAlive);

// ── live ────────────────────────────────────────────────────────────────────
const T = mkdtempSync(join(tmpdir(), "hadron-picontrol-"));
const PORT = await new Promise((res, rej) => {
  const srv = createServer(); srv.on("error", rej);
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => res(port)); });
});
const BASE = `http://127.0.0.1:${PORT}`;
const SOCK = join(T, "tmux.sock");
const HOME = join(T, "home");
const FIX = join(T, "bin");
const WS = join(T, "ws");
const PROJ = join(WS, "proj");
const SCREENS = join(T, "screens");
const LOG = join(T, "pi.log"), OLOG = join(T, "pi-old.log");
const WS_NAME = WS.split("/").pop().replace(/[^a-zA-Z0-9_-]/g, "");
for (const d of [HOME, FIX, PROJ, SCREENS, join(WS, ".hadron"), join(T, "piagent")]) mkdirSync(d, { recursive: true });
for (const n of ["idle", "working", "done", "confirm"]) copyFileSync(join(__dirname, "fixtures", "pi", `${n}.txt`), join(SCREENS, `${n}.txt`));
const FAKE = join(__dirname, "fixtures", "pi", "fake-pi.mjs");
const wrapper = (name, extra) => {
  const f = join(FIX, name);
  writeFileSync(f, `#!/usr/bin/env bash\nexec -a pi "${process.execPath}" --experimental-strip-types --no-warnings "${FAKE}" "$@" ${extra}\n`);
  chmodSync(f, 0o755);
  return f;
};
writeFileSync(join(WS, ".hadron", "config.json"), JSON.stringify({
  name: "picontrol", groups: ["Workers"],
  launchers: { "pi-fix": { argv: [wrapper("pi-fix", ""), LOG, SCREENS], kind: "pi" }, "pi-old": { argv: [wrapper("pi-old", "--noctl"), OLOG, SCREENS], kind: "pi" } },
  launchCommand: "pi-fix",
}, null, 2));

const tenv = { ...process.env, HOME };
delete tenv.TMUX;
function tmuxSafe(args) { try { return execFileSync("tmux", ["-S", SOCK, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], env: tenv }).trim(); } catch { return null; } }
const paneOf = (id) => `hadron-${WS_NAME}-${id}`;
const paneCmd = (id) => tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_current_command}"]);
const read = (f) => (existsSync(f) ? readFileSync(f, "utf-8") : "");

let server, TOKEN, serverLog = "";
const H = () => ({ "Content-Type": "application/json", "x-hadron-token": TOKEN, Origin: BASE });
const api = async (method, p, body, headers = H()) => {
  const r = await fetch(`${BASE}${p}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json };
};
const listed = async (id) => (await api("GET", "/api/sessions")).json.find((s) => s.id === id);
const doctorRow = async (id) => (await (await fetch(`${BASE}/api/doctor`, { headers: { "x-hadron-token": TOKEN } })).json()).agents.find((a) => a.id === id)?.finding || {};

async function startServer() {
  const env = {
    ...process.env, PORT: String(PORT), HOME, SHELL: "/bin/bash", PATH: `${FIX}:${process.env.PATH}`,
    HADRON_TMUX_SOCKET: SOCK, HADRON_BOOT_ID: "picontrol-boot", HADRON_PI: "/nonexistent/pi", PI_CODING_AGENT_DIR: join(T, "piagent"),
    HADRON_PI_CONTROL_HOLD_MS: "1500",
    INVOCATION_ID: "", XPC_SERVICE_NAME: "",
  };
  delete env.TMUX; delete env.TMUX_PANE;
  server = spawn("node", [join(REPO, "server", "index.js"), WS], { env, stdio: ["ignore", "pipe", "pipe"] });
  server.stdout.on("data", (d) => { serverLog += d; });
  server.stderr.on("data", (d) => { serverLog += d; });
  if (!await until(async () => { try { return (await fetch(`${BASE}/api/health`)).ok; } catch { return false; } }, 10000)) throw new Error("server did not start");
  TOKEN = readFileSync(join(WS, ".hadron", "token"), "utf-8").trim();
}

async function live() {
  await startServer();
  console.log("\n3. the extension connects");
  const r = await api("POST", "/api/sessions", { name: "pa", cwd: PROJ, launchCommand: "pi-fix", group: "Workers", autostart: true });
  if (r.status !== 201) throw new Error(`agent create failed: ${r.status} ${JSON.stringify(r.json)}`);
  const id = r.json.id;
  ok(await until(() => paneCmd(id) === "pi", 15000), `the pane runs pi (${paneCmd(id)})`);
  const pc = await until(async () => { const s = await listed(id); return s?.piControl?.connected && s.piControl; }, 15000);
  ok(pc && pc.models.length === 3 && pc.model?.id === "gpt-4o-mini" && pc.thinking === "medium" && pc.levels.includes("xhigh"), `piControl on the token list: models, model, thinking, levels (${JSON.stringify(pc)?.slice(0, 160)})`);
  const anon = (await (await fetch(`${BASE}/api/sessions`)).json()).find((s) => s.id === id);
  ok(anon && !("piControl" in anon), "…not on the open list");
  ok(await until(async () => ["idle", "done"].includes((await listed(id))?.state), 8000), "the agent reads at the prompt");
  const noTok = await api("POST", "/api/hook/pi-control", { pane: "%0", pid: process.pid }, { "Content-Type": "application/json" });
  ok(noTok.status === 401, `the poll route needs the token (${noTok.status})`);
  const notPi = await api("POST", "/api/hook/pi-control", { pane: tmuxSafe(["display-message", "-t", paneOf(id), "-p", "#{pane_id}"]), pid: process.pid });
  ok(notPi.status === 403, `a claimant that is not the pane's pi → 403 (${notPi.status})`);
  ok((await api("POST", "/api/hook/pi-control", { pane: "x", pid: 1 })).status === 400, "a malformed poll → 400");

  console.log("\n4. messages go through pi.sendUserMessage");
  // Right after launch the detector may not have read the pane yet: the
  // first entry can wait in the queue for that verdict, then goes out the same way.
  const m1 = await api("POST", `/api/sessions/${id}/message`, { text: "hello pi", requestId: "m-1", when: "auto" });
  const e1 = await until(async () => { const e = (await listed(id))?.outbox?.find((x) => x.id === "m-1"); return e?.state === "handed" && e; }, 8000);
  ok([200, 202].includes(m1.status) && e1 && e1.handedWhile === "prompt", `at the prompt → handed as a prompt (${m1.status} ${JSON.stringify(e1)})`);
  ok(read(LOG).includes("SEND prompt hello pi") && !read(LOG).includes("TYPED hello pi"), "…a Pi API call, nothing typed");
  await sleep(2000); // the fake's turn is 1.5 s
  ok(await until(async () => ["idle", "done"].includes((await listed(id))?.state), 15000), "…the turn ends");
  const m2 = await api("POST", `/api/sessions/${id}/message`, { text: "long: research it", requestId: "m-2", when: "auto" });
  ok(m2.status === 200 && m2.json?.entry?.handedWhile === "prompt" && read(LOG).includes("SEND prompt long: research it"), `a new turn at the prompt (${m2.status} ${m2.json?.entry?.handedWhile})`);
  ok(await until(async () => (await listed(id))?.state === "working", 8000), "a long turn → working");
  const m3 = await api("POST", `/api/sessions/${id}/message`, { text: "also check the tests", requestId: "m-3", when: "auto" });
  ok(m3.status === 200 && m3.json?.entry?.handedWhile === "working" && read(LOG).includes("SEND steer also check the tests"), `mid-turn → steered, handedWhile working (${m3.status})`);
  const legacy = await api("POST", `/api/sessions/${id}/message`, { text: "legacy path too" });
  ok(legacy.status === 200 && legacy.json?.via === "pi" && read(LOG).includes("SEND steer legacy path too"), `\`hadron message\` (no requestId) → via pi (${legacy.status} ${JSON.stringify(legacy.json)})`);

  console.log("\n5. stop");
  const stop = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(stop.status === 200 && stop.json?.via === "pi" && read(LOG).includes("ABORT"), `/interrupt → ctx.abort (${stop.status} ${JSON.stringify(stop.json)})`);
  // The screen settles after 8 quiet polls.
  ok(await until(async () => (await listed(id))?.state !== "working", 15000), "…the turn stops");
  const stop2 = await api("POST", `/api/sessions/${id}/interrupt`);
  ok(stop2.status === 409 && read(LOG).split("ABORT").length === 2, `nothing running → 409, no second abort (${stop2.status})`);

  console.log("\n6. Pi's own commands are typed");
  const slash = await api("POST", `/api/sessions/${id}/message`, { text: "/tree", requestId: "m-4", when: "auto" });
  ok(slash.status === 200 && await until(() => read(LOG).includes("TYPED /tree"), 5000) && !read(LOG).includes("SEND prompt /tree"), `"/tree" → pasted at Pi's prompt (${slash.status})`);
  const noEnter = await api("POST", `/api/sessions/${id}/message`, { text: "staged only", enter: false });
  await sleep(500);
  ok(noEnter.status === 200 && noEnter.json?.via !== "pi" && !read(LOG).includes("SEND prompt staged only"), `--no-enter → pasted into Pi's editor, not sent (${JSON.stringify(noEnter.json)})`);
  tmuxSafe(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => read(LOG).includes("TYPED staged only"), 5000), "…it was in the editor (Enter submits it)");
  // Pi compacting: a send Pi would refuse is "not taken" and typed instead.
  await api("POST", `/api/sessions/${id}/message`, { text: "/compact", requestId: "m-c1", when: "auto" });
  ok(await until(() => read(LOG).includes("TYPED /compact"), 5000), "a compaction starts");
  await sleep(300);
  const during = await api("POST", `/api/sessions/${id}/message`, { text: "while compacting", requestId: "m-c2", when: "auto" });
  ok(during.status === 200 && await until(() => read(LOG).includes("TYPED while compacting"), 5000) && !read(LOG).includes("SEND prompt while compacting"), `a send during compaction → not taken by Pi, typed instead (${during.status})`);
  tmuxSafe(["send-keys", "-t", paneOf(id), "-l", "/compact-done"]);
  tmuxSafe(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => read(LOG).includes("TYPED /compact-done"), 5000), "…the compaction ends");
  // Pi busy with no run (a /tree branch summary — no compaction event): not taken either.
  await api("POST", `/api/sessions/${id}/message`, { text: "/summarize", requestId: "m-s1", when: "auto" });
  ok(await until(() => read(LOG).includes("TYPED /summarize"), 5000), "a branch summary starts");
  await sleep(300);
  const busySend = await api("POST", `/api/sessions/${id}/message`, { text: "while summarizing", requestId: "m-s2", when: "auto" });
  ok(busySend.status === 200 && await until(() => read(LOG).includes("TYPED while summarizing"), 5000) && !read(LOG).includes("SEND prompt while summarizing") && !read(LOG).includes("SEND steer while summarizing"), `a send while Pi is busy without a run → typed instead (${busySend.status})`);
  tmuxSafe(["send-keys", "-t", paneOf(id), "-l", "/summarize-done"]);
  tmuxSafe(["send-keys", "-t", paneOf(id), "Enter"]);
  ok(await until(() => read(LOG).includes("TYPED /summarize-done"), 5000), "…it ends");
  await sleep(300);

  console.log("\n7. model and thinking level");
  const setM = await api("POST", `/api/sessions/${id}/pi/setting`, { model: { provider: "anthropic", id: "claude-sonnet-4-5" } });
  ok(setM.status === 200 && read(LOG).includes("MODEL anthropic/claude-sonnet-4-5"), `model → pi.setModel (${setM.status})`);
  ok(await until(async () => (await listed(id))?.piControl?.model?.id === "claude-sonnet-4-5", 5000), "…the wire follows");
  const noCred = await api("POST", `/api/sessions/${id}/pi/setting`, { model: { provider: "nocreds", id: "x1" } });
  ok(noCred.status === 409 && /no credentials for nocreds/.test(noCred.json?.error || ""), `no credentials → 409 with Pi's reason (${noCred.status} ${noCred.json?.error})`);
  const unknown = await api("POST", `/api/sessions/${id}/pi/setting`, { model: { provider: "openai", id: "gpt-9" } });
  ok(unknown.status === 409 && /does not know/.test(unknown.json?.error || ""), `an unknown model → 409 (${unknown.status})`);
  const th = await api("POST", `/api/sessions/${id}/pi/setting`, { thinking: "max" });
  ok(th.status === 200 && th.json?.thinking === "high" && read(LOG).includes("THINKING max"), `thinking → the level Pi settled on (${JSON.stringify(th.json)})`);
  ok(await until(async () => (await listed(id))?.piControl?.thinking === "high", 5000), "…the wire follows");
  ok((await api("POST", `/api/sessions/${id}/pi/setting`, { thinking: "turbo" })).status === 400, "an unknown level → 400");
  ok((await api("POST", `/api/sessions/${id}/pi/setting`, { thinking: "low", model: { provider: "a", id: "b" } })).status === 400, "both at once → 400");
  ok((await api("POST", `/api/sessions/${id}/pi/setting`, { thinking: "low" }, { "Content-Type": "application/json", Origin: BASE })).status === 401, "no token → 401");

  console.log("\n8. a dialog holds an auto message");
  await api("POST", `/api/sessions/${id}/message`, { text: "ask: may I", requestId: "m-5", when: "auto" });
  ok(await until(async () => (await listed(id))?.state === "blocked", 8000), "Pi's confirm dialog → blocked");
  const held = await api("POST", `/api/sessions/${id}/message`, { text: "after the dialog", requestId: "m-6", when: "auto" });
  ok(held.status === 202 && held.json?.entry?.state === "queued" && !read(LOG).includes("after the dialog"), `→ 202 queued, nothing sent (${held.status})`);
  tmuxSafe(["send-keys", "-t", paneOf(id), "y", "Enter"]);
  ok(await until(() => read(LOG).includes("SEND prompt after the dialog"), 10000), "answered in the terminal → the queued message goes through the channel");

  console.log("\n9. an extension without the channel");
  mkdirSync(join(WS, "other"), { recursive: true });
  const o = await api("POST", "/api/sessions", { name: "pb", cwd: join(WS, "other"), launchCommand: "pi-old", group: "Workers", autostart: true });
  const oid = o.json?.id;
  ok(await until(() => paneCmd(oid) === "pi", 15000), "the old-extension Pi runs");
  ok(await until(async () => (await listed(oid))?.piControl?.connected === false && ["idle", "done"].includes((await listed(oid))?.state), 10000), "piControl.connected false");
  const om = await api("POST", `/api/sessions/${oid}/message`, { text: "typed instead", requestId: "o-1", when: "auto" });
  ok([200, 202].includes(om.status) && await until(() => read(OLOG).includes("TYPED typed instead"), 10000) && !read(OLOG).includes("SEND"), `→ pasted (${om.status})`);
  const oSentAt = Date.now(); // the delivery that first saw the channel missing came before the paste
  const os = await api("POST", `/api/sessions/${oid}/interrupt`);
  ok(os.status === 409 && /not connected/.test(os.json?.error || ""), `/interrupt → 409 not connected (${os.status})`);
  ok((await api("POST", `/api/sessions/${oid}/pi/setting`, { thinking: "low" })).status === 409, "/pi/setting → 409");
  ok(!/control channel is not connected/.test(serverLog), "…not yet a warning (a Pi that just started has not polled yet)");
  const row = await until(async () => { const f = await doctorRow(oid); return /control channel is not connected/.test(f.message || "") && f; }, 15000, 500);
  ok(row && row.level === "yellow", `doctor: yellow "control channel is not connected" (${row?.level} ${row?.message?.slice(0, 100)})`);
  await sleep(Math.max(0, 15500 - (Date.now() - oSentAt)));
  await api("POST", `/api/sessions/${oid}/message`, { text: "typed again", requestId: "o-2", when: "auto" });
  ok(await until(() => /control channel is not connected/.test(serverLog), 5000), "still no poll 15 s later → warned in the log");

  console.log("\n10. no leaks");
  ok(!serverLog.includes(TOKEN), "server log carries no token");
}

try {
  await live();
} catch (e) {
  failed++; console.error(`  ✗ unexpected: ${e.stack || e}`);
} finally {
  if (failed && process.env.PI_CONTROL_DEBUG) console.error(serverLog.split("\n").filter((l) => !l.includes(TOKEN || "\0")).slice(-80).join("\n"));
  if (server && server.exitCode === null) { const g = new Promise((r) => server.once("exit", r)); server.kill("SIGKILL"); await g; }
  tmuxSafe(["kill-server"]);
  try { rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
