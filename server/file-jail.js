// The file jail: which paths the file API (GET/HEAD/POST /api/file and the
// routes that open a file by path — annotations, kernels, resolve-path, pins,
// the Changes diff) may serve or write. Decided on the path's REAL path
// (symlinks resolved; for a path that does not exist yet, the real path of its
// longest existing ancestor plus the rest), so a symlink inside the workspace
// that points out is outside.
//
// Write: inside the workspace root, or inside the RECORDED cwd of an agent on
// record (the folder it was spawned in — never `/`, the home folder or one of
// its ancestors, never a system folder); never a file with more than one hard
// link (index.js). Never, wherever it is: anything under a `.hadron` or `.git`
// folder (git runs a repo's config: core.fsmonitor, hooks, filters), claude's
// own settings (`.claude/settings.json`, `.claude/settings.local.json`,
// anything under `.claude/hooks/` — hooks run in every agent), and the shell
// startup files directly in home (STARTUP_FILES).
//
// Read: (a) inside the workspace root or an agent's recorded cwd; outside them
// only when the real path is in an allowed outside root (outsideRoot: the temp
// folder, the home folder with no dot-component below it unless
// HADRON_PIN_HOME=0, a root of HADRON_PIN_ROOTS) AND one of these grants it:
// (b) the live cwd of an agent on record (active or parked, never archived),
// unless that cwd is `/`, the home folder or one of its ancestors; (c) a pinned
// file exactly, or anything under a pinned folder; (d) a file an agent's
// transcript WROTE, matched on the real path it had when the transcript was read.
// System folders (/proc, /sys, /dev, /etc, /run, /var/run, /boot, /root) are
// never served from outside the workspace. Nothing under a `.hadron` folder is
// served except the pasted images under this workspace's `.hadron/uploads/`.
//
// Hard deny, for read and write, before any of that: the `.hadron/token` of this
// workspace and of every other Hadron instance on record, the credential
// stores of CREDENTIAL_STORES under home (and a `.git-credentials` / `.netrc`
// anywhere), and the browser profiles and keychains of SECRET_STORES anywhere —
// by name (credential paths case-folded on darwin/win32, whose filesystems
// ignore case; secret store names always) AND by identity: the device + inode
// of the target and of each of its parent folders are compared with the token
// files, the stores and the `.hadron` folders on every request, so no spelling,
// bind mount or hard link names them past the jail.
import { realpathSync, lstatSync, statSync, readdirSync, readFileSync, openSync, fstatSync, closeSync, constants as fsConstants } from "fs";
import { join, dirname, basename, isAbsolute } from "path";
import { homedir, tmpdir } from "os";

export function canonicalRealpath(abs) {
  let base = abs;
  const rest = [];
  for (;;) {
    try { return join(realpathSync(base), ...rest); } catch {}
    const parent = dirname(base);
    if (parent === base) return abs;
    rest.unshift(basename(base));
    base = parent;
  }
}

export const under = (p, root) => p === root || p.startsWith(root.replace(/\/+$/, "") + "/");

// darwin (APFS/HFS+) and win32 (NTFS) open a file under any spelling of its name.
export const caseless = (platform = process.platform) => platform === "darwin" || platform === "win32";
const folder = (platform) => (caseless(platform) ? (p) => p.toLowerCase() : (p) => p);

// Credential stores Hadron never serves, writes or pins, wherever the request
// came from. Relative to home; HADRON_CREDENTIAL_HOME replaces home for the
// test suites (they never touch the real files). Claude's and codex's stores
// are also denied where CLAUDE_CONFIG_DIR / CODEX_HOME relocate them.
export const CREDENTIAL_STORES = [".ssh", ".aws", ".gnupg", ".codex/auth.json", ".claude/.credentials.json", ".config/homelab", ".netrc",
  ".git-credentials", ".config/gh", ".docker/config.json", ".kube", ".npmrc", ".pypirc"];
// Credential files denied by name in any folder (a workspace that is home, a
// project with its own copy).
const CREDENTIAL_NAMES = [".git-credentials", ".netrc"];

