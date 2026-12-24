// Side-effect import: drops every HADRON_* variable the test process inherited
// before any test code runs. A suite started from a Hadron pane inherits that
// pane's HADRON_PORT / HADRON_TOKEN / HADRON_HOST / HADRON_ALLOWED_HOSTS (the
// production server's), and a CLI or server spawned with `...process.env`
// would carry them along — a CLI call that forgot its own port would talk to
// production. Imported first by hadron-home.js, private-tmux.js and the
// runners, so it runs before the importing module's body.
//
// Kept, because a test runner sets them on purpose:
//   HADRON_TEST_RUN_DIR  the runner's per-run temp prefix (run-scope.js)
//   HADRON_HOME          only when it lies under HADRON_TEST_RUN_DIR
//   HADRON_LIVE_HARNESS  the opt-in for test-state-detector.js
// A test sets whatever else it needs on its own spawn envs.
import { isAbsolute } from "path";

const runDir = process.env.HADRON_TEST_RUN_DIR;
const runDirOk = !!runDir && isAbsolute(runDir);
if (!runDirOk) delete process.env.HADRON_TEST_RUN_DIR;

const keep = (k) =>
  k === "HADRON_LIVE_HARNESS" ||
  (k === "HADRON_TEST_RUN_DIR" && runDirOk) ||
  (k === "HADRON_HOME" && runDirOk && (process.env.HADRON_HOME || "").startsWith(runDir + "/"));

const dropped = new Set(["HADRON_PORT", "HADRON_TOKEN", "HADRON_HOST", "HADRON_ALLOWED_HOSTS"]);
for (const k of Object.keys(process.env)) {
  if (k.startsWith("HADRON_") && !keep(k)) { dropped.add(k); delete process.env[k]; }
}
dropped.delete("HADRON_HOME");

// { NAME: undefined } for every dropped name (and the four a Hadron pane
// always sets) that the test has not set again itself since: spread into a
// spawn env, node leaves each of them out, so an env built from something other
// than the scrubbed process.env is clean too, and a value a test put back into
// process.env on purpose (m37's HADRON_CONVERSATION_TAIL_BYTES) is kept.
export function clearedEnv() {
  return Object.fromEntries([...dropped].filter((k) => !(k in process.env)).map((k) => [k, undefined]));
}
