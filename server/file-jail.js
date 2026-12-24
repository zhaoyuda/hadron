// The file jail: which paths the file API (GET/HEAD/POST /api/file and the
// routes that open a file by path — annotations, kernels, resolve-path, pins)
// may serve or write. Decided on the path's REAL path (symlinks resolved; for a
// path that does not exist yet, the real path of its longest existing ancestor
// plus the rest), so a symlink inside the workspace that points out is outside.
//
// Read: (a) inside the workspace root; (b) inside the cwd of an agent on record
// (active or parked, never archived — a closed agent is off the dashboard, and
// restoring it grants its folder again) unless that cwd is `/`, the home
// directory or one of its ancestors (a pane that cd'd home would otherwise open
// every dotfile there); (c) a pinned file exactly, or anything under a pinned
// folder; (d) a file an agent's transcript says it WROTE (the Changed rows).
// Write: (a), (b) and a pinned file only — never a transcript-only path.
// Hard deny, for read and write, before any of that: any `.hadron/token` and the
// credential stores of CREDENTIAL_STORES under home.
import { realpathSync, lstatSync, statSync, readdirSync } from "fs";
import { join, dirname, basename } from "path";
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

// Credential stores Hadron never serves, writes or pins, wherever the request
// came from. Relative to home; HADRON_CREDENTIAL_HOME replaces home for the
// test suites (they never touch the real files). Claude's and codex's stores
// are also denied where CLAUDE_CONFIG_DIR / CODEX_HOME relocate them.
export const CREDENTIAL_STORES = [".ssh", ".aws", ".gnupg", ".codex/auth.json", ".claude/.credentials.json", ".config/homelab", ".netrc"];

export function credentialPaths(env = process.env) {
  const home = env.HADRON_CREDENTIAL_HOME || env.HOME || homedir();
  const list = CREDENTIAL_STORES.map((p) => join(home, p));
  if (env.CLAUDE_CONFIG_DIR) list.push(join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
  if (env.CODEX_HOME) list.push(join(env.CODEX_HOME, "auth.json"));
  return list;
}

const isTokenFile = (p) => basename(p) === "token" && basename(dirname(p)) === ".hadron";

// The hard-deny verdict for a path in both its forms: "token", "credential" or null.
export function hardDenied(lexical, canonical = canonicalRealpath(lexical), env = process.env) {
  if (isTokenFile(lexical) || isTokenFile(canonical)) return "token";
  for (const store of credentialPaths(env)) {
    const real = canonicalRealpath(store);
    if (under(lexical, store) || under(canonical, store) || under(lexical, real) || under(canonical, real)) return "credential";
  }
  return null;
}

// Where a refused path lives, for the log line (never the path itself).
function dirClass(canonical, reason) {
  if (reason === "credential") return "a credential store";
  if (reason === "token") return "a .hadron token";
  if (canonical.split("/").includes(".hadron")) return ".hadron";
  const tmp = canonicalRealpath(tmpdir());
  if (under(canonical, "/tmp") || under(canonical, tmp)) return "the temp folder";
  const home = canonicalRealpath(process.env.HOME || homedir());
  if (under(canonical, home)) return "the home folder";
  return "another folder";
}

export function refusalText(raw, reason, mode) {
  if (reason === "credential") return `${raw} is a credential store — Hadron never serves or edits it`;
  if (reason === "token") return `${raw} is Hadron's access token — the file API never serves or edits it`;
  if (reason === "hadron") return ".hadron internals cannot be edited through the file API";
  if (reason === "transcript") return `${raw} is readable because an agent wrote it, not editable — pin it to edit it`;
  return mode === "write"
    ? `${raw} is outside the workspace and no agent's folder — pin it to edit it`
    : `${raw} is outside the workspace and no agent's folder — pin it to open it`;
}

// judge(lexical, { mode, workspace, agents }) → { ok: true, canonical } or
// { ok: false, reason, cls }. `agents()` yields the agents on record that grant
// anything: { cwd, pins: [{ type, abs }] (stored canonical values made absolute),
// written: () => iterable of absolute paths the transcript wrote }.
export function judge(lexical, { mode = "read", workspace, agents, env = process.env }) {
  const canonical = canonicalRealpath(lexical);
  const deny = hardDenied(lexical, canonical, env);
  if (deny) return { ok: false, reason: deny, canonical, cls: dirClass(canonical, deny) };
  if (mode === "write" && canonical.split("/").includes(".hadron")) return { ok: false, reason: "hadron", canonical, cls: ".hadron" };
  const root = canonicalRealpath(workspace);
  if (under(canonical, root)) return { ok: true, canonical, via: "workspace" };
  const home = canonicalRealpath(env.HOME || homedir());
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
      if (pin.type === "dir" && under(canonical, pin.abs)) {
        if (mode === "read") return { ok: true, canonical, via: "pin" };
      }
    }
  }
  if (mode === "read") {
    let finalIsLink = null;
    for (const a of list) {
      for (const p of a.written ? a.written() : []) {
        if (p === canonical) return { ok: true, canonical, via: "transcript" };
        if (p === lexical) {
          if (finalIsLink === null) { try { finalIsLink = lstatSync(lexical).isSymbolicLink(); } catch { finalIsLink = true; } }
          if (!finalIsLink) return { ok: true, canonical, via: "transcript" };
        }
      }
    }
  } else {
    for (const a of list) {
      for (const p of a.written ? a.written() : []) {
        if (p === canonical || p === lexical) return { ok: false, reason: "transcript", canonical, cls: dirClass(canonical, "transcript") };
      }
    }
  }
  return { ok: false, reason: "outside", canonical, cls: dirClass(canonical, "outside") };
}

// A hard link is another name for the same file: a path with more than one link
// is compared by device + inode against the workspace token and every file of
// the credential stores (a store folder walked up to LINK_WALK_MAX entries).
// Only paid for a file whose link count is above one.
const LINK_WALK_MAX = 2000;
export function linkDenied(stat, workspace, env = process.env) {
  if (!stat || stat.nlink <= 1) return null;
  const same = (p) => { try { const t = statSync(p); return t.dev === stat.dev && t.ino === stat.ino; } catch { return false; } };
  if (same(join(workspace, ".hadron", "token"))) return "token";
  let budget = LINK_WALK_MAX;
  const walk = (p) => {
    if (budget-- <= 0) return false;
    let st;
    try { st = lstatSync(p); } catch { return false; }
    if (st.isFile()) return st.dev === stat.dev && st.ino === stat.ino;
    if (!st.isDirectory()) return false;
    let names = [];
    try { names = readdirSync(p); } catch { return false; }
    return names.some((n) => walk(join(p, n)));
  };
  for (const store of credentialPaths(env)) if (walk(canonicalRealpath(store))) return "credential";
  return null;
}