// SECRET_STORES is a DENY list on top of an ALLOW rule: the home rule opens the
// home folder outside its dot-folders, and some credentials live in folders
// without a dot. These are refused for read, write and pin, wherever they are,
// under any spelling (names compared case-folded on every platform). A
// machine with secrets in other odd places is answered durably by
// HADRON_PIN_ROOTS with HADRON_PIN_HOME=0 (nothing in home opens at all).
export const SECRET_STORES = {
  // a file with one of these names (browser cookie and password databases,
  // Firefox's key store)
  names: ["cookies", "cookies-journal", "login data", "login data-journal", "web data", "local state", "key4.db", "logins.json", "cookies.sqlite"],
  // a file or folder whose name ends in one of these (macOS keychains)
  suffixes: [".keychain", ".keychain-db"],
  // a folder with one of these names, or this sequence of folder names, and
  // everything in it (browser profile folders: all of it is session state)
  dirs: ["chrome-profile", "chromium", "user data"],
  sequences: [["google", "chrome"], ["firefox", "profiles"]],
  // folders directly in home (snap apps keep their profiles there; ~/Library
  // holds the macOS keychains, cookies and app tokens)
  home: ["snap"],
  homeDarwin: ["library"],
};

// Shell startup files directly in home: a write there runs in every new shell.
export const STARTUP_FILES = [".bashrc", ".bash_profile", ".profile", ".zshrc", ".zshenv", ".zprofile", ".config/fish/config.fish"];

// The home folder the jail reasons about: the credential stores live under it
// and its dot-folders are no allowed outside root.
export const jailHome = (env = process.env) => env.HADRON_CREDENTIAL_HOME || env.HOME || homedir();

