/**
 * codex's own model list (server/codex-models.js): <CODEX_HOME>/models_cache.json,
 * relocated to a mkdtemp folder with a SYNTHETIC cache (never the real one).
 * Listed entries only, by priority, {id, label, efforts, defaultEffort}; strict
 * shapes; a missing / malformed file is [] with one warning; the read is cached
 * by mtime + size.
 *
 * Run: node test/unit/test-codex-models.js
 */
import { mkdtempSync, writeFileSync, rmSync, utimesSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const T = mkdtempSync(join(tmpdir(), "hadron-codex-models-"));
process.env.CODEX_HOME = join(T, "codex");
mkdirSync(process.env.CODEX_HOME);
const FILE = join(process.env.CODEX_HOME, "models_cache.json");

const { readCodexModels, parseCodexModels, codexModelsPath, CODEX_MODELS_MAX, CODEX_MODEL_ID_RE, readCodexDefaults, codexConfigPath, codexLaunchFlags, featuredCodexModels, orderCodexModels } = await import("../../server/codex-models.js");
const { firedWarnings, resetWarnOnce } = await import("../../server/log.js");

let passed = 0, failed = 0;
function ok(cond, msg) {
  if (cond) { passed++; console.log(`  ✓ ${msg}`); }
  else { failed++; console.error(`  ✗ ${msg}`); }
}
const lv = (...e) => e.map((effort) => ({ effort, description: `about ${effort}` }));
const write = (obj, mtime) => {
  writeFileSync(FILE, typeof obj === "string" ? obj : JSON.stringify(obj));
  if (mtime) utimesSync(FILE, mtime, mtime);
};
const warned = (kind) => [...firedWarnings.keys()].some((k) => k.startsWith(`codex-models:${kind}:`));
const origWarn = console.warn; console.warn = () => {};

try {
  console.log("\n1. path");
  ok(codexModelsPath() === FILE, "the cache is read under CODEX_HOME");

  console.log("\n2. missing file");
  ok(JSON.stringify(readCodexModels()) === "[]" && warned("missing"), "missing → [] and one warning");

  console.log("\n3. a synthetic cache");
  write({
    fetched_at: "2026-12-26T00:00:00Z", etag: "secret-etag", client_version: "0.178.0", identity: { account: "someone@example.com" },
    models: [
      { slug: "zeta-2", display_name: "Zeta 2", visibility: "list", priority: 4, default_reasoning_level: "medium", supported_reasoning_levels: lv("low", "medium", "high"), description: "should not travel" },
      { slug: "alpha-9", display_name: "Alpha 9", visibility: "list", priority: 1, default_reasoning_level: "high", supported_reasoning_levels: lv("low", "medium", "high", "xhigh", "max", "ultra", "persist") },
      { slug: "hidden-1", display_name: "Hidden", visibility: "hide", priority: 0, default_reasoning_level: "low", supported_reasoning_levels: lv("low") },
      { slug: "bad slug", display_name: "Bad", visibility: "list", priority: 2, supported_reasoning_levels: lv("low") },
      { slug: "beta-3", display_name: "Beta\u0007 3\u202e", visibility: "list", priority: 2, default_reasoning_level: "nope", supported_reasoning_levels: [...lv("low", "High", "x".repeat(17), "medium", "low"), { effort: 5 }, null] },
      { slug: "noname", visibility: "list", priority: 3, supported_reasoning_levels: [] },
      { slug: "alpha-9", display_name: "dup", visibility: "list", priority: 0, supported_reasoning_levels: lv("low") },
    ],
  }, new Date(1_700_000_000_000));
  const got = readCodexModels();
  ok(JSON.stringify(got.map((m) => m.id)) === JSON.stringify(["alpha-9", "beta-3", "noname", "zeta-2"]), `listed entries only, by priority, first copy of a slug wins (${got.map((m) => m.id)})`);
  ok(JSON.stringify(got[0]) === JSON.stringify({ id: "alpha-9", label: "Alpha 9", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persist"], defaultEffort: "high" }), `exactly {id, label, efforts, defaultEffort} (${JSON.stringify(got[0])})`);
  ok(JSON.stringify(got[1]) === JSON.stringify({ id: "beta-3", label: "Beta 3", efforts: ["low", "medium"], defaultEffort: "low" }), `control / bidi chars stripped, bad levels dropped, an unlisted default → the first level (${JSON.stringify(got[1])})`);
  ok(JSON.stringify(got[2]) === JSON.stringify({ id: "noname", label: "noname", efforts: [], defaultEffort: null }), "no display name → the slug; no levels → []");
  ok(!JSON.stringify(got).includes("secret-etag") && !JSON.stringify(got).includes("example.com") && !JSON.stringify(got).includes("should not travel"), "nothing else from the file reaches the list");

  console.log("\n4. caching");
  got[0].efforts.push("mutated");
  ok(!readCodexModels()[0].efforts.includes("mutated"), "callers get copies");
  // Same mtime and size, other content: the cached list is served (the read is mtime-gated).
  const { readFileSync } = await import("fs");
  write(readFileSync(FILE, "utf-8").replace("Alpha 9", "Alpha X"), new Date(1_700_000_000_000));
  ok(readCodexModels()[0].label === "Alpha 9", "same mtime and size → the cached list, no re-read");
  write({ models: [{ slug: "omega-1", display_name: "Omega 1", visibility: "list", priority: 1, supported_reasoning_levels: lv("low") }] }, new Date(1_700_000_100_000));
  ok(readCodexModels()[0]?.id === "omega-1" && readCodexModels().length === 1, "a new mtime is read again");

  console.log("\n5. caps");
  write({ models: Array.from({ length: 50 }, (_, i) => ({ slug: `m-${i}`, visibility: "list", priority: 50 - i, supported_reasoning_levels: lv(..."abcdefghijkl".split("").map((c) => `l${c}`)) })) }, new Date(1_700_000_200_000));
  const capped = readCodexModels();
  ok(capped.length === CODEX_MODELS_MAX && capped[0].id === "m-49" && capped[0].efforts.length === 10, `≤ ${CODEX_MODELS_MAX} models (the strongest), ≤ 10 levels each`);

  console.log("\n6. malformed");
  for (const [bad, what] of [["{not json", "not JSON"], [JSON.stringify({ models: "x" }), "models not an array"], [JSON.stringify([1, 2]), "an array"], [JSON.stringify({ models: [{ slug: "h", visibility: "hide" }] }), "nothing listed"]]) {
    resetWarnOnce();
    write(bad, new Date(1_700_000_300_000 + bad.length * 1000));
    ok(JSON.stringify(readCodexModels()) === "[]" && warned("bad"), `${what} → [] and a warning`);
  }
  let threw = false; try { parseCodexModels("null"); } catch { threw = true; }
  ok(threw, "parseCodexModels throws on a file that is not the shape");
  rmSync(FILE);
  resetWarnOnce();
  ok(JSON.stringify(readCodexModels()) === "[]" && warned("missing"), "removed again → []");

  console.log("\n7. one model id shape");
  ok(CODEX_MODEL_ID_RE.test("gpt_6-mini.2") && CODEX_MODEL_ID_RE.test("a:b") && !CODEX_MODEL_ID_RE.test("_lead") && !CODEX_MODEL_ID_RE.test("-m") && !CODEX_MODEL_ID_RE.test("a b"), "ids start with a letter or digit, then letters, digits, . _ : -");
  write({ models: [{ slug: "gpt_6_under", visibility: "list", priority: 1, supported_reasoning_levels: lv("low") }, { slug: "-dash", visibility: "list", priority: 2, supported_reasoning_levels: lv("low") }] }, new Date(1_700_000_400_000));
  ok(JSON.stringify(readCodexModels().map((m) => m.id)) === JSON.stringify(["gpt_6_under"]), "a listed id with _ is kept, one starting with - is not listed");

  console.log("\n8. codex's own defaults (config.toml)");
  const CFG = codexConfigPath();
  ok(CFG === join(process.env.CODEX_HOME, "config.toml"), "config.toml is read under CODEX_HOME");
  ok(JSON.stringify(readCodexDefaults()) === JSON.stringify({ model: null, effort: null }), "no file → both null");
  const cfg = (text, ms) => { writeFileSync(CFG, text); utimesSync(CFG, new Date(ms), new Date(ms)); };
  cfg(['# codex config', 'model = "gpt_6-mini"', "model_reasoning_effort = 'xhigh' # mine", 'openai_api_key = "sk-FAKE-SECRET-123"', 'approval_policy = "never"', "", "[profiles.fast]", 'model = "other-model"', 'model_reasoning_effort = "low"'].join("\n"), 1_700_000_500_000);
  const d = readCodexDefaults();
  ok(JSON.stringify(d) === JSON.stringify({ model: "gpt_6-mini", effort: "xhigh" }), `the top-level model and effort only, the [profiles] table ignored (${JSON.stringify(d)})`);
  ok(!JSON.stringify(d).includes("FAKE-SECRET") && !JSON.stringify(d).includes("never"), "no other key from the file is read out");
  cfg(['model_reasoning_effort = "High"', 'model = "bad model"'].join("\n"), 1_700_000_600_000);
  ok(JSON.stringify(readCodexDefaults()) === JSON.stringify({ model: null, effort: null }), "values outside the shapes → null");
  cfg(["[table]", 'model = "after-table"'].join("\n"), 1_700_000_700_000);
  ok(readCodexDefaults().model === null, "a key under a [table] header is not top-level");
  cfg('model_reasoning_effort = "medium"', 1_700_000_800_000);
  ok(readCodexDefaults().effort === "medium", "a new mtime is read again");
  writeFileSync(CFG, 'model_reasoning_effort = "lowlow"'); utimesSync(CFG, new Date(1_700_000_800_000), new Date(1_700_000_800_000));
  ok(readCodexDefaults().effort === "medium", "same mtime and size → the cached value");

  console.log("\n9. launch / resume flags");
  resetWarnOnce();
  const list = [{ id: "gpt_6", efforts: ["low", "high"], defaultEffort: "low" }];
  const fl = (rec, models = list) => JSON.stringify(codexLaunchFlags(rec, "ag", { models }));
  ok(fl({}) === "[]" && firedWarnings.size === 0, "no stored model → no flags, no warning");
  ok(fl({ codexModel: "gpt_6", codexEffort: "high" }) === JSON.stringify(["-m", "gpt_6", "-c", "model_reasoning_effort=high"]), "a listed model with _ and a listed effort → -m + -c");
  ok(fl({ codexModel: "gpt_6", codexEffort: "max" }) === JSON.stringify(["-m", "gpt_6"]) && firedWarnings.has("codex-launch-effort:ag"), "an effort the listed model no longer offers → model only, one warning");
  ok(!JSON.stringify([...firedWarnings.values()]).includes("sk-"), "the warning names the agent and validated values only");
  ok(fl({ codexModel: "gpt_6", codexEffort: "max" }, []) === JSON.stringify(["-m", "gpt_6", "-c", "model_reasoning_effort=max"]), "an unreadable list → the effort as stored");
  ok(fl({ codexModel: "unlisted-1", codexEffort: "max" }) === JSON.stringify(["-m", "unlisted-1", "-c", "model_reasoning_effort=max"]), "a model the list does not name → the effort as stored");
  resetWarnOnce();
  ok(fl({ codexModel: "-x; rm", codexEffort: "high" }) === "[]" && firedWarnings.has("codex-launch-model:ag"), "a stored model of another shape → dropped with a warning, never silent");
  ok(fl({ codexModel: "gpt_6", codexEffort: "HIGH" }) === JSON.stringify(["-m", "gpt_6"]) && firedWarnings.has("codex-launch-effort:ag"), "a stored effort of another shape → dropped with a warning");

  console.log("\n10. the phone's two first rows: the newest Astra, then the newest Sol");
  const ids = (...xs) => xs.map((id) => ({ id, label: id, efforts: ["low"], defaultEffort: "low" }));
  const REAL = ids("gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-luna");
  ok(JSON.stringify(featuredCodexModels(REAL)) === JSON.stringify(["gpt-6.3-astra", "gpt-6.2-sol"]), `the real id set → gpt-6.3-astra, gpt-6.2-sol (${featuredCodexModels(REAL)})`);
  const SHUF = ids("gpt-6-luna", "gpt-6-sol", "gpt-5.6-sol", "gpt-6-astra", "gpt-6.10-sol", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6.1-astra");
  ok(JSON.stringify(featuredCodexModels(SHUF)) === JSON.stringify(["gpt-6.3-astra", "gpt-6.10-sol"]), `versions compared numerically, not by list place or as text (6.10 > 6.2 > 6 > 5.6) (${featuredCodexModels(SHUF)})`);
  ok(JSON.stringify(orderCodexModels(SHUF).map((m) => m.id)) === JSON.stringify(["gpt-6.3-astra", "gpt-6.10-sol", "gpt-6-luna", "gpt-6-sol", "gpt-5.6-sol", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-astra"]), "orderCodexModels: the two first, the rest in the list's order");
  ok(JSON.stringify(featuredCodexModels(ids("gpt-6-luna", "gpt-6.2-sol", "gpt-5-mini"))) === JSON.stringify(["gpt-6.2-sol", "gpt-6-luna"]), "no Astra → Sol, then the list's next model");
  ok(JSON.stringify(featuredCodexModels(ids("gpt-6-luna", "gpt-6-astra", "gpt-5-mini"))) === JSON.stringify(["gpt-6-astra", "gpt-6-luna"]), "no Sol → Astra, then the list's next model");
  ok(JSON.stringify(featuredCodexModels(ids("a-1", "b-2", "c-3"))) === JSON.stringify(["a-1", "b-2"]), "neither family → the list's first two");
  ok(JSON.stringify(featuredCodexModels(ids("gpt-6-astra"))) === JSON.stringify(["gpt-6-astra"]) && JSON.stringify(featuredCodexModels([])) === "[]", "one model → one row; none → none");
  ok(JSON.stringify(featuredCodexModels(ids("gpt-6-astrabig", "gpt-6-solar", "x-astra"))) === JSON.stringify(["gpt-6-astrabig", "gpt-6-solar"]), "only an id ENDING in <version>-astra / -sol counts");
} finally {
  console.warn = origWarn;
  rmSync(T, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
