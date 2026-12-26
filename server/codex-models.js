// codex's own model list: <CODEX_HOME|~/.codex>/models_cache.json, written by
// the codex CLI (0.178). Only entries with visibility "list" are offered,
// ordered by priority (lower = stronger), each as
// {id, label, efforts:[...], defaultEffort}. Nothing else from the file goes on
// the wire. A missing, unreadable or malformed file is an empty list and one
// warnOnce — the phone then offers a handoff to codex without a model.
import { readFileSync, statSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { warnOnce } from "./log.js";

// One shape for a codex model id everywhere: the list (parseCodexModels), the
// handoff route, the record (agent-store) and the launch / resume line
// (codexLaunchFlags) — a listed id is never dropped at launch.
export const CODEX_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const CODEX_EFFORT_RE = /^[a-z]{1,16}$/;
export const CODEX_MODELS_MAX = 30;
export const CODEX_EFFORTS_MAX = 10;
const FILE_MAX = 4 << 20;

const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
export const codexModelsPath = () => join(codexHome(), "models_cache.json");
export const codexConfigPath = () => join(codexHome(), "config.toml");

// The parsed cache file → the wire list (throws on a file that is not the shape).
export function parseCodexModels(raw) {
  const d = JSON.parse(raw);
  if (!d || typeof d !== "object" || !Array.isArray(d.models)) throw new Error("no models array");
  const rows = [];
  for (const m of d.models) {
    if (!m || typeof m !== "object" || m.visibility !== "list") continue;
    if (typeof m.slug !== "string" || !CODEX_MODEL_ID_RE.test(m.slug) || rows.some((r) => r.id === m.slug)) continue;
    const efforts = [];
    for (const l of Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []) {
      const e = l && typeof l === "object" ? l.effort : l;
      if (typeof e === "string" && CODEX_EFFORT_RE.test(e) && !efforts.includes(e) && efforts.length < CODEX_EFFORTS_MAX) efforts.push(e);
    }
    const name = typeof m.display_name === "string" ? m.display_name.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "").trim().slice(0, 40) : "";
    const defaultEffort = efforts.includes(m.default_reasoning_level) ? m.default_reasoning_level : (efforts[0] || null);
    rows.push({ id: m.slug, label: name || m.slug, efforts, defaultEffort, p: Number.isFinite(m.priority) ? m.priority : Infinity });
  }
  rows.sort((a, b) => a.p - b.p);
  return rows.slice(0, CODEX_MODELS_MAX).map(({ p, ...r }) => r);
}

// The two models the phone's sheet shows first (the rest sit behind "More
// models"): the listed id ending in <version>-astra with the highest version,
// then the one ending in <version>-sol (versions compared number by number:
// 6.10 > 6.2 > 6 > 5.6; a tie keeps the list's first). A family the list lacks
// is filled with the list's next model, so a list of two or more gives two ids.
const familyVersion = (id, fam) => {
  const m = new RegExp(`(?:^|[^0-9.])(\\d+(?:\\.\\d+)*)-${fam}$`).exec(id);
  return m ? m[1].split(".").map(Number) : null;
};
const versionCmp = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; }
  return 0;
};
export function featuredCodexModels(models) {
  const newest = (fam) => {
    let best = null, bv = null;
    for (const m of models) { const v = familyVersion(m.id, fam); if (v && (!bv || versionCmp(v, bv) > 0)) { best = m.id; bv = v; } }
    return best;
  };
  const out = [newest("astra"), newest("sol")].filter(Boolean);
  for (const m of models) { if (out.length >= 2) break; if (!out.includes(m.id)) out.push(m.id); }
  return out;
}
// The wire order: the two featured models first, the rest in the list's order.
export function orderCodexModels(models) {
  const f = featuredCodexModels(models);
  return [...f.map((id) => models.find((m) => m.id === id)), ...models.filter((m) => !f.includes(m.id))];
}

