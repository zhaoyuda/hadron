// Side-effect import for the two runners (test/unit/run-all.js,
// test/e2e/run-all.js): one temp prefix per run, so the runner can tell its
// own leftovers from another run's.
//
// The prefix is mkdtemp'd under os.tmpdir() — or /tmp when that path is long,
// so a socket three levels down (<prefix>/hadron-<suite>-XXXXXX/tmux.sock)
// stays under SOCKET_PATH_MAX — and exported to every child as TMPDIR (every
// test makes its dirs with mkdtemp under os.tmpdir(), which reads TMPDIR) and
// as HADRON_TEST_RUN_DIR. The runner's own HADRON_HOME goes under it too.
// So a test server's sessions have a #{session_path} under the prefix and its
// private tmux sockets sit under it: the leak checks in private-tmux.js match
// on that, and another run's sessions and servers never match.
//
// On exit the runner SIGKILLs any tmux process still on a socket under the
// prefix (by pid — they are this run's) and removes the prefix.
import "./test-env.js";
import { mkdtempSync, realpathSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { tmuxProcessesUnder } from "./private-tmux.js";

const base = tmpdir().length <= 40 ? tmpdir() : "/tmp";
export const RUN_DIR = realpathSync(mkdtempSync(join(base, "hr-")));
process.env.TMPDIR = RUN_DIR;
process.env.HADRON_TEST_RUN_DIR = RUN_DIR;
process.env.HADRON_HOME = mkdtempSync(join(RUN_DIR, "home-"));

process.on("exit", () => {
  for (const p of tmuxProcessesUnder(RUN_DIR)) { try { process.kill(p.pid, "SIGKILL"); } catch {} }
  try { rmSync(RUN_DIR, { recursive: true, force: true, maxRetries: 3 }); } catch {}
});
for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(sig, () => process.exit(code));
