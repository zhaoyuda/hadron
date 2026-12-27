#!/usr/bin/env node
/**
 * hadron — thin CLI over the Hadron HTTP API.
 *
 * Skills (and humans) call this instead of raw curl. It reads the workspace token
 * from `.hadron/token` (walking up from cwd) and self-identifies the current agent
 * by asking the SERVER to resolve its tmux session — it never reverse-engineers ids.
 */
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import { readFileSync, existsSync, writeSync, statSync, readdirSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { syncSkills, removeSkills, skillsStatus, userSkillsDir } from "../server/skills.js";
import { gitInfo, packageVersion, short } from "../server/provenance.js";
import { hookInstallStatus, installSessionHook, uninstallSessionHook } from "../server/checkpoint.js";
import { readQuotaSources, pickClaudeRateLimits, writeReceipt, readQuota, readClaudeQuota, quotaInstallStatus, installQuotaSink, uninstallQuotaSink, STDIN_MAX_BYTES } from "../server/quota.js";
import { summarizePerf, parseSince } from "../server/perf-log.js";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

// Find the nearest `.hadron/` dir walking up from cwd. Token AND port are both read
// from THIS dir so they're always a matched pair (right server → right token), which
// matters in multi-workspace setups where each workspace runs its own server/port.
function findHadronDir() {
  let dir = process.cwd();
  while (true) {
    const h = join(dir, ".hadron");
    if (existsSync(join(h, "token"))) return h;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
const HADRON_DIR = findHadronDir();

function findToken() {
  if (process.env.HADRON_TOKEN) return process.env.HADRON_TOKEN;
  if (HADRON_DIR) {
    try { return readFileSync(join(HADRON_DIR, "token"), "utf-8").trim(); } catch {}
  }
  return null;
}

// Port resolution mirrors token discovery: explicit env override → the server's
// own record in the same `.hadron/` (handles pre-existing sessions + restarts the
// per-session env stamp can't) → :3000 default. runtime.json is only trusted if
// the pid it names is still alive — the server deletes it on clean exit, but a
// crash/SIGKILL skips cleanup, and a stale port would misdirect the CLI (or, if
// the port got reused, send the token to the wrong server).
function findPort() {
  if (process.env.HADRON_PORT) return process.env.HADRON_PORT;
  if (HADRON_DIR) {
    try {
      const rt = JSON.parse(readFileSync(join(HADRON_DIR, "runtime.json"), "utf-8"));
      if (rt && rt.port && rt.pid) {
        process.kill(rt.pid, 0); // throws if the process is gone
        return rt.port;
      }
    } catch {}
  }
  return 3000;
}

const TOKEN = findToken();
const PORT = findPort();
const BASE = `http://127.0.0.1:${PORT}`;

function ago(iso) {
  const ms = Date.now() - Date.parse(iso || "");
  if (!(ms >= 0)) return "unknown time ago";
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
// "in 2h 13m" from epoch seconds (a passed reset reads "now" — the reader drops those windows).
// A source window's own verdict (README "Quota sources": `level` ok/warn/bad) beside its number — text where the widget uses colour.
function quotaLevelMark(w) { return w && (w.level === "warn" || w.level === "bad") ? ` [${w.level}]` : ""; }
function resetsIn(epochS) {
  const ms = epochS * 1000 - Date.now();
  if (!(ms > 0)) return "now";
  const m = Math.ceil(ms / 60000);
  if (m < 60) return `in ${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `in ${h}h ${m % 60}m`;
  return `in ${Math.floor(h / 24)}d ${h % 24}h`;
}

// `tolerate`: statuses handed back as { status, error } instead of dying
// (artifacts unpin collects its 404s per path).
// The token goes on every request: every /api route but /api/health and the
// open session list needs it, GETs included.
function tokenHeaders() { return TOKEN ? { "x-hadron-token": TOKEN } : {}; }
async function api(method, path, body, { tolerate = [] } = {}) {
  const headers = tokenHeaders();
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (!TOKEN && method !== "GET" && method !== "HEAD") die("No Hadron token found (.hadron/token). Are you inside a Hadron workspace?");
  let res;
  try {
    res = await fetch(`${BASE}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch {
    die(`Cannot reach Hadron — is the server running on :${PORT}? (set HADRON_PORT to change)`);
  }
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const detail = json && json.error ? json.error : res.statusText;
    if (tolerate.includes(res.status)) return { status: res.status, error: detail, body: json };
    if (res.status === 401 && !TOKEN) die(`${method} ${path} → 401: no Hadron token found (.hadron/token or HADRON_TOKEN). Are you inside a Hadron workspace?`);
    die(`${method} ${path} → ${res.status}: ${detail}`);
  }
  return json;
}

function currentTmuxSession() {
  if (!process.env.TMUX) return null;
  try {
    return execFileSync("tmux", ["display-message", "-p", "#{session_name}"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL" }).trim();
  } catch {
    return null;
  }
}

async function whoami() {
  const sess = currentTmuxSession();
  if (!sess) die("Not inside a tmux pane — can't determine which agent you are.");
  return api("GET", `/api/whoami?tmuxSession=${encodeURIComponent(sess)}`);
}

// Non-fatal identity probe: null when not inside a hadron agent session (plain
// shell, foreign tmux, server can't map it). Verbs that merely ADAPT to being an
// agent (message attribution, close-self notice) use this; verbs that REQUIRE
// self-identity (no-target pin/close) keep the fatal whoami().
async function whoamiSoft() {
  const sess = currentTmuxSession();
  if (!sess) return null;
  try {
    const res = await fetch(`${BASE}/api/whoami?tmuxSession=${encodeURIComponent(sess)}`, { headers: tokenHeaders() });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Name→id resolution for every verb that takes a target. Exact id wins; else
// case-insensitive exact name match. Ambiguous or unknown → exit 1 with the
// candidates — never partial/fuzzy matching (a wrong guess messages/kills the
// wrong agent).
async function resolveTarget(arg, { archived = false } = {}) {
  const list = await api("GET", archived ? "/api/sessions/archived" : "/api/sessions");
  const byId = list.find((a) => a.id === arg);
  if (byId) return byId;
  const wanted = String(arg).toLowerCase();
  const byName = list.filter((a) => (a.name || "").toLowerCase() === wanted);
  if (byName.length === 1) return byName[0];
  const kind = archived ? "archived agent" : "agent";
  if (byName.length > 1) {
    die(`"${arg}" is ambiguous — ${byName.length} ${kind}s share that name:\n${byName.map((a) => `  ${a.id}  ${a.name}`).join("\n")}`);
  }
  const known = list.map((a) => `  ${a.id}  ${a.name}`).join("\n");
  die(`no ${kind} matches "${arg}"${list.length ? ` — known ${kind}s:\n${known}` : ""}`);
}

// Target arg → agent; no arg → self (must be inside a hadron agent session).
async function resolveTargetOrSelf(arg, opts) {
  if (arg !== undefined) return resolveTarget(arg, opts);
  return whoami();
}

// ── skills linking (shared logic in ../server/skills.js) ──
// The skill SET is scanned from the repo, so adding a new skill needs no code change.
// `install` is additive (create missing); `sync` also prunes our own dead links.
function reportEvent(kind, name, dest) {
  if (kind === "link") console.log(`  link   ${name} → ${dest}`);
  else if (kind === "prune") console.log(`  prune  ${name} (target gone)`);
  else if (kind === "unlink") console.log(`  unlink ${name}`);
  else if (kind === "skip") console.error(`  skip   ${name} — ${dest} exists and isn't our link; leaving it untouched`);
}

function skillsSync({ prune }) {
  const res = syncSkills(REPO, { prune, onEvent: reportEvent });
  const parts = [`${res.linked} linked`, `${res.already} already`, `${res.skipped} skipped`];
  if (prune) parts.push(`${res.pruned} pruned`);
  console.log(`\nskills ${prune ? "sync" : "install"}: ${parts.join(", ")}`);
  if (res.linked || res.already) {
    const linked = skillsStatus(REPO).filter((s) => s.state === "linked").map((s) => "/" + s.name);
    if (linked.length) console.log(`Agents in any repo can use ${linked.join(", ")}.`);
  }
}

function skillsUninstall() {
  const { removed } = removeSkills(REPO, { onEvent: reportEvent });
  console.log(`\nskills uninstall: ${removed} removed`);
}

function printSkillsStatus() {
  for (const s of skillsStatus(REPO)) {
    const dest = join(userSkillsDir(), s.name);
    console.log(`  ${s.name}: ${s.state}${s.state === "conflict" ? ` (${dest} exists, not our link)` : ""}`);
  }
}

// ── flag parsing ──
// Presence-only flags must be declared here or they swallow the next positional
// (`hadron message --raw "Beta Two" hi` would resolve "hi" as the target).
const BOOLEAN_FLAGS = new Set(["json", "archived", "all", "raw", "no-enter", "start", "auto", "force", "restart", "tee", "install", "uninstall", "hook", "install-hook", "uninstall-hook"]);
// Every --flag a command accepts. Anything else is rejected up front with
// `unknown option: --x` (exit 1) — a typo like `watchdog --restrat` used to be
// silently ignored and exit 0, which from a timer unit looks like success.
const COMMAND_FLAGS = {
  ls: ["json", "archived", "all"],
  whoami: ["json"],
  spawn: ["group", "task", "cwd", "launch", "start", "related", "artifact"],
  skills: [],
  send: [],
  message: ["no-enter", "raw", "force"],
  pin: [], unpin: [], park: [], unpark: [], close: [], restore: [],
  handoff: ["to", "launch"],
  adopt: ["session-id", "force"],
  orphans: ["json", "all"],
  artifacts: ["auto", "agent"],
  kernels: ["json", "marimo", "jupyter"],
  notes: [],
  checkpoint: ["json", "goal", "next", "blocked", "hook", "install-hook", "uninstall-hook"],
  annotations: ["json"],
  watchdog: ["restart", "json", "stale-after", "boot-grace"],
  doctor: ["json"],
  perf: ["json", "since"],
  quota: ["json", "install", "uninstall"],
  "quota-sink": ["tee"],
  version: ["json"], "--version": ["json"], "-v": ["json"],
};
// Option grammar: `--flag`, `--flag value`; `--help` anywhere in option
// position and `-h` as the FIRST word ask for usage (flags.help) — a `-h`
// after a positional is payload (`hadron message bob -h`), and so is a flag
// value (`--task -h`). `--` ends option parsing: everything after it is
// positional, so a note or message may begin with `--`.
function parseFlags(args, allowed = null) {
  const flags = {};
  const positional = [];
  let optionsDone = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (optionsDone) { positional.push(a); continue; }
    if (a === "--") { optionsDone = true; continue; }
    if (a === "--help" || (a === "-h" && i === 0)) { flags.help = true; continue; }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (allowed && !allowed.includes(key)) die(`unknown option: --${key} (hadron ${process.argv[2] || ""} --help for usage)`);
      const next = args[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith("--")) { flags[key] = true; }
      else { flags[key] = next; i++; }
    } else positional.push(a);
  }
  return { flags, positional };
}

function printAgent(a) {
  console.log(`${a.name} (${a.id})  [${a.group}]  ${a.state}${a.substatus ? ` · ${a.substatus.type}` : ""}`);
  if (a.task) console.log(`  task: ${a.task}`);
  if (a.cwd) console.log(`  cwd: ${a.cwd}`);
  if (a.artifacts && a.artifacts.length) console.log(`  artifacts: ${a.artifacts.map((x) => x.label || x.value).join(", ")}`);
  if (a.relatedAgents && a.relatedAgents.length) console.log(`  related: ${a.relatedAgents.join(", ")}`);
  if (a.notes) console.log(`  notes: ${a.notes.split("\n")[0]}${a.notes.includes("\n") ? " …" : ""}`);
  if (a.checkpoint) for (const l of checkpointLines(a.checkpoint)) console.log(`  ${l}`);
  if (a.recoveredFrom) console.log(`  ⚠ record was unreadable at boot — placeholder (name/task/artifacts lost); original kept as .hadron/agents/${a.recoveredFrom.file || "?"}`);
}
// Boot-time orphans: tmux sessions named like this workspace's agents that
// no record claims. Before, only the dashboard banner and GET /api/orphans
// knew; from the CLI the agent simply did not exist.
async function fetchOrphans() {
  try { const r = await fetch(`${BASE}/api/orphans`, { headers: tokenHeaders() }); return r.ok ? await r.json() : []; } catch { return []; }
}
function printOrphan(o) {
  console.log(`⚠ orphan tmux session ${o.tmuxSession}  (agent id ${o.agentId}${o.hasRunningProcesses ? ", processes running" : ", idle"})  — no record claims it: hadron orphans adopt ${o.tmuxSession} | hadron orphans kill ${o.tmuxSession}`);
}
function checkpointLines(c) {
  const one = (t) => String(t).split("\n")[0] + (String(t).includes("\n") ? " …" : "");
  const out = [];
  if (c.goal) out.push(`checkpoint: ${one(c.goal)}`);
  if (c.next) out.push(`  → ${one(c.next)}`);
  if (c.blocked) out.push(`  ⚠ ${one(c.blocked)}`);
  if (c.outputs && c.outputs.length) out.push(`  outputs: ${c.outputs.join(", ")}`);
  if (c.at) out.push(`  at: ${c.at}`);
  return out;
}


// ---- watchdog: is the server's event loop alive? (see server/heartbeat.js) ----
// Everything here is local (runtime.json pid + heartbeat mtime + ps) so it works
// when the server is wedged and an HTTP probe would hang; the single HTTP call is
// a short-timeout SAFETY check before a kill, never the primary signal.
const HEARTBEAT_STALE_AFTER_S = 30;
// A server beats only after its boot-time tmux loop. Past this much uptime with
// no beat AND no HTTP answer it is wedged in boot, not booting (worst measured
// realistic boot: 8 agents × a 4s-per-call tmux ≈ 100s).
const BOOT_GRACE_S = 300;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
// Guard against pid reuse after a crash: only a process whose argv names the
// hadron server is ours to judge (or kill).
function pidIsHadronServer(pid) {
  try {
    const args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000, killSignal: "SIGKILL" });
    return /server[\\/]index\.js/.test(args);
  } catch { return false; }
}
// `hadron ls --all`: every running Hadron server of this user, whatever
// workspace the shell is in. Each server registers itself under
// ~/.hadron/servers/<hash>.json (server/index.js writeServerRecord); a record
// whose pid is dead or not a hadron server is a crash leftover and is skipped.
// Agents come from each server's GET /api/sessions on 127.0.0.1, with the token
// of the record's workspace when it is readable (a server bound elsewhere is
// still local).
function serverRecords() {
  const dir = join(process.env.HADRON_HOME || join(homedir(), ".hadron"), "servers");
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { return []; }
  const out = [];
  for (const n of names) {
    let rt;
    try { rt = JSON.parse(readFileSync(join(dir, n), "utf-8")); } catch { continue; }
    const port = Number(rt && rt.port);
    if (!rt || typeof rt.workspace !== "string" || !Number.isInteger(port) || port < 1 || port > 65535 || !Number.isInteger(rt.pid)) continue;
    out.push({ workspace: rt.workspace, port: String(port), pid: rt.pid, startedAt: rt.startedAt, live: pidAlive(rt.pid) && pidIsHadronServer(rt.pid) });
  }
  return out.sort((a, b) => a.workspace.localeCompare(b.workspace));
}
async function lsAll(json) {
  const recs = serverRecords();
  // A live pid proves a hadron server holds it, not that it is the server the
  // record describes (SIGKILLed prod, pid reused by staging): the port's own
  // /api/health must answer with the record's pid before its agents are shown.
  const probe = async (r) => {
    if (!r.live) return { ...r, status: "stale" };
    try {
      const h = await fetch(`http://127.0.0.1:${r.port}/api/health`, { signal: AbortSignal.timeout(3000) });
      const hj = h.ok ? await h.json() : null;
      if (!hj || hj.pid !== r.pid) return { ...r, status: "stale" };
      // The full list needs that server's token: read from its own workspace's
      // .hadron/token (same user, local file) once /api/health proved the port
      // is the server the record names. Without it the open list answers:
      // names, group and state only.
      let tok = null;
      try { tok = readFileSync(join(r.workspace, ".hadron", "token"), "utf-8").trim() || null; } catch {}
      const res = await fetch(`http://127.0.0.1:${r.port}/api/sessions`, { headers: tok ? { "x-hadron-token": tok } : {}, signal: AbortSignal.timeout(3000) });
      if (!res.ok) return { ...r, status: `http ${res.status}` };
      return { ...r, status: "ok", agents: await res.json() };
    } catch { return { ...r, status: "unreachable" }; }
  };
  const rows = await Promise.all(recs.map(probe));
  if (json) { console.log(JSON.stringify(rows.map(({ live, ...x }) => x), null, 2)); return; }
  const shown = rows.filter((r) => r.status !== "stale");
  if (!shown.length) { console.log("no running Hadron servers registered for this user (a server registers itself at boot)"); return; }
  for (const r of shown) {
    console.log(`== ${r.workspace}  :${r.port}  pid ${r.pid}${r.status === "ok" ? `  ${r.agents.length} agent${r.agents.length === 1 ? "" : "s"}` : `  (${r.status})`}`);
    for (const a of r.agents || []) printAgent(a);
  }
}
function heartbeatAgeMs() {
  try { return Date.now() - statSync(join(HADRON_DIR, "heartbeat")).mtimeMs; } catch { return null; }
}
// Read-only probe: { status: running|not-running|wedged|unknown, ... }.
// "unknown" = a live hadron pid but no heartbeat file (an older build, or the
// server is still starting) — never a kill candidate.
async function probeWatchdog(staleAfterS, bootGraceS = BOOT_GRACE_S) {
  const out = { status: "unknown", pid: null, port: null, heartbeatAgeS: null, staleAfterS, bootGraceS, message: "" };
  if (!HADRON_DIR) { out.message = "no .hadron/ found walking up from cwd — run from inside the workspace (WorkingDirectory in the timer unit)"; return out; }
  let rt = null;
  try { rt = JSON.parse(readFileSync(join(HADRON_DIR, "runtime.json"), "utf-8")); } catch {}
  if (!rt || !rt.pid) { out.status = "not-running"; out.message = "runtime.json absent or unreadable — server not running (or never wrote it)"; return out; }
  out.pid = rt.pid;
  out.port = rt.port || null; // the port paired with THIS pid — never the env/cwd-derived BASE
  if (!pidAlive(rt.pid)) { out.status = "not-running"; out.message = `pid ${rt.pid} from runtime.json is gone (crashed or killed — runtime.json is stale)`; return out; }
  if (!pidIsHadronServer(rt.pid)) { out.status = "not-running"; out.message = `pid ${rt.pid} from runtime.json is not a hadron server (pid reused after a crash)`; return out; }
  let age = heartbeatAgeMs();
  if (age === null) {
    // The server starts beating only after its boot-time tmux loop, so "no
    // file" is the normal state of a server that is still booting — or an
    // older build. Neither is a wedge the watchdog may act on.
    const upS = rt.startedAt ? Math.round((Date.now() - rt.startedAt) / 1000) : null;
    out.status = "booting";
    out.message = `pid ${rt.pid} is a hadron server with no heartbeat yet (up ${upS === null ? "?" : upS}s: still booting, or an older build) — cannot judge liveness`;
    if (upS !== null && upS > bootGraceS) {
      // Long past any realistic boot with no beat: an older build (serves HTTP —
      // the caller's probe clears it) or a server wedged inside its boot loop.
      out.status = "wedged";
      out.message = `pid ${rt.pid} has been up ${upS}s with no heartbeat (> boot grace ${bootGraceS}s) — wedged during boot, or an older build`;
    }
    return out;
  }
  if (age > staleAfterS * 1000) {
    // Re-sample once: the machine may have just woken from sleep, in which
    // case the next beat lands within an interval and this was never a wedge.
    await sleepMs(3000);
    age = heartbeatAgeMs();
    if (age === null) { out.message = "heartbeat file vanished while probing — server shutting down"; return out; }
  }
  out.heartbeatAgeS = Math.round(age / 100) / 10;
  if (age > staleAfterS * 1000) { out.status = "wedged"; out.message = `pid ${rt.pid} is alive but its event loop has not beaten for ${out.heartbeatAgeS}s (> ${staleAfterS}s) — wedged`; }
  else { out.status = "running"; out.message = `pid ${rt.pid} alive, heartbeat ${out.heartbeatAgeS}s ago`; }
  return out;
}

const HELP_WORDS = new Set([undefined, "help", "--help", "-h"]);

async function main() {
  let [cmd, ...rest] = process.argv.slice(2);
  const { flags, positional } = parseFlags(rest, COMMAND_FLAGS[cmd] || null);
  // `hadron <cmd> --help` / `hadron <cmd> -h` prints usage instead of running the command.
  if (flags.help && !HELP_WORDS.has(cmd)) cmd = "help";

  switch (cmd) {
    case "ls": {
      if (flags.all) { await lsAll(!!flags.json); break; }
      if (flags.archived) {
        const list = await api("GET", "/api/sessions/archived");
        if (flags.json) { console.log(JSON.stringify(list, null, 2)); break; }
        if (!list.length) { console.log("no archived agents"); break; }
        for (const a of list) console.log(`${a.id}  ${a.name}  [${a.group}]  archived ${a.archivedAt || "?"}`);
        break;
      }
      const list = await api("GET", "/api/sessions");
      if (flags.json) { console.log(JSON.stringify(list, null, 2)); break; }
      for (const a of list) printAgent(a);
      for (const o of await fetchOrphans()) printOrphan(o);
      break;
    }
    case "orphans": {
      // hadron orphans [ls] [--json] | adopt <tmuxSession|agentId> | adopt --all | kill <tmuxSession|agentId> | kill --all
      const sub = positional[0] || "ls";
      if (sub === "ls") {
        const list = await fetchOrphans();
        if (flags.json) { console.log(JSON.stringify(list, null, 2)); break; }
        if (!list.length) { console.log("no orphan tmux sessions"); break; }
        for (const o of list) printOrphan(o);
        break;
      }
      if (sub !== "adopt" && sub !== "kill") die("usage: hadron orphans [ls [--json] | adopt <tmuxSession|agentId> | adopt --all | kill <tmuxSession|agentId> | kill --all]");
      if (flags.all) {
        const out = await api("POST", `/api/orphans/${sub}-all`);
        if (flags.json) { console.log(JSON.stringify(out, null, 2)); break; }
        console.log(sub === "adopt" ? `adopted ${(out.adopted || []).length}: ${(out.adopted || []).join(", ") || "(none)"}` : `killed ${(out.killed || []).length}: ${(out.killed || []).join(", ") || "(none)"}`);
        break;
      }
      const target = positional[1];
      if (!target) die(`usage: hadron orphans ${sub} <tmuxSession|agentId> | --all`);
      const list = await fetchOrphans();
      const hit = list.filter((o) => o.tmuxSession === target || o.agentId === target);
      if (!hit.length) die(`no pending orphan matches "${target}" (hadron orphans ls)`);
      if (hit.length > 1) die(`"${target}" matches ${hit.length} orphans: ${hit.map((o) => o.tmuxSession).join(", ")} — use the tmux session name`);
      const out = await api("POST", `/api/orphans/${encodeURIComponent(hit[0].tmuxSession)}/${sub}`);
      if (flags.json) { console.log(JSON.stringify(out, null, 2)); break; }
      console.log(sub === "adopt" ? `adopted ${hit[0].tmuxSession} as agent ${out.agentId}` : `killed ${hit[0].tmuxSession}`);
      break;
    }
    case "whoami": {
      const me = await whoami();
      if (flags.json) { console.log(JSON.stringify(me, null, 2)); break; }
      printAgent(me);
      // Surface unfinished review comments — best-effort, silent on any failure
      // (a whoami must never die because the annotations endpoint hiccuped).
      try {
        const r = await fetch(`${BASE}/api/sessions/${me.id}/annotations?state=sent`, { headers: tokenHeaders() });
        if (r.ok) {
          const { comments } = await r.json();
          const n = (comments || []).length;
          if (n > 0) console.log(`  pending review comments: ${n} (run /hadron-review)`);
        }
      } catch {}
      break;
    }
    case "spawn": {
      const name = positional[0];
      if (!name) die("usage: hadron spawn <name> [--group G] [--task \"...\"] [--cwd path] [--launch claude|cursor|codex|shell] [--start] [--related a,b] [--artifact p]");
      const body = { name };
      if (flags.group) body.group = flags.group;
      if (flags.task) body.task = flags.task;
      if (flags.cwd) body.cwd = flags.cwd;
      if (flags.launch) body.launchCommand = flags.launch;
      if (flags.start) body.autostart = true;
      const created = await api("POST", "/api/sessions", body);
      // related/artifacts via append endpoints (never PATCH-the-array)
      if (flags.related) {
        for (const r of String(flags.related).split(",").map((s) => s.trim()).filter(Boolean)) {
          await api("POST", `/api/sessions/${created.id}/related`, { related: r });
        }
      }
      if (flags.artifact) {
        for (const p of String(flags.artifact).split(",").map((s) => s.trim()).filter(Boolean)) {
          await api("POST", `/api/sessions/${created.id}/artifacts`, { type: "file", value: p });
        }
      }
      console.log(`spawned ${created.name} (${created.id})${flags.start ? " — launching" : ""}`);
      break;
    }
    case "skills": {
      const sub = positional[0] || "status";
      if (sub === "install") { skillsSync({ prune: false }); break; }
      if (sub === "sync") { skillsSync({ prune: true }); break; }
      if (sub === "uninstall") { skillsUninstall(); break; }
      if (sub === "status") { printSkillsStatus(); break; }
      die("usage: hadron skills <install|sync|uninstall|status>");
      break;
    }
    case "send": {
      const target = positional[0];
      const keys = positional[1];
      if (!target || keys === undefined) die("usage: hadron send <name|id> \"keys\"");
      const agent = await resolveTarget(target);
      await api("POST", `/api/sessions/${agent.id}/send-keys`, { keys });
      console.log("sent");
      break;
    }
    case "message": {
      const target = positional[0];
      let text = positional[1];
      // `-` (or no positional) + piped stdin → read the whole prompt from stdin,
      // so `cat brief.md | hadron message t009` just works.
      if ((text === undefined || text === "-") && !process.stdin.isTTY) {
        text = readFileSync(0, "utf-8");
      }
      if (!target || text === undefined || text === "-") {
        die("usage: hadron message <name|id> \"text\" [--no-enter] [--raw]   (or: cat brief.md | hadron message <name|id> -)");
      }
      const agent = await resolveTarget(target);
      // Sender attribution: composed CLIENT-side, only when this CLI runs inside a
      // hadron agent session — a human at a plain shell delivers text unprefixed.
      // --raw suppresses it explicitly. The server endpoint stays untouched.
      if (!flags.raw) {
        const me = await whoamiSoft();
        if (me) text = `[hadron message from ${me.name} (${me.id})]\n${text}`;
      }
      // force: paste even when the pane is a bare shell (default: the server
      // refuses — a shell would execute the text and the message would be lost).
      const path = `/api/sessions/${agent.id}/message`;
      const legacy = async () => {
        const out = await api("POST", path, { text, enter: !flags["no-enter"], force: !!flags.force });
        console.log(`delivered ${out.bytes} bytes${flags["no-enter"] ? " (no Enter)" : ""}`);
      };
      // --no-enter stages the text and --force pastes into a shell: both are a
      // plain paste. Every other message is an outbox entry on the agent's
      // record: delivered now when the screen takes it, else queued and sent by
      // the server once the agent is back at its prompt (a dialog answered, a
      // block over) — never left in the input box for someone's Enter.
      if (flags["no-enter"] || flags.force) { await legacy(); break; }
      const requestId = `cli-${randomUUID()}`;
      const out = await api("POST", path, { text, requestId, when: "auto", ifShell: "refuse", conversation: "any" }, { tolerate: [400, 409, 429] });
      if (out.status === 429) die(`not sent to ${agent.name} (${agent.id}): ${out.error} — nothing was typed or queued`);
      // Text the outbox does not take (control characters, over its size cap)
      // goes the plain way, with that path's own checks.
      if (out.status === 400) {
        if (!/^text (over|has control)/.test(out.error || "")) die(`${agent.name} (${agent.id}): ${out.error}`);
        await legacy();
        break;
      }
      if (out.status === 409) {
        const state = out.body?.entry?.state;
        // Refused before anything was typed (the pane is at a shell prompt):
        // the entry is taken off the record, the sender decides what to do.
        if (state === "failed") {
          await api("DELETE", `/api/sessions/${agent.id}/outbox/${requestId}`, undefined, { tolerate: [404, 409] });
          die(`not delivered to ${agent.name} (${agent.id}): ${out.error}`);
        }
        die(`${agent.name} (${agent.id}): ${out.error}${state === "uncertain" ? " — do not send it again before checking the agent" : ""}`);
      }
      if (out.queued) {
        const why = typeof out.error === "string" ? out.error.replace(/ — nothing was typed.*$/, "") : null;
        console.log(`queued for ${agent.name} (${agent.id})${why ? ` — ${why}` : ""}; nothing was typed, Hadron sends it when the agent is back at its prompt (no need to send it again)`);
        break;
      }
      console.log(`delivered ${out.bytes} bytes`);
      break;
    }
    case "pin":
    case "unpin": {
      const agent = await resolveTargetOrSelf(positional[0]);
      const pinned = cmd === "pin";
      await api("PATCH", `/api/sessions/${agent.id}`, { pinned });
      console.log(`${pinned ? "pinned" : "unpinned"} ${agent.name} (${agent.id})`);
      break;
    }
    case "park":
    case "unpark": {
      const agent = await resolveTargetOrSelf(positional[0]);
      const parked = cmd === "park";
      await api("PATCH", `/api/sessions/${agent.id}`, { parked });
      console.log(`${parked ? "parked" : "unparked"} ${agent.name} (${agent.id})${parked ? (agent.pinned ? " — pinned, so it stays under 📌 Pinned and folds once unpinned; tmux and claude keep running" : " — folded into its group's stale row on the deck; tmux and claude keep running") : ""}`);
      break;
    }
    case "handoff": {
      // hadron handoff [name|id] --to claude|cursor|codex [--launch <launcher>]
      const to = flags.to;
      if (!["claude", "cursor", "codex"].includes(to)) die("usage: hadron handoff [name|id] --to claude|cursor|codex [--launch <launcher>]");
      const agent = await resolveTargetOrSelf(positional[0]);
      const out = await api("POST", `/api/sessions/${agent.id}/handoff`, { to, ...(typeof flags.launch === "string" ? { launchCommand: flags.launch } : {}) });
      console.log(`handed ${agent.name} off to ${out.peer.name} (${out.peer.id}, ${to})${out.created ? " — new agent" : ""}; ${agent.name} is parked`);
      console.log(`handoff: ${out.file}${out.moved ? ` (${out.moved} queued message${out.moved > 1 ? "s" : ""} moved into it)` : ""} — it goes in as ${out.peer.name}'s first message once ${{ cursor: "cursor-agent" }[to] || to} is at its prompt`);
      break;
    }
    case "close": {
      // Multiple targets allowed (bulk cleanup is the common real-world case).
      // Resolve ALL before archiving ANY — one ambiguous name must not leave the
      // batch half-done. De-dupe by id so "close twin twin" archives once.
      const agents = positional.length
        ? await Promise.all(positional.map((t) => resolveTarget(t)))
        : [await whoami()];
      const unique = [...new Map(agents.map((a) => [a.id, a])).values()];
      const me = await whoamiSoft();
      // Self goes LAST: archiving self kills the tmux session this CLI lives in,
      // which would abandon the rest of the batch.
      unique.sort((a, b) => (me && a.id === me.id ? 1 : 0) - (me && b.id === me.id ? 1 : 0));
      for (const agent of unique) {
        if (me && me.id === agent.id) {
          // The response may never make it back once tmux dies — say what's
          // happening BEFORE the request, with a synchronous write.
          writeSync(1, `archiving this agent (${agent.id}) — its tmux session will die now\n`);
        }
        await api("DELETE", `/api/sessions/${agent.id}`);
        console.log(`archived ${agent.name} (${agent.id}) — restore with: hadron restore ${agent.id}`);
      }
      break;
    }
    case "restore": {
      if (!positional.length) die("usage: hadron restore <name|id> [more...]");
      const agents = await Promise.all(positional.map((t) => resolveTarget(t, { archived: true })));
      for (const agent of [...new Map(agents.map((a) => [a.id, a])).values()]) {
        await api("POST", `/api/sessions/${agent.id}/restore`);
        console.log(`restored ${agent.name} (${agent.id})`);
      }
      break;
    }
    case "adopt": {
      // hadron adopt <name|id> --session-id <uuid> [--force]
      const sid = flags["session-id"];
      if (!positional.length || typeof sid !== "string" || !sid) die("usage: hadron adopt <name|id> --session-id <uuid> [--force]");
      const agent = await resolveTarget(positional[0]);
      const out = await api("POST", `/api/sessions/${agent.id}/adopt`, { sessionId: sid, force: !!flags.force });
      console.log(`adopted session id for ${out.name || agent.name} (${agent.id}) — confidence manual; verify with: hadron doctor`);
      break;
    }
    case "artifacts": {
      const sub = positional[0];
      // --agent <name|id>: maintain ANOTHER agent's panel (a planner outside the
      // pane). Without it the verb is about the agent whose pane this is.
      if (flags.agent === true) die("--agent needs a value: hadron artifacts <ls|pin|unpin> --agent <name|id>");
      const me = typeof flags.agent === "string" ? await resolveTarget(flags.agent) : await whoami();
      if (sub === "ls") {
        for (const x of me.artifacts || []) console.log(`${x.label ? x.label + "  " : ""}${x.value}`);
        break;
      }
      if (sub === "unpin" || sub === "rm") {
        // Paths go through the same canonicalisation as pin (workspace-relative,
        // then the agent's cwd) on the server, so the form that pinned a file
        // unpins it. Every path is tried; a miss is reported and exits 1 at the
        // end, after the hits are removed — like rm.
        const paths = [...new Set(positional.slice(1))]; // `unpin x x` asks once
        if (!paths.length) die("usage: hadron artifacts unpin <path...> [--agent <name|id>]");
        const missing = [], ambiguous = [];
        for (const p of paths) {
          // Each removal is printed as it lands, so a later failure (server
          // gone, an ambiguous path) never hides what was already unpinned.
          const out = await api("DELETE", `/api/sessions/${me.id}/artifacts`, { value: p }, { tolerate: [404, 409] });
          if (out && out.status === 404) { missing.push(p); continue; }
          if (out && out.status === 409) { ambiguous.push(out.error); continue; }
          console.log(`unpinned from ${me.name || me.id}: ${p}`);
        }
        const problems = [...(missing.length ? [`not pinned on ${me.name || me.id}: ${missing.join(", ")}`] : []), ...ambiguous];
        if (problems.length) die(problems.join("\n"));
        break;
      }
      if (sub === "add" || sub === "pin") { // "pin": the panel calls artifacts Pinned
        let paths = positional.slice(1);
        if (flags.auto) {
          // The server derives the scan root from agentId (agent cwd, jailed to the
          // workspace) and reports it as `base`; paths are relative to that base.
          const suggested = await api("GET", `/api/files/suggest?agentId=${encodeURIComponent(me.id)}`);
          // Join with the server's resolved scan root: a bare relative path is
          // ambiguous when the same filename exists at the workspace root too.
          const base = suggested.base || "";
          paths = (suggested.files || []).filter((f) => f.score > 0)
            .map((f) => (base && !f.path.startsWith("/")) ? `${base}/${f.path}` : f.path);
          if (!paths.length) die("no high-relevance files found to auto-add");
        }
        if (!paths.length) die("usage: hadron artifacts pin [--auto | <path...>] [--agent <name|id>]");
        // The server says when a pin overlaps a folder pin (the panel draws the
        // file inside the folder's group, never a second group): told as notes
        // after the summary line, nothing refused.
        const notes = [];
        for (const p of paths) {
          const out = await api("POST", `/api/sessions/${me.id}/artifacts`, { type: "file", value: p });
          if (out && typeof out.coveredBy === "string") notes.push(`note: ${p} is already inside pinned folder ${out.coveredBy}/ — shown there as a highlighted row`);
          if (out && typeof out.covers === "number") notes.push(`note: ${out.covers} pinned file${out.covers === 1 ? " is" : "s are"} inside ${p} and will show in it`);
        }
        console.log(`pinned ${paths.length} file(s) on ${me.name || me.id}: ${paths.join(", ")}`);
        for (const n of notes) console.log(n);
        break;
      }
      die("usage: hadron artifacts <ls|pin|unpin> [--agent <name|id>]");
      break;
    }
    case "kernels": {
      const sub = positional[0] || "show";
      if (sub === "show") {
        const k = await api("GET", "/api/kernels");
        if (flags.json) { console.log(JSON.stringify(k, null, 2)); break; }
        const entries = Object.entries(k);
        if (!entries.length) { console.log("no kernels configured"); break; }
        for (const [rt, p] of entries) console.log(`${rt}: ${p}`);
        break;
      }
      if (sub === "set") {
        const updates = {};
        for (const rt of ["marimo", "jupyter"]) {
          if (flags[rt] === undefined) continue;
          if (typeof flags[rt] !== "string") die(`--${rt} needs a path`);
          const p = flags[rt].replace(/^~/, process.env.HOME || "");
          // Validate HERE: a path without bin/python3 makes the server resolve
          // the kernel to null and silently fall back to .venv/ — hard to debug.
          if (!existsSync(join(p, "bin", "python3"))) die(`${p} has no bin/python3 — not a usable environment`);
          updates[rt] = p;
        }
        if (!Object.keys(updates).length) die("usage: hadron kernels set [--marimo PATH] [--jupyter PATH]");
        // PATCH sends ONLY the updates; the server merges atomically. A client-side
        // GET→merge→PUT would lose a concurrent caller's runtime.
        const saved = await api("PATCH", "/api/kernels", updates);
        for (const [rt, p] of Object.entries(saved)) console.log(`${rt}: ${p}`);
        break;
      }
      die("usage: hadron kernels [show [--json] | set [--marimo PATH] [--jupyter PATH]]");
      break;
    }
    case "notes": {
      const sub = positional[0] || "show";
      const me = await whoami();
      if (sub === "show") { console.log(me.notes || "(no notes)"); break; }
      if (sub === "set") {
        await api("PATCH", `/api/sessions/${me.id}`, { notes: positional.slice(1).join(" ") });
        console.log("notes updated");
        break;
      }
      if (sub === "append") {
        const add = positional.slice(1).join(" ");
        const notes = me.notes ? `${me.notes}\n${add}` : add;
        await api("PATCH", `/api/sessions/${me.id}`, { notes });
        console.log("notes updated");
        break;
      }
      die("usage: hadron notes [show|set \"...\"|append \"...\"]");
      break;
    }
    case "checkpoint": {
      // --hook: claude's SessionStart hook. Everything it needs is in the
      // env Hadron stamps on the agent's tmux session (HADRON_PORT /
      // HADRON_TOKEN — never the runtime.json fallback, so a hook firing in a
      // pane of one Hadron instance can never report to another) plus
      // TMUX_PANE; missing any of them = not a Hadron agent = exit 0 silently.
      // Whatever happens, exit 0: a failing hook would block claude's startup.
      if (flags.hook) {
        const port = process.env.HADRON_PORT, token = process.env.HADRON_TOKEN, pane = process.env.TMUX_PANE;
        if (!port || !token || !pane || !/^%\d+$/.test(pane) || !/^\d+$/.test(port)) break;
        let payload = null;
        try {
          if (!process.stdin.isTTY) {
            const chunks = []; let n = 0;
            const timer = setTimeout(() => { try { process.stdin.destroy(); } catch {} }, 2000);
            for await (const c of process.stdin) { n += c.length; if (n > STDIN_MAX_BYTES) { chunks.length = 0; break; } chunks.push(c); }
            clearTimeout(timer);
            if (chunks.length) payload = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
          }
        } catch { payload = null; }
        if (!payload || typeof payload.session_id !== "string") break;
        try {
          await fetch(`http://127.0.0.1:${port}/api/hook/session-start`, {
            method: "POST", headers: { "Content-Type": "application/json", "x-hadron-token": token },
            body: JSON.stringify({ sessionId: payload.session_id, pane, pid: process.pid, at: Date.now(), cwd: payload.cwd, transcriptPath: payload.transcript_path }),
            signal: AbortSignal.timeout(3000),
          });
        } catch {}
        break;
      }
      const hadronBin = join(REPO, "bin", "hadron.js");
      if (flags["install-hook"] && flags["uninstall-hook"]) die("choose one of --install-hook / --uninstall-hook");
      if (flags["install-hook"]) {
        let r;
        try { r = installSessionHook({ hadronBin }); } catch (e) { die(`checkpoint --install-hook: ${e.message}`); }
        if (!r.changed) console.log(`already installed in ${r.path}:\n  ${r.command}`);
        else console.log(`${r.repaired ? `repointed the hook from another checkout (was: ${r.repaired})\ninstalled` : "installed"} in ${r.path} (backup: ${r.path}.hadron-bak)\n  hooks.SessionStart += ${r.command}\nclaude sessions started from now on report their session id to Hadron on startup, /clear and --resume (an already-running session reports on its next /clear).`);
        break;
      }
      if (flags["uninstall-hook"]) {
        let r;
        try { r = uninstallSessionHook(); } catch (e) { die(`checkpoint --uninstall-hook: ${e.message}`); }
        console.log(r.changed ? `removed from ${r.path}` : `not installed in ${r.path} — nothing to do`);
        break;
      }
      const sub = positional[0];
      const setting = flags.goal !== undefined || flags.next !== undefined || flags.blocked !== undefined || (positional.length && sub !== "show" && sub !== "clear");
      const me = await whoami();
      if (sub === "clear") {
        await api("POST", `/api/sessions/${me.id}/checkpoint`, {});
        console.log("checkpoint cleared");
        break;
      }
      if (!setting || sub === "show") {
        if (flags.json) { console.log(JSON.stringify(me.checkpoint || null, null, 2)); break; }
        if (!me.checkpoint) { console.log("(no checkpoint) — hadron checkpoint --goal \"…\" --next \"…\" [--blocked \"…\"] [-- output files…]"); break; }
        for (const l of checkpointLines(me.checkpoint)) console.log(l);
        break;
      }
      // Merge over the current one: an unmentioned field is kept, an empty
      // string clears it, positionals replace the outputs list.
      const cur = me.checkpoint || {};
      const body = { goal: cur.goal, next: cur.next, blocked: cur.blocked, outputs: cur.outputs };
      for (const f of ["goal", "next", "blocked"]) {
        if (flags[f] === undefined) continue;
        if (flags[f] === true) die(`--${f} needs a value (use --${f} "" to clear it)`);
        body[f] = flags[f];
      }
      if (positional.length) body.outputs = positional;
      const out = await api("POST", `/api/sessions/${me.id}/checkpoint`, body);
      if (flags.json) { console.log(JSON.stringify(out.checkpoint, null, 2)); break; }
      if (!out.checkpoint) { console.log("checkpoint cleared"); break; }
      for (const l of checkpointLines(out.checkpoint)) console.log(l);
      break;
    }
    case "annotations": {
      const sub = positional[0];
      if (sub === "ls") {
        const me = await whoami();
        const out = await api("GET", `/api/sessions/${me.id}/annotations?state=sent`);
        if (flags.json) { console.log(JSON.stringify(out, null, 2)); break; }
        if (!out.comments || !out.comments.length) { console.log("no pending review comments"); break; }
        for (const c of out.comments) {
          console.log(`[${c.id}] ${c.file} — ${c.locationText}`);
          console.log(`    ${String(c.body).split("\n").join("\n    ")}`);
        }
        break;
      }
      if (sub === "resolve") {
        const cid = positional[1];
        if (!cid) die("usage: hadron annotations resolve <id>");
        const me = await whoami();
        const out = await api("POST", `/api/sessions/${me.id}/annotations/${encodeURIComponent(cid)}/resolve`);
        const left = out.summary ? out.summary.sent : "?";
        console.log(`resolved ${cid} (${left} remaining)`);
        break;
      }
      die("usage: hadron annotations <ls [--json] | resolve <id>>");
      break;
    }
    case "watchdog": {
      // Exit codes are the contract for a timer/cron job: 0 alive, 1 not running,
      // 2 wedged (killed if --restart), 3 cannot judge (booting / older build /
      // no .hadron here / heartbeat not landing). Only ever kills a pid that is
      // (a) named by runtime.json, (b) a hadron server by argv, (c) has beaten
      // before and is stale twice 3s apart, and (d) not answering /api/health on
      // the port runtime.json pairs with it.
      const staleAfterS = Number(flags["stale-after"]) > 0 ? Number(flags["stale-after"]) : HEARTBEAT_STALE_AFTER_S;
      const bootGraceS = Number(flags["boot-grace"]) > 0 ? Number(flags["boot-grace"]) : BOOT_GRACE_S;
      const w = await probeWatchdog(staleAfterS, bootGraceS);
      let action = "none";
      if (w.status === "wedged") {
        let httpAlive = false;
        // Probe the port runtime.json pairs with this pid — HADRON_PORT (stamped
        // into every agent pane) may point at another workspace's server.
        if (w.port) { try { httpAlive = (await fetch(`http://127.0.0.1:${w.port}/api/health`, { signal: AbortSignal.timeout(5000) })).ok; } catch {} }
        if (httpAlive) {
          // Loop is turning but the heartbeat isn't landing (fs full/read-only?):
          // not a wedge — refuse to kill a server that is serving.
          w.status = "unknown";
          w.message = w.heartbeatAgeS === null
            ? `pid ${w.pid} writes no heartbeat but /api/health answers — an older build; restart it to get the watchdog (not killing)`
            : `heartbeat is ${w.heartbeatAgeS}s stale but /api/health answers — not killing; check that ${join(HADRON_DIR, "heartbeat")} is writable`;
        } else if (flags.restart) {
          try { process.kill(w.pid, "SIGKILL"); action = "killed"; }
          catch (e) { action = `kill failed: ${e.message}`; }
        } else action = "not restarted (pass --restart)";
      }
      const code = { running: 0, "not-running": 1, wedged: 2, booting: 3, unknown: 3 }[w.status];
      if (flags.json) console.log(JSON.stringify({ ...w, action, exitCode: code }, null, 2));
      else console.log(`${w.status}: ${w.message}${action === "none" ? "" : ` — ${action}`}`);
      process.exit(code);
    }
    case "doctor": {
      // "If this machine reboots now, what comes back?" Read-only. The CLI does
      // the local checks itself (they must run even when the server is down);
      // per-agent findings come from the authenticated GET /api/doctor.
      const icon = { green: "✓", yellow: "⚠", red: "✗", info: "ℹ", na: "·" };
      const local = []; // { level, message }
      const cli = { version: packageVersion(REPO), repoRoot: REPO, ...gitInfo(REPO) };

      // 1. server reachable (unreachable = first finding, the rest still runs)
      let health = null, reachable = false;
      try {
        const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
        if (r.ok) { health = await r.json().catch(() => null); reachable = !!(health && health.ok); }
      } catch {}
      if (!reachable) local.push({ level: "red", message: `server unreachable on :${PORT} (set HADRON_PORT to change) — nothing can be checked live` });

      // 2. runtime.json present + parseable
      if (HADRON_DIR) {
        const rtPath = join(HADRON_DIR, "runtime.json");
        if (!existsSync(rtPath)) local.push({ level: reachable ? "yellow" : "na", message: "runtime.json absent (clean shutdown, or server never wrote it)" });
        else { try { JSON.parse(readFileSync(rtPath, "utf-8")); local.push({ level: "green", message: "runtime.json present and parseable" }); } catch { local.push({ level: "red", message: "runtime.json is corrupt (not JSON) — the CLI cannot discover the port" }); } }
      } else {
        local.push({ level: "yellow", message: "no .hadron/ found walking up from cwd — using defaults" });
      }

      // 3. provenance: server code vs this working tree
      if (reachable) {
        if (health.commit && cli.commit) {
          if (health.commit !== cli.commit) local.push({ level: "red", message: `server is running ${short(health.commit)} (started ${ago(health.startedAt)}), working tree is ${short(cli.commit)} — restart it` });
          else local.push({ level: "green", message: `server matches the working tree (${short(cli.commit)})` });
        } else local.push({ level: "yellow", message: "no git metadata to compare server vs working tree" });
        if (health.dirty) local.push({ level: "yellow", message: "server was started from a dirty tree (server/, bin/, client/ or package.json modified) — what runs is not any commit" });
        if (cli.dirty) local.push({ level: "yellow", message: "working tree has uncommitted changes under server/, bin/, client/ or package.json" });
        if (health.dirtyOther || cli.dirtyOther) local.push({ level: "info", message: "uncommitted changes outside the runtime paths (docs, tests, untracked files) — do not affect what runs" });
        // 4. managedBy: hand-started will not come back
        if (health.managedBy === "systemd" || health.managedBy === "launchd") local.push({ level: "green", message: `server is managed by ${health.managedBy} (boot-restarts)` });
        else local.push({ level: "red", message: `server is ${health.managedBy || "hand-started"} — it will NOT restart after a reboot (run it under ${process.platform === "darwin" ? "launchd" : "systemd"})` });
      }
      // 5. event-loop heartbeat (server/heartbeat.js). A supervisor only restarts a
      // process that DIES; a wedged one needs `hadron watchdog --restart` on a timer
      // (README). Evaluated whether or not HTTP answers — a wedge is exactly the
      // state where it doesn't — and it says the same thing the watchdog would.
      let rtPid = null;
      try { rtPid = JSON.parse(readFileSync(join(HADRON_DIR, "runtime.json"), "utf-8")).pid; } catch {}
      if (HADRON_DIR && rtPid && pidAlive(rtPid)) { // a dead server's last beat proves nothing
        const hbAge = heartbeatAgeMs();
        const hbStale = hbAge !== null && hbAge > HEARTBEAT_STALE_AFTER_S * 1000;
        if (hbAge === null) { if (reachable) local.push({ level: "yellow", message: "no heartbeat file — server still booting, or predates the liveness watchdog (restart it)" }); }
        else if (hbStale && !reachable) local.push({ level: "red", message: `heartbeat is ${Math.round(hbAge / 1000)}s stale and HTTP does not answer — event loop wedged; \`hadron watchdog --restart\` recovers it` });
        else if (hbStale) local.push({ level: "yellow", message: `heartbeat is ${Math.round(hbAge / 1000)}s stale but HTTP answers — the beat isn't landing; check that ${join(HADRON_DIR, "heartbeat")} is writable (watchdog will not kill this)` });
        else local.push({ level: "green", message: `event loop alive (heartbeat ${Math.round(hbAge / 1000)}s ago${reachable && typeof health.eventLoopLagMs === "number" ? `, lag ${health.eventLoopLagMs}ms` : ""})` });
      }

      // 6. quota widget (informational — never a red/yellow: it is optional)
      try {
        const st = quotaInstallStatus({ hadronBin: join(REPO, "bin", "hadron.js") });
        const rc = st.installed ? readClaudeQuota() : null;
        if (st.installed && !st.current) local.push({ level: "yellow", message: "quota widget: claude's statusLine sink points at another checkout of hadron.js — if that path is gone, claude's statusline is broken; `hadron quota --install` from here repoints it" });
        else if (!st.installed) local.push({ level: "info", message: "quota widget: claude statusline sink not installed — `hadron quota --install` adds it (codex usage is read from its rollouts regardless)" });
        else if (!rc) local.push({ level: "info", message: "quota widget: statusline sink installed, no receipt yet — claude writes one on its next turn (subscription sessions only; API-key sessions carry no rate limits)" });
        else local.push({ level: "green", message: `quota widget: claude receipt ${ago(rc.at)} (${rc.windows.map((w) => `${w.label} ${w.usedPct}%`).join(" · ")})` });
        // Generic sources (hadron-quota.d/<name>.json): one row per file — a
        // file that is skipped is a silent widget gap, so it is yellow and says why.
        const ex = readQuotaSources();
        // An ignored optional field (detail/level out of contract) rides on the green row: the gauge shows, the typo is named.
        for (const v of ex.sources) local.push({ level: "green", message: `quota source ${v.label} (hadron-quota.d/${v.name}.json): receipt ${ago(v.at)} (${v.windows.length ? v.windows.map((w) => `${w.label} ${w.usedPct}%${quotaLevelMark(w)}`).join(" · ") : "every window reset"})${v.notes && v.notes.length ? ` — ${v.notes.join("; ")} (the file is still read — the contract is in README "Quota sources")` : ""}` });
        for (const pr of ex.problems) local.push({ level: "yellow", message: `quota source ${pr.file} skipped: ${pr.error} — the contract is in README "Quota sources"` });
      } catch (e) { local.push({ level: "info", message: `quota widget: ${e.message}` }); }

      // per-agent findings + caps (authenticated GET — send the token on this GET)
      let doctor = null;
      if (reachable) {
        try {
          const headers = TOKEN ? { "x-hadron-token": TOKEN } : {};
          const r = await fetch(`${BASE}/api/doctor`, { headers, signal: AbortSignal.timeout(8000) });
          if (r.status === 401) local.push({ level: "red", message: "GET /api/doctor rejected the token (401) — check .hadron/token" });
          else if (!r.ok) local.push({ level: "red", message: `GET /api/doctor failed (${r.status})` });
          else doctor = await r.json();
        } catch (e) { local.push({ level: "red", message: `GET /api/doctor errored — ${e.message}` }); }
      }

      if (doctor && doctor.serverLog) {
        if (doctor.serverLog.ok) local.push({ level: "green", message: "server.log: console mirrored to .hadron/server.log" });
        else local.push({ level: "yellow", message: `server.log: not written (${doctor.serverLog.error || "?"}) — the console is not mirrored; check that .hadron/server.log is writable` });
      }
      if (doctor && doctor.pinRoots && doctor.pinRoots.bad > 0) {
        local.push({ level: "yellow", message: `file jail: ${doctor.pinRoots.bad} HADRON_PIN_ROOTS entr${doctor.pinRoots.bad === 1 ? "y" : "ies"} ignored (each must be an absolute existing folder below HOME's level, not /, not HOME or above it, not a system folder) — files there stay closed to the panel; server.log names the count` });
      }
      if (doctor && doctor.pinRoots && doctor.pinRoots.home) {
        const h = doctor.pinRoots.home;
        local.push({ level: "info", message: h.on ? `file jail: home folder rule on — ${h.why || "home files open"}; HADRON_PIN_HOME=0 turns it off` : `file jail: home folder rule off (${h.why || "?"}) — outside the workspace only HADRON_PIN_ROOTS and agents' folders open` });
      }
      if (doctor && doctor.pinRoots && Array.isArray(doctor.pinRoots.recordedNoGrant) && doctor.pinRoots.recordedNoGrant.length) {
        local.push({ level: "info", message: `file jail: ${doctor.pinRoots.recordedNoGrant.join(", ")} — recorded folder is /, HOME or a system folder, so the panel reads and writes there only under the general rules` });
      }
      if (doctor && doctor.configProblem) {
        local.push({ level: "yellow", message: `workspace config: ${doctor.configProblem.error} (since ${doctor.configProblem.at}) — launchers, kernels, groups and landing are on the built-in defaults and every config write is refused until the file parses; fix it by hand (Hadron left it untouched)` });
      }
      if (doctor && doctor.perfLog && !doctor.perfLog.ok) {
        local.push({ level: "yellow", message: `perf log: not written (${doctor.perfLog.error || "?"}) — \`hadron perf\` has nothing new; check that .hadron/logs/ is writable` });
      }
      // Errors the process guard absorbed: the server is up, but something
      // threw where nothing caught it — a bug to read about in server.log.
      if (doctor && doctor.earlyInputDropped) local.push({ level: "yellow", message: `terminal: ${doctor.earlyInputDropped} input message${doctor.earlyInputDropped === 1 ? "" : "s"} typed before a terminal had attached ${doctor.earlyInputDropped === 1 ? "was" : "were"} dropped since boot (more than the early buffer holds while tmux answered) — server.log names the agent` });
      if (doctor && doctor.guard && (doctor.guard.uncaught || doctor.guard.unhandledRejections)) {
        const g = doctor.guard;
        local.push({ level: "yellow", message: `server survived ${g.uncaught} uncaught exception${g.uncaught === 1 ? "" : "s"} + ${g.unhandledRejections} unhandled rejection${g.unhandledRejections === 1 ? "" : "s"} since boot (last ${g.lastAt || "?"}: ${g.lastError || "?"}) — see .hadron/server.log (the row stays until the next restart)` });
      }
      // tmux responsiveness as the server's own calls saw it. A paging tmux
      // server (RSS in the GB, swap in use) answers every call slowly; a call
      // over the timeout was SIGKILLed and the agent op it served was refused.
      if (doctor && doctor.tmux && typeof doctor.tmux.calls === "number") {
        const t = doctor.tmux;
        // The health probe's verdict (server/tmux-health.js): latency from the
        // state detector's own per-second batch, RSS/swap from /proc (Linux —
        // "memory unknown" until the first sample). Never a kill: the row says what to look at.
        // Scrollback inventory (one list-panes per memory sample): tmux keeps
        // every pane's history in its own memory, so lines ARE the RSS. Hadron
        // caps its own sessions at creation (HADRON_TMUX_HISTORY_LINES, 5000);
        // a pane made before the cap keeps its old limit until its history is
        // cleared — the row says which to clear.
        const memBadRow = (t.level === "warn" || t.level === "down") && (t.reasons || []).some((r) => /RSS|swap/i.test(r));
        const h = t.history && typeof t.history.lines === "number" ? t.history : null;
        // The uncapped count is information, not advice: a pane allocated
        // before the cap (or one whose cap chain failed — historyCapFailures has
        // its own row) keeps its limit until its session is recreated.
        const histInfo = h && h.uncapped ? `${h.uncapped} Hadron pane${h.uncapped === 1 ? "" : "s"} ${h.uncapped === 1 ? "has" : "have"} a limit above the ${h.cap}-line cap (${t.historyCapFailures ? "allocated before the cap or with a failed cap" : "allocated before the cap"}; kept until the session is recreated)` : "";
        const histLine = h ? `scrollback ${h.lines} lines over ${h.panes} panes${h.largest ? ` (largest${h.largest.session ? ` ${h.largest.session}` : ""}: ${h.largest.lines}${h.largest.session ? "" : ", not a Hadron pane"})` : ""}${histInfo ? `; ${histInfo}` : ""}` : "";
        // Yellow only for panes that HOLD more than the cap — what clear-history
        // frees. The limit survives the clear, so a busy pane fills up again:
        // the durable remedy is recreating the session (hadron close + respawn).
        const histAdvice = h && h.overCap ? `${h.overCap} Hadron pane${h.overCap === 1 ? "" : "s"} hold${h.overCap === 1 ? "s" : ""} more than the ${h.cap}-line cap (${h.overCapLines} lines) — \`tmux clear-history -t <session>\` frees the lines now; the pane keeps its old limit and fills up again until its session is recreated (\`hadron close\` + respawn), so clear the idle ones and recreate the busy ones` : "";
        if (t.level === "warn" || t.level === "down") {
          const gb = (mb) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);
          const mem = typeof t.rssMb === "number" ? `RSS ${gb(t.rssMb)}${typeof t.swapMb === "number" ? ` + ${gb(t.swapMb)} swap` : ""}` : `memory unknown (${t.memError || "not read yet"})`;
          const alerts = t.ntfy ? (t.ntfy.enabled ? (t.ntfy.topicReadable ? "ntfy alerts on" : "ntfy alerts on but ~/.ntfy_topic_log is unreadable") : "ntfy alerts off (View → tmux Alerts via ntfy)") : "";
          const memBad = (typeof t.rssMb === "number" && t.warnRssMb > 0 && t.rssMb >= t.warnRssMb) || (typeof t.swapGrowthMb === "number" && t.warnSwapMb > 0 && t.swapGrowthMb >= t.warnSwapMb) || (typeof t.swapMb === "number" && t.swapCeilingMb > 0 && t.swapMb >= t.swapCeilingMb);
          const refused = (t.reasons || []).some((r) => /refused/.test(r));
          const advice = memBad ? `a tmux this size is paging: ${histAdvice ? `${histAdvice}; ` : ""}close finished agents' sessions, or restart the tmux server by hand when no agent is working${histInfo ? ` (${histInfo})` : ""}`
            : refused ? "the probes are refused at once — is the tmux server still alive (`tmux list-sessions`)?"
            : t.level === "down" ? "it is not answering at all — if it is alive it is probably paging or wedged: check its RSS" + (typeof t.swapMb === "number" ? "/swap (/proc/<pid>/status)" : " (`ps -o rss= -p <pid>`)") + " and `tmux list-sessions`"
            : "it is answering slowly — under load, or starting to page: check its RSS" + (typeof t.swapMb === "number" ? "/swap (/proc/<pid>/status)" : " (`ps -o rss= -p <pid>`)") + "";
          local.push({ level: "yellow", message: `tmux ${t.level === "down" ? "is not answering" : "is degraded"} since ${t.since || "?"}: ${(t.reasons || []).join("; ") || "?"} (pid ${t.pid || "?"}, ${mem}, p95 ${t.latencyP95Ms ?? "n/a"} ms over the last minute${alerts ? `; ${alerts}` : ""}) — Hadron never kills it; ${advice}${!memBad && histInfo ? ` (${histInfo})` : ""}` });
        }
        if (t.timeouts || t.busyRefusals) local.push({ level: "yellow", message: `tmux: ${t.timeouts} call${t.timeouts === 1 ? "" : "s"} timed out (> ${t.timeoutMs} ms) and ${t.busyRefusals} terminal connect${t.busyRefusals === 1 ? "" : "s"} refused as busy since boot (last timeout ${t.lastTimeoutAt || "?"}, ${t.lastTimeoutCmd || "?"}) — the tmux server is overloaded or paging; check its RSS${typeof t.swapMb === "number" ? "/swap" : ""} (\`tmux display -p '#{pid}'\`, ${typeof t.swapMb === "number" ? "/proc/<pid>/status" : "\`ps -o rss= -p <pid>\`"})` });
        else if (t.slowCalls) local.push({ level: "yellow", message: `tmux: ${t.slowCalls} of ${t.calls} calls slower than ${t.slowMs} ms since boot (slowest ${t.maxMs} ms, last ${t.lastSlowAt || "?"}: ${t.lastSlowCmd || "?"}) — the tmux server is under load` });
        else if (t.level !== "warn" && t.level !== "down") local.push({ level: "green", message: `tmux: ${t.calls} calls since boot, none slower than ${t.slowMs} ms (max ${t.maxMs} ms)${typeof t.rssMb === "number" ? `; server pid ${t.pid} RSS ${t.rssMb} MB${typeof t.swapMb === "number" ? ` + ${t.swapMb} MB swap` : ""}${typeof t.swapGrowthMb === "number" && t.swapGrowthMb > 0 ? ` (+${t.swapGrowthMb} MB this hour)` : ""}` : ""}${typeof t.latencyP95Ms === "number" ? `, probe p95 ${t.latencyP95Ms} ms` : ""}${histLine ? `; ${histLine}` : ""}` });
        if (histAdvice && !memBadRow) local.push({ level: "yellow", message: `tmux scrollback: ${histAdvice}` });
        if (t.historyCapFailures) local.push({ level: "yellow", message: `tmux scrollback: the cap could not be applied to ${t.historyCapFailures} session${t.historyCapFailures === 1 ? "" : "s"} created since boot — they keep tmux's global history-limit (server.log names them and the tmux error)` });
      }
      const agents = (doctor && doctor.agents) || [];
      const reds = local.filter((f) => f.level === "red").length + agents.filter((a) => a.finding.level === "red").length;
      const yellows = local.filter((f) => f.level === "yellow").length + agents.filter((a) => a.finding.level === "yellow").length;

      if (flags.json) {
        console.log(JSON.stringify({ cli, server: health, local, doctor }, null, 2));
        process.exit(reds ? 1 : 0);
      }

      console.log("hadron doctor — if this machine reboots now, what comes back?\n");
      if (reachable) {
        const st = health.dirty ? " (dirty)" : health.commit ? " (clean)" : "";
        console.log(`server   ${short(health.commit)}${st}  pid ${health.pid}  ${health.managedBy || "hand-started"}  started ${ago(health.startedAt)}`);
      } else {
        console.log(`server   unreachable on :${PORT}`);
      }
      if (doctor && doctor.claudeCaps) {
        const c = doctor.claudeCaps;
        console.log(`caps     ${c.probed ? `claude --session-id: ${c.supportsSessionId ? "yes" : "no"}  --resume: ${c.resume ? "yes" : "no"}` : "claude not found on the server's PATH"}   (server-side probe)`);
        console.log(`boot     ${doctor.bootGeneration} (source: ${doctor.bootIdSource})`);
      }
      if (doctor && doctor.sessionRegistry) {
        const r = doctor.sessionRegistry;
        // Rejected records by reason: a tmux-less one whose claude runs under
        // a pane of this tmux server is an old claude (say which version and
        // the fix); a live claude under none of its panes is usually a claude
        // outside tmux (desktop app, plain terminal — never writes the field)
        // but could sit deeper than the walk sees, so it is named, not
        // "ignored"; a stale one's process exited or its pid was reused;
        // anything else is genuinely malformed. When the pane list could not
        // be read nothing can be placed and the header says so. (An older
        // server sends only the raw count.)
        const rej = r.rejected || {};
        const split = r.tmuxless || { oldClaude: rej["no-tmux"] || 0, notUnderPane: 0, stale: 0, panesKnown: true };
        const other = Object.entries(rej).filter(([k]) => k !== "no-tmux").reduce((n, [, v]) => n + v, 0);
        const parts = [];
        const n = split.oldClaude;
        if (n) parts.push(`${n} record${n === 1 ? "" : "s"}${r.tmuxlessVersions && r.tmuxlessVersions.length ? ` (claude ${r.tmuxlessVersions.join("/")})` : ""} lack${n === 1 ? "s" : ""} the tmux field — upgrade claude (${r.tmuxSince ? `${r.tmuxSince} verified` : "see server"})`);
        if (split.notUnderPane) parts.push(split.panesKnown === false ? `${split.notUnderPane} lack the tmux field — old claude or outside tmux, the pane list could not be read` : `${split.notUnderPane} not under a pane of this tmux server (a claude outside tmux never writes the field)`);
        if (split.stale) parts.push(`${split.stale} stale (process exited or pid reused)`);
        if (other) parts.push(`${other} malformed`);
        console.log(`registry ${r.available ? `${r.entries} live claude record${r.entries === 1 ? "" : "s"} in ${r.root}${parts.length ? ` (${parts.join("; ")})` : ""}` : `${r.root} ${r.reason || "unavailable"} — claude's session registry is the deterministic pane→session source (claude ≥ 2.1.26x); falling back to transcript scraping`}`);
      }

      console.log("\nLocal:");
      for (const f of local) console.log(`  ${icon[f.level]} ${f.message}`);

      console.log(`\nAgents (${agents.length} live):`);
      if (!agents.length) console.log("  (none)");
      for (const a of agents) {
        console.log(`  ${icon[a.finding.level]} ${a.name}${a.group ? ` [${a.group}]` : ""}  ${a.paneCommand || "(no pane)"}  — ${a.finding.message}${a.finding.crossCheck ? `  [${a.finding.crossCheck}]` : ""}`);
        if (/^claude/i.test(a.paneCommand || "")) {
          console.log(`      tmux session PATH resolves claude to: ${a.pathResolvesClaudeTo || "(not on the fresh-shell PATH)"}   (a shell rc file may change it)${a.registry ? `  · registry: ${a.registry}${a.registryAgrees === false ? " (its id differs from the checkpoint — the tracker reconciles within 30 s)" : ""}` : ""}`);
        }
      }

      const verdict = reds ? "FAIL" : yellows ? "OK (with warnings)" : "OK";
      console.log(`\n${reds} red, ${yellows} yellow  →  ${verdict}`);
      if (reds) process.exit(1);
      break;
    }
    case "perf": {
      // Local read of .hadron/logs/perf*.jsonl (server/perf-log.js) — works
      // with the server down, which is when the question gets asked.
      if (!HADRON_DIR) die("no .hadron/ found walking up from here — run inside a workspace");
      const sinceMs = parseSince(flags.since);
      if (sinceMs === null) die(`--since: use <n>s|m|h|d (e.g. 30m, 1h, 2d) or all, not ${JSON.stringify(flags.since)}`);
      const sum = summarizePerf({ dir: join(HADRON_DIR, "logs"), sinceMs });
      if (flags.json) { console.log(JSON.stringify(sum, null, 2)); break; }
      const span = sinceMs === Infinity ? "everything on disk" : `last ${typeof flags.since === "string" && flags.since ? flags.since : "1h"}`;
      if (!sum.samples) {
        console.log(`hadron perf — ${span}: no samples${sum.files ? "" : " (no .hadron/logs/perf.jsonl yet — a running server writes it; is this build the one that does?)"}`);
        break;
      }
      const fmt = (v) => (v === null || v === undefined ? "-" : Math.round(v));
      const fmtT = (iso) => iso.replace("T", " ").slice(0, 19);
      console.log(`hadron perf — ${span}: ${sum.samples} samples, ${fmtT(sum.from)} → ${fmtT(sum.to)} UTC${sum.malformed ? `, ${sum.malformed} malformed lines skipped` : ""}\n`);
      const table = (title, cols, rows) => {
        if (!rows.length) { console.log(`${title}: none\n`); return; }
        const widths = cols.map((c, i) => Math.max(c.label.length, ...rows.map((r) => String(c.get(r)).length)));
        console.log(`${title}`);
        console.log("  " + cols.map((c, i) => (i === 0 ? c.label.padEnd(widths[i]) : c.label.padStart(widths[i]))).join("  "));
        for (const r of rows) console.log("  " + cols.map((c, i) => (i === 0 ? String(c.get(r)).padEnd(widths[i]) : String(c.get(r)).padStart(widths[i]))).join("  "));
        console.log("");
      };
      const ms = (k) => (r) => fmt(r[k]);
      table("API latency (ms)", [
        { label: "route", get: (r) => `${r.method} ${r.route}` }, { label: "n", get: (r) => r.n }, { label: "p50", get: ms("p50") }, { label: "p95", get: ms("p95") }, { label: "max", get: ms("max") }, { label: "5xx", get: (r) => r.errors },
      ], sum.http.slice(0, 25));
      table("tmux calls slower than 500 ms", [
        { label: "command", get: (r) => r.cmd }, { label: "n", get: (r) => r.n }, { label: "p50", get: ms("p50") }, { label: "p95", get: ms("p95") }, { label: "max", get: ms("max") }, { label: "timed out", get: (r) => r.timeouts },
      ], sum.tmux);
      table("terminal connect → first byte (ms)", [
        { label: "", get: () => "all terminals" }, { label: "n", get: (r) => r.n }, { label: "p50", get: ms("p50") }, { label: "p95", get: ms("p95") }, { label: "max", get: ms("max") },
      ], sum.ws.n ? [sum.ws] : []);
      // Browser-side (client/perf.js): the page itself stalling.
      const ui = sum.ui;
      if (!ui.freezes.n) console.log("page freezes (main thread blocked ≥ 200 ms): none\n");
      else {
        console.log(`page freezes (main thread blocked ≥ 200 ms): ${ui.freezes.n}, ${(ui.freezes.totalMs / 1000).toFixed(1)} s frozen in all — p50 ${fmt(ui.freezes.p50)} ms, p95 ${fmt(ui.freezes.p95)} ms, max ${fmt(ui.freezes.max)} ms\n`);
        table("what the page was doing when it froze", [
          { label: "mark", get: (r) => r.label }, { label: "freezes", get: (r) => r.n }, { label: "total ms", get: (r) => Math.round(r.ms) },
        ], ui.causes);
        table("worst freezes", [
          { label: "time (UTC)", get: (r) => fmtT(r.t) }, { label: "ms", get: (r) => r.ms }, { label: "view", get: (r) => r.view || "-" }, { label: "agent", get: (r) => r.agent || "-" },
          { label: "marks / scripts", get: (r) => [...r.marks, ...r.scripts].join(", ") || "-" },
        ], ui.worst);
      }
      table("agent switch → next frame (ms)", [
        { label: "view", get: (r) => r.view }, { label: "n", get: (r) => r.n }, { label: "p50", get: ms("p50") }, { label: "p95", get: ms("p95") }, { label: "max", get: ms("max") },
      ], ui.switches);
      table("chat opened → first items drawn (ms)", [
        { label: "", get: () => "all chats" }, { label: "n", get: (r) => r.n }, { label: "p50", get: ms("p50") }, { label: "p95", get: ms("p95") }, { label: "max", get: ms("max") },
      ], ui.chatload.n ? [ui.chatload] : []);
      break;
    }
    case "quota": {
      // Local reads (server/quota.js) so it works with the server down; the
      // dashboard's widget reads the same files through GET /api/quota.
      const hadronBin = join(REPO, "bin", "hadron.js");
      if (flags.install && flags.uninstall) die("choose one of --install / --uninstall");
      if (flags.install) {
        let r;
        try { r = installQuotaSink({ hadronBin }); } catch (e) { die(`quota --install: ${e.message}`); }
        if (!r.changed) console.log(`already installed in ${r.path}:\n  ${r.command}`);
        else console.log(`${r.repaired ? `repointed the sink from another checkout (was: ${r.repaired})\ninstalled` : "installed"} in ${r.path} (backup: ${r.path}.hadron-bak)\n  statusLine.command = ${r.command}\n${r.wrapped ? "your previous statusline runs unchanged after the sink (--tee passes claude's JSON through)" : "no previous statusline — the sink prints a compact \"5h N% · 7d N%\" line"}\nrunning claude sessions pick the new statusline up on their next turn (settings.json is re-read; verified 2.1.28x) — the first receipt lands within a minute of any turn.`);
        break;
      }
      if (flags.uninstall) {
        let r;
        try { r = uninstallQuotaSink(); } catch (e) { die(`quota --uninstall: ${e.message}`); }
        console.log(r.changed ? `removed from ${r.path}${r.restored ? `\n  statusLine.command = ${r.restored}` : " (statusLine entry removed — there was none before)"}` : `not installed in ${r.path} — nothing to do`);
        break;
      }
      const q = readQuota();
      let st = null;
      try { st = quotaInstallStatus({ hadronBin }); } catch (e) { st = { installed: false, error: e.message }; }
      if (flags.json) { console.log(JSON.stringify({ ...q, sink: st }, null, 2)); break; }
      const width = Math.max(7, ...(q.sources || []).map((v) => v.label.slice(0, 12).length + 1), ...(q.sourceProblems || []).map((pr) => pr.name.slice(0, 12).length + 1));
      const line = (name, v) => console.log(`${name.padEnd(width)}${v ? (v.windows.length ? v.windows.map((w) => `${w.label} ${w.usedPct}%${quotaLevelMark(w)}${w.resetsAt ? ` (resets ${resetsIn(w.resetsAt)})` : ""}${w.detail ? ` — ${w.detail}` : ""}`).join("  ·  ") : "every window reset") + `   as of ${ago(v.at)}` : "unknown"}`);
      line("claude", q.claude);
      line("codex", q.codex);
      for (const v of q.sources || []) { line(v.label.slice(0, 12), v); for (const n of v.notes || []) console.log(`${"".padEnd(width)}note: ${n} (the file is still read)`); }
      for (const pr of q.sourceProblems || []) {
        // a stale receipt: its last picture, as written (levels included)
        const last = pr.stale && Array.isArray(pr.windows) && pr.windows.length ? ` — last: ${pr.windows.map((w) => `${w.label} ${w.usedPct}%${quotaLevelMark(w)}${w.detail ? ` (${w.detail})` : ""}`).join(", ")}` : "";
        console.log(`${pr.name.slice(0, 12).padEnd(width)}skipped: ${pr.error} (${pr.file})${last}`);
      }
      console.log(st.installed ? (st.current ? `${"sink".padEnd(width)}installed in claude's statusLine` : `${"sink".padEnd(width)}installed from ANOTHER checkout — \`hadron quota --install\` from here repoints it (${st.command})`) : st.error ? `sink    ${st.error}` : "sink    not installed — `hadron quota --install` (claude usage stays unknown without it)");
      break;
    }
    case "quota-sink": {
      // Statusline filter: claude pipes its status JSON in on every turn. Keep
      // the rate-limit windows in a receipt (server/quota.js — allowlisted, no
      // session id/cwd), then either echo the JSON to the wrapped statusline
      // (--tee) or print a compact line. Exit 0 whatever happens: a statusline
      // that fails is a statusline claude stops showing.
      let buf = Buffer.alloc(0);
      let truncated = false;
      try {
        if (!process.stdin.isTTY) {
          const chunks = [];
          let n = 0;
          for await (const c of process.stdin) { if (n < STDIN_MAX_BYTES) chunks.push(c); else truncated = true; n += c.length; }
          buf = Buffer.concat(chunks);
        }
      } catch {}
      let payload = null;
      if (!truncated) { try { payload = JSON.parse(buf.toString("utf-8")); } catch {} }
      const rl = pickClaudeRateLimits(payload);
      // Queue the output first, then the disk write, and exit only once stdout
      // has drained: a piped stdout is asynchronous, and process.exit() right
      // after write() hands the wrapped statusline the first 64 KB only.
      const done = () => process.exit(0);
      if (flags.tee) process.stdout.write(buf, done);
      else if (rl) process.stdout.write(["five_hour", "seven_day"].filter((k) => rl[k]).map((k) => `${k === "five_hour" ? "5h" : "7d"} ${rl[k].used_percentage}%`).join(" · ") + "\n", done);
      try { writeReceipt(rl); } catch {}
      if (!flags.tee && !rl) done();
      break;
    }
    case "version":
    case "--version":
    case "-v": {
      // Provenance gate: is the server on :PORT running the code in this
      // working tree? Exit 1 on mismatch, dirty tree, or whenever the server's
      // provenance cannot actually be verified (unreachable, error, malformed,
      // older build) — a gate that passes without comparing is not a gate.
      const cli = { version: packageVersion(REPO), repoRoot: REPO, ...gitInfo(REPO) };
      let srv = null, status = "ok", detail = "";
      try {
        const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) { status = "error"; detail = `HTTP ${r.status}`; }
        else {
          try { srv = await r.json(); } catch { status = "malformed"; detail = "response is not JSON"; }
          if (srv && (typeof srv !== "object" || srv.ok !== true)) { status = "malformed"; detail = "not a Hadron health response"; srv = null; }
          else if (srv && !srv.commit && !srv.version) { status = "no-provenance"; detail = "server predates provenance reporting"; }
        }
      } catch (e) {
        status = e && e.name === "TimeoutError" ? "timeout" : "unreachable";
        detail = status === "timeout" ? "no response within 5s" : `nothing listening on :${PORT} (set HADRON_PORT to change)`;
      }
      const problems = [];
      if (status !== "ok") problems.push(`server provenance not verified — ${status}: ${detail}${status === "no-provenance" ? " — restart it" : ""}`);
      else if (srv.commit && cli.commit) {
        if (srv.commit !== cli.commit) problems.push(`server is running ${short(srv.commit)} (started ${ago(srv.startedAt)}), working tree is ${short(cli.commit)} — restart it`);
      } else if (srv.version !== cli.version) {
        problems.push(`no git metadata to compare commits; server version ${srv.version || "?"} (started ${ago(srv.startedAt)}) ≠ working tree ${cli.version || "?"} — restart it`);
      } else problems.push(`no git metadata on ${!cli.commit && !srv.commit ? "either side" : !cli.commit ? "the CLI side" : "the server side"} — only package versions compared (both ${cli.version || "?"})`);
      if (srv && srv.dirty) problems.push(`server was started from a dirty tree (${short(srv.commit)}+local edits under server/, bin/, client/ or package.json) — what runs is not any commit`);
      if (cli.dirty) problems.push("working tree has uncommitted changes under server/, bin/, client/ or package.json");
      // Informational only — must not fail the gate: "versions match, no commits",
      // and edits outside the runtime paths (docs, tests, untracked files).
      const notes = [];
      if ((srv && srv.dirtyOther) || cli.dirtyOther) notes.push("uncommitted changes outside the runtime paths (docs, tests, untracked files) — do not affect what runs");
      const blocking = problems.filter((p) => !p.startsWith("no git metadata on "));
      if (flags.json) { console.log(JSON.stringify({ cli, server: srv, status, problems, notes }, null, 2)); if (blocking.length) process.exit(1); break; }
      const state = (g) => g.dirty === null ? "" : g.dirty ? " (dirty)" : " (clean)";
      console.log(`hadron ${cli.version || "?"}`);
      console.log(`cli:    ${short(cli.commit)}${state(cli)}  ${cli.repoRoot}`);
      if (status !== "ok") console.log(`server: ${status} on :${PORT} — ${detail}`);
      else console.log(`server: ${short(srv.commit)}${state(srv)}  started ${ago(srv.startedAt)}, pid ${srv.pid}, ${srv.managedBy || "hand-started"}${srv.repoRoot && srv.repoRoot !== cli.repoRoot ? `, from ${srv.repoRoot}` : ""}`);
      for (const p of problems) console.error(`${blocking.includes(p) ? "⚠" : "ℹ"} ${p}`);
      for (const n of notes) console.error(`ℹ ${n}`);
      if (blocking.length) process.exit(1);
      break;
    }
    default: {
      const known = cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h";
      if (!known) console.error(`hadron: unknown command "${cmd}"\n`);
      (known ? console.log : console.error)(`hadron — manage Hadron agents from the terminal

Commands:
  hadron ls [--json] [--archived] [--all]  list all agents (--archived: the archive instead; --all: every running
                                          Hadron server of this user, across workspaces)
  hadron whoami [--json]                   show the current agent (resolved by the server)
  hadron spawn <name> [flags]              create an agent
       --group G  --task "..."  --cwd path
       --launch claude|cursor|codex|shell|<custom>  --start  --related a,b  --artifact p
       (custom launchers are defined in .hadron/config.json "launchers" — see docs/CONFIGURATION.md)
  hadron pin [name|id]                     pin an agent to the deck's 📌 Pinned section (no arg = self)
  hadron unpin [name|id]                   unpin (no arg = self)
  hadron park [name|id]                    fold an agent into its group's stale row (nothing is killed
                                           or archived; it comes back when it next needs you) (no arg = self)
  hadron unpark [name|id]                  unfold (no arg = self)
  hadron handoff [name|id] --to claude|cursor|codex [--launch L]
                                           continue this agent's work on another CLI (claude out of budget →
                                           cursor-agent or codex, and back): a handoff written from its checkpoint, last
                                           exchanges and git changes goes to a linked agent in the same cwd as
                                           its first message; the source is parked (no arg = self)
  hadron close [name|id ...]               archive agent(s): tmux dies, JSON kept (no arg = self;
                                           several targets allowed — self is archived last)
  hadron restore <name|id ...>             bring archived agent(s) back (searches the archive)
  hadron adopt <name|id> --session-id <uuid> [--force]
                                           hand Hadron a claude session id it could not scrape (hand-attached
                                           agent, shared cwd); verified against ~/.claude/projects unless --force
  hadron orphans [ls] [--json]             tmux sessions of this workspace that no agent record claims (found at
                                           boot; "hadron ls" lists them too)
  hadron orphans adopt <tmux|id> | --all   bring one (or every) orphan back as an agent (restores its record if
                                           one is on disk, else a blank one named by its id)
  hadron orphans kill <tmux|id> | --all    kill the orphan tmux session(s)
  hadron artifacts pin [--auto | <path...>] pin files to the current agent's panel (alias: add)
  hadron artifacts unpin <path...>         remove pinned files — the path that pinned a file unpins
                                           it, deleted or not, so does the absolute path that
                                           ls prints (alias: rm; a path that is not pinned → exit 1,
                                           the others are still removed; a relative name pinned
                                           both at the workspace root and under the cwd is refused)
  hadron artifacts ls                      list the current agent's pinned files
      … --agent <name|id>                  on pin / unpin / ls: another agent's panel instead of the
                                           current pane's (a planner session maintaining a worker)
                                           — relative paths resolve against the workspace, then
                                           THAT agent's cwd, so pass absolute paths from elsewhere
  hadron notes [show|set "..."|append "..."]
  hadron checkpoint [show] [--json]        the current agent's handoff (goal / → next / ⚠ blocked / outputs)
  hadron checkpoint --goal "..." --next "..." [--blocked "..."] [-- <output files...>]
                                           write it (merges over the current one; "" clears a field) —
                                           shown on the card while the agent is idle/done and the
                                           first thing a resumed session reads
  hadron checkpoint clear                  remove it (an output file literally named "clear" needs --goal)
  hadron checkpoint --install-hook         add \`hadron checkpoint --hook\` to claude's SessionStart hooks
                                           in ~/.claude/settings.json (explicit, idempotent, backed up;
                                           --uninstall-hook reverts): claude then tells Hadron its own
                                           session id on start, /clear and --resume — conversation pane,
                                           process ancestry and transcript path verified, so a shell tab,
                                           a split, a nested claude or a forged request can't rename you
  hadron kernels [show [--json]]           show notebook kernel envs (marimo/jupyter)
  hadron kernels set --marimo PATH         set a kernel env (merges — the other runtime is
       [--jupyter PATH]                    kept; path must contain bin/python3)
  hadron annotations ls [--json]           list pending review comments for the current agent
  hadron annotations resolve <id>          mark a review comment done
  hadron doctor [--json]                   "if this machine reboots now, what comes back?" —
                                           server provenance/managedBy + per-agent resume health;
                                           exit 1 on any red row or red summary item
  hadron quota [--json]                    Claude 5h/7d + Codex usage windows, read locally (no server
                                           needed); \`hadron quota --install\` puts \`hadron quota-sink\`
                                           in front of claude's statusLine in ~/.claude/settings.json
                                           (explicit, idempotent, backed up; --uninstall reverts) so
                                           claude's own rate-limit numbers reach the dashboard widget
  hadron version [--json]                  CLI vs server provenance (commit/dirty/managedBy);
                                           exit 1 when the server is stale, a tree is dirty, or
                                           the server could not be verified (down/timeout/older)
  hadron perf [--since 1h|30m|2d|all] [--json]
                                           p50/p95/max from .hadron/logs/perf.jsonl: API latency per
                                           route, tmux calls over 500 ms, terminal connect → first
                                           byte (daily files, 7 kept) — "was it slow before it died?"
  hadron watchdog [--restart] [--json]     is the server's event loop alive? reads runtime.json +
       [--stale-after <s>] [--boot-grace <s>]  the .hadron/heartbeat mtime (no HTTP needed); exit 0
                                           alive, 1 not running, 2 wedged, 3 cannot judge
                                           (still booting / older build / no .hadron here).
                                           --restart SIGKILLs a wedged server so systemd/launchd
                                           relaunch it — run from a timer (see README)
  hadron skills install                    symlink operation skills into ~/.claude/skills/ (additive)
  hadron skills sync                       like install, but also prune our own dead links
  hadron skills [status|uninstall]
  hadron message <name|id> "text" [--no-enter] [--raw] [--force]
                                           deliver a prompt to a running agent — reliable for
                                           multiline/special chars (tmux buffer paste); '-' or
                                           piped stdin reads the text from stdin. Sent from inside
                                           a hadron agent session, the text is prefixed with a
                                           sender-attribution line (--raw suppresses it).
                                           Refused when the agent's pane is a bare shell
                                           (agent exited) — --force pastes anyway. Never typed
                                           into a dialog: while one is up the message is queued
                                           on the agent ("queued …", exit 0) and Hadron sends it
                                           once the agent is back at its prompt — do not resend
  hadron send <name|id> "keys"             low-level: type raw keys + Enter into a pane, unconditionally —
                                           into a dialog they are its answer; use \`hadron message\` for messages

Targets accept an agent id or its exact name (case-insensitive); ambiguous
names list the candidates and exit. Unrecognised --flags are an error (exit 1);
\`hadron <command> --help\` prints this text; \`--\` ends option parsing (a message or
note may start with --). Permanent deletion is deliberately not a CLI verb — use
the dashboard (Agents → Delete Agent).

Env: HADRON_PORT / HADRON_TOKEN override; otherwise both are read from the
nearest .hadron/ (runtime.json + token) walking up from cwd; port defaults to 3000.`);
      if (!known) process.exit(1);
    }
  }
}

main();
