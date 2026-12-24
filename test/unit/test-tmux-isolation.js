// Static check: no test reaches the SHARED tmux server.
//
// Every test file that spawns server/index.js gives it a private tmux server
// (HADRON_TMUX_SOCKET — privateTmux() in private-tmux.js, or a socket of its
// own), and every tmux the tests run directly names its socket with -S as the
// first argument (`tmux -V` aside) — the suites' tmux wrappers (tmuxSafe,
// PT.tmux, …) are built on such a call, so a kill-server through them lands on
// the private server too. A test that misses either one leaves its
// agents' sessions on the shared server — 605 of them once (2026-12-23).
// test-state-detector.js is a live harness against an already-running server
// and is exempt; the runners' before/after snapshot of the shared server
// (run-all.js) catches what a static read cannot.
import { readdirSync, readFileSync } from "fs";
import { dirname, join, relative } from "path";
import { fileURLToPath } from "url";
import { privateTmux, SOCKET_PATH_MAX } from "./private-tmux.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST = dirname(__dirname);

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}

const EXEMPT = new Set(["unit/test-state-detector.js", "unit/test-tmux-isolation.js"]);
const files = [];
for (const sub of ["unit", "e2e", "e2e/fixtures"]) {
  let names = [];
  try { names = readdirSync(join(TEST, sub)); } catch { continue; }
  for (const n of names) if (/\.(m?js)$/.test(n)) files.push(join(TEST, sub, n));
}
const rel = (f) => relative(TEST, f);

// Comments out, so a sentence that mentions server/index.js or `tmux kill-server`
// is no finding. Strings stay (the argv lives in them).
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");

console.log("\n[a server spawned by a test runs on a private tmux server]");
const SPAWNS_SERVER = /["'`][^"'`]*server\/index\.js["'`]|["'`]server["'`]\s*,\s*["'`]index\.js["'`]/;
const PRIVATE = /HADRON_TMUX_SOCKET|privateTmux\(|\.\.\.PT\.env/;
let spawners = 0;
for (const f of files) {
  if (EXEMPT.has(rel(f))) continue;
  const src = code(readFileSync(f, "utf-8"));
  if (!SPAWNS_SERVER.test(src)) continue;
  spawners++;
  ok(PRIVATE.test(src), `${rel(f)} spawns server/index.js with HADRON_TMUX_SOCKET`);
}
ok(spawners >= 20, `the scan found the server spawners (${spawners} files)`);

console.log("\n[every direct tmux call names its socket with -S]");
// execFileSync("tmux", [...]) / spawn("tmux", [...]) / spawnSync / execFile:
// the first argv entry must be "-S" (or "-V"). execSync("tmux …") /
// exec(`tmux …`): the command string must start with tmux -S.
const ARGV_CALL = /\b(?:execFileSync|execFile|spawnSync|spawn)\(\s*["'`]tmux["'`]\s*,\s*([^)]{0,80})/g;
const SHELL_CALL = /\b(?:execSync|exec)\(\s*["'`]tmux\b([^"'`]{0,40})/g;
const findings = [];
let calls = 0;
for (const f of files) {
  if (EXEMPT.has(rel(f))) continue;
  const src = code(readFileSync(f, "utf-8"));
  for (const m of src.matchAll(ARGV_CALL)) {
    calls++;
    const rest = m[1].trimStart();
    const good = /^\[\s*["'`]-S["'`]/.test(rest) || /^\[\s*["'`]-V["'`]\s*\]/.test(rest);
    // private-tmux.js's own read of the ambient server's session list is the
    // runners' snapshot — read-only by construction (list-sessions).
    const snapshot = rel(f) === "unit/private-tmux.js" && /^\[\s*["'`]list-sessions["'`]/.test(rest);
    if (!good && !snapshot) findings.push(`${rel(f)}: tmux ${rest.slice(0, 50)}`);
  }
  for (const m of src.matchAll(SHELL_CALL)) {
    calls++;
    if (!/^\s+-S\b/.test(m[1])) findings.push(`${rel(f)}: tmux${m[1]}`);
  }
}
ok(calls > 0, `the scan found direct tmux calls (${calls})`);
ok(findings.length === 0, `no direct tmux call without -S${findings.length ? ":\n      " + findings.join("\n      ") : ""}`);

console.log("\n[privateTmux guards]");
{
  const pt = privateTmux("/tmp/hadron-iso-x");
  ok(pt.sock === "/tmp/hadron-iso-x/tmux.sock" && pt.env.HADRON_TMUX_SOCKET === pt.sock && pt.env.TMUX === "", "socket in the dir, env carries HADRON_TMUX_SOCKET + TMUX=\"\"");
  pt.kill(); // no server was ever started on it: a no-op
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
