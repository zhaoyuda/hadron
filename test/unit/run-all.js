/**
 * Unit runner — runs every suite and summarizes, instead of the old
 * `a && b && …` chain in package.json. The chain stopped at the FIRST failing
 * file, so one failure hid every suite after it (a macOS report found the
 * test-provenance failure only by running files by hand, because
 * test-terminal-ws failed first). This runs all of them regardless and exits
 * non-zero if ANY failed. Same shape as test/e2e/run-all.js, minus XFAIL:
 * nothing in the unit suite is allowed to fail for an environment reason —
 * a suite that can't measure something prints an honest `skip` and passes.
 *
 * Leak guards: every suite runs its Hadron server on a private tmux server
 * (private-tmux.js), and every temp dir of this run lies under one prefix
 * (run-scope.js: TMPDIR + HADRON_TEST_RUN_DIR for every child). Around each
 * suite the runner reads (1) the shared tmux server's sessions with their
 * #{session_path} — a new one created under the prefix (a test server without
 * HADRON_TMUX_SOCKET) fails the suite, naming it — and (2) the tmux processes
 * whose -S socket is under the prefix — one the suite left running fails the
 * suite, naming the socket, and is SIGKILLed by pid. Another run's sessions
 * and servers are under another prefix and never counted.
 */
import { RUN_DIR } from "./run-scope.js"; // first: per-run TMPDIR, HADRON_TEST_RUN_DIR, HADRON_HOME
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { sharedSessions, reportSharedLeaks, tmuxProcessesUnder, reportLeftoverServers } from "./private-tmux.js";

const here = dirname(fileURLToPath(import.meta.url));

// Explicit order (fast, dependency-free suites first; the live tmux/pty ones
// last) — add new suites here AND to the listing in CLAUDE.md.
const SUITES = [
  "test-state-eval.js", "test-state-machine.js", "test-pane-resolution.js", "test-security.js",
  "test-annotations.js", "test-message.js", "test-upload.js", "test-resume.js", "test-file-revision.js",
  "test-artifacts.js", "test-agent-ops.js", "test-terminal-ws.js", "test-provenance.js",
  "test-resume-live.js", "test-doctor.js", "test-watchdog.js", "test-cli-flags.js", "test-transcript.js", "test-quota.js",
  "test-changes.js", "test-checkpoint.js", "test-tmux-health.js", "test-perf-log.js", "test-conversation.js", "test-outbox.js",
  "test-dialog.js", "test-shell-run.js", "test-cursor-state.js", "test-cursor-resume.js", "test-pi-state.js", "test-pi-control.js", "test-codex-state.js", "test-backend-follow.js", "test-handoff.js", "test-codex-models.js",
  "test-tmux-isolation.js", "test-persistence.js",
];

const results = [];
for (const suite of SUITES) {
  const label = suite.replace(/\.js$/, "");
  process.stdout.write(`\n──────── ${label} ────────\n`);
  const before = sharedSessions();
  const serversBefore = tmuxProcessesUnder(RUN_DIR);
  const res = spawnSync(process.execPath, [join(here, suite)], { stdio: "inherit" });
  const leaked = reportSharedLeaks(before, sharedSessions(), label, RUN_DIR);
  const orphaned = reportLeftoverServers(serversBefore, label, RUN_DIR);
  const status = leaked ? "leaked sessions on the shared tmux server" : orphaned ? "left a private tmux server running" : res.status ?? `signal ${res.signal}`;
  results.push({ label, failed: res.status !== 0 || leaked || orphaned, status });
}

const failed = results.filter((r) => r.failed);
process.stdout.write("\n════════ UNIT SUMMARY ════════\n");
for (const r of results) process.stdout.write(`  ${r.failed ? "FAIL " : "PASS "} ${r.label}${r.failed ? ` (${typeof r.status === "number" ? `exit ${r.status}` : r.status})` : ""}\n`);
process.stdout.write(`\n${results.length - failed.length} passed, ${failed.length} failed\n`);
if (failed.length) {
  process.stdout.write(`\nFAILED: ${failed.map((r) => r.label).join(", ")}\n`);
  process.exit(1);
}
