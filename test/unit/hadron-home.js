// Side-effect import: every test server registers itself under
// HADRON_HOME/servers (`hadron ls --all`). A suite run directly (not through
// run-all.js) would otherwise write throwaway-workspace records into the
// developer's real ~/.hadron and prune that directory at every boot. Import
// this FIRST in any suite that spawns server/index.js; the spawn envs spread
// process.env, so the private dir reaches the server. test-env.js runs first
// and drops every inherited HADRON_* variable (an inherited HADRON_HOME
// survives only when the runner put it under its run dir).
import "./test-env.js";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { trackDir } from "./private-tmux.js";

if (!process.env.HADRON_HOME) process.env.HADRON_HOME = trackDir(mkdtempSync(join(tmpdir(), "hadron-home-")));
