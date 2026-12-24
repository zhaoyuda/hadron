// The file jail: which paths the file API (GET/HEAD/POST /api/file and the
// routes that open a file by path — annotations, kernels, resolve-path, pins,
// the Changes diff) may serve or write. Decided on the path's REAL path
// (symlinks resolved; for a path that does not exist yet, the real path of its
// longest existing ancestor plus the rest), so a symlink inside the workspace
// that points out is outside.
//
// Write: only inside the workspace root, never under a `.hadron` folder, never a
// file with more than one hard link (index.js). Nothing outside the workspace is
// writable through the file routes.
//
// Read: (a) inside the workspace root; outside it only when the real path is in
// an allowed outside root (outsideRoot: the temp folder, the home folder with no
// dot-component below it, a root of HADRON_PIN_ROOTS) AND one of these grants
// it: (b) the live cwd of an agent on record (active or parked, never archived),
// unless that cwd is `/`, the home folder or one of its ancestors; (c) a pinned
// file exactly, or anything under a pinned folder; (d) a file an agent's
// transcript WROTE, matched on the real path it had when the transcript was read.
// System folders (/proc, /sys, /dev, /etc, /run, /var/run, /boot, /root) are
// never served from outside the workspace.
//
// Hard deny, for read and write, before any of that: the `.hadron/token` of this
// workspace and of every other Hadron instance on record, and the credential
// stores of CREDENTIAL_STORES under home — by name (case-folded on darwin/win32,
// whose filesystems ignore case) AND by identity: the device + inode of the
// target and of each of its parent folders are compared with the token files,
// the stores and the `.hadron` folders on every request, so no spelling, bind
// mount or hard link names them past the jail.
import { realpathSync, lstatSync, statSync, readdirSync, readFileSync } from "fs";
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
export const CREDENTIAL_STORES = [".ssh", ".aws", ".gnupg", ".codex/auth.json", ".claude/.credentials.json", ".config/homelab", ".netrc"];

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

