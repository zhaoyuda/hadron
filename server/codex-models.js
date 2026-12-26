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

export const CODEX_MODEL_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const CODEX_EFFORT_RE = /^[a-z]{1,16}$/;
export const CODEX_MODELS_MAX = 30;
export const CODEX_EFFORTS_MAX = 10;
const FILE_MAX = 4 << 20;

export const codexModelsPath = () => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json");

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
