// Static lint: no test reaches the SHARED tmux server.
//
// This is a lint over the test sources, not a proof. It reads what a call site
// shows literally and misses what only runs: a binary name or argv built at
// run time, a script written to disk and executed later, a helper in another
// module. The runners' checks (run-all.js: shared-server sessions created
// under the run's temp prefix, tmux processes left on its sockets) catch what
// a static read cannot.
//
// The rules, per call site:
//   - every spawn of server/index.js gives the server a private tmux server:
//     its `env` carries HADRON_TMUX_SOCKET, `...<x>.env` of a privateTmux(),
//     or an object (one level through a named const) that does;
//   - every tmux the tests run directly names its socket with -S (after an
//     optional -u), or is `tmux -V`: argv calls (execFileSync / execFile /
//     spawnSync / spawn from child_process, under any alias or namespace, and
//     node-pty's spawn), `env … tmux …` argv, `sh|bash -c "…"` strings,
//     execSync / exec strings, and .sh files. The binary may be a literal or a
//     const holding a path whose basename is tmux.
// private-tmux.js's sharedSessions() is the one read of the shared server
// (list-sessions, read-only) and is allowed there only.
// test-state-detector.js is an opt-in live harness (HADRON_LIVE_HARNESS=1)
// that drives an already-running server's tmux and is exempt.
//
// Comments are removed by a tokenizer that knows string, template and regex
// literals; call sites are found outside literals only.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { basename, dirname, join, relative } from "path";
import { fileURLToPath } from "url";
import { privateTmux, SOCKET_PATH_MAX } from "./private-tmux.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST = dirname(__dirname);

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

// ── tokenizer ────────────────────────────────────────────────────────────
// Returns { code, mask }, both the length of src: `code` is src with comments
// blanked (newlines kept); `mask` is `code` with the contents of string,
// template (outside ${…}) and regex literals blanked too, delimiters kept.
const KW = new Set(["return", "typeof", "case", "do", "else", "in", "of", "new", "delete", "void", "throw", "yield", "await", "instanceof"]);
export function tokenizeJs(src) {
  const n = src.length;
  const code = src.split(""), mask = src.split("");
  let i = 0, prev = "", prevWord = "";
  const blank = (a, b, both) => { for (let k = a; k < b; k++) if (src[k] !== "\n") { mask[k] = " "; if (both) code[k] = " "; } };
  function str(q) {
    let j = i + 1;
    while (j < n && src[j] !== q && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
    blank(i + 1, Math.min(j, n));
    i = j + 1;
  }
  function regexAt() {
    let j = i + 1, cls = false;
    while (j < n) {
      const c = src[j];
      if (c === "\n") return false;
      if (c === "\\") { j += 2; continue; }
      if (c === "[") cls = true; else if (c === "]") cls = false;
      else if (c === "/" && !cls) break;
      j++;
    }
    if (j >= n) return false;
    blank(i + 1, j);
    i = j + 1;
    while (i < n && /[a-z]/i.test(src[i])) i++;
    return true;
  }
  function template() {
    i++;
    while (i < n) {
      const c = src[i];
      if (c === "\\") { blank(i, i + 2); i += 2; continue; }
      if (c === "`") { i++; return; }
      if (c === "$" && src[i + 1] === "{") { i += 2; prev = "{"; prevWord = ""; codeUntil(true); i++; continue; }
      blank(i, i + 1); i++;
    }
  }
  function codeUntil(stopAtBrace) {
    let depth = 0;
    while (i < n) {
      const c = src[i], d = src[i + 1];
      if (c === "/" && d === "/") { const e = src.indexOf("\n", i); const end = e < 0 ? n : e; blank(i, end, true); i = end; continue; }
      if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; blank(i, end, true); i = end; continue; }
      if (c === "'" || c === '"') { str(c); prev = c; prevWord = ""; continue; }
      if (c === "`") { template(); prev = "`"; prevWord = ""; continue; }
      if (c === "/" && (prev === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || KW.has(prevWord)) && regexAt()) { prev = "/"; prevWord = ""; continue; }
      if (c === "{") depth++;
      else if (c === "}") { if (stopAtBrace && depth === 0) return; depth--; }
      i++;
      if (/\s/.test(c)) continue;
      prevWord = /[\w$]/.test(c) ? (/[\w$]/.test(prev) ? prevWord : "") + c : "";
      prev = c;
    }
  }
  codeUntil(false);
  return { code: code.join(""), mask: mask.join("") };
}