// The hard-deny verdict by name for a path in both its forms: "token",
// "credential" or null. Case-folded where the filesystem ignores case.
export function hardDenied(lexical, canonical = canonicalRealpath(lexical), env = process.env, platform = process.platform) {
  const f = folder(platform);
  if (isTokenFile(lexical, f) || isTokenFile(canonical, f)) return "token";
  const L = f(lexical), C = f(canonical);
  for (const store of credentialPaths(env)) {
    const s = f(store), real = f(canonicalRealpath(store));
    if (under(L, s) || under(C, s) || under(L, real) || under(C, real)) return "credential";
  }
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

// HADRON_PIN_ROOTS: colon-separated absolute folders opened beyond the
// workspace like the temp folder is. Real-pathed once per value; an entry that
// is not absolute, is `/` or does not exist is reported in `bad` (index.js
// warns once and `hadron doctor` shows it).
let pinRootsCache = { raw: null, value: { roots: [], bad: [] } };
export function pinRoots(env = process.env) {
  const raw = env.HADRON_PIN_ROOTS || "";
  if (pinRootsCache.raw === raw) return pinRootsCache.value;
  const roots = [], bad = [];
  for (const entry of raw.split(":").filter(Boolean)) {
    if (!isAbsolute(entry) || entry.includes("\0")) { bad.push(entry); continue; }
    try {
      const real = realpathSync(entry);
      if (real === "/") { bad.push(entry); continue; }
      roots.push(real);
    } catch { bad.push(entry); }
  }
  pinRootsCache = { raw, value: { roots, bad } };
  return pinRootsCache.value;
}

// Whether a path outside the workspace lies in a folder Hadron opens at all:
// null when it does, else "system" (a system folder) or "root" (anywhere that
// is no allowed root — a dot-folder of home included). Home is decided before
// the temp folder: a home inside /tmp keeps its dot-folder rule.
export function outsideRoot(lexical, canonical = canonicalRealpath(lexical), { env = process.env, platform = process.platform } = {}) {
  const f = folder(platform);
  const home = canonicalRealpath(jailHome(env));
  if (isSystem(f(lexical), f(canonical), f(home))) return "system";
  const C = f(canonical);
  for (const r of pinRoots(env).roots) if (under(C, f(r))) return null;
  if (under(C, f(home))) {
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
  if (reason === "token") return "a .hadron token";
  if (reason === "system") return "a system folder";
  if (canonical.split("/").includes(".hadron")) return ".hadron";
  const tmp = canonicalRealpath(tmpdir());
  if (under(canonical, "/tmp") || under(canonical, tmp)) return "the temp folder";
  const home = canonicalRealpath(jailHome(env));
  if (under(canonical, home)) return "the home folder";
  return "another folder";
}

export function refusalText(raw, reason, mode) {
  if (reason === "credential") return `${raw} is a credential store — Hadron never serves or edits it`;
  if (reason === "token") return `${raw} is Hadron's access token — the file API never serves or edits it`;
  if (reason === "hadron") return ".hadron internals cannot be edited through the file API";
  if (reason === "readonly") return `${raw} is outside the workspace — read-only here; edit it in the terminal`;
  if (reason === "system") return `${raw} is in a system folder — Hadron never serves it`;
  if (reason === "root") return `${raw} is outside the folders Hadron opens beyond the workspace (the temp folder, your home folder outside its dot-folders, HADRON_PIN_ROOTS) — open it in the terminal`;
  if (reason === "unchecked") return `${raw} could not be checked against the credential stores — open it in the terminal`;
  if (reason === "changed") return `${raw} changed while it was read — open it again`;
  return mode === "write"
    ? `${raw} is outside the workspace — read-only here; edit it in the terminal`
    : `${raw} is outside the workspace and no agent's folder — pin it to open it`;
}

// judge(lexical, { mode, workspace, agents }) → { ok: true, canonical, via } or
// { ok: false, reason, canonical, cls }. `agents()` yields the agents on record
// that grant anything: { cwd, pins: [{ type, abs }] (stored canonical values
// made absolute), written: () => iterable of the REAL paths the transcript
// wrote, taken when the transcript was read }. `platform` and `stat` are seams
// for the tests (a case-insensitive filesystem stood in for on Linux).
export function judge(lexical, { mode = "read", workspace, agents, env = process.env, platform = process.platform, stat = statSync }) {
  const canonical = canonicalRealpath(lexical);
  const fail = (reason) => ({ ok: false, reason, canonical, cls: dirClass(canonical, reason, env) });
  const deny = hardDenied(lexical, canonical, env, platform) || identityDenied(canonical, { mode, workspace, env, stat });
  if (deny) return fail(deny);
  const f = folder(platform);
  if (mode === "write" && f(canonical).split("/").includes(".hadron")) return fail("hadron");
  const root = canonicalRealpath(workspace);
  if (under(f(canonical), f(root))) return { ok: true, canonical, via: "workspace" };
  if (mode === "write") return fail("readonly");
  const outside = outsideRoot(lexical, canonical, { env, platform });
  if (outside) return fail(outside);
  const home = canonicalRealpath(jailHome(env));
  const list = [...agents()];
  for (const a of list) {
    if (!a.cwd) continue;
    const cwd = canonicalRealpath(a.cwd);
    if (cwd === "/" || under(home, cwd)) continue; // `/`, home or above: grants nothing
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
  if (hardDenied(lexical, canonical, env, platform) || identityDenied(canonical, { mode: "read", workspace, env, stat })) {
    return `${raw} is a credential store or a Hadron token — it cannot be pinned`;
  }
  const f = folder(platform);
  if (under(f(canonical), f(canonicalRealpath(workspace)))) return null;
  const outside = outsideRoot(lexical, canonical, { env, platform });
  if (outside === "system") return `${raw} is in a system folder — it cannot be pinned`;
  if (outside) return `${raw} is outside the folders Hadron can open — it cannot be pinned (the temp folder, your home folder outside its dot-folders, HADRON_PIN_ROOTS)`;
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
