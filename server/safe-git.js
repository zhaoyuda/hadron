// Hadron's own git calls run in repos an agent (or a token holder) can shape:
// nothing in a repo's config or attributes may make them run a command.
//
// What a repo can name that git would execute during `status` / `diff`:
//   core.fsmonitor            → -c core.fsmonitor=false
//   hooks (core.hooksPath)    → -c core.hooksPath=/dev/null (status/diff run none; belt and braces)
//   core.pager / pager.<cmd>  → -c core.pager=cat, and stdout is never a tty
//   diff.external             → -c diff.external= and --no-ext-diff
//   diff.<driver>.command / .textconv (named by .gitattributes) → --no-ext-diff --no-textconv
//   filter.<name>.clean / .process (named by .gitattributes; `status` and
//   `diff` run clean to compare a work-tree file) → every filter the config
//   names is blanked (-c filter.<name>.clean= … required=false), and on git
//   ≥ 2.40 attributes are read from the empty tree (--attr-source), so no
//   .gitattributes in the work tree names a driver at all
//   core.attributesFile       → -c core.attributesFile=/dev/null
//   submodules (their own config) → --ignore-submodules=all on status/diff
// Pathspecs are literal (GIT_LITERAL_PATHSPECS=1): a file named ":(glob)**"
// is that file. GIT_* variables inherited from the server's environment are
// dropped (GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_* would redirect the call).
import { execFile, execFileSync } from "child_process";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const BASE = [
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "core.attributesFile=/dev/null",
];
const FILTER_RE = /^filter\.(.+)\.(clean|smudge|process|required)$/i;

export function safeGitEnv(base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (!k.startsWith("GIT_")) env[k] = v;
  return { ...env, GIT_LITERAL_PATHSPECS: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
}

let attrSourceOk = null;
function supportsAttrSource() {
  if (attrSourceOk !== null) return attrSourceOk;
  try {
    const v = execFileSync("git", ["--version"], { encoding: "utf-8", timeout: 5000, env: safeGitEnv() }).match(/(\d+)\.(\d+)/);
    attrSourceOk = !!v && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 40));
  } catch { attrSourceOk = false; }
  return attrSourceOk;
}

// Every filter a repo's config names, blanked. Listing config runs nothing.
function filterBlanks(names) {
  const out = [];
  for (const n of names) out.push("-c", `filter.${n}.clean=`, "-c", `filter.${n}.smudge=`, "-c", `filter.${n}.process=`, "-c", `filter.${n}.required=false`);
  return out;
}
function filterNames(listing) {
  const names = new Set();
  for (const line of listing.split("\n")) { const m = line.trim().match(FILTER_RE); if (m) names.add(m[1]); }
  return [...names];
}
const LIST_ARGS = (cwd) => ["-C", cwd, ...BASE, "config", "--name-only", "-l"];

// The argv for one git call in `cwd`, given the filter names its config holds.
export function safeGitArgs(cwd, args, filters = []) {
  const attr = supportsAttrSource() ? [`--attr-source=${EMPTY_TREE}`] : [];
  const sub = args[0];
  const extra = sub === "diff" ? ["--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]
    : sub === "status" ? ["--ignore-submodules=all"] : [];
  return ["-C", cwd, ...BASE, ...attr, ...filterBlanks(filters), sub, ...extra, ...args.slice(1)];
}

export function safeGit(cwd, args, { timeout = 5000, maxBuffer = 8 * 1024 * 1024, okCodes = [0] } = {}) {
  const env = safeGitEnv();
  const run = (argv) => new Promise((res, rej) => {
    execFile("git", argv, { encoding: "utf-8", timeout, maxBuffer, killSignal: "SIGKILL", env }, (err, stdout) => {
      if (err && !(okCodes.includes(err.code) && typeof stdout === "string")) return rej(err);
      res(stdout);
    });
  });
  return new Promise((res) => {
    execFile("git", LIST_ARGS(cwd), { encoding: "utf-8", timeout, maxBuffer: 1024 * 1024, killSignal: "SIGKILL", env }, (_e, out) => res(filterNames(out || "")));
  }).then((filters) => run(safeGitArgs(cwd, args, filters)));
}

export function safeGitSync(cwd, args, { timeout = 5000 } = {}) {
  const env = safeGitEnv();
  let filters = [];
  try { filters = filterNames(execFileSync("git", LIST_ARGS(cwd), { encoding: "utf-8", timeout, env, stdio: ["ignore", "pipe", "ignore"] })); } catch {}
  return execFileSync("git", safeGitArgs(cwd, args, filters), { encoding: "utf-8", timeout, env, stdio: ["ignore", "pipe", "ignore"] });
}