// Shell: a line whose first non-blank character is # is a comment (the
// shebang included). Quotes are left as they are.
const tokenizeSh = (src) => { const code = src.replace(/^[ \t]*#.*$/gm, (m) => " ".repeat(m.length)); return { code, mask: code }; };

// ── helpers over { code, mask } ─────────────────────────────────────────
// Index of the bracket closing the one at `open` (in mask, where literals are blank).
function closeOf(mask, open) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  for (let k = open; k < mask.length; k++) {
    const c = mask[k];
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) { stack.pop(); if (!stack.length) return k; }
  }
  return -1;
}
// Top-level comma-separated pieces of code[a, b) → [{ text, at }].
function splitTop(code, mask, a, b) {
  const out = [];
  let depth = 0, start = a;
  for (let k = a; k < b; k++) {
    const c = mask[k];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) { push(start, k); start = k + 1; }
  }
  push(start, b);
  return out;
  function push(x, y) {
    const raw = code.slice(x, y), text = raw.trim();
    if (text) out.push({ text, at: x + (raw.length - raw.trimStart().length) });
  }
}
// The value of a string / template literal, or null.
function lit(text) {
  const m = /^(["'`])([\s\S]*)\1$/.exec(text.trim());
  return m ? m[2] : null;
}
// Array-literal elements of `text` (as found at code index `at`), or null.
function arrayEls(F, text, at) {
  if (!text.startsWith("[")) return null;
  const open = at;
  const close = closeOf(F.mask, open);
  if (close < 0) return null;
  return splitTop(F.code, F.mask, open + 1, close).map((e) => e.text);
}

// ── shell command check ─────────────────────────────────────────────────
// A tmux in command position (start of the string or after ; & | ( ` { $( or
// a newline, past env / exec / command / nice and VAR=value words) must be
// followed by -S (after an optional -u) or -V.
const SH_TMUX = /(?:^|[;&|(`{\n]|\$\()[ \t]*(?:(?:env|exec|command|nice(?:[ \t]+-n[ \t]*-?\d+)?)[ \t]+|[A-Za-z_]\w*=\S*[ \t]+)*(?:\S*\/)?tmux(?=[ \t"']|$)/gm;
function shellFindings(cmd) {
  const out = [];
  for (const m of cmd.matchAll(SH_TMUX)) {
    const rest = cmd.slice(m.index + m[0].length);
    if (!/^(?:[ \t]+-u)?[ \t]+-S/.test(rest) && !/^[ \t]+-V\b/.test(rest)) out.push(`${m[0].trim()}${rest.split("\n")[0].slice(0, 40)}`);
  }
  return out;
}

// ── per-file scan ───────────────────────────────────────────────────────
const CP_FNS = ["execFileSync", "execFile", "spawnSync", "spawn", "execSync", "exec"];
const ARGV_FNS = new Set(["execFileSync", "execFile", "spawnSync", "spawn"]);
const SHELL_BINS = new Set(["sh", "bash", "zsh", "dash"]);
const READ_ONLY = /^(?:list-sessions|list-panes|display-message|show-options)$/;
const SPAWNS_SERVER = /["'`][^"'`]*server\/index\.js["'`]|["'`]server["'`]\s*,\s*["'`]index\.js["'`]/;
const escRe = (s) => s.replace(/[$]/g, "\\$");

// Local names (and namespaces) bound to child_process / node-pty functions.
function bindings(code) {
  const fns = new Map(); // local name → "cp:<fn>" | "pty:spawn"
  const ns = new Map(); // namespace → "cp" | "pty"
  const modOf = (m) => (/^(?:node:)?child_process$/.test(m) ? "cp" : m === "node-pty" ? "pty" : null);
  const named = (list, mod) => {
    for (const part of list.split(",")) {
      const m = /^\s*([\w$]+)(?:\s*(?:as|:)\s*([\w$]+))?\s*$/.exec(part);
      if (!m) continue;
      const orig = m[1], local = m[2] || m[1];
      if (mod === "cp" && CP_FNS.includes(orig)) fns.set(local, `cp:${orig}`);
      if (mod === "pty" && orig === "spawn") fns.set(local, "pty:spawn");
    }
  };
  for (const m of code.matchAll(/import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']/g)) {
    const mod = modOf(m[2]); if (!mod) continue;
    const clause = m[1];
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces) named(braces[1], mod);
    const star = /\*\s+as\s+([\w$]+)/.exec(clause);
    if (star) ns.set(star[1], mod);
    const def = /^\s*([\w$]+)\s*(?:,|$)/.exec(clause);
    if (def) ns.set(def[1], mod);
  }
  for (const m of code.matchAll(/(?:const|let|var)\s+(\{[^}]*\}|[\w$]+)\s*=\s*(?:await\s+)?(?:require|import)\(\s*["']([^"']+)["']\s*\)/g)) {
    const mod = modOf(m[2]); if (!mod) continue;
    if (m[1].startsWith("{")) named(m[1].slice(1, -1), mod); else ns.set(m[1], mod);
  }
  return { fns, ns };
}

// Nearest declaration of `name` before `pos`: the value text, or null.
function declBefore(F, name, pos) {
  let best = null;
  for (const m of F.mask.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${escRe(name)}\\s*=\\s*`, "g"))) {
    if (m.index >= pos) break;
    best = m.index + m[0].length;
  }
  if (best === null) return null;
  const c = F.mask[best];
  if ("{[(".includes(c)) { const e = closeOf(F.mask, best); return e < 0 ? null : F.code.slice(best, e + 1); }
  const e = F.mask.slice(best).search(/[;\n]/);
  return F.code.slice(best, e < 0 ? F.code.length : best + e);
}

function envIsPrivate(F, text, pos, depth = 0) {
  if (/\bHADRON_TMUX_SOCKET\b/.test(text)) return true;
  for (const m of text.matchAll(/\.\.\.\s*([\w$]+)\.env\b/g)) if (F.privateVars.has(m[1])) return true;
  if (/\.\.\.\s*process\.env\b/.test(text) && F.setsProcessSocket) return true;
  if (depth < 2) for (const m of text.matchAll(/\.\.\.\s*([\w$]+)(?![\w$.])/g)) {
    const v = declBefore(F, m[1], pos);
    if (v && envIsPrivate(F, v, pos, depth + 1)) return true;
  }
  return false;
}

// → { findings: [string], calls, serverSpawns }
export function scanSource(src, { name = "<src>", sh = false } = {}) {
  const F = sh ? tokenizeSh(src) : tokenizeJs(src);
  const findings = [];
  let calls = 0, serverSpawns = 0;
  if (sh) {
    for (const f of shellFindings(F.code)) { calls++; findings.push(`${name}: ${f}`); }
    return { findings, calls, serverSpawns };
  }
  const { fns, ns } = bindings(F.code);
  F.privateVars = new Set([...F.mask.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*privateTmux\(/g)].map((m) => m[1]));
  F.setsProcessSocket = /\bprocess\.env\.HADRON_TMUX_SOCKET\s*=[^=]/.test(F.mask);
  const tmuxVars = new Set();
  for (const m of F.code.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(["'`])([^"'`]*)\2/g)) if (basename(m[3]) === "tmux") tmuxVars.add(m[1]);
  const isTmux = (t) => { const v = lit(t); return v !== null ? basename(v) === "tmux" : tmuxVars.has(t.trim()); };
  const argvOk = (els) => {
    if (!els) return false;
    const e = els.map((x) => lit(x));
    if (e.length === 1 && e[0] === "-V") return true;
    let k = 0;
    if (e[k] === "-u") k++;
    return e[k] === "-S" || /^-S./.test(e[k] || "");
  };

  // Call sites: a bound local name or <namespace>.<fn>, followed by "(" — found in the mask (outside literals).
  const names = [...fns.keys()].map(escRe);
  const nsAlt = [...ns.keys()].map(escRe);
  const parts = [];
  if (names.length) parts.push(`(?<![\\w$.])(?<fn>${names.join("|")})\\s*\\(`);
  if (nsAlt.length) parts.push(`(?<![\\w$.])(?<ns>${nsAlt.join("|")})\\.(?<member>[\\w$]+)\\s*\\(`);
  if (!parts.length) return { findings, calls, serverSpawns };
  const re = new RegExp(parts.join("|"), "g");
  for (const m of F.mask.matchAll(re)) {
    let kind;
    if (m.groups.fn) kind = fns.get(m.groups.fn);
    else {
      const mod = ns.get(m.groups.ns), fn = m.groups.member;
      if (mod === "cp" && CP_FNS.includes(fn)) kind = `cp:${fn}`;
      else if (mod === "pty" && fn === "spawn") kind = "pty:spawn";
      else continue;
    }
    const open = m.index + m[0].length - 1;
    const close = closeOf(F.mask, open);
    if (close < 0) continue;
    const args = splitTop(F.code, F.mask, open + 1, close);
    if (!args.length) continue;
    const callText = F.code.slice(open + 1, close);
    const line = F.code.slice(0, m.index).split("\n").length;
    const where = `${name}:${line}`;
    const fn = kind.split(":")[1];

    if (fn === "execSync" || fn === "exec") {
      const cmd = lit(args[0].text);
      if (cmd !== null) for (const f of shellFindings(cmd)) { calls++; findings.push(`${where}: ${f}`); }
      if (cmd !== null && /(?:^|[^\w-])tmux\b/.test(cmd) && !shellFindings(cmd).length) calls++;
      continue;
    }
    // argv-style: child_process execFileSync/execFile/spawnSync/spawn, node-pty spawn
    if (!ARGV_FNS.has(fn) && kind !== "pty:spawn") continue;
    const bin = args[0].text;
    const els = args[1] ? arrayEls(F, args[1].text, args[1].at) : null;
    if (isTmux(bin)) {
      calls++;
      const rest = els ? els.map((x) => lit(x)) : [];
      const readOnly = name === "unit/private-tmux.js" && READ_ONLY.test(rest[0] || "");
      if (!argvOk(els) && !readOnly) findings.push(`${where}: tmux ${els ? els.slice(0, 3).join(" ") : "(argv not visible)"}`);
    } else if (lit(bin) !== null && basename(lit(bin)) === "env" && els) {
      const k = els.findIndex((x) => isTmux(x));
      if (k >= 0) { calls++; if (!argvOk(els.slice(k + 1))) findings.push(`${where}: env … tmux ${els.slice(k + 1, k + 3).join(" ")}`); }
    } else if (lit(bin) !== null && SHELL_BINS.has(basename(lit(bin))) && els) {
      const k = els.findIndex((x) => /^-\w*c$/.test(lit(x) || ""));
      const cmd = k >= 0 && els[k + 1] ? lit(els[k + 1]) : null;
      if (cmd !== null) for (const f of shellFindings(cmd)) { calls++; findings.push(`${where}: ${basename(lit(bin))} -c ${f}`); }
    }
    if (SPAWNS_SERVER.test(callText)) {
      serverSpawns++;
      const opts = args[2];
      let envText = null, envPos = m.index;
      if (opts && opts.text.startsWith("{")) {
        const o = opts.at;
        const oc = closeOf(F.mask, o);
        for (const p of splitTop(F.code, F.mask, o + 1, oc)) {
          const pm = /^env\s*(?::\s*([\s\S]+))?$/.exec(p.text);
          if (!pm) continue;
          const v = (pm[1] || "env").trim();
          envText = /^[\w$]+$/.test(v) ? declBefore(F, v, m.index) ?? `<undeclared ${v}>` : v;
        }
      } else if (opts && /^[\w$]+$/.test(opts.text)) {
        envText = `<options in ${opts.text}>`;
        const ov = declBefore(F, opts.text, m.index);
        const em = ov && /\benv\s*:\s*([\w$]+|\{)/.exec(ov);
        if (em) envText = em[1] === "{" ? ov : declBefore(F, em[1], m.index) ?? envText;
      }
      const good = envText === null ? F.setsProcessSocket : envIsPrivate(F, envText, envPos);
      if (!good) findings.push(`${where}: server/index.js spawned without HADRON_TMUX_SOCKET in its env`);
    }
  }
  return { findings, calls, serverSpawns };
}

// ── the real scan ───────────────────────────────────────────────────────
const EXEMPT = new Set(["unit/test-state-detector.js"]);
const files = [];
(function walk(dir) {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === "screenshots" || n.startsWith(".")) continue;
    const p = join(dir, n);
    let st; try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p);
    else if (/\.(?:m?js|cjs|sh)$/.test(n)) files.push(p);
  }
})(TEST);
const rel = (f) => relative(TEST, f);

console.log("\n[the scan covers the test tree]");
ok(files.some((f) => rel(f).startsWith("unit/fixtures/")) && files.some((f) => rel(f).startsWith("e2e/fixtures/")) && files.some((f) => f.endsWith(".sh")),
  `unit/fixtures, e2e/fixtures and .sh files are scanned (${files.length} files)`);

console.log("\n[a server spawned by a test runs on a private tmux server; every direct tmux call names its socket]");
const allFindings = [];
let calls = 0, spawns = 0;
for (const f of files) {
  if (EXEMPT.has(rel(f))) continue;
  const r = scanSource(readFileSync(f, "utf-8"), { name: rel(f), sh: f.endsWith(".sh") });
  allFindings.push(...r.findings); calls += r.calls; spawns += r.serverSpawns;
}
ok(spawns >= 25, `the scan found the server spawn sites (${spawns})`);
ok(calls >= 25, `the scan found the direct tmux calls (${calls})`);
ok(allFindings.length === 0, `no finding${allFindings.length ? ":\n      " + allFindings.join("\n      ") : ""}`);

console.log("\n[self-test: shapes the lint must flag]");
const S = 'join(R, "server", "index.js")';
const BAD = {
  "aliased import": `import { spawn as sp } from "child_process"; sp("tmux", ["ls"]);`,
  "namespace import": `import * as cp from "node:child_process"; cp.execFileSync("tmux", ["kill-server"]);`,
  "require destructure": `const { spawnSync: run } = require("child_process"); run("tmux", ["ls"]);`,
  "sh -c string": `import { execFileSync } from "child_process"; execFileSync("sh", ["-c", "tmux kill-server"]);`,
  "bash -c with env": `import { execFileSync } from "child_process"; execFileSync("/bin/bash", ["-c", "cd /x && TMUX= env tmux ls"]);`,
  "env argv": `import { execFileSync } from "child_process"; execFileSync("env", ["TMUX=", "tmux", "ls"]);`,
  "binary in a const": `import { spawnSync } from "child_process"; const T = "/usr/bin/tmux"; spawnSync(T, ["new-session"]);`,
  "node-pty spawn": `import { spawn as ptySpawn } from "node-pty"; ptySpawn("tmux", ["attach"], {});`,
  "execSync template": "import { execSync } from \"child_process\"; execSync(`tmux kill-session -t ${x}`);",
  "-S not first": `import { execFileSync } from "child_process"; execFileSync("tmux", ["ls", "-S", s]);`,
  "regex literal holding /*": `import { execFileSync } from "child_process"; const re = /a\\/*/; execFileSync("tmux", ["ls"]); const z = 1; /* */`,
  "string holding /*": `import { execFileSync } from "child_process"; const a = "/*"; execFileSync("tmux", ["ls"]); const b = "*/";`,
  "template holding //": "import { execFileSync } from \"child_process\"; const u = `http://x`; execFileSync(\"tmux\", [\"ls\"]);",
  "server: no env": `import { spawn } from "child_process"; spawn("node", [${S}, W]);`,
  "server: env without socket": `import { spawn } from "child_process"; spawn("node", [${S}, W], { env: { ...process.env, PORT: "1" } });`,
  "server: env const without socket": `import { spawn } from "child_process"; const env = { ...process.env }; spawn("node", [${S}, W], { env });`,
  "server: .env of a non-privateTmux": `import { spawn } from "child_process"; const PT = other(d); spawn("node", [${S}, W], { env: { ...PT.env } });`,
};
for (const [label, src] of Object.entries(BAD)) {
  const r = scanSource(src, { name: label });
  ok(r.findings.length > 0, `flags: ${label}${r.findings.length ? "" : " (no finding)"}`);
}
{
  const r = scanSource(`import { spawn } from "child_process"; const PT = privateTmux(d);
    spawn("node", [${S}, W], { env: { ...process.env, ...PT.env } });
    spawn("node", [${S}, W], { env: { ...process.env } });`, { name: "two-sites" });
  ok(r.serverSpawns === 2 && r.findings.length === 1 && /:3:/.test(r.findings[0]), `per call site: a private spawn does not cover a second one in the same file (${r.findings.join("; ")})`);
}
{
  const r = scanSource("#!/bin/sh\necho hi\ntmux send-keys -t x y\n", { name: "fixture.sh", sh: true });
  ok(r.findings.length === 1, "flags: a .sh fixture running tmux without -S");
}

console.log("\n[self-test: shapes the lint must accept]");
const GOOD = {
  "argv with -S / -u -S / -V": `import { execFileSync, spawn } from "child_process"; execFileSync("tmux", ["-S", sock, "ls"]); spawn("tmux", ["-u", "-S", s, "ls"]); execFileSync("tmux", ["-V"]);`,
  "aliased with -S": `import { spawn as sp } from "child_process"; sp("tmux", ["-S", s, "ls"]);`,
  "const binary with -S": `import { spawnSync } from "child_process"; const T = "tmux"; spawnSync(T, ["-S", s, "ls"]);`,
  "sh -c command -v tmux": `import { execFileSync } from "child_process"; execFileSync("sh", ["-c", "command -v tmux"]); execFileSync("sh", ["-c", "tmux -S /x/s ls"]);`,
  "execSync template with -S": "import { execSync } from \"child_process\"; execSync(`tmux -S ${S} ls`);",
  "env argv with -S": `import { execFileSync } from "child_process"; execFileSync("env", ["TMUX=", "tmux", "-S", s, "ls"]);`,
  "mentions in comments, strings and regexes": `import { execFileSync } from "child_process";
    // execFileSync("tmux", ["kill-server"])
    /* spawn("tmux", ["kill-server"]) */
    const msg = 'run execFileSync("tmux", ["kill-server"]) never';
    const r = /["']tmux["']/; const q = 6 / 2 / 3;
    log(\`spawn("tmux", ["ls"]) \${"x"}\`);`,
  "server via privateTmux": `import { spawn } from "child_process"; const PT = privateTmux(d); spawn("node", [${S}, W], { env: { ...process.env, ...PT.env, PORT: "1" } });`,
  "server via env const": `import { spawn } from "child_process"; const env = { ...process.env, HADRON_TMUX_SOCKET: s }; spawn("node", [${S}, W], { env, stdio: "ignore" });`,
  "server via a spread const": `import { spawn } from "child_process"; const BASE = { TMUX: "", HADRON_TMUX_SOCKET: s }; spawn("node", [${S}, W], { env: { ...process.env, ...BASE } });`,
};
for (const [label, src] of Object.entries(GOOD)) {
  const r = scanSource(src, { name: label });
  ok(r.findings.length === 0, `accepts: ${label}${r.findings.length ? ` (${r.findings.join("; ")})` : ""}`);
}
{
  const r = scanSource("#!/bin/sh\n# tmux kill-server\ntmux -S \"$SOCK\" ls\ncommand -v tmux >/dev/null\n", { name: "fixture.sh", sh: true });
  ok(r.findings.length === 0, `accepts: a .sh fixture with -S and a commented tmux${r.findings.length ? ` (${r.findings.join("; ")})` : ""}`);
}

console.log("\n[privateTmux guards]");
{
  const dir = mkdtempSync(join(tmpdir(), "hadron-iso-"));
  const pt = privateTmux(dir);
  ok(pt.sock === join(dir, "tmux.sock") && pt.env.HADRON_TMUX_SOCKET === pt.sock && pt.env.TMUX === "", "socket in the dir, env carries HADRON_TMUX_SOCKET + TMUX=\"\"");
  ok("HADRON_TOKEN" in pt.env && pt.env.HADRON_TOKEN === undefined && pt.env.HADRON_PORT === undefined, "env clears HADRON_TOKEN / HADRON_PORT (undefined: left out of a spawn env)");
  pt.kill(); // no server was ever started on it: a no-op
  rmSync(dir, { recursive: true, force: true });
  let threw = null;
  try { privateTmux("/tmp/" + "x".repeat(SOCKET_PATH_MAX)); } catch (e) { threw = e.message; }
  ok(threw && /bytes, over/.test(threw), `a socket path over ${SOCKET_PATH_MAX} bytes is refused`);
  threw = null;
  try { privateTmux("relative/dir"); } catch (e) { threw = e.message; }
  ok(!!threw, "a relative directory is refused");
  threw = null;
  try { privateTmux("/tmp/tmux-1001"); } catch (e) { threw = e.message; }
  ok(threw && /tmux socket dir/.test(threw), "a tmux-<uid> socket dir is refused");
}

console.log(`\n${failed === 0 ? "PASS" : "FAIL"}: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