let cache = null; // {path, mtimeMs, size, models}
export function readCodexModels() {
  const path = codexModelsPath();
  let st;
  try { st = statSync(path); } catch (e) {
    cache = null;
    warnOnce(`codex-models:missing:${path}`, `[codex] ${path} not readable (${e.code || e.message}) — the phone offers a handoff to codex without a model`);
    return [];
  }
  if (cache && cache.path === path && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.models.map((m) => ({ ...m, efforts: [...m.efforts] }));
  let models = [];
  try {
    if (!st.isFile() || st.size > FILE_MAX) throw new Error(st.isFile() ? "over 4 MB" : "not a file");
    models = parseCodexModels(readFileSync(path, "utf-8"));
    if (!models.length) throw new Error("no listed model");
  } catch (e) {
    models = [];
    warnOnce(`codex-models:bad:${path}`, `[codex] ${path} gives no model list (${e.message}) — the phone offers a handoff to codex without a model`);
  }
  cache = { path, mtimeMs: st.mtimeMs, size: st.size, models };
  return models.map((m) => ({ ...m, efforts: [...m.efforts] }));
}

// The user's own codex defaults from <CODEX_HOME>/config.toml: ONLY the
// top-level `model` and `model_reasoning_effort` keys (a small line parser that
// stops at the first [table] header), each validated (CODEX_MODEL_ID_RE /
// CODEX_EFFORT_RE) or null. Nothing else from the file is read out. Cached by
// mtime + size; a missing or unreadable file is {model: null, effort: null}.
export function parseCodexDefaults(raw) {
  const out = { model: null, effort: null };
  for (const line of String(raw).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("[")) break;
    const m = /^(model|model_reasoning_effort)\s*=\s*(?:"([^"\\]*)"|'([^']*)')\s*(?:#.*)?$/.exec(t);
    if (!m) continue;
    const v = m[2] ?? m[3];
    if (m[1] === "model") out.model = CODEX_MODEL_ID_RE.test(v) ? v : null;
    else out.effort = CODEX_EFFORT_RE.test(v) ? v : null;
  }
  return out;
}
let defaultsCache = null; // {path, mtimeMs, size, value}
export function readCodexDefaults() {
  const path = codexConfigPath();
  let st;
  try { st = statSync(path); } catch { defaultsCache = null; return { model: null, effort: null }; }
  if (defaultsCache && defaultsCache.path === path && defaultsCache.mtimeMs === st.mtimeMs && defaultsCache.size === st.size) return { ...defaultsCache.value };
  let value = { model: null, effort: null };
  try { if (st.isFile() && st.size <= FILE_MAX) value = parseCodexDefaults(readFileSync(path, "utf-8")); } catch {}
  defaultsCache = { path, mtimeMs: st.mtimeMs, size: st.size, value };
  return { ...value };
}

// codex's launch / resume flags for an agent's record: ["-m", model] plus
// ["-c", "model_reasoning_effort=<level>"] — an argv fragment, shell-quoted by
// the caller. A stored model or effort that cannot be passed is dropped with
// one warning per agent (agent id; only validated values are named): a model
// not of CODEX_MODEL_ID_RE, an effort not of CODEX_EFFORT_RE, or — when codex's
// list is readable and names the model — an effort not among its levels (codex
// would fail at its first API call). An unreadable list passes the effort on.
export function codexLaunchFlags(rec, agentId, { models = null } = {}) {
  const model = rec?.codexModel, effort = rec?.codexEffort;
  if (model == null || model === "") return [];
  if (typeof model !== "string" || !CODEX_MODEL_ID_RE.test(model)) {
    warnOnce(`codex-launch-model:${agentId}`, `[codex] ${agentId}: the stored codex model is not a valid model id — launched with codex's default model and effort`);
    return [];
  }
  const out = ["-m", model];
  if (effort == null || effort === "") return out;
  if (typeof effort !== "string" || !CODEX_EFFORT_RE.test(effort)) {
    warnOnce(`codex-launch-effort:${agentId}`, `[codex] ${agentId}: the stored reasoning effort is not a valid level — launched with ${model} at codex's default effort`);
    return out;
  }
  const listed = (models || readCodexModels()).find((m) => m.id === model);
  if (listed && !listed.efforts.includes(effort)) {
    warnOnce(`codex-launch-effort:${agentId}`, `[codex] ${agentId}: ${model} no longer lists effort ${effort} (codex's model list) — launched with ${model} at its default effort`);
    return out;
  }
  return [...out, "-c", `model_reasoning_effort=${effort}`];
}