export function credentialPaths(env = process.env) {
  const home = jailHome(env);
  const list = CREDENTIAL_STORES.map((p) => join(home, p));
  if (env.CLAUDE_CONFIG_DIR) list.push(join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
  if (env.CODEX_HOME) list.push(join(env.CODEX_HOME, "auth.json"));
  return list;
}

const isTokenFile = (p, f) => f(basename(p)) === "token" && f(basename(dirname(p))) === ".hadron";
const lower = (p) => p.toLowerCase();
const parts = (p) => p.split("/").filter(Boolean);

// Whether a path (one of its spellings) names a secret store of SECRET_STORES.
function secretIn(p, home, platform) {
  const c = parts(lower(p));
  const S = SECRET_STORES;
  if (c.length && S.names.includes(c[c.length - 1])) return true;
  for (let i = 0; i < c.length; i++) {
    if (S.suffixes.some((x) => c[i].endsWith(x)) || S.dirs.includes(c[i])) return true;
    for (const seq of S.sequences) if (seq.every((n, j) => c[i + j] === n)) return true;
  }
  if (home) {
    const h = lower(home);
    for (const d of [...S.home, ...(platform === "darwin" ? S.homeDarwin : [])]) if (under(lower(p), `${h.replace(/\/+$/, "")}/${d}`)) return true;
  }
  return false;
}

// The hard-deny verdict by name for a path in both its forms: "token",
// "credential", "secret" or null. Credential paths are case-folded where the
// filesystem ignores case; secret store names always.
export function hardDenied(lexical, canonical = canonicalRealpath(lexical), env = process.env, platform = process.platform) {
  const f = folder(platform);
  if (isTokenFile(lexical, f) || isTokenFile(canonical, f)) return "token";
  const L = f(lexical), C = f(canonical);
  for (const store of credentialPaths(env)) {
    const s = f(store), real = f(canonicalRealpath(store));
    if (under(L, s) || under(C, s) || under(L, real) || under(C, real)) return "credential";
  }
  for (const p of [L, C]) if (CREDENTIAL_NAMES.includes(f(basename(p)))) return "credential";
  const rule = homeRule(env);
  const home = rule.home;
  const homes = home ? [home, canonicalRealpath(home)] : [null];
  for (const h of homes) if (secretIn(lexical, h, platform) || secretIn(canonical, h, platform)) return "secret";
  return null;
}

// Other Hadron instances on this machine: each server writes
// <HADRON_HOME|~/.hadron>/servers/<id>.json {workspace, port, pid} at boot.
// Their tokens are denied like this workspace's. Strict: at most SERVERS_MAX
// small files with an id-shaped name, JSON with an absolute workspace path;
// anything else is skipped. Cached for 5 s.
const SERVERS_MAX = 64, SERVER_RECORD_MAX = 4096;
let serversCache = { key: null, at: 0, list: [] };
export function otherWorkspaces(env = process.env) {
  const dir = join(env.HADRON_HOME || join(env.HOME || homedir(), ".hadron"), "servers");
  const now = Date.now();
  if (serversCache.key === dir && now - serversCache.at < 5000) return serversCache.list;
  const list = [];
  let names = [];
  try { names = readdirSync(dir); } catch {}
  for (const n of names.filter((n) => /^[A-Za-z0-9_-]{1,64}\.json$/.test(n)).slice(0, SERVERS_MAX)) {
    try {
      const p = join(dir, n);
      const st = lstatSync(p);
      if (!st.isFile() || st.size > SERVER_RECORD_MAX) continue;
      const rec = JSON.parse(readFileSync(p, "utf-8"));
      const ws = rec && typeof rec === "object" ? rec.workspace : null;
      if (typeof ws === "string" && isAbsolute(ws) && !ws.includes("\0") && ws.length < 4096) list.push(ws);
    } catch {}
  }
  serversCache = { key: dir, at: now, list };
  return list;
}

const SYSTEM_DIRS = ["/proc", "/sys", "/dev", "/etc", "/run", "/var/run", "/boot", "/root"];

function isSystem(lexical, canonical, home) {
  for (const d of SYSTEM_DIRS) {
    for (const dir of new Set([d, canonicalRealpath(d)])) {
      if (under(home, dir)) continue; // the home folder lives there (a server run as root)
      if (under(lexical, dir) || under(canonical, dir)) return true;
    }
  }
  return false;
}

// The home rule: whether the home folder (outside its dot-folders) is an
// allowed outside root. { on, home, why }: off for HADRON_PIN_HOME=0, and when
// HOME is empty, relative or `/` (then `home` is null — no home root at all).
// `hadron doctor` shows it as information.
export function homeRule(env = process.env) {
  const home = jailHome(env);
  if (!home || !isAbsolute(home)) return { on: false, home: null, why: "HOME is empty or not an absolute path" };
  if (canonicalRealpath(home) === "/") return { on: false, home: null, why: "HOME is /" };
  if (env.HADRON_PIN_HOME === "0") return { on: false, home, why: "HADRON_PIN_HOME=0" };
  return { on: true, home, why: "files in your home folder outside its dot-folders open when an agent's folder, a pin or a transcript names them" };
}

// HADRON_PIN_ROOTS: colon-separated absolute folders opened beyond the
// workspace like the temp folder is. Real-pathed once per value; an entry that
// is not absolute, does not exist, is `/`, is the home folder or one of its
// ancestors, or lies in a system folder is reported in `bad` (index.js warns
// once and `hadron doctor` shows it) and opens nothing.
let pinRootsCache = { key: null, value: { roots: [], bad: [] } };
export function pinRoots(env = process.env) {
  const raw = env.HADRON_PIN_ROOTS || "";
  const h = jailHome(env);
  const home = h && isAbsolute(h) ? canonicalRealpath(h) : null;
  const key = `${raw}\0${home}`;
  if (pinRootsCache.key === key) return pinRootsCache.value;
  const roots = [], bad = [];
  for (const entry of raw.split(":").filter(Boolean)) {
    if (!isAbsolute(entry) || entry.includes("\0")) { bad.push(entry); continue; }
    try {
      const real = realpathSync(entry);
      if (real === "/" || (home && under(home, real)) || isSystem(entry, real, home || "/nonexistent-home")) { bad.push(entry); continue; }
      roots.push(real);
    } catch { bad.push(entry); }
  }
  pinRootsCache = { key, value: { roots, bad } };
  return pinRootsCache.value;
}

// Whether a path outside the workspace lies in a folder Hadron opens at all:
// null when it does, else "system" (a system folder) or "root" (anywhere that
// is no allowed root — a dot-folder of home included). Home is decided before
// the temp folder: a home inside /tmp keeps its dot-folder rule.
export function outsideRoot(lexical, canonical = canonicalRealpath(lexical), { env = process.env, platform = process.platform } = {}) {
  const f = folder(platform);
  const rule = homeRule(env);
  const home = rule.home ? canonicalRealpath(rule.home) : null;
  if (isSystem(f(lexical), f(canonical), home ? f(home) : "/nonexistent-home")) return "system";
  const C = f(canonical);
  for (const r of pinRoots(env).roots) if (under(C, f(r))) return null;
  if (home && under(C, f(home))) {
    if (!rule.on) return "root";
    const rest = canonical.slice(home.length).split("/").filter(Boolean);
    return rest.some((c) => c.startsWith(".")) ? "root" : null;
  }
  for (const t of new Set(["/tmp", canonicalRealpath("/tmp"), canonicalRealpath(tmpdir())])) {
    if (under(C, f(t))) return null;
  }
  return "root";
}

// The identities (device:inode) the jail refuses whatever they are called:
// this workspace's and every recorded instance's token ("token") and .hadron
// folder ("hadron"), and every credential store path ("credential"). A caller
// judging many paths at once (the Changes list) builds it once and passes it.
export function identities(workspace, env = process.env, stat = statSync) {
  const map = new Map();
  const add = (p, kind) => { try { const s = stat(p); const k = `${s.dev}:${s.ino}`; if (!map.has(k)) map.set(k, kind); } catch {} };
  for (const ws of [workspace, ...otherWorkspaces(env)]) {
    add(join(ws, ".hadron", "token"), "token");
    add(join(ws, ".hadron"), "hadron");
  }
  for (const p of credentialPaths(env)) add(p, "credential");
  return map;
}

// The identity verdict for a real path: the target is a token or a credential
// store file, or one of its parent folders is a credential store; a write to or
// under a folder that IS a .hadron folder is "hadron". Runs on every request.
export function identityDenied(canonical, { mode = "read", workspace, env = process.env, stat = statSync, ids = identities(workspace, env, stat) } = {}) {
  const kindOf = (p) => { try { const s = stat(p); return ids.get(`${s.dev}:${s.ino}`) || null; } catch { return null; } };
  const self = kindOf(canonical);
  if (self === "token" || self === "credential") return self;
  if (self === "hadron" && mode === "write") return "hadron";
  let p = canonical;
  for (;;) {
    const parent = dirname(p);
    if (parent === p) break;
    p = parent;
    const k = kindOf(p);
    if (k === "credential") return "credential";
    if (k === "hadron" && mode === "write") return "hadron";
  }
  return null;
}

// Where a refused path lives, for the log line (never the path itself).
function dirClass(canonical, reason, env) {
  if (reason === "credential") return "a credential store";
  if (reason === "secret") return "a browser profile or keychain";
  if (reason === "token") return "a .hadron token";
  if (reason === "system") return "a system folder";
  if (reason === "git") return "a .git folder";
  if (reason === "agent-config") return "claude's settings or hooks";
  if (reason === "startup") return "a shell startup file";
  if (canonical.split("/").includes(".hadron")) return ".hadron";
  const tmp = canonicalRealpath(tmpdir());
  if (under(canonical, "/tmp") || under(canonical, tmp)) return "the temp folder";
  const home = jailHome(env);
  if (home && isAbsolute(home) && under(canonical, canonicalRealpath(home))) return "the home folder";
  return "another folder";
}

export function refusalText(raw, reason, mode) {
  if (reason === "credential") return `${raw} is a credential store — Hadron never serves or edits it`;
  if (reason === "token") return `${raw} is Hadron's access token — the file API never serves or edits it`;
  if (reason === "secret") return `${raw} is a browser profile, keychain or secret store — Hadron never serves, edits or pins it`;
  if (reason === "hadron") return mode === "write" ? ".hadron internals cannot be edited through the file API" : `${raw} is in .hadron (Hadron's own records) — the file API serves only the pasted images under .hadron/uploads`;
  if (reason === "git") return `${raw} is inside a .git folder — git runs what its config names, so the file API never writes there; use git in the terminal`;
  if (reason === "agent-config") return `${raw} is agent or tool configuration that runs commands (agent settings, hooks, MCP servers, git config) — the file API never writes it; edit it in the terminal`;
  if (reason === "startup") return `${raw} is a shell startup file in your home folder — the file API never writes it; edit it in the terminal`;
  if (reason === "notfile") return `${raw} is not a regular file`;
  if (reason === "readonly") return `${raw} is outside the workspace — read-only here; edit it in the terminal`;
  if (reason === "system") return `${raw} is in a system folder — Hadron never serves it`;
  if (reason === "root") return `${raw} is outside the folders Hadron opens beyond the workspace (the temp folder, your home folder outside its dot-folders unless HADRON_PIN_HOME=0, HADRON_PIN_ROOTS) — open it in the terminal`;
  if (reason === "unchecked") return `${raw} could not be checked against the credential stores — open it in the terminal`;
  if (reason === "changed") return `${raw} changed while it was read — open it again`;
  return mode === "write"
    ? `${raw} is outside the workspace — read-only here; edit it in the terminal`
    : `${raw} is outside the workspace and no agent's folder — pin it to open it`;
}

// The write refusals that hold wherever the path is: "git", "agent-config",
// "startup" or null. Component names are case-folded on every platform.
// agent-config = configuration an agent or git runs commands from: claude's
// settings and hooks, MCP server lists (.mcp.json, .claude.json), cursor's and
// codex's own config, and the home folder's git config.
const AGENT_CONFIG_NAMES = [".mcp.json", ".claude.json"];
const AGENT_CONFIG_PAIRS = [[".cursor", "mcp.json"], [".codex", "config.toml"]];
function writeRefused(lexical, canonical, home) {
  for (const p of [lexical, canonical]) {
    const c = parts(lower(p));
    if (c.includes(".git")) return "git";
    const last = c[c.length - 1];
    if (AGENT_CONFIG_NAMES.includes(last)) return "agent-config";
    if (c.length >= 2 && AGENT_CONFIG_PAIRS.some(([d, f]) => c[c.length - 2] === d && last === f)) return "agent-config";
    for (let i = 0; i < c.length - 1; i++) {
      if (c[i] !== ".claude") continue;
      if (i === c.length - 2 && (c[i + 1] === "settings.json" || c[i + 1] === "settings.local.json")) return "agent-config";
      if (c[i + 1] === "hooks") return "agent-config";
    }
    if (home) {
      const h = lower(home).replace(/\/+$/, "");
      const lp = lower(p);
      if (STARTUP_FILES.some((s) => lp === `${h}/${s}`)) return "startup";
      if (lp === `${h}/.gitconfig` || lp.startsWith(`${h}/.config/git/`)) return "agent-config";
    }
  }
  return null;
}

// The shape a record's spawnCwd must have to grant anything: an absolute path
// string without control characters.
export function spawnCwdShape(v) {
  return typeof v === "string" && v.length > 0 && v.length <= 4096 && isAbsolute(v) && !/[\x00-\x1f\x7f-\x9f]/.test(v);
}

// Whether a folder may grant anything as an agent's folder: never `/`, the home
// folder or one of its ancestors, a system folder.
export function cwdGrants(cwd, { env = process.env } = {}) {
  if (!cwd || !isAbsolute(cwd)) return false;
  const real = canonicalRealpath(cwd);
  const h = jailHome(env);
  const home = h && isAbsolute(h) ? canonicalRealpath(h) : null;
  if (real === "/" || (home && under(home, real))) return false;
  return !isSystem(cwd, real, home || "/nonexistent-home");
}

// judge(lexical, { mode, workspace, agents }) → { ok: true, canonical, via } or
// { ok: false, reason, canonical, cls }. `agents()` yields the agents on record
// that grant anything: { cwd (the pane's live folder), recordedCwd (the folder
// on the agent's record, set at spawn), pins: [{ type, abs }] (stored canonical
// values made absolute), written: () => iterable of the REAL paths the
// transcript wrote, taken when the transcript was read }. `platform` and
// `stat` are seams for the tests (a case-insensitive filesystem stood in for on Linux).
export function judge(lexical, { mode = "read", workspace, agents, env = process.env, platform = process.platform, stat = statSync }) {
  const canonical = canonicalRealpath(lexical);
  const fail = (reason) => ({ ok: false, reason, canonical, cls: dirClass(canonical, reason, env) });
  const deny = hardDenied(lexical, canonical, env, platform) || identityDenied(canonical, { mode, workspace, env, stat });
  if (deny) return fail(deny);
  const f = folder(platform);
  const root = canonicalRealpath(workspace);
  if (parts(f(canonical)).includes(".hadron") || parts(f(lexical)).includes(".hadron")) {
    const uploads = f(join(root, ".hadron", "uploads"));
    if (mode === "write" || !(under(f(canonical), uploads) && f(canonical) !== uploads)) return fail("hadron");
  }
  if (mode === "write") {
    const rule = homeRule(env);
    const refused = writeRefused(lexical, canonical, rule.home ? canonicalRealpath(rule.home) : null)
      || (rule.home ? writeRefused(lexical, lexical, rule.home) : null);
    if (refused) return fail(refused);
  }
  if (under(f(canonical), f(root))) return { ok: true, canonical, via: "workspace" };
  const list = [...agents()];
  for (const a of list) {
    if (!a.recordedCwd || !cwdGrants(a.recordedCwd, { env })) continue;
    if (under(f(canonical), f(canonicalRealpath(a.recordedCwd)))) return { ok: true, canonical, via: "recorded" };
  }
  if (mode === "write") return fail("readonly");
  const outside = outsideRoot(lexical, canonical, { env, platform });
  if (outside) return fail(outside);
  const h = jailHome(env);
  const home = h && isAbsolute(h) ? canonicalRealpath(h) : null;
  for (const a of list) {
    if (!a.cwd) continue;
    const cwd = canonicalRealpath(a.cwd);
    if (cwd === "/" || (home && under(home, cwd))) continue; // `/`, home or above: grants nothing
    if (under(canonical, cwd)) return { ok: true, canonical, via: "cwd" };
  }
  for (const a of list) {
    for (const pin of a.pins || []) {
      if (pin.type === "file" && pin.abs === canonical) return { ok: true, canonical, via: "pin" };
      if (pin.type === "dir" && under(canonical, pin.abs)) return { ok: true, canonical, via: "pin" };
    }
  }
  for (const a of list) {
    for (const p of a.written ? a.written() : []) if (p === canonical) return { ok: true, canonical, via: "transcript" };
  }
  return fail("outside");
}

// Whether a path may be pinned (file or folder): null when it may, else the
// reason text. A pin grants READ outside the workspace, so the path must be
// readable under the rule above: inside the workspace, or in an allowed outside
// root, and never a token or a credential store.
export function pinVerdict(lexical, { workspace, env = process.env, platform = process.platform, stat = statSync, raw = lexical } = {}) {
  const canonical = canonicalRealpath(lexical);
  const hard = hardDenied(lexical, canonical, env, platform);
  if (hard === "secret") return `${raw} is a browser profile, keychain or secret store — it cannot be pinned`;
  if (hard || identityDenied(canonical, { mode: "read", workspace, env, stat })) {
    return `${raw} is a credential store or a Hadron token — it cannot be pinned`;
  }
  const f = folder(platform);
  if (under(f(canonical), f(canonicalRealpath(workspace)))) return null;
  const outside = outsideRoot(lexical, canonical, { env, platform });
  if (outside === "system") return `${raw} is in a system folder — it cannot be pinned`;
  if (outside) return `${raw} is outside the folders Hadron can open — it cannot be pinned (the temp folder, your home folder outside its dot-folders unless HADRON_PIN_HOME=0, HADRON_PIN_ROOTS)`;
  return null;
}

// A hard link is another name for the same file. identityDenied already
// compares the target with the token files and the single-file stores on every
// request; for a file with more than one link this also walks each credential
// store FOLDER (its own budget of LINK_WALK_MAX entries) for a file with the
// same device + inode. A folder too big to walk fails closed: "unchecked".
const LINK_WALK_MAX = 2000;
export function linkDenied(stat, workspace, env = process.env) {
  if (!stat || stat.nlink <= 1) return null;
  const same = (p) => { try { const t = statSync(p); return t.dev === stat.dev && t.ino === stat.ino; } catch { return false; } };
  for (const ws of [workspace, ...otherWorkspaces(env)]) if (same(join(ws, ".hadron", "token"))) return "token";
  if (hadronInodes(workspace).has(`${stat.dev}:${stat.ino}`)) return "hadron";
  let unchecked = false;
  for (const store of credentialPaths(env)) {
    const root = canonicalRealpath(store);
    let st;
    try { st = lstatSync(root); } catch { continue; }
    if (st.isFile()) { if (st.dev === stat.dev && st.ino === stat.ino) return "credential"; continue; }
    if (!st.isDirectory()) continue;
    let budget = LINK_WALK_MAX;
    const walk = (p) => {
      if (budget-- <= 0) { unchecked = true; return false; }
      let s;
      try { s = lstatSync(p); } catch { return false; }
      if (s.isFile()) return s.dev === stat.dev && s.ino === stat.ino;
      if (!s.isDirectory()) return false;
      let names = [];
      try { names = readdirSync(p); } catch { return false; }
      for (const n of names) {
        if (walk(join(p, n))) return true;
        if (budget <= 0) { unchecked = true; return false; }
      }
      return false;
    };
    if (walk(root)) return "credential";
  }
  return unchecked ? "unchecked" : null;
}

// The device:inode of every file in the workspace's .hadron folder and its
// direct subfolders (uploads aside — those images are served), cached per
// folder by its mtime: a hard link elsewhere to an agent record, the config or
// a log is refused like the file itself. Bounded by HADRON_INODE_MAX per folder.
const HADRON_INODE_MAX = 5000;
const hadronInodeCache = new Map(); // dir → { mtimeMs, keys:Set }
function dirInodes(dir) {
  let st;
  try { st = lstatSync(dir); } catch { hadronInodeCache.delete(dir); return null; }
  if (!st.isDirectory()) return null;
  const hit = hadronInodeCache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  const keys = new Set(), subdirs = [];
  let names = [];
  try { names = readdirSync(dir); } catch {}
  for (const n of names.slice(0, HADRON_INODE_MAX)) {
    try {
      const s = lstatSync(join(dir, n));
      if (s.isFile()) keys.add(`${s.dev}:${s.ino}`);
      else if (s.isDirectory()) subdirs.push(n);
    } catch {}
  }
  const entry = { mtimeMs: st.mtimeMs, keys, subdirs };
  hadronInodeCache.set(dir, entry);
  return entry;
}
function hadronInodes(workspace) {
  const root = join(canonicalRealpath(workspace), ".hadron");
  const top = dirInodes(root);
  const all = new Set(top ? top.keys : []);
  for (const sub of top ? top.subdirs : []) {
    if (sub === "uploads") continue;
    const e = dirInodes(join(root, sub));
    if (e) for (const k of e.keys) all.add(k);
  }
  return all;
}

// The largest file the file routes read into memory.
export const FILE_READ_MAX = 20 * 1024 * 1024;

// Open a file for reading without ever blocking on it: the path must name a
// regular file (stat first — a FIFO, socket or device is refused before any
// open), it is opened O_RDONLY|O_NONBLOCK|O_NOFOLLOW (a symlink in the last
// component is refused), and the descriptor must be a regular file of at most
// `max` bytes. → { fd, stat }; throws an Error with `code` "ENOTREG" or
// "ETOOBIG" (+ `size`) or the open's own error. The caller closes fd.
export function openRegular(p, { max = FILE_READ_MAX } = {}) {
  const st = statSync(p);
  const notReg = () => Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
  if (!st.isFile()) throw notReg();
  const fd = openSync(p, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW || 0));
  let ok = false;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) throw notReg();
    if (fst.size > max) throw Object.assign(new Error("file too large"), { code: "ETOOBIG", size: fst.size });
    ok = true;
    return { fd, stat: fst };
  } finally { if (!ok) try { closeSync(fd); } catch {} }
}

// Read a regular file whole (openRegular's rules), as a Buffer or a string.
export function readRegular(p, { max = FILE_READ_MAX, encoding = null } = {}) {
  const { fd } = openRegular(p, { max });
  try {
    const buf = readFileSync(fd);
    if (buf.length > max) throw Object.assign(new Error("file too large"), { code: "ETOOBIG", size: buf.length });
    return encoding ? buf.toString(encoding) : buf;
  } finally { try { closeSync(fd); } catch {} }
}
