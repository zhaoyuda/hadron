/**
 * E2E runner — runs every m*.js module and summarizes, instead of the old
 * `m1 && m2 && …` chain. The chain aborted at the FIRST non-zero exit, so
 * M10's clipboard failure (XFAIL until the harness got its private tmux
 * server) silently skipped M11–M16 — exactly the "a bug shipped past every test" gap CLAUDE.md
 * warns about. This runs all modules regardless of individual failures and
 * exits non-zero only on an UNEXPECTED failure, so a real M11–M16 regression
 * can't hide behind one module's failure again.
 *
 * XFAIL: modules known to fail for a documented environment reason (not a
 * product bug). They still run and print, but don't gate the suite. Remove a
 * module from XFAIL the moment its root cause is fixed — a stale xfail hides
 * regressions just like the old chain did.
 *
 * Leak guards (same as test/unit/run-all.js): the harness runs every module's
 * Hadron on a private tmux server, and every temp dir of this run lies under
 * one prefix (run-scope.js). A new shared-server session whose
 * #{session_path} is under the prefix, or a tmux process left running on a
 * socket under it, fails the module (never XFAIL) and is named; the process
 * is SIGKILLed by pid. Another run's sessions and servers never count.
 */
// First: per-run TMPDIR, HADRON_TEST_RUN_DIR and HADRON_HOME (every test server
// registers itself under HADRON_HOME/servers — kept out of the real ~/.hadron).
import { RUN_DIR } from "../unit/run-scope.js";
import { spawnSync } from "child_process";
import { readdirSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { sharedSessions, reportSharedLeaks, tmuxProcessesUnder, reportLeftoverServers } from "../unit/private-tmux.js";

const here = dirname(fileURLToPath(import.meta.url));

// Empty: m10 runs its Hadron on a private tmux server with `set-clipboard on`
// (bootWorkspace({ tmuxClipboard: true }); CLAUDE.md, e2e section).
const XFAIL = new Set([]);

const modules = readdirSync(here)
  .filter((f) => /^m\d+-.*\.js$/.test(f))
  .sort((a, b) => parseInt(a.slice(1)) - parseInt(b.slice(1)));

const results = [];
for (const mod of modules) {
  const label = mod.replace(/\.js$/, "");
  process.stdout.write(`\n──────── ${label} ────────\n`);
  const before = sharedSessions();
  const serversBefore = tmuxProcessesUnder(RUN_DIR);
  const res = spawnSync(process.execPath, [join(here, mod)], { stdio: "inherit" });
  const leaked = reportSharedLeaks(before, sharedSessions(), label, RUN_DIR) |
    reportLeftoverServers(serversBefore, label, RUN_DIR);
  const failed = res.status !== 0 || !!leaked;
  const xfail = XFAIL.has(mod) && !leaked;
  results.push({ mod, label, failed, xfail });
}

const unexpected = results.filter((r) => r.failed && !r.xfail);
const xfailed = results.filter((r) => r.failed && r.xfail);
const passed = results.filter((r) => !r.failed);

process.stdout.write("\n════════ E2E SUMMARY ════════\n");
for (const r of results) {
  const tag = !r.failed ? "PASS " : r.xfail ? "XFAIL" : "FAIL ";
  process.stdout.write(`  ${tag} ${r.label}\n`);
}
process.stdout.write(
  `\n${passed.length} passed, ${unexpected.length} failed` +
    (xfailed.length ? `, ${xfailed.length} xfail (known env)` : "") +
    "\n"
);

if (unexpected.length) {
  process.stdout.write(`\nUNEXPECTED failures: ${unexpected.map((r) => r.label).join(", ")}\n`);
  process.exit(1);
}
if (xfailed.length && xfailed.some((r) => !XFAIL.has(r.mod))) process.exit(1);
process.exit(0);
